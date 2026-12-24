/**
 * 校准“候选差异”的判断：每局取一个局面，前几名候选各走一步后都由基准策略用真实手牌打完，
 * 再看各种估计（评估公式、简化推演、终局估值）能不能预测候选之间的真实差异。
 * 真实手牌只在本离线脚本中使用。
 * 用法：npx vite-node --script candidate-calibration.ts -- --in=牌谱 --from=0 --games=300 [--width=5]
 */
import { readFileSync } from "node:fs";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import {
  applyAction,
  type TurnAction,
  type TurnState
} from "../../packages/guandan-core/src/games/guandan/turns";
import {
  createHandModel,
  strengthOf
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import { Dice, Playout, splitHand } from "../../packages/guandan-core/src/games/guandan/tactical/playout";
import { TURN_ORDER } from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import {
  playOf,
  prepare,
  rankTacticalActions,
  rankTacticalDecisions
} from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import { dealOf, decodeAction, encodeAction, swingFor, Table, type GameLog } from "./value-log";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const width = Number(option("width", "5"));
const runs = 40;
const from = Number(option("from", "0"));
const lines = readFileSync(option("in", ""), "utf8").trimEnd().split("\n");
const baseline = { ...DEFAULT_PARAMETERS, worlds: 0 };
const onlyNet = { ...baseline, worlds: 40, valueWeight: 1, playoutWeight: 0, priorWeight: 0 };
const playout = new Playout(DEFAULT_PARAMETERS);
const guesses = ["评估公式", "简化推演", "终局估值"] as const;
interface Row {
  readonly cards: number;
  readonly actual: number;
  readonly guess: readonly number[];
}
/** 每个局面一组：每个候选一行，首行是评估公式的首选。 */
const groups: Row[][] = [];

function relativeStart(state: TurnState, self: number) {
  const relative = (seat: (typeof TURN_ORDER)[number]) => (TURN_ORDER.indexOf(seat) - self + 4) % 4;
  return {
    current: state.highest && playOf(state.highest),
    holder: state.highestSeat ? relative(state.highestSeat) : 0,
    passes: state.passes,
    turn: relative(state.current),
    finished: state.finished.map(relative)
  };
}

for (const line of lines.slice(from, from + Number(option("games", "300")))) {
  const log = JSON.parse(line) as GameLog;
  const fresh = () => new Table(createTableGame(log.seed, dealOf(log.seed)) as TableGame);
  const step = (table: Table, action: TurnAction) => {
    const result = applyAction(table.state, action);
    if (!result.ok) throw new Error(result.code);
    table.advance(action, result.state);
  };
  const stop = Math.floor(((log.seed * 7919) % 1000) / 1000 * log.actions.length);
  const prefix = (table: Table) => {
    for (const code of log.actions.slice(0, stop)) step(table, decodeAction(code, table));
    return table;
  };
  const table = prefix(fresh());
  const view = table.view();
  const ranked = rankTacticalActions(view, baseline, width);
  if (ranked.length < 2 || ranked[0].score >= 10) continue;
  const refined = new Map(
    rankTacticalDecisions(view, onlyNet).map((item) => [
      JSON.stringify(encodeAction(item.action, table)),
      item.score
    ])
  );
  const { evaluator, levelIndex } = prepare(view, baseline);
  const self = TURN_ORDER.indexOf(view.selfSeat);
  const group: Row[] = [];
  for (const candidate of ranked) {
    const net = refined.get(JSON.stringify(encodeAction(candidate.action, table)));
    if (net === undefined) continue;
    const branch = prefix(fresh());
    step(branch, candidate.action);
    const hands = [0, 1, 2, 3].map((offset) =>
      splitHand(
        evaluator.planner.plan(
          createHandModel(branch.hand(TURN_ORDER[(self + offset) % 4]), branch.level)
        ),
        (rank) => strengthOf(rank, levelIndex)
      )
    );
    const dice = new Dice(log.seed);
    let sum = 0;
    if (!branch.state.completed)
      for (let run = 0; run < runs; run += 1)
        sum += playout.run(hands, relativeStart(branch.state, self), dice);
    while (!branch.state.completed)
      step(branch, rankTacticalActions(branch.view(), baseline, 1)[0].action);
    group.push({
      cards: view.selfHand.length,
      actual: swingFor(branch.state.finished, view.selfSeat),
      guess: [candidate.score, sum / runs, net]
    });
  }
  if (group.length > 1) groups.push(group);
}

function report(title: string, chosen: readonly Row[][]): void {
  const diffs = chosen.flatMap((group) =>
    group.slice(1).map((row) => ({
      actual: row.actual - group[0].actual,
      guess: row.guess.map((value, index) => value - group[0].guess[index])
    }))
  );
  console.log(`${title}：${chosen.length} 个局面，${diffs.length} 对候选`);
  guesses.forEach((name, index) => {
    const mean = (pick: (row: (typeof diffs)[number]) => number) =>
      diffs.reduce((sum, row) => sum + pick(row), 0) / diffs.length;
    const mg = mean((row) => row.guess[index]);
    const ma = mean((row) => row.actual);
    const cov = mean((row) => (row.guess[index] - mg) * (row.actual - ma));
    const vg = mean((row) => (row.guess[index] - mg) ** 2);
    const va = mean((row) => (row.actual - ma) ** 2);
    const gains = chosen.map((group) => {
      const best = group.reduce((left, right) =>
        right.guess[index] > left.guess[index] ? right : left
      );
      return best.actual - group[0].actual;
    });
    const gain = gains.reduce((sum, value) => sum + value, 0) / gains.length;
    const spread = Math.sqrt(
      gains.reduce((sum, value) => sum + (value - gain) ** 2, 0) / gains.length / gains.length
    );
    console.log(
      `  ${name}：差异相关 ${(cov / Math.sqrt(vg * va)).toFixed(3)} 斜率 ${(cov / vg).toFixed(3)}；` +
        `照它选比原首选 ${gain >= 0 ? "+" : ""}${gain.toFixed(3)}±${(1.96 * spread).toFixed(3)} 级`
    );
  });
}
report("全部", groups);
for (const [low, high] of [
  [19, 27],
  [10, 18],
  [1, 9]
])
  report(
    `剩 ${low}–${high} 张`,
    groups.filter((group) => group[0].cards >= low && group[0].cards <= high)
  );

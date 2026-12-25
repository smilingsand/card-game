/**
 * 调整简化打法：用分叉牌谱（value-branch.ts），逐个参数试大试小，
 * 使“评估公式 + 推演结果”对候选之间真实差别的预测误差最小。每十组留一组只作验证。
 * 用法：npx vite-node --script playout-tune.ts -- --in=牌谱,牌谱 --out=结果.json [--runs=8] [--sweeps=3] [--groups=n]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Seat } from "../../packages/guandan-core/src/platform/types";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import {
  changeCard,
  createHandModel
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import {
  PLAYOUT_POLICY,
  type PlayoutPolicy
} from "../../packages/guandan-core/src/games/guandan/tactical/playout";
import { TURN_ORDER } from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import { quickSplit } from "../../packages/guandan-core/src/games/guandan/tactical/quick-split";
import { Simulator } from "../../packages/guandan-core/src/games/guandan/tactical/search";
import {
  playOf,
  prepare
} from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import type { WorldHand } from "../../packages/guandan-core/src/games/guandan/tactical/world-features";
import { dealOf, decodeAction, swingFor, Table } from "./value-log";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const runs = Number(option("runs", "8"));
const sweeps = Number(option("sweeps", "3"));
const most = Number(option("groups", "1000000"));
const out = option("out", "playout-tune.json");

interface Group {
  readonly simulator: Simulator;
  readonly others: readonly WorldHand[];
  readonly prior: readonly number[];
  readonly actual: readonly number[];
  readonly held: boolean;
}
interface Branch {
  readonly at: number;
  readonly options: { readonly action: 0 | number[]; readonly finish: readonly Seat[] }[];
}
const groups: Group[] = [];
for (const file of option("in", "").split(","))
  for (const line of readFileSync(file, "utf8").trimEnd().split("\n")) {
    if (groups.length >= most) break;
    const log = JSON.parse(line) as {
      seed: number;
      actions: (0 | number[])[];
      branches: Branch[];
    };
    const table = new Table(createTableGame(log.seed, dealOf(log.seed)) as TableGame);
    log.actions.forEach((code, index) => {
      for (const branch of log.branches) if (branch.at === index) groups.push(read(table, branch));
      const action = decodeAction(code, table);
      const result = applyAction(table.state, action);
      if (!result.ok) throw new Error(`${log.seed}: ${result.code}`);
      table.advance(action, result.state);
    });
  }

function read(table: Table, branch: Branch): Group {
  const view = table.view();
  const { hand, memory, evaluator, levelIndex, current } = prepare(view, DEFAULT_PARAMETERS);
  const options = branch.options.map((item) => {
    const action = decodeAction(item.action, table);
    const play = action.type === "play" ? playOf(action.interpretation) : undefined;
    const ids = action.type === "play" ? action.cardIds : [];
    for (const id of ids) changeCard(hand, table.game.cardsById.get(id)!, table.level, -1);
    const prior = play ? evaluator.scorePlay(play, hand) : evaluator.scorePass(hand);
    const after = {
      counts: hand.counts.slice(),
      suits: hand.suits.slice(),
      wilds: hand.wilds,
      size: hand.size
    };
    for (const id of ids) changeCard(hand, table.game.cardsById.get(id)!, table.level, 1);
    return { play, after, prior };
  });
  const context = {
    self: view.selfSeat,
    level: table.level,
    levelIndex,
    remaining: view.remainingCardCounts,
    current,
    holder: view.highestSeat,
    publicActions: view.publicActions ?? [],
    memory,
    evaluator
  };
  const self = TURN_ORDER.indexOf(view.selfSeat);
  return {
    simulator: new Simulator(options, context, runs),
    others: [1, 2, 3].map((offset) => {
      const model = createHandModel(table.hand(TURN_ORDER[(self + offset) % 4]), table.level);
      return { model, split: quickSplit(model, levelIndex) };
    }),
    prior: options.map(({ prior }) => Math.max(-12, Math.min(12, prior))),
    actual: branch.options.map(({ finish }) => {
      const swing = swingFor(finish, view.selfSeat);
      return swing + Math.sign(swing);
    }),
    held: groups.length % 10 === 9
  };
}

/** 组内差别用 [先验, 升级数, 胜负] 线性拟合后剩余的方差；训练组与验证组分别拟合。 */
function judge(policy: PlayoutPolicy): { readonly train: number; readonly held: number } {
  const sums = [0, 1].map(() => ({ cross: new Float64Array(16), rows: 0 }));
  groups.forEach((group, index) => {
    group.simulator.use(policy);
    const rows = group.prior.map((prior, choice) => {
      const { swing, head } = group.simulator.run(choice, group.others, (index + 1) * 7919);
      return [prior, swing, head, group.actual[choice]];
    });
    const mean = [0, 1, 2, 3].map(
      (column) => rows.reduce((sum, row) => sum + row[column], 0) / rows.length
    );
    const target = sums[group.held ? 1 : 0];
    for (const row of rows) {
      target.rows += 1;
      for (let a = 0; a < 4; a += 1)
        for (let b = 0; b < 4; b += 1)
          target.cross[a * 4 + b] += (row[a] - mean[a]) * (row[b] - mean[b]);
    }
  });
  // 依次消元，最后剩下的对角元就是残差平方和。
  const [train, held] = sums.map(({ cross, rows }) => {
    for (let pivot = 0; pivot < 3; pivot += 1)
      for (let row = pivot + 1; row < 4; row += 1) {
        const ratio = cross[row * 4 + pivot] / Math.max(cross[pivot * 4 + pivot], 1e-9);
        for (let column = 0; column < 4; column += 1)
          cross[row * 4 + column] -= ratio * cross[pivot * 4 + column];
      }
    return cross[15] / Math.max(1, rows);
  });
  return { train, held };
}

type Key = keyof PlayoutPolicy;
let best: PlayoutPolicy = existsSync(out)
  ? { ...PLAYOUT_POLICY, ...JSON.parse(readFileSync(out, "utf8")).policy }
  : PLAYOUT_POLICY;
let score = judge(best);
console.log(
  `${groups.length} 组；起点 训练 ${score.train.toFixed(4)} 验证 ${score.held.toFixed(4)}`
);
const CHANCES = new Set<Key>([
  "mateLong",
  "pressChance",
  "bombUrgent",
  "bombNear",
  "bombFew",
  "bombIdle",
  "splitNear",
  "splitIdle"
]);
const axes = (Object.keys(PLAYOUT_POLICY) as Key[]).flatMap((key) => {
  const value = PLAYOUT_POLICY[key];
  return typeof value === "number"
    ? [{ key, index: -1 }]
    : value.map((_, index) => ({ key, index }));
});
const stepOf = (key: Key) =>
  CHANCES.has(key) ? 0.2 : key.startsWith("leadFeed") || key === "leadMate" ? 6 : 1.5;
const steps = axes.map(({ key }) => stepOf(key));
const moved = (policy: PlayoutPolicy, axis: number, change: number): PlayoutPolicy => {
  const { key, index } = axes[axis];
  const value = policy[key];
  const shift = (old: number) =>
    CHANCES.has(key) ? Math.max(0, Math.min(1, old + change)) : old + change;
  return {
    ...policy,
    [key]:
      typeof value === "number"
        ? shift(value)
        : value.map((item, place) => (place === index ? shift(item) : item))
  };
};
for (let sweep = 1; sweep <= sweeps; sweep += 1) {
  axes.forEach((_, axis) => {
    let improved = false;
    for (const sign of [1, -1]) {
      // 同一方向有效就继续走，最多三步。
      for (let repeat = 0; repeat < 3; repeat += 1) {
        const trial = moved(best, axis, sign * steps[axis]);
        const next = judge(trial);
        if (next.train >= score.train - 1e-5) break;
        best = trial;
        score = next;
        improved = true;
      }
      if (improved) break;
    }
    if (!improved) steps[axis] /= 2;
  });
  writeFileSync(out, JSON.stringify({ sweep, score, policy: best }, null, 2));
  console.log(
    `第 ${sweep} 遍 训练 ${score.train.toFixed(4)} 验证 ${score.held.toFixed(4)} ${JSON.stringify(best)}`
  );
}

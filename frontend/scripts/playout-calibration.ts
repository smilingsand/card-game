/**
 * 校准简化推演：拿真实牌局的中间局面（四家真实手牌已知，仅限离线），
 * 比较“简化打法推演多次的平均升级数”和“基准策略打完的真实结果”。
 * 用法：npx vite-node --script playout-calibration.ts -- --in=牌谱 --games=300 [--runs=20]
 * 只取偏离首选之后不再偏离的局面，真实结果才是基准策略的结果。
 */
import { readFileSync } from "node:fs";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import {
  createHandModel,
  strengthOf
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import { Dice, Playout, splitHand } from "../../packages/guandan-core/src/games/guandan/tactical/playout";
import { TURN_ORDER } from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import { playOf, prepare } from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import { dealOf, decodeAction, swingFor, Table, type GameLog } from "./value-log";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const runs = Number(option("runs", "20"));
const lines = readFileSync(option("in", ""), "utf8").trimEnd().split("\n");
const rows: { cards: number; guess: number; actual: number }[] = [];
const playout = new Playout(DEFAULT_PARAMETERS);
let spent = 0;
for (const line of lines.slice(0, Number(option("games", "300")))) {
  const log = JSON.parse(line) as GameLog;
  const table = new Table(createTableGame(log.seed, dealOf(log.seed)) as TableGame);
  const clean = (log.explored.at(-1) ?? -1) + 1;
  log.actions.forEach((code, step) => {
    const { state } = table;
    if (step >= clean && step % 3 === 0) {
      const { evaluator, levelIndex } = prepare(table.view(), DEFAULT_PARAMETERS);
      const self = TURN_ORDER.indexOf(state.current);
      const seatAt = (offset: number) => TURN_ORDER[(self + offset) % 4];
      const relative = (seat: (typeof TURN_ORDER)[number]) =>
        (TURN_ORDER.indexOf(seat) - self + 4) % 4;
      const hands = [0, 1, 2, 3].map((offset) =>
        splitHand(
          evaluator.planner.plan(createHandModel(table.hand(seatAt(offset)), table.level)),
          (rank) => strengthOf(rank, levelIndex)
        )
      );
      const dice = new Dice(log.seed * 1000 + step);
      const began = performance.now();
      let sum = 0;
      for (let run = 0; run < runs; run += 1)
        sum += playout.run(
          hands,
          {
            current: state.highest && playOf(state.highest),
            holder: state.highestSeat ? relative(state.highestSeat) : 0,
            passes: state.passes,
            turn: 0,
            finished: state.finished.map(relative)
          },
          dice
        );
      spent += performance.now() - began;
      rows.push({
        cards: state.hands[state.current].length,
        guess: sum / runs,
        actual: swingFor(log.finish, state.current)
      });
    }
    const action = decodeAction(code, table);
    const result = applyAction(state, action);
    if (!result.ok) throw new Error(`${log.seed}: ${result.code}`);
    table.advance(action, result.state);
  });
}
console.log(`局面 ${rows.length}，单次推演 ${((spent / rows.length / runs) * 1000).toFixed(1)} 微秒`);
for (const [low, high] of [
  [22, 27],
  [16, 21],
  [10, 15],
  [5, 9],
  [1, 4]
]) {
  const part = rows.filter((row) => row.cards >= low && row.cards <= high);
  const mean = (pick: (row: (typeof rows)[number]) => number) =>
    part.reduce((sum, row) => sum + pick(row), 0) / part.length;
  const g = mean((row) => row.guess);
  const a = mean((row) => row.actual);
  const cov = mean((row) => (row.guess - g) * (row.actual - a));
  const vg = mean((row) => (row.guess - g) ** 2);
  const va = mean((row) => (row.actual - a) ** 2);
  console.log(
    `剩 ${low}–${high} 张：n=${part.length} 平均推演 ${g.toFixed(2)} 真实 ${a.toFixed(2)} 相关 ${(cov / Math.sqrt(vg * va)).toFixed(3)} 斜率 ${(cov / vg).toFixed(2)} 头游判对 ${(100 * mean((row) => (row.guess > 0 === row.actual > 0 ? 1 : 0))).toFixed(1)}%`
  );
}

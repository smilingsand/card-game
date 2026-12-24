/**
 * 自我对局：产生训练“终局估值”用的牌谱，每行一局。
 * 用法：npx vite-node --script value-selfplay.ts -- --start=11000000 --games=1000 --out=文件 [--explore=0.15] [--parameters=文件] [--rows=前缀 --keep=0.6]
 * 给出 rows 时同时写出训练数据，省去再用 value-dump.ts 重放。
 * 以 explore 的概率改走一个非首选的候选，使数据里有“同一局面不同出法”的结果。
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import {
  rankTacticalDecisions,
  type TacticalDecision
} from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import { dealOf, encodeAction, Table, type GameLog } from "./value-log";
import { RowWriter } from "./value-rows";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const start = Number(option("start", "11000000"));
const games = Number(option("games", "100"));
const out = option("out", "selfplay.jsonl");
const explore = Number(option("explore", "0.15"));
const file = option("parameters", "");
const rows = option("rows", "");
const keep = Number(option("keep", "0.6"));
const writer = rows ? new RowWriter(rows) : undefined;
const parameters = {
  ...DEFAULT_PARAMETERS,
  ...(file ? JSON.parse(readFileSync(file, "utf8")).parameters : {})
};

function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** 一半按得分软选择（像是合理的另一种打法），一半在前八名里均匀选。 */
function deviate(ranked: readonly TacticalDecision[], random: () => number): TacticalDecision {
  if (random() < 0.5) return ranked[Math.floor(random() * ranked.length)];
  const weights = ranked.map((item) => Math.exp((item.score - ranked[0].score) / 0.5));
  let left = random() * weights.reduce((sum, value) => sum + value, 0);
  for (let index = 0; index < ranked.length; index += 1) {
    left -= weights[index];
    if (left <= 0) return ranked[index];
  }
  return ranked[0];
}

writeFileSync(out, "");
let lines: string[] = [];
const began = performance.now();
for (let seed = start; seed < start + games; seed += 1) {
  const random = generator(seed);
  const table = new Table(createTableGame(seed, dealOf(seed)) as TableGame);
  const log: GameLog = { seed, actions: [], explored: [], finish: [] };
  while (!table.state.completed) {
    const exploring = random() < explore;
    // 只有要偏离时才需要前八名，平时只取首选以节省时间。
    const ranked = rankTacticalDecisions(table.view(), parameters, exploring ? 8 : 1);
    let pick = ranked[0];
    if (exploring && pick.score < 10) {
      pick = deviate(ranked, random);
      if (pick !== ranked[0]) log.explored.push(log.actions.length);
    }
    log.actions.push(encodeAction(pick.action, table));
    if (random() < keep) writer?.add(table, pick.action);
    const result = applyAction(table.state, pick.action);
    if (!result.ok) throw new Error(`${seed}: ${result.code}`);
    table.advance(pick.action, result.state);
  }
  log.finish = table.state.finished;
  writer?.finish(log.finish, seed);
  lines.push(JSON.stringify(log));
  if (lines.length >= 100 || seed === start + games - 1) {
    appendFileSync(out, lines.join("\n") + "\n");
    lines = [];
  }
}
writer?.close();
console.log(`${games} 局，每局 ${((performance.now() - began) / games).toFixed(1)} 毫秒`);

/**
 * 把自我对局牌谱重放成训练数据。
 * 用法：npx vite-node --script value-dump.ts -- --in=牌谱 --out=前缀 [--keep=0.5] [--from=0] [--games=n]
 */
import { readFileSync } from "node:fs";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import { dealOf, decodeAction, Table, type GameLog } from "./value-log";
import { RowWriter } from "./value-rows";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const keep = Number(option("keep", "0.5"));
const from = Number(option("from", "0"));
const lines = readFileSync(option("in", ""), "utf8").trimEnd().split("\n");
const chosen = lines.slice(from, from + Number(option("games", String(lines.length))));
const writer = new RowWriter(option("out", "rows"));
const began = performance.now();
for (const line of chosen) {
  const log = JSON.parse(line) as GameLog;
  const table = new Table(createTableGame(log.seed, dealOf(log.seed)) as TableGame);
  let dice = log.seed | 1;
  for (const code of log.actions) {
    const action = decodeAction(code, table);
    dice = (Math.imul(dice, 1103515245) + 12345) | 0;
    if (((dice >>> 16) & 1023) / 1024 < keep) writer.add(table, action);
    const result = applyAction(table.state, action);
    if (!result.ok) throw new Error(`${log.seed}: ${result.code}`);
    table.advance(action, result.state);
  }
  writer.finish(log.finish, log.seed % 1e6);
}
writer.close();
console.log(
  `${chosen.length} 局 ${writer.total} 行，每局 ${((performance.now() - began) / chosen.length).toFixed(1)} 毫秒`
);

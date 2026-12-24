/**
 * 把牌谱重放成训练数据。普通牌谱（value-selfplay.ts）按比例取动作；
 * 分叉牌谱（value-branch.ts）取每个分叉的全部候选，同组相邻、组号相同。
 * 用法：npx vite-node --script value-dump.ts -- --in=牌谱 --out=前缀 [--keep=0.5] [--from=0] [--games=n]
 */
import { readFileSync } from "node:fs";
import type { Seat } from "../../packages/guandan-core/src/platform/types";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import { dealOf, decodeAction, Table, type GameLog } from "./value-log";
import { RowWriter } from "./value-rows";

interface Branch {
  readonly at: number;
  readonly options: { readonly action: 0 | number[]; readonly finish: readonly Seat[] }[];
}
const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const keep = Number(option("keep", "0.5"));
const from = Number(option("from", "0"));
const lines = readFileSync(option("in", ""), "utf8").trimEnd().split("\n");
const chosen = lines.slice(from, from + Number(option("games", String(lines.length))));
const writer = new RowWriter(option("out", "rows"));
let group = 0;
const began = performance.now();
for (const line of chosen) {
  const log = JSON.parse(line) as GameLog & { readonly branches?: readonly Branch[] };
  const table = new Table(createTableGame(log.seed, dealOf(log.seed)) as TableGame);
  let dice = log.seed | 1;
  log.actions.forEach((code, index) => {
    const action = decodeAction(code, table);
    dice = (Math.imul(dice, 1103515245) + 12345) | 0;
    if (!log.branches && ((dice >>> 16) & 1023) / 1024 < keep) writer.add(table, action);
    for (const branch of log.branches ?? []) {
      if (branch.at !== index) continue;
      group += 1;
      for (const item of branch.options) {
        writer.add(table, decodeAction(item.action, table));
        writer.finish(item.finish, group);
      }
    }
    const result = applyAction(table.state, action);
    if (!result.ok) throw new Error(`${log.seed}: ${result.code}`);
    table.advance(action, result.state);
  });
  if (!log.branches) writer.finish(log.finish, log.seed % 1e6);
}
writer.close();
console.log(
  `${chosen.length} 局 ${writer.total} 行，每局 ${((performance.now() - began) / chosen.length).toFixed(1)} 毫秒`
);

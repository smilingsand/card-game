/**
 * 找失误用的牌谱：四家都用 tactical-v2 打一局，再从中抽若干决策点，把 v2 的选择换成它排第二等的
 * 另一种出法，其余各步仍由 v2 打完同一副真实牌。两个结局之差就是这次选择的真实好坏（单次噪声很大，
 * 要按情形汇总）。真实手牌只用于离线复盘。
 * 用法（在 frontend 目录）：npx vite-node --script scripts/mistake-games.ts -- --start=种子 --games=局数 --out=文件 [--points=8] [--jobs=4]
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readOptions } from "./strategy-options";
import { runParallel } from "./strategy-parallel";

const argv = process.argv.slice(2);
const options = readOptions(argv);
const jobs = options.integer("jobs", 4, 1);
const out = resolve(options.text("out", "../temp/strategy-lab/games.jsonl"));
const parts = Array.from({ length: jobs }, (_, job) => `${out}.${job}`);
for (const part of parts) rmSync(part, { force: true });
await runParallel(resolve(import.meta.dirname, "mistake-games-worker.ts"), jobs, [
  ...argv,
  `--out=${out}`
]);
writeFileSync(
  out,
  parts.map((part) => (existsSync(part) ? readFileSync(part, "utf8") : "")).join("")
);
for (const part of parts) rmSync(part, { force: true });

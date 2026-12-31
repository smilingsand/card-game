/**
 * 逐个检查 mistake-games.ts 牌谱里的决策点，找出 v2 确实选错的牌局：
 * 按当时可见的信息重发很多副隐藏牌，把 v2 的选择和排名靠前的其他出法都打完，比较平均升级数。
 * 初筛和复查用不同的牌，避免“挑出来的最大值”虚高；只有复查的数字算数。
 * 用法（在 frontend 目录）：npx vite-node --script scripts/mistake-review.ts -- --in=牌谱 --out=文件
 *   [--screen=48] [--confirm=200] [--finish=formula|v2] [--limit=决策点数] [--skip=跳过几个] [--only=种子:第几手[:名次],…] [--jobs=4]
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readOptions } from "./strategy-options";
import { runParallel } from "./strategy-parallel";

const argv = process.argv.slice(2);
const options = readOptions(argv);
const jobs = options.integer("jobs", 4, 1);
const out = resolve(options.text("out", "../temp/strategy-lab/review.jsonl"));
const parts = Array.from({ length: jobs }, (_, job) => `${out}.${job}`);
for (const part of parts) rmSync(part, { force: true });
await runParallel(resolve(import.meta.dirname, "mistake-review-worker.ts"), jobs, [
  ...argv,
  `--out=${out}`
]);
writeFileSync(
  out,
  parts.map((part) => (existsSync(part) ? readFileSync(part, "utf8") : "")).join("")
);
for (const part of parts) rmSync(part, { force: true });

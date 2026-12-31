/**
 * 用快速规则打法的模拟给 mistake-games.ts 牌谱里的出法打分，与真实结局对照，判断模拟能不能纠正 v2。
 * 输出格式与 mistake-review.ts 相同。
 * 用法（在 frontend 目录）：npx vite-node --script scripts/mistake-probe.ts -- --in=牌谱,牌谱 --out=文件 [--worlds=48] [--jobs=4]
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readOptions } from "./strategy-options";
import { runParallel } from "./strategy-parallel";

const argv = process.argv.slice(2);
const options = readOptions(argv);
const jobs = options.integer("jobs", 4, 1);
const out = resolve(options.text("out", "../temp/strategy-lab/probe.jsonl"));
const parts = Array.from({ length: jobs }, (_, job) => `${out}.${job}`);
for (const part of parts) rmSync(part, { force: true });
await runParallel(resolve(import.meta.dirname, "mistake-probe-worker.ts"), jobs, [
  ...argv,
  `--out=${out}`
]);
writeFileSync(
  out,
  parts.map((part) => (existsSync(part) ? readFileSync(part, "utf8") : "")).join("")
);
for (const part of parts) rmSync(part, { force: true });

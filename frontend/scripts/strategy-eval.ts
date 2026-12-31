/**
 * 自对弈评测：同一副牌打两局、双方互换座位，种子固定，报告胜率、升级数和 95% 置信区间。
 * 与 strategy-arena.ts 规则相同，区别是走到同一步的局面只算一次 v2，几个 v3 变体可以在同一批牌上一起测，
 * 改动只影响少数局面时快得多。
 *
 * 用法（在 frontend 目录）：
 *   npx vite-node --script scripts/strategy-eval.ts -- --a=after-finish --start=71000000 --deals=1000 [--b=v2] [--jobs=4]
 *   --a 可写多个版本，用逗号分开；每个版本是 v2、v1、all（全部修正），或用 + 连接的修正名（见 tactical/second-look.ts）
 *
 * 置信区间以“一副牌”为单位：同一副牌的两局并不独立。
 * “胜”指拿到头游。胜率区间下限高于 50% 才算有提升；调参和验收用不同的种子段，验收段只用一次。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { EvalPair } from "./strategy-eval-worker";
import { estimate, type Estimate } from "./strategy-arena-runner";
import { readOptions } from "./strategy-options";
import { runParallel } from "./strategy-parallel";

const argv = process.argv.slice(2);
const options = readOptions(argv);
const start = options.integer("start", 1, 0);
const deals = options.integer("deals", 100, 1);
const variants = options.text("a", "v2").split(",");
const rival = options.text("b", "v2");
const began = Date.now();
const pairs = await runParallel<EvalPair>(
  resolve(import.meta.dirname, "strategy-eval-worker.ts"),
  options.integer("jobs", 4, 1),
  argv
);
const show = ({ mean, low, high }: Estimate, scale: number, digits: number, unit = "") =>
  `${(mean * scale).toFixed(digits)}${unit}（${(low * scale).toFixed(digits)} 至 ${(high * scale).toFixed(digits)}）`;
const rate = (list: readonly EvalPair[], test: (swing: number) => boolean) =>
  estimate(list.map(({ swings }) => swings.filter(test).length / 2));

console.log(
  `对手 ${rival}，种子 ${start}–${start + deals - 1}，每版 ${deals} 副 ${deals * 2} 局，用时 ${((Date.now() - began) / 1000).toFixed(0)} 秒；括号为 95% 区间`
);
let failed = false;
const report = variants.map((variant) => {
  const list = pairs.filter((pair) => pair.variant === variant);
  if (list.length !== deals) failed = true;
  const heads = rate(list, (swing) => swing > 0);
  const swing = estimate(list.map(({ swings }) => (swings[0] + swings[1]) / 2));
  const gained = estimate(
    list.map(({ swings }) => swings.reduce((sum, value) => sum + Math.max(0, value), 0) / 2)
  );
  const lost = estimate(
    list.map(({ swings }) => swings.reduce((sum, value) => sum + Math.max(0, -value), 0) / 2)
  );
  const doubles = rate(list, (value) => value === 3);
  const doubled = rate(list, (value) => value === -3);
  const decisions = list.reduce((sum, pair) => sum + pair.decisions, 0);
  const changed = list.reduce((sum, pair) => sum + pair.changed, 0);
  console.log(
    [
      `\n${variant}（完成 ${list.length} 副）`,
      `  胜率        ${show(heads, 100, 2, "%")}${heads.low > 0.5 ? "  ← 显著提升" : heads.high < 0.5 ? "  ← 显著变差" : ""}`,
      `  每局净升级  ${show(swing, 1, 3)}；自己升 ${gained.mean.toFixed(3)}，对手升 ${lost.mean.toFixed(3)}`,
      `  双上 ${(doubles.mean * 100).toFixed(1)}%，被双上 ${(doubled.mean * 100).toFixed(1)}%`,
      `  与 v2 选择不同 ${changed} / ${decisions}（${((changed / decisions) * 100).toFixed(2)}%）`
    ].join("\n")
  );
  return { variant, heads, swing, gained, lost, doubles, doubled, decisions, changed };
});
const out = resolve(
  options.text("out", `../temp/strategy-lab/eval-${start}-${deals}-${Date.now()}.json`)
);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ rival, start, deals, report, pairs }));
if (failed) {
  console.error("有牌局没有打完，结果不可用");
  process.exitCode = 1;
}

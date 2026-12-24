/**
 * 机器人换座对战。用法（在仓库根目录）：
 *   npm --prefix frontend run guandan:arena                                当前版对基准，快速档
 *   npm --prefix frontend run guandan:arena -- --mode=full                 完整档
 *   npm --prefix frontend run guandan:arena -- --a=current --b=P8-01 --start=1 --deals=200
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { DEFAULT_PARAMETERS, type TacticalParameters } from "@card-game/guandan-core";
import {
  mergeSideStats,
  percentile,
  summarizePairs,
  type Estimate,
  type SideStats
} from "./strategy-arena-runner";
import {
  DEFAULT_JOBS,
  DEFAULT_OUTPUT,
  openArenaPool,
  readOptions,
  splitSeeds
} from "./strategy-arena-pool";
import type { Contestant } from "./strategy-arena-worker";
import { resolveContestant } from "./strategy-arena-contestants";

const options = readOptions(process.argv.slice(2));
const mode = options.text("mode", "quick");
if (mode !== "quick" && mode !== "full") throw new Error("--mode 只能是 quick 或 full");
const outputDir = resolve(options.text("out", DEFAULT_OUTPUT));
/** `--a=策略名`；加 `--a-parameters=文件` 时用调参输出的参数运行该策略。 */
const contestant = async (side: "a" | "b", fallback: string): Promise<Contestant> => {
  const entry = await resolveContestant(options.text(side, fallback), outputDir);
  const file = options.text(`${side}-parameters`, "");
  if (!file) return entry;
  const tuned = JSON.parse(readFileSync(resolve(file), "utf8")) as {
    parameters: Partial<TacticalParameters>;
  };
  return {
    ...entry,
    name: `${entry.name}-${basename(file, ".json")}`,
    parameters: { ...DEFAULT_PARAMETERS, ...tuned.parameters }
  };
};
const a = await contestant("a", "current");
const b = await contestant("b", "P8-06");
const [nameA, nameB] = [a.name, b.name];
const start = options.integer("start", mode === "full" ? 7_000_000 : 1, 0);
const deals = options.integer("deals", mode === "full" ? 1000 : 104, 1);
const jobs = Math.min(deals, options.integer("jobs", DEFAULT_JOBS, 1));

const started = Date.now();
const pool = await openArenaPool(jobs, outputDir);
const batches = await pool.run(
  splitSeeds(start, deals, 1).map((seeds) => ({
    a,
    b,
    seeds
  }))
);
pool.close();
const summary = summarizePairs(batches.flatMap((batch) => batch.pairs));
const percent = ({ mean, low, high }: Estimate) =>
  `${(mean * 100).toFixed(1)}%（95% 区间 ${(low * 100).toFixed(1)}%–${(high * 100).toFixed(1)}%）`;
const describeSide = (name: string, stats: SideStats) => ({
  name,
  decisions: stats.decisions,
  fallbacks: stats.fallbacks,
  medianMs: percentile(stats.decisionMs, 0.5),
  p95Ms: percentile(stats.decisionMs, 0.95),
  maxMs: percentile(stats.decisionMs, 1),
  teammateFollowRate: stats.teammateFollows / Math.max(1, stats.teammateHolds),
  blockRate: stats.blocks / Math.max(1, stats.blockChances),
  bombs: stats.bombs,
  earlyBombs: stats.earlyBombs,
  bombedTeammate: stats.bombedTeammate
});
const sides = [
  describeSide(nameA, mergeSideStats(batches.map((batch) => batch.statsA))),
  describeSide(nameB, mergeSideStats(batches.map((batch) => batch.statsB)))
];
const seconds = (Date.now() - started) / 1000;
writeFileSync(
  resolve(outputDir, `report-${nameA}-vs-${nameB}-${start}-${deals}.json`),
  JSON.stringify({ nameA, nameB, start, seconds, ...summary, sides }, null, 2)
);

const swing = summary.levelSwingPerGame;
console.log(
  [
    `${nameA} 对 ${nameB}：${summary.deals} 副牌、${summary.games} 局，种子 ${start}–${start + deals - 1}，用时 ${seconds.toFixed(0)} 秒`,
    `头游率        ${percent(summary.headRate)}`,
    `双上率        ${percent(summary.doubleWinRate)}`,
    `被双上率      ${percent(summary.doubleLossRate)}`,
    `每局净升级    ${swing.mean.toFixed(2)}（95% 区间 ${swing.low.toFixed(2)} 至 ${swing.high.toFixed(2)}）`,
    `平均每局动作  ${summary.actionsPerGame.toFixed(0)}`,
    ...sides.map(
      (side) =>
        `${side.name}：决策中位 ${side.medianMs.toFixed(1)} / 95% ${side.p95Ms.toFixed(1)} / 最慢 ${side.maxMs.toFixed(1)} 毫秒；` +
        `退回 ${side.fallbacks}；跟队友 ${(side.teammateFollowRate * 100).toFixed(0)}%；` +
        `拦快走完的对手 ${(side.blockRate * 100).toFixed(0)}%；炸弹 ${side.bombs}（过早 ${side.earlyBombs}，炸队友 ${side.bombedTeammate}）`
    ),
    `异常          ${summary.errors.length}${summary.errors.length ? `\n${summary.errors.slice(0, 10).join("\n")}` : ""}`
  ].join("\n")
);
if (summary.errors.length > 0) process.exitCode = 1;

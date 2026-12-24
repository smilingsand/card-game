/**
 * 用分叉牌谱评判策略：每个分叉局面让策略按正常的公开信息排序候选，
 * 看它在已记录结果的候选里挑中的那个，比评估公式的首选多升几级、多几成头游。
 * 挑中结果的噪声很大，“组内差别相关”（综合得分能否预测候选之间的真实差别）更灵敏；
 * 两者都只供初筛，是否保留仍以对战为准。
 * 用法：npx vite-node --script value-judge.ts -- --strategy=打包文件 --in=牌谱,牌谱 [--parameters=文件] [--held=1] [--limit=n]
 *   held=1 只用 value-train.py 留作验证的组。多组参数用逗号分隔，一次比完。
 */
import { readFileSync } from "node:fs";
import { constants, setPriority } from "node:os";
import { pathToFileURL } from "node:url";
import type { Seat } from "../../packages/guandan-core/src/platform/types";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import type * as tacticalBot from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import { dealOf, decodeAction, swingFor, Table } from "./value-log";

setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const strategy = (await import(
  /* @vite-ignore */ pathToFileURL(option("strategy", "")).href
)) as typeof tacticalBot;
const variants = option("parameters", "")
  .split(",")
  .map((file) => ({
    name: file.split(/[\\/]/).at(-1) || "默认",
    parameters: {
      ...DEFAULT_PARAMETERS,
      ...(file ? JSON.parse(readFileSync(file, "utf8")).parameters : {})
    },
    swings: [] as number[],
    heads: [] as number[],
    /** 组内差别：综合得分与真实升级数的平方和、乘积和。 */
    scoreSquare: 0,
    actualSquare: 0,
    product: 0,
    pairs: 0,
    changed: 0
  }));
const held = option("held", "0") === "1";
const limit = Number(option("limit", "1000000"));

interface Branch {
  readonly at: number;
  readonly options: { readonly action: 0 | number[]; readonly finish: readonly Seat[] }[];
}
const key = (action: 0 | readonly number[]) =>
  action === 0 ? "pass" : [...action.slice(1)].sort((left, right) => left - right).join();

let judged = 0;
for (const file of option("in", "").split(",")) {
  let group = 0;
  for (const line of readFileSync(file, "utf8").trimEnd().split("\n")) {
    if (judged >= limit) break;
    const log = JSON.parse(line) as {
      seed: number;
      actions: (0 | number[])[];
      branches: Branch[];
    };
    const table = new Table(createTableGame(log.seed, dealOf(log.seed)) as TableGame);
    const branches = new Map(log.branches.map((branch) => [branch.at, branch]));
    log.actions.forEach((code, index) => {
      const branch = branches.get(index);
      if (branch) {
        group += 1;
        if (!held || group % 10 === 9) {
          judged += 1;
          const seat = table.state.current;
          const results = new Map(
            branch.options.map((item) => [key(item.action), swingFor(item.finish, seat)])
          );
          const first = swingFor(branch.options[0].finish, seat);
          for (const variant of variants) {
            const ranked = strategy
              .rankTacticalDecisions(table.view(), variant.parameters)
              .map(({ action, score }) => ({
                score,
                name:
                  action.type === "pass"
                    ? "pass"
                    : action.cardIds
                        .map((id) => table.indexOf(id))
                        .sort((left, right) => left - right)
                        .join()
              }))
              .filter(({ name }) => results.has(name));
            const picked = ranked[0]?.name;
            const mean = (values: readonly number[]) =>
              values.reduce((sum, value) => sum + value, 0) / values.length;
            const middle = mean(ranked.map(({ score }) => score));
            const usual = mean(ranked.map(({ name }) => results.get(name)!));
            for (const { score, name } of ranked) {
              const apart = score - middle;
              const actual = results.get(name)! - usual;
              variant.scoreSquare += apart * apart;
              variant.actualSquare += actual * actual;
              variant.product += apart * actual;
              variant.pairs += 1;
            }
            const swing = picked === undefined ? first : results.get(picked)!;
            if (picked !== key(branch.options[0].action)) variant.changed += 1;
            variant.swings.push(swing - first);
            variant.heads.push((Math.sign(swing) - Math.sign(first)) / 2);
          }
        }
      }
      const action = decodeAction(code, table);
      const result = applyAction(table.state, action);
      if (!result.ok) throw new Error(`${log.seed}: ${result.code}`);
      table.advance(action, result.state);
    });
  }
}
const estimate = (values: readonly number[]) => {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const spread = Math.sqrt(
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length ** 2
  );
  return { mean, margin: 1.96 * spread };
};
for (const variant of variants) {
  const swing = estimate(variant.swings);
  const head = estimate(variant.heads);
  console.log(
    `${variant.name}：${judged} 个局面，改选 ${((100 * variant.changed) / judged).toFixed(1)}%，` +
      `升级 ${swing.mean.toFixed(4)}±${swing.margin.toFixed(4)}，` +
      `头游 ${(100 * head.mean).toFixed(2)}±${(100 * head.margin).toFixed(2)} 个百分点；` +
      `组内差别相关 ${(variant.product / Math.sqrt(variant.scoreSquare * variant.actualSquare)).toFixed(4)}` +
      `（标准误约 ${(1 / Math.sqrt(variant.pairs)).toFixed(4)}），斜率 ${(variant.product / variant.scoreSquare).toFixed(3)}`
  );
}

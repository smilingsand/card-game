/**
 * 分叉对局：主线用当前策略打；随机挑几个局面，让前几名候选各走一步，再由基准策略用同一副真实牌打完。
 * 同组各行只差这一步，标签的差别就是候选之间的真实差别，是训练“候选差异”的主要数据。
 * 用法：npx vite-node --script value-branch.ts -- --start=种子 --games=n --out=前缀 [--parameters=主线参数]
 *   [--main=主线策略的打包文件，缺省用当前源码]（改了输入、旧权重不能用时，主线仍可用旧版本打）
 *   [--points=3] [--width=4] [--keep=0.2]
 * 输出：前缀.jsonl（牌谱：主线动作与各分叉的候选、结果，可重新提取输入）、前缀-p（分叉行，同组相邻、组号相同）与前缀-r（各分支后续局面的普通行）。
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { constants, setPriority } from "node:os";
import { pathToFileURL } from "node:url";
import type { Seat } from "../../packages/guandan-core/src/platform/types";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import { applyAction, type TurnAction } from "../../packages/guandan-core/src/games/guandan/turns";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import * as tacticalBot from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import { dealOf, encodeAction, Table } from "./value-log";
import { deviate, generator } from "./value-random";
import { RowWriter } from "./value-rows";

setPriority(constants.priority.PRIORITY_LOW);
const { rankTacticalActions } = tacticalBot;
type TacticalDecision = tacticalBot.TacticalDecision;
const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const start = Number(option("start", "12000000"));
const games = Number(option("games", "100"));
const points = Number(option("points", "3"));
const width = Number(option("width", "4"));
const keep = Number(option("keep", "0.2"));
const file = option("parameters", "");
const main = {
  ...DEFAULT_PARAMETERS,
  ...(file ? JSON.parse(readFileSync(file, "utf8")).parameters : {})
};
const mainModule = option("main", "");
const { rankTacticalDecisions } = mainModule
  ? ((await import(/* @vite-ignore */ pathToFileURL(mainModule).href)) as Pick<
      typeof tacticalBot,
      "rankTacticalDecisions"
    >)
  : tacticalBot;
const baseline = { ...DEFAULT_PARAMETERS, worlds: 0 };
const pairs = new RowWriter(`${option("out", "branch")}-p`);
const rest = new RowWriter(`${option("out", "branch")}-r`);
let group = 0;
const logFile = `${option("out", "branch")}.jsonl`;
writeFileSync(logFile, "");
interface Branch {
  readonly at: number;
  readonly options: { readonly action: 0 | number[]; readonly finish: readonly Seat[] }[];
}

const step = (table: Table, action: TurnAction) => {
  const result = applyAction(table.state, action);
  if (!result.ok) throw new Error(result.code);
  table.advance(action, result.state);
};

/** 首选必入，其余按得分软抽样；过牌有就放进来。 */
function pickCandidates(ranked: readonly TacticalDecision[], random: () => number) {
  const picked = [ranked[0]];
  const left = ranked.slice(1);
  const pass = left.findIndex((item) => item.action.type === "pass");
  if (pass >= 0) picked.push(...left.splice(pass, 1));
  while (picked.length < width && left.length > 0) {
    const weights = left.map((item) => Math.exp((item.score - ranked[0].score) / 0.8));
    let mark = random() * weights.reduce((sum, value) => sum + value, 0);
    let index = 0;
    while (index < left.length - 1 && (mark -= weights[index]) > 0) index += 1;
    picked.push(...left.splice(index, 1));
  }
  return picked;
}

function branch(table: Table, at: number, random: () => number): Branch | undefined {
  const ranked = rankTacticalActions(table.view(), baseline, 9);
  if (ranked.length < 2 || ranked[0].score >= 10) return undefined;
  group += 1;
  const result: Branch = { at, options: [] };
  for (const { action } of pickCandidates(ranked, random)) {
    const side = table.fork();
    pairs.add(side, action);
    step(side, action);
    while (!side.state.completed) {
      const next = rankTacticalActions(side.view(), baseline, 1)[0].action;
      if (random() < keep) rest.add(side, next);
      step(side, next);
    }
    pairs.finish(side.state.finished, group);
    rest.finish(side.state.finished, group);
    result.options.push({ action: encodeAction(action, table), finish: side.state.finished });
  }
  return result;
}

const began = performance.now();
for (let seed = start; seed < start + games; seed += 1) {
  const random = generator(seed);
  const table = new Table(createTableGame(seed, dealOf(seed)) as TableGame);
  const actions: (0 | number[])[] = [];
  const branches: Branch[] = [];
  while (!table.state.completed) {
    // 一局约 78 个动作，按比例随机取分叉点。
    if (random() < points / 78) {
      const found = branch(table, actions.length, random);
      if (found) branches.push(found);
    }
    const exploring = random() < 0.1;
    const ranked = rankTacticalDecisions(table.view(), main, exploring ? 8 : 1);
    const { action } = exploring && ranked[0].score < 10 ? deviate(ranked, random) : ranked[0];
    actions.push(encodeAction(action, table));
    step(table, action);
  }
  appendFileSync(logFile, `${JSON.stringify({ seed, actions, branches })}\n`);
}
pairs.close();
rest.close();
console.log(
  `${games} 局 ${group} 组 ${pairs.total}+${rest.total} 行，每局 ${((performance.now() - began) / games).toFixed(1)} 毫秒`
);

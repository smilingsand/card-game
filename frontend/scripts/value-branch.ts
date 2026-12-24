/**
 * 分叉对局：主线用当前策略打；随机挑几个局面，让前几名候选各走一步，再用同一副真实牌打完。
 * 同组各行只差这一步，标签的差别就是候选之间的真实差别，是训练“候选差异”的主要数据。
 * 用法：npx vite-node --script value-branch.ts -- --start=种子 --games=n --out=牌谱 [--parameters=主线参数]
 *   [--main=主线策略的打包文件，缺省用当前源码]（改了输入、旧权重不能用时，主线仍可用旧版本打）
 *   [--points=8] [--width=4] [--least=40] [--priority=low|normal] [--finish=formula|main]
 * 输出每行一局：主线动作与各分叉的候选、结果；训练输入用 value-dump.ts 提取，改了输入不必重打。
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

const { rankTacticalActions } = tacticalBot;
type TacticalDecision = tacticalBot.TacticalDecision;
type TacticalView = tacticalBot.TacticalView;
const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
if (option("priority", "low") === "low") setPriority(constants.priority.PRIORITY_LOW);
const start = Number(option("start", "12000000"));
const games = Number(option("games", "100"));
const points = Number(option("points", "8"));
const width = Number(option("width", "4"));
/** 四家剩牌总数不超过它的局面不取：那里由残局精算负责。 */
const least = Number(option("least", "40"));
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
/** 挑候选用的推演：不加先验，先验由 pickCandidates 另加。 */
const judge = { ...main, worlds: 24, priorWeight: 0 };
const cardsLeft = (view: TacticalView) =>
  Object.values(view.remainingCardCounts).reduce((sum, count) => sum + count, 0);
/** 四家总剩牌不超过它以后，续打一律只用公式，省时。 */
const CHEAP_FINISH = 24;
/** 分叉之后四家用的打法：缺省为只用公式（快）；--finish=main 改用主线版本，学到的是对强打法的估值。 */
const follow =
  option("finish", "formula") === "main"
    ? (view: TacticalView) =>
        cardsLeft(view) > CHEAP_FINISH
          ? rankTacticalDecisions(view, main, 1)
          : rankTacticalActions(view, baseline, 1)
    : (view: TacticalView) => rankTacticalActions(view, baseline, 1);
let group = 0;
const logFile = option("out", "branch.jsonl");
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

const actionKey = (action: TurnAction) =>
  action.type === "pass" ? "pass" : [...action.cardIds].sort().join();

/**
 * 选出要打完的候选：公式首选、主线版本按两种先验权重各自最看好的、当前源码里的新网络最看好的，
 * 其余在公式靠前的几手里随机补足。
 * 推演看好的必须入选：估值偶尔会高估公式不看好的出法，只有真打过才能纠正。
 */
function pickCandidates(table: Table, random: () => number): readonly TacticalDecision[] {
  const view = table.view();
  if (cardsLeft(view) <= least) return [];
  const ranked = rankTacticalActions(view, baseline, 9);
  if (ranked.length < 2 || ranked[0].score >= 10) return [];
  const picked = new Map([[actionKey(ranked[0].action), ranked[0]]]);
  const priors = new Map(ranked.map((item) => [actionKey(item.action), item.score]));
  const nominate = (searched: readonly TacticalDecision[], weight: number) => {
    const total = (item: TacticalDecision) =>
      item.score + weight * Math.min(12, priors.get(actionKey(item.action)) ?? -8);
    const best = searched.reduce((left, right) => (total(right) > total(left) ? right : left));
    picked.set(actionKey(best.action), best);
  };
  const searched = rankTacticalDecisions(view, judge);
  nominate(searched, 1);
  nominate(searched, 0.35);
  if (mainModule) nominate(tacticalBot.rankTacticalDecisions(view, judge), 0.35);
  const left = ranked.filter((item) => !picked.has(actionKey(item.action)));
  while (picked.size < width && left.length > 0) {
    const weights = left.map((item) => Math.exp((item.score - ranked[0].score) / 2));
    let mark = random() * weights.reduce((sum, value) => sum + value, 0);
    let index = 0;
    while (index < left.length - 1 && (mark -= weights[index]) > 0) index += 1;
    const [item] = left.splice(index, 1);
    picked.set(actionKey(item.action), item);
  }
  return [...picked.values()];
}

function branch(table: Table, at: number, random: () => number): Branch | undefined {
  const picked = pickCandidates(table, random);
  if (picked.length < 2) return undefined;
  group += 1;
  const result: Branch = { at, options: [] };
  for (const { action } of picked) {
    const side = table.fork();
    step(side, action);
    while (!side.state.completed)
      step(side, follow(side.view())[0].action);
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
console.log(
  `${games} 局 ${group} 组，每局 ${((performance.now() - began) / games).toFixed(1)} 毫秒`
);

/**
 * 产生拟合手牌推断用的牌谱：每队从多种打法里抽一种，避免只适应一种对手。
 *
 * 用法：npx vite-node --script scripts/inference-games.ts --start=30300000 --games=1000 --out=文件.jsonl
 *   [--mix=current:35,formula:20,old:10,random:15,casual:20] [--old=历史版本打包文件] [--worlds=12]
 *   current  当前策略（为省时间减少推演副数）；formula 只用评估公式
 *   vnext    旧策略 normal-vNext，很慢，只用来检验
 *   casual   不用本项目的公式：只看剩几手和牌的大小，性格（怕拆牌、舍不得大牌、爱炸）随机
 *   old      历史版本；random 只用评估公式，且参数大幅随机扰动
 * 除 old、vnext、casual 外，每队再抽一个偏离率（0、10%、25%）和参数扰动，模拟习惯不同的玩家。
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { Event } from "../../packages/guandan-core/src/platform/types";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import { applyAction, type TurnAction } from "../../packages/guandan-core/src/games/guandan/turns";
import {
  DEFAULT_PARAMETERS,
  type TacticalParameters
} from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import {
  chooseTacticalBotAction,
  rankTacticalActions,
  rankTacticalDecisions,
  type TacticalView
} from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import {
  createHandModel,
  rankIndex
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import {
  isBombType,
  PARTNER,
  TURN_ORDER
} from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import { quickSplit } from "../../packages/guandan-core/src/games/guandan/tactical/quick-split";
import { normalVNextStrategy } from "./strategy-arena-runner";
import { dealOf, encodeAction, Table } from "./value-log";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const start = Number(option("start", "30300000"));
const games = Number(option("games", "100"));
const out = option("out", "games.jsonl");
const worlds = Number(option("worlds", "12"));
const mix = option("mix", "current:35,formula:20,old:10,random:15,casual:20")
  .split(",")
  .map((item) => item.split(":"))
  .map(([name, weight]) => [name, Number(weight)] as const);
const oldFile = option("old", "");
const old = oldFile
  ? ((await import(pathToFileURL(oldFile).href)) as {
      chooseTacticalBotAction: typeof chooseTacticalBotAction;
    })
  : undefined;

function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

type Chooser = (view: TacticalView, game: TableGame) => { readonly action: TurnAction } | undefined;

/** 随意的玩家：每种出法按“剩几手、用掉多大的牌、是否用炸弹”打分，各项轻重因人而异。 */
function casualChooser(random: () => number): Chooser {
  const between = (low: number, high: number) => low + (high - low) * random();
  const perStrength = between(0.02, 0.2);
  const eagerness = between(-0.6, 1);
  const bombCost = between(0.3, 3);
  const urgentBomb = between(0, 3);
  const yielding = between(0.3, 3);
  const noise = between(0.05, 0.5);
  return (view) => {
    const levelIndex = rankIndex(view.levelRank);
    const mate = PARTNER[view.selfSeat];
    const foeLeft = Math.min(
      ...TURN_ORDER.filter((seat) => seat !== view.selfSeat && seat !== mate)
        .map((seat) => view.remainingCardCounts[seat])
        .filter((count) => count > 0)
    );
    const groupsAfter = (used: ReadonlySet<string>) => {
      const rest = view.selfHand.filter((card) => !used.has(card.id));
      const split = quickSplit(createHandModel(rest, view.levelRank), levelIndex);
      return split.groups.length - split.bombs.length;
    };
    const before = groupsAfter(new Set());
    let best: { action: TurnAction; score: number } | undefined;
    for (const { action } of rankTacticalActions(view, DEFAULT_PARAMETERS, 40)) {
      let score = noise * random();
      if (action.type === "play") {
        const { type, comparisonKey } = action.interpretation;
        score += before - groupsAfter(new Set(action.cardIds)) - 1;
        if (action.cardIds.length === view.selfHand.length) score += 100;
        else if (isBombType(type)) score += (foeLeft <= 10 ? urgentBomb : 0) - bombCost;
        else score -= perStrength * Math.max(0, (comparisonKey.at(-1) ?? 0) - 6);
        if (view.highest) score += eagerness;
        if (view.highestSeat === mate) score -= yielding;
      }
      if (!best || score > best.score) best = { action, score };
    }
    return best;
  };
}

/** 抽一种打法；同队两人相同。 */
function styleOf(random: () => number): { readonly name: string; readonly choose: Chooser } {
  let point = random() * mix.reduce((sum, [, weight]) => sum + weight, 0);
  const name = (mix.find(([, weight]) => (point -= weight) < 0) ?? mix[0])[0];
  const gaussian = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const explore = [0, 0, 0.1, 0.25][Math.floor(random() * 4)];
  const spread = name === "random" ? 0.6 : random() < 0.5 ? 0 : 0.25;
  const parameters = Object.fromEntries(
    Object.entries(DEFAULT_PARAMETERS).map(([key, value]: [string, number]) => [
      key,
      ["worlds", "inferenceTrust", "inferenceInFormula", "valueWeight", "headBonus"].includes(key)
        ? value
        : value * Math.exp(spread * gaussian())
    ])
  ) as unknown as TacticalParameters;
  const settings = { ...parameters, worlds };
  if (name === "old" && old) return { name, choose: (view) => old.chooseTacticalBotAction(view) };
  if (name === "vnext") return { name, choose: (_, game) => normalVNextStrategy.choose(game) };
  if (name === "casual") return { name, choose: casualChooser(random) };
  const searching = name === "current";
  return {
    name,
    choose(view) {
      const exploring = random() < explore;
      const limit = exploring ? 8 : 1;
      const ranked = searching
        ? rankTacticalDecisions(view, settings, limit)
        : rankTacticalActions(view, parameters, limit);
      if (!exploring || ranked[0].score > 10) return ranked[0];
      // 按得分软选择：像是合理的另一种打法。
      const weights = ranked.map((item) => Math.exp((item.score - ranked[0].score) / 0.5));
      let left = random() * weights.reduce((sum, value) => sum + value, 0);
      return ranked.find((_, index) => (left -= weights[index]) < 0) ?? ranked[0];
    }
  };
}

writeFileSync(out, "");
let lines: string[] = [];
for (let seed = start; seed < start + games; seed += 1) {
  const random = generator(seed);
  const teams = [styleOf(random), styleOf(random)];
  const table = new Table(createTableGame(seed, dealOf(seed)));
  const actions: (0 | number[])[] = [];
  const events: Event[] = [];
  while (!table.state.completed) {
    const { current } = table.state;
    const pick = teams[current === "east" || current === "west" ? 0 : 1].choose(table.view(), {
      ...table.game,
      state: table.state,
      publicEvents: [...events]
    });
    if (!pick) throw new Error(`${seed}: 没有动作`);
    actions.push(encodeAction(pick.action, table));
    const result = applyAction(table.state, pick.action);
    if (!result.ok) throw new Error(`${seed}: ${result.code}`);
    events.push({
      sequence: events.length,
      type: "action.applied",
      actorId: current,
      payload: { action: pick.action }
    });
    table.advance(pick.action, result.state);
  }
  lines.push(JSON.stringify({ seed, styles: teams.map((team) => team.name), actions }));
  if (lines.length >= 50 || seed === start + games - 1) {
    appendFileSync(out, `${lines.join("\n")}\n`);
    lines = [];
  }
}

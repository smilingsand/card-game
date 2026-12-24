/**
 * 配合检查：在真实对局的决策点上，把策略的首选换成另一种出法，其余各步仍由同一策略
 * 打完，比较升级数。单个样本噪声很大，按情形分组平均后才能看出系统性错误。
 * 这里可以看到真实手牌，只用于离线复盘。
 *
 * 用法见 inference-lab.ts：--module=<打包文件> --start=33000000 --deals=300 [--parameters=文件.json]
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  applyAction,
  createTableGame,
  type Seat,
  type TableGame,
  type TacticalDecision,
  type TacticalParameters,
  type TacticalView,
  type TurnAction
} from "@card-game/guandan-core";
import { dealFor, estimate, levelSwing, teamOf } from "./strategy-arena-runner";
import { tacticalView } from "./strategy-arena-strategies";

interface RankingModule {
  readonly rankTacticalActions: (
    view: TacticalView,
    parameters?: TacticalParameters,
    limit?: number
  ) => readonly TacticalDecision[];
}
const options = Object.fromEntries(
  process.argv.slice(2).flatMap((part) => {
    const match = /^--([^=]+)=(.*)$/.exec(part);
    return match ? [[match[1], match[2]]] : [];
  })
) as Record<string, string | undefined>;
const start = Number(options.start ?? 33_000_000);
const deals = Number(options.deals ?? 100);
/** 每局抽查几个决策点。 */
const probes = Number(options.probes ?? 6);
/** 只看得分差距在此以内的替代出法，差得更多的多半确实不好。 */
const margin = Number(options.margin ?? 1);
const strategy = (await import(pathToFileURL(options.module ?? "").href)) as RankingModule;
const parameters: TacticalParameters | undefined =
  options.parameters && JSON.parse(readFileSync(options.parameters, "utf8")).parameters;

const PARTNER: Readonly<Record<Seat, Seat>> = {
  east: "west",
  west: "east",
  south: "north",
  north: "south"
};
const ORDER: readonly Seat[] = ["east", "north", "west", "south"];
const rank = (game: TableGame, limit?: number) =>
  strategy.rankTacticalActions(tacticalView(game), parameters, limit);

function advance(game: TableGame, action: TurnAction): TableGame {
  const result = applyAction(game.state, action);
  if (!result.ok) throw new Error(result.code);
  const sequence = game.publicEvents.length;
  return {
    ...game,
    state: result.state,
    publicEvents: [
      ...game.publicEvents,
      { sequence, type: "action.applied", actorId: action.actor, payload: { action } }
    ]
  };
}
function finish(game: TableGame): readonly Seat[] {
  let table = game;
  while (!table.state.completed) table = advance(table, rank(table, 1)[0].action);
  return table.state.finished;
}

const few = (cards: number) =>
  cards <= 2 ? "1-2" : cards <= 5 ? "3-5" : cards <= 10 ? "6-10" : "11+";
const groups = new Map<string, number[]>();
const note = (key: string, value: number) => {
  const list = groups.get(key);
  if (list) list.push(value);
  else groups.set(key, [value]);
};
const lengthOf = (action: TurnAction) => (action.type === "play" ? action.cardIds.length : 0);
const isBomb = (action: TurnAction) =>
  action.type === "play" && /bomb|flush|jokers/.test(action.interpretation.type);

for (let seed = start; seed < start + deals; seed += 1) {
  const states: TableGame[] = [];
  let game: TableGame = createTableGame(seed, dealFor(seed));
  while (!game.state.completed) {
    states.push(game);
    game = advance(game, rank(game, 1)[0].action);
  }
  for (let probe = 0; probe < probes; probe += 1) {
    // 固定的伪随机取点，保证可复现。
    const table = states[(seed * 31 + probe * 7919) % states.length];
    const self = table.state.current;
    const ranked = rank(table);
    const best = ranked[0];
    if (!best || ranked.length < 2 || best.score > 10) continue;
    const left = (seat: Seat) => table.state.hands[seat].length;
    const mate = PARTNER[self];
    const place = ORDER.indexOf(self);
    const foes = [ORDER[(place + 1) % 4], ORDER[(place + 3) % 4]]
      .map(left)
      .filter((count) => count > 0);
    const { highestSeat } = table.state;
    const swing = (item: TacticalDecision) =>
      levelSwing(finish(advance(table, item.action)), teamOf(self));
    const compare = (key: string, other: TacticalDecision | undefined) => {
      if (!other || best.score - other.score > margin) return;
      const delta = swing(other) - swing(best);
      note(key, delta);
      note(`${key}｜队友剩${few(left(mate))}`, delta);
      note(`${key}｜对手最少${few(Math.min(...foes))}`, delta);
    };
    const pass = ranked.find((item) => item.action.type === "pass");
    const play = ranked.find((item) => item.action.type === "play" && !isBomb(item.action));
    const bomb = ranked.find((item) => isBomb(item.action));
    if (highestSeat) {
      const holder =
        highestSeat === mate
          ? "队友持牌"
          : highestSeat === ORDER[(place + 3) % 4]
            ? "上家持牌"
            : "下家持牌";
      if (best === pass) {
        compare(`${holder}：过→跟`, play);
        if (highestSeat !== mate) compare(`${holder}：过→炸`, bomb);
      } else if (isBomb(best.action)) compare(`${holder}：炸→过`, pass);
      else compare(`${holder}：跟→过`, pass);
    } else if (left(mate) > 0) {
      const need = left(mate);
      const feeds = (item: TacticalDecision) =>
        lengthOf(item.action) === need && !isBomb(item.action);
      if (need <= 5) {
        const feeding = ranked.find(feeds);
        const other = ranked.find((item) => !feeds(item));
        if (feeds(best)) compare("领牌：送牌→不送", other);
        else compare("领牌：不送→送牌", feeding);
      }
      const size = lengthOf(best.action);
      compare(
        `领牌：换牌型（现出${size}张）`,
        ranked.find((item) => lengthOf(item.action) !== size)
      );
    }
  }
}
console.log("替代出法比首选多得的级数（正数表示首选有系统性错误）");
for (const [key, values] of [...groups].sort(([left], [right]) => (left < right ? -1 : 1))) {
  if (values.length < 30) continue;
  const { mean, low, high } = estimate(values);
  const flag = low > 0 ? " ←" : "";
  console.log(
    `${key}：${values.length} 次，${mean.toFixed(3)}（${low.toFixed(3)} 至 ${high.toFixed(3)}）${flag}`
  );
}

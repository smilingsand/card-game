/**
 * 把 mistake-games.ts 的牌谱展开成一行一个“v2 的选择 对 替代出法”，附上当时可见的情形和出法特征，
 * 供归类分析。gain 是替代出法比 v2 的选择多得的升级数（正数表示 v2 选错了）。
 * 用法（在 frontend 目录）：npx vite-node --script scripts/mistake-rows.ts -- --in=牌谱,牌谱 --out=文件
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { Card, TableGame, TurnAction } from "@card-game/guandan-core";
import {
  uniformGroupCosts,
  HandPlanner
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-planner";
import {
  createHandModel,
  isWildcard,
  RANKS
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import {
  isBombType,
  TURN_ORDER
} from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import { playOf } from "../../packages/guandan-core/src/games/guandan/tactical/candidates";
import { prepare } from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import type { MistakeGame } from "./mistake-games-worker";
import { readOptions } from "./strategy-options";
import { teamOf } from "./strategy-arena-runner";
import { tacticalView } from "./strategy-arena-strategies";
import { decodeMove, newGame, step } from "./strategy-replay";

const SUIT: Readonly<Record<string, string>> = {
  spades: "♠",
  hearts: "♥",
  diamonds: "♦",
  clubs: "♣",
  joker: ""
};
const face = (card: Card) =>
  SUIT[card.suit] + card.rank.replace("small-joker", "小王").replace("big-joker", "大王");
const show = (cards: readonly Card[]) =>
  [...cards]
    .sort((left, right) => RANKS.indexOf(right.rank) - RANKS.indexOf(left.rank))
    .map(face)
    .join(" ");

/** 一种出法打完之后的情形，只用自己的手牌和公开信息。 */
function describe(game: TableGame, action: TurnAction, situation: ReturnType<typeof prepare>) {
  const level = game.levelRank!;
  const { cards, evaluator, levelIndex, current, memory } = situation;
  const used = new Set(action.type === "play" ? action.cardIds : []);
  const after = createHandModel(
    cards.filter((card) => !used.has(card.id)),
    level
  );
  const planner = new HandPlanner(levelIndex, uniformGroupCosts());
  const groups = planner.plan(after);
  const play = action.type === "play" ? playOf(action.interpretation) : undefined;
  const spent = cards.filter((card) => used.has(card.id));
  const foes = [1, 3].map(
    (offset) => TURN_ORDER[(TURN_ORDER.indexOf(game.state.current) + offset) % 4]
  );
  return {
    text: play ? show(spent) : "过",
    type: play?.type ?? "pass",
    size: play?.size ?? 0,
    strength: play?.strength ?? 0,
    bomb: Number(!!play && isBombType(play.type)),
    wilds: spent.filter((card) => isWildcard(card, level)).length,
    jokers: spent.filter((card) => card.suit === "joker").length,
    control: play ? evaluator.control(play) : current ? evaluator.control(current) : 0,
    bombRisk: play ? 1 - foes.reduce((none, seat) => none * (1 - memory.bombs(seat, play)), 1) : 0,
    left: after.size,
    groups: groups.length,
    bombsLeft: groups.filter((group) => isBombType(group.type)).length,
    cost: evaluator.planner.cost(after),
    route: evaluator.finishRoute(after).route,
    leftWilds: after.wilds,
    leftJokers: after.counts[13] + after.counts[14]
  };
}

const options = readOptions(process.argv.slice(2));
const out = options.text("out", "../temp/strategy-lab/rows.jsonl");
writeFileSync(out, "");
for (const file of options.text("in", "").split(",")) {
  const rows: string[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    const record = JSON.parse(line) as MistakeGame;
    const points = new Map(record.points.map((point) => [point.at, point]));
    let game = newGame(record.seed);
    record.moves.forEach((move, at) => {
      const point = points.get(at);
      if (point) {
        const view = tacticalView(game);
        const { state } = game;
        const self = TURN_ORDER.indexOf(state.current);
        const seats = [0, 1, 2, 3].map((offset) => TURN_ORDER[(self + offset) % 4]);
        const holder = state.highestSeat ? seats.indexOf(state.highestSeat) : 0;
        const sign = teamOf(state.current) === "eastWest" ? 1 : -1;
        const situation = prepare(view, DEFAULT_PARAMETERS);
        const base = {
          seed: record.seed,
          at,
          seat: state.current,
          level: game.levelRank,
          /** 0 领牌，1 下家、2 队友、3 上家持牌。 */
          holder,
          counts: seats.map((seat) => state.hands[seat].length),
          table: state.highest
            ? {
                ...playOf(state.highest),
                text: show(state.highest.cardIds.map((id) => game.cardsById.get(id)!))
              }
            : undefined,
          hand: show(situation.cards),
          finished: state.finished.map((seat) => seats.indexOf(seat)),
          before: describe(game, { type: "pass", actor: state.current }, situation),
          chosen: describe(game, decodeMove(game, point.options[0]), situation),
          swing: record.swing * sign
        };
        for (const { index, swing } of point.tried)
          rows.push(
            JSON.stringify({
              ...base,
              gap: point.scores[0] - point.scores[index],
              index,
              near: point.scores.filter((score) => point.scores[0] - score < 0.8).length,
              other: describe(game, decodeMove(game, point.options[index]), situation),
              gain: (swing - record.swing) * sign,
              head: (Math.sign(swing) - Math.sign(record.swing)) * sign * 0.5
            })
          );
      }
      game = step(game, decodeMove(game, move));
    });
  }
  appendFileSync(out, rows.map((row) => `${row}\n`).join(""));
}

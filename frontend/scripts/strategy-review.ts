/**
 * 输局复盘：当前策略与只用评估公式的策略对战，挑出输掉的局，逐手检查当前策略的选择。
 * 每个候选都在随机重发的隐藏手牌上、由评估公式策略打完；先少量初筛，可疑的再用另一批牌复查。
 * 用法（在 frontend 目录）：npx vite-node --script scripts/strategy-review.ts <起始种子> <输局数> <输出文件>
 */
import { closeSync, openSync, writeSync } from "node:fs";
import { constants, setPriority } from "node:os";
import {
  DEFAULT_PARAMETERS,
  shuffleDeck,
  type Seat,
  type TableGame,
  type TurnAction
} from "@card-game/guandan-core";
import {
  chooseTacticalBotAction,
  rankTacticalActions
} from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import { handOf, levelSwing, teamOf } from "./strategy-arena-runner";
import { tacticalView } from "./strategy-arena-strategies";
import { newGame, settled, step } from "./strategy-replay";

setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
const [start, wanted, output] = process.argv.slice(2);
const QUICK = { ...DEFAULT_PARAMETERS, worlds: 0, endgameCards: 0 };
const SEATS: readonly Seat[] = ["east", "north", "west", "south"];
const SCREEN = 10;
const CONFIRM = 50;
const SUIT: Readonly<Record<string, string>> = {
  spades: "s",
  hearts: "h",
  diamonds: "d",
  clubs: "c",
  joker: ""
};

const quick = (game: TableGame) => chooseTacticalBotAction(tacticalView(game), QUICK)!.action;
const value = (game: TableGame, seat: Seat) => {
  let at = game;
  while (!settled(at)) at = step(at, quick(at));
  const swing = levelSwing(at.state.finished, teamOf(seat));
  return swing + Math.sign(swing);
};
function reshuffle(game: TableGame, seed: number): TableGame {
  const others = SEATS.filter((seat) => seat !== game.state.current);
  const hidden = shuffleDeck(
    others.flatMap((seat) => handOf(game, seat)),
    seed
  ).map((card) => card.id);
  const hands = { ...game.state.hands };
  for (const seat of others) hands[seat] = hidden.splice(0, game.state.hands[seat].length);
  return { ...game, state: { ...game.state, hands } };
}
const show = (game: TableGame, action: TurnAction) =>
  action.type === "pass"
    ? "过"
    : `${action.interpretation.type} ${action.cardIds
        .map((id) => game.cardsById.get(id)!)
        .map(
          (card) =>
            card.rank.replace("small-joker", "小王").replace("big-joker", "大王") + SUIT[card.suit]
        )
        .join(" ")}`;
/** 两种出法在同一批重发牌上的平均差（后者减前者）与标准误。 */
function compare(game: TableGame, from: TurnAction, to: TurnAction, seed: number, worlds: number) {
  const seat = game.state.current;
  const gaps = Array.from({ length: worlds }, (_, world) => {
    const at = reshuffle(game, (seed + world * 7919) >>> 0);
    return value(step(at, to), seat) - value(step(at, from), seat);
  });
  const mean = gaps.reduce((sum, gap) => sum + gap, 0) / worlds;
  const spread = gaps.reduce((sum, gap) => sum + (gap - mean) ** 2, 0) / (worlds - 1);
  return { mean, error: Math.sqrt(spread / worlds) };
}

const file = openSync(output, "w");
let lost = 0;
let checked = 0;
for (let seed = Number(start); lost < Number(wanted); seed += 1) {
  const side = seed % 2 ? "eastWest" : "northSouth";
  const mine: { game: TableGame; action: TurnAction }[] = [];
  let game = newGame(seed);
  while (!settled(game)) {
    const own = teamOf(game.state.current) === side;
    const action = own ? chooseTacticalBotAction(tacticalView(game))!.action : quick(game);
    if (own) mine.push({ game, action });
    game = step(game, action);
  }
  if (levelSwing(game.state.finished, side) > 0) continue;
  lost += 1;
  for (const [index, { game: at, action }] of mine.entries()) {
    const options = rankTacticalActions(tacticalView(at), QUICK, 5);
    if (options.length < 2 || options[0].score > 10) continue;
    checked += 1;
    const chosen = show(at, action);
    let best: { action: TurnAction; mean: number } | undefined;
    for (const { action: other } of options) {
      if (show(at, other) === chosen) continue;
      const { mean } = compare(at, action, other, seed * 131 + index, SCREEN);
      if (mean > (best?.mean ?? 0.6)) best = { action: other, mean };
    }
    if (!best) continue;
    const again = compare(at, action, best.action, seed * 131 + index + 900_001, CONFIRM);
    if (again.mean < 2 * again.error || again.mean < 0.25) continue;
    const { state } = at;
    writeSync(
      file,
      `${JSON.stringify({
        seed,
        turn: at.publicEvents.length,
        seat: state.current,
        level: at.levelRank,
        gap: Number(again.mean.toFixed(2)),
        error: Number(again.error.toFixed(2)),
        table: state.highest
          ? `${state.highestSeat} ${state.highest.type} ${state.highest.comparisonKey.at(-1)}`
          : "领牌",
        chosen,
        better: show(at, best.action),
        quick: show(at, options[0].action),
        left: SEATS.map((seat) => `${seat}:${state.hands[seat].length}`).join(" "),
        hand: handOf(at, state.current)
          .map(
            (card) =>
              card.rank.replace("small-joker", "小王").replace("big-joker", "大王") +
              SUIT[card.suit]
          )
          .sort()
          .join(" ")
      })}\n`
    );
  }
}
closeSync(file);
console.log(`复盘 ${lost} 个输局、${checked} 个决策`);

/** mistake-review.ts 的子进程，用法见那里。 */
import { appendFileSync, readFileSync } from "node:fs";
import type { Seat, TableGame, TurnAction } from "@card-game/guandan-core";
import {
  isWildcard,
  rankIndex,
  suitIndex,
  type HandModel
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import {
  DEFAULT_PARAMETERS,
  FORMULA_PARAMETERS
} from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import { TURN_ORDER } from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import {
  prepare,
  rankTacticalActions,
  rankTacticalDecisions
} from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import { assumeWorlds } from "../../packages/guandan-core/src/games/guandan/tactical/worlds";
import type { MistakeGame } from "./mistake-games-worker";
import { readOptions } from "./strategy-options";
import { levelSwing, teamOf } from "./strategy-arena-runner";
import { tacticalView } from "./strategy-arena-strategies";
import { decodeMove, newGame, settled, step } from "./strategy-replay";

const options = readOptions(process.argv.slice(2));
const job = options.integer("job", 0, 0);
const jobs = options.integer("jobs", 1, 1);
const file = `${options.text("out", "")}.${job}`;
/** 先用 screen 副牌初筛，看着更好的再用另外 confirm 副牌复查；复查的数字才算数。 */
const screen = options.integer("screen", 48, 2);
const confirm = options.integer("confirm", 200, 2);
const margin = Number(options.text("margin", "0.5"));
const limit = options.integer("limit", 1_000_000, 1);
const skip = options.integer("skip", 0, 0);
/** 续打用公式打法（快）或完整的 v2（慢，更可信）。 */
const full = options.text("finish", "formula") === "v2";
/** 只查四家剩牌合计不超过它、或已有人走完的局面；0 表示都查。 */
const most = options.integer("most", 0, 0);
const only = options.text("only", "");
/** 指定要查的决策点；带上名次时只比较那一种出法，并直接用全部牌面，不再初筛。 */
const wanted = only
  ? new Map(
      only.split(",").map((item) => {
        const [seed, at, index] = item.split(":");
        return [`${seed}:${at}`, index === undefined ? undefined : Number(index)];
      })
    )
  : undefined;

const next = (game: TableGame): TurnAction =>
  (full
    ? rankTacticalDecisions(tacticalView(game), DEFAULT_PARAMETERS, 1)
    : rankTacticalActions(tacticalView(game), FORMULA_PARAMETERS, 1))[0].action;
function outcome(game: TableGame, action: TurnAction): number {
  const team = teamOf(game.state.current);
  let at = step(game, action);
  while (!settled(at)) at = step(at, next(at));
  return levelSwing(at.state.finished, team);
}

/** 按 v2 的推断重发 count 副隐藏牌；自己的手牌和公开信息不变。 */
function redeal(game: TableGame, count: number): readonly TableGame[] {
  const view = tacticalView(game);
  const { memory, levelIndex } = prepare(view, DEFAULT_PARAMETERS);
  const level = view.levelRank;
  const self = game.state.current;
  const seats = [1, 2, 3].map((offset) => TURN_ORDER[(TURN_ORDER.indexOf(self) + offset) % 4]);
  const hidden = seats.flatMap((seat) =>
    game.state.hands[seat].map((id) => game.cardsById.get(id)!)
  );
  const worlds = assumeWorlds(
    count,
    {
      self,
      level,
      levelIndex,
      remaining: view.remainingCardCounts,
      publicActions: view.publicActions ?? [],
      memory
    },
    { draftWorlds: count * 3, draftTrust: DEFAULT_PARAMETERS.draftTrust }
  );
  return worlds.map(({ hands: models }) => {
    const left = models.map((model): HandModel => ({
      ...model,
      counts: model.counts.slice(),
      suits: model.suits.slice()
    }));
    const dealt: string[][] = [[], [], []];
    for (const card of hidden) {
      const rank = rankIndex(card.rank);
      const suit = suitIndex(card.suit);
      const at = left.findIndex((model) =>
        isWildcard(card, level)
          ? model.wilds > 0
          : suit >= 0
            ? model.suits[suit * 13 + rank] > 0
            : model.counts[rank] > 0
      );
      if (isWildcard(card, level)) left[at].wilds -= 1;
      else if (suit >= 0) left[at].suits[suit * 13 + rank] -= 1;
      else left[at].counts[rank] -= 1;
      dealt[at].push(card.id);
    }
    const hands = { ...game.state.hands } as Record<Seat, readonly string[]>;
    seats.forEach((seat, index) => (hands[seat] = dealt[index]));
    return { ...game, state: { ...game.state, hands } };
  });
}

function gaps(worlds: readonly TableGame[], from: TurnAction, to: TurnAction) {
  const values = worlds.map((world) => outcome(world, to) - outcome(world, from));
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const spread = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return { mean, error: Math.sqrt(spread / values.length) };
}

let count = -1;
let done = 0;
for (const input of options.text("in", "").split(","))
  for (const line of readFileSync(input, "utf8").split("\n")) {
    if (!line) continue;
    const record = JSON.parse(line) as MistakeGame;
    const points = new Map(record.points.map((point) => [point.at, point]));
    let game = newGame(record.seed);
    for (const [at, move] of record.moves.entries()) {
      const point = points.get(at);
      const total = Object.values(game.state.hands).reduce((sum, hand) => sum + hand.length, 0);
      const inside = most === 0 || total <= most || game.state.finished.length > 0;
      if (point && inside && (!wanted || wanted.has(`${record.seed}:${at}`))) {
        count += 1;
        if (count >= skip && count < limit && count % jobs === job) {
          const decode = (index: number) => decodeMove(game, point.options[index]);
          const chosen = decode(0);
          const target = wanted?.get(`${record.seed}:${at}`);
          if (target !== undefined) {
            const again = gaps(redeal(game, confirm), chosen, decode(target));
            appendFileSync(
              file,
              `${JSON.stringify({ seed: record.seed, at, first: [], best: target, again })}\n`
            );
            done += 1;
          }
          const near = (target === undefined ? point.scores : [])
            .map((score, index) => ({ gap: point.scores[0] - score, index }))
            .slice(1, 5)
            .filter(({ gap }) => gap < margin);
          if (near.length > 0) {
            const worlds = redeal(game, screen + confirm);
            const first = near.map(({ index, gap }) => ({
              index,
              gap,
              ...gaps(worlds.slice(0, screen), chosen, decode(index))
            }));
            const best = first.reduce((left, right) => (right.mean > left.mean ? right : left));
            const promising = best.mean > 0.15 && best.mean > best.error;
            const again = promising
              ? gaps(worlds.slice(screen), chosen, decode(best.index))
              : undefined;
            appendFileSync(
              file,
              `${JSON.stringify({ seed: record.seed, at, first, best: best.index, again })}\n`
            );
            done += 1;
          }
        }
      }
      game = step(game, decodeMove(game, move));
    }
  }
console.log(`进程 ${job}：检查 ${done} 个决策点`);

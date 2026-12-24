/**
 * 离线训练共用：推进牌局、把牌谱压成一行文字、再还原。
 * 牌谱每行一局：种子、每一手的牌（牌在整副牌里的序号），以及若干局面下各候选打完后的结果。
 */
import {
  applyAction,
  createTableGame,
  generateDeck,
  recognizePatterns,
  type Card,
  type TableGame,
  type TurnAction
} from "@card-game/guandan-core";
import { dealFor, teamOf } from "./strategy-arena-runner";

/** 牌的序号数组，末尾一个数是所选解释在识别结果中的位置；空数组为过牌。 */
export type MoveCode = readonly number[];
export interface OptionLabel {
  readonly move: MoveCode;
  /** 出牌方一队的升级数，打完或胜负已定时取得。 */
  readonly swing: number;
  /** 生成时策略实际选了它。 */
  readonly chosen?: 1;
}
export interface GameRecord {
  readonly seed: number;
  readonly moves: readonly MoveCode[];
  readonly picks: readonly { readonly at: number; readonly options: readonly OptionLabel[] }[];
}

const CARD_INDEX = new Map(
  generateDeck({ deckCount: 2, includeJokers: true }).map((card, index) => [card.id, index])
);
const CARD_IDS = [...CARD_INDEX.keys()];

export function step(game: TableGame, action: TurnAction): TableGame {
  const result = applyAction(game.state, action);
  if (!result.ok) throw new Error(result.code);
  return {
    ...game,
    state: result.state,
    publicEvents: [
      ...game.publicEvents,
      {
        sequence: game.publicEvents.length,
        type: "action.applied",
        actorId: action.actor,
        payload: { action }
      }
    ]
  };
}

/** 头游和二游同队时胜负已定，不必打完。 */
export const settled = ({ state }: TableGame): boolean =>
  !!state.completed ||
  (state.finished.length === 2 && teamOf(state.finished[0]) === teamOf(state.finished[1]));

export const newGame = (seed: number) => createTableGame(seed, dealFor(seed));

const recognize = (game: TableGame, ids: readonly string[]) => {
  const found = recognizePatterns(
    ids.map((id) => game.cardsById.get(id) as Card),
    game.levelRank!
  );
  if (!found.ok) throw new Error("牌谱中的牌无法识别");
  return found.interpretations;
};

export function encodeMove(game: TableGame, action: TurnAction): MoveCode {
  if (action.type === "pass") return [];
  const { type, comparisonKey } = action.interpretation;
  const index = recognize(game, action.cardIds).findIndex(
    (item) => item.type === type && item.comparisonKey.at(-1) === comparisonKey.at(-1)
  );
  return [...action.cardIds.map((id) => CARD_INDEX.get(id)!), index];
}

export function decodeMove(game: TableGame, move: MoveCode): TurnAction {
  const actor = game.state.current;
  if (move.length === 0) return { type: "pass", actor };
  const cardIds = move.slice(0, -1).map((index) => CARD_IDS[index]);
  return { type: "play", actor, cardIds, interpretation: recognize(game, cardIds)[move.at(-1)!] };
}

/** 整局牌谱与分叉；swing 都是东西方的升级数。 */
export interface LineRecord {
  readonly seed: number;
  readonly moves: readonly MoveCode[];
  readonly swing: number;
  readonly branches: readonly {
    readonly at: number;
    readonly moves: readonly MoveCode[];
    readonly swing: number;
  }[];
}

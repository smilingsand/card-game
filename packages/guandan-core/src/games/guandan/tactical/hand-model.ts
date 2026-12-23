// Shared Guandan core source.
/** 手牌的计数表示。逢人配单独计数，不混入点数和花色。 */
import type { Card, Rank, Suit } from "../../../platform/types";

export type LevelRank = Exclude<Rank, "small-joker" | "big-joker">;

/** 点数下标：0–12 为 2–A，13 小王，14 大王。 */
export const RANKS: readonly Rank[] = [
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "10",
  "J",
  "Q",
  "K",
  "A",
  "small-joker",
  "big-joker",
];
export const ACE = 12;
export const SMALL_JOKER = 13;
export const BIG_JOKER = 14;
export const RANK_COUNT = 15;
const SUITS: readonly Suit[] = ["spades", "hearts", "diamonds", "clubs"];

const RANK_INDEX = new Map(RANKS.map((rank, index) => [rank, index]));
const SUIT_INDEX = new Map(SUITS.map((suit, index) => [suit, index]));

export const rankIndex = (rank: Rank): number => RANK_INDEX.get(rank)!;
export const suitIndex = (suit: Suit): number => SUIT_INDEX.get(suit) ?? -1;
export const isWildcard = (card: Card, level: LevelRank): boolean =>
  card.suit === "hearts" && card.rank === level;

/** 单张、对子、三张和炸弹的比较值，与规则层 comparisonKey 一致。 */
export const strengthOf = (rank: number, levelIndex: number): number =>
  rank === BIG_JOKER
    ? 17
    : rank === SMALL_JOKER
      ? 16
      : rank === levelIndex
        ? 15
        : rank + 2;

export interface HandModel {
  /** 各点数的非逢人配张数。 */
  readonly counts: Uint8Array;
  /** suits[花色 * 13 + 点数]，仅普通牌。 */
  readonly suits: Uint8Array;
  wilds: number;
  size: number;
}

export function createHandModel(
  cards: readonly Card[],
  level: LevelRank,
): HandModel {
  const hand: HandModel = {
    counts: new Uint8Array(RANK_COUNT),
    suits: new Uint8Array(52),
    wilds: 0,
    size: 0,
  };
  for (const card of cards) changeCard(hand, card, level, 1);
  return hand;
}

/** 就地加入（+1）或移除（-1）一张牌。 */
export function changeCard(
  hand: HandModel,
  card: Card,
  level: LevelRank,
  delta: 1 | -1,
): void {
  hand.size += delta;
  if (isWildcard(card, level)) {
    hand.wilds += delta;
    return;
  }
  const rank = rankIndex(card.rank);
  hand.counts[rank] += delta;
  const suit = suitIndex(card.suit);
  if (suit >= 0) hand.suits[suit * 13 + rank] += delta;
}

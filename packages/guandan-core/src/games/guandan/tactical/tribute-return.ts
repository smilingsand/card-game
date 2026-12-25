// Shared Guandan core source.
import type { Card } from "../../../platform/types";
import {
  createHandModel,
  rankIndex,
  strengthOf,
  type LevelRank,
} from "./hand-model";
import { DEFAULT_PARAMETERS } from "./parameters";
import { prepare } from "./tactical-bot";

/**
 * 每大一点的额外代价：理牌代价接近时还小牌，免得把有用的牌送给对手。
 * 由还贡配对测量（frontend/scripts/tribute-return-lab.ts）选定。
 */
const RANK_PRICE = 0.1;

/**
 * 还贡选牌：收下贡牌、还出这一张之后，剩下 27 张的理牌代价最低。
 * 只用自己的手牌和公开亮出的贡牌。
 */
export function chooseTributeReturn(
  hand: readonly Card[],
  tribute: Card,
  choices: readonly Card[],
  levelRank: LevelRank,
  rankPrice = RANK_PRICE,
): Card | undefined {
  const held = [...hand, tribute];
  const { planner } = prepare(
    {
      selfSeat: "south",
      levelRank,
      selfHand: hand,
      publicActions: [],
      remainingCardCounts: { east: 27, north: 27, west: 27, south: 27 },
    },
    DEFAULT_PARAMETERS,
  ).evaluator;
  return choices
    .map((card) => ({
      card,
      cost:
        planner.cost(
          createHandModel(
            held.filter((item) => item.id !== card.id),
            levelRank,
          ),
        ) +
        rankPrice * rankIndex(card.rank),
    }))
    .sort(
      (left, right) =>
        left.cost - right.cost || (left.card.id < right.card.id ? -1 : 1),
    )[0]?.card;
}

/** tactical-v1 的还贡：可还的牌里最小的一张。 */
export function lowestTributeReturn(
  choices: readonly Card[],
  levelRank: LevelRank,
): Card | undefined {
  const strength = (card: Card) =>
    strengthOf(rankIndex(card.rank), rankIndex(levelRank));
  return [...choices].sort(
    (left, right) =>
      strength(left) - strength(right) || left.id.localeCompare(right.id),
  )[0];
}

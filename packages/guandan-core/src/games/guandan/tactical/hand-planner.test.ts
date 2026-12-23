import { describe, expect, it } from "vitest";
import { generateDeck, shuffleDeck } from "../../../platform/deck";
import type { Card } from "../../../platform/types";
import { recognizePatterns } from "../patterns";
import {
  createHandModel,
  isWildcard,
  rankIndex,
  suitIndex,
  type LevelRank,
} from "./hand-model";
import { HandPlanner, uniformGroupCosts, type PlanGroup } from "./hand-planner";
import { cardsOf } from "./scenario-testkit";

const LEVEL: LevelRank = "2";
const planOf = (cards: readonly Card[], level: LevelRank = LEVEL) =>
  new HandPlanner(rankIndex(level), uniformGroupCosts()).plan(
    createHandModel(cards, level),
  );
const types = (groups: readonly PlanGroup[]) =>
  groups.map((group) => group.type).sort();

/** 按分组从手牌中取实体牌；取不出就说明分组有重复或遗漏。 */
function realize(
  cards: readonly Card[],
  groups: readonly PlanGroup[],
  level: LevelRank,
): readonly (readonly Card[])[] {
  const pool = [...cards];
  const take = (matches: (card: Card) => boolean) => {
    const index = pool.findIndex(matches);
    if (index < 0) throw new Error("分组使用了手里没有的牌");
    return pool.splice(index, 1)[0];
  };
  const result = [...groups]
    .sort((left, right) => Number(right.suit ?? -1) - Number(left.suit ?? -1))
    .map((group) => [
      ...group.ranks.map((rank) =>
        take(
          (card) =>
            !isWildcard(card, level) &&
            rankIndex(card.rank) === rank &&
            (group.suit === undefined || suitIndex(card.suit) === group.suit),
        ),
      ),
      ...Array.from({ length: group.wilds }, () =>
        take((card) => isWildcard(card, level)),
      ),
    ]);
  expect(pool).toEqual([]);
  return result;
}

describe("理牌", () => {
  it.each([
    ["A1", "3s 4h 5d 6c 7s 9h 9d", ["pair", "straight"]],
    ["A2", "5s 5h 6d 6c 7s 7h", ["three-consecutive-pairs"]],
    ["A3", "8s 8h 8d 9c 9s 9h", ["steel-plate"]],
    ["A4", "4s 4h 4d Kc Ks", ["three-with-pair"]],
    ["A5", "As 2c 3h 4d 5c 10s Jh Qd Kc Ah", ["straight", "straight"]],
    ["A6", "3s 4h 5d 6c 2h", ["straight"]],
    ["A7", "6s 6h 6d 2h", ["normal-bomb"]],
    ["A8", "5s 6s 7s 8s 9s 5h 5d", ["pair", "straight-flush"]],
  ])("%s：%s 分成 %j", (_id, hand, expected) => {
    expect(types(planOf(cardsOf(hand)))).toEqual(expected);
  });

  it("四王算作一手四王炸", () => {
    expect(types(planOf(cardsOf("sj sj bj bj 3s")))).toEqual([
      "four-jokers",
      "single",
    ]);
  });

  it("A9：随机整手牌的分组不重不漏且每组都是合法牌型", () => {
    const levels: readonly LevelRank[] = ["2", "7", "10", "A"];
    for (let seed = 1; seed <= 60; seed += 1) {
      const level = levels[seed % levels.length];
      const deck = shuffleDeck(
        generateDeck({ deckCount: 2, includeJokers: true }),
        seed,
      );
      const wilds = deck.filter((card) => isWildcard(card, level));
      const cards = [
        ...wilds.slice(0, seed % 3),
        ...deck.filter((card) => !isWildcard(card, level)),
      ].slice(0, 27 - (seed % 12));
      const groups = planOf(cards, level);
      realize(cards, groups, level).forEach((group, index) => {
        const recognized = recognizePatterns(group, level);
        // 最后一组是同花顺优先取牌后的结果；普通顺子若恰好同花只会更强。
        const wanted = [...groups].sort(
          (left, right) => Number(right.suit ?? -1) - Number(left.suit ?? -1),
        )[index].type;
        expect(
          recognized.ok &&
            recognized.interpretations.some(
              (item) =>
                item.type === wanted ||
                (wanted === "straight" && item.type === "straight-flush"),
            ),
        ).toBe(true);
      });
    }
  }, 30_000);

  it("手数不多于逐个点数直接出的手数", () => {
    for (let seed = 100; seed < 130; seed += 1) {
      const cards = shuffleDeck(
        generateDeck({ deckCount: 2, includeJokers: true }),
        seed,
      ).slice(0, 27);
      const naive = new Set(cards.map((card) => card.rank)).size;
      expect(planOf(cards).length).toBeLessThanOrEqual(naive);
    }
  });
});

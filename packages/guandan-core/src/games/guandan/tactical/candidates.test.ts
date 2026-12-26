import { describe, expect, it } from "vitest";
import { generateDeck, shuffleDeck } from "../../../platform/deck";
import { recognizePatterns } from "../patterns";
import { generateCandidates, outranks, playOf } from "./candidates";
import { createHandModel, isWildcard } from "./hand-model";
import { cardsOf } from "./scenario-testkit";

const generate = (text: string) => {
  const cards = cardsOf(text);
  return generateCandidates(cards, createHandModel(cards, "J"), "J");
};

describe("同一组牌有几种解释时取最大的", () => {
  it.each([
    ["同花顺，不是顺子", "3c 5c 6c 7c Jh", "straight-flush", 7],
    ["888 带 77，不是 777 带 88", "7c 7d 8c 8d Jh", "three-with-pair", 8],
    ["34567，不是 A2345", "3c 4d 5s Jh Jh", "straight", 7],
  ] as const)("%s", (_name, hand, type, strength) => {
    const whole = generate(hand).filter((item) => item.size === 5);
    expect(whole).toHaveLength(1);
    expect(whole[0]).toMatchObject({ type, strength });
  });

  it("混合手牌里每个候选都没有更大的解释", () => {
    const deck = generateDeck({ deckCount: 2, includeJokers: true });
    const wilds = deck.filter((card) => isWildcard(card, "J"));
    const rest = deck.filter((card) => !isWildcard(card, "J"));
    let checked = 0;
    for (let seed = 1; seed <= 8; seed += 1) {
      const cards = [
        ...wilds.slice(seed % 2),
        ...shuffleDeck(rest, seed).slice(0, 14),
      ];
      for (const item of generateCandidates(
        cards,
        createHandModel(cards, "J"),
        "J",
      )) {
        const read = recognizePatterns(item.cards, "J");
        if (!read.ok) throw new Error("候选不是合法牌型");
        const plays = read.interpretations.map(playOf);
        expect(plays).toContainEqual({
          type: item.type,
          size: item.size,
          strength: item.strength,
        });
        expect(plays.some((play) => outranks(play, item))).toBe(false);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(200);
  }, 30_000);
});

// Shared Guandan core source.
import { expect, test } from "vitest";
import type { Card, Rank, Suit } from "../../../platform/types";
import { canReturnTributeCard } from "../tribute";
import { chooseTributeReturn } from "./tribute-return";

const SUITS: Record<string, Suit> = {
  s: "spades",
  h: "hearts",
  d: "diamonds",
  c: "clubs",
};
const cards = (text: string): Card[] =>
  text.split(" ").map((item, index) => ({
    id: `${item}-${index}`,
    rank: item.slice(1) as Rank,
    suit: SUITS[item[0]],
    deckIndex: 0,
  })) as unknown as Card[];
const choose = (text: string, tribute: string) => {
  const hand = cards(text);
  return chooseTributeReturn(
    hand,
    { ...cards(tribute)[0], id: "tribute" },
    hand.filter((card) => canReturnTributeCard(card, "A")),
    "A",
  );
};
/** 与小牌连不成顺子的大牌。 */
const REST = "sK hK dK cK sQ hQ dQ cQ";

test("还贡不拆最小的炸弹，还多余的散牌", () => {
  // 旧选法一律还最小的牌，会拆掉四张 2。
  expect(
    choose(
      `s2 h2 d2 c2 ${REST} s4 h4 d4 s7 s9 h9 d9 c9 s10 h10 d10 c10 h5 c5 d5`,
      "sA",
    )?.rank,
  ).toBe("7");
});

test("还贡不拆三张和对子，还多余的散牌", () => {
  expect(
    choose(
      `s2 h2 d2 s3 h3 ${REST} s5 s8 h8 d8 c8 s9 h9 d9 c9 s10 h10 d10 c10 dQ`,
      "sA",
    )?.rank,
  ).toBe("5");
});

test("散牌代价相同时还较小的一张；手牌排列不影响选择", () => {
  const text = `s2 h6 ${REST} s8 h8 d8 c8 s9 h9 d9 c9 s10 h10 d10 c10 h4 d4 c4 s4 cQ`;
  expect(choose(text, "sA")?.rank).toBe("2");
  expect(choose(text.split(" ").reverse().join(" "), "sA")?.rank).toBe("2");
});

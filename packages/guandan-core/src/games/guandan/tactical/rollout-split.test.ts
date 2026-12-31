import { describe, expect, it } from "vitest";
import { generateDeck, shuffleDeck } from "../../../platform/deck";
import { createHandModel, strengthOf } from "./hand-model";
import { bombPower, bombSize, FULL, groupStrength, groupType } from "./playout";
import {
  LEVEL,
  looseCards,
  rolloutSplit,
  runSlots,
  SLOTS,
  STRAIGHT,
} from "./rollout-split";
import { cardsOf } from "./scenario-testkit";

const RANKS = "2 3 4 5 6 7 8 9 10 J Q K A".split(" ");
const split = (text: string, level = "2") =>
  rolloutSplit(
    createHandModel(cardsOf(text), level as "2"),
    RANKS.indexOf(level),
  );
const kinds = (groups: readonly number[]) =>
  groups.map((group) => [groupType(group), groupStrength(group)]);

describe("快速分手", () => {
  it("取顺子能消掉零散单张时取顺子", () => {
    expect(kinds(split("5s 6h 7d 8c 9s Kd Kh").groups)).toEqual([
      [1, 13],
      [STRAIGHT, 9],
    ]);
  });

  it("级牌在顺子里按原来的点数算，单独看时按级牌算", () => {
    expect(kinds(split("5s 6h 7d 8c 9s", "7").groups)).toEqual([[STRAIGHT, 9]]);
    expect(kinds(split("7d 9s", "7").groups)).toEqual([
      [0, 9],
      [0, LEVEL],
    ]);
  });

  it("现成的同花顺当炸弹；逢人配把三张补成炸弹", () => {
    expect(split("5s 6s 7s 8s 9s Kd").bombs).toEqual([
      bombPower("straight-flush", 5, 9),
    ]);
    expect(split("8s 8d 8c 2h Kd 3c").bombs).toEqual([
      bombPower("normal-bomb", 4, 8),
    ]);
  });

  it("任意手牌分完后张数不变，除逢人配外各点数也不变", () => {
    for (let round = 0; round < 130; round += 1) {
      const levelIndex = round % 13;
      const deck = shuffleDeck(
        generateDeck({ deckCount: 2, includeJokers: true }),
        4100 + round,
      );
      const model = createHandModel(
        deck.slice(0, 27 - (round % 20)),
        RANKS[levelIndex] as "2",
      );
      const { groups, bombs, cards } = rolloutSplit(model, levelIndex);
      const slots = runSlots(levelIndex);
      const used = new Uint8Array(SLOTS);
      looseCards(groups, slots, used);
      for (const bomb of bombs)
        if (bomb >> 5 === 100) {
          used[16] += 2;
          used[17] += 2;
        } else if (bomb >> 5 === 55)
          for (let value = (bomb & 31) - 4; value <= (bomb & 31); value += 1)
            used[slots[value]] += 1;
        else used[bomb & 31] += bombSize(bomb);
      expect(cards).toBe(model.size);
      expect(used.reduce((sum, count) => sum + count, 0)).toBe(model.size);
      // 多出来的只能是逢人配顶替的。
      let extra = 0;
      model.counts.forEach((count, rank) => {
        const slot = strengthOf(rank, levelIndex);
        expect(used[slot]).toBeGreaterThanOrEqual(count);
        extra += used[slot] - count;
      });
      expect(extra).toBe(model.wilds);
      expect(groups.every((group) => groupType(group) <= STRAIGHT)).toBe(true);
      expect(
        groups
          .filter((group) => groupType(group) === FULL)
          .every((group) => group >> 10 > 0),
      ).toBe(true);
    }
  });
});

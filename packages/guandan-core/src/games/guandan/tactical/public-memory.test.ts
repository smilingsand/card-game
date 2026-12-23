import { describe, expect, it } from "vitest";
import { projectPublicActions } from "../public-action-projection";
import type { Seat } from "../../../platform/types";
import { rankIndex } from "./hand-model";
import { atLeast, PublicMemory } from "./public-memory";
import { cardsOf, scenarioGame, type Scenario } from "./scenario-testkit";

function memoryOf(scenario: Scenario): PublicMemory {
  const game = scenarioGame(scenario);
  const level = game.levelRank ?? "2";
  return new PublicMemory(
    game.state.hands[game.state.current].map((id) => game.cardsById.get(id)!),
    projectPublicActions(game.publicEvents, game.cardsById),
    Object.fromEntries(
      Object.entries(game.state.hands).map(([seat, ids]) => [seat, ids.length]),
    ) as Record<Seat, number>,
    level,
    rankIndex(level),
  );
}

describe("记牌与推算", () => {
  it("抽到目标牌的概率与手算一致", () => {
    // 10 张里 2 张目标，拿 5 张：至少 1 张 = 1 − C(8,5)/C(10,5) = 7/9。
    expect(atLeast(10, 2, 5, 1)).toBeCloseTo(7 / 9, 10);
    expect(atLeast(10, 2, 5, 2)).toBeCloseTo(2 / 9, 10);
    expect(atLeast(10, 2, 10, 2)).toBe(1);
    expect(atLeast(10, 1, 5, 2)).toBe(0);
  });

  it("未见牌数等于其他三家剩牌之和", () => {
    const memory = memoryOf({
      hand: "3s 3h 9d",
      counts: { east: 5, north: 6, west: 7 },
    });
    expect(memory.unseen.size).toBe(18);
  });

  it("更大的牌都已见过时，判断为没人压得住", () => {
    const memory = memoryOf({
      hand: "bj bj 3s",
      counts: { east: 10, north: 10, west: 10 },
    });
    expect(
      memory.beats("east", { type: "single", strength: 17, size: 1 }),
    ).toBe(0);
    expect(
      memory.beats("east", { type: "single", strength: 3, size: 1 }),
    ).toBeGreaterThan(0.99);
  });

  it("对手剩牌比牌型张数还少时压不住", () => {
    const memory = memoryOf({
      hand: "3s 3h 3d 4s 4h",
      counts: { east: 4, north: 10, west: 10 },
    });
    expect(
      memory.beats("east", { type: "three-with-pair", strength: 3, size: 5 }),
    ).toBe(0);
  });

  it("记住某家对哪种牌过过牌，队友之间的让牌不算", () => {
    const memory = memoryOf({
      hand: "3s 4h",
      counts: { east: 8, north: 9, west: 10 },
      table: { seat: "north", cards: "9s 9h" },
    });
    const pair = (strength: number) =>
      ({ type: "pair", strength, size: 2 }) as const;
    expect(memory.passedOn("west", pair(9))).toBe(true);
    expect(memory.passedOn("west", pair(8))).toBe(false);
    expect(memory.passedOn("north", pair(9))).toBe(false);
  });

  it("牌例工具按记号取到指定的牌", () => {
    expect(cardsOf("10h sj").map((card) => card.rank)).toEqual([
      "10",
      "small-joker",
    ]);
  });
});

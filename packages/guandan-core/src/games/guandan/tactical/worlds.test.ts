import { describe, expect, it } from "vitest";
import type { Seat } from "../../../platform/types";
import type { ObservedAction } from "./inference";
import { projectPublicActions } from "../public-action-projection";
import { rankIndex } from "./hand-model";
import { bombPower, encode, PAIR, SINGLE, type SplitHand } from "./playout";
import { PublicMemory } from "./public-memory";
import { scenarioGame } from "./scenario-testkit";
import { SeatRecord, WORLD_WEIGHT_FEATURES } from "./world-weight";
import { assumeWorlds, type WorldContext } from "./worlds";

const counts = { east: 12, north: 9, west: 15 };

function contextOf(): WorldContext {
  const game = scenarioGame({ hand: "3s 4h 5d 9s 9h Ks Kd", counts });
  const { current: self, hands } = game.state;
  const level = game.levelRank ?? "2";
  const levelIndex = rankIndex(level);
  const remaining = Object.fromEntries(
    Object.entries(hands).map(([seat, ids]) => [seat, ids.length]),
  ) as Record<Seat, number>;
  const publicActions = projectPublicActions(game.publicEvents, game.cardsById);
  const memory = new PublicMemory(
    hands[self].map((id) => game.cardsById.get(id)!),
    publicActions,
    remaining,
    level,
    levelIndex,
    self,
    1,
  );
  return { self, remaining, publicActions, level, levelIndex, memory };
}

describe("假设的牌面", () => {
  it.each([0, 90])("预抽 %i 副时，每副都恰好用完未见牌", (draftWorlds) => {
    const context = contextOf();
    const worlds = assumeWorlds(30, context, { draftWorlds, draftTrust: 1 });
    expect(worlds).toHaveLength(30);
    for (const { hands, splits } of worlds) {
      // 南家之后依次是东、北、西。
      expect(hands.map((hand) => hand.size)).toEqual([12, 9, 15]);
      expect(splits.map((split) => split.cards)).toEqual([12, 9, 15]);
      context.memory.unseen.suits.forEach((copies, code) =>
        expect(hands.reduce((sum, hand) => sum + hand.suits[code], 0)).toBe(
          copies,
        ),
      );
    }
  });

  it("同一局面得到同一组牌面", () => {
    const settings = { draftWorlds: 60, draftTrust: 0.5 };
    expect(assumeWorlds(20, contextOf(), settings)).toEqual(
      assumeWorlds(20, contextOf(), settings),
    );
  });

  it("放过小单张的人，手里有现成的更大单张时才算可疑", () => {
    const actions: ObservedAction[] = [
      {
        seat: "east",
        current: { type: "single", strength: 8, size: 1 },
        holder: "south",
      },
    ];
    const record = new SeatRecord(
      "east",
      "south",
      { south: 7, ...counts },
      actions,
    );
    const describeHand = (hand: SplitHand) => {
      const out = new Float32Array(WORLD_WEIGHT_FEATURES);
      record.fill(out, 0, hand);
      return Array.from(out.subarray(70, 77));
    };
    const cards = 12;
    const near = describeHand({
      groups: [encode(SINGLE, 10)],
      bombs: [],
      cards,
    });
    const far = describeHand({
      groups: [encode(SINGLE, 15)],
      bombs: [],
      cards,
    });
    const none = describeHand({
      groups: [encode(SINGLE, 5), encode(PAIR, 12)],
      bombs: [bombPower("normal-bomb", 4, 9)],
      cards,
    });
    expect(near[0]).toBeGreaterThan(0);
    expect(near[1]).toBe(0);
    expect(far[0]).toBe(0);
    expect(far[1]).toBeGreaterThan(0);
    expect(none.every((value) => value === 0)).toBe(true);
  });
});

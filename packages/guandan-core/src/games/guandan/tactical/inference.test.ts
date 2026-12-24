import { describe, expect, it } from "vitest";
import type { Seat } from "../../../platform/types";
import { projectPublicActions } from "../public-action-projection";
import { createHandModel, rankIndex } from "./hand-model";
import {
  Allocation,
  CLASS_COUNT,
  FEATURE_COUNT,
  FEATURE_NAMES,
  KINDS,
  type ObservedAction,
  SeatOdds,
  unseenKinds,
} from "./inference";
import { gatherEvidence } from "./inference-evidence";
import { InferenceNet } from "./inference-net";
import { INFERENCE_WEIGHTS } from "./inference-weights";
import { DEFAULT_PARAMETERS } from "./parameters";
import { Dice } from "./playout";
import {
  atLeast,
  observe,
  PublicMemory,
  TURN_ORDER,
  type Play,
} from "./public-memory";
import {
  describeAction,
  reshuffleHidden,
  scenarioGame,
  type Scenario,
} from "./scenario-testkit";
import { chooseTacticalBotAction } from "./tactical-bot";

function setUp(scenario: Scenario, trust: number) {
  const game = scenarioGame(scenario);
  const self = game.state.current;
  const level = game.levelRank ?? "2";
  const levelIndex = rankIndex(level);
  const remaining = Object.fromEntries(
    Object.entries(game.state.hands).map(([seat, ids]) => [seat, ids.length]),
  ) as Record<Seat, number>;
  const actions = projectPublicActions(game.publicEvents, game.cardsById);
  const cards = game.state.hands[self].map((id) => game.cardsById.get(id)!);
  const memory = new PublicMemory(
    cards,
    actions,
    remaining,
    level,
    levelIndex,
    self,
    trust,
    true,
  );
  return { game, self, level, levelIndex, remaining, actions, cards, memory };
}

const MIDDLE: Scenario = {
  hand: "3s 4h 5d 9s 9h Ks Kd",
  counts: { east: 12, north: 9, west: 15 },
};

describe("由出牌推断手牌", () => {
  it("系数表的大小与证据项一致", () => {
    expect(FEATURE_NAMES).toHaveLength(FEATURE_COUNT);
    expect(INFERENCE_WEIGHTS).toHaveLength(FEATURE_COUNT * CLASS_COUNT);
    expect(INFERENCE_WEIGHTS.every(Number.isFinite)).toBe(true);
  });

  it("没有证据时与均匀随机完全一致", () => {
    const { memory, levelIndex } = setUp(MIDDLE, 0);
    const kinds = unseenKinds(memory.unseen);
    const blank = [0, 1, 2].map(() => new Float64Array(KINDS));
    const joint = new Allocation(kinds, [12, 9, 15], blank);
    const odds = new SeatOdds(joint.shares[0], 12, levelIndex);
    for (let rank = 0; rank < 15; rank += 1)
      for (const need of [1, 2, 3])
        if (need === 1 || kinds[KINDS - 1] === 0)
          expect(odds.holds(rank, need)).toBeCloseTo(
            atLeast(36, kinds[rank], 12, need),
            6,
          );
  });

  it("证据再强，各家预期张数仍等于实际剩牌", () => {
    for (const counts of [
      { east: 12, north: 9, west: 15 },
      { east: 1, north: 20, west: 5 },
      { east: 0, north: 3, west: 14 },
      { east: 0, north: 8, west: 0 },
    ]) {
      const { memory } = setUp({ ...MIDDLE, counts }, 1);
      const { shares } = memory.allocation()!;
      const expected = shares.map((share) =>
        share.reduce((sum, chance, index) => sum + chance * (index % 9), 0),
      );
      [counts.east, counts.north, counts.west].forEach((count, seat) =>
        expect(expected[seat]).toBeCloseTo(count, 1),
      );
    }
  });

  it("抽样的手牌张数正确，合起来恰好是全部未见牌", () => {
    const { memory } = setUp(MIDDLE, 1);
    const kinds = unseenKinds(memory.unseen);
    const dice = new Dice(7);
    for (let round = 0; round < 50; round += 1) {
      const hands = memory.allocation()!.sample(() => dice.next());
      const sizes = hands.map((hand) => hand.reduce((sum, n) => sum + n, 0));
      // 南家之后依次是东、北、西。
      expect(sizes).toEqual([12, 9, 15]);
      for (let rank = 0; rank < KINDS; rank += 1)
        expect(hands[0][rank] + hands[1][rank] + hands[2][rank]).toBe(
          kinds[rank],
        );
    }
  });

  it("牌已见完时仍为 0，还有可能时不会变成 0", () => {
    const { memory } = setUp(
      { hand: "bj bj 3s", counts: { east: 10, north: 10, west: 10 } },
      1,
    );
    const single = (strength: number) =>
      ({ type: "single", strength, size: 1 }) as const;
    expect(memory.beats("east", single(17))).toBe(0);
    expect(memory.beats("east", single(16))).toBe(0);
    expect(memory.beats("east", single(3))).toBeGreaterThan(0);
  });

  it("开局放过小单张的人，更不像有稍大的散单", () => {
    // 南家领出单张 8 之后，东家过牌或尚未行动。
    const setup = setUp(
      {
        hand: "3s 3h 4s 4h 5s 5h 5d 6s 6h 7s 7h 7d 9s 9h 10s 10h 10d Js Qs Qh Ks Kh Kd As Ah sj",
        counts: { east: 27, north: 27, west: 27 },
      },
      1,
    );
    const eight: Play = { type: "single", strength: 8, size: 1 };
    const counts = new Uint8Array(15);
    counts[rankIndex("8")] = 1;
    const lead: ObservedAction = { seat: "south", play: eight, counts };
    const pass: ObservedAction = {
      seat: "east",
      current: eight,
      holder: "south",
    };
    const net = new InferenceNet();
    const unseen = unseenKinds(setup.memory.unseen);
    const looseSingles = (actions: readonly ObservedAction[]) => {
      const evidence = gatherEvidence({
        self: "south",
        seats: TURN_ORDER.slice(0, 3),
        remaining: setup.remaining,
        actions,
        unseen,
        own: createHandModel(setup.cards, "2"),
        levelIndex: 0,
      });
      const [east] = new Allocation(
        unseen,
        [27, 27, 27],
        evidence.map((rows) => net.tilts(rows, unseen)),
      ).shares;
      return (["9", "10", "J", "Q"] as const).reduce(
        (sum, rank) => sum + east[rankIndex(rank) * 9 + 1],
        0,
      );
    };
    expect(looseSingles([lead, pass])).toBeLessThan(looseSingles([lead]));
  });

  it("轮空一圈后视为重新领牌", () => {
    const card = (rank: "3" | "4", id: string) => ({
      id,
      suit: "spades" as const,
      rank,
    });
    const act = (sequence: number, actor: Seat, rank?: "3" | "4") =>
      rank
        ? {
            sequence,
            actor,
            type: "play" as const,
            patternType: "single" as const,
            cards: [card(rank, `${sequence}`)],
          }
        : { sequence, actor, type: "pass" as const, cards: [] };
    const seen = observe(
      [
        act(0, "east", "4"),
        act(1, "north"),
        act(2, "west"),
        act(3, "south"),
        act(4, "east", "3"),
      ],
      { east: 5, north: 5, west: 5, south: 5 },
      "2",
      0,
    );
    expect(seen[3].holder).toBe("east");
    expect(seen[4].current).toBeUndefined();
  });

  it("启用推断后，隐藏手牌重新分配不影响选择", () => {
    const { game } = setUp(MIDDLE, 1);
    const choose = (table: typeof game) =>
      describeAction(
        table,
        chooseTacticalBotAction(
          {
            selfSeat: table.state.current,
            levelRank: table.levelRank ?? "2",
            selfHand: table.state.hands[table.state.current].map((id) =>
              table.cardsById.get(id)!,
            ),
            highest: table.state.highest,
            highestSeat: table.state.highestSeat,
            publicActions: projectPublicActions(
              table.publicEvents,
              table.cardsById,
            ),
            remainingCardCounts: Object.fromEntries(
              Object.entries(table.state.hands).map(([seat, ids]) => [
                seat,
                ids.length,
              ]),
            ) as Record<Seat, number>,
          },
          { ...DEFAULT_PARAMETERS, inferenceTrust: 1, worlds: 4 },
        )?.action,
      );
    const first = choose(game);
    for (const seed of [2, 3, 4])
      expect(choose(reshuffleHidden(game, seed))).toBe(first);
  });
});

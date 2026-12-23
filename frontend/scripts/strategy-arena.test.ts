import { describe, expect, it } from "vitest";
import {
  generateDeck,
  getCompleteLegalCandidates,
  shuffleDeck,
  type Card,
  type Seat,
  type TurnState
} from "@card-game/guandan-core";
import { getArenaLegalActions } from "./strategy-arena-legal";
import {
  emptySideStats,
  estimate,
  levelSwing,
  normalVNextStrategy,
  playPair
} from "./strategy-arena-runner";

const LEVEL = "7" as const;
const isWild = (card: Card) => card.suit === "hearts" && card.rank === LEVEL;

function handWithWildcards(seed: number, wildcards: number, size: number): readonly Card[] {
  const deck = shuffleDeck(generateDeck({ deckCount: 2, includeJokers: true }), seed);
  return [
    ...deck.filter(isWild).slice(0, wildcards),
    ...deck.filter((card) => !isWild(card)).slice(0, size - wildcards)
  ];
}
const stateFor = (hand: readonly Card[], highest?: TurnState["highest"]): TurnState => ({
  hands: { south: hand.map((card) => card.id), east: ["x"], north: ["y"], west: ["z"] },
  current: "south",
  leader: highest ? "west" : "south",
  passes: 0,
  finished: [],
  ...(highest ? { highest, highestSeat: "west" as Seat } : {})
});

describe("擂台的加速合法动作枚举", () => {
  it.each([
    [0, 27, 101],
    [0, 27, 102],
    [1, 18, 103],
    [1, 20, 104],
    [2, 9, 105],
    [2, 9, 106]
  ])(
    "与产品枚举逐项同顺序一致：%i 张逢人配、%i 张手牌、种子 %i",
    (wildcards, size, seed) => {
      const selfHand = handWithWildcards(seed, wildcards, size);
      const compare = (state: TurnState) => {
        const input = { state, selfHand, levelRank: LEVEL };
        const expected = getCompleteLegalCandidates(input);
        expect(getArenaLegalActions(input)).toEqual(expected);
        return expected;
      };
      const leads = compare(stateFor(selfHand));
      for (const type of ["single", "pair", "three-with-pair", "straight", "normal-bomb"]) {
        const highest = leads.find(
          (action) => action.type === "play" && action.interpretation.type === type
        );
        if (highest?.type === "play") compare(stateFor(selfHand, highest.interpretation));
      }
    },
    60_000
  );
});

describe("擂台统计", () => {
  it("按头游方和对家名次计算升级数", () => {
    expect(levelSwing(["east", "west", "south", "north"], "eastWest")).toBe(3);
    expect(levelSwing(["east", "south", "west", "north"], "eastWest")).toBe(2);
    expect(levelSwing(["east", "south", "north", "west"], "northSouth")).toBe(-1);
  });

  it("样本不足时不给出虚假的精确区间", () => {
    expect(estimate([1]).low).toBe(Number.NEGATIVE_INFINITY);
    expect(estimate([1, 0, 1, 0]).mean).toBe(0.5);
  });

  it("相同策略互换座位的结果恰好各占一半", () => {
    const pair = playPair(
      4,
      normalVNextStrategy,
      normalVNextStrategy,
      emptySideStats(),
      emptySideStats()
    );
    expect(pair).toMatchObject({ wins: 1, swing: 0, errors: [] });
  }, 60_000);
});

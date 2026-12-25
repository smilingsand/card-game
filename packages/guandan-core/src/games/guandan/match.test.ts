// Shared Guandan core test.
import { expect, test } from "vitest";
import type { Card, Seat } from "../../platform/types";
import {
  createTributePlan,
  levelForLeader,
  levelsAfterRound,
  winnerAfterRound,
  type MatchLevels,
} from "./match";

function card(
  id: string,
  rank: Card["rank"],
  suit: Card["suit"] = "spades",
): Card {
  return { id, rank, suit, deckIndex: 0 };
}

function hands(overrides: Partial<Record<Seat, readonly Card[]>> = {}) {
  return {
    east: [],
    south: [],
    west: [],
    north: [],
    ...overrides,
  } as const;
}

test("头游方按双上、头三、头末分别升 3、2、1 级，另一方等级不变", () => {
  const levels: MatchLevels = { northSouth: "5", eastWest: "8" };

  expect(levelsAfterRound(levels, ["south", "north"])).toEqual({
    northSouth: "8",
    eastWest: "8",
  });
  expect(levelsAfterRound(levels, ["south", "east", "north", "west"])).toEqual({
    northSouth: "7",
    eastWest: "8",
  });
  expect(levelsAfterRound(levels, ["south", "east", "west", "north"])).toEqual({
    northSouth: "6",
    eastWest: "8",
  });
});

test.each([
  ["头游加二游", ["south", "north"], "northSouth"],
  ["头游加三游", ["south", "east", "north", "west"], "northSouth"],
  ["头游加末游不算过", ["north", "east", "west", "south"], undefined],
  ["对方拿头游", ["east", "south", "north", "west"], undefined],
  ["对方双上", ["east", "west"], undefined],
] as const)("打本方的 A：%s", (_, finish, expected) => {
  for (const eastWest of ["2", "K", "A"] as const)
    expect(
      winnerAfterRound({ northSouth: "A", eastWest }, "north", finish),
    ).toBe(expected);
});

test("没轮到打本方的 A，拿头游只是取回主打权", () => {
  const bothAtAce: MatchLevels = { northSouth: "A", eastWest: "A" };
  const northSouthDouble = ["south", "north"] as const;
  expect(winnerAfterRound(bothAtAce, "east", northSouthDouble)).toBeUndefined();
  expect(winnerAfterRound(bothAtAce, "south", northSouthDouble)).toBe(
    "northSouth",
  );
  expect(
    winnerAfterRound(
      { northSouth: "A", eastWest: "9" },
      "west",
      northSouthDouble,
    ),
  ).toBeUndefined();
});

test("没打到 A 时双上不会结束整场", () => {
  expect(
    winnerAfterRound({ northSouth: "K", eastWest: "2" }, "south", [
      "south",
      "north",
    ]),
  ).toBeUndefined();
});

test("级牌取本局先出方所属队伍的等级", () => {
  const levels: MatchLevels = { northSouth: "6", eastWest: "Q" };

  expect(levelForLeader(levels, "south")).toBe("6");
  expect(levelForLeader(levels, "east")).toBe("Q");
});

test("单下时末游向头游交出除红桃级牌外最大的牌", () => {
  const plan = createTributePlan(
    "2",
    ["south", "east", "north", "west"],
    hands({
      west: [
        card("west-level-heart", "2", "hearts"),
        card("west-small", "small-joker"),
        card("west-a", "A"),
      ],
    }),
  );

  expect(plan).toMatchObject({
    kind: "single",
    antiTribute: false,
    obligations: [{ from: "west", to: "south", cardId: "west-small" }],
  });
});

test("双下时头游收较大的贡牌，搭档收较小的贡牌", () => {
  const plan = createTributePlan(
    "2",
    ["south", "north"],
    hands({
      east: [card("east-k", "K")],
      west: [card("west-a", "A")],
    }),
  );

  expect(plan).toMatchObject({
    kind: "double",
    antiTribute: false,
    obligations: [
      { from: "west", to: "south", cardId: "west-a" },
      { from: "east", to: "north", cardId: "east-k" },
    ],
  });
});

test("单下持两张大王抗贡；双下各有一张或一方两张大王时全体抗贡", () => {
  const single = createTributePlan(
    "2",
    ["south", "east", "north", "west"],
    hands({
      west: [
        card("bj-1", "big-joker", "joker"),
        card("bj-2", "big-joker", "joker"),
      ],
    }),
  );
  const doubleOneEach = createTributePlan(
    "2",
    ["south", "north"],
    hands({
      east: [card("east-bj", "big-joker", "joker")],
      west: [card("west-bj", "big-joker", "joker")],
    }),
  );
  const doubleTwo = createTributePlan(
    "2",
    ["south", "north"],
    hands({
      east: [
        card("east-bj-1", "big-joker", "joker"),
        card("east-bj-2", "big-joker", "joker"),
      ],
      west: [card("west-a", "A")],
    }),
  );

  for (const plan of [single, doubleOneEach, doubleTwo]) {
    expect(plan).toMatchObject({ kind: "none", antiTribute: true });
    expect(plan.proof).toHaveLength(2);
  }
});

/** 头游、二游、头游的下家、头游的上家（出牌顺序南 → 东 → 北 → 西）。 */
const DOUBLE_DOWNS = [
  ["south", "north", "east", "west"],
  ["east", "west", "north", "south"],
  ["north", "south", "west", "east"],
  ["west", "east", "south", "north"],
] as const;

test.each(DOUBLE_DOWNS)(
  "双下只有头游 %s 和二游 %s 两个名次：升 3 级，打本方 A 时过 A",
  (head, second) => {
    const team =
      head === "south" || head === "north" ? "northSouth" : "eastWest";
    const both = (level: "5" | "A") => ({ northSouth: level, eastWest: level });
    expect(levelsAfterRound(both("5"), [head, second])).toEqual({
      ...both("5"),
      [team]: "8",
    });
    expect(winnerAfterRound(both("A"), head, [head, second])).toBe(team);
  },
);

test.each(DOUBLE_DOWNS)(
  "双下贡牌一样大：头游 %s、二游 %s，下家 %s 贡给头游，%s 贡给二游",
  (head, second, downstream, upstream) => {
    const plan = createTributePlan(
      "2",
      [head, second],
      hands({
        [downstream]: [card("down-a", "A"), card("down-3", "3")],
        [upstream]: [card("up-a", "A", "clubs"), card("up-4", "4")],
      }),
    );
    expect(plan).toEqual({
      kind: "double",
      antiTribute: false,
      proof: [],
      obligations: [
        { from: downstream, to: head, cardId: "down-a" },
        { from: upstream, to: second, cardId: "up-a" },
      ],
    });
  },
);

test.each(DOUBLE_DOWNS)(
  "双下贡牌有大小：头游 %s 收大的，二游 %s 收小的，与座次无关",
  (head, second, downstream, upstream) => {
    const plan = createTributePlan(
      "2",
      [head, second],
      hands({
        [downstream]: [card("down-k", "K")],
        [upstream]: [card("up-level", "2"), card("up-heart", "2", "hearts")],
      }),
    );
    expect(plan.obligations).toEqual([
      { from: upstream, to: head, cardId: "up-level" },
      { from: downstream, to: second, cardId: "down-k" },
    ]);
  },
);

test("双下输方合计只有一张大王时照常进贡，大王贡给头游", () => {
  const plan = createTributePlan(
    "2",
    ["south", "north"],
    hands({
      east: [card("east-a", "A")],
      west: [card("west-bj", "big-joker", "joker")],
    }),
  );
  expect(plan).toMatchObject({
    kind: "double",
    antiTribute: false,
    obligations: [
      { from: "west", to: "south", cardId: "west-bj" },
      { from: "east", to: "north", cardId: "east-a" },
    ],
  });
});

// Shared Guandan core test.
import { expect, test } from "vitest";
import { applyAction, type TurnState } from "./turns";
const p = (value: number, id: string) => ({
  type: "single" as const,
  comparisonKey: [value],
  cardIds: [id],
  wildcardAs: {},
});
const state = (hands: TurnState["hands"]): TurnState => ({
  hands,
  current: "east",
  leader: "east",
  passes: 0,
  finished: [],
});
test("典型出牌、跟牌和全过清轮", () => {
  let s = state({ east: ["e"], south: ["s"], west: ["w"], north: ["n"] });
  let r = applyAction(s, {
    type: "play",
    actor: "east",
    cardIds: ["e"],
    interpretation: p(3, "e"),
  });
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  s = r.state;
  expect(s.finished).toEqual(["east"]);
  r = applyAction(s, {
    type: "play",
    actor: "north",
    cardIds: ["n"],
    interpretation: p(4, "n"),
  });
  if (!r.ok) return;
  s = r.state;
  r = applyAction(s, { type: "pass", actor: "west" });
  if (!r.ok) return;
  s = r.state;
  r = applyAction(s, { type: "pass", actor: "south" });
  expect(r).toMatchObject({
    ok: true,
    state: { leader: "south", current: "south", highest: undefined },
  });
});

test("座位按逆时针东到北到西到南轮转", () => {
  let s = state({ east: ["e"], south: ["s"], west: ["w"], north: ["n"] });
  let r = applyAction(s, {
    type: "play",
    actor: "east",
    cardIds: ["e"],
    interpretation: p(3, "e"),
  });
  expect(r).toMatchObject({ ok: true, state: { current: "north" } });
  if (!r.ok) return;
  s = r.state;
  r = applyAction(s, { type: "pass", actor: "north" });
  expect(r).toMatchObject({ ok: true, state: { current: "west" } });
  if (!r.ok) return;
  s = r.state;
  r = applyAction(s, { type: "pass", actor: "west" });
  expect(r).toMatchObject({ ok: true, state: { current: "south" } });
});
test("末手出完且其余可行动者全过时对家接风，完成者不能行动", () => {
  let s = state({ east: ["e"], south: ["s"], west: ["w"], north: ["n"] });
  let r = applyAction(s, {
    type: "play",
    actor: "east",
    cardIds: ["e"],
    interpretation: p(3, "e"),
  });
  if (!r.ok) return;
  s = r.state;
  expect(applyAction(s, { type: "pass", actor: "east" })).toEqual({
    ok: false,
    code: "not_current_player",
  });
  r = applyAction(s, { type: "pass", actor: "south" });
  if (!r.ok) return;
  s = r.state;
  r = applyAction(s, { type: "pass", actor: "west" });
  if (!r.ok) return;
  s = r.state;
  r = applyAction(s, { type: "pass", actor: "north" });
  expect(r).toMatchObject({
    ok: true,
    state: { leader: "west", current: "west" },
  });
});
test("最后一名出完进入受控终局而不轮转", () => {
  const s = {
    ...state({ east: ["e"], south: [], west: [], north: [] }),
    finished: ["south", "west", "north"] as const,
  };
  expect(
    applyAction(s, {
      type: "play",
      actor: "east",
      cardIds: ["e"],
      interpretation: p(3, "e"),
    }),
  ).toMatchObject({
    ok: true,
    state: { completed: true, finished: ["south", "west", "north", "east"] },
  });
});
test("第三家出完时自动记末游并立即结束本局", () => {
  const s: TurnState = {
    ...state({ east: [], south: ["s"], west: ["w"], north: [] }),
    current: "west",
    leader: "west",
    finished: ["east", "north"],
  };

  expect(
    applyAction(s, {
      type: "play",
      actor: "west",
      cardIds: ["w"],
      interpretation: p(3, "w"),
    }),
  ).toMatchObject({
    ok: true,
    state: {
      completed: true,
      finished: ["east", "north", "west", "south"],
      hands: { south: ["s"] },
    },
  });
});
/** 按座次：南、东、北、西。 */
const doubles = [
  ["south", "north"],
  ["north", "south"],
  ["east", "west"],
  ["west", "east"],
] as const;
test.each(doubles)(
  "双下：%s 头游、%s 二游，本局立即结束，输方不再比名次",
  (head, second) => {
    const losers = (["south", "east", "north", "west"] as const).filter(
      (seat) => seat !== head && seat !== second,
    );
    const before: TurnState = {
      ...state({ east: ["e"], south: ["s"], west: ["w"], north: ["n"] }),
      hands: {
        east: ["e"],
        south: ["s"],
        west: ["w"],
        north: ["n"],
        [head]: [],
      },
      current: second,
      leader: second,
      finished: [head],
    };
    const [cardId] = before.hands[second];
    const result = applyAction(before, {
      type: "play",
      actor: second,
      cardIds: [cardId],
      interpretation: p(3, cardId),
    });

    expect(result).toMatchObject({ ok: true, state: { completed: true } });
    if (!result.ok) return;
    expect(result.state.finished).toEqual([head, second]);
    for (const loser of losers) {
      expect(result.state.hands[loser]).toEqual(before.hands[loser]);
      expect(applyAction(result.state, { type: "pass", actor: loser }).ok).toBe(
        false,
      );
    }
  },
);
test("头游和二游不同队：第二家出完不结束", () => {
  const result = applyAction(
    {
      ...state({ east: ["e"], south: [], west: ["w"], north: ["n"] }),
      finished: ["south"],
    },
    {
      type: "play",
      actor: "east",
      cardIds: ["e"],
      interpretation: p(3, "e"),
    },
  );
  expect(result).toMatchObject({
    ok: true,
    state: { finished: ["south", "east"], current: "north" },
  });
  if (result.ok) expect(result.state.completed).toBeUndefined();
});

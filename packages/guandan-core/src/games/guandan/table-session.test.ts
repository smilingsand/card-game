// Shared Guandan core test.
import { describe, expect, test } from "vitest";
import {
  chooseTableBotAction,
  getLegalSingleActions,
} from "./table-controller";
import type { Seat } from "../../platform/types";
import { parseSecureSeed } from "../../platform/secure-seed";
import {
  applyTableSessionAction,
  automatedTributeChoice,
  createTableSession,
  describeAntiTribute,
  describeTribute,
  getReturnChoices,
  getTributeChoices,
  matchWinner,
  pendingTributeSeats,
  prepareNextTableSession,
  prepareNextTableSessionWithSecureSeed,
  getSouthReturnChoices,
  getSouthTributeChoices,
  restoreTableSession,
  restartCurrentTableSession,
  serializeTableSession,
  setHumanDisplayOrder,
  submitSouthReturn,
  submitReturn,
  submitSouthTribute,
  submitTribute,
  type HumanSeats,
  type TableSession,
} from "./table-session";
import { TABLE_STRATEGY_IDS, type TableStrategyId } from "./table-strategies";

describe("牌桌事件存档", () => {
  test("中断后的事件流和快照可恢复相同牌桌及机器人公开记忆", () => {
    const initial = createTableSession(73);
    const action = getLegalSingleActions(initial.game).find(
      (candidate) => candidate.type === "play",
    );
    expect(action).toBeDefined();
    if (!action) throw new Error("expected an opening play");

    const advanced = applyTableSessionAction(initial, action);
    expect(advanced.ok).toBe(true);
    if (!advanced.ok) throw new Error("expected legal action");

    const restored = restoreTableSession(
      serializeTableSession(advanced.session),
    );

    expect(restored.game.state).toEqual(advanced.session.game.state);
    expect(restored.game.publicEvents).toEqual(
      advanced.session.game.publicEvents,
    );
    expect(restored.stream.events).toEqual(advanced.session.stream.events);
  });

  test("旧 rulesVersion 被明确拒绝，不能静默按当前规则恢复", () => {
    const save = structuredClone(serializeTableSession(createTableSession(73)));
    Reflect.set(save.stream, "rulesVersion", "guandan-v1");

    expect(() => restoreTableSession(save)).toThrow("rules version mismatch");
  });

  test("显示顺序单独保存，绝不写入规则事件", () => {
    const initial = createTableSession(73);
    const preferred = [...initial.game.state.hands.south].reverse();
    const arranged = setHumanDisplayOrder(initial, preferred);
    const save = serializeTableSession(arranged);

    expect(save.saveSchemaVersion).toBe(4);
    expect(save.humanDisplayOrder).toEqual(preferred);
    expect(save.stream.events).toEqual(initial.stream.events);
    expect(save.snapshot.state).toEqual(initial.snapshot.state);
    expect(restoreTableSession(save).humanDisplayOrder).toEqual(preferred);
  });

  test("旧单局存档被明确拒绝，不会被按连续赛局规则恢复", () => {
    const legacySave = structuredClone(
      serializeTableSession(createTableSession(73)),
    );
    Reflect.set(legacySave, "saveSchemaVersion", 2);

    expect(() => restoreTableSession(legacySave)).toThrow(
      "legacy single-round saves",
    );
  });

  test("一局结束后会保存双方等级、完成顺序、下一局先手和待进贡计划，并可恢复", () => {
    const initial = createTableSession(73);
    const completed = {
      ...initial,
      game: {
        ...initial.game,
        state: {
          ...initial.game.state,
          completed: true as const,
          finished: ["south", "north"] as const,
        },
      },
      match: {
        ...initial.match,
        currentFinish: ["south", "north"] as const,
      },
    };

    const next = prepareNextTableSession(completed);
    const restored = restoreTableSession(serializeTableSession(next));

    expect(next.match).toMatchObject({
      roundNumber: 2,
      levels: { northSouth: "5", eastWest: "2" },
      previousFinish: ["south", "north"],
      leader: "south",
      levelRank: "5",
    });
    expect(next.game.levelRank).toBe("5");
    expect(restored.match).toEqual(next.match);
    expect(restored.game.state).toEqual(next.game.state);
  });

  test("权威下一局显式消费新的 256 位 seed，旧派生入口保持独立", () => {
    const initial = createTableSession(
      parseSecureSeed(
        "0123456789abcdef00112233445566778899aabbccddeefffedcba9876543210",
      ),
    );
    const completed = {
      ...initial,
      game: {
        ...initial.game,
        state: {
          ...initial.game.state,
          completed: true as const,
          finished: ["south", "north"] as const,
        },
      },
      match: {
        ...initial.match,
        currentFinish: ["south", "north"] as const,
      },
    };
    const nextSeed = parseSecureSeed(
      "1123456789abcdef00112233445566778899aabbccddeefffedcba9876543210",
    );
    const next = prepareNextTableSessionWithSecureSeed(completed, nextSeed);
    expect(next.match.roundSeed).toBe(nextSeed);
    expect(
      restoreTableSession(serializeTableSession(next)).match.roundSeed,
    ).toBe(nextSeed);
    expect(() =>
      prepareNextTableSessionWithSecureSeed(completed, initial.seed),
    ).toThrow("new secure seed");
  });

  test("北家头游而东家进贡时，下一局由东家先出并使用东/西方等级", () => {
    const initial = createTableSession(74);
    const completed = {
      ...initial,
      game: {
        ...initial.game,
        state: {
          ...initial.game.state,
          completed: true as const,
          finished: ["north", "west", "south", "east"] as const,
        },
      },
      match: {
        ...initial.match,
        levels: { northSouth: "6" as const, eastWest: "2" as const },
        currentFinish: ["north", "west", "south", "east"] as const,
      },
    };

    const next = prepareNextTableSession(completed);

    expect(next.match).toMatchObject({
      levels: { northSouth: "8", eastWest: "2" },
      leader: "east",
      levelRank: "8",
      tributePhase: "ready",
    });
    expect(next.game.state.leader).toBe("east");
    expect(next.game.levelRank).toBe("8");
  });

  test("重开本局保留上局结果、等级与级牌，但重新发牌并计算贡牌", () => {
    const initial = createTableSession(73);
    const completed = {
      ...initial,
      game: {
        ...initial.game,
        state: {
          ...initial.game.state,
          completed: true as const,
          finished: ["north", "south"] as const,
        },
      },
      match: {
        ...initial.match,
        currentFinish: ["north", "south"] as const,
      },
    };
    const current = prepareNextTableSession(completed);
    const restarted = restartCurrentTableSession(current, 987_654_321);

    expect(restarted.match).toMatchObject({
      roundNumber: current.match.roundNumber,
      roundSeed: 987_654_321,
      levels: current.match.levels,
      levelRank: current.match.levelRank,
      previousFinish: current.match.previousFinish,
      currentFinish: undefined,
    });
    expect(restarted.game.state.hands).not.toEqual(current.game.state.hands);
    expect(restarted.match.tributePlan).not.toEqual(current.match.tributePlan);
    expect(restarted.humanDisplayOrder).toBeUndefined();
    expect(restoreTableSession(serializeTableSession(restarted)).match).toEqual(
      restarted.match,
    );
  });

  test("出牌后恢复的显示顺序会剔除已出实体牌 ID", () => {
    const initial = createTableSession(73);
    const arranged = setHumanDisplayOrder(
      initial,
      [...initial.game.state.hands.south].reverse(),
    );
    const opening = getLegalSingleActions(arranged.game).find(
      (candidate) => candidate.type === "play",
    );
    if (!opening) throw new Error("expected opening play");
    const afterOpening = applyTableSessionAction(arranged, opening);
    if (!afterOpening.ok) throw new Error("expected legal opening play");
    const action = getLegalSingleActions(afterOpening.session.game).find(
      (candidate) => candidate.type === "play",
    );
    if (!action) throw new Error("expected an opening play");
    const advanced = applyTableSessionAction(afterOpening.session, action);
    if (!advanced.ok) throw new Error("expected legal action");

    expect(
      restoreTableSession(serializeTableSession(advanced.session))
        .humanDisplayOrder,
    ).not.toContain(action.cardIds[0]);
  });

  test("当前轮三名下家均过牌后清轮，最高公开出牌随状态清空", () => {
    const initial = createTableSession(73);
    const opening = getLegalSingleActions(initial.game).find(
      (candidate) => candidate.type === "play",
    );
    if (!opening) throw new Error("expected opening play");
    const afterOpening = applyTableSessionAction(initial, opening);
    if (!afterOpening.ok) throw new Error("expected legal opening play");
    const afterEast = applyTableSessionAction(afterOpening.session, {
      type: "pass",
      actor: "east",
    });
    if (!afterEast.ok) throw new Error("expected east pass");
    const afterNorth = applyTableSessionAction(afterEast.session, {
      type: "pass",
      actor: "north",
    });
    if (!afterNorth.ok) throw new Error("expected north pass");
    const cleared = applyTableSessionAction(afterNorth.session, {
      type: "pass",
      actor: "west",
    });

    expect(cleared).toMatchObject({
      ok: true,
      state: { current: "south", highest: undefined },
    });
  });

  test("南家进贡手动提交，机器人自动还贡并在交换后保留可恢复的下一局", () => {
    const initial = createTableSession(91);
    const completed = {
      ...initial,
      game: {
        ...initial.game,
        state: {
          ...initial.game.state,
          completed: true as const,
          finished: ["east", "north", "west", "south"] as const,
        },
      },
      match: {
        ...initial.match,
        currentFinish: ["east", "north", "west", "south"] as const,
      },
    };
    const awaitingTribute = prepareNextTableSession(completed);
    const tribute = getSouthTributeChoices(awaitingTribute);

    expect(awaitingTribute.match.tributePhase).toBe("awaiting-tribute");
    expect(tribute).not.toHaveLength(0);

    const exchanged = submitSouthTribute(awaitingTribute, tribute[0]);
    expect(exchanged.match.tributePhase).toBe("ready");
    expect(getSouthReturnChoices(exchanged)).toEqual([]);
    expect(exchanged.game.state.hands.south).toHaveLength(27);
    expect(
      restoreTableSession(serializeTableSession(exchanged)).game.state.hands,
    ).toEqual(exchanged.game.state.hands);
  });

  test("南家收贡时必须手动还不大于十的牌，另一位机器人会自动完成双下还贡", () => {
    const awaitingReturn = Array.from({ length: 32 }, (_, seed) => {
      const initial = createTableSession(seed);
      const completed = {
        ...initial,
        game: {
          ...initial.game,
          state: {
            ...initial.game.state,
            completed: true as const,
            finished: ["south", "north"] as const,
          },
        },
        match: {
          ...initial.match,
          currentFinish: ["south", "north"] as const,
        },
      };
      return prepareNextTableSession(completed);
    }).find((session) => session.match.tributePhase === "awaiting-return");
    if (!awaitingReturn)
      throw new Error("expected a non-anti-tribute dealt round");
    const choices = getSouthReturnChoices(awaitingReturn);

    expect(awaitingReturn.match.tributePhase).toBe("awaiting-return");
    expect(choices).not.toHaveLength(0);
    const exchanged = submitSouthReturn(awaitingReturn, choices[0]);
    expect(exchanged.match.tributePhase).toBe("ready");
    expect(exchanged.match.submittedReturns).toHaveLength(2);
    expect(exchanged.game.state.hands.south).toHaveLength(27);
  });

  test("抗贡说明：写明谁有大王；大王打出去以后，理由仍然不变", () => {
    const finished = ["south", "north"] as const;
    const sessions = Array.from({ length: 200 }, (_, seed) => {
      const initial = createTableSession(seed);
      return prepareNextTableSession(
        {
          ...initial,
          game: {
            ...initial.game,
            state: {
              ...initial.game.state,
              completed: true as const,
              finished,
            },
          },
          match: { ...initial.match, currentFinish: finished },
        },
        [],
      );
    });
    const holding = (east: number, west: number) => {
      const found = sessions.find(({ match, game }) => {
        const count = (seat: "east" | "west") =>
          match.tributePlan.proof.filter((id) =>
            game.state.hands[seat].includes(id),
          ).length;
        return count("east") === east && count("west") === west;
      });
      if (!found) throw new Error("expected an anti-tribute deal");
      return found;
    };

    expect(describeAntiTribute(holding(1, 1))).toBe("东家大王，西家大王");
    expect(describeAntiTribute(holding(0, 2))).toBe("西家两个大王");

    for (const start of [holding(1, 1), holding(2, 0)]) {
      const reason = describeAntiTribute(start);
      const { proof } = start.match.tributePlan;
      let session = start;
      while (
        !session.game.state.completed &&
        Object.values(session.game.state.hands).some((hand) =>
          hand.some((id) => proof.includes(id)),
        )
      ) {
        const action = chooseTableBotAction(session.game, "tactical-v1");
        if (!action) throw new Error("expected a bot action");
        const result = applyTableSessionAction(session, action);
        if (!result.ok) throw new Error(result.code);
        session = result.session;
      }
      expect(describeAntiTribute(session)).toBe(reason);
      expect(
        describeAntiTribute(
          restoreTableSession(serializeTableSession(session)),
        ),
      ).toBe(reason);
    }
  });

  test("贡牌说明：还牌之前只有前半句，还了再补上“谁还了哪张”，双贡各一句", () => {
    const paused = Array.from({ length: 32 }, (_, seed) => {
      const initial = createTableSession(seed);
      const finished = ["south", "north"] as const;
      return prepareNextTableSession({
        ...initial,
        game: {
          ...initial.game,
          state: { ...initial.game.state, completed: true as const, finished },
        },
        match: { ...initial.match, currentFinish: finished },
      });
    }).find((session) => session.match.tributePhase === "awaiting-return");
    if (!paused) throw new Error("expected a non-anti-tribute dealt round");
    const lines = (session: TableSession) =>
      session.match.tributePlan.obligations.map((obligation) =>
        describeTribute(session, obligation),
      );
    const card = String.raw`(?:大王|小王|[♠♥♦♣](?:10|[2-9JQKA]))`;
    const returned = String.raw`[♠♥♦♣](?:10|[2-9])`;

    const toSouth = paused.match.tributePlan.obligations.findIndex(
      (obligation) => obligation.to === "south",
    );
    expect(lines(paused)[toSouth]).toMatch(
      new RegExp(`^(?:东|西)家贡${card}$`, "u"),
    );

    const exchanged = submitSouthReturn(
      paused,
      getSouthReturnChoices(paused)[0],
    );
    expect(lines(exchanged)[toSouth]).toMatch(
      new RegExp(`^(?:东|西)家贡${card}，南家还${returned}$`, "u"),
    );
    expect(lines(exchanged)[1 - toSouth]).toMatch(
      new RegExp(`^(?:东|西)家贡${card}，北家还${returned}$`, "u"),
    );
  });

  test("north human tribute resolves to the larger tribute giver", () => {
    const awaitingTribute = Array.from({ length: 128 }, (_, seed) => {
      const initial = createTableSession(seed);
      const completed = {
        ...initial,
        game: {
          ...initial.game,
          state: {
            ...initial.game.state,
            completed: true as const,
            finished: ["east", "west"] as const,
          },
        },
        match: {
          ...initial.match,
          currentFinish: ["east", "west"] as const,
        },
      };
      const next = prepareNextTableSession(completed, "north");
      const [high, low] = next.match.tributePlan.obligations;
      const highCard = high && next.game.cardsById.get(high.cardId);
      const lowCard = low && next.game.cardsById.get(low.cardId);
      return next.match.tributePhase === "awaiting-tribute" &&
        getTributeChoices(next, "north").length > 0 &&
        highCard?.rank !== lowCard?.rank
        ? next
        : undefined;
    }).find((session) => session !== undefined);
    if (!awaitingTribute) throw new Error("expected a non-tied double tribute");

    const [high] = awaitingTribute.match.tributePlan.obligations;
    const exchanged = submitTribute(
      awaitingTribute,
      "north",
      getTributeChoices(awaitingTribute, "north")[0],
    );

    expect(exchanged.match.tributePhase).toBe("ready");
    expect(exchanged.game.state.current).toBe(high.from);
    expect(exchanged.game.state.current).not.toBe("east");
    const returnedToNorth = exchanged.match.submittedReturns.find(
      (item) => item.to === "north",
    );
    expect(returnedToNorth).toBeDefined();
    expect(exchanged.game.state.hands.north).toContain(returnedToNorth?.cardId);
  });
});

describe("多位真人的进贡与还贡", () => {
  const SEATS = ["south", "east", "north", "west"] as const;

  /** 直接结束第一局，按给定名次进入第二局。 */
  function secondRound(
    finished: readonly Seat[],
    humanSeats: HumanSeats,
  ): TableSession {
    for (let seed = 0; seed < 64; seed += 1) {
      const initial = createTableSession(seed);
      const next = prepareNextTableSession(
        {
          ...initial,
          game: {
            ...initial.game,
            state: { ...initial.game.state, completed: true, finished },
          },
          match: { ...initial.match, currentFinish: finished },
        },
        humanSeats,
      );
      // 跳过抗贡的牌。
      if (next.match.tributePlan.obligations.length === 2) return next;
    }
    throw new Error("expected a dealt round with a double tribute");
  }

  function expectFullHands(session: TableSession): void {
    const hands = SEATS.map((seat) => session.game.state.hands[seat]);
    expect(hands.map((hand) => hand.length)).toEqual([27, 27, 27, 27]);
    expect(new Set(hands.flat()).size).toBe(108);
  }

  test("每位真人各自选牌，机器人自动完成，顺序不影响结果", () => {
    const humans: readonly Seat[] = ["south", "east", "west"];
    const start = secondRound(["south", "north"], humans);
    expect([...pendingTributeSeats(start)].sort()).toEqual(["east", "west"]);
    const choice = (seat: Seat) => getTributeChoices(start, seat)[0];

    const eastFirst = submitTribute(start, "east", choice("east"), humans);
    expect(pendingTributeSeats(eastFirst)).toEqual(["west"]);
    const both = submitTribute(eastFirst, "west", choice("west"), humans);
    const westFirst = submitTribute(
      submitTribute(start, "west", choice("west"), humans),
      "east",
      choice("east"),
      humans,
    );
    expect(westFirst.game.state).toEqual(both.game.state);

    // 北家是机器人，自动还贡；只剩南家本人。
    expect(pendingTributeSeats(both)).toEqual(["south"]);
    const returned = submitReturn(
      both,
      "south",
      getReturnChoices(both, "south")[0],
      humans,
    );
    expect(returned.match.tributePhase).toBe("ready");
    expect(pendingTributeSeats(returned)).toEqual([]);
    expectFullHands(returned);
  });

  test("没有真人参与贡牌时，全部自动完成并可直接出牌", () => {
    const session = secondRound(["south", "north"], []);
    expect(session.match.tributePhase).toBe("ready");
    expectFullHands(session);
  });

  test("代替掉线真人选的牌，与机器人自己会选的一致", () => {
    const finished = ["south", "north"] as const;
    let session = secondRound(finished, SEATS);
    for (let step = 0; step < 4; step += 1) {
      const [seat] = pendingTributeSeats(session);
      const choice = automatedTributeChoice(session, seat);
      if (!choice) throw new Error("expected an automated choice");
      session =
        choice.kind === "tribute"
          ? submitTribute(session, seat, choice.cardId, SEATS)
          : submitReturn(session, seat, choice.cardId, SEATS);
    }
    expect(pendingTributeSeats(session)).toEqual([]);
    expect(automatedTributeChoice(session, "south")).toBeUndefined();
    expect(session.game.state).toEqual(secondRound(finished, []).game.state);
  });
});

describe("双下之后的进贡、还贡和先出权", () => {
  const ORDER = ["south", "east", "north", "west"] as const;
  /** 上一局 `head` 头游、对家二游，直接进入第二局；默认四家都由机器人处理贡牌。 */
  function afterDouble(
    seed: number,
    head: Seat,
    startLevel: "2" | "7" = "2",
    humanSeats: HumanSeats = [],
    strategy?: TableStrategyId,
  ): TableSession {
    const second = ORDER[(ORDER.indexOf(head) + 2) % 4];
    const initial = createTableSession(seed);
    return prepareNextTableSession(
      {
        ...initial,
        game: {
          ...initial.game,
          state: {
            ...initial.game.state,
            completed: true,
            finished: [head, second],
          },
        },
        match: {
          ...initial.match,
          levels: { northSouth: startLevel, eastWest: startLevel },
          currentFinish: [head, second],
        },
      },
      humanSeats,
      strategy,
    );
  }

  test.each(ORDER)("%s 头游：大小不同、一样大、抗贡都按规则", (head) => {
    const at = (step: number) => ORDER[(ORDER.indexOf(head) + step) % 4];
    const [downstream, second, upstream] = [at(1), at(2), at(3)];
    const seen = { bigger: 0, tie: 0, anti: 0 };
    for (let seed = 0; seed < 60; seed += 1) {
      const next = afterDouble(seed, head);
      const { tributePlan, submittedReturns, levels } = next.match;
      const { current } = next.game.state;
      expect(next.match.previousFinish).toEqual([head, second]);
      expect(levels).toEqual(
        head === "south" || head === "north"
          ? { northSouth: "5", eastWest: "2" }
          : { northSouth: "2", eastWest: "5" },
      );
      if (tributePlan.antiTribute) {
        seen.anti += 1;
        expect(tributePlan.obligations).toEqual([]);
        expect(current).toBe(head);
        continue;
      }
      const [first, other] = tributePlan.obligations;
      expect([first.to, other.to]).toEqual([head, second]);
      expect([first.from, other.from].sort()).toEqual(
        [downstream, upstream].sort(),
      );
      const rank = (id: string) => next.game.cardsById.get(id)!.rank;
      if (rank(first.cardId) === rank(other.cardId)) {
        seen.tie += 1;
        expect(first.from).toBe(downstream);
        expect(current).toBe(downstream);
      } else {
        seen.bigger += 1;
        expect(current).toBe(first.from);
      }
      for (const obligation of [first, other]) {
        const returned = submittedReturns.find(
          (item) => item.from === obligation.to,
        )!;
        expect(returned.to).toBe(obligation.from);
        // 本局打 5。
        expect(["2", "3", "4", "6", "7", "8", "9", "10"]).toContain(
          rank(returned.cardId),
        );
      }
      expect(restoreTableSession(serializeTableSession(next)).match).toEqual(
        next.match,
      );
    }
    for (const [kind, count] of Object.entries(seen))
      expect(count, kind).toBeGreaterThan(0);
  });

  const UNDER_TEN = ["2", "3", "4", "5", "6", "7", "8", "9"];

  test.each(TABLE_STRATEGY_IDS)("打 10 时 %s 机器人只还 2 到 9", (strategy) => {
    let returned = 0;
    for (let seed = 0; seed < 40; seed += 1) {
      const next = afterDouble(seed, ORDER[seed % 4], "7", [], strategy);
      expect(next.match.levelRank).toBe("10");
      for (const { cardId } of next.match.submittedReturns) {
        returned += 1;
        expect(UNDER_TEN).toContain(next.game.cardsById.get(cardId)!.rank);
      }
    }
    expect(returned).toBeGreaterThan(40);
  });

  test("打 10 时玩家也只能选 2 到 9 还贡，选 A 或 10 被拒绝", () => {
    let refused = 0;
    for (let seed = 0; seed < 20; seed += 1) {
      const waiting = afterDouble(seed, "south", "7", "south");
      if (waiting.match.tributePlan.antiTribute) continue;
      const { south } = waiting.game.state.hands;
      const rank = (id: string) => waiting.game.cardsById.get(id)!.rank;
      const choices = getSouthReturnChoices(waiting);
      expect(choices).toEqual(
        south.filter((id) => UNDER_TEN.includes(rank(id))),
      );
      for (const id of south.filter((item) => !choices.includes(item))) {
        refused += 1;
        expect(() => submitSouthReturn(waiting, id)).toThrow();
      }
      expect(submitSouthReturn(waiting, choices[0]).match.tributePhase).toBe(
        "ready",
      );
    }
    expect(refused).toBeGreaterThan(100);
  });
});

describe("打 A 过关与整场结束", () => {
  const DOUBLE: readonly Seat[] = ["south", "north"];
  const THIRD: readonly Seat[] = ["south", "east", "north", "west"];
  const LAST: readonly Seat[] = ["south", "east", "west", "north"];
  const EAST_SINGLE: readonly Seat[] = ["east", "south", "north", "west"];

  /** 跳过出牌，直接给出这一局的名次。 */
  const finishRound = (
    session: TableSession,
    finished: readonly Seat[],
  ): TableSession => ({
    ...session,
    game: {
      ...session.game,
      state: { ...session.game.state, completed: true, finished },
    },
    match: { ...session.match, currentFinish: finished },
  });
  const playRounds = (...finishes: (readonly Seat[])[]): TableSession =>
    finishes.reduce(
      (session, finish) =>
        prepareNextTableSession(finishRound(session, finish), []),
      createTableSession(41),
    );
  /** 2 → 5 → 8 → J → A，轮到打南北的 A。 */
  const atAce = () => playRounds(DOUBLE, DOUBLE, DOUBLE, DOUBLE);

  test("升到 A 的那一局不算赢，必须再打 A 过关", () => {
    const session = atAce();
    expect(session.match).toMatchObject({
      levelRank: "A",
      levels: { northSouth: "A", eastWest: "2" },
    });
    expect(matchWinner(session)).toBeUndefined();
  });

  test.each([
    ["头游加二游", DOUBLE],
    ["头游加三游", THIRD],
  ])("%s过 A：赢得整场，不能再发下一局或重开本局", (_, finish) => {
    const won = finishRound(atAce(), finish);
    expect(matchWinner(won)).toBe("northSouth");
    expect(() => prepareNextTableSession(won)).toThrow("match is over");
    expect(() => restartCurrentTableSession(won, 5)).toThrow("match is over");
  });

  test("头游加末游不算过：留在 A 接着打，次数不限，也不退回 2", () => {
    let session = atAce();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const finished = finishRound(session, LAST);
      expect(matchWinner(finished)).toBeUndefined();
      session = prepareNextTableSession(finished, []);
      expect(session.match).toMatchObject({
        levelRank: "A",
        levels: { northSouth: "A", eastWest: "2" },
      });
    }
    expect(matchWinner(finishRound(session, THIRD))).toBe("northSouth");
  });

  test("对方主打时双上只是取回主打权，下一局再冲 A", () => {
    const eastPlays = prepareNextTableSession(
      finishRound(atAce(), EAST_SINGLE),
      [],
    );
    expect(eastPlays.match).toMatchObject({
      levelRank: "3",
      levels: { northSouth: "A", eastWest: "3" },
    });
    const regained = finishRound(eastPlays, DOUBLE);
    expect(matchWinner(regained)).toBeUndefined();
    const next = prepareNextTableSession(regained, []);
    expect(next.match.levelRank).toBe("A");
    expect(matchWinner(finishRound(next, DOUBLE))).toBe("northSouth");
  });

  test("真实打到整场结束后存档，恢复出来仍是结束状态", () => {
    let session = atAce();
    for (let step = 0; !matchWinner(session); step += 1) {
      if (step > 4_000) throw new Error("整场没有结束");
      if (session.game.state.completed) {
        session = prepareNextTableSession(session, []);
        continue;
      }
      const action = chooseTableBotAction(session.game);
      if (!action) throw new Error("没有可用动作");
      const result = applyTableSessionAction(session, action);
      if (!result.ok) throw new Error(result.code);
      session = result.session;
    }
    const restored = restoreTableSession(serializeTableSession(session));
    expect(matchWinner(restored)).toBe(matchWinner(session));
    expect(restored.game.state.completed).toBe(true);
  }, 180_000);
});

test("产品机器人连续打多局整场比赛：每步合法、含贡牌、不卡住、牌数守恒", async () => {
  let tributeRounds = 0;
  for (const seed of [11, 12, 13, 14]) {
    let session = createTableSession(seed);
    for (let round = 0; round < 8; round += 1) {
      // 让出一次执行权，测试工具才能及时收到进度。
      await new Promise((resolve) => setTimeout(resolve, 0));
      const dealt = Object.values(session.game.state.hands);
      expect(dealt.map((hand) => hand.length)).toEqual([27, 27, 27, 27]);
      expect(new Set(dealt.flat()).size).toBe(108);
      if (session.match.tributePlan.obligations.length > 0) tributeRounds += 1;
      for (let step = 0; !session.game.state.completed; step += 1) {
        if (step > 400) throw new Error(`seed ${seed} 第 ${round + 1} 局卡住`);
        const action = chooseTableBotAction(session.game);
        if (!action) throw new Error(`seed ${seed} 没有可用动作`);
        const result = applyTableSessionAction(session, action);
        if (!result.ok) throw new Error(`seed ${seed}：${result.code}`);
        session = result.session;
      }
      if (matchWinner(session)) break;
      session = prepareNextTableSession(session, []);
    }
  }
  expect(tributeRounds).toBeGreaterThan(5);
}, 180_000);

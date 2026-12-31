import { expect, it } from "vitest";
import {
  chooseTableBotAction,
  chooseTableHintAction,
  chooseTableStrategicDecision,
  createTableGame,
  submitTableAction,
} from "./table-controller";
import {
  applyTableSessionAction,
  createTableSession,
  prepareNextTableSession,
  type TableSession,
} from "./table-session";
import {
  DEFAULT_TABLE_STRATEGY,
  isTableStrategyId,
  replayTableStrategy,
  TABLE_STRATEGY_IDS,
  type TableStrategyId,
} from "./table-strategies";
import { describeAction, scenarioGame } from "./tactical/scenario-testkit";

it("默认用最新的 tactical-v3，也可以选 tactical-v2 和 tactical-v1", () => {
  expect(DEFAULT_TABLE_STRATEGY).toBe("tactical-v3");
  expect(TABLE_STRATEGY_IDS).toEqual([
    "tactical-v3",
    "tactical-v2",
    "tactical-v1",
  ]);
  expect(isTableStrategyId("tactical-v1")).toBe(true);
  for (const value of ["normal-vNext", "", undefined, 1])
    expect(isTableStrategyId(value)).toBe(false);
  const game = createTableGame(700900000);
  expect(chooseTableStrategicDecision(game)?.reasons).toEqual(["tactical-v3"]);
  for (const id of TABLE_STRATEGY_IDS) {
    expect(chooseTableStrategicDecision(game, id)?.reasons).toEqual([id]);
    expect(chooseTableHintAction(game, id)).toEqual(
      chooseTableBotAction(game, id),
    );
  }
});

it("重放旧记录：没记策略名的按 v1，认得的照用，已撤下的策略用默认值", () => {
  expect(replayTableStrategy(undefined)).toBe("tactical-v1");
  for (const id of TABLE_STRATEGY_IDS) expect(replayTableStrategy(id)).toBe(id);
  expect(replayTableStrategy("tactical-v9")).toBe(DEFAULT_TABLE_STRATEGY);
});

it("各策略都把 ♣7653 加逢人配当同花顺出，不当普通顺子", () => {
  const game = scenarioGame({
    level: "J",
    self: "west",
    hand: "7c 6c 5c Jh 3c",
    counts: { east: 18, north: 15, south: 21 },
  });
  for (const id of TABLE_STRATEGY_IDS)
    expect(describeAction(game, chooseTableBotAction(game, id))).toMatch(
      /^straight-flush:/,
    );
});

/** 同一手牌局里四家都用一种策略，记下每一步。 */
function transcript(seed: number, strategy: TableStrategyId): string {
  const levels = ["2", "3", "5", "6", "8", "10", "J", "K", "A"] as const;
  let game = createTableGame(seed, {
    levelRank: levels[seed % levels.length],
    leader: (["east", "south", "west", "north"] as const)[seed % 4],
  });
  const steps: string[] = [];
  while (!game.state.completed) {
    const action = chooseTableBotAction(game, strategy)!;
    steps.push(action.type === "pass" ? "-" : action.cardIds.join(","));
    const result = submitTableAction(game, action);
    if (!result.ok) throw new Error(result.code);
    game = {
      ...game,
      state: result.state,
      publicEvents: [
        ...game.publicEvents,
        {
          sequence: game.publicEvents.length,
          type: "action.applied",
          actorId: action.actor,
          payload: { action },
        },
      ],
    };
  }
  return steps.join("|") + "|";
}

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(bytes).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

it("tactical-v1 不被意外改动：整局出牌与记录的指纹相同", async () => {
  // 指纹由 d0c4f4b 的源码算出。改动共用代码后若这里失败，说明原版被连带改变了。
  // 第三局在 P14 更新过：逢人配改按最大的解释出牌，v1 也一起修正。
  // 第四局是双下：guandan-v7 起本局提前结束，指纹只算到对方两家出完为止。
  for (const [seed, expected] of [
    [700900000, "c658a903b34480d9"],
    [700900001, "c2e95b05d059973d"],
    [700900002, "8269938cc4849f1c"],
    [700900003, "c3ff887d01e7d16a"],
  ] as const)
    expect(await digest(transcript(seed, "tactical-v1"))).toBe(expected);
}, 30_000);

it.each([
  [700900000, "f6f3d9c266295641"],
  [700900001, "eb4de4c0d5f57986"],
  [700900002, "27ef8f15073d5a24"],
  [700900003, "0fb7122a49c67e66"],
])(
  "tactical-v2 不被意外改动：种子 %i 的整局出牌与记录的指纹相同",
  async (seed, expected) => {
    // 指纹由 a3507ba 的代码算出；有意改动 v2 时才更新。
    expect(await digest(transcript(seed, "tactical-v2"))).toBe(expected);
  },
  30_000,
);

it.each([
  [700900000, "f6f3d9c266295641"],
  [700900001, "975b5dc4adae0bb5"],
  [700900002, "d1c98f5cfa876646"],
  [700900003, "087a1c86ebf4f8ee"],
])(
  "tactical-v3 不被意外改动：种子 %i 的整局出牌与记录的指纹相同",
  async (seed, expected) => {
    // 指纹由接入时（P19-11）的代码算出；有意改动 v3 时才更新。
    expect(await digest(transcript(seed, "tactical-v3"))).toBe(expected);
  },
  60_000,
);

function finishRound(session: TableSession): TableSession {
  let current = session;
  while (!current.game.state.completed) {
    const action = chooseTableBotAction(current.game, "tactical-v1")!;
    const result = applyTableSessionAction(current, action);
    if (!result.ok) throw new Error(result.code);
    current = result.session;
  }
  return current;
}

it("机器人还贡按所选策略：v1 还最小的，v2 会挑别的牌，v3 与 v2 相同", () => {
  let returns = 0;
  let different = 0;
  for (let seed = 1; seed <= 12; seed += 1) {
    const finished = finishRound(createTableSession(seed));
    const [v1, v2, v3] = (
      ["tactical-v1", "tactical-v2", "tactical-v3"] as const
    ).map(
      (strategy) =>
        // 四家都由机器人进贡、还贡。
        prepareNextTableSession(finished, [], strategy).match,
    );
    expect(v3.submittedReturns).toEqual(v2.submittedReturns);
    expect(v2.submittedTributes).toEqual(v1.submittedTributes);
    returns += v1.submittedReturns.length;
    v1.submittedReturns.forEach((item, index) => {
      if (item.cardId !== v2.submittedReturns[index].cardId) different += 1;
    });
  }
  expect(returns).toBeGreaterThan(8);
  expect(different).toBeGreaterThan(0);
}, 30_000);

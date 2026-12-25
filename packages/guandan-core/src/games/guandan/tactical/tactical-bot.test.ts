import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Card, Seat } from "../../../platform/types";
import { projectPublicActions } from "../public-action-projection";
import { createTableGame, type TableGame } from "../table-controller";
import { applyAction, validateAction, type TurnAction } from "../turns";
import { chooseTacticalBotAction, type TacticalView } from "./tactical-bot";
import { TACTICAL_CASES } from "./tactical-cases";
import {
  describeAction,
  reshuffleHidden,
  scenarioGame,
} from "./scenario-testkit";

function viewOf(game: TableGame): TacticalView {
  const { state } = game;
  return {
    selfSeat: state.current,
    levelRank: game.levelRank ?? "2",
    selfHand: state.hands[state.current].map((id) => game.cardsById.get(id)!),
    highest: state.highest,
    highestSeat: state.highestSeat,
    publicActions: projectPublicActions(game.publicEvents, game.cardsById),
    remainingCardCounts: Object.fromEntries(
      Object.entries(state.hands).map(([seat, ids]) => [seat, ids.length]),
    ) as Record<Seat, number>,
  };
}
const decide = (game: TableGame) => chooseTacticalBotAction(viewOf(game));

/** 新策略四家自我对局，逐步回调；每轮让出一次事件循环，免得测试框架以为卡死。 */
async function playOut(
  seed: number,
  onTurn: (game: TableGame, action: TurnAction) => void,
): Promise<TableGame> {
  const levels = ["2", "6", "10", "K", "A"] as const;
  let game = createTableGame(seed, {
    levelRank: levels[seed % levels.length],
    leader: "south",
  });
  for (let turn = 0; !game.state.completed; turn += 1) {
    if (turn % 4 === 0) await new Promise((done) => setTimeout(done));
    if (turn > 500) throw new Error(`种子 ${seed} 未能结束`);
    const action = decide(game)?.action;
    if (!action) throw new Error(`种子 ${seed} 没有给出动作`);
    onTurn(game, action);
    const result = applyAction(game.state, action);
    if (!result.ok) throw new Error(`种子 ${seed}：${result.code}`);
    game = {
      ...game,
      state: result.state,
      publicEvents: [
        ...game.publicEvents,
        {
          sequence: turn,
          type: "action.applied",
          actorId: action.actor,
          payload: { action },
        },
      ],
    };
  }
  return game;
}

describe("固定牌例", () => {
  it.each(TACTICAL_CASES.map((item) => [item.id, item.name, item] as const))(
    "%s %s",
    (_id, _name, item) => {
      // 隐藏手牌换几种分法，结论不应依赖别家实际拿了什么。
      for (const seed of [1, 2, 3]) {
        const game = scenarioGame({ ...item.scenario, seed });
        const action = describeAction(game, decide(game)?.action);
        expect(item.accept(action), action).toBe(true);
      }
    },
  );
});

describe("公平与稳定", () => {
  it("F1：交换其他三家的隐藏手牌不改变选择", async () => {
    let compared = 0;
    for (const seed of [11, 12, 13])
      await playOut(seed, (game, action) => {
        compared += 1;
        for (const shuffle of [1, 2])
          expect(
            decide(reshuffleHidden(game, shuffle * 1000 + compared))?.action,
          ).toEqual(action);
      });
    expect(compared).toBeGreaterThan(100);
  }, 120_000);

  it("F2：重复调用或打乱手牌顺序，选择相同", async () => {
    await playOut(21, (game, action) => {
      const view = viewOf(game);
      expect(chooseTacticalBotAction(view)?.action).toEqual(action);
      expect(
        chooseTacticalBotAction({
          ...view,
          selfHand: [...view.selfHand].reverse(),
        })?.action,
      ).toEqual(action);
    });
  }, 120_000);

  it("F3：策略源码不使用随机数、时钟，也不接触 TurnState", () => {
    const directory = dirname(fileURLToPath(import.meta.url));
    const sources = readdirSync(directory).filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        file !== "scenario-testkit.ts",
    );
    expect(sources).toContain("evaluation.ts");
    for (const file of sources)
      expect(readFileSync(join(directory, file), "utf8"), file).not.toMatch(
        /Math\.random|\bDate\b|performance|monotonicNow|TurnState|TableGame\b/,
      );
  });

  it("F4：自我对局每一步都通过规则校验，且从不炸队友（能就此走完除外）", async () => {
    const partner = {
      east: "west",
      west: "east",
      south: "north",
      north: "south",
    } as const;
    const bombs = ["normal-bomb", "straight-flush", "four-jokers"];
    for (let seed = 31; seed <= 38; seed += 1)
      await playOut(seed, (game, action) => {
        expect(validateAction(game.state, action).ok).toBe(true);
        if (action.type === "pass") return;
        const { highestSeat, hands } = game.state;
        if (
          highestSeat === partner[action.actor] &&
          bombs.includes(action.interpretation.type)
        )
          expect(hands[action.actor]).toHaveLength(action.cardIds.length);
      });
  }, 120_000);

  it("F5：两张逢人配的整手牌也在 300 毫秒内", () => {
    for (const seed of [1, 2, 3]) {
      const game = scenarioGame({
        level: "7",
        hand: "7h 7h",
        counts: { east: 27, north: 27, west: 27 },
        seed,
      });
      const held = new Set(Object.values(game.state.hands).flat());
      const extra = [...game.cardsById.values()].filter(
        (card: Card) => !held.has(card.id),
      );
      const view = viewOf(game);
      const full = {
        ...view,
        publicActions: [],
        selfHand: [...view.selfHand, ...extra],
      };
      expect(full.selfHand).toHaveLength(27);
      chooseTacticalBotAction(full);
      const started = performance.now();
      chooseTacticalBotAction(full);
      expect(performance.now() - started).toBeLessThan(300);
    }
  });
});

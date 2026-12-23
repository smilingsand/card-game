import { afterEach, expect, it, vi } from "vitest";
import { validateAction } from "../turns";
import {
  chooseTableBotAction,
  chooseTableHintAction,
} from "../table-controller";
import { chooseTacticalBotAction } from "./tactical-bot";
import { scenarioGame } from "./scenario-testkit";

vi.mock("./tactical-bot", () => ({ chooseTacticalBotAction: vi.fn() }));
const tactical = vi.mocked(chooseTacticalBotAction);
const game = scenarioGame({
  hand: "9c 6s 6h Js Jd",
  counts: { east: 6, north: 6, west: 6 },
  table: { seat: "west", cards: "5s" },
});

afterEach(() => tactical.mockReset());

it.each([
  ["没有结果", () => undefined],
  [
    "给出不合法的动作",
    () => ({
      action: { type: "pass" as const, actor: "east" as const },
      score: 0,
    }),
  ],
  [
    "抛出异常",
    () => {
      throw new Error("boom");
    },
  ],
])("F6：新策略%s时退回旧策略，牌局不中断", (_name, behaviour) => {
  tactical.mockImplementation(behaviour);
  const action = chooseTableBotAction(game);
  expect(action && validateAction(game.state, action).ok).toBe(true);
  expect(chooseTableHintAction(game)).toEqual(action);
  expect(tactical).toHaveBeenCalled();
});

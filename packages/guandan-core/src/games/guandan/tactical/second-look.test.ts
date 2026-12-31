import { describe, expect, it } from "vitest";
import { projectPublicActions } from "../public-action-projection";
import { createTableGame, type TableGame } from "../table-controller";
import { applyAction, type TurnAction } from "../turns";
import { describeAction, reshuffleHidden } from "./scenario-testkit";
import { rankTacticalDecisions, type TacticalView } from "./tactical-bot";
import { chooseSecondLookAction, SECOND_LOOK_FIXES } from "./second-look";

function viewOf(game: TableGame): TacticalView {
  const { state } = game;
  const count = (seat: keyof typeof state.hands) => state.hands[seat].length;
  return {
    selfSeat: state.current,
    levelRank: game.levelRank ?? "2",
    selfHand: state.hands[state.current].map((id) => game.cardsById.get(id)!),
    highest: state.highest,
    highestSeat: state.highestSeat,
    publicActions: projectPublicActions(game.publicEvents, game.cardsById),
    remainingCardCounts: {
      south: count("south"),
      east: count("east"),
      north: count("north"),
      west: count("west"),
    },
  };
}
const v2 = (game: TableGame) => rankTacticalDecisions(viewOf(game))[0].action;
const v3 = (game: TableGame) =>
  chooseSecondLookAction(viewOf(game), SECOND_LOOK_FIXES)!.action;

function step(game: TableGame, action: TurnAction): TableGame {
  const result = applyAction(game.state, action);
  if (!result.ok) throw new Error(result.code);
  return {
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
/** 由 v2 自对弈走到第 turns 手。 */
function replay(
  seed: number,
  options: Parameters<typeof createTableGame>[1],
  turns: number,
): TableGame {
  let game = createTableGame(seed, options);
  for (let turn = 0; turn < turns; turn += 1) game = step(game, v2(game));
  return game;
}

describe("tactical-v3", () => {
  it("开关全关时与 v2 相同；打开后每一步合法、只看公开信息、结果稳定", async () => {
    let game = createTableGame(41, { levelRank: "6", leader: "south" });
    let reviewed = 0;
    while (!game.state.completed) {
      await new Promise((done) => setTimeout(done));
      const view = viewOf(game);
      const base = v2(game);
      expect(chooseSecondLookAction(view, {})?.action).toEqual(base);
      const action = v3(game);
      // 重排其他三家的隐藏手牌、打乱自己的手牌顺序，都不影响选择。
      expect(v3(reshuffleHidden(game, 700 + reviewed))).toEqual(action);
      expect(
        chooseSecondLookAction(
          { ...view, selfHand: [...view.selfHand].reverse() },
          SECOND_LOOK_FIXES,
        )?.action,
      ).toEqual(action);
      reviewed += 1;
      game = step(game, action);
    }
    expect(reviewed).toBeGreaterThan(40);
  }, 120_000);
});

describe("确认过的失误牌局", () => {
  // 牌局由 v2 自对弈走到第几手；后两列是 v2 的选择和复核后的选择。
  it.each([
    ["after-finish", 70000232, "5", "north", 60, "pair:9 9", "pass"],
    [
      "after-finish",
      70000108,
      "J",
      "south",
      52,
      "single:A",
      "three-with-pair:10 10 10 4 4",
    ],
    ["after-finish", 70000028, "9", "north", 51, "pass", "single:Q"],
    ["endgame", 70000176, "A", "east", 47, "normal-bomb:K K K K K", "pass"],
    ["endgame", 70000360, "3", "south", 43, "normal-bomb:7 7 7 7 7", "pass"],
    ["bomb-timing", 70000089, "5", "west", 35, "normal-bomb:2 2 2 2", "pass"],
    [
      "follow-choice",
      70000120,
      "10",
      "east",
      36,
      "pass",
      "three-consecutive-pairs:J J K K Q Q",
    ],
    ["follow-choice", 70000324, "6", "east", 46, "pair:6 6", "pair:A A"],
  ] as const)(
    "%s：种子 %i",
    (fix, seed, levelRank, leader, turns, before, after) => {
      const game = replay(seed, { levelRank, leader }, turns);
      expect(describeAction(game, v2(game))).toBe(before);
      const plan = { [fix]: SECOND_LOOK_FIXES[fix] };
      expect(
        describeAction(
          game,
          chooseSecondLookAction(viewOf(game), plan)?.action,
        ),
      ).toBe(after);
    },
    30_000,
  );
});

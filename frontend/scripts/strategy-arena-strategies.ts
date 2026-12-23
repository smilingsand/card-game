import {
  chooseTacticalBotAction,
  DEFAULT_PARAMETERS,
  projectPublicActions,
  validateAction,
  type Seat,
  type TableGame,
  type TacticalParameters,
  type TacticalView
} from "@card-game/guandan-core";
import { handOf, normalVNextStrategy, type ArenaStrategy } from "./strategy-arena-runner";

export function tacticalView(game: TableGame): TacticalView {
  const { state } = game;
  return {
    selfSeat: state.current,
    levelRank: game.levelRank ?? "2",
    selfHand: handOf(game, state.current),
    highest: state.highest,
    highestSeat: state.highestSeat,
    publicActions: projectPublicActions(game.publicEvents, game.cardsById),
    remainingCardCounts: Object.fromEntries(
      Object.entries(state.hands).map(([seat, ids]) => [seat, ids.length])
    ) as Record<Seat, number>
  };
}

/** 新策略；参数可替换，供离线调参使用。 */
export function tacticalStrategy(
  name = "tactical-v1",
  parameters: TacticalParameters = DEFAULT_PARAMETERS
): ArenaStrategy {
  return {
    name,
    choose(game) {
      const decision = chooseTacticalBotAction(tacticalView(game), parameters);
      if (decision && validateAction(game.state, decision.action).ok)
        return { action: decision.action };
      const fallback = normalVNextStrategy.choose(game);
      return fallback && { ...fallback, fallback: true };
    }
  };
}

const STRATEGIES: readonly ArenaStrategy[] = [tacticalStrategy(), normalVNextStrategy];

export function arenaStrategy(name: string): ArenaStrategy {
  const found = STRATEGIES.find((strategy) => strategy.name === name);
  if (!found)
    throw new Error(
      `未知策略 ${name}，可选：${STRATEGIES.map((strategy) => strategy.name).join("、")}`
    );
  return found;
}

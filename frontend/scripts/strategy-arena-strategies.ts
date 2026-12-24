import {
  projectPublicActions,
  validateAction,
  type Seat,
  type TableGame,
  type TacticalDecision,
  type TacticalParameters,
  type TacticalView
} from "@card-game/guandan-core";
import { handOf, normalVNextStrategy, type ArenaStrategy } from "./strategy-arena-runner";

/** 任一版本的 tactical-bot.ts 打包后的导出。 */
export interface TacticalModule {
  readonly chooseTacticalBotAction: (
    view: TacticalView,
    parameters?: TacticalParameters
  ) => TacticalDecision | undefined;
}

/** 策略只能看到这个视图：自己的手牌加公开信息。 */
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

export function tacticalStrategy(
  name: string,
  module: TacticalModule,
  parameters?: TacticalParameters
): ArenaStrategy {
  return {
    name,
    choose(game) {
      const decision = module.chooseTacticalBotAction(tacticalView(game), parameters);
      if (decision && validateAction(game.state, decision.action).ok)
        return { action: decision.action };
      const fallback = normalVNextStrategy.choose(game);
      return fallback && { ...fallback, fallback: true };
    }
  };
}

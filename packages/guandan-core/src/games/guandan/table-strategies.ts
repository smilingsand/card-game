// Shared Guandan core source.
/**
 * 牌桌上可选的机器人策略，第一个是最新的，也是默认值。
 * 单机、联机、提示、界面和协议都用这里的名称；加新策略只需在此登记。
 */
import type { Card } from "../../platform/types";
import type { LevelRank } from "./tactical/hand-model";
import { DEFAULT_PARAMETERS, FORMULA_PARAMETERS } from "./tactical/parameters";
import { chooseSecondLookAction } from "./tactical/second-look";
import {
  chooseTacticalBotAction,
  type TacticalDecision,
  type TacticalView,
} from "./tactical/tactical-bot";
import {
  chooseTributeReturn,
  lowestTributeReturn,
} from "./tactical/tribute-return";

export const TABLE_STRATEGY_IDS = [
  "tactical-v3",
  "tactical-v2",
  "tactical-v1",
] as const;
export type TableStrategyId = (typeof TABLE_STRATEGY_IDS)[number];
export const DEFAULT_TABLE_STRATEGY: TableStrategyId = TABLE_STRATEGY_IDS[0];

export const isTableStrategyId = (value: unknown): value is TableStrategyId =>
  TABLE_STRATEGY_IDS.some((id) => id === value);

/** 没记策略名的旧记录，机器人还贡一律还最小的牌，即 tactical-v1 的办法。 */
const LEGACY_TABLE_STRATEGY: TableStrategyId = "tactical-v1";

/**
 * 重放旧记录时用的策略。认不出的名字来自已经撤下的策略，改用默认值，房间才能恢复；
 * 撤下某个策略时，默认值的还贡办法须与它相同，否则重放出的手牌会变（v3 与 v2 相同）。
 */
export const replayTableStrategy = (value: unknown): TableStrategyId =>
  value === undefined
    ? LEGACY_TABLE_STRATEGY
    : isTableStrategyId(value)
      ? value
      : DEFAULT_TABLE_STRATEGY;

interface TableStrategy {
  readonly choose: (view: TacticalView) => TacticalDecision | undefined;
  readonly chooseReturn: (
    hand: readonly Card[],
    tribute: Card,
    choices: readonly Card[],
    levelRank: LevelRank,
  ) => Card | undefined;
}

export const TABLE_STRATEGIES: Readonly<
  Record<TableStrategyId, TableStrategy>
> = {
  /** v2 选牌后，在它容易出错的几类局面里模拟复核（ADR-0044）；还贡同 v2。 */
  "tactical-v3": {
    choose: (view) => chooseSecondLookAction(view),
    chooseReturn: chooseTributeReturn,
  },
  /** 公式选出前几名，再抽样推演、残局精算；还掉最不伤手牌的一张。 */
  "tactical-v2": {
    choose: (view) => chooseTacticalBotAction(view, DEFAULT_PARAMETERS),
    chooseReturn: chooseTributeReturn,
  },
  /** 只用评估公式；还最小的一张。出牌同 P8-06（d0c4f4b），只多了逢人配按最大解释出牌的修正（P14）。 */
  "tactical-v1": {
    choose: (view) => chooseTacticalBotAction(view, FORMULA_PARAMETERS),
    chooseReturn: (_hand, _tribute, choices, levelRank) =>
      lowestTributeReturn(choices, levelRank),
  },
};

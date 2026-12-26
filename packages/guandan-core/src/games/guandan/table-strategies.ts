// Shared Guandan core source.
/**
 * 牌桌上可选的机器人策略，第一个是最新的，也是默认值。
 * 单机、联机、提示、界面和协议都用这里的名称；加新策略只需在此登记。
 */
import type { Card } from "../../platform/types";
import type { LevelRank } from "./tactical/hand-model";
import {
  DEFAULT_PARAMETERS,
  FORMULA_PARAMETERS,
  type TacticalParameters,
} from "./tactical/parameters";
import {
  chooseTributeReturn,
  lowestTributeReturn,
} from "./tactical/tribute-return";

export const TABLE_STRATEGY_IDS = ["tactical-v2", "tactical-v1"] as const;
export type TableStrategyId = (typeof TABLE_STRATEGY_IDS)[number];
export const DEFAULT_TABLE_STRATEGY: TableStrategyId = TABLE_STRATEGY_IDS[0];

export const isTableStrategyId = (value: unknown): value is TableStrategyId =>
  TABLE_STRATEGY_IDS.some((id) => id === value);

interface TableStrategy {
  readonly parameters: TacticalParameters;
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
  /** 公式选出前几名，再抽样推演、残局精算；还掉最不伤手牌的一张。 */
  "tactical-v2": {
    parameters: DEFAULT_PARAMETERS,
    chooseReturn: chooseTributeReturn,
  },
  /** 只用评估公式；还最小的一张。出牌同 P8-06（d0c4f4b），只多了逢人配按最大解释出牌的修正（P14）。 */
  "tactical-v1": {
    parameters: FORMULA_PARAMETERS,
    chooseReturn: (_hand, _tribute, choices, levelRank) =>
      lowestTributeReturn(choices, levelRank),
  },
};

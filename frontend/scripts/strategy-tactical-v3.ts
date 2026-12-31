/** 参赛者 `tactical-v3`：v2 选牌后复核，与游戏里的 v3 相同。 */
import type { TacticalView } from "@card-game/guandan-core";
import { chooseSecondLookAction } from "../../packages/guandan-core/src/games/guandan/tactical/second-look";

export const chooseTacticalBotAction = (view: TacticalView) => chooseSecondLookAction(view);

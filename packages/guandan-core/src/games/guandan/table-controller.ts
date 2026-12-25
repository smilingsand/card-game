// Shared Guandan core source.
import {
  dealFourPlayers,
  generateDeck,
  shuffleDeck,
} from "../../platform/deck";
import type { Card, Event, Rank, Seat } from "../../platform/types";
import type { SecureSeed } from "../../platform/secure-seed";
import { chooseNormalVNextBotAction } from "./normal-vnext-bot";
import { describeNormalVNextAction } from "./normal-vnext-bot";
import { diagnoseNormalVNextAction } from "./normal-vnext-metrics";
import { createBotView } from "./bot-view";
import { compareInterpretations } from "./comparison";
import { projectPublicActions } from "./public-action-projection";
import { getLegalActions } from "./legal-actions";
import { recognizePatterns, type PatternInterpretation } from "./patterns";
import { getCompleteLegalCandidates } from "./rule-complete-legal-actions";
import {
  DEFAULT_TABLE_STRATEGY,
  TABLE_STRATEGIES,
  type TableStrategyId,
} from "./table-strategies";
import { chooseTacticalBotAction } from "./tactical/tactical-bot";
import {
  applyAction,
  validateAction,
  type TurnAction,
  type TurnResult,
  type TurnState,
} from "./turns";

const SEATS: readonly Seat[] = ["east", "south", "west", "north"];
const INITIAL_LEVEL_RANK = "2" as const;

export interface NormalVNextPreviewDiagnostic {
  readonly action: TurnAction;
  readonly reasons: readonly string[];
  readonly structureDamageCost: number;
  readonly controlResourceCost: number;
  readonly wildcardOpportunityCost: number;
  readonly contest: string;
  readonly alerts: readonly string[];
}

export interface TableGame {
  readonly cardsById: ReadonlyMap<string, Card>;
  readonly state: TurnState;
  readonly levelRank?: Exclude<Rank, "small-joker" | "big-joker">;
  /** 所有已提交动作的公开事实；机器人只能从这里记牌。 */
  readonly publicEvents: readonly Event[];
  /** 连续赛局提供的公共上下文；不进入规则裁决或手牌状态。 */
  readonly strategyMatchContext?: import("./bot-view").StrategyMatchContext;
}

export function createTableGame(
  seed: number | SecureSeed = 0,
  options: {
    readonly levelRank?: Exclude<Rank, "small-joker" | "big-joker">;
    readonly leader?: Seat;
  } = {},
): TableGame {
  const cards = shuffleDeck(
    generateDeck({ deckCount: 2, includeJokers: true }),
    seed,
  );
  const deal = dealFourPlayers(cards);

  return {
    cardsById: new Map(cards.map((card) => [card.id, card])),
    levelRank: options.levelRank ?? INITIAL_LEVEL_RANK,
    state: {
      hands: {
        east: deal.east.map((card) => card.id),
        south: deal.south.map((card) => card.id),
        west: deal.west.map((card) => card.id),
        north: deal.north.map((card) => card.id),
      },
      current: options.leader ?? "south",
      leader: options.leader ?? "south",
      passes: 0,
      finished: [],
    },
    publicEvents: [],
  };
}

/** 机器人和提示使用规则层生成的完整合法动作集合。 */
export function getLegalBotActions(game: TableGame): readonly TurnAction[] {
  const hand = game.state.hands[game.state.current]
    .map((cardId) => game.cardsById.get(cardId))
    .filter((card): card is Card => card !== undefined);
  return getCompleteLegalCandidates({
    state: game.state,
    selfHand: hand,
    levelRank: game.levelRank ?? INITIAL_LEVEL_RANK,
  });
}

/** @deprecated P1-15E 起机器人会枚举可跟的非单张牌型；保留旧导出供调用方平滑迁移。 */
export const getLegalSingleActions = getLegalBotActions;

/**
 * 同一组牌有多种逢人配解释时，最大的排最前：打出的是同一组牌，配得越大越有利。
 * 大小相同则优先让逢人配当它自己；互相不能比较的牌型保持规则层给出的顺序。
 */
function strongestFirst(
  interpretations: readonly PatternInterpretation[],
  cardsById: ReadonlyMap<string, Card>,
): readonly PatternInterpretation[] {
  const asItself = (item: PatternInterpretation) =>
    Object.entries(item.wildcardAs).filter(([cardId, as]) => {
      const card = cardsById.get(cardId);
      return card?.rank === as.rank && card.suit === as.suit;
    }).length;
  const typeOrder = [...new Set(interpretations.map((item) => item.type))];
  return [...interpretations].sort((left, right) => {
    const comparison = compareInterpretations(left, right);
    if (!comparison.ok)
      return typeOrder.indexOf(left.type) - typeOrder.indexOf(right.type);
    if (comparison.result !== "equal")
      return comparison.result === "greater" ? -1 : 1;
    return asItself(right) - asItself(left);
  });
}

/** 牌型识别和跟牌合法性均委托规则引擎；UI 仅传递所选实体牌 ID，并采用第一个结果。 */
export function getSelectedPlayActions(
  game: TableGame,
  selectedCardIds: readonly string[],
): readonly TurnAction[] {
  const cards = selectedCardIds
    .map((cardId) => game.cardsById.get(cardId))
    .filter((card): card is Card => card !== undefined);
  if (cards.length !== selectedCardIds.length) return [];

  const recognition = recognizePatterns(
    cards,
    game.levelRank ?? INITIAL_LEVEL_RANK,
  );
  if (!recognition.ok) return [];
  return getLegalActions(
    game.state,
    strongestFirst(recognition.interpretations, game.cardsById).map(
      (interpretation) => ({
        type: "play" as const,
        actor: game.state.current,
        cardIds: selectedCardIds,
        interpretation,
      }),
    ),
  );
}

export function submitTableAction(
  game: TableGame,
  action: TurnAction,
): TurnResult {
  const validation = validateAction(game.state, action);
  return validation.ok ? applyAction(game.state, action) : validation;
}

/**
 * 机器人与提示共享的生产决策入口。normal 仍使用冻结的回归选牌器确定动作，
 * 随后统一进入 P2.5 的 DecisionExplanation 出口；解释不写回 TableGame。
 */
function createTableBotView(
  game: TableGame,
  legalActions: readonly TurnAction[],
) {
  return createBotView({
    selfSeat: game.state.current,
    leader: game.state.leader,
    highestSeat: game.state.highestSeat,
    levelRank: game.levelRank ?? INITIAL_LEVEL_RANK,
    hand: game.state.hands[game.state.current]
      .map((cardId) => game.cardsById.get(cardId))
      .filter((card): card is Card => card !== undefined),
    publicEvents: game.publicEvents,
    publicActions: projectPublicActions(game.publicEvents, game.cardsById),
    matchContext: game.strategyMatchContext,
    remainingCardCounts: Object.fromEntries(
      SEATS.map((seat) => [seat, game.state.hands[seat].length]),
    ) as Record<Seat, number>,
    legalActions,
  });
}

/** Read-only Preview diagnostic. It calls the exact normal-vNext production selector once. */
export function inspectTableNormalVNext(
  game: TableGame,
): NormalVNextPreviewDiagnostic | undefined {
  const legalActions = getCompleteLegalCandidates({
    state: game.state,
    selfHand: game.state.hands[game.state.current]
      .map((cardId) => game.cardsById.get(cardId))
      .filter((card): card is Card => card !== undefined),
    levelRank: game.levelRank ?? INITIAL_LEVEL_RANK,
  });
  const view = createTableBotView(game, legalActions);
  const decision = chooseNormalVNextBotAction(view);
  if (!decision) return undefined;
  const cost = describeNormalVNextAction(decision.action, view);
  const opponentCounts = Object.entries(view.remainingCardCounts)
    .filter(
      ([seat]) =>
        seat !== view.selfSeat &&
        seat !==
          (view.selfSeat === "east"
            ? "west"
            : view.selfSeat === "west"
              ? "east"
              : view.selfSeat === "south"
                ? "north"
                : "south"),
    )
    .map(([, count]) => count);
  return {
    action: decision.action,
    reasons: decision.reasons,
    structureDamageCost: cost?.structureDamageCost ?? 0,
    controlResourceCost: cost?.controlResourceCost ?? 0,
    wildcardOpportunityCost: cost?.wildcardOpportunityCost ?? 0,
    contest:
      view.highestSeat === undefined
        ? "lead"
        : Math.min(...opponentCounts) <= 3
          ? "block"
          : "conserve",
    alerts: diagnoseNormalVNextAction(view, decision.action),
  };
}

/** 策略自行生成候选，因此不必先做耗时的全量合法动作枚举。 */
function chooseTacticalDecision(game: TableGame, strategy: TableStrategyId) {
  try {
    const decision = chooseTacticalBotAction(
      {
        ...createTableBotView(game, []),
        highest: game.state.highest,
      },
      TABLE_STRATEGIES[strategy].parameters,
    );
    return decision && validateAction(game.state, decision.action).ok
      ? { ...decision, reasons: [strategy] as readonly string[] }
      : undefined;
  } catch {
    // 策略出错不应卡住牌局；离线对战直接调用策略，错误会在那里暴露。
    return undefined;
  }
}

/** 所选策略给不出合法动作时退回 normal-vNext，保证牌局不中断。 */
export function chooseTableStrategicDecision(
  game: TableGame,
  strategy: TableStrategyId = DEFAULT_TABLE_STRATEGY,
) {
  return (
    chooseTacticalDecision(game, strategy) ??
    chooseNormalVNextBotAction(
      createTableBotView(game, getLegalBotActions(game)),
    )
  );
}

/** 人类提示只选中建议牌，评分和机器人领出/跟牌完全一致。 */
export function chooseTableHintAction(
  game: TableGame,
  strategy?: TableStrategyId,
): TurnAction | undefined {
  return chooseTableStrategicDecision(game, strategy)?.action;
}

export function chooseTableBotAction(
  game: TableGame,
  strategy?: TableStrategyId,
): TurnAction | undefined {
  return chooseTableStrategicDecision(game, strategy)?.action;
}

export function formatCard(card: Card): string {
  if (card.rank === "small-joker") return "小王";
  if (card.rank === "big-joker") return "大王";
  const suit = {
    spades: "♠",
    hearts: "♥",
    diamonds: "♦",
    clubs: "♣",
    joker: "",
  }[card.suit];
  return `${suit}${card.rank}`;
}

export function formatInterpretation(
  interpretation: PatternInterpretation,
): string {
  const names: Record<PatternInterpretation["type"], string> = {
    single: "单张",
    pair: "对子",
    triple: "三张",
    "three-with-pair": "三带二",
    "three-consecutive-pairs": "三连对",
    "steel-plate": "钢板",
    straight: "顺子",
    "normal-bomb": "普通炸弹",
    "straight-flush": "同花顺",
    "four-jokers": "四王炸",
  };
  return names[interpretation.type];
}

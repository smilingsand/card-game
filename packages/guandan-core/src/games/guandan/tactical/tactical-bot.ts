// Shared Guandan core source.
/**
 * tactical-v1：理牌 → 记牌 → 比较各种出法之后的局面 → 选择。
 * 输入只含自己的手牌和公开信息；同一局面必得同一选择。
 */
import type { PatternInterpretation } from "../patterns";
import { recognizePatterns } from "../patterns";
import type { BotView } from "../bot-view";
import type { TurnAction } from "../turns";
import { generateCandidates, type Candidate } from "./candidates";
import { TacticalEvaluator } from "./evaluation";
import { changeCard, createHandModel, rankIndex } from "./hand-model";
import { DEFAULT_PARAMETERS, type TacticalParameters } from "./parameters";
import { isBombType, PARTNER, PublicMemory, type Play } from "./public-memory";

export interface TacticalView extends Pick<
  BotView,
  | "selfSeat"
  | "levelRank"
  | "selfHand"
  | "publicActions"
  | "remainingCardCounts"
  | "highestSeat"
> {
  /** 桌面当前最大的牌型，公开信息；领牌时为空。 */
  readonly highest?: PatternInterpretation;
}

export interface TacticalDecision {
  readonly action: TurnAction;
  readonly score: number;
}

const playOf = (highest: PatternInterpretation): Play => ({
  type: highest.type,
  size: highest.cardIds.length,
  strength: highest.comparisonKey.at(-1) ?? 0,
});

/** 交给规则层识别；同一组牌有多种解释时取与候选一致的那一种。 */
function toAction(
  candidate: Candidate,
  view: TacticalView,
): TurnAction | undefined {
  const recognized = recognizePatterns(candidate.cards, view.levelRank);
  if (!recognized.ok) return undefined;
  const interpretation = recognized.interpretations.find(
    (item) =>
      item.type === candidate.type &&
      item.comparisonKey.at(-1) === candidate.strength,
  );
  return (
    interpretation && {
      type: "play",
      actor: view.selfSeat,
      cardIds: candidate.cards.map((card) => card.id),
      interpretation,
    }
  );
}

/** 所有合理出法（含过牌）按得分从高到低排列；能一手出完时只返回那一手。 */
export function rankTacticalActions(
  view: TacticalView,
  parameters: TacticalParameters = DEFAULT_PARAMETERS,
  limit = Number.POSITIVE_INFINITY,
): readonly TacticalDecision[] {
  const level = view.levelRank;
  const levelIndex = rankIndex(level);
  // 先排成固定顺序，手牌的排列方式不影响选择。
  const cards = [...view.selfHand].sort((left, right) =>
    left.id < right.id ? -1 : 1,
  );
  const hand = createHandModel(cards, level);
  const current = view.highest && playOf(view.highest);
  const candidates = generateCandidates(cards, hand, level, current);

  const finishing = candidates.find(
    (candidate) => candidate.size === cards.length,
  );
  const finishingAction = finishing && toAction(finishing, view);
  if (finishingAction)
    return [{ action: finishingAction, score: Number.POSITIVE_INFINITY }];

  // 队友持牌时不用炸弹抢；能就此走完的情况上面已经处理。
  const sensible =
    view.highestSeat === PARTNER[view.selfSeat]
      ? candidates.filter((candidate) => !isBombType(candidate.type))
      : candidates;
  const evaluator = new TacticalEvaluator(
    {
      self: view.selfSeat,
      remaining: view.remainingCardCounts,
      current,
      holder: view.highestSeat,
    },
    new PublicMemory(
      cards,
      view.publicActions ?? [],
      view.remainingCardCounts,
      level,
      levelIndex,
    ),
    levelIndex,
    parameters,
  );
  const options: { score: number; build: () => TurnAction | undefined }[] =
    sensible.map((candidate) => {
      for (const card of candidate.cards) changeCard(hand, card, level, -1);
      const score = evaluator.scorePlay(candidate, hand);
      for (const card of candidate.cards) changeCard(hand, card, level, 1);
      return { score, build: () => toAction(candidate, view) };
    });
  // 同分时过牌优先，所以排在最前（排序稳定）。
  if (current)
    options.unshift({
      score: evaluator.scorePass(hand),
      build: () => ({ type: "pass", actor: view.selfSeat }),
    });
  options.sort((left, right) => right.score - left.score);
  const ranked: TacticalDecision[] = [];
  for (const { score, build } of options) {
    if (ranked.length >= limit) break;
    const action = build();
    if (action) ranked.push({ action, score });
  }
  return ranked;
}

export function chooseTacticalBotAction(
  view: TacticalView,
  parameters: TacticalParameters = DEFAULT_PARAMETERS,
): TacticalDecision | undefined {
  return rankTacticalActions(view, parameters, 1)[0];
}

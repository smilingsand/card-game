// Shared Guandan core source.
/**
 * tactical-v1：理牌 → 记牌 → 比较各种出法之后的局面 → 残局精算或抽样推演 → 选择。
 * 输入只含自己的手牌和公开信息；同一局面必得同一选择。
 */
import type { PatternInterpretation } from "../patterns";
import { recognizePatterns } from "../patterns";
import type { BotView } from "../bot-view";
import type { TurnAction } from "../turns";
import { generateCandidates, type Candidate } from "./candidates";
import { isEndgame, solveOptions } from "./endgame";
import { SURE_WIN, TacticalEvaluator } from "./evaluation";
import { changeCard, createHandModel, rankIndex } from "./hand-model";
import { DEFAULT_PARAMETERS, type TacticalParameters } from "./parameters";
import { isBombType, PARTNER, PublicMemory, type Play } from "./public-memory";
import { searchOptions } from "./search";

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

interface Option {
  readonly score: number;
  /** 空表示过牌。 */
  readonly candidate?: Candidate;
}

/** 公开信息和自己的手牌整理成评估所需的形式，并给每种合理出法打分。 */
function analyse(view: TacticalView, parameters: TacticalParameters) {
  const level = view.levelRank;
  const levelIndex = rankIndex(level);
  // 先排成固定顺序，手牌的排列方式不影响选择。
  const cards = [...view.selfHand].sort((left, right) =>
    left.id < right.id ? -1 : 1,
  );
  const hand = createHandModel(cards, level);
  const current = view.highest && playOf(view.highest);
  const candidates = generateCandidates(cards, hand, level, current);
  const memory = new PublicMemory(
    cards,
    view.publicActions ?? [],
    view.remainingCardCounts,
    level,
    levelIndex,
  );
  const evaluator = new TacticalEvaluator(
    {
      self: view.selfSeat,
      remaining: view.remainingCardCounts,
      current,
      holder: view.highestSeat,
    },
    memory,
    levelIndex,
    parameters,
  );
  // 队友持牌时不用炸弹抢，能就此走完的情况除外。
  const options: Option[] = candidates
    .filter(
      (candidate) =>
        candidate.size === cards.length ||
        view.highestSeat !== PARTNER[view.selfSeat] ||
        !isBombType(candidate.type),
    )
    .map((candidate) => {
      if (candidate.size === cards.length)
        return { candidate, score: Number.POSITIVE_INFINITY };
      for (const card of candidate.cards) changeCard(hand, card, level, -1);
      const score = evaluator.scorePlay(candidate, hand);
      for (const card of candidate.cards) changeCard(hand, card, level, 1);
      return { candidate, score };
    });
  // 同分时过牌优先，所以排在最前（排序稳定）。
  if (current) options.unshift({ score: evaluator.scorePass(hand) });
  options.sort((left, right) => right.score - left.score);
  return { cards, current, memory, evaluator, levelIndex, options };
}

const build = (option: Option, view: TacticalView): TurnAction | undefined =>
  option.candidate
    ? toAction(option.candidate, view)
    : { type: "pass", actor: view.selfSeat };

/** 只用评估公式：所有合理出法（含过牌）按得分从高到低排列。 */
export function rankTacticalActions(
  view: TacticalView,
  parameters: TacticalParameters = DEFAULT_PARAMETERS,
  limit = Number.POSITIVE_INFINITY,
): readonly TacticalDecision[] {
  const ranked: TacticalDecision[] = [];
  for (const option of analyse(view, parameters).options) {
    if (ranked.length >= limit) break;
    const action = build(option, view);
    if (action) ranked.push({ action, score: option.score });
  }
  return ranked;
}

/** 进入推演的候选数；其余候选的评估得分已明显落后。 */
const SEARCH_WIDTH = 8;
/** 评估得分超过它，说明已确认必胜或能一手走完，不需要推演。 */
const DECIDED = 10;

export function chooseTacticalBotAction(
  view: TacticalView,
  parameters: TacticalParameters = DEFAULT_PARAMETERS,
): TacticalDecision | undefined {
  const { cards, current, memory, evaluator, levelIndex, options } = analyse(
    view,
    parameters,
  );
  let shortlist = options.slice(0, SEARCH_WIDTH);
  const pass = options.find((option) => !option.candidate);
  if (pass && !shortlist.includes(pass)) shortlist.push(pass);
  const endgame = isEndgame(view.remainingCardCounts, parameters);
  if (endgame && shortlist[0]?.score < Number.POSITIVE_INFINITY) {
    const counts = Object.values(view.remainingCardCounts);
    // 还没人走完：有几种必胜出法时，只在它们之间精算升级数。
    // 已有人走完：“必胜”只表示自己走得掉，不代表升级数最好，不加分。
    if (counts.every((count) => count > 0)) {
      const sure = shortlist.filter(({ score }) => score >= DECIDED);
      if (sure.length > 0) shortlist = sure;
    } else
      shortlist = shortlist.map((option) =>
        option.score >= DECIDED
          ? { ...option, score: option.score - SURE_WIN }
          : option,
      );
  }
  let ranked: readonly Option[] = options;
  const undecided = endgame
    ? shortlist[0]?.score < Number.POSITIVE_INFINITY
    : shortlist[0]?.score < DECIDED;
  if (
    shortlist.length > 1 &&
    undecided &&
    (endgame || parameters.worlds > 0)
  ) {
    const inputs = shortlist.map(({ candidate, score }) => {
      const used = new Set(candidate?.cards);
      return {
        play: candidate,
        after: createHandModel(
          cards.filter((card) => !used.has(card)),
          view.levelRank,
        ),
        prior: score,
      };
    });
    const context = {
      self: view.selfSeat,
      remaining: view.remainingCardCounts,
      current,
      holder: view.highestSeat,
      publicActions: view.publicActions ?? [],
      memory,
      planner: evaluator.planner,
      levelIndex,
    };
    const scores =
      (endgame
        ? solveOptions(
            createHandModel(cards, view.levelRank),
            inputs,
            context,
            parameters,
          )
        : undefined) ??
      (parameters.worlds > 0
        ? searchOptions(inputs, context, parameters)
        : undefined);
    if (scores)
      ranked = shortlist
        .map((option, index) => ({ ...option, score: scores[index] }))
        .sort((left, right) => right.score - left.score);
  }
  for (const option of ranked) {
    const action = build(option, view);
    if (action) return { action, score: option.score };
  }
  return undefined;
}

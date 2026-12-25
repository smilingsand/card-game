// Shared Guandan core source.
/**
 * tactical-v2：理牌 → 记牌 → 比较各种出法之后的局面 → 残局精算或抽样推演 → 选择。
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
import { assumeWorlds } from "./worlds";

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

export const playOf = (highest: PatternInterpretation): Play => ({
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

/** 公开信息和自己的手牌整理成评估所需的形式。 */
export function prepare(view: TacticalView, parameters: TacticalParameters) {
  const level = view.levelRank;
  const levelIndex = rankIndex(level);
  // 先排成固定顺序，手牌的排列方式不影响选择。
  const cards = [...view.selfHand].sort((left, right) =>
    left.id < right.id ? -1 : 1,
  );
  const hand = createHandModel(cards, level);
  const current = view.highest && playOf(view.highest);
  const memory = new PublicMemory(
    cards,
    view.publicActions ?? [],
    view.remainingCardCounts,
    level,
    levelIndex,
    view.selfSeat,
    parameters.inferenceTrust,
    parameters.inferenceInFormula > 0,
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
  return { cards, hand, current, memory, evaluator, levelIndex };
}

/** 给每种合理出法打分，从高到低排列。 */
function analyse(view: TacticalView, parameters: TacticalParameters) {
  const level = view.levelRank;
  const situation = prepare(view, parameters);
  const { cards, hand, current, evaluator } = situation;
  const candidates = generateCandidates(cards, hand, level, current);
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
  return { ...situation, options };
}

const build = (option: Option, view: TacticalView): TurnAction | undefined =>
  option.candidate
    ? toAction(option.candidate, view)
    : { type: "pass", actor: view.selfSeat };

/** 依次交给规则层识别，取前 limit 个成立的。 */
function decide(
  options: readonly Option[],
  view: TacticalView,
  limit: number,
): readonly TacticalDecision[] {
  const ranked: TacticalDecision[] = [];
  for (const option of options) {
    if (ranked.length >= limit) break;
    const action = build(option, view);
    if (action) ranked.push({ action, score: option.score });
  }
  return ranked;
}

/** 只用评估公式：所有合理出法（含过牌）按得分从高到低排列。 */
export function rankTacticalActions(
  view: TacticalView,
  parameters: TacticalParameters = DEFAULT_PARAMETERS,
  limit = Number.POSITIVE_INFINITY,
): readonly TacticalDecision[] {
  return decide(analyse(view, parameters).options, view, limit);
}

/** 进入深入比较的候选数；其余候选的评估得分已明显落后。 */
const SEARCH_WIDTH = 8;
/** 评估得分超过它，说明已确认必胜或能一手走完，不需要深入比较。 */
const DECIDED = 10;

/** 在评估公式的前几名里，再用抽样推演和残局精算深入比较，从高到低排列。 */
function refine(
  view: TacticalView,
  parameters: TacticalParameters,
): readonly Option[] {
  const situation = analyse(view, parameters);
  const { cards, current, memory, evaluator, levelIndex, options } = situation;
  let shortlist = options.slice(0, SEARCH_WIDTH);
  const pass = options.find((option) => !option.candidate);
  if (pass && !shortlist.includes(pass)) shortlist.push(pass);
  /** 出完这手之后自己剩下的牌。 */
  const remainder = (candidate?: Candidate) => {
    const used = new Set(candidate?.cards);
    return createHandModel(
      cards.filter((card) => !used.has(card)),
      view.levelRank,
    );
  };
  const endgame = isEndgame(view.remainingCardCounts, parameters);
  const sure =
    shortlist[0]?.score >= DECIDED &&
    Object.values(view.remainingCardCounts).every((count) => count > 0);
  if (endgame && options[0]?.score < Number.POSITIVE_INFINITY) {
    // 还没人走完而有几种必胜出法：只在它们之间精算升级数。
    // 把压不住的炸弹留到最后也几乎必胜，还能让队友接风，所以一起比。
    // 已有人走完：“必胜”只表示自己走得掉，不代表升级数最好，与其他出法一起比。
    if (sure)
      shortlist = shortlist.filter(
        ({ score, candidate }) =>
          score >= DECIDED ||
          (candidate !== undefined &&
            evaluator.keepsSureBombs(candidate, remainder(candidate))),
      );
    shortlist = shortlist.map((option) =>
      option.score >= DECIDED
        ? { ...option, score: option.score - SURE_WIN }
        : option,
    );
  } else if (parameters.worlds <= 0 || options[0]?.score >= DECIDED)
    return options;
  if (shortlist.length < 2) return options;
  const compared = shortlist.map(({ candidate, score }) => ({
    play: candidate,
    after: remainder(candidate),
    prior: score,
  }));
  const context = {
    self: view.selfSeat,
    level: view.levelRank,
    levelIndex,
    remaining: view.remainingCardCounts,
    current,
    holder: view.highestSeat,
    publicActions: view.publicActions ?? [],
    memory,
    evaluator,
  };
  const worlds = assumeWorlds(
    Math.max(parameters.worlds, endgame ? parameters.endgameWorlds : 0),
    context,
    parameters,
  );
  const sampled =
    parameters.worlds > 0 && !sure
      ? searchOptions(compared, context, parameters, worlds)
      : undefined;
  const solved = endgame
    ? solveOptions(
        createHandModel(cards, view.levelRank),
        compared,
        sampled ?? shortlist.map(({ score }) => score),
        context,
        parameters,
        worlds,
      )
    : undefined;
  // 精算没有结果时，抽样得分不如已确认的必胜可靠；几种必胜出法之间按评估得分选。
  const totals =
    solved ??
    (sure
      ? shortlist.map(({ score }) => score)
      : options[0].score >= DECIDED
        ? undefined
        : sampled);
  if (!totals) return options;
  return shortlist
    .map((option, index) => ({ ...option, score: totals[index] }))
    .sort((left, right) => right.score - left.score);
}

/** 按最终打法从高到低排列；深入比较时只含进入比较的几种。 */
export function rankTacticalDecisions(
  view: TacticalView,
  parameters: TacticalParameters = DEFAULT_PARAMETERS,
  limit = Number.POSITIVE_INFINITY,
): readonly TacticalDecision[] {
  return decide(refine(view, parameters), view, limit);
}

export function chooseTacticalBotAction(
  view: TacticalView,
  parameters: TacticalParameters = DEFAULT_PARAMETERS,
): TacticalDecision | undefined {
  return rankTacticalDecisions(view, parameters, 1)[0];
}

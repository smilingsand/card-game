// Shared Guandan core source.
/**
 * 用模拟比较几种出法：按记牌推断假设若干副隐藏手牌，每种出法都用快速规则打法把整局打完，
 * 取平均升级数。模拟中每家只看自己的牌、打出的牌和各家张数，不像残局精算那样假定人人看得见牌。
 * 只使用自己的手牌和公开信息；随机种子也由它们算出，同一局面必得同一结果。
 */
import { playOf } from "./candidates";
import { createHandModel, strengthOf } from "./hand-model";
import { DEFAULT_PARAMETERS } from "./parameters";
import { splitHand } from "./playout";
import { rolloutHand, RuleRollout } from "./rollout-policy";
import { rolloutSplit } from "./rollout-split";
import { startAfter } from "./search";
import {
  prepare,
  type TacticalDecision,
  type TacticalView,
} from "./tactical-bot";
import { assumeWorlds } from "./worlds";

/** 预抽与采用的比例，与 v2 相同。 */
const DRAFT_RATIO = 3;
const rollouts: RuleRollout[] = [];

export interface RolloutScore {
  /** 平均升级数，赢为正、输为负。 */
  readonly swing: number;
  /** 己方拿头游的比例减去对方的比例。 */
  readonly head: number;
}

/** 返回各出法的模拟结果，顺序与输入一致。 */
export function rolloutScores(
  view: TacticalView,
  decisions: readonly TacticalDecision[],
  worldCount: number,
): readonly RolloutScore[] {
  const { cards, memory, evaluator, levelIndex, current } = prepare(
    view,
    DEFAULT_PARAMETERS,
  );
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
  const worlds = assumeWorlds(worldCount, context, {
    draftWorlds: worldCount * DRAFT_RATIO,
    draftTrust: DEFAULT_PARAMETERS.draftTrust,
  }).map(({ hands }) =>
    hands.map((model) =>
      rolloutHand(model, rolloutSplit(model, levelIndex), levelIndex),
    ),
  );
  const rollout = (rollouts[levelIndex] ??= new RuleRollout(levelIndex));
  return decisions.map(({ action }) => {
    const used = new Set(action.type === "play" ? action.cardIds : []);
    const after = createHandModel(
      cards.filter((card) => !used.has(card.id)),
      view.levelRank,
    );
    const own = rolloutHand(
      after,
      splitHand(evaluator.planner.plan(after), (rank) =>
        strengthOf(rank, levelIndex),
      ),
      levelIndex,
    );
    const start = startAfter(
      {
        play:
          action.type === "play" ? playOf(action.interpretation) : undefined,
        after,
        prior: 0,
      },
      context,
    );
    let swing = 0;
    let head = 0;
    for (const others of worlds) {
      const result = rollout.run([own, ...others], start);
      swing += result;
      head += Math.sign(result);
    }
    return { swing: swing / worlds.length, head: head / worlds.length };
  });
}

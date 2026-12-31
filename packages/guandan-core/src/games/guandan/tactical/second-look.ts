// Shared Guandan core source.
/**
 * tactical-v3：先由 tactical-v2 给出排名，再在它容易选错的几类局面里复核。
 *
 * 复核的办法：v2 的首选与得分相近的其他出法，都在同一批假设牌面上模拟打完（rollout-judge.ts）；
 * 模拟足够看好另一种出法时才改选。其余局面与 v2 逐手相同，tactical-v2 的代码不受影响。
 *
 * 输入与 v2 相同：自己的手牌和公开信息。
 */
import type { TurnAction } from "../turns";
import { isBombType, PARTNER, TURN_ORDER } from "./public-memory";
import {
  rankTacticalDecisions,
  type TacticalDecision,
  type TacticalView,
} from "./tactical-bot";
import { rolloutScores } from "./rollout-judge";

export interface SecondLookSettings {
  /** 模拟多少副假设牌面。 */
  readonly worlds: number;
  /** 先用这么多副初筛，看不到改选的可能就不再往下算；0 表示不初筛。 */
  readonly screen: number;
  /** 模拟结果每相差 1，相当于 v2 得分相差多少。 */
  readonly weight: number;
  /** 合并后至少领先这么多才改选。 */
  readonly margin: number;
  /** 只复核 v2 得分落后不到它的出法。 */
  readonly near: number;
  /** 剩牌最少的对手不超过它时才复核。 */
  readonly foeCards: number;
}
const CAUTIOUS: SecondLookSettings = {
  worlds: 120,
  screen: 30,
  weight: 1,
  margin: 0.4,
  near: 0.5,
  foeCards: 14,
};

/**
 * 各类失误，每类一个开关；每次改选只属于一类。依据和实测见
 * proj-info/claude/ADR-0044-trial-second-look.md。
 */
export const SECOND_LOOK_FIXES = {
  /** 已有人走完，剩下的人争名次。 */
  "after-finish": {
    ...CAUTIOUS,
    worlds: 48,
    screen: 0,
    margin: 0,
    foeCards: 27,
  },
  /** 没人走完、四家剩牌合计不超过 40 张：v2 靠“人人看得见牌”的精算。 */
  endgame: CAUTIOUS,
  /** 对手持牌：该不该炸、用哪个炸弹。 */
  "bomb-timing": CAUTIOUS,
  /** 对手持牌：过牌还是用普通牌压，压的话出哪一手。 */
  "follow-choice": CAUTIOUS,
} as const satisfies Record<string, SecondLookSettings>;
export type SecondLookFix = keyof typeof SECOND_LOOK_FIXES;
/** 打开的修正及各自的设置。 */
export type SecondLookPlan = Readonly<
  Partial<Record<SecondLookFix, SecondLookSettings>>
>;

/** 残局的范围，与 v2 开始精算的界线相同。 */
const ENDGAME_CARDS = 40;

const isBomb = (action: TurnAction) =>
  action.type === "play" && isBombType(action.interpretation.type);

/** 从 v2 的选择改成另一种出法，属于哪一类；空表示不在复核范围内。 */
export function mistakeClass(
  view: TacticalView,
  chosen: TurnAction,
  other: TurnAction,
): SecondLookFix | undefined {
  const counts = Object.values(view.remainingCardCounts);
  if (counts.some((count) => count === 0)) return "after-finish";
  if (counts.reduce((sum, count) => sum + count, 0) <= ENDGAME_CARDS)
    return "endgame";
  // 领牌，或队友持牌时，模拟并不比 v2 准。
  if (!view.highest || view.highestSeat === PARTNER[view.selfSeat])
    return undefined;
  return isBomb(chosen) || isBomb(other) ? "bomb-timing" : "follow-choice";
}

/** v2 的得分达到它，说明已确认必胜或能一手走完，不复核。 */
const DECIDED = 10;

/**
 * 按打开的修正选择出法。ranked 是 v2 对同一局面的排名，缺省时现算；
 * 离线评测把它和模拟结果缓存起来，几个版本共用。
 */
export function chooseSecondLookAction(
  view: TacticalView,
  plan: SecondLookPlan = SECOND_LOOK_FIXES,
  ranked: readonly TacticalDecision[] = rankTacticalDecisions(view),
  judge: typeof rolloutScores = rolloutScores,
): TacticalDecision | undefined {
  const [first, ...others] = ranked;
  if (!first || first.score >= DECIDED) return first;
  const nearest = Math.min(
    ...TURN_ORDER.filter(
      (seat) => seat !== view.selfSeat && seat !== PARTNER[view.selfSeat],
    )
      .map((seat) => view.remainingCardCounts[seat])
      .filter((count) => count > 0),
  );
  let rivals = others.flatMap((decision) => {
    const kind = mistakeClass(view, first.action, decision.action);
    const settings = kind && plan[kind];
    return settings &&
      nearest <= settings.foeCards &&
      first.score - decision.score < settings.near
      ? [{ decision, settings, lead: 0 }]
      : [];
  });
  /** 模拟之后各出法比 v2 的首选领先多少。 */
  const compare = (worlds: number) => {
    const [base, ...results] = judge(
      view,
      [first, ...rivals.map(({ decision }) => decision)],
      worlds,
    );
    rivals = rivals.map((rival, index) => ({
      ...rival,
      lead:
        rival.settings.weight *
          (results[index].swing +
            results[index].head -
            base.swing -
            base.head) +
        rival.decision.score -
        first.score,
    }));
  };
  if (rivals.length === 0) return first;
  // 同一局面里各出法的模拟设置取自第一个：残局和有人走完时只有一类，其余几类设置相同。
  const { screen, worlds } = rivals[0].settings;
  if (screen > 0) {
    compare(screen);
    rivals = rivals.filter(({ lead }) => lead > 0);
    if (rivals.length === 0) return first;
  }
  compare(worlds);
  const best = rivals.reduce((left, right) =>
    right.lead > left.lead ? right : left,
  );
  return best.lead > best.settings.margin ? best.decision : first;
}

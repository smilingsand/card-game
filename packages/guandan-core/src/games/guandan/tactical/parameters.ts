// Shared Guandan core source.
/**
 * 全部强度参数。单位是“手”：1 表示多出一次牌的代价。
 * 数值由离线新旧对战调出（见 frontend/scripts/strategy-tune.ts），运行时只读。
 */
export interface TacticalParameters {
  /** 各牌型留在手里的基本代价。 */
  readonly singleBase: number;
  readonly pairBase: number;
  readonly tripleBase: number;
  readonly runBase: number;
  readonly straightBase: number;
  /** 一手牌“没人压得住”的概率每增加 1，代价降低多少。 */
  readonly controlValue: number;
  /** 点数越大越容易跟出去，代价随之降低：单张 / 对子和三张 / 连续牌型。 */
  readonly rankRelief: number;
  readonly groupRelief: number;
  readonly runRelief: number;
  /** 大对子搭进三带二的机会损失。 */
  readonly attachLoss: number;
  /** 炸弹作为资源的价值：基本值、每多一张、点数。 */
  readonly bombBase: number;
  readonly bombSize: number;
  readonly bombRank: number;
  readonly flushValue: number;
  readonly fourJokerValue: number;
  /** 控制牌多到有富余（总代价为负）后，多出部分只按此比例计价。 */
  readonly surplus: number;
  /** 对手快走完时，省牌的意义降低多少。 */
  readonly urgency: number;

  /** 自己拿到牌权的价值，以及“拿到就能一路走完”的附加价值。 */
  readonly selfLead: number;
  readonly selfNear: number;
  readonly selfFinish: number;
  /** 队友拿到牌权的价值，随其剩牌减少而上升；归零即走完。 */
  readonly mateLead: number;
  readonly mateNear: number;
  readonly mateFinish: number;
  /** 抢掉队友本来能站住的牌的代价。 */
  readonly mateYield: number;
  /** 对手拿到牌权的损失，同上。 */
  readonly foeLead: number;
  readonly foeNear: number;
  readonly foeFinish: number;
  /** 从剩多少张起算“快走完”。 */
  readonly nearCards: number;
  /** 对手只是暂时压住我、我和队友仍可能夺回时，损失打的折扣。 */
  readonly contested: number;

  /** 有更大的牌时愿意压的程度，以及愿意用炸弹的程度（平时 / 我快走完时）。 */
  readonly foeWill: number;
  readonly mateWill: number;
  readonly mateOvertake: number;
  readonly bombWill: number;
  readonly bombWillNear: number;
  /** 某家曾对同牌型、不更大的牌过牌时，对“他压不住”的相信程度。 */
  readonly passTrust: number;
}

export const DEFAULT_PARAMETERS: TacticalParameters = {
  singleBase: 1.16,
  pairBase: 1.15,
  tripleBase: 1.11,
  runBase: 1.59,
  straightBase: 1.42,
  controlValue: 0.525,
  rankRelief: 0.584,
  groupRelief: 0.616,
  runRelief: 0.371,
  attachLoss: 0.128,
  bombBase: 0.992,
  bombSize: 0.224,
  bombRank: 0.349,
  flushValue: 1.7,
  fourJokerValue: 1.09,
  surplus: 0.712,
  urgency: 0.179,
  selfLead: 0.283,
  selfNear: 0.387,
  selfFinish: 0.97,
  mateLead: 0.545,
  mateNear: 1.76,
  mateFinish: 6.44,
  mateYield: 0.4,
  foeLead: 0.602,
  foeNear: 2.35,
  foeFinish: 4.48,
  nearCards: 18.2,
  contested: 0.2,
  foeWill: 0.219,
  mateWill: 0.379,
  mateOvertake: 0.181,
  bombWill: 0.183,
  bombWillNear: 0.927,
  passTrust: 0.192,
};

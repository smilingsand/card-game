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
  /** 领牌时打出大单张、大对子或炸弹，却还不能接着走完的代价。 */
  readonly leadWaste: number;
  /** 手牌还多时，领牌就用掉含高点数牌的顺子、连对、钢板的代价。 */
  readonly runWaste: number;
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
  /** 由出牌推断手牌的相信程度，用于抽样：0 为各家均匀随机，1 为按拟合的倾向。 */
  readonly inferenceTrust: number;
  /** 1 表示评估公式的概率也用推断修正；离线对战没有提升，默认不用。 */
  readonly inferenceInFormula: number;

  /** 抽样推演：假设多少副隐藏手牌；0 表示不推演。 */
  readonly worlds: number;
  /** 先抽这么多副，按整手牌与出牌记录是否相符加权，再重抽出 worlds 副；0 为不加权。 */
  readonly draftWorlds: number;
  /** 对这种加权的相信程度：0 为不加权，1 为完全按训练结果。 */
  readonly draftTrust: number;
  /** 评估得分每相差 1，相当于推演结果相差多少级。 */
  readonly priorWeight: number;
  /** 终局估值与简化打法推演各占的权重；0 表示不用。 */
  readonly valueWeight: number;
  readonly playoutWeight: number;
  /** 头游本身（相对于升级数）的额外权重。 */
  readonly headBonus: number;
  /** 推演中各家用炸弹拦截的意愿：对手剩 5 张内 / 10 张内 / 自己手数少 / 平时。 */
  readonly simBombUrgent: number;
  readonly simBombNear: number;
  readonly simBombFew: number;
  readonly simBombIdle: number;
  /** 推演中平时愿意用大牌压、愿意拆牌压的程度。 */
  readonly simControl: number;
  readonly simSplit: number;

  /** 残局精算：最多假设多少副隐藏手牌；0 表示不精算。 */
  readonly endgameWorlds: number;
  /** 四家剩牌总数不超过它时才精算。 */
  readonly endgameCards: number;
  /** 单次决策最多展开多少个局面。 */
  readonly endgameNodes: number;
  /** 精算中已有的得分每相差 1，相当于精算结果相差多少级。 */
  readonly endgamePrior: number;
  /**
   * 总剩牌超过 30 张时，精算的误差越大越相信已有得分：权重再加上“本项 × 误差的平方”。
   * 30 张以内精算更准，离线比较中这样做反而变差。
   */
  readonly endgameNoise: number;
}

export const DEFAULT_PARAMETERS: TacticalParameters = {
  singleBase: 1.19,
  pairBase: 1.31,
  tripleBase: 1.22,
  runBase: 1.69,
  straightBase: 1.49,
  controlValue: 0.661,
  rankRelief: 0.592,
  groupRelief: 0.604,
  runRelief: 0.208,
  attachLoss: 0.133,
  bombBase: 1.07,
  bombSize: 0.195,
  bombRank: 0.328,
  flushValue: 1.71,
  fourJokerValue: 1.02,
  surplus: 0.637,
  urgency: 0.153,
  selfLead: 0.266,
  selfNear: 0.447,
  selfFinish: 1.2,
  mateLead: 0.457,
  mateNear: 2.25,
  mateFinish: 7.68,
  mateYield: 0.612,
  leadWaste: 0.8,
  runWaste: 0.35,
  foeLead: 0.492,
  foeNear: 3.23,
  foeFinish: 3.69,
  nearCards: 18.1,
  contested: 0.191,
  foeWill: 0.363,
  mateWill: 0.375,
  mateOvertake: 0.201,
  bombWill: 0.136,
  bombWillNear: 0.809,
  passTrust: 0.207,
  inferenceTrust: 1,
  inferenceInFormula: 0,
  worlds: 60,
  draftWorlds: 180,
  draftTrust: 0.5,
  priorWeight: 1,
  valueWeight: 1,
  playoutWeight: 0.4,
  headBonus: 1,
  simBombUrgent: 0.95,
  simBombNear: 0.55,
  simBombFew: 0.5,
  simBombIdle: 0.08,
  simControl: 0.5,
  simSplit: 0.3,
  endgameWorlds: 24,
  endgameCards: 40,
  endgameNodes: 50000,
  endgamePrior: 0.1,
  endgameNoise: 5,
};

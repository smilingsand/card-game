// Shared Guandan core source.
/**
 * 终局估值的另一半输入：某一副“假设的隐藏手牌”。
 *
 * 每家手牌只写一次、供所有候选共用；与桌面牌的关系（压不压得住）随候选变化，单独写。
 * 训练时这里填的是自我对局的真实手牌，运行时填的是抽样得到的假设手牌。
 */
import {
  bombPowerOf,
  bombTierOf,
  groupStrength,
  groupType,
  BOMB,
  FULL,
  PAIR,
  SINGLE,
  TRIPLE,
  TYPE_CODE,
  type SplitHand,
} from "./playout";
import { RANK_COUNT, strengthOf, type HandModel } from "./hand-model";
import type { Play } from "./public-memory";

/** 一家假设的手牌：原始张数与分好的各手。 */
export interface WorldHand {
  readonly model: HandModel;
  readonly split: SplitHand;
}

/** 简化推演若干次的平均升级数与平均胜负（正数为自己一方）。 */
export interface PlayoutOutcome {
  readonly swing: number;
  readonly head: number;
}

/** 每家手牌的项数：单张 16、对子 16、三张与三带二 14、连续牌型 3 × 3、炸弹 7、汇总 8、各点数张数 17。 */
export const SPLIT_FEATURES = 70;
export const WORLD_HAND_FEATURES = SPLIT_FEATURES + 17;
/** 每家与桌面牌关系的项数。 */
export const WORLD_CROSS_FEATURES = 5;
/** 简化推演的结果：平均升级数、平均胜负。 */
const PLAYOUT_FEATURES = 2;
/** 随候选变化的部分：三家与桌面牌的关系，加简化推演的结果。 */
export const WORLD_PAIR_FEATURES = 3 * WORLD_CROSS_FEATURES + PLAYOUT_FEATURES;
/** 先三家手牌，再随候选变化的部分。 */
export const WORLD_FEATURE_COUNT =
  3 * WORLD_HAND_FEATURES + WORLD_PAIR_FEATURES;

/** 多大才算“多半收得回牌权”，按牌型。 */
const CONTROL = [15, 14, 13, 13, 11, 10, 12];

export function fillWorldHand(
  out: Float32Array,
  offset: number,
  { split, model }: WorldHand,
  levelIndex: number,
): void {
  fillSplit(out, offset, split);
  // 分手只取一种分法，原始张数补上它丢掉的信息。
  const at = offset + SPLIT_FEATURES;
  for (let rank = 0; rank < RANK_COUNT; rank += 1)
    out[at - 2 + strengthOf(rank, levelIndex)] = model.counts[rank] / 4;
  out[at + 16] = model.wilds / 2;
}

/** 只描述分手结果：各牌型的大小分布、炸弹、弱牌数和总手数。 */
export function fillSplit(
  out: Float32Array,
  offset: number,
  hand: SplitHand,
): void {
  let weak = 0;
  let weakSingles = 0;
  for (const group of hand.groups) {
    const type = groupType(group);
    const strength = groupStrength(group);
    if (strength < CONTROL[type]) {
      weak += 1;
      if (type === SINGLE) weakSingles += 1;
    }
    if (type === SINGLE) out[offset + strength - 2] += 1;
    else if (type === PAIR) out[offset + 16 + strength - 2] += 1;
    else if (type <= FULL) out[offset + 32 + strength - 2] += 1;
    else
      out[
        offset +
          46 +
          (type - 4) * 3 +
          (strength < 9 ? 0 : strength < 12 ? 1 : 2)
      ] += 1;
  }
  for (const bomb of hand.bombs) {
    out[offset + 55 + bombTierOf(bomb)] += 1;
    out[offset + 61] += (bomb & 31) / 34;
  }
  const at = offset + 62;
  const groups = hand.groups.length;
  out[at] = groups / 8;
  out[at + 1] = weak / 6;
  out[at + 2] = weakSingles / 4;
  out[at + 3] = hand.bombs.length / 3;
  out[at + 4] = groups <= 1 && hand.cards > 0 ? 1 : 0;
  out[at + 5] = groups <= 2 && hand.cards > 0 ? 1 : 0;
  out[at + 6] = weak <= 1 && hand.cards > 0 ? 1 : 0;
  out[at + 7] = weak <= 2 && hand.cards > 0 ? 1 : 0;
}

function fillCross(
  out: Float32Array,
  offset: number,
  hand: SplitHand,
  top: Play,
): void {
  const type = TYPE_CODE[top.type];
  const isBomb = type === BOMB;
  const power = isBomb ? bombPowerOf(top) : 0;
  let ready = 0;
  let loose = 0;
  if (!isBomb)
    for (const group of hand.groups) {
      if (groupStrength(group) <= top.strength) continue;
      const from = groupType(group);
      if (from === type) ready += 1;
      // 拆开现成的一手也能压。
      else if (type < from && from <= FULL && type <= TRIPLE) loose += 1;
    }
  let bombs = 0;
  for (const bomb of hand.bombs) if (bomb > power) bombs += 1;
  out[offset] = ready > 0 ? 1 : 0;
  out[offset + 1] = ready / 3;
  out[offset + 2] = ready === 0 && loose > 0 ? 1 : 0;
  out[offset + 3] = bombs > 0 ? 1 : 0;
  out[offset + 4] = hand.cards === top.size && ready > 0 ? 1 : 0;
}

/** 某副假设的手牌下，一种出法（桌面牌变为 top）之后的部分。 */
export function fillWorldPair(
  out: Float32Array,
  offset: number,
  hands: readonly WorldHand[],
  top: Play,
  outcome: PlayoutOutcome,
): void {
  hands.forEach((hand, seat) =>
    fillCross(out, offset + seat * WORLD_CROSS_FEATURES, hand.split, top),
  );
  const at = offset + 3 * WORLD_CROSS_FEATURES;
  out[at] = outcome.swing / 3;
  out[at + 1] = outcome.head;
}

/** 训练用：一次写齐三家（下家、对家、上家）和推演结果。 */
export function fillWorld(
  out: Float32Array,
  offset: number,
  hands: readonly WorldHand[],
  top: Play,
  outcome: PlayoutOutcome,
  levelIndex: number,
): void {
  out.fill(0, offset, offset + WORLD_FEATURE_COUNT);
  hands.forEach((hand, seat) =>
    fillWorldHand(out, offset + seat * WORLD_HAND_FEATURES, hand, levelIndex),
  );
  fillWorldPair(out, offset + 3 * WORLD_HAND_FEATURES, hands, top, outcome);
}

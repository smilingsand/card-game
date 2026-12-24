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
import type { Play } from "./public-memory";

/** 每家手牌的项数：单张 16、对子 16、三张与三带二 14、连续牌型 3 × 3、炸弹 7、汇总 8。 */
export const WORLD_HAND_FEATURES = 70;
/** 每家与桌面牌关系的项数。 */
export const WORLD_CROSS_FEATURES = 5;
/** 三家合计：先三家手牌，再三家的关系。 */
export const WORLD_FEATURE_COUNT =
  3 * (WORLD_HAND_FEATURES + WORLD_CROSS_FEATURES);

/** 多大才算“多半收得回牌权”，按牌型。 */
const CONTROL = [15, 14, 13, 13, 11, 10, 12];

export function fillWorldHand(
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
        offset + 46 + (type - 4) * 3 + (strength < 9 ? 0 : strength < 12 ? 1 : 2)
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

export function fillWorldCross(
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

/** 训练用：一次写齐三家（下家、对家、上家）。 */
export function fillWorld(
  out: Float32Array,
  offset: number,
  hands: readonly SplitHand[],
  top: Play,
): void {
  out.fill(0, offset, offset + WORLD_FEATURE_COUNT);
  hands.forEach((hand, seat) => {
    fillWorldHand(out, offset + seat * WORLD_HAND_FEATURES, hand);
    fillWorldCross(
      out,
      offset + 3 * WORLD_HAND_FEATURES + seat * WORLD_CROSS_FEATURES,
      hand,
      top,
    );
  });
}

// Shared Guandan core source.
/**
 * 快速规则打法用的分手：试几种分法（取几条顺子、要不要连对和钢板），留下代价最低的一种。
 * 比 quickSplit 只贪心一次更接近 HandPlanner，仍只要几微秒。
 *
 * 张数按比较值存放：2–14 为 2–A，15 级牌（含逢人配），16 小王，17 大王。
 * 连续牌型里 A 可以当 1；级牌放在 15 这一格，但在连续牌型里按原来的点数算（见 runSlots）。
 */
import { BIG_JOKER, strengthOf, type HandModel } from "./hand-model";
import { DEFAULT_PARAMETERS } from "./parameters";
import {
  bombPower,
  encode,
  FULL,
  groupStrength,
  groupType,
  PAIR,
  SINGLE,
  TRIPLE,
  type SplitHand,
} from "./playout";

export const PAIR_RUN = 4;
export const PLATE = 5;
export const STRAIGHT = 6;
export const LEVEL = 15;
export const TOP = 17;
export const SLOTS = TOP + 1;
/** 连续牌型：长度与每个点数的张数，按类型编号。 */
export const RUN_LENGTH = [0, 0, 0, 0, 3, 2, 5];
export const RUN_EACH = [0, 0, 0, 0, 2, 3, 1];
/** 连续牌型中的位置 1–14 各用哪一格的牌，按级牌下标（0 为 2，12 为 A）查。 */
const RUN_SLOTS = Array.from({ length: 13 }, (_, levelIndex) =>
  Array.from({ length: 15 }, (_, value) => {
    const slot = value === 1 ? 14 : value;
    return slot === levelIndex + 2 ? LEVEL : slot;
  }),
);
export const runSlots = (levelIndex: number): readonly number[] =>
  RUN_SLOTS[levelIndex];

/** 开局时各手牌收得回牌权的大致把握，只用来比较分法；真正出牌时按局面重算。 */
const HOLD_FROM = 9;
const TYPICAL_HOLD: readonly (readonly number[])[] = [
  /* 单张 */ [0, 0, 0, 0, 0, 0.08, 0.3, 0.55, 1],
  /* 对子 */ [0, 0, 0.05, 0.12, 0.25, 0.45, 0.75, 0.95, 1],
  /* 三张 */ [0.08, 0.15, 0.25, 0.35, 0.5, 0.7, 0.95, 1, 1],
];
const COSTS = buildCosts();

function buildCosts(): Float64Array {
  const p = DEFAULT_PARAMETERS;
  const costs = new Float64Array(7 * 32);
  for (let strength = 1; strength <= TOP; strength += 1) {
    const height = strength / 17;
    const hold = (type: number) =>
      strength < HOLD_FROM ? 0 : TYPICAL_HOLD[type][strength - HOLD_FROM];
    // 连续牌型很少有人压：越高越稳。
    const run = Math.max(0, (strength - 8) / 6) * p.controlValue;
    const at = (type: number) => type * 32 + strength;
    costs[at(SINGLE)] =
      p.singleBase - p.controlValue * hold(SINGLE) - p.rankRelief * height;
    costs[at(PAIR)] =
      p.pairBase - p.controlValue * hold(PAIR) - p.groupRelief * height;
    costs[at(TRIPLE)] = costs[at(FULL)] =
      p.tripleBase - p.controlValue * hold(TRIPLE) - p.groupRelief * height;
    costs[at(PAIR_RUN)] = costs[at(PLATE)] =
      p.runBase - run - p.runRelief * height;
    costs[at(STRAIGHT)] = p.straightBase - run - p.runRelief * height;
  }
  return costs;
}
const ATTACH = DEFAULT_PARAMETERS.attachLoss / 17;

const MOST_STRAIGHTS = 3;
const left = new Uint8Array(SLOTS);
const base = new Uint8Array(SLOTS);
const trial: number[] = [];

/** 把没有炸弹的牌分成若干手，写入 out（按类型、大小排列），返回代价。 */
export function regroup(
  counts: Uint8Array,
  slots: readonly number[],
  out: number[],
): number {
  let best = Infinity;
  base.set(counts);
  const straights: number[] = [];
  for (let taken = 0; ; taken += 1) {
    for (let runs = 0; runs < 2; runs += 1) {
      left.set(base);
      trial.length = 0;
      let cost = 0;
      for (const straight of straights) {
        trial.push(straight);
        cost += COSTS[straight & 1023];
      }
      const joined = runs === 1 ? takeRuns(slots) : 0;
      if (runs === 1 && joined === 0) continue;
      cost += joined + takeSets();
      if (cost < best) {
        best = cost;
        out.length = 0;
        for (const group of trial) out.push(group);
      }
    }
    if (taken === MOST_STRAIGHTS) break;
    const high = bestStraight(base, slots);
    if (high === 0) break;
    for (let value = high - 4; value <= high; value += 1)
      base[slots[value]] -= 1;
    straights.push(encode(STRAIGHT, high));
  }
  out.sort((one, other) => (one & 1023) - (other & 1023));
  return best;
}

/** 最划算的一条顺子的最高点：能消掉的单张越多越好，拆对子、三张和用掉大牌要扣分。 */
function bestStraight(counts: Uint8Array, slots: readonly number[]): number {
  let best = -1.5;
  let choice = 0;
  for (let high = 5; high <= 14; high += 1) {
    let score = 0;
    for (let value = high - 4; value <= high; value += 1) {
      const count = counts[slots[value]];
      if (count === 0) {
        score = -99;
        break;
      }
      score += count === 1 ? 1 : count === 2 ? -0.25 : -0.4;
      if (slots[value] >= 14) score -= 0.7;
      else if (value === 13) score -= 0.2;
    }
    if (score > best) {
      best = score;
      choice = high;
    }
  }
  return choice;
}

/** 取现成的连对和钢板，返回它们的代价。 */
function takeRuns(slots: readonly number[]): number {
  let cost = 0;
  for (let high = 2; high <= 14; high += 1)
    if (left[slots[high]] === 3 && left[slots[high - 1]] === 3) {
      left[slots[high]] = left[slots[high - 1]] = 0;
      trial.push(encode(PLATE, high));
      cost += COSTS[PLATE * 32 + high];
    }
  for (let high = 3; high <= 14; high += 1)
    if (
      left[slots[high]] === 2 &&
      left[slots[high - 1]] === 2 &&
      left[slots[high - 2]] === 2
    ) {
      left[slots[high]] = left[slots[high - 1]] = left[slots[high - 2]] = 0;
      trial.push(encode(PAIR_RUN, high));
      cost += COSTS[PAIR_RUN * 32 + high];
    }
  return cost;
}

/** 其余的牌分成三带二、三张、对子、单张，返回代价。四张以上（拆开的炸弹）拆成三张加剩余。 */
function takeSets(): number {
  let cost = 0;
  let pair = 2;
  for (let slot = 2; slot <= TOP; slot += 1) {
    for (; left[slot] >= 3; left[slot] -= 3) {
      while (pair < LEVEL - 1 && left[pair] !== 2) pair += 1;
      if (left[pair] === 2 && pair < LEVEL - 1 && pair !== slot) {
        left[pair] = 0;
        trial.push(encode(FULL, slot, pair));
        cost += COSTS[FULL * 32 + slot] + ATTACH * pair;
      } else {
        trial.push(encode(TRIPLE, slot));
        cost += COSTS[TRIPLE * 32 + slot];
      }
    }
  }
  for (let slot = 2; slot <= TOP; slot += 1)
    if (left[slot] > 0) {
      const group = encode(left[slot] - 1, slot);
      trial.push(group);
      cost += COSTS[group];
    }
  return cost;
}

const bombCost = (power: number): number => {
  const p = DEFAULT_PARAMETERS;
  const tier = power >> 5;
  if (tier === 100) return -p.fourJokerValue;
  const height = (p.bombRank * (power & 31)) / 17;
  return tier === 55
    ? -p.flushValue - height
    : -p.bombBase - p.bombSize * (tier / 10 - 4) - height;
};

/** 取出四王和四张以上的炸弹，按大小追加到 bombs。 */
export function takeBombs(counts: Uint8Array, bombs: number[]): void {
  if (counts[16] + counts[17] === 4) {
    bombs.push(bombPower("four-jokers", 4, 4));
    counts[16] = counts[17] = 0;
  }
  for (let slot = 2; slot <= LEVEL; slot += 1)
    if (counts[slot] >= 4) {
      bombs.push(bombPower("normal-bomb", counts[slot], slot));
      counts[slot] = 0;
    }
}

const suits = new Uint8Array(52);
const rest = new Uint8Array(SLOTS);

/** 逢人配的用法：补最小的三张成炸弹、补同花顺、补最大的对子成三张。 */
const WILD_USES = ["bomb", "flush", "triple"] as const;

/** 一副假设的手牌：比较要不要取同花顺、逢人配怎么用，留下代价最低的分法。 */
export function rolloutSplit(hand: HandModel, levelIndex: number): SplitHand {
  let best = Infinity;
  let groups: number[] = [];
  let bombs: number[] = [];
  const slotOfRank = (rank: number) => strengthOf(rank, levelIndex);
  /** 取出最高点为 high 的同花顺，最多缺 spare 张；返回用掉的逢人配张数，取不出为 -1。 */
  const takeFlush = (suit: number, high: number, spare: number): number => {
    let missing = 0;
    // 比较值 v（2–14）对应点数下标 v − 2；级牌在同花顺里按原来的点数算。
    for (let value = high - 4; value <= high; value += 1) {
      const rank = value === 1 ? 12 : value - 2;
      if (suits[suit * 13 + rank] === 0 || rest[slotOfRank(rank)] === 0)
        missing += 1;
    }
    if (missing > spare || missing > 2) return -1;
    for (let value = high - 4; value <= high; value += 1) {
      const rank = value === 1 ? 12 : value - 2;
      if (suits[suit * 13 + rank] === 0 || rest[slotOfRank(rank)] === 0)
        continue;
      suits[suit * 13 + rank] -= 1;
      rest[slotOfRank(rank)] -= 1;
    }
    return missing;
  };
  for (let flushes = 1; flushes >= 0; flushes -= 1)
    for (const use of WILD_USES) {
      if (use !== "bomb" && hand.wilds === 0) continue;
      const taken: number[] = [];
      let { wilds } = hand;
      suits.set(hand.suits);
      rest.fill(0);
      for (let rank = 0; rank <= BIG_JOKER; rank += 1)
        rest[slotOfRank(rank)] = hand.counts[rank];
      takeBombs(rest, taken);
      let natural = 0;
      if (flushes === 1)
        for (let suit = 0; suit < 4; suit += 1)
          for (let high = 14; high >= 5; high -= 1)
            if (takeFlush(suit, high, 0) === 0) {
              natural += 1;
              taken.push(bombPower("straight-flush", 5, high));
            }
      // 没有现成的同花顺时，两轮的结果相同。
      if (flushes === 1 && natural === 0 && use !== "flush") continue;
      if (use === "flush")
        for (let suit = 0; suit < 4 && wilds > 0; suit += 1)
          for (let high = 14; high >= 5 && wilds > 0; high -= 1) {
            const used = takeFlush(suit, high, wilds);
            if (used < 0) continue;
            wilds -= used;
            taken.push(bombPower("straight-flush", 5, high));
          }
      if (use !== "triple")
        for (let slot = 2; slot <= LEVEL && wilds > 0; slot += 1)
          if (rest[slot] === 3) {
            taken.push(bombPower("normal-bomb", 4, slot));
            rest[slot] = 0;
            wilds -= 1;
          }
      for (let slot = 14; slot >= 2 && wilds > 0; slot -= 1)
        if (rest[slot] === 2) {
          rest[slot] = 3;
          wilds -= 1;
        }
      rest[LEVEL] += wilds;
      const split: number[] = [];
      let cost = regroup(rest, runSlots(levelIndex), split);
      for (const bomb of taken) cost += bombCost(bomb);
      if (cost < best) {
        best = cost;
        groups = split;
        bombs = taken;
      }
    }
  bombs.sort((one, other) => one - other);
  return { groups, bombs, cards: hand.size };
}

/** 各手普通牌合起来的张数，写入 out。 */
export function looseCards(
  groups: readonly number[],
  slots: readonly number[],
  out: Uint8Array,
): void {
  out.fill(0);
  for (const group of groups) {
    const type = groupType(group);
    const strength = groupStrength(group);
    if (type <= TRIPLE) out[strength] += type + 1;
    else if (type === FULL) {
      out[strength] += 3;
      out[group >> 10] += 2;
    } else
      for (
        let value = strength - RUN_LENGTH[type] + 1;
        value <= strength;
        value += 1
      )
        out[slots[value]] += RUN_EACH[type];
  }
}

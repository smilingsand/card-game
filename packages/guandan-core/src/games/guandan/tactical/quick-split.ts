// Shared Guandan core source.
/**
 * 给“假设的手牌”快速分手：炸弹 → 同花顺 → 顺子 → 连对 → 钢板 → 三带二，逐类贪心。
 *
 * 不追求最优，只求稳定、快（几微秒；HandPlanner 对整手牌要近一毫秒），使一次决策
 * 能比较上百副假设的牌。自己真正的手牌仍由 HandPlanner 精确理牌。
 */
import {
  ACE,
  BIG_JOKER,
  SMALL_JOKER,
  strengthOf,
  type HandModel,
} from "./hand-model";
import {
  bombPower,
  encode,
  FULL,
  PAIR,
  SINGLE,
  TRIPLE,
  type SplitHand,
} from "./playout";

const PAIR_RUN = 4;
const PLATE = 5;
const STRAIGHT = 6;
/** 位置 0 是作小牌的 A，1–12 是 2–K，13 是作大牌的 A。 */
const rankAt = (position: number) => (position === 0 ? ACE : position - 1);

const left = new Uint8Array(13);
const suits = new Uint8Array(52);

export function quickSplit(hand: HandModel, levelIndex: number): SplitHand {
  const groups: number[] = [];
  const bombs: number[] = [];
  for (let rank = 0; rank < 13; rank += 1) left[rank] = hand.counts[rank];
  suits.set(hand.suits);
  let { wilds } = hand;
  let small = hand.counts[SMALL_JOKER];
  let big = hand.counts[BIG_JOKER];
  if (small + big === 4) {
    bombs.push(bombPower("four-jokers", 4, 4));
    small = 0;
    big = 0;
  }
  const strength = (rank: number) => strengthOf(rank, levelIndex);
  for (let rank = 0; rank < 13; rank += 1)
    if (left[rank] >= 4) {
      bombs.push(bombPower("normal-bomb", left[rank], strength(rank)));
      left[rank] = 0;
    }
  takeFlushes(bombs);
  // 逢人配先把最大的三张补成炸弹。
  for (let rank = 12; rank >= 0 && wilds > 0; rank -= 1)
    if (left[rank] === 3) {
      bombs.push(bombPower("normal-bomb", 4, strength(rank)));
      left[rank] = 0;
      wilds -= 1;
    }
  takeStraights(groups, levelIndex);
  let pairs = 0;
  let triples = 0;
  for (let rank = 0; rank < 13; rank += 1)
    if (left[rank] === 2) pairs += 1;
    else if (left[rank] === 3) triples += 1;
  for (
    let position = 0;
    position <= 11 && pairs >= triples + 3;
    position += 1
  ) {
    const a = rankAt(position);
    const b = rankAt(position + 1);
    const c = rankAt(position + 2);
    if (left[a] !== 2 || left[b] !== 2 || left[c] !== 2) continue;
    if (a === levelIndex || b === levelIndex || c === levelIndex) continue;
    left[a] = left[b] = left[c] = 0;
    pairs -= 3;
    groups.push(encode(PAIR_RUN, position + 3));
  }
  for (let position = 1; position <= 11 && triples > pairs + 1; position += 1) {
    const a = rankAt(position);
    const b = rankAt(position + 1);
    if (left[a] !== 3 || left[b] !== 3) continue;
    if (a === levelIndex || b === levelIndex) continue;
    left[a] = left[b] = 0;
    triples -= 2;
    groups.push(encode(PLATE, position + 2));
  }
  // 还有逢人配：把最大的对子补成三张，没有对子就单独留着。
  for (let rank = 12; rank >= 0 && wilds > 0; rank -= 1)
    if (left[rank] === 2) {
      left[rank] = 3;
      wilds -= 1;
    }
  for (; wilds > 0; wilds -= 1) groups.push(encode(SINGLE, 15));
  let lowestPair = 0;
  for (let rank = 0; rank < 13; rank += 1) {
    if (left[rank] !== 3) continue;
    while (
      lowestPair < 12 &&
      !(left[lowestPair] === 2 && lowestPair !== levelIndex)
    )
      lowestPair += 1;
    if (
      left[lowestPair] === 2 &&
      lowestPair < 12 &&
      lowestPair !== levelIndex
    ) {
      groups.push(encode(FULL, strength(rank), strength(lowestPair)));
      left[lowestPair] = 0;
    } else groups.push(encode(TRIPLE, strength(rank)));
    left[rank] = 0;
  }
  for (let rank = 0; rank < 13; rank += 1)
    if (left[rank] > 0) groups.push(encode(left[rank] - 1, strength(rank)));
  if (small === 2) groups.push(encode(PAIR, 16));
  else if (small === 1) groups.push(encode(SINGLE, 16));
  if (big === 2) groups.push(encode(PAIR, 17));
  else if (big === 1) groups.push(encode(SINGLE, 17));
  groups.sort((a, b) => (a & 1023) - (b & 1023));
  bombs.sort((a, b) => a - b);
  return { groups, bombs, cards: hand.size };
}

/** 不用逢人配的同花顺，不拆四张以上的炸弹（它们已先取走）。 */
function takeFlushes(bombs: number[]): void {
  for (let suit = 0; suit < 4; suit += 1)
    for (let start = 9; start >= 0; start -= 1) {
      let ready = true;
      for (let step = 0; step < 5 && ready; step += 1) {
        const rank = rankAt(start + step);
        ready = suits[suit * 13 + rank] > 0 && left[rank] > 0;
      }
      if (!ready) continue;
      for (let step = 0; step < 5; step += 1) {
        const rank = rankAt(start + step);
        suits[suit * 13 + rank] -= 1;
        left[rank] -= 1;
      }
      bombs.push(bombPower("straight-flush", 5, start + 5));
    }
}

/** 反复取最划算的顺子：能消掉的单张越多越好，拆对子、三张和用掉大牌要扣分。 */
function takeStraights(groups: number[], levelIndex: number): void {
  for (;;) {
    let best = 0.5;
    let choice = -1;
    for (let start = 0; start <= 9; start += 1) {
      let score = -1;
      for (let step = 0; step < 5; step += 1) {
        const rank = rankAt(start + step);
        const count = left[rank];
        if (count === 0 || rank === levelIndex) {
          score = -9;
          break;
        }
        score += count === 1 ? 1 : count === 2 ? -0.25 : -0.4;
        if (rank === ACE) score -= 0.7;
        else if (rank === ACE - 1) score -= 0.2;
      }
      if (score > best) {
        best = score;
        choice = start;
      }
    }
    if (choice < 0) return;
    for (let step = 0; step < 5; step += 1) left[rankAt(choice + step)] -= 1;
    groups.push(encode(STRAIGHT, choice + 5));
  }
}

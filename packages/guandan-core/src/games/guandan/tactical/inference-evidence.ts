// Shared Guandan core source.
/**
 * 手牌推断的输入：对每家、每个点数，把公开记录整理成一行固定长度的数。
 * 基本证据见 inference.ts 的 seatFeatures；这里再加上点数本身、未见张数、相邻点数、
 * 该家的剩牌与出牌习惯、紧急时的过牌等。只用公开信息和自己的手牌。
 */
import type { Seat } from "../../../platform/types";
import {
  ACE,
  RANK_COUNT,
  SMALL_JOKER,
  strengthOf,
  type HandModel,
} from "./hand-model";
import {
  FEATURE_COUNT,
  KINDS,
  seatFeatures,
  slotOf,
  WILD,
  type ObservedAction,
} from "./inference";
import { isBombType, PARTNER, TURN_ORDER, type Play } from "./public-memory";

/** 该家整体情况，各点数相同。 */
const WHOLE = 21;
/** 该点数的情况。 */
const LOCAL = 46;
export const EVIDENCE_COUNT = FEATURE_COUNT + WHOLE + LOCAL;
/** 各点数相同的那一段证据的起止。 */
export const WHOLE_FIRST = FEATURE_COUNT;
export const WHOLE_LAST = FEATURE_COUNT + WHOLE;

export interface EvidenceSource {
  readonly self: Seat;
  /** 依次为下家、对家、上家。 */
  readonly seats: readonly Seat[];
  readonly remaining: Readonly<Record<Seat, number>>;
  readonly actions: readonly ObservedAction[];
  /** 未见牌的 16 类张数。 */
  readonly unseen: Uint8Array;
  readonly own: HandModel;
  readonly levelIndex: number;
}

const URGENT_CARDS = 10;
const HAND_STEPS = [2, 5, 8, 12];
const saturate = (count: number) => 1 - 2 ** -count;
/** 单张、对子、三张（含三带二）、连续牌型、炸弹。 */
const familyOf = (play: Play) => {
  const slot = slotOf(play);
  return slot >= 0 ? slot : isBombType(play.type) ? 4 : 3;
};
/** 自然顺序上的相邻点数；王没有相邻，A 也接在 2 之前。 */
const neighbour = (rank: number, offset: number): number => {
  if (rank > ACE) return -1;
  const value = rank === ACE && offset > 0 ? offset - 1 : rank + offset;
  return value === -1 ? ACE : value >= 0 && value <= ACE ? value : -1;
};

interface Habits {
  readonly whole: number[];
  /** 各点数打出的张数、单张打出的次数。 */
  readonly cards: Float64Array;
  readonly singles: Float64Array;
  /** 紧急时 / 最后一次出牌之后，对手的牌没跟：[点数 * 3 + 牌型]。 */
  readonly urgent: Float64Array;
  readonly recent: Float64Array;
  /** 没跟连续牌型的次数，按所需的最低点数计。 */
  readonly runs: Float64Array;
  /** 打过的单张、对子：最大与最小的比较值；没打过为 -1。 */
  readonly bounds: number[];
}

function habitsOf(
  seat: Seat,
  { remaining, actions, levelIndex }: EvidenceSource,
): Habits {
  const cards = new Float64Array(KINDS);
  const singles = new Float64Array(KINDS);
  const urgent = new Float64Array(KINDS * 3);
  const recent = new Float64Array(KINDS * 3);
  const runs = new Float64Array(KINDS);
  const bounds = [-1, -1, -1, -1];
  const left = { ...remaining };
  for (const { seat: actor, play } of actions)
    if (play) left[actor] += play.size;
  const led = [0, 0, 0, 0, 0];
  let plays = 0;
  let leads = 0;
  let passFoe = 0;
  let passMate = 0;
  let overMate = 0;
  for (const { seat: actor, play, counts, current, holder } of actions) {
    if (play) left[actor] -= play.size;
    if (actor !== seat) continue;
    if (!play) {
      if (!current || !holder) continue;
      if (holder === PARTNER[seat]) {
        passMate += 1;
        continue;
      }
      passFoe += 1;
      const slot = slotOf(current);
      for (let rank = 0; rank < RANK_COUNT; rank += 1) {
        const strength = strengthOf(rank, levelIndex);
        if (slot < 0) {
          if (!isBombType(current.type) && rank <= ACE)
            runs[rank] += rank + 2 > current.strength - 4 ? 1 : 0;
          continue;
        }
        if (strength <= current.strength) continue;
        recent[rank * 3 + slot] += 1;
        if (left[holder] <= URGENT_CARDS) urgent[rank * 3 + slot] += 1;
      }
      continue;
    }
    plays += 1;
    recent.fill(0);
    if (!current) {
      leads += 1;
      led[familyOf(play)] += 1;
    } else if (holder === PARTNER[seat]) overMate += 1;
    const slot = slotOf(play);
    if (slot === 0 || slot === 1) {
      const at = slot * 2;
      bounds[at] = Math.max(bounds[at], play.strength);
      bounds[at + 1] =
        bounds[at + 1] < 0
          ? play.strength
          : Math.min(bounds[at + 1], play.strength);
    }
    if (counts)
      for (let rank = 0; rank < RANK_COUNT; rank += 1) {
        cards[rank] += counts[rank];
        if (slot === 0) singles[rank] += counts[rank];
      }
  }
  const hand = remaining[seat];
  const turn = TURN_ORDER.indexOf(seat);
  const whole = [
    hand / 27,
    ...HAND_STEPS.map((step) => (hand <= step ? 1 : 0)),
    ...[1, 2, 3].map((step) => remaining[TURN_ORDER[(turn + step) % 4]] / 27),
    plays / 10,
    leads / 8,
    passFoe / 10,
    passMate / 10,
    ...led.map(saturate),
    saturate(overMate),
    bounds[0] < 0 ? 0 : bounds[0] / 17,
    bounds[2] < 0 ? 0 : bounds[2] / 17,
  ];
  return { whole, cards, singles, urgent, recent, runs, bounds };
}

/** 三家的证据，各为 [点数 * EVIDENCE_COUNT + 项]。 */
export function gatherEvidence(source: EvidenceSource): Float32Array[] {
  const { self, seats, remaining, actions, unseen, own, levelIndex } = source;
  const habits = seats.map((seat) => habitsOf(seat, source));
  return seats.map((seat, index) => {
    const rows = new Float32Array(KINDS * EVIDENCE_COUNT);
    const basic = seatFeatures(
      seat,
      PARTNER[seat],
      remaining,
      actions,
      levelIndex,
    );
    const mine = habits[index];
    const mate = seats.indexOf(PARTNER[seat]);
    for (let rank = 0; rank < KINDS; rank += 1) {
      let at = rank * EVIDENCE_COUNT;
      const put = (value: number) => {
        rows[at] = value;
        at += 1;
      };
      for (let item = 0; item < FEATURE_COUNT; item += 1)
        put(basic[rank * FEATURE_COUNT + item]);
      mine.whole.forEach(put);
      put(PARTNER[seat] === self ? 1 : 0);

      const strength = rank === WILD ? 0 : strengthOf(rank, levelIndex);
      // 2–A 为 0–12，级牌、小王、大王、逢人配各占一位。
      const place = rank === WILD ? 16 : strength - 2;
      for (let item = 0; item < 17; item += 1) put(item === place ? 1 : 0);
      const copies = unseen[rank];
      put(copies / 8);
      for (const count of [1, 2, 3]) put(copies === count ? 1 : 0);
      put((rank === WILD ? own.wilds : own.counts[rank]) / 4);
      put(mine.cards[rank] / 4);
      put(mate < 0 ? 0 : habits[mate].cards[rank] / 4);
      put(
        habits.reduce(
          (sum, item, other) =>
            other === index || other === mate ? sum : sum + item.cards[rank],
          0,
        ) / 4,
      );
      for (const offset of [-2, -1, 1, 2]) {
        const near = neighbour(rank, offset);
        put(near < 0 ? 0 : unseen[near] / 8);
        put(near < 0 ? 0 : saturate(mine.singles[near]));
        put(near < 0 ? 0 : saturate(mine.cards[near]));
      }
      for (let slot = 0; slot < 3; slot += 1)
        put(saturate(mine.urgent[rank * 3 + slot]));
      for (let slot = 0; slot < 3; slot += 1)
        put(saturate(mine.recent[rank * 3 + slot]));
      put(saturate(mine.runs[rank]));
      // 与打过的最大单张、最大对子相比；没打过或逢人配记 0。
      for (const bound of [mine.bounds[0], mine.bounds[2]])
        put(bound < 0 || rank >= SMALL_JOKER ? 0 : (strength - bound) / 10);
      if (at !== (rank + 1) * EVIDENCE_COUNT)
        throw new Error(`证据项数不符：${at - rank * EVIDENCE_COUNT}`);
    }
    return rows;
  });
}

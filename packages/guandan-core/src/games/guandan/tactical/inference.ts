// Shared Guandan core source.
/**
 * 由出牌推断各家手牌。只用公开的出牌、过牌记录和自己的手牌。
 *
 * 模型：未见的每个点数有 n 张，分给三家 k₁+k₂+k₃=n。均匀发牌时权重是多项式系数；
 * 这里再给每家乘上 exp(倾向(该家、点数、张数))，倾向是公开证据的线性函数，系数由
 * 离线对局拟合（见 inference-weights.ts）。系数全为 0 时与均匀假设完全一致。
 * 各家总张数是已知的，用逐点数的多项式乘法精确扣住，因此剩牌很少时也不失真。
 */
import type { Seat } from "../../../platform/types";
import {
  ACE,
  BIG_JOKER,
  RANK_COUNT,
  SMALL_JOKER,
  strengthOf,
  type HandModel,
} from "./hand-model";
import type { Play } from "./public-memory";

/** 已解析的公开动作，按时间先后；play 为空表示过牌。 */
export interface ObservedAction {
  readonly seat: Seat;
  readonly play?: Play;
  /** 打出的各点数张数（不含逢人配）。 */
  readonly counts?: Uint8Array;
  /** 行动时桌面最大的牌与出牌人；领牌时为空。 */
  readonly current?: Play;
  readonly holder?: Seat;
}

/** 逢人配在本模块里当作第 16 种“点数”。 */
export const WILD = RANK_COUNT;
export const KINDS = RANK_COUNT + 1;
const MAX_HAND = 27;
const WIDTH = MAX_HAND + 1;
/** 同点数最多 8 张。 */
const COPIES = 9;

/** 证据：阶段与点数 7 项、15 项跟牌 / 过牌痕迹、4 项同点已出、2 项炸弹。 */
const EVIDENCE = 7;
const PLAYED = EVIDENCE + 15;
const BOMBS = PLAYED + 4;
export const FEATURE_COUNT = BOMBS + 2;
/** 持有 1、2、3、4 张以上各一组系数。 */
export const CLASS_COUNT = 4;
export const classOf = (count: number) => Math.min(count, CLASS_COUNT) - 1;

export const FEATURE_NAMES: readonly string[] = [
  "阶段",
  "阶段²",
  "阶段×点数",
  "阶段×点数²",
  "阶段×王",
  "阶段×级牌",
  "阶段×逢人配",
  ...["过对手(近)", "过对手(远)", "过队友", "跟牌跳过", "领牌跳过"].flatMap(
    (kind) => ["单", "对", "三"].map((type) => `${kind}${type}`),
  ),
  ...["单", "对", "三", "其他"].map((type) => `同点已出${type}`),
  "紧急时没炸",
  "已出炸弹",
];

/** 单张、对子、三张（含三带二）各为一类，其余牌型不提供点数证据。 */
export const slotOf = (play: Play): number =>
  play.type === "single"
    ? 0
    : play.type === "pair"
      ? 1
      : play.type === "triple" || play.type === "three-with-pair"
        ? 2
        : -1;
const isBomb = (play: Play) =>
  play.type === "normal-bomb" ||
  play.type === "straight-flush" ||
  play.type === "four-jokers";
/** 过牌时，比桌面大不超过这么多算“近”：本来很适合出的牌。 */
const NEAR = 4;
/** 对手剩牌不超过这么多时，不炸才说明没有炸弹。 */
const URGENT_CARDS = 10;
const saturate = (count: number) => 1 - 2 ** -count;

/** 一家的证据：features[点数 * FEATURE_COUNT + 项]。 */
export function seatFeatures(
  seat: Seat,
  mate: Seat,
  remaining: Readonly<Record<Seat, number>>,
  actions: readonly ObservedAction[],
  levelIndex: number,
): Float64Array {
  const features = new Float64Array(KINDS * FEATURE_COUNT);
  const skipped = new Float64Array(KINDS * 15);
  const played = new Float64Array(KINDS * 4);
  // 由最终剩牌倒推当时的剩牌。
  const left = { ...remaining };
  for (const action of actions)
    if (action.play) left[action.seat] += action.play.size;
  let quiet = 0;
  let bombs = 0;
  const skip = (kind: number, slot: number, above: number, below: number) => {
    for (let rank = 0; rank < RANK_COUNT; rank += 1) {
      const strength = strengthOf(rank, levelIndex);
      if (strength > above && strength < below)
        skipped[rank * 15 + kind * 3 + slot] += 1;
    }
  };
  for (const { seat: actor, play, counts, current, holder } of actions) {
    if (play) left[actor] -= play.size;
    if (actor !== seat) continue;
    const slot = current ? slotOf(current) : -1;
    if (!play || (isBomb(play) && current && !isBomb(current))) {
      const byMate = holder === mate;
      if (slot >= 0 && current) {
        if (byMate) skip(2, slot, current.strength, 99);
        else {
          skip(0, slot, current.strength, current.strength + NEAR + 1);
          skip(1, slot, current.strength + NEAR, 99);
        }
      }
      if (!play && !byMate && holder && left[holder] <= URGENT_CARDS)
        quiet += 1;
    }
    if (!play) continue;
    const own = slotOf(play);
    if (isBomb(play)) bombs += 1;
    else if (own >= 0)
      skip(current ? 3 : 4, own, current ? current.strength : 0, play.strength);
    if (counts)
      for (let rank = 0; rank < RANK_COUNT; rank += 1)
        if (counts[rank] > 0) played[rank * 4 + (own < 0 ? 3 : own)] += 1;
  }
  const stage = 1 - Math.min(1, remaining[seat] / MAX_HAND);
  for (let rank = 0; rank < KINDS; rank += 1) {
    const at = rank * FEATURE_COUNT;
    if (rank === WILD) {
      features[at + 6] = stage;
      continue;
    }
    const height = (strengthOf(rank, levelIndex) - 9) / 6;
    features[at] = stage;
    features[at + 1] = stage * stage;
    features[at + 2] = stage * height;
    features[at + 3] = stage * height * height;
    features[at + 4] = rank >= SMALL_JOKER ? stage : 0;
    features[at + 5] = rank === levelIndex ? stage : 0;
    for (let index = 0; index < 15; index += 1)
      features[at + EVIDENCE + index] = saturate(skipped[rank * 15 + index]);
    for (let index = 0; index < 4; index += 1)
      features[at + PLAYED + index] = saturate(played[rank * 4 + index]);
    features[at + BOMBS] = saturate(quiet);
    features[at + BOMBS + 1] = saturate(bombs);
  }
  return features;
}

/** 线性模型的倾向：系数按 [类][证据] 排列。 */
export function linearTilts(
  features: Float64Array,
  coefficients: Float64Array,
): Float64Array {
  const tilts = new Float64Array(KINDS * CLASS_COUNT);
  for (let rank = 0; rank < KINDS; rank += 1)
    for (let group = 0; group < CLASS_COUNT; group += 1)
      for (let index = 0; index < FEATURE_COUNT; index += 1)
        tilts[rank * CLASS_COUNT + group] +=
          features[rank * FEATURE_COUNT + index] *
          coefficients[group * FEATURE_COUNT + index];
  return tilts;
}

const FACTORIAL = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const MOST_ROUNDS = 25;
/** 单步最多把因子放大或缩小 e² 倍，防止起步时越过头。 */
const MOST_STEP = 2;
const CLOSE_ENOUGH = 0.01;

/**
 * 三家的联合分配。shares[座][点数 * COPIES + 张数] 是该家持有这么多张的概率，
 * 已把另外两家可能的分法合并在内，但尚未扣住本家总张数。
 */
export class Allocation {
  readonly shares: readonly Float64Array[];
  /** 未合并的单家权重（含调整到预期张数的因子），供抽样使用。 */
  readonly weights: readonly Float64Array[];

  constructor(
    readonly unseen: Uint8Array,
    readonly hands: readonly number[],
    /** 各家的倾向：[点数 * 类数 + 类]，类为持有 1、2、… 张，最后一类含更多张。 */
    tilts: readonly ArrayLike<number>[],
    trust = 1,
  ) {
    const classes = tilts[0].length / KINDS;
    const base = hands.map((_, seat) => {
      const weight = new Float64Array(KINDS * COPIES);
      for (let rank = 0; rank < KINDS; rank += 1) {
        const at = rank * classes;
        const most = Math.min(unseen[rank], hands[seat]);
        // 减去最大值再取指数，倾向再大也不会溢出。
        const lean = (count: number) =>
          count === 0
            ? 0
            : trust * tilts[seat][at + Math.min(count, classes) - 1];
        let top = 0;
        for (let count = 1; count <= most; count += 1)
          top = Math.max(top, lean(count));
        for (let count = 0; count <= most; count += 1)
          weight[rank * COPIES + count] =
            Math.exp(lean(count) - top) / FACTORIAL[count];
      }
      return weight;
    });
    this.weights = hands.map(() => new Float64Array(KINDS * COPIES));
    this.shares = hands.map(() => new Float64Array(KINDS * COPIES));
    // 牛顿法调整各家的因子，使预期张数等于实际剩牌。三家之和固定，只需调两家。
    const total = hands.reduce((sum, count) => sum + count, 0);
    const factor = hands.map((count) => Math.max(count, 1e-9) / total);
    const [one, two] = [0, 1, 2]
      .filter((seat) => hands[seat] > 0)
      .sort((left, right) => hands[left] - hands[right]);
    for (let round = 0; round < MOST_ROUNDS; round += 1) {
      const { expected, spread } = this.combine(base, factor);
      const gaps = hands.map((count, seat) => count - expected[seat]);
      if (Math.max(...gaps.map(Math.abs)) < CLOSE_ENOUGH) break;
      const other = 3 - one - two;
      const cross = (spread[other] - spread[one] - spread[two]) / 2;
      const area = spread[one] * spread[two] - cross * cross;
      const alone = !(area > 1e-9 * spread[one] * spread[two]);
      const steps = alone
        ? [gaps[one] / Math.max(spread[one], 1e-9), 0]
        : [
            (gaps[one] * spread[two] - gaps[two] * cross) / area,
            (gaps[two] * spread[one] - gaps[one] * cross) / area,
          ];
      [one, two].forEach((seat, index) => {
        if (seat === undefined) return;
        const step = Math.max(-MOST_STEP, Math.min(MOST_STEP, steps[index]));
        factor[seat] *= Math.exp(step);
      });
    }
  }

  private combine(
    base: readonly Float64Array[],
    factor: readonly number[],
  ): { readonly expected: number[]; readonly spread: number[] } {
    const expected = [0, 0, 0];
    const spread = [0, 0, 0];
    this.weights.forEach((weight, seat) => {
      const scale = new Float64Array(COPIES).fill(1);
      for (let count = 1; count < COPIES; count += 1)
        scale[count] = scale[count - 1] * factor[seat];
      for (let index = 0; index < weight.length; index += 1)
        weight[index] = base[seat][index] * scale[index % COPIES];
    });
    for (let rank = 0; rank < KINDS; rank += 1) {
      const copies = this.unseen[rank];
      const at = rank * COPIES;
      for (let seat = 0; seat < 3; seat += 1) {
        const one = this.weights[(seat + 1) % 3];
        const two = this.weights[(seat + 2) % 3];
        const share = this.shares[seat];
        let sum = 0;
        for (let count = 0; count <= copies; count += 1) {
          let rest = 0;
          for (let other = 0; other <= copies - count; other += 1)
            rest += one[at + other] * two[at + copies - count - other];
          share[at + count] = this.weights[seat][at + count] * rest;
          sum += share[at + count];
        }
        let mean = 0;
        let square = 0;
        for (let count = 0; count <= copies; count += 1) {
          share[at + count] /= sum;
          mean += count * share[at + count];
          square += count * count * share[at + count];
        }
        expected[seat] += mean;
        spread[seat] += square - mean * mean;
      }
    }
    return { expected, spread };
  }

  /**
   * 按推断的概率抽一种分法，各家张数严格等于实际剩牌。
   * 返回 counts[座][点数]，第 16 项为逢人配。reserved 是已先分给各家的牌，
   * 只抽其余部分，返回值也不含它们。
   */
  sample(
    random: () => number,
    reserved?: readonly Uint8Array[],
  ): readonly Uint8Array[] {
    const held = (seat: number) =>
      reserved ? reserved[seat].reduce((sum, count) => sum + count, 0) : 0;
    const [first, second, third] = this.hands.map(
      (count, seat) => count - held(seat),
    );
    const unseen = reserved
      ? this.unseen.map(
          (count, rank) =>
            count - reserved[0][rank] - reserved[1][rank] - reserved[2][rank],
        )
      : this.unseen;
    const [own, left, right] = this.weights;
    let share = this.shares[0];
    if (reserved) {
      share = new Float64Array(KINDS * COPIES);
      for (let rank = 0; rank < KINDS; rank += 1)
        for (let count = 0; count <= unseen[rank]; count += 1) {
          const at = rank * COPIES;
          const spare = unseen[rank] - count;
          let rest = 0;
          for (let other = 0; other <= spare; other += 1)
            rest += left[at + other] * right[at + spare - other];
          share[at + count] = own[at + count] * rest;
        }
    }
    const one = draw(
      unseen,
      first,
      share,
      random,
      reserved
        ? tails(unseen, first, share)
        : (this.firstTail ??= tails(unseen, first, share)),
    );
    const rest = unseen.map((count, rank) => count - one[rank]);
    let two: Uint8Array = second === 0 ? new Uint8Array(KINDS) : rest;
    if (second > 0 && third > 0) {
      const pair = new Float64Array(KINDS * COPIES);
      for (let rank = 0; rank < KINDS; rank += 1)
        for (let count = 0; count <= rest[rank]; count += 1)
          pair[rank * COPIES + count] =
            left[rank * COPIES + count] *
            right[rank * COPIES + rest[rank] - count];
      two = draw(rest, second, pair, random, tails(rest, second, pair));
    }
    return [one, two, rest.map((count, rank) => count - two[rank])];
  }
  private firstTail?: Float64Array;
}

/**
 * tails[点数 * WIDTH + 张数]：从该点数往后恰好拿到这么多张的总权重。
 * weights 按 [点数 * COPIES + 张数] 排列；只计算抽样时到得了的张数。
 */
function tails(
  copies: Uint8Array,
  hand: number,
  weights: Float64Array,
): Float64Array {
  const table = new Float64Array((KINDS + 1) * WIDTH);
  table[KINDS * WIDTH] = 1;
  let before = copies.reduce((sum, count) => sum + count, 0);
  let after = 0;
  for (let rank = KINDS - 1; rank >= 0; rank -= 1) {
    const from = (rank + 1) * WIDTH;
    before -= copies[rank];
    const least = Math.max(0, hand - before);
    for (let count = 0; count <= copies[rank]; count += 1) {
      const weight = weights[rank * COPIES + count];
      if (weight === 0) continue;
      const most = Math.min(hand, after + count);
      for (let size = Math.max(count, least); size <= most; size += 1)
        table[rank * WIDTH + size] += weight * table[from + size - count];
    }
    after += copies[rank];
  }
  return table;
}

function draw(
  copies: Uint8Array,
  hand: number,
  weights: Float64Array,
  random: () => number,
  table: Float64Array,
): Uint8Array {
  const result = new Uint8Array(KINDS);
  let size = hand;
  for (let rank = 0; rank < KINDS; rank += 1) {
    let point = random() * table[rank * WIDTH + size];
    let chosen = 0;
    for (let count = 0; count <= Math.min(copies[rank], size); count += 1) {
      const weight =
        weights[rank * COPIES + count] *
        table[(rank + 1) * WIDTH + size - count];
      if (weight <= 0) continue;
      chosen = count;
      point -= weight;
      if (point < 0) break;
    }
    result[rank] = chosen;
    size -= chosen;
  }
  return result;
}

/** 一家的持牌概率，已精确扣住总张数。 */
export class SeatOdds {
  /** 点数按牌力从小到大排列。 */
  private readonly order: readonly number[];
  private readonly prefix: Float64Array;
  private readonly suffixes = new Map<number, Float64Array>();
  private readonly marginal: Float64Array;
  private readonly whole: number;

  constructor(
    private readonly share: Float64Array,
    readonly hand: number,
    private readonly levelIndex: number,
  ) {
    this.order = Array.from({ length: RANK_COUNT }, (_, rank) => rank).sort(
      (left, right) =>
        strengthOf(left, levelIndex) - strengthOf(right, levelIndex),
    );
    this.prefix = new Float64Array((RANK_COUNT + 1) * WIDTH);
    this.prefix[0] = 1;
    for (let place = 0; place < RANK_COUNT; place += 1)
      this.extend(
        this.prefix,
        place * WIDTH,
        (place + 1) * WIDTH,
        this.order[place],
        COPIES,
      );
    this.whole = this.overWilds(
      (left) => this.prefix[RANK_COUNT * WIDTH + left],
    );
    this.marginal = this.marginals();
  }

  /** 把一个点数（张数少于 below）乘进张数分布。 */
  private extend(
    table: Float64Array,
    from: number,
    to: number,
    rank: number,
    below: number,
  ): void {
    for (let count = 0; count < Math.min(below, COPIES); count += 1) {
      const weight = this.share[rank * COPIES + count];
      if (weight === 0) continue;
      for (let size = count; size <= this.hand; size += 1)
        table[to + size] += weight * table[from + size - count];
    }
  }

  /** 对逢人配张数求和；chance 收到其余的张数和逢人配张数。 */
  private overWilds(chance: (left: number, wilds: number) => number): number {
    let sum = 0;
    for (let wilds = 0; wilds <= Math.min(2, this.hand); wilds += 1) {
      const weight = this.share[WILD * COPIES + wilds];
      if (weight > 0) sum += weight * chance(this.hand - wilds, wilds);
    }
    return sum;
  }

  /** 牌力排位不低于 place 的点数都少于 need 张（王为 needJoker）的各总张数权重。 */
  private suffix(need: number, needJoker: number): Float64Array {
    const key = need * 16 + needJoker;
    let table = this.suffixes.get(key);
    if (!table) {
      table = new Float64Array((RANK_COUNT + 1) * WIDTH);
      table[RANK_COUNT * WIDTH] = 1;
      for (let place = RANK_COUNT - 1; place >= 0; place -= 1) {
        const rank = this.order[place];
        this.extend(
          table,
          (place + 1) * WIDTH,
          place * WIDTH,
          rank,
          rank >= SMALL_JOKER ? needJoker : need,
        );
      }
      this.suffixes.set(key, table);
    }
    return table;
  }

  /** 有一个牌力大于 strength 的点数至少 need 张（逢人配可补）的概率。 */
  above(strength: number, need: number, jokers: boolean): number {
    let place = 0;
    while (
      place < RANK_COUNT &&
      strengthOf(this.order[place], this.levelIndex) <= strength
    )
      place += 1;
    const none = this.overWilds((left, wilds) => {
      // 逢人配本身是级牌：单张、成对时可直接打出。
      if (wilds >= need && strength < 15) return 0;
      const suffix = this.suffix(
        Math.max(1, need - (need > 1 ? wilds : 0)),
        jokers ? need : COPIES,
      );
      let sum = 0;
      for (let low = 0; low <= left; low += 1)
        sum +=
          this.prefix[place * WIDTH + low] * suffix[place * WIDTH + left - low];
      return sum;
    });
    return this.complement(none);
  }

  /** 有普通炸弹的概率：牌力大于 strength 的点数要 size 张，其余要 size + 1 张。 */
  bomb(size: number, strength: number): number {
    const none = this.overWilds((left, wilds) => {
      let table = new Float64Array(WIDTH);
      table[0] = 1;
      for (const rank of this.order) {
        const next = new Float64Array(WIDTH);
        const need =
          rank >= SMALL_JOKER
            ? COPIES
            : Math.max(
                1,
                size -
                  wilds +
                  (strengthOf(rank, this.levelIndex) > strength ? 0 : 1),
              );
        this.multiply(table, next, rank, need);
        table = next;
      }
      return table[left];
    });
    return this.complement(none);
  }

  private multiply(
    from: Float64Array,
    to: Float64Array,
    rank: number,
    below: number,
  ): void {
    for (let count = 0; count < Math.min(below, COPIES); count += 1) {
      const weight = this.share[rank * COPIES + count];
      if (weight === 0) continue;
      for (let size = count; size <= this.hand; size += 1)
        to[size] += weight * from[size - count];
    }
  }

  private complement(none: number): number {
    return this.whole > 0 ? Math.min(1, Math.max(0, 1 - none / this.whole)) : 0;
  }

  /** 各点数（含逢人配）恰好持有若干张的概率。 */
  private marginals(): Float64Array {
    const result = new Float64Array(KINDS * COPIES);
    const all = this.suffix(COPIES, COPIES);
    for (let place = 0; place < RANK_COUNT; place += 1) {
      const rank = this.order[place];
      const rest = new Float64Array(WIDTH);
      for (let low = 0; low <= this.hand; low += 1) {
        const weight = this.prefix[place * WIDTH + low];
        if (weight > 0)
          for (let high = 0; high <= this.hand - low; high += 1)
            rest[low + high] += weight * all[(place + 1) * WIDTH + high];
      }
      for (let count = 0; count < COPIES; count += 1) {
        const weight = this.share[rank * COPIES + count];
        if (weight > 0 && this.whole > 0)
          result[rank * COPIES + count] =
            (weight *
              this.overWilds((left) =>
                left >= count ? rest[left - count] : 0,
              )) /
            this.whole;
      }
    }
    for (let wilds = 0; wilds <= Math.min(2, this.hand); wilds += 1)
      if (this.whole > 0)
        result[WILD * COPIES + wilds] =
          (this.share[WILD * COPIES + wilds] *
            this.prefix[RANK_COUNT * WIDTH + this.hand - wilds]) /
          this.whole;
    return result;
  }

  /** 至少有 need 张该点数的概率；need ≥ 2 时可用逢人配补。 */
  holds(rank: number, need: number): number {
    const natural = (least: number) => {
      let below = 0;
      for (let count = 0; count < least; count += 1)
        below += this.marginal[rank * COPIES + count];
      return Math.max(0, 1 - below);
    };
    if (need < 2 || rank >= SMALL_JOKER) return natural(need);
    const one = this.marginal[WILD * COPIES + 1];
    const two = this.marginal[WILD * COPIES + 2];
    return (
      (1 - one - two) * natural(need) +
      one * natural(need - 1) +
      two * natural(Math.max(1, need - 2))
    );
  }

  /** 已出牌的比例。 */
  get stage(): number {
    return 1 - this.hand / MAX_HAND;
  }

  /** 预期持有的张数。 */
  expected(rank: number): number {
    let sum = 0;
    for (let count = 1; count < COPIES; count += 1)
      sum += count * this.marginal[rank * COPIES + count];
    return sum;
  }
}

/** 未见牌的 16 类张数。 */
export function unseenKinds(unseen: HandModel): Uint8Array {
  const kinds = new Uint8Array(KINDS);
  kinds.set(unseen.counts);
  kinds[WILD] = unseen.wilds;
  return kinds;
}

export type FlushCalibration = readonly [number, number, number];

const rankAtRun = (value: number) => (value === 1 ? ACE : value - 2);

/** 把一家的持牌概率换算成“压得住这手牌”的概率，不含炸弹。 */
export function oddsToBeat(odds: SeatOdds, play: Play): number {
  switch (play.type) {
    case "single":
      return odds.above(play.strength, 1, true);
    case "pair":
      return odds.above(play.strength, 2, true);
    case "triple":
    case "three-with-pair":
      return odds.above(play.strength, 3, false);
    default: {
      const [length, each] =
        play.type === "straight"
          ? [5, 1]
          : play.type === "three-consecutive-pairs"
            ? [3, 2]
            : [2, 3];
      let none = 1;
      for (let high = play.strength + 1; high <= 14; high += 1) {
        let all = 1;
        for (let value = high - length + 1; value <= high; value += 1)
          all *= odds.holds(rankAtRun(value), each);
        none *= 1 - all;
      }
      return 1 - none;
    }
  }
}

/** 用离线拟合的系数校正概率的对数几率：斜率、常数、随已出牌比例的变化。 */
function calibrate(
  chance: number,
  stage: number,
  [slope, shift, drift]: readonly number[],
): number {
  if (chance <= 0 || chance >= 1) return chance;
  const odds = slope * Math.log(chance / (1 - chance)) + shift + drift * stage;
  return 1 / (1 + Math.exp(-odds));
}

/** 有能压住这手牌的普通炸弹的概率。 */
export function normalBombChance(odds: SeatOdds, play: Play): number {
  return play.type === "normal-bomb"
    ? odds.bomb(play.size, play.strength)
    : odds.bomb(play.type === "straight-flush" ? 6 : 4, -1);
}

export interface FlushWindow {
  /** 五张牌的编号：花色 * 13 + 点数。 */
  readonly codes: readonly number[];
  readonly chance: number;
}

/** 最高点大于 above 的各条同花顺，以及按各张独立估算的概率。 */
export function flushWindows(
  odds: SeatOdds,
  above: number,
  unseen: HandModel,
): readonly FlushWindow[] {
  const single = Array.from({ length: 13 }, (_, rank) =>
    unseen.counts[rank] > 0
      ? Math.min(1, odds.expected(rank) / unseen.counts[rank])
      : 0,
  );
  const windows: FlushWindow[] = [];
  for (let suit = 0; suit < 4; suit += 1)
    for (let high = Math.max(5, above + 1); high <= 14; high += 1) {
      let chance = 1;
      const codes: number[] = [];
      for (let value = high - 4; value <= high && chance > 0; value += 1) {
        const code = suit * 13 + rankAtRun(value);
        codes.push(code);
        chance *= 1 - (1 - single[code % 13]) ** unseen.suits[code];
      }
      if (chance > 0) windows.push({ codes, chance });
    }
  return windows;
}

/** 至少有其中一条的概率；未校正时明显偏低。 */
export const flushChance = (
  odds: SeatOdds,
  above: number,
  unseen: HandModel,
): number =>
  1 -
  flushWindows(odds, above, unseen).reduce(
    (none, { chance }) => none * (1 - chance),
    1,
  );

/**
 * 抽样时先补发同花顺的概率：校正后的概率中，逐张抽样体现不出来的那部分。
 * 真实对局里同花顺会被一直留着，按点数抽样再随机定花色则很少凑成。
 */
export function missingFlushChance(
  odds: SeatOdds,
  unseen: HandModel,
  calibration: FlushCalibration,
): number {
  if (odds.hand < 5) return 0;
  const plain = flushChance(odds, 0, unseen);
  if (plain <= 0 || plain >= 1) return 0;
  const actual = calibrate(plain, odds.stage, calibration);
  return Math.max(0, (actual - plain) / (1 - plain));
}

/** 有能压住这手牌的炸弹（含同花顺和王炸）的概率。 */
export function oddsToBomb(
  odds: SeatOdds,
  play: Play,
  unseen: HandModel,
  calibration: FlushCalibration,
): number {
  if (play.type === "four-jokers") return 0;
  let none = 1 - normalBombChance(odds, play);
  if (odds.hand >= 5 && (play.type !== "normal-bomb" || play.size <= 5)) {
    const any = flushChance(odds, 0, unseen);
    const higher =
      play.type === "straight-flush"
        ? flushChance(odds, play.strength, unseen)
        : any;
    if (any > 0)
      none *= 1 - (calibrate(any, odds.stage, calibration) * higher) / any;
  }
  if (unseen.counts[SMALL_JOKER] === 2 && unseen.counts[BIG_JOKER] === 2)
    none *= 1 - odds.holds(SMALL_JOKER, 2) * odds.holds(BIG_JOKER, 2);
  return 1 - none;
}

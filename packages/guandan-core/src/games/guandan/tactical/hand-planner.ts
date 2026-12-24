// Shared Guandan core source.
/**
 * 理牌：把整手牌分成总代价最低的若干手。
 *
 * 从小到大逐个点数决定“开几条顺子 / 连对 / 钢板，剩下的同点牌怎么分”，相同的
 * 剩余局面只算一次（记忆化），因此同一决策内比较上百个候选仍然很快。
 * 三带二跨越两个点数，用“尚缺对子的三张”计数衔接；同花顺先单独取出再理其余的牌。
 */
import type { PatternType } from "../patterns";
import {
  ACE,
  BIG_JOKER,
  RANK_COUNT,
  SMALL_JOKER,
  strengthOf,
  type HandModel,
} from "./hand-model";

/** 每种一手牌的代价：越难脱手越高；能收回牌权的牌为低值或负值。 */
export interface GroupCosts {
  readonly single: Float64Array;
  readonly pair: Float64Array;
  /** 三张；配上对子成为三带二时，对子另计 attachedPair。 */
  readonly triple: Float64Array;
  readonly attachedPair: Float64Array;
  /** 以下三项按最高点的比较值（A 为 14）索引。 */
  readonly pairRun: Float64Array;
  readonly plate: Float64Array;
  readonly straight: Float64Array;
  readonly straightFlush: Float64Array;
  readonly fourJokers: number;
  readonly bomb: (size: number, strength: number) => number;
}

export interface PlanGroup {
  readonly type: PatternType;
  /** 与规则层 comparisonKey 的主值一致；普通炸弹为点数值。 */
  readonly strength: number;
  readonly size: number;
  /** 使用的非逢人配点数下标（可重复）与逢人配张数。 */
  readonly ranks: readonly number[];
  readonly wilds: number;
  /** 仅同花顺。 */
  readonly suit?: number;
  readonly cost: number;
}

/** 位置 0 是作小牌的 A，1–12 是 2–K，13 是作大牌的 A。 */
const LAST = 13;
const rankAt = (position: number) => (position === 0 ? ACE : position - 1);

/** 同点 m 张牌的合理分法。 */
const PARTITIONS: readonly (readonly (readonly number[])[])[] = [
  [[]],
  [[1]],
  [[2], [1, 1]],
  [[3], [2, 1]],
  [[4], [3, 1], [2, 2]],
  [[5], [4, 1], [3, 2]],
  [[6], [5, 1], [4, 2], [3, 3]],
  [[7], [6, 1], [5, 2], [4, 3]],
  [[8], [4, 4], [6, 2], [5, 3]],
  [[9], [5, 4], [6, 3]],
  [[10], [6, 4], [5, 5]],
];

const D_OFFSET = 4;
const D_MAX = 4;
const D_MIN = -3;
const MAX_FLUSHES = 8;
const FLUSH_MARGIN = 0.4;

interface Flush {
  readonly suit: number;
  readonly start: number;
  readonly wilds: number;
}

/** （后缀编号，状态）→ 下标的开放寻址散列表；比 Map 快数倍。 */
class Memo {
  private mask = 2047;
  private nodes = new Int32Array(2048);
  private states = new Int32Array(2048);
  private values = new Int32Array(2048);
  private used = 0;

  /** 返回已存下标；没有则为 -1。后缀编号从 1 开始，0 表示空位。 */
  get(node: number, state: number): number {
    let slot = this.slotOf(node, state);
    for (;;) {
      const held = this.nodes[slot];
      if (held === 0) return -1;
      if (held === node && this.states[slot] === state)
        return this.values[slot];
      slot = (slot + 1) & this.mask;
    }
  }

  set(node: number, state: number, value: number): void {
    if (this.used * 2 > this.mask) this.grow();
    let slot = this.slotOf(node, state);
    while (this.nodes[slot] !== 0) slot = (slot + 1) & this.mask;
    this.nodes[slot] = node;
    this.states[slot] = state;
    this.values[slot] = value;
    this.used += 1;
  }

  private slotOf(node: number, state: number): number {
    const mixed = Math.imul(node, 0x9e3779b1) ^ Math.imul(state, 0x85ebca6b);
    return (mixed ^ (mixed >>> 15)) & this.mask;
  }

  private grow(): void {
    const { nodes, states, values } = this;
    this.mask = this.mask * 2 + 1;
    this.nodes = new Int32Array(this.mask + 1);
    this.states = new Int32Array(this.mask + 1);
    this.values = new Int32Array(this.mask + 1);
    this.used = 0;
    for (let slot = 0; slot < nodes.length; slot += 1)
      if (nodes[slot] !== 0) this.set(nodes[slot], states[slot], values[slot]);
  }
}

export class HandPlanner {
  private readonly memo = new Memo();
  private readonly nodes = new Map<number, number>();
  private readonly costs: number[] = [];
  private readonly choices: number[] = [];
  private readonly ids = new Int32Array(LAST + 1);
  private readonly available = new Uint8Array(LAST + 1);
  private aces = 0;

  constructor(
    private readonly levelIndex: number,
    private readonly table: GroupCosts,
  ) {}

  /** 全部出完的最低总代价。 */
  cost(hand: HandModel): number {
    return this.search(hand).cost;
  }

  /** 最低代价对应的分组。 */
  plan(hand: HandModel): readonly PlanGroup[] {
    const best = this.search(hand);
    const groups: PlanGroup[] = [];
    let remaining = hand;
    for (const flush of best.flushes) {
      const ranks: number[] = [];
      for (let offset = 0; offset < 5; offset += 1) {
        const rank = rankAt(flush.start + offset);
        if (remaining.suits[flush.suit * 13 + rank] > 0) ranks.push(rank);
      }
      remaining = this.remove(remaining, [flush]);
      groups.push({
        type: "straight-flush",
        strength: flush.start + 5,
        size: 5,
        ranks,
        wilds: flush.wilds,
        suit: flush.suit,
        cost: this.table.straightFlush[flush.start + 5],
      });
    }
    this.load(remaining.counts);
    this.trace(remaining.wilds, groups);
    this.jokerGroups(hand, groups);
    return groups;
  }

  private search(hand: HandModel): { cost: number; flushes: Flush[] } {
    let best = this.rest(hand.counts, hand.wilds);
    let flushes: Flush[] = [];
    const options = this.flushOptions(hand);
    for (let first = 0; first < options.length; first += 1) {
      const one = options[first];
      const afterOne = this.remove(hand, [one]);
      const oneCost = this.table.straightFlush[one.start + 5];
      const single = oneCost + this.rest(afterOne.counts, afterOne.wilds);
      if (single < best) {
        best = single;
        flushes = [one];
      }
      // 单取这条同花顺已经明显吃亏时，再加一条也不会翻盘。
      if (hand.size < 10 || single > best + FLUSH_MARGIN) continue;
      for (let second = first; second < options.length; second += 1) {
        const two = options[second];
        if (!this.fits(afterOne, two)) continue;
        const afterTwo = this.remove(afterOne, [two]);
        const double =
          oneCost +
          this.table.straightFlush[two.start + 5] +
          this.rest(afterTwo.counts, afterTwo.wilds);
        if (double < best) {
          best = double;
          flushes = [one, two];
        }
      }
    }
    return { cost: best + this.jokerGroups(hand), flushes };
  }

  private jokerGroups(hand: HandModel, groups?: PlanGroup[]): number {
    const small = hand.counts[SMALL_JOKER];
    const big = hand.counts[BIG_JOKER];
    let total = 0;
    if (small + big === 4) {
      groups?.push({
        type: "four-jokers",
        strength: 4,
        size: 4,
        ranks: [SMALL_JOKER, SMALL_JOKER, BIG_JOKER, BIG_JOKER],
        wilds: 0,
        cost: this.table.fourJokers,
      });
      return this.table.fourJokers;
    }
    for (const [rank, count] of [
      [SMALL_JOKER, small],
      [BIG_JOKER, big],
    ] as const) {
      const single = this.table.single[rank];
      const pair = this.table.pair[rank];
      const strength = strengthOf(rank, this.levelIndex);
      if (count === 2 && pair < single * 2) {
        total += pair;
        groups?.push({
          type: "pair",
          strength,
          size: 2,
          ranks: [rank, rank],
          wilds: 0,
          cost: pair,
        });
      } else
        for (let index = 0; index < count; index += 1) {
          total += single;
          groups?.push({
            type: "single",
            strength,
            size: 1,
            ranks: [rank],
            wilds: 0,
            cost: single,
          });
        }
    }
    return total;
  }

  private flushOptions(hand: HandModel): readonly Flush[] {
    const options: Flush[] = [];
    if (hand.size < 5) return options;
    for (let suit = 0; suit < 4; suit += 1)
      for (let start = 0; start <= LAST - 4; start += 1) {
        let missing = 0;
        for (let offset = 0; offset < 5; offset += 1)
          if (hand.suits[suit * 13 + rankAt(start + offset)] === 0)
            missing += 1;
        if (missing <= hand.wilds)
          options.push({ suit, start, wilds: missing });
      }
    if (options.length <= MAX_FLUSHES) return options;
    return options
      .sort(
        (left, right) => left.wilds - right.wilds || right.start - left.start,
      )
      .slice(0, MAX_FLUSHES);
  }

  private fits(hand: HandModel, flush: Flush): boolean {
    let missing = 0;
    for (let offset = 0; offset < 5; offset += 1)
      if (hand.suits[flush.suit * 13 + rankAt(flush.start + offset)] === 0)
        missing += 1;
    return missing <= hand.wilds && missing === flush.wilds;
  }

  private remove(hand: HandModel, flushes: readonly Flush[]): HandModel {
    const next: HandModel = {
      counts: hand.counts.slice(),
      suits: hand.suits.slice(),
      wilds: hand.wilds,
      size: hand.size,
    };
    for (const flush of flushes)
      for (let offset = 0; offset < 5; offset += 1) {
        const rank = rankAt(flush.start + offset);
        next.size -= 1;
        if (next.suits[flush.suit * 13 + rank] > 0) {
          next.suits[flush.suit * 13 + rank] -= 1;
          next.counts[rank] -= 1;
        } else next.wilds -= 1;
      }
    return next;
  }

  private rest(counts: Uint8Array, wilds: number): number {
    this.load(counts);
    return this.solve(0, (wilds << 14) | (D_OFFSET << 16));
  }

  /** 为每个后缀编号，使不同候选共享相同的剩余局面。 */
  private load(counts: Uint8Array): void {
    this.aces = counts[ACE];
    let id = 0;
    for (let position = LAST; position >= 0; position -= 1) {
      const count = position === 0 ? 0 : counts[rankAt(position)];
      this.available[position] = position === 0 ? this.aces : count;
      const key = (id * 16 + count) * 16 + position;
      let node = this.nodes.get(key);
      if (node === undefined) {
        node = this.nodes.size + 1;
        this.nodes.set(key, node);
      }
      id = node;
      this.ids[position] = id;
    }
  }

  /** 从 position 开始的 length 个点数各取 each 张，最多缺几张。 */
  private shortfall(position: number, length: number, each: number): number {
    let missing = 0;
    for (let index = position; index < position + length; index += 1)
      missing += Math.max(0, each - this.available[index]);
    return missing;
  }

  private solve(position: number, state: number): number {
    if (position > LAST) {
      const wilds = (state >> 14) & 3;
      const open = ((state >> 16) & 15) - D_OFFSET;
      return wilds === 0 && open >= 0 && (state & 0x3fff) === 0 ? 0 : Infinity;
    }
    const node = this.ids[position];
    const known = this.memo.get(node, state);
    if (known >= 0) return this.costs[known];

    const s1 = state & 3;
    const s2 = (state >> 2) & 3;
    const s3 = (state >> 4) & 3;
    const s4 = (state >> 6) & 3;
    const p1 = (state >> 8) & 3;
    const p2 = (state >> 10) & 3;
    const q1 = (state >> 12) & 3;
    const wilds = (state >> 14) & 3;
    const open = ((state >> 16) & 15) - D_OFFSET;
    const usedAces = (state >> 20) & 3;
    const have =
      position === LAST
        ? this.available[LAST] - usedAces
        : this.available[position];
    const committed = s1 + s2 + s3 + s4 + 2 * (p1 + p2) + 3 * q1;
    const { table } = this;
    const rank = rankAt(position);
    const strength = strengthOf(rank, this.levelIndex);
    let best = Infinity;
    let choice = 0;

    if (committed <= have + wilds) {
      const straights =
        position > LAST - 4 || this.shortfall(position, 5, 1) > wilds
          ? 0
          : this.shortfall(position, 5, 2) > wilds
            ? 1
            : 2;
      const pairRoom =
        position <= LAST - 2 && this.shortfall(position, 3, 2) <= wilds;
      const plateRoom =
        position <= LAST - 1 && this.shortfall(position, 2, 3) <= wilds;
      for (let ns = 0; ns <= straights; ns += 1)
        for (let np = 0; np <= (pairRoom ? 1 : 0); np += 1)
          for (let nq = 0; nq <= (plateRoom ? 1 : 0); nq += 1) {
            const used = committed + ns + 2 * np + 3 * nq;
            if (used > have + wilds) continue;
            const started =
              (ns ? ns * table.straight[position + 5] : 0) +
              (np ? table.pairRun[position + 3] : 0) +
              (nq ? table.plate[position + 2] : 0);
            const runs =
              s2 |
              (s3 << 2) |
              (s4 << 4) |
              (ns << 6) |
              (p2 << 8) |
              (np << 10) |
              (nq << 12);
            const needWilds = Math.max(0, used - have);
            // 自然牌够用时，只有为了保住炸弹才拿逢人配去补连续牌型。
            const mostWilds = have >= 4 ? Math.min(used, wilds) : needWilds;
            for (
              let runWilds = needWilds;
              runWilds <= mostWilds;
              runWilds += 1
            ) {
              const left = have - (used - runWilds);
              const plan = ns | (np << 2) | (nq << 3) | (runWilds << 4);
              if (position === 0) {
                // 小 A 只用于连续牌型，没用掉的留到位置 13。
                const aces = used - runWilds;
                if (aces > 3) continue;
                const cost =
                  started +
                  this.solve(
                    1,
                    runs |
                      ((wilds - runWilds) << 14) |
                      ((open + D_OFFSET) << 16) |
                      (aces << 20),
                  );
                if (cost < best) {
                  best = cost;
                  choice = plan;
                }
                continue;
              }
              const spare = wilds - runWilds;
              const boostLimit =
                left > 0 || rank === this.levelIndex ? spare : 0;
              for (let boost = 0; boost <= boostLimit; boost += 1) {
                const total = left + boost;
                if (total > 10) continue;
                const partitions = PARTITIONS[total];
                for (let index = 0; index < partitions.length; index += 1) {
                  let base = started;
                  let pairs = 0;
                  let nextOpen = open;
                  for (const part of partitions[index])
                    if (part === 1) base += table.single[rank];
                    else if (part === 2) pairs += 1;
                    else if (part === 3) {
                      base += table.triple[rank];
                      nextOpen += 1;
                    } else base += table.bomb(part, strength);
                  // 同点的三张和对子不能互配成三带二。
                  const attachable = nextOpen > open ? 0 : pairs;
                  for (
                    let attached = 0;
                    attached <= attachable;
                    attached += 1
                  ) {
                    const after = nextOpen - attached;
                    if (after > D_MAX || after < D_MIN) continue;
                    const cost =
                      base +
                      attached * table.attachedPair[rank] +
                      (pairs - attached) * table.pair[rank] +
                      this.solve(
                        position + 1,
                        runs |
                          ((spare - boost) << 14) |
                          ((after + D_OFFSET) << 16) |
                          (position === LAST ? 0 : usedAces << 20),
                      );
                    if (cost < best) {
                      best = cost;
                      choice =
                        plan | (boost << 6) | (index << 8) | (attached << 11);
                    }
                  }
                }
              }
            }
          }
    }
    this.memo.set(node, state, this.costs.length);
    this.costs.push(best);
    this.choices.push(choice);
    return best;
  }

  /** 沿记录的最优选择走一遍，还原每一手。 */
  private trace(initialWilds: number, groups: PlanGroup[]): void {
    let state = (initialWilds << 14) | (D_OFFSET << 16);
    type Run = {
      type: PatternType;
      each: number;
      end: number;
      strength: number;
      ranks: number[];
      wilds: number;
      cost: number;
    };
    let runs: Run[] = [];
    const triples: { rank: number; wilds: number }[] = [];
    const attachedPairs: { rank: number; wilds: number }[] = [];
    for (let position = 0; position <= LAST; position += 1) {
      this.solve(position, state);
      const choice = this.choices[this.memo.get(this.ids[position], state)];
      const ns = choice & 3;
      const np = (choice >> 2) & 1;
      const nq = (choice >> 3) & 1;
      let runWilds = (choice >> 4) & 3;
      const boost = (choice >> 6) & 3;
      const partition = (choice >> 8) & 7;
      const attached = (choice >> 11) & 7;
      const wilds = (state >> 14) & 3;
      const usedAces = (state >> 20) & 3;
      const have =
        position === LAST
          ? this.available[LAST] - usedAces
          : this.available[position];
      const rank = rankAt(position);
      const strength = strengthOf(rank, this.levelIndex);
      const start = (
        type: PatternType,
        each: number,
        length: number,
        cost: number,
      ) =>
        runs.push({
          type,
          each,
          end: position + length - 1,
          strength: position + length,
          ranks: [],
          wilds: 0,
          cost,
        });
      for (let count = 0; count < ns; count += 1)
        start("straight", 1, 5, this.table.straight[position + 5]);
      if (np)
        start(
          "three-consecutive-pairs",
          2,
          3,
          this.table.pairRun[position + 3],
        );
      if (nq) start("steel-plate", 3, 2, this.table.plate[position + 2]);
      const used = runs.reduce((sum, run) => sum + run.each, 0);
      const spentWilds = runWilds;
      const naturals = used - runWilds;
      for (const run of runs)
        for (let count = 0; count < run.each; count += 1)
          if (runWilds > 0) {
            run.wilds += 1;
            runWilds -= 1;
          } else run.ranks.push(rank);
      for (const run of runs)
        if (run.end === position)
          groups.push({
            type: run.type,
            strength: run.strength,
            size: run.ranks.length + run.wilds,
            ranks: run.ranks,
            wilds: run.wilds,
            cost: run.cost,
          });
      const nextRuns = runs.filter((run) => run.end > position);

      let nextOpen = ((state >> 16) & 15) - D_OFFSET;
      if (position > 0) {
        let boosts = boost;
        let toAttach = attached;
        for (const part of PARTITIONS[have - naturals + boost][partition]) {
          // 逢人配优先补进最大的一组（分法按从大到小排列）。
          const groupWilds = Math.min(boosts, part);
          boosts -= groupWilds;
          const group = {
            size: part,
            strength,
            ranks: Array<number>(part - groupWilds).fill(rank),
            wilds: groupWilds,
          };
          if (part === 1)
            groups.push({
              ...group,
              type: "single",
              cost: this.table.single[rank],
            });
          else if (part === 2 && toAttach > 0) {
            toAttach -= 1;
            nextOpen -= 1;
            attachedPairs.push({ rank, wilds: groupWilds });
          } else if (part === 2)
            groups.push({
              ...group,
              type: "pair",
              cost: this.table.pair[rank],
            });
          else if (part === 3) {
            nextOpen += 1;
            triples.push({ rank, wilds: groupWilds });
          } else
            groups.push({
              ...group,
              type: "normal-bomb",
              cost: this.table.bomb(part, strength),
            });
        }
      }
      const straightStarts = ns << 6;
      state =
        ((state >> 2) & 3) |
        (((state >> 4) & 3) << 2) |
        (((state >> 6) & 3) << 4) |
        straightStarts |
        (((state >> 10) & 3) << 8) |
        (np << 10) |
        (nq << 12) |
        ((wilds - spentWilds - boost) << 14) |
        ((nextOpen + D_OFFSET) << 16) |
        (position === 0
          ? naturals << 20
          : position === LAST
            ? 0
            : usedAces << 20);
      runs = nextRuns;
    }
    // 三带二只比较三张，谁配哪个对子不影响大小，按顺序配对即可。
    for (const triple of triples) {
      const pair = attachedPairs.shift();
      const strength = strengthOf(triple.rank, this.levelIndex);
      const ranks = [
        ...Array<number>(3 - triple.wilds).fill(triple.rank),
        ...(pair ? Array<number>(2 - pair.wilds).fill(pair.rank) : []),
      ];
      groups.push({
        type: pair ? "three-with-pair" : "triple",
        strength,
        size: pair ? 5 : 3,
        ranks,
        wilds: triple.wilds + (pair?.wilds ?? 0),
        cost:
          this.table.triple[triple.rank] +
          (pair ? this.table.attachedPair[pair.rank] : 0),
      });
    }
  }
}

/** 只求手数最少的通用代价，供理牌测试和尚无局面信息时使用。 */
export function uniformGroupCosts(): GroupCosts {
  const flat = (length: number, value: number) =>
    new Float64Array(length).fill(value);
  return {
    single: flat(RANK_COUNT, 1),
    pair: flat(RANK_COUNT, 1),
    triple: flat(RANK_COUNT, 1),
    attachedPair: flat(RANK_COUNT, 0),
    pairRun: flat(16, 1),
    plate: flat(16, 1),
    straight: flat(16, 1),
    straightFlush: flat(16, 0.98),
    fourJokers: 0.9,
    bomb: (size) => 0.97 - size * 0.001,
  };
}

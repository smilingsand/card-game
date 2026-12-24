// Shared Guandan core source.
/**
 * 残局精算用的手牌图：把一手牌能打出的全部牌型一次列出，再把“打掉若干手之后”的
 * 每种剩余手牌作为一个节点，走一步只是换一个节点。
 *
 * 同点数、对同花顺没有帮助的牌视为相同；等效的出法只留一种：
 *  - 先用掉对同花顺没有帮助的牌；
 *  - 自然牌够用时不用逢人配（逢人配能替代任何普通牌，留着不会更差）；
 *  - 只由逢人配组成的单张、对子按级牌计。
 */
import {
  ACE,
  BIG_JOKER,
  RANK_COUNT,
  SMALL_JOKER,
  strengthOf,
  type HandModel,
} from "./hand-model";
import type { HandPlanner } from "./hand-planner";
import type { Play } from "./public-memory";
import type { PatternType } from "../patterns";

const SINGLE = 0;
const PAIR = 1;
const TRIPLE = 2;
const FULL = 3;
const PAIR_RUN = 4;
const PLATE = 5;
const STRAIGHT = 6;
/** 所有炸弹同属一类，按 power 比较。 */
export const BOMB = 7;
const TYPE_CODE: Readonly<Record<PatternType, number>> = {
  single: SINGLE,
  pair: PAIR,
  triple: TRIPLE,
  "three-with-pair": FULL,
  "three-consecutive-pairs": PAIR_RUN,
  "steel-plate": PLATE,
  straight: STRAIGHT,
  "normal-bomb": BOMB,
  "straight-flush": BOMB,
  "four-jokers": BOMB,
};
export const typeCode = (play: Play): number => TYPE_CODE[play.type];
/** 同类牌之间的大小；同花顺介于五张和六张炸弹之间。 */
export const powerOf = ({ type, size, strength }: Play): number =>
  TYPE_CODE[type] < BOMB ? strength : bombPower(type, size, strength);
const bombPower = (type: PatternType, size: number, strength: number) =>
  (type === "four-jokers" ? 100 : type === "straight-flush" ? 55 : size * 10) *
    32 +
  strength;

const rankAtRun = (value: number) => (value === 1 ? ACE : value - 2);

/** 一种出法。need / forbid 是对剩余手牌位图的要求，delta 是编号的减少量。 */
interface Move {
  readonly type: number;
  readonly power: number;
  readonly size: number;
  readonly need: number;
  readonly forbid: number;
  readonly delta: number;
  /** 是否会把手牌拆散：牌还多时不考虑这样的出法。 */
  wasteful?: boolean;
}
/** 从某个点数取若干张的一种方式。suit 仅在取的是同花顺相关的牌时有值。 */
interface Part {
  readonly need: number;
  readonly forbid: number;
  readonly delta: number;
  readonly wilds: number;
  readonly suit: number;
}

export class HandNode {
  /** 可用出法在 graph.moves 中的下标，按类型、大小排列；首次使用时才计算。 */
  moves: number[] | undefined;
  /** 各类型在 moves 中的起点，共 9 项。 */
  start: number[] = [];
  /** 与 moves 对应的下一个节点。 */
  next: (HandNode | undefined)[] = [];
  constructor(
    readonly id: number,
    readonly key: number,
    readonly cards: number,
  ) {}
}

/** 一类等效的牌：某点数的普通牌（suit 为 -1）、某花色的同花顺相关牌，或逢人配。 */
interface CardClass {
  readonly rank: number;
  readonly suit: number;
  readonly count: number;
  /** 位图中的起始位；有 j 张时，起始位起连续 j 位为 1。 */
  readonly bit: number;
  /** 编号中的进位基数。 */
  readonly radix: number;
}
const WILD_RANK = -1;
/** 剩牌不多于它时考虑全部出法。 */
export const SMALL_HAND = 4;

export class HandGraph {
  readonly moves: readonly Move[];
  readonly root: HandNode;
  private readonly classes: CardClass[] = [];
  private readonly byRank: CardClass[][] = Array.from(
    { length: RANK_COUNT },
    () => [],
  );
  private readonly wild: CardClass;
  private readonly nodes = new Map<number, HandNode>();

  constructor(
    hand: HandModel,
    private readonly levelIndex: number,
    planner?: HandPlanner,
    /** 连为争牌权而拆出的炸弹也不考虑。 */
    strict = false,
  ) {
    const useful = flushCards(hand);
    let bit = 0;
    let radix = 1;
    const add = (rank: number, suit: number, count: number): CardClass => {
      const item = { rank, suit, count, bit, radix };
      bit += count;
      radix *= count + 1;
      this.classes.push(item);
      if (rank >= 0) this.byRank[rank].push(item);
      return item;
    };
    for (let rank = 0; rank < RANK_COUNT; rank += 1) {
      let plain = hand.counts[rank];
      const suited: [number, number][] = [];
      for (let suit = 0; rank <= ACE && suit < 4; suit += 1) {
        const count = hand.suits[suit * 13 + rank];
        if (count === 0 || !useful[suit * 13 + rank]) continue;
        suited.push([suit, count]);
        plain -= count;
      }
      if (plain > 0) add(rank, -1, plain);
      for (const [suit, count] of suited) add(rank, suit, count);
    }
    this.wild = add(WILD_RANK, -1, hand.wilds);
    this.moves = this.allMoves().sort(
      (left, right) => left.type - right.type || left.power - right.power,
    );
    this.root = this.node(radix - 1, hand.size);
    if (planner && hand.size > SMALL_HAND) this.markWasteful(hand, planner, strict);
  }

  /**
   * 牌还多时缩小搜索范围：出掉这手牌后，剩余手牌至少要用的手数不能明显增加。
   * 炸弹允许多用一手（拆牌争牌权），其余牌型不允许。
   */
  private markWasteful(
    hand: HandModel,
    planner: HandPlanner,
    strict: boolean,
  ): void {
    const fewest = planner.cost(hand);
    const wasteOf = new Map<number, boolean>();
    for (const move of this.moves) {
      let wasteful = wasteOf.get(move.delta);
      if (wasteful === undefined) {
        const extra =
          planner.cost(this.modelOf(this.root.key - move.delta)) +
          1 -
          fewest;
        wasteful = extra > (move.type === BOMB && !strict ? 1.5 : 0.5);
        wasteOf.set(move.delta, wasteful);
      }
      move.wasteful = wasteful;
    }
  }

  private modelOf(key: number): HandModel {
    const hand: HandModel = {
      counts: new Uint8Array(RANK_COUNT),
      suits: new Uint8Array(52),
      wilds: 0,
      size: 0,
    };
    let rest = key;
    for (const { rank, suit, count } of this.classes) {
      const left = rest % (count + 1);
      rest = (rest - left) / (count + 1);
      hand.size += left;
      if (rank === WILD_RANK) hand.wilds = left;
      else {
        hand.counts[rank] += left;
        if (suit >= 0) hand.suits[suit * 13 + rank] += left;
      }
    }
    return hand;
  }

  /** 剩余手牌对应的节点；必须是起始手牌的一部分。 */
  nodeOf(hand: HandModel): HandNode {
    let key = 0;
    for (const item of this.classes) {
      let count: number;
      if (item.rank === WILD_RANK) count = hand.wilds;
      else if (item.suit >= 0) count = hand.suits[item.suit * 13 + item.rank];
      else {
        count = hand.counts[item.rank];
        for (const other of this.byRank[item.rank])
          if (other.suit >= 0)
            count -= hand.suits[other.suit * 13 + other.rank];
      }
      key += count * item.radix;
    }
    return this.node(key, hand.size);
  }

  /** 列出节点的可用出法。 */
  expand(node: HandNode): number[] {
    const usable = this.usableMoves(node, false);
    // 不拆牌就无牌可出时，放开限制。
    return usable.length > 0 || node.cards === 0
      ? usable
      : this.usableMoves(node, true);
  }

  private usableMoves(node: HandNode, everything: boolean): number[] {
    let bits = 0;
    let rest = node.key;
    for (const { count, bit } of this.classes) {
      const left = rest % (count + 1);
      rest = (rest - left) / (count + 1);
      bits |= ((1 << left) - 1) << bit;
    }
    const usable: number[] = [];
    let type = 0;
    node.start = [0];
    for (let index = 0; index < this.moves.length; index += 1) {
      const move = this.moves[index];
      if ((bits & move.need) !== move.need || (bits & move.forbid) !== 0)
        continue;
      if (!everything && move.wasteful && node.cards > SMALL_HAND && move.size < node.cards)
        continue;
      while (type < move.type) {
        type += 1;
        node.start.push(usable.length);
      }
      usable.push(index);
    }
    while (type <= BOMB) {
      type += 1;
      node.start.push(usable.length);
    }
    node.next = new Array<HandNode | undefined>(usable.length).fill(undefined);
    node.moves = usable;
    return usable;
  }

  /** 走出第 slot 种出法后的节点。 */
  follow(node: HandNode, slot: number): HandNode {
    const known = node.next[slot];
    if (known) return known;
    const move = this.moves[node.moves![slot]];
    const next = this.node(node.key - move.delta, node.cards - move.size);
    node.next[slot] = next;
    return next;
  }

  private node(key: number, cards: number): HandNode {
    let node = this.nodes.get(key);
    if (!node) {
      node = new HandNode(this.nodes.size, key, cards);
      this.nodes.set(key, node);
    }
    return node;
  }

  /** 从点数 rank 取 count 张，不足用逢人配补，最多用 spare 张。 */
  private parts(rank: number, count: number, spare: number): readonly Part[] {
    const result: Part[] = [];
    const classes = this.byRank[rank];
    const visit = (
      index: number,
      left: number,
      need: number,
      forbid: number,
      exact: number,
      delta: number,
      suit: number,
    ) => {
      if (index === classes.length) {
        if (left > spare || (left === count && rank !== this.levelIndex))
          return;
        // 用逢人配补，前提是这个点数的自然牌已全部用上。
        result.push({
          need,
          forbid: left > 0 ? exact : forbid,
          delta,
          wilds: left,
          suit: left > 0 ? -1 : suit,
        });
        return;
      }
      const item = classes[index];
      for (let used = 0; used <= Math.min(item.count, left); used += 1) {
        const full = used < item.count ? 1 << (item.bit + used) : 0;
        // 普通牌没用完就不动同花顺相关的牌。
        const limit = item.suit < 0 && left - used > 0 ? full : 0;
        visit(
          index + 1,
          left - used,
          need | (((1 << used) - 1) << item.bit),
          forbid | limit,
          exact | full,
          delta + used * item.radix,
          used > 0 ? item.suit : suit,
        );
      }
    };
    visit(0, count, 0, 0, 0, 0, -1);
    return result;
  }

  private allMoves(): Move[] {
    const { levelIndex, wild } = this;
    const moves: Move[] = [];
    const add = (
      type: number,
      power: number,
      size: number,
      parts: readonly Part[],
    ) => {
      let need = 0;
      let forbid = 0;
      let delta = 0;
      let wilds = 0;
      for (const part of parts) {
        need |= part.need;
        forbid |= part.forbid;
        delta += part.delta;
        wilds += part.wilds;
      }
      if (wilds > wild.count) return;
      need |= ((1 << wilds) - 1) << wild.bit;
      delta += wilds * wild.radix;
      moves.push({ type, power, size, need, forbid, delta });
    };
    const spare = (rank: number) => (rank > ACE ? 0 : wild.count);

    const pairs: (readonly Part[])[] = [];
    for (let rank = 0; rank < RANK_COUNT; rank += 1) {
      const strength = strengthOf(rank, levelIndex);
      for (const part of this.parts(rank, 1, Math.min(1, spare(rank))))
        add(SINGLE, strength, 1, [part]);
      pairs.push(this.parts(rank, 2, spare(rank)));
      for (const part of pairs[rank]) add(PAIR, strength, 2, [part]);
    }
    for (let rank = 0; rank <= ACE; rank += 1) {
      const strength = strengthOf(rank, levelIndex);
      for (const triple of this.parts(rank, 3, wild.count)) {
        add(TRIPLE, strength, 3, [triple]);
        for (let other = 0; other <= BIG_JOKER; other += 1)
          if (other !== rank)
            for (const pair of pairs[other])
              add(FULL, strength, 5, [triple, pair]);
      }
      const naturals = this.byRank[rank].reduce(
        (sum, item) => sum + item.count,
        0,
      );
      if (naturals > 0)
        for (let size = 4; size <= naturals + wild.count; size += 1)
          for (const part of this.parts(rank, size, wild.count))
            if (part.wilds < size)
              add(BOMB, bombPower("normal-bomb", size, strength), size, [part]);
    }

    for (const [type, length, each] of [
      [STRAIGHT, 5, 1],
      [PAIR_RUN, 3, 2],
      [PLATE, 2, 3],
    ] as const)
      for (let high = length; high <= 14; high += 1) {
        const visit = (value: number, wilds: number, chosen: Part[]): void => {
          if (value > high) {
            // 五张自然牌同花时只能算同花顺。
            const { suit } = chosen[0];
            if (
              type !== STRAIGHT ||
              suit < 0 ||
              chosen.some((part) => part.suit !== suit)
            )
              add(type, high, length * each, chosen);
            return;
          }
          for (const part of this.runParts(
            rankAtRun(value),
            each,
            wild.count - wilds,
          ))
            visit(value + 1, wilds + part.wilds, [...chosen, part]);
        };
        visit(high - length + 1, 0, []);
      }

    for (let suit = 0; suit < 4; suit += 1)
      for (let high = 5; high <= 14; high += 1) {
        const chosen: Part[] = [];
        for (let value = high - 4; value <= high; value += 1) {
          const item = this.byRank[rankAtRun(value)].find(
            (entry) => entry.suit === suit,
          );
          chosen.push({
            need: item ? 1 << item.bit : 0,
            forbid: 0,
            delta: item ? item.radix : 0,
            wilds: item ? 0 : 1,
            suit,
          });
        }
        this.flushWays(chosen, wild.count, (ways) =>
          add(BOMB, bombPower("straight-flush", 5, high), 5, ways),
        );
      }
    const jokers = [...this.byRank[SMALL_JOKER], ...this.byRank[BIG_JOKER]];
    if (jokers.reduce((sum, item) => sum + item.count, 0) === 4)
      add(BOMB, bombPower("four-jokers", 4, 4), 4, [
        ...this.parts(SMALL_JOKER, 2, 0),
        ...this.parts(BIG_JOKER, 2, 0),
      ]);
    return moves;
  }

  /** 连续牌型允许某个点数完全由逢人配代替。 */
  private runParts(rank: number, count: number, spare: number): Part[] {
    const parts = [...this.parts(rank, count, spare)];
    if (rank !== this.levelIndex && count <= spare) {
      let forbid = 0;
      for (const item of this.byRank[rank]) forbid |= 1 << item.bit;
      parts.push({ need: 0, forbid, delta: 0, wilds: count, suit: -1 });
    }
    return parts;
  }

  /** 同花顺里原有的牌已打掉时，也可以改由逢人配补上。 */
  private flushWays(
    natural: readonly Part[],
    spare: number,
    visit: (parts: readonly Part[]) => void,
  ): void {
    const missing = natural.filter((part) => part.wilds > 0).length;
    if (missing > spare) return;
    const walk = (index: number, left: number, chosen: Part[]): void => {
      if (index === natural.length) return visit(chosen);
      const part = natural[index];
      walk(index + 1, left, [...chosen, part]);
      if (part.wilds === 0 && left > 0)
        walk(index + 1, left - 1, [
          ...chosen,
          { ...part, need: 0, forbid: part.need, delta: 0, wilds: 1 },
        ]);
    };
    walk(0, spare - missing, []);
  }
}

/** 参与任一同花顺（可用逢人配补）的牌。 */
function flushCards(hand: HandModel): Uint8Array {
  const useful = new Uint8Array(52);
  if (hand.size < 5) return useful;
  for (let suit = 0; suit < 4; suit += 1)
    for (let high = 5; high <= 14; high += 1) {
      let missing = 0;
      for (let value = high - 4; value <= high; value += 1)
        if (hand.suits[suit * 13 + rankAtRun(value)] === 0) missing += 1;
      if (missing > hand.wilds) continue;
      for (let value = high - 4; value <= high; value += 1)
        useful[suit * 13 + rankAtRun(value)] = 1;
    }
  return useful;
}

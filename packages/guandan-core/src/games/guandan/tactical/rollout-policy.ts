// Shared Guandan core source.
/**
 * 快速规则打法：供 tactical-v3 在假设的牌面上把一局打完。
 *
 * 打分式子和参数与 evaluation.ts 相同（剩余手牌的代价 + 各家赢得这一轮的概率 × 牌权的价值），
 * 只在两处求快：
 *  - 每家先分好手，只在现成的几手牌和常见拆法之间选，不重新理牌；
 *  - “某家压不压得住”按未见牌的张数查表估算，不看花色细节。
 * 每家只用自己的牌、已打出的牌和各家张数，不看别家的假设手牌。
 * 座位用相对编号：0 自己、1 下家、2 对家、3 上家，`seat ^ 2` 是队友。
 */
import { RANK_COUNT, strengthOf, type HandModel } from "./hand-model";
import { DEFAULT_PARAMETERS, type TacticalParameters } from "./parameters";
import {
  BOMB,
  bombPower,
  bombPowerOf,
  bombSize,
  encode,
  FULL,
  groupStrength,
  groupType,
  PAIR,
  SINGLE,
  TRIPLE,
  TYPE_CODE,
  TYPE_SIZE,
  type PlayoutStart,
  type SplitHand,
} from "./playout";
import {
  LEVEL,
  looseCards,
  regroup,
  takeBombs,
  PAIR_RUN,
  PLATE,
  RUN_EACH,
  RUN_LENGTH,
  runSlots,
  SLOTS,
  STRAIGHT,
  TOP,
} from "./rollout-split";

const SURE_WIN = 20;
const CERTAIN = 0.9999;
/** 手牌多于它时不考虑“一路走完”。 */
const ROUTE_CARDS = 14;
const MAX_STEPS = 400;

/** 查表：某点数有 copies 张未见、某家占未见牌的 share 时，至少拿到 need 张的概率。 */
const SHARE_STEPS = 128;
const MOST_COPIES = 8;
const MOST_NEED = 8;
const heldAt = (need: number, copies: number) =>
  (need * (MOST_COPIES + 1) + copies) * (SHARE_STEPS + 1);
const HELD = buildHeldTable();

/** 查表：某点数有 copies 张未见时，某家拿到其中指定一门花色的概率（四门平分）。 */
const SUITED = Float64Array.from(
  { length: (MOST_COPIES + 1) * (SHARE_STEPS + 1) },
  (_, index) => {
    const copies = Math.floor(index / (SHARE_STEPS + 1));
    const share = (index % (SHARE_STEPS + 1)) / SHARE_STEPS;
    return 1 - (1 - share) ** (copies / 4);
  },
);

function buildHeldTable(): Float64Array {
  const table = new Float64Array(heldAt(MOST_NEED + 1, 0));
  for (let copies = 0; copies <= MOST_COPIES; copies += 1)
    for (let step = 0; step <= SHARE_STEPS; step += 1) {
      const share = step / SHARE_STEPS;
      let chance = 0;
      let ways = 1;
      for (let got = copies; got >= 0; got -= 1) {
        chance += ways * share ** got * (1 - share) ** (copies - got);
        table[heldAt(got, copies) + step] = Math.min(1, chance);
        ways = (ways * got) / (copies - got + 1);
      }
    }
  return table;
}

/** 一家的假设手牌：分好的各手，加上各比较值的张数（逢人配计入级牌）。 */
export interface RolloutHand extends SplitHand {
  readonly counts: Uint8Array;
  /** 级牌中有几张是逢人配。 */
  readonly wilds: number;
}

export function rolloutHand(
  model: HandModel,
  split: SplitHand,
  levelIndex: number,
): RolloutHand {
  const counts = new Uint8Array(SLOTS);
  for (let rank = 0; rank < RANK_COUNT; rank += 1)
    counts[strengthOf(rank, levelIndex)] = model.counts[rank];
  counts[LEVEL] += model.wilds;
  return {
    groups: split.groups,
    bombs: split.bombs,
    cards: split.cards,
    counts,
    wilds: model.wilds,
  };
}

/** 一步的结果，供测试和离线比对使用；type 为 -1 表示过牌。 */
export interface RolloutMove {
  readonly type: number;
  readonly power: number;
}

export class RuleRollout {
  private readonly groups: number[][] = [[], [], [], []];
  private readonly bombs: number[][] = [[], [], [], []];
  private readonly cards = [0, 0, 0, 0];
  private readonly counts = [0, 1, 2, 3].map(() => new Uint8Array(SLOTS));
  private readonly wilds = [0, 0, 0, 0];
  /** 桌面最大的牌：类型为 -1 表示领牌；炸弹的 power 用 bombPower，其余为比较值。 */
  private type = -1;
  private power = 0;
  private size = 0;
  private holder = 0;

  // 以下是当前行动者眼中的概率，每次行动前重算。
  private readonly unseen = new Uint8Array(SLOTS);
  /** clear[need * 4 + 座位][s]：该家没有比 s 大的单张 / 对子 / 三张的概率。 */
  private readonly clear = Array.from(
    { length: 16 },
    () => new Float64Array(SLOTS + 1),
  );
  private readonly shares = [0, 0, 0, 0];
  private readonly bombChance = [0, 0, 0, 0];
  private readonly flushFree = [1, 1, 1, 1];
  private readonly suited = new Float64Array(15);
  private seat = 0;
  private next = 1;
  private mate = 2;
  private previous = 3;
  private costWeight = 1;
  private readonly groupCost: number[] = [];
  private readonly bombCost: number[] = [];
  /** 各手牌两个对手都没有同牌型更大牌的概率；各炸弹被下家、上家更大炸弹压住的概率。 */
  private readonly groupClear: number[] = [];
  private readonly bombNext: number[] = [];
  private readonly bombPrevious: number[] = [];
  private totalCost = 0;

  // 当前最好的一种出法。
  private bestScore = 0;
  private bestType = -1;
  private bestPower = 0;
  private bestSize = 0;
  private bestGroup = -1;
  private bestPartner = -1;
  private bestBomb = -1;
  private bestLeftA = -1;
  private bestLeftB = -1;
  /** 临时拼出的一手：打出后其余的牌重新分手，放在 bestMade；三带二另记对子。 */
  private bestIsMade = false;
  private bestPair = 0;
  private readonly bestMade: number[] = [];
  private readonly bestMadeBombs: number[] = [];
  private readonly made: number[] = [];
  private readonly madeBombs: number[] = [];
  private readonly loose = new Uint8Array(SLOTS);
  private readonly remains = new Uint8Array(SLOTS);

  /** 连续牌型各位置用哪一格的牌。 */
  private readonly slots: readonly number[];

  constructor(
    levelIndex: number,
    private readonly p: TacticalParameters = DEFAULT_PARAMETERS,
  ) {
    this.slots = runSlots(levelIndex);
  }

  /** 打完一局，返回自己一方的升级数：赢为 1–3，输为 −1 至 −3。 */
  run(hands: readonly RolloutHand[], start: PlayoutStart): number {
    this.load(hands, start);
    let { passes, turn } = start;
    let done = start.finished.length;
    let first = done > 0 ? start.finished[0] : -1;
    let second = done > 1 ? start.finished[1] : -1;
    for (let step = 0; step < MAX_STEPS; step += 1) {
      if (done >= 2 && (first ^ second) === 2) return first & 1 ? -3 : 3;
      if (done >= 3) break;
      this.decide(turn);
      if (this.bestType >= 0) {
        this.commit(turn);
        passes = 0;
        if (this.cards[turn] === 0) {
          if (done === 0) first = turn;
          else if (done === 1) second = turn;
          done += 1;
          if (done >= 3) break;
        }
      } else {
        passes += 1;
        const active = 4 - done - (this.cards[this.holder] > 0 ? 1 : 0);
        if (passes >= active) {
          this.type = -1;
          passes = 0;
          turn = this.holder;
          if (this.cards[turn] === 0) turn ^= 2;
          while (this.cards[turn] === 0) turn = (turn + 1) & 3;
          continue;
        }
      }
      do turn = (turn + 1) & 3;
      while (this.cards[turn] === 0);
    }
    // 头游的对家若还有牌，就是末游。
    const gain = this.cards[first ^ 2] > 0 ? 1 : 2;
    return first & 1 ? -gain : gain;
  }

  /** 轮到出牌的人会怎么走。 */
  firstMove(hands: readonly RolloutHand[], start: PlayoutStart): RolloutMove {
    this.load(hands, start);
    this.decide(start.turn);
    return { type: this.bestType, power: this.bestPower };
  }

  private load(hands: readonly RolloutHand[], start: PlayoutStart): void {
    for (let seat = 0; seat < 4; seat += 1) {
      copyInto(this.groups[seat], hands[seat].groups);
      copyInto(this.bombs[seat], hands[seat].bombs);
      this.cards[seat] = hands[seat].cards;
      this.counts[seat].set(hands[seat].counts);
      this.wilds[seat] = hands[seat].wilds;
    }
    const { current } = start;
    this.type = current ? TYPE_CODE[current.type] : -1;
    this.power = !current
      ? 0
      : this.type === BOMB
        ? bombPowerOf(current)
        : current.strength;
    this.size = current ? current.size : 0;
    this.holder = start.holder;
  }

  /** 选出 seat 的一步，写入 best*；bestType 为 -1 表示过牌。 */
  private decide(seat: number): void {
    this.bestType = -1;
    this.bestScore = Number.NEGATIVE_INFINITY;
    const leading = this.type < 0;
    if (this.finishes(seat)) return;
    // 没有任何出法时不必估算。
    if (!leading && !this.canAnswer(seat)) return;
    this.look(seat);
    if (leading) this.offerLeads();
    else {
      this.bestScore = this.scorePass();
      const mine = this.holder === this.mate;
      if (this.type < BOMB && !this.offerFollows()) this.offerMade();
      // 队友持牌时不用炸弹抢；能就此走完的情况已在前面处理。
      if (!mine) this.offerBombs(this.type === BOMB ? this.power : 0);
    }
  }

  /** 粗查有没有可能压住桌面的牌；宁可多查，不能漏掉 offerFollows 会列出的出法。 */
  private canAnswer(seat: number): boolean {
    const { type, power } = this;
    const bombs = this.bombs[seat];
    if (this.holder !== (seat ^ 2) && bombs.length > 0)
      if (type < BOMB || bombs[bombs.length - 1] > power) return true;
    if (type === BOMB) return false;
    if (type <= TRIPLE) {
      const counts = this.counts[seat];
      for (let slot = power + 1; slot <= TOP; slot += 1)
        if (counts[slot] > type) return true;
    }
    // 逢人配补成的一手，张数表上看不出来，要看分好的手。
    const groups = this.groups[seat];
    for (let index = 0; index < groups.length; index += 1) {
      const from = groupType(groups[index]);
      if (
        type >= FULL
          ? from !== type && (type !== FULL || from !== TRIPLE)
          : from > FULL
      )
        continue;
      if (groupStrength(groups[index]) > power || groups[index] >> 10 > power)
        return true;
    }
    if (type <= TRIPLE) return false;
    return this.cards[seat] >= this.size && this.canMake(seat);
  }

  /** 没有现成的三带二或连续牌型时，零散的牌能不能拼出一手更大的。 */
  private canMake(seat: number): boolean {
    const { loose, type, power } = this;
    this.gather(seat);
    if (type === FULL) {
      for (let slot = power + 1; slot <= LEVEL; slot += 1)
        if (loose[slot] >= 3 && this.pairFor(slot) > 0) return true;
      return false;
    }
    for (let high = power + 1; high <= 14; high += 1)
      if (this.runReady(high)) return true;
    return false;
  }

  /** 可以拆来用的牌：各手普通牌加普通炸弹；同花顺和四王不动。 */
  private gather(seat: number): void {
    looseCards(this.groups[seat], this.slots, this.loose);
    for (const bomb of this.bombs[seat])
      if (bomb >> 5 !== 55 && bomb >> 5 !== 100)
        this.loose[bomb & 31] += bombSize(bomb);
  }

  private runReady(high: number): boolean {
    const each = RUN_EACH[this.type];
    for (
      let value = high - RUN_LENGTH[this.type] + 1;
      value <= high;
      value += 1
    )
      if (this.loose[this.slots[value]] < each) return false;
    return true;
  }

  /** 配三张的对子：先用最小的现成对子，再拆三张；没有则为 0。 */
  private pairFor(triple: number): number {
    let spare = 0;
    for (let slot = 2; slot <= TOP; slot += 1) {
      if (slot === triple) continue;
      if (this.loose[slot] === 2) return slot;
      if (spare === 0 && this.loose[slot] > 2) spare = slot;
    }
    return spare;
  }

  /** 能一手走完就走完。 */
  private finishes(seat: number): boolean {
    const groups = this.groups[seat];
    const bombs = this.bombs[seat];
    if (groups.length + bombs.length !== 1)
      return this.wilds[seat] > 0 && this.cards[seat] <= 6
        ? this.finishesWithWild(seat)
        : false;
    if (groups.length === 1) {
      const type = groupType(groups[0]);
      const strength = groupStrength(groups[0]);
      if (this.type >= 0 && (type !== this.type || strength <= this.power))
        return false;
      this.keep(0, type, strength, TYPE_SIZE[type], 0, -1, -1, -1, -1);
      return true;
    }
    if (this.type === BOMB && bombs[0] <= this.power) return false;
    this.keep(0, BOMB, bombs[0], bombSize(bombs[0]), -1, -1, 0, -1, -1);
    return true;
  }

  /** 逢人配把剩下的牌补成一手，一次走完。 */
  private finishesWithWild(seat: number): boolean {
    const counts = this.counts[seat];
    const size = this.cards[seat];
    const wilds = this.wilds[seat];
    // 除逢人配外最小、最大的一格，共几种点数，同点最多几张。
    let low = 0;
    let high = 0;
    let kinds = 0;
    let most = 0;
    for (let slot = 2; slot <= TOP; slot += 1) {
      const count = counts[slot] - (slot === LEVEL ? wilds : 0);
      if (count === 0) continue;
      if (low === 0) low = slot;
      high = slot;
      kinds += 1;
      if (count > most) most = count;
    }
    if (kinds === 0 || high > LEVEL) return false;
    if (kinds === 1)
      return this.finishAs(
        size < 4 ? size - 1 : BOMB,
        size < 4 ? high : bombPower("normal-bomb", size, high),
        size,
      );
    if (size === 5 && kinds === 2 && most <= 3) {
      const highCount = counts[high] - (high === LEVEL ? wilds : 0);
      const lowCount = size - wilds - highCount;
      return this.finishAs(FULL, lowCount <= 2 ? high : low, size);
    }
    const type =
      most === 1 && size === 5
        ? STRAIGHT
        : size === 6
          ? kinds === 2
            ? PLATE
            : PAIR_RUN
          : -1;
    if (type < 0 || most > RUN_EACH[type]) return false;
    for (let top = 14; top >= RUN_LENGTH[type]; top -= 1) {
      let missing = 0;
      for (let value = top - RUN_LENGTH[type] + 1; value <= top; value += 1) {
        const slot = this.slots[value];
        const count = counts[slot] - (slot === LEVEL ? wilds : 0);
        missing += RUN_EACH[type] - count;
      }
      if (missing === wilds) return this.finishAs(type, top, size);
    }
    return false;
  }

  private finishAs(type: number, power: number, size: number): boolean {
    if (this.type >= 0) {
      if (type !== this.type && type !== BOMB) return false;
      if (type === this.type && power <= this.power) return false;
    }
    this.keep(0, type, power, size, -1, -1, -1, -1, -1);
    return true;
  }

  private commit(seat: number): void {
    const groups = this.groups[seat];
    const { bestGroup, bestPartner, bestBomb } = this;
    this.type = this.bestType;
    this.power = this.bestPower;
    this.size = this.bestSize;
    this.holder = seat;
    this.cards[seat] -= this.bestSize;
    if (this.cards[seat] === 0) {
      this.counts[seat].fill(0);
      this.wilds[seat] = 0;
      groups.length = this.bombs[seat].length = 0;
      return;
    }
    this.spend(seat);
    if (this.bestIsMade) {
      copyInto(groups, this.bestMade);
      copyInto(this.bombs[seat], this.bestMadeBombs);
      return;
    }
    if (bestPartner > bestGroup) groups.splice(bestPartner, 1);
    if (bestGroup >= 0) groups.splice(bestGroup, 1);
    if (bestPartner >= 0 && bestPartner < bestGroup)
      groups.splice(bestPartner, 1);
    if (bestBomb >= 0) this.bombs[seat].splice(bestBomb, 1);
    if (this.bestLeftA >= 0) groups.push(this.bestLeftA);
    if (this.bestLeftB >= 0) groups.push(this.bestLeftB);
  }

  /** 从手牌张数里扣掉打出的牌；自然牌不够的部分由逢人配补，记在级牌上。 */
  private spend(seat: number): void {
    const { bestType: type, bestPower: power, bestSize: size } = this;
    if (type <= TRIPLE) return this.take(seat, power, size);
    if (type === FULL) {
      this.take(seat, power, 3);
      const from = this.bestIsMade
        ? this.bestPair
        : this.bestPartner >= 0
          ? groupStrength(this.groups[seat][this.bestPartner])
          : this.groups[seat][this.bestGroup] >> 10;
      return this.take(seat, from, 2);
    }
    if (type < BOMB) {
      const length = RUN_LENGTH[type];
      for (let value = power - length + 1; value <= power; value += 1)
        this.take(seat, this.slots[value], RUN_EACH[type]);
      return;
    }
    const tier = power >> 5;
    const strength = power & 31;
    if (tier === 100) {
      this.take(seat, 16, 2);
      this.take(seat, 17, 2);
    } else if (tier === 55)
      for (let value = strength - 4; value <= strength; value += 1)
        this.take(seat, this.slots[value], 1);
    else this.take(seat, strength, size);
  }

  private take(seat: number, strength: number, count: number): void {
    const counts = this.counts[seat];
    const natural = Math.min(counts[strength], count);
    counts[strength] -= natural;
    const wild = Math.min(counts[LEVEL], count - natural);
    counts[LEVEL] -= wild;
    this.wilds[seat] = Math.min(this.wilds[seat] - wild, counts[LEVEL]);
  }

  /** 从 seat 的角度估算：未见牌、各家压得住的概率、自己各手牌的代价。 */
  private look(seat: number): void {
    const { unseen, counts, cards, p } = this;
    this.seat = seat;
    this.next = (seat + 1) & 3;
    this.mate = seat ^ 2;
    this.previous = (seat + 3) & 3;
    let total = 0;
    for (let slot = 2; slot <= TOP; slot += 1) {
      let sum = 0;
      for (let other = 1; other < 4; other += 1)
        sum += counts[(seat + other) & 3][slot];
      unseen[slot] = sum > MOST_COPIES ? MOST_COPIES : sum;
      total += sum;
    }
    for (let other = 1; other < 4; other += 1) {
      const target = (seat + other) & 3;
      const held = cards[target];
      const step =
        total > 0
          ? Math.min(SHARE_STEPS, Math.round((held / total) * SHARE_STEPS))
          : 0;
      this.shares[target] = step;
      for (let need = 1; need <= 3; need += 1) {
        const clear = this.clear[need * 4 + target];
        let none = 1;
        clear[TOP] = 1;
        for (let slot = TOP; slot > 2; slot -= 1) {
          if (held >= need) none *= 1 - HELD[heldAt(need, unseen[slot]) + step];
          clear[slot - 1] = none;
        }
      }
      let none = 1;
      if (held >= 4) {
        for (let slot = 2; slot <= LEVEL; slot += 1)
          none *= 1 - HELD[heldAt(4, unseen[slot]) + step];
        this.flushFree[target] = this.noFlush(held, step);
        none *= this.flushFree[target];
      } else this.flushFree[target] = 1;
      this.bombChance[target] = 1 - none;
    }
    const near = Math.max(
      cards[this.next] > 0 ? this.nearness(cards[this.next]) : 0,
      cards[this.previous] > 0 ? this.nearness(cards[this.previous]) : 0,
    );
    this.costWeight = 1 - Math.min(1, p.urgency) * near;
    const groups = this.groups[seat];
    const bombs = this.bombs[seat];
    this.totalCost = 0;
    for (let index = 0; index < groups.length; index += 1) {
      const clear = this.control(
        groupType(groups[index]),
        groupStrength(groups[index]),
      );
      this.groupClear[index] = clear;
      this.totalCost += this.groupCost[index] = this.costOf(
        groups[index],
        clear,
      );
    }
    for (let index = 0; index < bombs.length; index += 1) {
      this.bombNext[index] = this.bombOver(this.next, BOMB, bombs[index]);
      this.bombPrevious[index] = this.bombOver(
        this.previous,
        BOMB,
        bombs[index],
      );
      this.totalCost += this.bombCost[index] = this.costOfBomb(bombs[index]);
    }
  }

  private nearness(cards: number): number {
    const { nearCards } = this.p;
    const gap = nearCards > cards ? (nearCards - cards) / nearCards : 0;
    return gap * gap;
  }

  /** 某家没有同牌型更大牌的概率。 */
  private clearOf(target: number, type: number, strength: number): number {
    if (type === BOMB) return 1;
    if (this.cards[target] < TYPE_SIZE[type]) return 1;
    if (type <= FULL)
      return this.clear[(type === FULL ? 3 : type + 1) * 4 + target][strength];
    const length = RUN_LENGTH[type];
    const step = this.shares[target];
    const each = RUN_EACH[type];
    let none = 1;
    for (let high = strength + 1; high <= 14; high += 1) {
      let all = 1;
      for (let value = high - length + 1; value <= high && all > 0; value += 1)
        all *= HELD[heldAt(each, this.unseen[this.slots[value]]) + step];
      none *= 1 - all;
    }
    return none;
  }

  /** 某家有能压住它的炸弹的概率。 */
  private bombOver(target: number, type: number, power: number): number {
    if (type !== BOMB || this.bombChance[target] === 0)
      return this.bombChance[target];
    const tier = power >> 5;
    const strength = power & 31;
    if (tier === 100) return 0;
    const step = this.shares[target];
    const size = tier === 55 ? 6 : tier / 10;
    let none = 1;
    for (let slot = 2; slot <= LEVEL; slot += 1) {
      const need = tier === 55 || slot > strength ? size : size + 1;
      if (need <= MOST_NEED)
        none *= 1 - HELD[heldAt(need, this.unseen[slot]) + step];
    }
    if (tier <= 50) none *= this.flushFree[target];
    return 1 - none;
  }

  /** 某家没有同花顺的概率：各条按独立估计，未见牌连不成五张时为 1。 */
  private noFlush(held: number, step: number): number {
    if (held < 5) return 1;
    const { unseen, slots, suited } = this;
    for (let value = 1; value <= 14; value += 1)
      suited[value] = SUITED[unseen[slots[value]] * (SHARE_STEPS + 1) + step];
    let none = 1;
    for (let high = 5; high <= 14; high += 1) {
      const one =
        1 -
        suited[high] *
          suited[high - 1] *
          suited[high - 2] *
          suited[high - 3] *
          suited[high - 4];
      none *= one * one * one * one;
    }
    return none;
  }

  private control(type: number, strength: number): number {
    return (
      this.clearOf(this.next, type, strength) *
      this.clearOf(this.previous, type, strength)
    );
  }

  private costOf(group: number, clear: number): number {
    const { p } = this;
    const type = groupType(group);
    const strength = groupStrength(group);
    const held = p.controlValue * clear;
    const height = strength / 17;
    switch (type) {
      case SINGLE:
        return p.singleBase - held - p.rankRelief * height;
      case PAIR:
        return p.pairBase - held - p.groupRelief * height;
      case TRIPLE:
        return p.tripleBase - held - p.groupRelief * height;
      case FULL:
        return (
          p.tripleBase -
          held -
          p.groupRelief * height +
          (p.attachLoss * (group >> 10)) / 17
        );
      case STRAIGHT:
        return p.straightBase - held - p.runRelief * height;
      default:
        return p.runBase - held - p.runRelief * height;
    }
  }

  private costOfBomb(power: number): number {
    const { p } = this;
    const tier = power >> 5;
    if (tier === 100) return -p.fourJokerValue;
    const height = (p.bombRank * (power & 31)) / 17;
    return tier === 55
      ? -p.flushValue - height
      : -p.bombBase - p.bombSize * (tier / 10 - 4) - height;
  }

  private foeBeats(
    target: number,
    type: number,
    power: number,
    size: number,
    cardsAfter: number,
  ): number {
    const held = this.cards[target];
    if (held === 0) return 0;
    const { p } = this;
    const normal =
      (1 - this.clearOf(target, type, power)) * (held === size ? 1 : p.foeWill);
    const will = Math.min(
      1,
      p.bombWill + p.bombWillNear * this.nearness(cardsAfter),
    );
    return normal + (1 - normal) * this.bombOver(target, type, power) * will;
  }

  private leftClearA = 1;
  private leftClearB = 1;
  private routeOthers = 1;
  private routeWeakest = 1;
  private follow(sure: number): void {
    // 把握最小的一手留到最后出，不需要收回牌权。
    this.routeOthers *= Math.max(this.routeWeakest, sure);
    if (sure < this.routeWeakest) this.routeWeakest = sure;
  }

  /** 去掉打出的、补上拆剩的之后，一路走完的机会；结果在 routeOthers、routeWeakest。 */
  private route(
    after: number,
    group: number,
    partner: number,
    bomb: number,
    leftA: number,
    leftB: number,
  ): void {
    this.routeOthers = 1;
    this.routeWeakest = 1;
    if (after > ROUTE_CARDS) {
      this.routeOthers = 0;
      this.routeWeakest = 0;
      return;
    }
    const { p } = this;
    const will = Math.min(
      1,
      p.bombWill + p.bombWillNear * this.nearness(after),
    );
    // 普通牌型只怕炸弹，不分大小，共用一个系数。
    const quiet =
      (1 - this.bombChance[this.next] * will) *
      (1 - this.bombChance[this.previous] * will);
    const groups = this.groups[this.seat].length;
    const bombs = this.bombs[this.seat].length;
    for (let index = 0; index < groups; index += 1)
      if (index !== group && index !== partner)
        this.follow(this.groupClear[index] * quiet);
    for (let index = 0; index < bombs; index += 1)
      if (index !== bomb)
        this.follow(
          (1 - this.bombNext[index] * will) *
            (1 - this.bombPrevious[index] * will),
        );
    if (leftA >= 0) this.follow(this.leftClearA * quiet);
    if (leftB >= 0) this.follow(this.leftClearB * quiet);
  }

  /** 从零散的牌里拼一手去压：最小的两种，其余的牌重新分手后再打分。 */
  private offerMade(): void {
    const { type, power, size, loose, remains, made } = this;
    if (this.cards[this.seat] < size) return;
    if (type < FULL && !this.hasRun()) return;
    this.gather(this.seat);
    const last = type <= FULL ? LEVEL : 14;
    let offered = 0;
    for (let high = power + 1; high <= last && offered < 2; high += 1) {
      let pair = 0;
      if (type === FULL) {
        if (loose[high] < 3 || (pair = this.pairFor(high)) === 0) continue;
        remains.set(loose);
        remains[high] -= 3;
        remains[pair] -= 2;
      } else if (type < FULL) {
        if (loose[high] < size || loose[high] >= 4) continue;
        remains.set(loose);
        remains[high] -= size;
      } else {
        if (!this.runReady(high)) continue;
        remains.set(loose);
        for (let value = high - RUN_LENGTH[type] + 1; value <= high; value += 1)
          remains[this.slots[value]] -= RUN_EACH[type];
      }
      offered += 1;
      this.madeBombs.length = 0;
      for (const bomb of this.bombs[this.seat])
        if (bomb >> 5 === 55 || bomb >> 5 === 100) this.madeBombs.push(bomb);
      takeBombs(remains, this.madeBombs);
      this.madeBombs.sort((one, other) => one - other);
      regroup(remains, this.slots, made);
      this.offerRest(high, pair);
    }
  }

  private hasRun(): boolean {
    for (const group of this.groups[this.seat])
      if (groupType(group) > FULL) return true;
    return false;
  }

  private offerRest(power: number, pair: number): void {
    const { made, madeBombs, p, type, size, next, previous } = this;
    const after = this.cards[this.seat] - size;
    const far = after > ROUTE_CARDS;
    const will = Math.min(
      1,
      p.bombWill + p.bombWillNear * this.nearness(after),
    );
    const quiet =
      (1 - this.bombChance[next] * will) *
      (1 - this.bombChance[previous] * will);
    let cost = 0;
    this.routeOthers = this.routeWeakest = far ? 0 : 1;
    for (const group of made) {
      const clear = this.control(groupType(group), groupStrength(group));
      cost += this.costOf(group, clear);
      if (!far) this.follow(clear * quiet);
    }
    for (const bomb of madeBombs) {
      cost += this.costOfBomb(bomb);
      if (!far)
        this.follow(
          (1 - this.bombOver(next, BOMB, bomb) * will) *
            (1 - this.bombOver(previous, BOMB, bomb) * will),
        );
    }
    const score = this.rate(type, power, size, after, cost);
    if (score <= this.bestScore) return;
    this.keep(score, type, power, size, -1, -1, -1, -1, -1);
    this.bestIsMade = true;
    this.bestPair = pair;
    copyInto(this.bestMade, made);
    copyInto(this.bestMadeBombs, madeBombs);
  }

  private foeValue(cards: number): number {
    const { p } = this;
    return cards <= 0
      ? p.foeFinish
      : p.foeLead + p.foeNear * this.nearness(cards);
  }

  private mateValue(cards: number): number {
    const { p } = this;
    if (this.cards[this.mate] === 0) return 0;
    return cards <= 0
      ? p.mateFinish
      : p.mateLead + p.mateNear * this.nearness(cards);
  }

  private selfValue(after: number): number {
    const { p } = this;
    return (
      p.selfLead +
      p.selfNear * this.nearness(after) +
      p.selfFinish * this.routeOthers
    );
  }

  private lossTo(target: number, size: number): number {
    const left = this.cards[target] - size;
    return left <= 0
      ? this.p.foeFinish
      : this.p.contested * this.foeValue(left);
  }

  private burden(cost: number): number {
    return (cost < 0 ? cost * this.p.surplus : cost) * this.costWeight;
  }

  /** 给一种出法打分，比当前最好的更好就记下。 */
  private offer(
    type: number,
    power: number,
    size: number,
    group: number,
    partner: number,
    bomb: number,
    leftA: number,
    leftB: number,
  ): void {
    const after = this.cards[this.seat] - size;
    let cost = this.totalCost;
    if (group >= 0) cost -= this.groupCost[group];
    if (partner >= 0) cost -= this.groupCost[partner];
    if (bomb >= 0) cost -= this.bombCost[bomb];
    if (leftA >= 0) {
      this.leftClearA = this.control(groupType(leftA), groupStrength(leftA));
      cost += this.costOf(leftA, this.leftClearA);
    }
    if (leftB >= 0) {
      this.leftClearB = this.control(groupType(leftB), groupStrength(leftB));
      cost += this.costOf(leftB, this.leftClearB);
    }
    this.route(after, group, partner, bomb, leftA, leftB);
    const score = this.rate(type, power, size, after, cost);
    if (score > this.bestScore)
      this.keep(score, type, power, size, group, partner, bomb, leftA, leftB);
  }

  /** 出这手、剩余手牌代价为 cost 时的得分；须先算好 route。 */
  private rate(
    type: number,
    power: number,
    size: number,
    after: number,
    cost: number,
  ): number {
    const { p, cards, next, mate, previous } = this;
    const byNext = this.foeBeats(next, type, power, size, after);
    const byPrevious = this.foeBeats(previous, type, power, size, after);
    let mateTakes = 0;
    if (cards[mate] >= size)
      mateTakes =
        (1 - this.clearOf(mate, type, power)) *
        (cards[mate] === size ? 1 : p.mateOvertake);
    const open = 1 - byNext;
    const mine = open * (1 - mateTakes) * (1 - byPrevious);
    return (
      (this.sureWin(type, power) ? SURE_WIN : 0) -
      this.burden(cost) -
      this.waste(type, power, size, after) +
      mine * this.selfValue(after) +
      open * mateTakes * this.mateValue(cards[mate] - size) -
      byNext * this.lossTo(next, size) -
      open * (1 - mateTakes) * byPrevious * this.lossTo(previous, size)
    );
  }

  private keep(
    score: number,
    type: number,
    power: number,
    size: number,
    group: number,
    partner: number,
    bomb: number,
    leftA: number,
    leftB: number,
  ): void {
    this.bestScore = score;
    this.bestType = type;
    this.bestPower = power;
    this.bestSize = size;
    this.bestGroup = group;
    this.bestPartner = partner;
    this.bestBomb = bomb;
    this.bestLeftA = leftA;
    this.bestLeftB = leftB;
    this.bestIsMade = false;
  }

  private sureWin(type: number, power: number): boolean {
    if (this.routeOthers < CERTAIN) return false;
    const { cards, next, previous } = this;
    if (
      this.control(type, power) < 1 ||
      this.bombOver(next, type, power) > 0 ||
      this.bombOver(previous, type, power) > 0
    )
      return false;
    return (
      (cards[next] > 0 && cards[previous] > 0) ||
      this.routeWeakest >= CERTAIN ||
      cards[next] + cards[previous] <= 2
    );
  }

  private waste(
    type: number,
    power: number,
    size: number,
    after: number,
  ): number {
    const { p } = this;
    if (this.type >= 0)
      return this.holder === this.mate
        ? p.mateYield *
            (1 -
              this.foeBeats(
                this.next,
                this.type,
                this.power,
                this.size,
                this.cards[this.mate],
              ))
        : 0;
    const early = 1 - this.routeOthers;
    if (type === BOMB) return p.leadWaste * early;
    if (size <= 3) return p.leadWaste * this.control(type, power) * early;
    if (type === FULL) return 0;
    const high = Math.min(1, Math.max(0, (power - 9) / 4));
    const many = Math.min(1, Math.max(0, (after - 10) / 5));
    return p.runWaste * high * many * early;
  }

  private scorePass(): number {
    const { p, cards, next, mate, previous, holder, type, power, size } = this;
    const base = -this.burden(this.totalCost);
    if (holder === mate) {
      const byNext = this.foeBeats(next, type, power, size, cards[mate]);
      let kept: number;
      if (cards[mate] === 0) {
        this.route(cards[this.seat], -1, -1, -1, -1, -1);
        kept = this.selfValue(cards[this.seat]);
      } else kept = this.mateValue(cards[mate]);
      return base + (1 - byNext) * kept - byNext * this.lossTo(next, size);
    }
    const leader =
      cards[holder] > 0 ? holder : holder === next ? previous : next;
    const mateHelps =
      holder === previous && cards[mate] > 0
        ? (1 - this.clearOf(mate, type, power)) * p.mateWill
        : 0;
    return (
      base +
      mateHelps * this.mateValue(cards[mate] - size) -
      (1 - mateHelps) * this.foeValue(cards[leader])
    );
  }

  private offerLeads(): void {
    const groups = this.groups[this.seat];
    for (let index = 0; index < groups.length; index += 1) {
      const type = groupType(groups[index]);
      const strength = groupStrength(groups[index]);
      this.offer(type, strength, TYPE_SIZE[type], index, -1, -1, -1, -1);
      if (type === TRIPLE) this.offerFull(index, strength);
    }
    this.offerBombs(0);
  }

  private offerBombs(above: number): void {
    const bombs = this.bombs[this.seat];
    for (let index = 0; index < bombs.length; index += 1)
      if (bombs[index] > above)
        this.offer(
          BOMB,
          bombs[index],
          bombSize(bombs[index]),
          -1,
          -1,
          index,
          -1,
          -1,
        );
  }

  /** 跟普通牌：现成的同类牌，以及从对子、三张、三带二、四张炸弹里拆；返回是否不必再临时拼牌。 */
  private offerFollows(): boolean {
    let found = false;
    const groups = this.groups[this.seat];
    const { type, power, size } = this;
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      const from = groupType(group);
      const value = groupStrength(group);
      if (from === type) {
        if (value > power) {
          found = true;
          this.offer(type, value, size, index, -1, -1, -1, -1);
        }
        if (type !== FULL) continue;
      }
      if (type > FULL || from > FULL) continue;
      const pair = group >> 10;
      if (type === SINGLE) {
        if (value > power) {
          if (from === PAIR)
            this.offer(
              type,
              value,
              1,
              index,
              -1,
              -1,
              encode(SINGLE, value),
              -1,
            );
          else if (from === TRIPLE)
            this.offer(type, value, 1, index, -1, -1, encode(PAIR, value), -1);
          else
            this.offer(
              type,
              value,
              1,
              index,
              -1,
              -1,
              encode(PAIR, value),
              encode(PAIR, pair),
            );
        }
        if (from === FULL && pair > power)
          this.offer(
            type,
            pair,
            1,
            index,
            -1,
            -1,
            encode(TRIPLE, value),
            encode(SINGLE, pair),
          );
      } else if (type === PAIR) {
        if (value > power) {
          if (from === SINGLE) {
            const twin = this.twinOf(index);
            if (twin < 0) continue;
            found = true;
            this.offer(type, value, 2, index, twin, -1, -1, -1);
          } else if (from === TRIPLE)
            this.offer(
              type,
              value,
              2,
              index,
              -1,
              -1,
              encode(SINGLE, value),
              -1,
            );
          else if (from === FULL)
            this.offer(
              type,
              value,
              2,
              index,
              -1,
              -1,
              encode(SINGLE, value),
              encode(PAIR, pair),
            );
        }
        if (from === FULL && pair > power)
          this.offer(type, pair, 2, index, -1, -1, encode(TRIPLE, value), -1);
      } else if (type === TRIPLE) {
        if (from === FULL && value > power)
          this.offer(type, value, 3, index, -1, -1, encode(PAIR, pair), -1);
      } else if (from === TRIPLE && value > power) this.offerFull(index, value);
    }
    if (type <= TRIPLE) this.offerFromBombs(type, power);
    return found;
  }

  /** 分手时拆成两张单张的王或级牌，也能合成对子打；返回后面同样大小的那张单张。 */
  private twinOf(single: number): number {
    const groups = this.groups[this.seat];
    for (let index = single + 1; index < groups.length; index += 1)
      if (groups[index] === groups[single]) return index;
    return -1;
  }

  /** 单独的三张配上最小的对子。 */
  private offerFull(triple: number, strength: number): void {
    const groups = this.groups[this.seat];
    let pair = -1;
    for (let index = 0; index < groups.length; index += 1)
      if (
        groupType(groups[index]) === PAIR &&
        (pair < 0 || groupStrength(groups[index]) < groupStrength(groups[pair]))
      )
        pair = index;
    if (pair >= 0) this.offer(FULL, strength, 5, triple, pair, -1, -1, -1);
  }

  /** 拆四张的炸弹去跟单张、对子、三张。 */
  private offerFromBombs(type: number, power: number): void {
    const bombs = this.bombs[this.seat];
    for (let index = 0; index < bombs.length; index += 1) {
      const strength = bombs[index] & 31;
      if (bombs[index] >> 5 !== 40 || strength <= power) continue;
      this.offer(
        type,
        strength,
        type + 1,
        -1,
        -1,
        index,
        encode(2 - type, strength),
        -1,
      );
    }
  }
}

function copyInto(target: number[], source: readonly number[]): void {
  target.length = source.length;
  for (let index = 0; index < source.length; index += 1)
    target[index] = source[index];
}

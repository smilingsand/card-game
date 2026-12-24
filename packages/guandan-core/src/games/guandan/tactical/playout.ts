// Shared Guandan core source.
/**
 * 快速推演：四家的手牌都已分好手，按简单、稳定的打法把一局打完。
 *
 * 只在“假设的牌”上运行，不接触真实牌局。座位用相对编号：0 自己、1 下家、2 对家、
 * 3 上家，所以 `seat ^ 2` 是队友。每家的打法只看自己的牌、桌面和各家张数。
 */
import type { PatternType } from "../patterns";
import type { PlanGroup } from "./hand-planner";
import type { Play } from "./public-memory";

export const SINGLE = 0;
export const PAIR = 1;
export const TRIPLE = 2;
export const FULL = 3;
export const BOMB = 7;
export const TYPE_CODE: Readonly<Record<PatternType, number>> = {
  single: SINGLE,
  pair: PAIR,
  triple: TRIPLE,
  "three-with-pair": FULL,
  "three-consecutive-pairs": 4,
  "steel-plate": 5,
  straight: 6,
  "normal-bomb": BOMB,
  "straight-flush": BOMB,
  "four-jokers": BOMB,
};
export const TYPE_SIZE = [1, 2, 3, 5, 6, 6, 5];

/**
 * 简化打法的全部数值。由 frontend/scripts/playout-tune.ts 调出：用分叉牌谱，
 * 使推演结果最能预测“候选之间的真实差别”。
 */
export interface PlayoutPolicy {
  /** 领牌偏好（单、对、三、三带二、连对、钢板、顺子）：越小越先出。 */
  readonly leadBias: readonly number[];
  readonly leadNoise: number;
  /** 对手正好剩这么多张时，领这种牌型的扣分：单张（随牌力减少）/ 其他。 */
  readonly leadFeedSingle: number;
  readonly leadFeedOther: number;
  /** 牌型比对手剩牌还长、对手压不了时的加分；队友正好能走时的加分。 */
  readonly leadLong: number;
  readonly leadMate: number;
  /** 各牌型多大才算“多半收得回牌权”。 */
  readonly control: readonly number[];
  /** 弱牌不超过这么多手（有炸弹时多一手）就先出最强的牌。 */
  readonly finishWeak: number;
  /** 队友持牌：剩牌不超过它就让路；桌面牌力到它就不接；自己接牌的上限；接长牌型的概率。 */
  readonly mateFew: number;
  readonly mateStrength: number;
  readonly mateValue: number;
  readonly mateLong: number;
  /** 对手持牌：对手剩牌、自己手数到这个程度就用大牌压；否则按概率。 */
  readonly pressCards: number;
  readonly pressGroups: number;
  readonly pressStrength: number;
  readonly pressChance: number;
  /** 用炸弹的概率：对手剩牌紧急 / 较近 / 自己手数少 / 平时，及前两档的界线。 */
  readonly bombUrgent: number;
  readonly bombNear: number;
  readonly bombFew: number;
  readonly bombIdle: number;
  readonly urgentCards: number;
  readonly nearCards: number;
  /** 拆牌跟：较近时、平时的概率，以及拆对子当单张出的最低牌力。 */
  readonly splitNear: number;
  readonly splitIdle: number;
  readonly splitSingle: number;
}

export const PLAYOUT_POLICY: PlayoutPolicy = {
  leadBias: [1.5, -3, 0.5, -2, -2.5, -4.5, -2],
  leadNoise: 1.5,
  leadFeedSingle: 40,
  leadFeedOther: 8,
  leadLong: 7,
  leadMate: 20,
  control: [15, 13.25, 12.25, 14.5, 14, 10, 13.5],
  finishWeak: -0.5,
  mateFew: 2.5,
  mateStrength: 11,
  mateValue: 13,
  mateLong: 0.2,
  pressCards: 13.5,
  pressGroups: 6.5,
  pressStrength: 13,
  pressChance: 1,
  bombUrgent: 0.95,
  bombNear: 0.55,
  bombFew: 0.7,
  bombIdle: 0.08,
  urgentCards: 5,
  nearCards: 11.5,
  splitNear: 0.7,
  splitIdle: 0.5,
  splitSingle: 12,
};

/** 普通手牌：类型 * 32 + 比较值，三带二另记所带对子的比较值。 */
export const encode = (type: number, strength: number, pair = 0) =>
  pair * 1024 + type * 32 + strength;
export const groupType = (group: number) => (group >> 5) & 31;
export const groupStrength = (group: number) => group & 31;

/** 炸弹的可比较大小；同花顺介于五张和六张之间。 */
export const bombPower = (type: PatternType, size: number, strength: number) =>
  (type === "four-jokers" ? 100 : type === "straight-flush" ? 55 : size * 10) *
    32 +
  strength;
export const bombSize = (power: number) => {
  const tier = power >> 5;
  return tier === 100 ? 4 : tier === 55 ? 5 : tier / 10;
};

export const bombPowerOf = (play: Play) =>
  bombPower(play.type, play.size, play.strength);
/** 炸弹分档：四张、五张、同花顺、六张、更多、四王。 */
export const bombTierOf = (power: number) => {
  const tier = power >> 5;
  return tier === 100
    ? 5
    : tier === 55
      ? 2
      : tier <= 50
        ? tier / 10 - 4
        : tier === 60
          ? 3
          : 4;
};

/** 一家的手牌：分好的各手牌与炸弹（从小到大）。 */
export interface SplitHand {
  readonly groups: readonly number[];
  readonly bombs: readonly number[];
  readonly cards: number;
}

export function splitHand(
  plan: readonly PlanGroup[],
  strengthOfRank: (rank: number) => number,
): SplitHand {
  const groups: number[] = [];
  const bombs: number[] = [];
  let cards = 0;
  for (const group of plan) {
    cards += group.size;
    const type = TYPE_CODE[group.type];
    if (type === BOMB)
      bombs.push(bombPower(group.type, group.size, group.strength));
    else
      groups.push(
        encode(
          type,
          group.strength,
          type === FULL ? pairStrength(group, strengthOfRank) : 0,
        ),
      );
  }
  groups.sort((left, right) => (left & 1023) - (right & 1023));
  bombs.sort((left, right) => left - right);
  return { groups, bombs, cards };
}

function pairStrength(
  group: PlanGroup,
  strengthOfRank: (rank: number) => number,
): number {
  for (const rank of group.ranks) {
    const strength = strengthOfRank(rank);
    if (strength !== group.strength) return strength;
  }
  return 15;
}

/** 可重复的伪随机数；种子来自公开局面和自己的手牌。 */
export class Dice {
  private state: number;
  constructor(seed: number) {
    this.state = seed | 0 || 0x9e3779b9;
  }
  next(): number {
    let value = this.state;
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    this.state = value;
    return (value >>> 0) / 4294967296;
  }
}

export interface PlayoutStart {
  /** 桌面当前最大的牌与出牌人；没有则表示 turn 领牌。 */
  readonly current?: Play;
  readonly holder: number;
  readonly passes: number;
  readonly turn: number;
  /** 已走完的座位，按名次。 */
  readonly finished: readonly number[];
}

export class Playout {
  private readonly groups: number[][] = [[], [], [], []];
  private readonly bombs: number[][] = [[], [], [], []];
  private readonly cards = [0, 0, 0, 0];
  private type = -1;
  private strength = 0;
  private holder = 0;

  constructor(private readonly policy: PlayoutPolicy = PLAYOUT_POLICY) {}

  /** 打完一局，返回自己一方的升级数：赢为 1–3，输为 −1 至 −3。 */
  run(hands: readonly SplitHand[], start: PlayoutStart, dice: Dice): number {
    for (let seat = 0; seat < 4; seat += 1) {
      copyInto(this.groups[seat], hands[seat].groups);
      copyInto(this.bombs[seat], hands[seat].bombs);
      this.cards[seat] = hands[seat].cards;
    }
    const { current } = start;
    this.type = current ? TYPE_CODE[current.type] : -1;
    this.strength = !current
      ? 0
      : this.type === BOMB
        ? bombPowerOf(current)
        : current.strength;
    this.holder = start.holder;
    let passes = start.passes;
    let turn = start.turn;
    let done = start.finished.length;
    let first = done > 0 ? start.finished[0] : -1;
    let second = done > 1 ? start.finished[1] : -1;
    // 起手牌可能恰好让某家走完，因此先检查再行动。
    for (let step = 0; step < 400; step += 1) {
      if (done >= 2 && (first ^ second) === 2) return first & 1 ? -3 : 3;
      if (done >= 3) break;
      if (this.type < 0) {
        this.lead(turn, dice);
        this.holder = turn;
        passes = 0;
      } else if (this.follow(turn, dice)) {
        this.holder = turn;
        passes = 0;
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
      if (this.holder === turn && this.cards[turn] === 0) {
        if (done === 0) first = turn;
        else if (done === 1) second = turn;
        done += 1;
        if (done >= 3) break;
      }
      do turn = (turn + 1) & 3;
      while (this.cards[turn] === 0);
    }
    // 头游的对家若还有牌，就是末游。
    const gain = this.cards[first ^ 2] > 0 ? 1 : 2;
    return first & 1 ? -gain : gain;
  }

  private nearestFoe(seat: number): number {
    const left = this.cards[(seat + 1) & 3] || 99;
    const right = this.cards[(seat + 3) & 3] || 99;
    return left < right ? left : right;
  }

  /** 与“多半收得回牌权”的门槛相比高出多少；负数表示弱牌。 */
  private margin(group: number): number {
    return groupStrength(group) - this.policy.control[groupType(group)];
  }

  private playGroup(seat: number, index: number): void {
    const group = this.groups[seat][index];
    this.groups[seat].splice(index, 1);
    this.type = groupType(group);
    this.strength = groupStrength(group);
    this.cards[seat] -= TYPE_SIZE[this.type];
  }

  private playBomb(seat: number, index: number): void {
    const power = this.bombs[seat][index];
    this.bombs[seat].splice(index, 1);
    this.type = BOMB;
    this.strength = power;
    this.cards[seat] -= bombSize(power);
  }

  private lead(seat: number, dice: Dice): void {
    const groups = this.groups[seat];
    const bombs = this.bombs[seat];
    if (groups.length === 0) return this.playBomb(seat, 0);
    if (groups.length === 1) return this.playGroup(seat, 0);
    const p = this.policy;
    const foe = this.nearestFoe(seat);
    const mate = this.cards[seat ^ 2];
    // 只剩一手弱牌时，先出收得回来的大牌，最后走弱牌。
    let weak = 0;
    let strongest = 0;
    let strongestAt = 0;
    for (let index = 0; index < groups.length; index += 1) {
      const margin = this.margin(groups[index]);
      if (margin < 0) weak += 1;
      if (index === 0 || margin > strongest) {
        strongest = margin;
        strongestAt = index;
      }
    }
    if (weak <= p.finishWeak + Math.min(1, bombs.length) && strongest >= 0)
      return this.playGroup(seat, strongestAt);
    let best = Infinity;
    let choice = 0;
    for (let index = 0; index < groups.length; index += 1) {
      const type = groupType(groups[index]);
      const strength = groupStrength(groups[index]);
      const size = TYPE_SIZE[type];
      let score =
        strength + p.leadBias[type] + dice.next() * p.leadNoise;
      if (size === foe)
        score +=
          type === SINGLE
            ? Math.max(0, p.leadFeedSingle - 2 * strength)
            : p.leadFeedOther;
      else if (size > foe) score -= p.leadLong;
      if (mate === size && foe > size) score -= p.leadMate;
      if (score < best) {
        best = score;
        choice = index;
      }
    }
    this.playGroup(seat, choice);
  }

  /** 跟牌；不跟返回 false。 */
  private follow(seat: number, dice: Dice): boolean {
    const groups = this.groups[seat];
    const bombs = this.bombs[seat];
    const { type, strength, holder, policy: p } = this;
    const size = type === BOMB ? 0 : TYPE_SIZE[type];
    // 同牌型最小的更大牌（各手牌已按类型、大小排好）。
    let found = -1;
    if (type !== BOMB)
      for (let index = 0; index < groups.length; index += 1) {
        const group = groups[index];
        if (groupType(group) === type && groupStrength(group) > strength) {
          found = index;
          break;
        }
      }
    if (found >= 0 && this.cards[seat] === size) {
      this.playGroup(seat, found);
      return true;
    }
    if (holder === (seat ^ 2)) {
      if (this.cards[holder] === 0 || this.cards[holder] <= p.mateFew)
        return false;
      if (found < 0 || strength >= p.mateStrength) return false;
      const value = groupStrength(groups[found]);
      if (value > p.mateValue || (type > FULL && dice.next() >= p.mateLong))
        return false;
      this.playGroup(seat, found);
      return true;
    }
    const foeCards = this.cards[holder];
    const danger =
      foeCards === 0
        ? this.cards[holder ^ 2] || 99
        : Math.min(foeCards, this.cards[holder ^ 2] + 4 || 99);
    if (found >= 0) {
      const margin = this.margin(groups[found]);
      if (
        margin < 0 ||
        danger <= p.pressCards ||
        groups.length <= p.pressGroups ||
        strength >= p.pressStrength ||
        dice.next() < p.pressChance
      ) {
        this.playGroup(seat, found);
        return true;
      }
    } else if (type !== BOMB && this.split(seat, danger, dice)) return true;
    for (let index = 0; index < bombs.length; index += 1) {
      if (type === BOMB && bombs[index] <= strength) continue;
      const rest = groups.length;
      const will =
        rest <= 1
          ? 1
          : danger <= p.urgentCards
            ? p.bombUrgent
            : danger <= p.nearCards
              ? p.bombNear
              : rest <= bombs.length + 2
                ? p.bombFew
                : p.bombIdle;
      if (dice.next() >= will) return false;
      this.playBomb(seat, index);
      return true;
    }
    return false;
  }

  /** 没有现成的牌时，拆对子、三张或三带二来跟；越危险越愿意拆。 */
  private split(seat: number, danger: number, dice: Dice): boolean {
    const { type, strength } = this;
    if (type > FULL) return false;
    const groups = this.groups[seat];
    const p = this.policy;
    const will =
      danger <= p.urgentCards + 1
        ? 1
        : danger <= p.nearCards + 2
          ? p.splitNear
          : p.splitIdle;
    if (dice.next() >= will) return false;
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      const value = groupStrength(group);
      const from = groupType(group);
      if (value <= strength) continue;
      if (type === SINGLE) {
        if ((from !== PAIR && from !== TRIPLE) || value < p.splitSingle)
          continue;
        groups.splice(index, 1);
        insert(groups, encode(from - 1, value));
      } else if (type === PAIR) {
        if (from !== TRIPLE && !(from === FULL && danger <= 8)) continue;
        groups.splice(index, 1);
        insert(groups, encode(SINGLE, value));
        if (from === FULL) insert(groups, encode(PAIR, group >> 10));
      } else if (type === TRIPLE) {
        if (from !== FULL) continue;
        groups.splice(index, 1);
        insert(groups, encode(PAIR, group >> 10));
      } else {
        if (from !== TRIPLE) continue;
        const pair = groups.findIndex((item) => groupType(item) === PAIR);
        if (pair < 0) return false;
        groups.splice(Math.max(index, pair), 1);
        groups.splice(Math.min(index, pair), 1);
      }
      this.type = type;
      this.strength = value;
      this.cards[seat] -= TYPE_SIZE[type];
      return true;
    }
    return false;
  }
}

function copyInto(target: number[], source: readonly number[]): void {
  target.length = source.length;
  for (let index = 0; index < source.length; index += 1)
    target[index] = source[index];
}

/** 按类型、大小插入，保持“第一个够大的就是最小的”。 */
function insert(groups: number[], group: number): void {
  let index = 0;
  while (index < groups.length && (groups[index] & 1023) < (group & 1023))
    index += 1;
  groups.splice(index, 0, group);
}

// Shared Guandan core source.
/**
 * 记牌：由自己的手牌和已打出的牌得到未见牌，再按各家剩余张数推算
 * “某家手里有没有能压住这手牌的牌”。只有概率，没有对任何人手牌的读取或假设。
 */
import type { Card, Seat } from "../../../platform/types";
import type { PublicActionProjection } from "../public-action-projection";
import {
  ACE,
  BIG_JOKER,
  createHandModel,
  RANK_COUNT,
  SMALL_JOKER,
  strengthOf,
  type HandModel,
  type LevelRank,
} from "./hand-model";
import type { PatternType } from "../patterns";
import {
  Allocation,
  linearTilts,
  oddsToBeat,
  oddsToBomb,
  SeatOdds,
  seatFeatures,
  slotOf,
  unseenKinds,
  flushWindows,
  missingFlushChance,
  type FlushCalibration,
  type FlushWindow,
  type ObservedAction,
} from "./inference";
import { gatherEvidence } from "./inference-evidence";
import { InferenceNet } from "./inference-net";
import { FLUSH_CALIBRATION } from "./inference-weights";

let sharedNet: InferenceNet | undefined;

export interface Play {
  readonly type: PatternType;
  /** 主比较值；普通炸弹为点数值。 */
  readonly strength: number;
  readonly size: number;
}
export const isBombType = (type: PatternType): boolean =>
  type === "normal-bomb" || type === "straight-flush" || type === "four-jokers";

/** 出牌顺序：东 → 北 → 西 → 南。 */
export const TURN_ORDER: readonly Seat[] = ["east", "north", "west", "south"];

export const PARTNER: Readonly<Record<Seat, Seat>> = {
  east: "west",
  west: "east",
  south: "north",
  north: "south",
};

/** 由公开牌面还原牌型大小；逢人配有歧义时取较大的解释。 */
export function publicPlay(
  action: PublicActionProjection,
  level: LevelRank,
  levelIndex: number,
): Play | undefined {
  const type = action.patternType;
  if (!type) return undefined;
  const size = action.cards.length;
  const model = createHandModel(action.cards as readonly Card[], level);
  const ranks = [...model.counts.keys()].filter(
    (rank) => model.counts[rank] > 0,
  );
  const played = (strength: number): Play => ({ type, size, strength });
  if (type === "four-jokers") return played(4);
  if (ranks.length === 0) return played(15);
  if (type === "three-with-pair")
    return played(
      Math.max(
        ...ranks
          .filter(
            (rank) =>
              model.counts[rank] ===
              Math.max(...ranks.map((item) => model.counts[item])),
          )
          .map((rank) => strengthOf(rank, levelIndex)),
      ),
    );
  const length =
    type === "straight" || type === "straight-flush"
      ? 5
      : type === "three-consecutive-pairs"
        ? 3
        : type === "steel-plate"
          ? 2
          : 0;
  if (length === 0) return played(strengthOf(ranks[0], levelIndex));
  for (let high = 14; high >= length; high -= 1) {
    const window = Array.from({ length }, (_, step) => rankAtRun(high - step));
    if (ranks.every((rank) => window.includes(rank))) return played(high);
  }
  return undefined;
}

const rankAtRun = (value: number) => (value === 1 ? ACE : value - 2);

/** 未见 total 张里有 marked 张目标牌、某家持 hand 张时，至少拿到 need 张的概率。 */
export function atLeast(
  total: number,
  marked: number,
  hand: number,
  need: number,
): number {
  if (need <= 0) return 1;
  if (need > marked || need > hand) return 0;
  let below = 0;
  for (let got = 0; got < need; got += 1) {
    if (marked - got > total - hand) continue;
    let chance = 1;
    // 组合数 C(marked, got) 与逐张不放回的乘积。
    for (let index = 0; index < got; index += 1)
      chance *=
        ((marked - index) / (index + 1)) * ((hand - index) / (total - index));
    for (let index = 0; index < marked - got; index += 1)
      chance *= (total - hand - index) / (total - got - index);
    below += chance;
  }
  return Math.min(1, Math.max(0, 1 - below));
}

const LEAST_CHANCE = 1e-6;
const TYPE_CODE: Readonly<Record<PatternType, number>> = {
  single: 0,
  pair: 1,
  triple: 2,
  "three-with-pair": 3,
  "three-consecutive-pairs": 4,
  "steel-plate": 5,
  straight: 6,
  "normal-bomb": 7,
  "straight-flush": 8,
  "four-jokers": 9,
};
const passKey = (seat: Seat, type: PatternType) =>
  TURN_ORDER.indexOf(seat) * 16 + TYPE_CODE[type];
const TYPE_ORDER: readonly PatternType[] = [
  "single",
  "pair",
  "triple",
  "three-with-pair",
  "three-consecutive-pairs",
  "steel-plate",
  "straight",
  "normal-bomb",
  "straight-flush",
  "four-jokers",
];

/** 按先后整理公开动作，并标出每次行动时桌面最大的牌。 */
export function observe(
  actions: readonly PublicActionProjection[],
  remaining: Readonly<Record<Seat, number>>,
  level: LevelRank,
  levelIndex: number,
): readonly ObservedAction[] {
  // 由现在的剩牌倒推，才知道谁在什么时候走完。
  const left = { ...remaining };
  for (const action of actions) left[action.actor] += action.cards.length;
  let current: Play | undefined;
  let holder: Seat | undefined;
  let passes = 0;
  return [...actions]
    .sort((first, second) => first.sequence - second.sequence)
    .map((action) => {
      const seat = action.actor;
      const before = { seat, current, holder };
      if (action.type === "pass") {
        passes += 1;
        const active = TURN_ORDER.filter(
          (item) => left[item] > 0 && item !== holder,
        ).length;
        if (passes >= active) current = holder = undefined;
        return before;
      }
      left[seat] -= action.cards.length;
      passes = 0;
      const play = publicPlay(action, level, levelIndex);
      if (play) {
        current = play;
        holder = seat;
      }
      const { counts } = createHandModel(
        action.cards as readonly Card[],
        level,
      );
      return { ...before, play, counts };
    });
}

export class PublicMemory {
  /** 未见牌（不在自己手里、也没打出）的计数。 */
  readonly unseen: HandModel;
  private readonly total: number;
  private readonly holdCache = new Map<number, number>();
  private readonly bombCache = new Map<number, number>();
  private readonly beatCache = new Map<number, number>();
  /** 各家在对方持牌时过掉的牌型中最小的比较值，按 座位 * 16 + 牌型 存放；99 为没有。 */
  private readonly passes = new Uint8Array(64).fill(99);
  private readonly publicActions: readonly PublicActionProjection[];
  private readonly selfHand: readonly Card[];
  private readonly refined = new Map<number, number>();
  private readonly odds = new Map<Seat, SeatOdds>();
  private joint?: Allocation;

  constructor(
    selfHand: readonly Card[],
    publicActions: readonly PublicActionProjection[],
    private readonly remaining: Readonly<Record<Seat, number>>,
    private readonly level: LevelRank,
    private readonly levelIndex: number,
    private readonly self?: Seat,
    /** 对推断的相信程度：0 为均匀假设，1 为完全按拟合的倾向。 */
    private readonly trust = 0,
    /** 是否也用推断修正 beats、bombs；否则只供抽样使用。 */
    private readonly refining = false,
    /** 倾向的来源：默认为训练好的网络；离线对照时可换成线性系数。 */
    private readonly model: Float64Array | InferenceNet = (sharedNet ??=
      new InferenceNet()),
    private readonly calibration: FlushCalibration = FLUSH_CALIBRATION,
  ) {
    this.publicActions = publicActions;
    this.selfHand = selfHand;
    const unseen = fullDeck(level);
    const seen = createHandModel(
      [
        ...selfHand,
        ...publicActions.flatMap((action) => action.cards as readonly Card[]),
      ],
      this.level,
    );
    const lower = (target: Uint8Array, by: Uint8Array) => {
      for (let index = 0; index < target.length; index += 1)
        target[index] = Math.max(0, target[index] - by[index]);
    };
    lower(unseen.counts, seen.counts);
    lower(unseen.suits, seen.suits);
    unseen.wilds = Math.max(0, unseen.wilds - seen.wilds);
    unseen.size =
      unseen.wilds + unseen.counts.reduce((sum, count) => sum + count, 0);
    this.unseen = unseen;
    this.total = unseen.size;
    this.recordPasses(publicActions);
  }

  private recordPasses(actions: readonly PublicActionProjection[]): void {
    let holder: Seat | undefined;
    let shown: PublicActionProjection | undefined;
    let play: Play | undefined;
    let passes = 0;
    for (const action of [...actions].sort(
      (left, right) => left.sequence - right.sequence,
    )) {
      if (action.type === "play") {
        holder = action.actor;
        shown = action;
        play = undefined;
        passes = 0;
        continue;
      }
      passes += 1;
      if (!holder || !shown?.patternType || passes > 3) continue;
      if (action.actor === PARTNER[holder] || isBombType(shown.patternType))
        continue;
      play ??= publicPlay(shown, this.level, this.levelIndex);
      if (!play) continue;
      const key = passKey(action.actor, play.type);
      this.passes[key] = Math.min(this.passes[key], play.strength);
    }
  }

  /** 过牌是否已计入推断；连续牌型没有计入，仍要另打折扣。 */
  explainsPass(play: Play): boolean {
    return (
      this.refining && slotOf(play) >= 0 && this.allocation() !== undefined
    );
  }

  /** 该家是否曾对同牌型、不更大的牌选择过牌。 */
  passedOn(seat: Seat, play: Play): boolean {
    return this.passes[passKey(seat, play.type)] <= play.strength;
  }

  /** 其他三家，从下家起按出牌顺序。 */
  private get others(): readonly Seat[] {
    const from = TURN_ORDER.indexOf(this.self!);
    return [1, 2, 3].map((step) => TURN_ORDER[(from + step) % 4]);
  }

  /** 按推断分配未见牌；张数对不上（公开记录不全）或未启用时为空。 */
  allocation(): Allocation | undefined {
    if (this.joint) return this.joint;
    if (this.trust <= 0 || !this.self) return undefined;
    const { others } = this;
    const hands = others.map((seat) => this.remaining[seat]);
    if (hands.reduce((sum, count) => sum + count, 0) !== this.total)
      return undefined;
    const observed = observe(
      this.publicActions,
      this.remaining,
      this.level,
      this.levelIndex,
    );
    const { model, remaining, levelIndex } = this;
    const unseen = unseenKinds(this.unseen);
    const tilts =
      model instanceof InferenceNet
        ? gatherEvidence({
            self: this.self,
            seats: others,
            remaining,
            actions: observed,
            unseen,
            own: createHandModel(this.selfHand, this.level),
            levelIndex,
          }).map((evidence) => model.tilts(evidence, unseen))
        : others.map((seat) =>
            linearTilts(
              seatFeatures(
                seat,
                PARTNER[seat],
                remaining,
                observed,
                levelIndex,
              ),
              model,
            ),
          );
    this.joint = new Allocation(unseen, hands, tilts, this.trust);
    return this.joint;
  }

  /** 某家的推断持牌概率；没有推断时为空。 */
  oddsOf(seat: Seat): SeatOdds | undefined {
    const known = this.odds.get(seat);
    if (known) return known;
    const joint = this.allocation();
    const index = joint ? this.others.indexOf(seat) : -1;
    if (!joint || index < 0) return undefined;
    const odds = new SeatOdds(
      joint.shares[index],
      this.remaining[seat],
      this.levelIndex,
    );
    this.odds.set(seat, odds);
    return odds;
  }

  /** 抽样时该家应先补发同花顺的概率，以及可选的各条；没有推断时为空。 */
  hiddenFlush(
    seat: Seat,
  ):
    | { readonly chance: number; readonly windows: readonly FlushWindow[] }
    | undefined {
    const odds = this.oddsOf(seat);
    return (
      odds && {
        chance: missingFlushChance(odds, this.unseen, this.calibration),
        windows: flushWindows(odds, 0, this.unseen),
      }
    );
  }

  /**
   * 用推断修正均匀假设的概率。均匀假设为 0 表示牌已见完，必须保持为 0；
   * 反之只要还有可能，就不能因推断变成 0，否则会误判为必胜。
   */
  private refine(
    seat: Seat,
    play: Play,
    uniform: number,
    kind: "beat" | "bomb",
  ): number {
    if (!this.refining || uniform <= 0 || uniform >= 1) return uniform;
    const odds = this.oddsOf(seat);
    if (!odds) return uniform;
    // 压普通牌型的炸弹不分大小，共用一个结果。
    const kindCode = TYPE_ORDER.indexOf(play.type);
    const key =
      (TURN_ORDER.indexOf(seat) << 16) |
      (kind === "beat"
        ? (kindCode << 10) | (play.size << 5) | play.strength
        : isBombType(play.type)
          ? (1 << 15) | (kindCode << 10) | (play.size << 5) | play.strength
          : 1 << 15);
    let chance = this.refined.get(key);
    if (chance === undefined) {
      chance = Math.max(
        LEAST_CHANCE,
        kind === "beat"
          ? oddsToBeat(odds, play)
          : oddsToBomb(odds, play, this.unseen, this.calibration),
      );
      this.refined.set(key, chance);
    }
    return chance;
  }

  private seatCards(seat: Seat): number {
    return Math.min(this.remaining[seat], this.total);
  }

  /** 某家至少有 need 张该点数（可用逢人配补）的概率。 */
  holds(seat: Seat, rank: number, need: number): number {
    const hand = this.seatCards(seat);
    if (hand < need) return 0;
    const key = (hand * RANK_COUNT + rank) * 16 + need;
    const known = this.holdCache.get(key);
    if (known !== undefined) return known;
    const marked = this.unseen.counts[rank];
    const wilds = rank >= SMALL_JOKER || need < 2 ? 0 : this.unseen.wilds;
    let chance = atLeast(this.total, marked, hand, need);
    if (wilds > 0) {
      const one = atLeast(this.total, wilds, hand, 1);
      const two = atLeast(this.total, wilds, hand, 2);
      chance =
        (1 - one) * chance +
        (one - two) * atLeast(this.total, marked, hand, need - 1) +
        two * atLeast(this.total, marked, hand, Math.max(1, need - 2));
    }
    this.holdCache.set(key, chance);
    return chance;
  }

  /** 某家有同牌型更大牌的概率（不含炸弹）。 */
  beats(seat: Seat, play: Play): number {
    return this.refine(seat, play, this.uniformBeats(seat, play), "beat");
  }

  /** 某家有能压住这手牌的炸弹的概率。 */
  bombs(seat: Seat, play: Play): number {
    return this.refine(seat, play, this.uniformBombs(seat, play), "bomb");
  }

  private uniformBeats(seat: Seat, play: Play): number {
    const hand = this.seatCards(seat);
    if (isBombType(play.type) || hand < play.size) return 0;
    const key = (hand * 16 + TYPE_CODE[play.type]) * 32 + play.strength;
    let chance = this.beatCache.get(key);
    if (chance === undefined) {
      chance = this.beatChance(seat, hand, play);
      this.beatCache.set(key, chance);
    }
    return chance;
  }

  private beatChance(seat: Seat, hand: number, play: Play): number {
    if (play.type === "single") {
      let higher =
        this.levelIndex >= 0 && play.strength < 15 ? this.unseen.wilds : 0;
      for (let rank = 0; rank < RANK_COUNT; rank += 1)
        if (strengthOf(rank, this.levelIndex) > play.strength)
          higher += this.unseen.counts[rank];
      return atLeast(this.total, higher, hand, 1);
    }
    let none = 1;
    if (play.type === "straight" || play.type === "three-consecutive-pairs") {
      const length = play.type === "straight" ? 5 : 3;
      const each = play.type === "straight" ? 1 : 2;
      for (let high = play.strength + 1; high <= 14; high += 1) {
        let all = 1;
        for (let value = high - length + 1; value <= high; value += 1)
          all *= this.holds(seat, rankAtRun(value), each);
        none *= 1 - all;
      }
      return 1 - none;
    }
    if (play.type === "steel-plate") {
      for (let high = play.strength + 1; high <= 14; high += 1)
        none *=
          1 -
          this.holds(seat, rankAtRun(high - 1), 3) *
            this.holds(seat, rankAtRun(high), 3);
      return 1 - none;
    }
    const need = play.type === "pair" ? 2 : 3;
    const lastRank = play.type === "pair" ? BIG_JOKER : ACE;
    for (let rank = 0; rank <= lastRank; rank += 1)
      if (strengthOf(rank, this.levelIndex) > play.strength)
        none *= 1 - this.holds(seat, rank, need);
    return 1 - none;
  }

  private uniformBombs(seat: Seat, play: Play): number {
    const hand = this.seatCards(seat);
    if (hand < 4 || play.type === "four-jokers") return 0;
    const bomb = play.type === "normal-bomb";
    const flush = play.type === "straight-flush";
    const key =
      hand * 4096 +
      (bomb ? play.size * 32 + play.strength : flush ? 31 : 0) +
      (flush ? play.strength * 32 : 0) +
      (bomb ? 2048 : 0);
    const known = this.bombCache.get(key);
    if (known !== undefined) return known;
    let none = 1;
    for (let rank = 0; rank <= ACE; rank += 1) {
      const strength = strengthOf(rank, this.levelIndex);
      const need = bomb
        ? play.size + (strength > play.strength ? 0 : 1)
        : flush
          ? 6
          : 4;
      none *= 1 - this.holds(seat, rank, need);
    }
    if (!bomb || play.size <= 5)
      none *= 1 - this.flushChance(hand, flush ? play.strength : 0);
    if (
      this.unseen.counts[SMALL_JOKER] === 2 &&
      this.unseen.counts[BIG_JOKER] === 2
    )
      none *= 1 - atLeast(this.total, 4, hand, 4);
    this.bombCache.set(key, 1 - none);
    return 1 - none;
  }

  private flushChance(hand: number, above: number): number {
    if (hand < 5) return 0;
    const single = [0, 1, 2].map((copies) =>
      atLeast(this.total, copies, hand, 1),
    );
    let none = 1;
    for (let suit = 0; suit < 4; suit += 1)
      for (let high = Math.max(5, above + 1); high <= 14; high += 1) {
        let all = 1;
        for (let value = high - 4; value <= high && all > 0; value += 1)
          all *= single[this.unseen.suits[suit * 13 + rankAtRun(value)]];
        none *= 1 - all;
      }
    return 1 - none;
  }
}

function fullDeck(level: LevelRank): HandModel {
  const deck: HandModel = {
    counts: new Uint8Array(RANK_COUNT).fill(8),
    suits: new Uint8Array(52).fill(2),
    wilds: 2,
    size: 108,
  };
  deck.counts[SMALL_JOKER] = 2;
  deck.counts[BIG_JOKER] = 2;
  const probe = createHandModel(
    [{ id: "", deckIndex: 0, suit: "spades", rank: level }],
    level,
  );
  const levelIndex = probe.counts.indexOf(1);
  deck.counts[levelIndex] = 6;
  deck.suits[13 + levelIndex] = 0;
  return deck;
}

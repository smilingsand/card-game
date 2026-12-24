// Shared Guandan core source.
/**
 * 抽样推演：把未见的牌按推断和各家张数随机分配多次，对每种候选出法在每副假设的牌上
 * 估计终局（终局估值，或用简化打法打完一局），比较平均结果。只使用自己的手牌和公开信息；随机数种子也由它们算出，
 * 因此同一局面必得同一选择。计算量按次数限制，不看时钟。
 */
import type { Seat } from "../../../platform/types";
import type { PublicActionProjection } from "../public-action-projection";
import type { TacticalEvaluator } from "./evaluation";
import {
  RANK_COUNT,
  strengthOf,
  type HandModel,
  type LevelRank,
} from "./hand-model";
import {
  Dice,
  Playout,
  splitHand,
  type PlayoutStart,
  type SplitHand,
} from "./playout";
import type { TacticalParameters } from "./parameters";
import {
  observe,
  TURN_ORDER,
  type Play,
  type PublicMemory,
} from "./public-memory";
import { quickSplit } from "./quick-split";
import { VALUE_FEATURE_COUNT, ValueFeatures } from "./value-features";
import { ValueNet } from "./value-net";
import { VALUE_WEIGHTS } from "./value-weights";
import { SeatRecord, WORLD_WEIGHT_FEATURES } from "./world-weight";
import { WORLD_WEIGHTS } from "./world-weights";
import {
  fillWorldCross,
  fillWorldHand,
  WORLD_CROSS_FEATURES,
  WORLD_FEATURE_COUNT,
  WORLD_HAND_FEATURES,
} from "./world-features";

export interface SearchOption {
  /** 出这手牌之后自己剩下的牌；play 为空表示过牌。 */
  readonly play?: Play;
  readonly after: HandModel;
  /** 评估公式给出的得分，作为先验。 */
  readonly prior: number;
}

export interface SearchContext {
  readonly self: Seat;
  readonly level: LevelRank;
  readonly remaining: Readonly<Record<Seat, number>>;
  readonly current?: Play;
  readonly holder?: Seat;
  readonly publicActions: readonly PublicActionProjection[];
  readonly memory: PublicMemory;
  readonly evaluator: TacticalEvaluator;
  readonly levelIndex: number;
}

let sharedNet: ValueNet | undefined;

/** 返回各候选的综合得分，单位为级，顺序与输入一致。 */
export function searchOptions(
  options: readonly SearchOption[],
  context: SearchContext,
  settings: TacticalParameters,
): readonly number[] {
  const { levelIndex, memory, evaluator } = context;
  const totals = options.map(({ prior }) => prior * settings.priorWeight);
  const self = TURN_ORDER.indexOf(context.self);
  const seats = [1, 2, 3].map((offset) => TURN_ORDER[(self + offset) % 4]);
  const counts = seats.map((seat) => context.remaining[seat]);
  const dice = new Dice(seedOf(options, context));
  const deal = createDealer(memory, seats, counts, dice);
  const valued = settings.valueWeight > 0;
  const valuer = valued ? new WorldValuer(options, context) : undefined;
  const simulated = settings.playoutWeight > 0;
  const playout = new Playout(settings);
  const own = simulated
    ? options.map((option) =>
        splitHand(evaluator.planner.plan(option.after), (rank) =>
          strengthOf(rank, levelIndex),
        ),
      )
    : [];
  const starts = simulated
    ? options.map((option) => startAfter(option, context))
    : [];
  const assume = () => deal().map((hand) => quickSplit(hand, levelIndex));
  const assumed =
    settings.draftWorlds > settings.worlds
      ? selectWorlds(assume, seats, context, settings, dice)
      : undefined;
  for (let world = 0; world < settings.worlds; world += 1) {
    const others = assumed?.[world] ?? assume();
    // 各候选用同一副假设的牌和同一串随机数，差异只来自出法本身。
    const seed = Math.floor(dice.next() * 4294967296);
    valuer?.enter(others);
    for (let index = 0; index < options.length; index += 1) {
      if (valuer)
        totals[index] +=
          (settings.valueWeight * valuer.estimate(index)) / settings.worlds;
      if (simulated) {
        const swing = playout.run(
          [own[index], ...others],
          starts[index],
          new Dice(seed),
        );
        totals[index] +=
          (settings.playoutWeight *
            (swing + settings.headBonus * Math.sign(swing))) /
          settings.worlds;
      }
    }
  }
  return totals;
}

let sharedScorer: ValueNet | undefined;

/**
 * 重要性重抽：多抽几副牌面，按“整手牌与该家的出牌记录是否相符”加权，
 * 再等距重抽出需要的副数；可信度高的牌面可能重复出现。
 */
export function selectWorlds(
  assume: () => readonly SplitHand[],
  seats: readonly Seat[],
  {
    self,
    remaining,
    publicActions,
    level,
    levelIndex,
  }: Pick<
    SearchContext,
    "self" | "remaining" | "publicActions" | "level" | "levelIndex"
  >,
  {
    worlds,
    draftWorlds,
    draftTrust,
  }: Pick<TacticalParameters, "worlds" | "draftWorlds" | "draftTrust">,
  dice: Dice,
): readonly (readonly SplitHand[])[] {
  sharedScorer ??= new ValueNet(WORLD_WEIGHTS, WORLD_WEIGHT_FEATURES);
  const scorer = sharedScorer;
  const seen = observe(publicActions, remaining, level, levelIndex);
  const records = seats.map(
    (seat) => new SeatRecord(seat, self, remaining, seen),
  );
  const input = new Float32Array(WORLD_WEIGHT_FEATURES);
  const sum = new Float32Array(scorer.width);
  const drafts = Array.from({ length: draftWorlds }, assume);
  const scores = drafts.map((hands) =>
    hands.reduce((total, hand, seat) => {
      if (hand.cards === 0) return total;
      input.fill(0);
      records[seat].fill(input, 0, hand);
      sum.fill(0);
      scorer.accumulate(input, 0, sum);
      return total + scorer.estimate(sum) / 4;
    }, 0),
  );
  const top = Math.max(...scores);
  const weights = scores.map((score) => Math.exp(draftTrust * (score - top)));
  const step = weights.reduce((total, weight) => total + weight, 0) / worlds;
  const chosen: (readonly SplitHand[])[] = [];
  let reached = 0;
  let mark = dice.next() * step;
  weights.forEach((weight, index) => {
    reached += weight;
    for (; mark < reached && chosen.length < worlds; mark += step)
      chosen.push(drafts[index]);
  });
  while (chosen.length < worlds) chosen.push(drafts[drafts.length - 1]);
  return chosen;
}

/** 用终局估值评价“候选 × 假设的手牌”；两部分各自只算一次。 */
class WorldValuer {
  private readonly net: ValueNet;
  private readonly tops: readonly Play[];
  private readonly mine: readonly Float32Array[];
  private readonly theirs: Float32Array;
  private readonly sum: Float32Array;
  private readonly hand = new Float32Array(WORLD_HAND_FEATURES);
  private readonly cross = new Float32Array(3 * WORLD_CROSS_FEATURES);
  private others: readonly SplitHand[] = [];

  constructor(options: readonly SearchOption[], context: SearchContext) {
    sharedNet ??= new ValueNet(
      VALUE_WEIGHTS,
      VALUE_FEATURE_COUNT + WORLD_FEATURE_COUNT,
    );
    this.net = sharedNet;
    this.theirs = new Float32Array(this.net.width);
    this.sum = new Float32Array(this.net.width);
    this.tops = options.map(({ play }) => play ?? context.current!);
    const features = new ValueFeatures(context);
    const input = new Float32Array(VALUE_FEATURE_COUNT);
    this.mine = options.map(({ play, after, prior }) => {
      const sum = new Float32Array(this.net.width);
      features.fill(input, 0, play, after, prior);
      this.net.accumulate(input, 0, sum);
      return sum;
    });
  }

  enter(others: readonly SplitHand[]): void {
    this.others = others;
    this.theirs.fill(0);
    others.forEach((other, seat) => {
      this.hand.fill(0);
      fillWorldHand(this.hand, 0, other);
      this.net.accumulate(
        this.hand,
        VALUE_FEATURE_COUNT + seat * WORLD_HAND_FEATURES,
        this.theirs,
      );
    });
  }

  estimate(index: number): number {
    const { sum, theirs, cross } = this;
    const mine = this.mine[index];
    for (let unit = 0; unit < sum.length; unit += 1)
      sum[unit] = mine[unit] + theirs[unit];
    this.others.forEach((other, seat) =>
      fillWorldCross(
        cross,
        seat * WORLD_CROSS_FEATURES,
        other,
        this.tops[index],
      ),
    );
    this.net.accumulate(
      cross,
      VALUE_FEATURE_COUNT + 3 * WORLD_HAND_FEATURES,
      sum,
    );
    return this.net.estimate(sum);
  }
}

export function startAfter(
  option: SearchOption,
  context: SearchContext,
): PlayoutStart {
  const self = TURN_ORDER.indexOf(context.self);
  const relative = (seat: Seat) => (TURN_ORDER.indexOf(seat) - self + 4) % 4;
  const left = (seat: number) =>
    seat === 0
      ? option.after.size
      : context.remaining[TURN_ORDER[(self + seat) % 4]];
  const finished = finishOrder(context).map(relative);
  let turn = 0;
  const advance = () => {
    do turn = (turn + 1) & 3;
    while (left(turn) === 0);
  };
  if (option.play) {
    if (option.after.size === 0) finished.push(0);
    advance();
    return { current: option.play, holder: 0, passes: 0, turn, finished };
  }
  const holder = relative(context.holder!);
  const passes = trailingPasses(context.publicActions) + 1;
  const active = 4 - finished.length - (left(holder) > 0 ? 1 : 0);
  if (passes < active) {
    advance();
    return { current: context.current, holder, passes, turn, finished };
  }
  turn = left(holder) > 0 ? holder : holder ^ 2;
  if (left(turn) === 0) advance();
  return { holder: turn, passes: 0, turn, finished };
}

/** 已走完的人，按走完的先后；记录里找不到的排在最前。 */
function finishOrder(context: SearchContext): Seat[] {
  const last = new Map<Seat, number>();
  for (const action of context.publicActions)
    if (action.type === "play") last.set(action.actor, action.sequence);
  return TURN_ORDER.filter((seat) => context.remaining[seat] === 0).sort(
    (left, right) => (last.get(left) ?? -1) - (last.get(right) ?? -1),
  );
}

function trailingPasses(actions: readonly PublicActionProjection[]): number {
  let latest = -1;
  let passes = 0;
  for (const action of actions)
    if (action.type === "play") latest = Math.max(latest, action.sequence);
  for (const action of actions)
    if (action.type === "pass" && action.sequence > latest) passes += 1;
  return passes;
}

/** 牌的编号：0–51 为 花色 * 13 + 点数，52 逢人配，53 小王，54 大王。 */
const WILD = 52;
function unseenCards(unseen: HandModel): Uint8Array {
  const cards: number[] = [];
  for (let code = 0; code < 52; code += 1)
    for (let copy = 0; copy < unseen.suits[code]; copy += 1) cards.push(code);
  for (let copy = 0; copy < unseen.wilds; copy += 1) cards.push(WILD);
  for (let rank = 13; rank < RANK_COUNT; rank += 1)
    for (let copy = 0; copy < unseen.counts[rank]; copy += 1)
      cards.push(WILD + rank - 12);
  return Uint8Array.from(cards);
}

function dealHand(deck: Uint8Array, from: number, count: number): HandModel {
  const hand: HandModel = {
    counts: new Uint8Array(RANK_COUNT),
    suits: new Uint8Array(52),
    wilds: 0,
    size: count,
  };
  for (let index = from; index < from + count; index += 1) {
    const code = deck[index];
    if (code < WILD) {
      hand.suits[code] += 1;
      hand.counts[code % 13] += 1;
    } else if (code === WILD) hand.wilds += 1;
    else hand.counts[code - WILD + 12] += 1;
  }
  return hand;
}

/**
 * 返回发牌函数：每次假设一副其他三家的手牌，顺序与 seats 一致（下家、对家、上家）。
 * 有推断时按推断抽各点数的张数，再在同点的牌里随机定花色；没有推断时均匀洗牌。
 */
export function createDealer(
  memory: PublicMemory,
  seats: readonly Seat[],
  counts: readonly number[],
  dice: Dice,
): () => readonly HandModel[] {
  const joint = memory.allocation();
  if (!joint) {
    const deck = unseenCards(memory.unseen);
    return () => {
      shuffle(deck, dice);
      let from = 0;
      return counts.map((count) => {
        from += count;
        return dealHand(deck, from - count, count);
      });
    };
  }
  const flushes = seats.map((seat, index) =>
    counts[index] >= 5 ? memory.hiddenFlush(seat) : undefined,
  );
  const random = () => dice.next();
  return () => {
    const left = memory.unseen.suits.slice();
    const hands = counts.map((size): HandModel => ({
      counts: new Uint8Array(RANK_COUNT),
      suits: new Uint8Array(52),
      wilds: 0,
      size,
    }));
    const give = (hand: HandModel, code: number) => {
      left[code] -= 1;
      hand.suits[code] += 1;
      hand.counts[code % 13] += 1;
    };
    let reserved: Uint8Array[] | undefined;
    flushes.forEach((flush, seat) => {
      if (!flush || random() >= flush.chance) return;
      const open = flush.windows.filter(({ codes }) =>
        codes.every((code) => left[code] > 0),
      );
      let point = random() * open.reduce((sum, item) => sum + item.chance, 0);
      const chosen = open.find((item) => (point -= item.chance) < 0);
      if (!chosen) return;
      reserved ??= hands.map(() => new Uint8Array(RANK_COUNT + 1));
      for (const code of chosen.codes) {
        give(hands[seat], code);
        reserved[seat][code % 13] += 1;
      }
    });
    const total = new Uint8Array(13);
    left.forEach((count, code) => (total[code % 13] += count));
    joint.sample(random, reserved).forEach((share, seat) => {
      const hand = hands[seat];
      hand.wilds = share[RANK_COUNT];
      for (let rank = 13; rank < RANK_COUNT; rank += 1)
        hand.counts[rank] = share[rank];
      for (let rank = 0; rank < 13; rank += 1)
        for (let taken = 0; taken < share[rank]; taken += 1) {
          let pick = Math.floor(random() * total[rank]);
          let code = rank;
          while (pick >= left[code]) {
            pick -= left[code];
            code += 13;
          }
          total[rank] -= 1;
          give(hand, code);
        }
    });
    return hands;
  };
}

function shuffle(deck: Uint8Array, dice: Dice): void {
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const other = Math.floor(dice.next() * (index + 1));
    const card = deck[index];
    deck[index] = deck[other];
    deck[other] = card;
  }
}

export function seedOf(
  options: readonly SearchOption[],
  context: SearchContext,
): number {
  let hash = 0x811c9dc5;
  const mix = (value: number) => {
    hash = Math.imul(hash ^ value, 0x01000193);
  };
  for (const count of context.memory.unseen.suits) mix(count);
  for (const seat of TURN_ORDER) mix(context.remaining[seat]);
  mix(context.publicActions.length);
  mix(options.length);
  return hash;
}

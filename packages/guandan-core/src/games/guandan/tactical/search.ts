// Shared Guandan core source.
/**
 * 抽样推演：把未见的牌按各家张数随机分配多次，对每种候选出法各打完一局，
 * 比较平均结果。只使用自己的手牌和公开信息；随机数种子也由它们算出，
 * 因此同一局面必得同一选择。计算量按次数限制，不看时钟。
 */
import type { Seat } from "../../../platform/types";
import type { PublicActionProjection } from "../public-action-projection";
import { RANK_COUNT, strengthOf, type HandModel } from "./hand-model";
import type { HandPlanner } from "./hand-planner";
import {
  Dice,
  Playout,
  splitHand,
  type PlayoutStart,
  type SplitHand,
} from "./playout";
import type { TacticalParameters } from "./parameters";
import { TURN_ORDER, type Play, type PublicMemory } from "./public-memory";

export interface SearchOption {
  /** 出这手牌之后自己剩下的牌；play 为空表示过牌。 */
  readonly play?: Play;
  readonly after: HandModel;
  /** 评估公式给出的得分，作为先验。 */
  readonly prior: number;
}

export interface SearchContext {
  readonly self: Seat;
  readonly remaining: Readonly<Record<Seat, number>>;
  readonly current?: Play;
  readonly holder?: Seat;
  readonly publicActions: readonly PublicActionProjection[];
  readonly memory: PublicMemory;
  readonly planner: HandPlanner;
  readonly levelIndex: number;
}

/** 返回各候选的综合得分，单位为级，顺序与输入一致。 */
export function searchOptions(
  options: readonly SearchOption[],
  context: SearchContext,
  settings: TacticalParameters,
): readonly number[] {
  const { planner, levelIndex, memory } = context;
  const strength = (rank: number) => strengthOf(rank, levelIndex);
  const split = (hand: HandModel): SplitHand =>
    splitHand(planner.plan(hand), strength);
  const own = options.map((option) => split(option.after));
  const starts = options.map((option) => startAfter(option, context));
  const self = TURN_ORDER.indexOf(context.self);
  const counts = [1, 2, 3].map(
    (offset) => context.remaining[TURN_ORDER[(self + offset) % 4]],
  );
  const deck = unseenCards(memory.unseen);
  const dice = new Dice(seedOf(options, context));
  const playout = new Playout(settings);
  const totals = options.map(() => 0);
  for (let world = 0; world < settings.worlds; world += 1) {
    const others = dealOthers(memory, counts, deck, dice).map(split);
    // 各候选用同一副假设的牌和同一串随机数，差异只来自出法本身。
    const seed = Math.floor(dice.next() * 4294967296);
    for (let index = 0; index < options.length; index += 1) {
      const swing = playout.run(
        [own[index], ...others],
        starts[index],
        new Dice(seed),
      );
      totals[index] += swing + settings.headBonus * Math.sign(swing);
    }
  }
  return options.map(
    (option, index) =>
      totals[index] / settings.worlds + settings.priorWeight * option.prior,
  );
}

function startAfter(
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
 * 假设一次其他三家的手牌，依次为下家、对家、上家。有推断时先按推断抽各点数的
 * 张数，再在同点的牌里随机定花色；没有推断时均匀洗牌。
 */
function dealOthers(
  memory: PublicMemory,
  counts: readonly number[],
  deck: Uint8Array,
  dice: Dice,
): readonly HandModel[] {
  const joint = memory.allocation();
  if (!joint) {
    shuffle(deck, dice);
    let from = 0;
    return counts.map((count) => {
      from += count;
      return dealHand(deck, from - count, count);
    });
  }
  const { suits } = memory.unseen;
  const pool: number[] = [];
  const shares = joint.sample(() => dice.next());
  const hands = shares.map((share, index) => ({
    counts: share.slice(0, RANK_COUNT),
    suits: new Uint8Array(52),
    wilds: share[RANK_COUNT],
    size: counts[index],
  }));
  for (let rank = 0; rank < 13; rank += 1) {
    pool.length = 0;
    for (let suit = 0; suit < 4; suit += 1)
      for (let copy = 0; copy < suits[suit * 13 + rank]; copy += 1)
        pool.push(suit * 13 + rank);
    for (const hand of hands)
      for (let taken = 0; taken < hand.counts[rank]; taken += 1) {
        const pick = Math.floor(dice.next() * pool.length);
        hand.suits[pool[pick]] += 1;
        pool[pick] = pool[pool.length - 1];
        pool.pop();
      }
  }
  return hands;
}

function shuffle(deck: Uint8Array, dice: Dice): void {
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const other = Math.floor(dice.next() * (index + 1));
    const card = deck[index];
    deck[index] = deck[other];
    deck[other] = card;
  }
}

function seedOf(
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

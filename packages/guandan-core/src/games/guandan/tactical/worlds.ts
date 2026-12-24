// Shared Guandan core source.
/**
 * 假设的牌面：把未见的牌按推断分给其他三家，供抽样推演和残局精算共用。
 *
 * 先按“各家每个点数有几张”的推断抽样，再按“整手牌与出牌记录是否相符”加权重抽。
 * 只使用自己的手牌和公开信息；随机数种子也由它们算出，因此同一局面必得同一组牌面。
 */
import type { Seat } from "../../../platform/types";
import { RANK_COUNT, type HandModel } from "./hand-model";
import type { TacticalParameters } from "./parameters";
import { Dice, type SplitHand } from "./playout";
import { observe, TURN_ORDER, type PublicMemory } from "./public-memory";
import { quickSplit } from "./quick-split";
import type { SearchContext } from "./search";
import { ValueNet } from "./value-net";
import { SeatRecord, WORLD_WEIGHT_FEATURES } from "./world-weight";
import { WORLD_WEIGHTS } from "./world-weights";

/** 一副假设的牌面，顺序为下家、对家、上家。 */
export interface World {
  readonly hands: readonly HandModel[];
  readonly splits: readonly SplitHand[];
}

export type WorldContext = Pick<
  SearchContext,
  "self" | "remaining" | "publicActions" | "level" | "levelIndex" | "memory"
>;

/** 假设 count 副牌面；同样的牌面可能出现多次，表示它更可信。 */
export function assumeWorlds(
  count: number,
  context: WorldContext,
  settings: Pick<TacticalParameters, "draftWorlds" | "draftTrust">,
): readonly World[] {
  const { self, remaining, memory, levelIndex } = context;
  const from = TURN_ORDER.indexOf(self);
  const seats = [1, 2, 3].map((step) => TURN_ORDER[(from + step) % 4]);
  const dice = new Dice(seedOf(context));
  const deal = createDealer(
    memory,
    seats,
    seats.map((seat) => remaining[seat]),
    dice,
  );
  const drafts = Array.from(
    { length: Math.max(count, settings.draftWorlds) },
    (): World => {
      const hands = deal();
      return {
        hands,
        splits: hands.map((hand) => quickSplit(hand, levelIndex)),
      };
    },
  );
  return drafts.length > count
    ? resample(drafts, count, seats, context, settings.draftTrust, dice)
    : drafts;
}

let sharedScorer: ValueNet | undefined;

/** 按可信度加权，等距重抽出 count 副，再打乱次序，使前若干副也有代表性。 */
function resample(
  drafts: readonly World[],
  count: number,
  seats: readonly Seat[],
  { self, remaining, publicActions, level, levelIndex }: WorldContext,
  trust: number,
  dice: Dice,
): readonly World[] {
  sharedScorer ??= new ValueNet(WORLD_WEIGHTS, WORLD_WEIGHT_FEATURES);
  const scorer = sharedScorer;
  const seen = observe(publicActions, remaining, level, levelIndex);
  const records = seats.map(
    (seat) => new SeatRecord(seat, self, remaining, seen),
  );
  const input = new Float32Array(WORLD_WEIGHT_FEATURES);
  const sum = new Float32Array(scorer.width);
  const bases = records.map((record) => {
    const base = new Float32Array(scorer.width);
    input.fill(0);
    record.fillContext(input, 0);
    scorer.accumulate(input, 0, base);
    return base;
  });
  const scores = drafts.map(({ splits }) =>
    splits.reduce((total, hand, seat) => {
      if (hand.cards === 0) return total;
      input.fill(0);
      records[seat].fill(input, 0, hand);
      sum.set(bases[seat]);
      scorer.accumulate(input, 0, sum);
      // 估值网络的输出以 4 级为单位，这里只借用其结构。
      return total + scorer.estimate(sum) / 4;
    }, 0),
  );
  const top = Math.max(...scores);
  const weights = scores.map((score) => Math.exp(trust * (score - top)));
  const step = weights.reduce((total, weight) => total + weight, 0) / count;
  const chosen: World[] = [];
  let reached = 0;
  let mark = dice.next() * step;
  weights.forEach((weight, index) => {
    reached += weight;
    for (; mark < reached && chosen.length < count; mark += step)
      chosen.push(drafts[index]);
  });
  while (chosen.length < count) chosen.push(drafts[drafts.length - 1]);
  shuffle(chosen, dice);
  return chosen;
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

function shuffle<T>(
  deck: { [index: number]: T; length: number },
  dice: Dice,
): void {
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const other = Math.floor(dice.next() * (index + 1));
    const card = deck[index];
    deck[index] = deck[other];
    deck[other] = card;
  }
}

export function seedOf({
  memory,
  remaining,
  publicActions,
}: WorldContext): number {
  let hash = 0x811c9dc5;
  const mix = (value: number) => {
    hash = Math.imul(hash ^ value, 0x01000193);
  };
  for (const count of memory.unseen.suits) mix(count);
  for (const seat of TURN_ORDER) mix(remaining[seat]);
  mix(publicActions.length);
  return hash;
}

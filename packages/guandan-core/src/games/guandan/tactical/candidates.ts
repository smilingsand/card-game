// Shared Guandan core source.
/**
 * 由手牌直接生成有代表性的出法：同一牌型同一大小只保留一种选牌，
 * 花色上优先用掉对同花顺帮助最小的牌。规则裁决不在这里进行。
 */
import type { Card } from "../../../platform/types";
import type { PatternInterpretation } from "../patterns";
import type { Play } from "./public-memory";
import {
  ACE,
  BIG_JOKER,
  isWildcard,
  rankIndex,
  RANK_COUNT,
  SMALL_JOKER,
  strengthOf,
  suitIndex,
  type HandModel,
  type LevelRank,
} from "./hand-model";

export interface Candidate extends Play {
  readonly cards: readonly Card[];
}

/** 规则层的牌型解释整理成评估所需的形式。 */
export const playOf = (item: PatternInterpretation): Play => ({
  type: item.type,
  size: item.cardIds.length,
  strength: item.comparisonKey.at(-1) ?? 0,
});

const rankAtRun = (value: number) => (value === 1 ? ACE : value - 2);
/** 炸弹的层级：同花顺介于五张和六张炸弹之间；普通牌型为 0。 */
const bombTier = (play: Play): number =>
  play.type === "four-jokers"
    ? 100
    : play.type === "straight-flush"
      ? 55
      : play.type === "normal-bomb"
        ? play.size * 10
        : 0;

/** 与规则层 canFollow 等价的快速判断；最终动作仍由规则层裁决。 */
export function outranks(play: Play, current: Play): boolean {
  const mine = bombTier(play);
  const theirs = bombTier(current);
  if (mine !== theirs) return mine > theirs;
  if (mine === 0 && (play.type !== current.type || play.size !== current.size))
    return false;
  return play.strength > current.strength;
}

export function generateCandidates(
  hand: readonly Card[],
  model: HandModel,
  level: LevelRank,
  current?: Play,
): readonly Candidate[] {
  const levelIndex = rankIndex(level);
  const wilds = hand.filter((card) => isWildcard(card, level));
  const byRank: Card[][] = Array.from({ length: RANK_COUNT }, () => []);
  for (const card of hand)
    if (!isWildcard(card, level)) byRank[rankIndex(card.rank)].push(card);
  const usefulness = flushUsefulness(model);
  const worth = (card: Card) =>
    suitIndex(card.suit) < 0
      ? 0
      : usefulness[suitIndex(card.suit) * 13 + rankIndex(card.rank)];
  for (const cards of byRank)
    cards.sort(
      (left, right) =>
        worth(left) - worth(right) || (left.id < right.id ? -1 : 1),
    );

  const result = new Map<string, Candidate>();
  const add = (play: Play, cards: readonly Card[]) => {
    if (cards.length !== play.size) return;
    if (current && !outranks(play, current)) return;
    const key = cards
      .map((card) => card.id)
      .sort()
      .join();
    if (!result.has(key)) result.set(key, { ...play, cards });
  };
  /** 取某点数 count 张，不足用逢人配补；补得太多或一张自然牌都没有则放弃。 */
  const take = (rank: number, count: number, spare: number) => {
    const natural = byRank[rank].slice(0, count);
    const missing = count - natural.length;
    return missing <= spare && (natural.length > 0 || rank === levelIndex)
      ? { natural, missing }
      : undefined;
  };
  const wants = (type: Play["type"], size: number) =>
    !current || (current.type === type && current.size === size);

  if (wants("single", 1)) {
    for (let rank = 0; rank < RANK_COUNT; rank += 1)
      if (byRank[rank].length > 0)
        add(
          { type: "single", strength: strengthOf(rank, levelIndex), size: 1 },
          byRank[rank].slice(0, 1),
        );
    if (wilds.length > 0)
      add({ type: "single", strength: 15, size: 1 }, wilds.slice(0, 1));
  }
  for (const [type, size, last] of [
    ["pair", 2, BIG_JOKER],
    ["triple", 3, ACE],
  ] as const)
    if (wants(type, size))
      for (let rank = 0; rank <= last; rank += 1) {
        const part = take(rank, size, rank >= SMALL_JOKER ? 0 : wilds.length);
        if (part)
          add({ type, strength: strengthOf(rank, levelIndex), size }, [
            ...part.natural,
            ...wilds.slice(0, part.missing),
          ]);
      }

  if (wants("three-with-pair", 5))
    for (let rank = 0; rank <= ACE; rank += 1) {
      const triple = take(rank, 3, wilds.length);
      if (!triple) continue;
      const strength = strengthOf(rank, levelIndex);
      if (current && strength <= current.strength) continue;
      const pairs: { cost: number; cards: readonly Card[] }[] = [];
      for (let other = 0; other <= BIG_JOKER; other += 1) {
        if (other === rank) continue;
        const pair = take(
          other,
          2,
          other >= SMALL_JOKER ? 0 : wilds.length - triple.missing,
        );
        if (!pair) continue;
        const count = byRank[other].length;
        pairs.push({
          // 先用现成的小对子，再考虑拆三张、拆炸弹和用逢人配。
          cost:
            strengthOf(other, levelIndex) +
            (count === 2 ? 0 : count === 3 ? 8 : count > 3 ? 20 : 0) +
            pair.missing * 25,
          cards: [
            ...pair.natural,
            ...wilds.slice(triple.missing, triple.missing + pair.missing),
          ],
        });
      }
      pairs
        .sort((left, right) => left.cost - right.cost)
        .slice(0, 3)
        .forEach((pair) =>
          add({ type: "three-with-pair", strength, size: 5 }, [
            ...triple.natural,
            ...wilds.slice(0, triple.missing),
            ...pair.cards,
          ]),
        );
    }

  for (const [type, length, each] of [
    ["straight", 5, 1],
    ["three-consecutive-pairs", 3, 2],
    ["steel-plate", 2, 3],
  ] as const) {
    const size = length * each;
    if (!wants(type, size)) continue;
    for (let high = length; high <= 14; high += 1) {
      const cards: Card[] = [];
      let missing = 0;
      for (let value = high - length + 1; value <= high; value += 1) {
        const natural = byRank[rankAtRun(value)].slice(0, each);
        missing += each - natural.length;
        cards.push(...natural);
      }
      if (missing > wilds.length) continue;
      if (type === "straight" && !mixSuits(cards, byRank)) continue;
      add({ type, strength: high, size }, [
        ...cards,
        ...wilds.slice(0, missing),
      ]);
    }
  }

  for (let rank = 0; rank <= ACE; rank += 1) {
    const naturals = byRank[rank];
    if (naturals.length === 0) continue;
    const strength = strengthOf(rank, levelIndex);
    const bomb = (cards: readonly Card[]) =>
      add({ type: "normal-bomb", strength, size: cards.length }, cards);
    // 现成的牌从够用的四张到整副；逢人配只在补全整副时使用。
    for (let size = 4; size <= naturals.length; size += 1)
      bomb(naturals.slice(0, size));
    for (let boost = 1; boost <= wilds.length; boost += 1)
      if (naturals.length + boost >= 4)
        bomb([...naturals, ...wilds.slice(0, boost)]);
  }
  for (let suit = 0; suit < 4; suit += 1)
    for (let high = 5; high <= 14; high += 1) {
      const cards: Card[] = [];
      for (let value = high - 4; value <= high; value += 1) {
        const card = byRank[rankAtRun(value)].find(
          (item) => suitIndex(item.suit) === suit,
        );
        if (card) cards.push(card);
      }
      if (5 - cards.length <= wilds.length)
        add({ type: "straight-flush", strength: high, size: 5 }, [
          ...cards,
          ...wilds.slice(0, 5 - cards.length),
        ]);
    }
  const jokers = [...byRank[SMALL_JOKER], ...byRank[BIG_JOKER]];
  if (jokers.length === 4)
    add({ type: "four-jokers", strength: 4, size: 4 }, jokers);
  const candidates = [...result.values()];
  return wilds.length > 0
    ? candidates.map((candidate) => readStrongest(candidate, level))
    : candidates;
}

/** 用了逢人配的一组牌可能有几种解释，取最大的，如同花顺不当顺子出。 */
function readStrongest(candidate: Candidate, level: LevelRank): Candidate {
  const { cards, type, size, strength } = candidate;
  const naturals = cards.filter((card) => !isWildcard(card, level));
  if (size < 5 || type === "normal-bomb" || naturals.length === size)
    return candidate;
  const counts = new Map<number, number>();
  for (const card of naturals) {
    const rank = rankIndex(card.rank);
    counts.set(rank, (counts.get(rank) ?? 0) + 1);
  }
  if (type === "three-with-pair") {
    // 逢人配够补时，两个点数里较大的当三张；王只能当对子。
    const levelIndex = rankIndex(level);
    const spare = size - naturals.length;
    const best = [...counts]
      .filter(([rank, count]) => rank <= ACE && 3 - count <= spare)
      .map(([rank]) => strengthOf(rank, levelIndex));
    return { ...candidate, strength: Math.max(strength, ...best) };
  }
  // 连续牌型：在仍能包住所有自然牌的前提下，把最高端推到最大。
  const each =
    type === "steel-plate" ? 3 : type === "three-consecutive-pairs" ? 2 : 1;
  const length = size / each;
  let high = 14;
  for (; high > strength; high -= 1) {
    let covered = 0;
    for (let value = high - length + 1; value <= high; value += 1)
      covered += counts.get(rankAtRun(value)) ?? 0;
    if (covered === naturals.length) break;
  }
  const flush =
    each === 1 && naturals.every((card) => card.suit === naturals[0].suit);
  return {
    ...candidate,
    type: flush ? "straight-flush" : type,
    strength: high,
  };
}

/** 每张牌参与多少个（现成或差一张的）同花顺，供选花色时避让。 */
function flushUsefulness(model: HandModel): Float64Array {
  const value = new Float64Array(52);
  for (let suit = 0; suit < 4; suit += 1)
    for (let high = 5; high <= 14; high += 1) {
      let present = 0;
      for (let step = high - 4; step <= high; step += 1)
        if (model.suits[suit * 13 + rankAtRun(step)] > 0) present += 1;
      const missing = 5 - present;
      if (missing > model.wilds) continue;
      for (let step = high - 4; step <= high; step += 1)
        value[suit * 13 + rankAtRun(step)] += missing === 0 ? 4 : 1;
    }
  return value;
}

/** 普通顺子不能五张同花；换掉一张，换不了就放弃（它本身是同花顺）。 */
function mixSuits(
  cards: Card[],
  byRank: readonly (readonly Card[])[],
): boolean {
  if (cards.some((card) => card.suit !== cards[0].suit)) return true;
  if (cards.length < 5) return cards.length > 0;
  for (let index = 0; index < cards.length; index += 1) {
    const other = byRank[rankIndex(cards[index].rank)].find(
      (card) => card.suit !== cards[index].suit,
    );
    if (other) {
      cards[index] = other;
      return true;
    }
  }
  return false;
}

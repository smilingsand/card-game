/**
 * 擂台专用：与 `getCompleteLegalCandidates` 结果逐项、同顺序相同的加速枚举。
 *
 * 旧策略必须拿到完整合法动作才能如实还原，而产品枚举在有逢人配时单次可达数秒。
 * 这里只做两件不影响结果的事：同牌面的识别结果复用、按点数先筛掉不成牌型的投影。
 * 一致性由 `strategy-arena.test.ts` 逐项比对保证；产品代码不使用本文件。
 */
import {
  validateAction,
  type Card,
  type PatternInterpretation,
  type PatternType,
  type Rank,
  type Suit,
  type TurnAction,
  type TurnState
} from "@card-game/guandan-core";

type LevelRank = Exclude<Rank, "small-joker" | "big-joker">;
type Face = { readonly rank: Rank; readonly suit: Suit };
type Requirement = { readonly rank: LevelRank; readonly count: number; readonly suit?: Suit };

const RANKS: readonly LevelRank[] = [
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "10",
  "J",
  "Q",
  "K",
  "A"
];
/** 与产品枚举相同的展开窗口（末尾多一个 A，只会产生被识别器否决的组合）。 */
const RUN: readonly LevelRank[] = ["A", ...RANKS, "A"];
/** 判定连续牌型用的序列：A 可作最小或最大。 */
const SEQUENCE: readonly LevelRank[] = ["A", ...RANKS];
const SUITS: readonly Exclude<Suit, "joker">[] = ["spades", "hearts", "diamonds", "clubs"];
const TARGETS: readonly Face[] = RANKS.flatMap((rank) => SUITS.map((suit) => ({ rank, suit })));
const compareText = new Intl.Collator().compare;

const highOfRun = (ranks: ReadonlySet<Rank>, length: number): number | undefined => {
  for (let start = 0; start + length <= SEQUENCE.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < length && matched; offset += 1)
      matched = ranks.has(SEQUENCE[start + offset]);
    if (matched) return RANKS.indexOf(SEQUENCE[start + length - 1]) + 2;
  }
  return undefined;
};

/** 只看点数能确定的牌型；同花与否由调用方补判。 */
function classifyRanks(
  ranks: readonly Rank[],
  level: LevelRank
): { readonly type: PatternType; readonly key: readonly number[] } | undefined {
  const value = (rank: Rank) =>
    rank === "big-joker"
      ? 17
      : rank === "small-joker"
        ? 16
        : rank === level
          ? 15
          : RANKS.indexOf(rank as LevelRank) + 2;
  const size = ranks.length;
  const counts = new Map<Rank, number>();
  for (const rank of ranks) counts.set(rank, (counts.get(rank) ?? 0) + 1);
  if (size === 4 && ranks.every((rank) => rank === "small-joker" || rank === "big-joker"))
    return { type: "four-jokers", key: [4] };
  if (size === 1) return { type: "single", key: [value(ranks[0])] };
  if (counts.size === 1) {
    if (size === 2) return { type: "pair", key: [value(ranks[0])] };
    if (size === 3) return { type: "triple", key: [value(ranks[0])] };
    return size <= 10 ? { type: "normal-bomb", key: [size, value(ranks[0])] } : undefined;
  }
  const distinct = new Set(ranks);
  if (size === 5 && counts.size === 2) {
    for (const [rank, count] of counts)
      if (count === 3) return { type: "three-with-pair", key: [value(rank)] };
    return undefined;
  }
  if (size === 5 && counts.size === 5) {
    const high = highOfRun(distinct, 5);
    return high === undefined ? undefined : { type: "straight", key: [high] };
  }
  if (size === 6 && counts.size === 3 && [...counts.values()].every((count) => count === 2)) {
    const high = highOfRun(distinct, 3);
    return high === undefined ? undefined : { type: "three-consecutive-pairs", key: [high] };
  }
  if (size === 6 && counts.size === 2 && [...counts.values()].every((count) => count === 3)) {
    const high = highOfRun(distinct, 2);
    return high === undefined ? undefined : { type: "steel-plate", key: [high] };
  }
  return undefined;
}

type Projection = {
  readonly type: PatternType;
  readonly assigned: readonly Face[];
  readonly comparisonKey: readonly number[];
};
const projectionCache = new Map<string, readonly Projection[]>();

function projections(
  fixed: readonly Card[],
  wildcardCount: number,
  level: LevelRank
): readonly Projection[] {
  const key = `${level}|${wildcardCount}|${fixed
    .map((card) => `${card.rank}${card.suit[0]}`)
    .sort()
    .join(",")}`;
  const cached = projectionCache.get(key);
  if (cached) return cached;
  const byRanks = new Map<string, ReturnType<typeof classifyRanks>>();
  const fixedRanks = fixed.map((card) => card.rank);
  const result: Projection[] = [];
  const visit = (assigned: readonly Face[]): void => {
    if (assigned.length < wildcardCount) {
      for (const target of TARGETS) visit([...assigned, target]);
      return;
    }
    const rankKey = assigned.map((face) => face.rank).join(",");
    let shape = byRanks.get(rankKey);
    if (!byRanks.has(rankKey)) {
      shape = classifyRanks([...fixedRanks, ...assigned.map((face) => face.rank)], level);
      byRanks.set(rankKey, shape);
    }
    if (!shape) return;
    const faces: readonly Face[] = [...fixed, ...assigned];
    const type =
      shape.type === "straight" && faces.every((face) => face.suit === faces[0].suit)
        ? ("straight-flush" as const)
        : shape.type;
    result.push({ type, assigned, comparisonKey: shape.key });
  };
  visit([]);
  if (projectionCache.size > 200_000) projectionCache.clear();
  projectionCache.set(key, result);
  return result;
}

function choose<T>(items: readonly T[], size: number): readonly (readonly T[])[] {
  if (size < 0 || size > items.length) return [];
  if (size === 0) return [[]];
  return items.flatMap((item, index) =>
    choose(items.slice(index + 1), size - 1).map((tail) => [item, ...tail])
  );
}

function fulfill(
  requirements: readonly Requirement[],
  fixedByRank: ReadonlyMap<LevelRank, readonly Card[]>,
  wildcards: readonly Card[]
): readonly (readonly Card[])[] {
  const result: Card[][] = [];
  const visit = (index: number, selected: readonly Card[], wildcardCount: number): void => {
    if (wildcardCount > wildcards.length) return;
    if (index === requirements.length) {
      for (const chosen of choose(wildcards, wildcardCount)) result.push([...selected, ...chosen]);
      return;
    }
    const requirement = requirements[index];
    const available = (fixedByRank.get(requirement.rank) ?? []).filter(
      (card) => requirement.suit === undefined || card.suit === requirement.suit
    );
    const fewest = Math.max(0, requirement.count - (wildcards.length - wildcardCount));
    for (let count = fewest; count <= Math.min(requirement.count, available.length); count += 1)
      for (const cards of choose(available, count))
        visit(index + 1, [...selected, ...cards], wildcardCount + requirement.count - count);
  };
  visit(0, [], 0);
  return result;
}

export function getArenaLegalActions(input: {
  readonly state: TurnState;
  readonly selfHand: readonly Card[];
  readonly levelRank: LevelRank;
}): readonly TurnAction[] {
  const { state, selfHand, levelRank } = input;
  const isWild = (card: Card) => card.rank === levelRank && card.suit === "hearts";
  const wildcards = selfHand.filter(isWild);
  const fixedByRank = new Map<LevelRank, Card[]>();
  for (const card of selfHand) {
    if (isWild(card) || card.rank === "small-joker" || card.rank === "big-joker") continue;
    fixedByRank.set(card.rank, [...(fixedByRank.get(card.rank) ?? []), card]);
  }
  for (const cards of fixedByRank.values())
    cards.sort((left, right) => left.id.localeCompare(right.id));

  const sets = new Map<string, readonly Card[]>();
  const add = (next: readonly (readonly Card[])[]): void => {
    for (const cards of next) {
      // 末尾窗口要求两个 A，可能重复取到同一张实体牌；产品识别器会否决，这里直接跳过。
      if (new Set(cards).size !== cards.length) continue;
      const key = cards
        .map((card) => card.id)
        .sort()
        .join(",");
      if (!sets.has(key)) sets.set(key, cards);
    }
  };
  const need = (requirements: readonly Requirement[]) =>
    add(fulfill(requirements, fixedByRank, wildcards));
  add(selfHand.map((card) => [card]));
  for (const rank of RANKS)
    for (const count of [2, 3, 4, 5, 6, 7, 8, 9, 10]) need([{ rank, count }]);
  for (let start = 0; start <= RUN.length - 5; start += 1) {
    const window = RUN.slice(start, start + 5);
    need(window.map((rank) => ({ rank, count: 1 })));
    for (const suit of SUITS) need(window.map((rank) => ({ rank, count: 1, suit })));
  }
  for (let start = 0; start <= RUN.length - 3; start += 1)
    need(RUN.slice(start, start + 3).map((rank) => ({ rank, count: 2 })));
  for (let start = 0; start <= RUN.length - 2; start += 1)
    need(RUN.slice(start, start + 2).map((rank) => ({ rank, count: 3 })));
  for (const tripleRank of RANKS)
    for (const pairRank of RANKS)
      if (tripleRank !== pairRank)
        need([
          { rank: tripleRank, count: 3 },
          { rank: pairRank, count: 2 }
        ]);
  const jokers = selfHand.filter((card) => card.suit === "joker");
  if (jokers.length === 4) add([jokers]);

  const keyed = new Map<string, TurnAction>();
  if (state.highest) keyed.set(`pass:${state.current}`, { type: "pass", actor: state.current });
  for (const [setKey, cards] of sets) {
    const held = cards.filter(isWild);
    const cardIds = cards.map((card) => card.id);
    for (const projection of projections(
      cards.filter((card) => !isWild(card)),
      held.length,
      levelRank
    )) {
      const wildcardAs = Object.fromEntries(
        held.map((card, index) => [card.id, projection.assigned[index]])
      );
      const interpretation: PatternInterpretation = {
        type: projection.type,
        cardIds,
        wildcardAs,
        comparisonKey: projection.comparisonKey
      };
      const action: TurnAction = { type: "play", actor: state.current, cardIds, interpretation };
      if (!validateAction(state, action).ok) continue;
      const key = `play:${state.current}:${setKey}:${projection.type}|${JSON.stringify(wildcardAs)}|${projection.comparisonKey.join(",")}`;
      if (!keyed.has(key)) keyed.set(key, action);
    }
  }
  return [...keyed].sort(([left], [right]) => compareText(left, right)).map(([, action]) => action);
}

// Shared Guandan core source.
/**
 * 残局精算：剩牌不多时，按公开信息假设若干副隐藏手牌，每副都用完整信息的对抗搜索
 * 求出各候选的最终升级数，取平均后与已有的得分（评估公式或抽样推演）合并。
 *
 * 完整信息搜索假定各家都看得见牌，会低估隐藏信息的作用，所以保留已有的得分作为先验。
 * 计算量按局面数限制，不看时钟；算不完的假设作废，作废太多就沿用已有的得分。
 */
import { EndgameSolver, type SolverState } from "./endgame-solver";
import { HandGraph, powerOf, typeCode } from "./hand-graph";
import {
  RANK_COUNT,
  strengthOf,
  type HandModel,
} from "./hand-model";
import { HandPlanner, uniformGroupCosts } from "./hand-planner";
import type { TacticalParameters } from "./parameters";
import { Dice } from "./playout";
import { TURN_ORDER } from "./public-memory";
import {
  dealHand,
  rankOfCode,
  seedOf,
  shuffle,
  startAfter,
  unseenCards,
  type SearchContext,
  type SearchOption,
} from "./search";

/** 算完的假设少于它就不采用。 */
const FEWEST_WORLDS = 4;
/** 单副假设最多占用总计算量的几分之一。 */
const WORLD_SHARE = 5;
/** 一开始就连续这么多副算不完，说明局面太大，不再尝试。 */
const HOPELESS = 2;
/** 连续这么多副假设中各候选结果都相同，说明选哪个都一样，沿用已有的得分。 */
const INDIFFERENT = 8;
/** 细分升级数时保底的局面数。 */
const FINE_NODES = 500;
/** 总剩牌不超过它时考虑全部出法，否则只考虑不拆散手牌的出法。 */
const FULL_CARDS = 20;
/** 总剩牌超过它时进一步收紧。 */
const STRICT_CARDS = 42;

/** 列出并筛选一种出法的耗时，折合成展开多少个局面。 */
const MOVE_COST = 30;
/** 单家剩牌超过它时，出法太多，不精算。 */
const LARGEST_HAND = 20;

/** 落后超过多少倍的不确定度就不再计算。 */
const DROP_ERRORS = 2;
/** 分牌与过牌记录不符时，最多重分几次。 */
const REDEALS = 8;
/** 用来核对过牌记录的牌型，以及该点数恰好有几张时算“现成的一手”。 */
const TELLING = [
  ["single", 1],
  ["pair", 2],
  ["three-with-pair", 3],
] as const;

/** 是否小到值得精算。 */
export function isEndgame(
  remaining: SearchContext["remaining"],
  settings: TacticalParameters,
): boolean {
  let total = 0;
  for (const seat of TURN_ORDER) {
    if (remaining[seat] > LARGEST_HAND) return false;
    total += remaining[seat];
  }
  return settings.endgameWorlds > 0 && total <= settings.endgameCards;
}

/**
 * 返回各候选的综合得分，单位为级，顺序与输入一致；算不出来时返回空。
 * hand 是出牌前的手牌，priors 是评估公式或抽样推演已给出的得分。
 */
export function solveOptions(
  hand: HandModel,
  options: readonly SearchOption[],
  priors: readonly number[],
  context: SearchContext,
  settings: TacticalParameters,
): readonly number[] | undefined {
  const { levelIndex, memory } = context;
  const self = TURN_ORDER.indexOf(context.self);
  const counts = [1, 2, 3].map(
    (offset) => context.remaining[TURN_ORDER[(self + offset) % 4]],
  );
  const deck = unseenCards(memory.unseen);
  if (deck.length !== counts[0] + counts[1] + counts[2]) return undefined;
  const total = hand.size + deck.length;
  const large = total > FULL_CARDS;
  const strict = total > STRICT_CARDS;
  const planner = large
    ? new HandPlanner(levelIndex, uniformGroupCosts())
    : undefined;
  let budget = settings.endgameNodes;
  const own = new HandGraph(hand, levelIndex, planner, strict);
  const mine = options.map((option) => own.nodeOf(option.after));
  const starts = options.map((option) => startAfter(option, context));
  const dice = new Dice(seedOf(options, context));
  const known = new Map<string, HandGraph>();
  const graphOf = (from: number, count: number): HandGraph => {
    const key = deck
      .slice(from, from + count)
      .sort()
      .join();
    let graph = known.get(key);
    if (!graph) {
      graph = new HandGraph(
        dealHand(deck, from, count),
        levelIndex,
        planner,
        strict,
      );
      known.set(key, graph);
      if (large) budget -= graph.moves.length * MOVE_COST;
    }
    return graph;
  };
  // 各家放过的牌型：手里若有现成更大的一手，当时多半会出。
  const passes = counts.flatMap((count, index) => {
    const seat = TURN_ORDER[(self + index + 1) % 4];
    const from = counts.slice(0, index).reduce((sum, item) => sum + item, 0);
    return TELLING.flatMap(([type, size]) => {
      const strength = memory.passedAt(seat, type);
      return strength === undefined || count < size
        ? []
        : [{ from, count, size, strength }];
    });
  });
  /** 当前分牌与过牌记录相符的程度，1 为完全相符。 */
  const plausibility = (): number => {
    let chance = 1;
    for (const { from, count, size, strength } of passes) {
      const held = new Uint8Array(RANK_COUNT);
      for (let index = from; index < from + count; index += 1) {
        const rank = rankOfCode(deck[index]);
        if (rank >= 0) held[rank] += 1;
      }
      if (
        held.some(
          (cards, rank) =>
            cards === size && strengthOf(rank, levelIndex) > strength,
        )
      )
        chance *= 1 - settings.endgameTrust;
    }
    return chance;
  };

  /** rows[i] 是第 i 副假设中各候选的结果；已出局的候选不再计算。 */
  const rows: number[][] = [];
  let active = options.map((_, index) => index);
  let failed = 0;
  let differs = false;
  for (let world = 0; world < settings.endgameWorlds; world += 1) {
    for (let attempt = 0; attempt < REDEALS; attempt += 1) {
      shuffle(deck, dice);
      if (passes.length === 0 || dice.next() < plausibility()) break;
    }
    const graphs = [
      own,
      graphOf(0, counts[0]),
      graphOf(counts[0], counts[1]),
      graphOf(counts[0] + counts[1], counts[2]),
    ];
    const roots = graphs.map((graph) => graph.root);
    const states = active.map((index): SolverState => {
      const { current, holder, turn, finished } = starts[index];
      return {
        nodes: [mine[index], roots[1], roots[2], roots[3]],
        type: current ? typeCode(current) : -1,
        power: current ? powerOf(current) : 0,
        holder,
        turn,
        first: finished[0] ?? -1,
      };
    });
    const solver = new EndgameSolver(
      graphs,
      Math.min(budget, settings.endgameNodes / WORLD_SHARE),
      large,
    );
    const values = solveWorld(solver, states, settings.headBonus);
    if (values) {
      const row: number[] = [];
      active.forEach((index, at) => (row[index] = values[at]));
      rows.push(row);
      if (values.some((value) => value !== values[0])) differs = true;
      active = contenders(rows, active, priors, settings.endgamePrior);
    } else failed += 1;
    budget -= solver.visited;
    if (budget <= 0 || active.length === 1) break;
    if (rows.length === 0 && failed >= HOPELESS) return undefined;
    if (!differs && rows.length >= INDIFFERENT) return undefined;
  }
  if (rows.length < FEWEST_WORLDS) return undefined;
  return priors.map((prior, index) =>
    active.includes(index)
      ? average(rows, index) + settings.endgamePrior * prior
      : Number.NEGATIVE_INFINITY,
  );
}

const average = (rows: readonly (readonly number[])[], index: number) =>
  rows.reduce((sum, row) => sum + row[index], 0) / rows.length;

/** 去掉已明显落后于当前第一名的候选，把计算量留给难分高下的几个。 */
function contenders(
  rows: readonly (readonly number[])[],
  active: readonly number[],
  priors: readonly number[],
  priorWeight: number,
): number[] {
  if (rows.length < FEWEST_WORLDS) return [...active];
  const scoreOf = (index: number) =>
    average(rows, index) + priorWeight * priors[index];
  const leader = active.reduce((best, index) =>
    scoreOf(index) > scoreOf(best) ? index : best,
  );
  return active.filter((index) => {
    const mean = average(rows, leader) - average(rows, index);
    const spread = rows.reduce(
      (sum, row) => sum + (row[leader] - row[index] - mean) ** 2,
      0,
    );
    // 不确定度里加一个常数，避免几副结果碰巧相同就下结论。
    const error = Math.sqrt((spread + 1) / rows.length / rows.length);
    return scoreOf(leader) - scoreOf(index) <= DROP_ERRORS * error;
  });
}

/**
 * 一副假设中各候选的价值；算不完时返回空。
 * 还没人走完时先分胜负，再用剩余的计算量细分升级数；细分不完就都按平均水平计。
 */
function solveWorld(
  solver: EndgameSolver,
  states: readonly SolverState[],
  headBonus: number,
): readonly number[] | undefined {
  const utility = (swing: number) => swing + headBonus * Math.sign(swing);
  if (states[0].first >= 0) {
    const values = states.map((state) => utility(solver.value(state)));
    return solver.exhausted ? undefined : values;
  }
  const wins: boolean[] = [];
  for (const state of states) {
    wins.push(solver.reaches(state, 1));
    if (solver.exhausted) return undefined;
  }
  // 细分升级数不如多看几副假设重要，只给与分胜负相当的计算量。
  solver.limit = Math.min(solver.limit, solver.visited * 2 + FINE_NODES);
  const values = states.map((state, index) =>
    wins[index] ? solver.value(state, 0, 3) : solver.value(state, -3, 0),
  );
  return solver.exhausted
    ? wins.map((win) => utility(win ? 1.5 : -1.5))
    : values.map(utility);
}

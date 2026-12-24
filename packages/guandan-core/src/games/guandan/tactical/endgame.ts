// Shared Guandan core source.
/**
 * 残局精算：剩牌不多时，按公开信息（含由出牌推断的分布）假设若干副隐藏手牌，每副都用完整信息的对抗搜索
 * 求出各候选的最终升级数，取平均后与已有的得分（评估公式或抽样推演）合并。
 *
 * 完整信息搜索假定各家都看得见牌，会低估隐藏信息的作用，所以保留已有的得分作为先验。
 * 计算量按局面数限制，不看时钟；算不完的假设作废，作废太多就沿用已有的得分。
 */
import { EndgameSolver, type SolverState } from "./endgame-solver";
import { HandGraph, powerOf, typeCode } from "./hand-graph";
import type { HandModel } from "./hand-model";
import { HandPlanner, uniformGroupCosts } from "./hand-planner";
import type { TacticalParameters } from "./parameters";
import { Dice } from "./playout";
import { TURN_ORDER } from "./public-memory";
import {
  createDealer,
  seedOf,
  startAfter,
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
/** 总剩牌超过它时，假设牌面之间差别大，按误差给已有得分加权。 */
const NOISY_CARDS = 30;

/** 列出并筛选一种出法的耗时，折合成展开多少个局面。 */
const MOVE_COST = 30;
/** 单家剩牌超过它时，出法太多，不精算。 */
const LARGEST_HAND = 20;

/** 落后超过多少倍的不确定度就不再计算。 */
const DROP_ERRORS = 2;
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
  const seats = [1, 2, 3].map((offset) => TURN_ORDER[(self + offset) % 4]);
  const counts = seats.map((seat) => context.remaining[seat]);
  const { unseen } = memory;
  // 公开记录不全时张数对不上，无法假设出完整的手牌。
  if (unseen.size !== counts[0] + counts[1] + counts[2]) return undefined;
  const total = hand.size + unseen.size;
  const large = total > FULL_CARDS;
  const doubt = total > NOISY_CARDS ? settings.endgameNoise : 0;
  const planner = large
    ? new HandPlanner(levelIndex, uniformGroupCosts())
    : undefined;
  let budget = settings.endgameNodes;
  const own = new HandGraph(hand, levelIndex, planner);
  const mine = options.map((option) => own.nodeOf(option.after));
  const starts = options.map((option) => startAfter(option, context));
  const dice = new Dice(seedOf(options, context));
  const deal = createDealer(memory, seats, counts, dice);
  const known = new Map<string, HandGraph>();
  const graphOf = (held: HandModel): HandGraph => {
    const key = `${held.suits.join("")}${held.wilds}${held.counts[13]}${held.counts[14]}`;
    let graph = known.get(key);
    if (!graph) {
      graph = new HandGraph(held, levelIndex, planner);
      known.set(key, graph);
      if (large) budget -= graph.moves.length * MOVE_COST;
    }
    return graph;
  };

  /** rows[i] 是第 i 副假设中各候选的结果；已出局的候选不再计算。 */
  const rows: number[][] = [];
  let active = options.map((_, index) => index);
  let failed = 0;
  let differs = false;
  for (let world = 0; world < settings.endgameWorlds; world += 1) {
    const graphs = [own, ...deal().map(graphOf)];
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
      active = contenders(
        rows,
        active,
        priors,
        settings.endgamePrior + doubt * noise(rows, active),
      );
    } else failed += 1;
    budget -= solver.visited;
    if (budget <= 0 || active.length === 1) break;
    if (rows.length === 0 && failed >= HOPELESS) return undefined;
    if (!differs && rows.length >= INDIFFERENT) return undefined;
  }
  if (rows.length < FEWEST_WORLDS) return undefined;
  const priorWeight = settings.endgamePrior + doubt * noise(rows, active);
  return priors.map((prior, index) =>
    active.includes(index)
      ? average(rows, index) + priorWeight * prior
      : Number.NEGATIVE_INFINITY,
  );
}

const average = (rows: readonly (readonly number[])[], index: number) =>
  rows.reduce((sum, row) => sum + row[index], 0) / rows.length;

/** 候选之间差距的误差平方，取各候选与第一个的平均；只剩一个候选时为 0。 */
function noise(
  rows: readonly (readonly number[])[],
  active: readonly number[],
): number {
  const [first, ...others] = active;
  if (others.length === 0) return 0;
  let sum = 0;
  for (const index of others) {
    const mean = average(rows, index) - average(rows, first);
    for (const row of rows) sum += (row[index] - row[first] - mean) ** 2;
  }
  return sum / others.length / rows.length ** 2;
}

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

// Shared Guandan core source.
/**
 * 残局精算：剩牌不多时，按公开信息假设若干副隐藏手牌，每副都用完整信息的对抗搜索
 * 求出各候选的最终升级数，取平均后与评估得分合并。
 *
 * 完整信息搜索假定各家都看得见牌，会低估隐藏信息的作用，所以保留评估得分作为先验。
 * 计算量按局面数限制，不看时钟；算不完的假设作废，作废太多就退回评估公式。
 */
import { EndgameSolver, type SolverState } from "./endgame-solver";
import { HandGraph, powerOf, typeCode } from "./hand-graph";
import type { HandModel } from "./hand-model";
import { HandPlanner, uniformGroupCosts } from "./hand-planner";
import type { TacticalParameters } from "./parameters";
import { Dice } from "./playout";
import { TURN_ORDER } from "./public-memory";
import {
  dealHand,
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

/** 是否小到值得精算。 */
export function isEndgame(
  remaining: SearchContext["remaining"],
  settings: TacticalParameters,
): boolean {
  let total = 0;
  for (const seat of TURN_ORDER) total += remaining[seat];
  return settings.endgameWorlds > 0 && total <= settings.endgameCards;
}

/** 返回各候选的综合得分，单位为级，顺序与输入一致；算不出来时返回空。 */
export function solveOptions(
  hand: HandModel,
  options: readonly SearchOption[],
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
  const planner = new HandPlanner(levelIndex, uniformGroupCosts());
  const own = new HandGraph(hand, levelIndex, planner);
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
      );
      known.set(key, graph);
    }
    return graph;
  };

  const totals = options.map(() => 0);
  const values = options.map(() => 0);
  let budget = settings.endgameNodes;
  let solved = 0;
  for (let world = 0; world < settings.endgameWorlds; world += 1) {
    shuffle(deck, dice);
    const graphs = [
      own,
      graphOf(0, counts[0]),
      graphOf(counts[0], counts[1]),
      graphOf(counts[0] + counts[1], counts[2]),
    ];
    const roots = graphs.map((graph) => graph.root);
    const states = starts.map((start, index): SolverState => {
      const { current } = start;
      return {
        nodes: [mine[index], roots[1], roots[2], roots[3]],
        type: current ? typeCode(current) : -1,
        power: current ? powerOf(current) : 0,
        holder: start.holder,
        turn: start.turn,
        first: start.finished[0] ?? -1,
      };
    });
    const solver = new EndgameSolver(
      graphs,
      Math.min(budget, settings.endgameNodes / WORLD_SHARE),
    );
    if (solveWorld(solver, states, settings.headBonus, values)) {
      solved += 1;
      for (let index = 0; index < totals.length; index += 1)
        totals[index] += values[index];
    }
    budget -= solver.visited;
    if (budget <= 0) break;
  }
  if (solved < FEWEST_WORLDS) return undefined;
  return options.map(
    (option, index) =>
      totals[index] / solved + settings.endgamePrior * option.prior,
  );
}

/** 一副假设中各候选的价值；先分胜负再细分升级数，细分算不完时取中间值。 */
function solveWorld(
  solver: EndgameSolver,
  states: readonly SolverState[],
  headBonus: number,
  values: number[],
): boolean {
  const wins: boolean[] = [];
  for (const state of states) {
    wins.push(solver.reaches(state, 1));
    if (solver.exhausted) return false;
  }
  for (let index = 0; index < states.length; index += 1) {
    const value = wins[index]
      ? solver.value(states[index], 0, 3)
      : solver.value(states[index], -3, 0);
    const swing = solver.exhausted ? (wins[index] ? 1.5 : -1.5) : value;
    values[index] = swing + headBonus * Math.sign(swing);
  }
  return true;
}

// Shared Guandan core source.
/** 残局求解器与规则引擎逐步核对：出法、轮转、接风、终局和最优值。 */
import { describe, expect, it } from "vitest";
import { generateDeck, shuffleDeck } from "../../../platform/deck";
import type { Card, Seat } from "../../../platform/types";
import { recognizePatterns, type PatternInterpretation } from "../patterns";
import { projectPublicActions } from "../public-action-projection";
import type { TableGame } from "../table-controller";
import { applyAction, type TurnAction, type TurnState } from "../turns";
import { EndgameSolver, type SolverState } from "./endgame-solver";
import { HandGraph, powerOf, typeCode } from "./hand-graph";
import {
  createHandModel,
  isWildcard,
  rankIndex,
  type LevelRank,
} from "./hand-model";
import { BOMB, Dice } from "./playout";
import type { Play } from "./public-memory";
import {
  describeAction,
  reshuffleHidden,
  scenarioGame,
  type Scenario,
} from "./scenario-testkit";
import { chooseTacticalBotAction, type TacticalView } from "./tactical-bot";

const SEATS: readonly Seat[] = ["east", "north", "west", "south"];
const playOf = (item: PatternInterpretation): Play => ({
  type: item.type,
  size: item.cardIds.length,
  strength: item.comparisonKey.at(-1) ?? 0,
});

const viewOf = ({ state, ...game }: TableGame): TacticalView => ({
  selfSeat: state.current,
  levelRank: game.levelRank ?? "2",
  selfHand: state.hands[state.current].map((id) => game.cardsById.get(id)!),
  highest: state.highest,
  highestSeat: state.highestSeat,
  publicActions: projectPublicActions(game.publicEvents, game.cardsById),
  remainingCardCounts: Object.fromEntries(
    SEATS.map((seat) => [seat, state.hands[seat].length]),
  ) as Record<Seat, number>,
});

interface Deal {
  readonly level: LevelRank;
  readonly byId: ReadonlyMap<string, Card>;
  readonly state: TurnState;
}

/** 从少数几个点数里发牌，使对子、炸弹、顺子和逢人配经常出现。 */
function deal(seed: number, sizes: readonly number[], ranks: number): Deal {
  const dice = new Dice(seed * 7919 + 13);
  const level = (["2", "5", "9", "A"] as const)[Math.floor(dice.next() * 4)];
  const base = Math.floor(dice.next() * (13 - ranks));
  const pool = generateDeck({ deckCount: 2, includeJokers: true }).filter(
    (card) => {
      const rank = rankIndex(card.rank);
      return (
        (rank >= base && rank < base + ranks) ||
        (dice.next() < 0.15 && rank > 12) ||
        (isWildcard(card, level) && dice.next() < 0.5)
      );
    },
  );
  const cards = [...shuffleDeck(pool, seed)];
  const hands = {} as Record<Seat, string[]>;
  SEATS.forEach((seat, index) => {
    hands[seat] = cards.splice(0, sizes[index]).map((card) => card.id);
  });
  const finished = SEATS.filter((seat) => hands[seat].length === 0);
  const active = SEATS.filter((seat) => hands[seat].length > 0);
  const current = active[Math.floor(dice.next() * active.length)];
  return {
    level,
    byId: new Map(pool.map((card) => [card.id, card])),
    state: { hands, current, leader: current, passes: 0, finished },
  };
}

/** 规则引擎认可的全部出法；同牌面只留一种，纯逢人配只按级牌解释。 */
function legalActions({ byId, level }: Deal, state: TurnState): TurnAction[] {
  const actor = state.current;
  const hand = state.hands[actor];
  const actions: TurnAction[] = state.highest ? [{ type: "pass", actor }] : [];
  const seen = new Set<string>();
  for (let mask = 1; mask < 1 << hand.length; mask += 1) {
    const cardIds = hand.filter((_, index) => (mask >> index) & 1);
    if (
      cardIds.length > 6 &&
      new Set(cardIds.map((id) => byId.get(id)!.rank)).size > 2
    )
      continue;
    const cards = cardIds.map((id) => byId.get(id)!);
    const recognized = recognizePatterns(cards, level);
    if (!recognized.ok) continue;
    const pure = cards.every((card) => isWildcard(card, level));
    const faces = cards
      .map((card) => card.rank + card.suit)
      .sort()
      .join();
    for (const interpretation of recognized.interpretations) {
      const key = `${faces}|${interpretation.type}|${interpretation.comparisonKey.join()}`;
      if (seen.has(key) || (pure && interpretation.comparisonKey.at(-1) !== 15))
        continue;
      seen.add(key);
      const action: TurnAction = {
        type: "play",
        actor,
        cardIds,
        interpretation,
      };
      if (applyAction(state, action).ok) actions.push(action);
    }
  }
  return actions;
}

const step = (state: TurnState, action: TurnAction): TurnState => {
  const result = applyAction(state, action);
  if (!result.ok) throw new Error(result.code);
  return result.state;
};

function swingOf(finish: readonly Seat[]): number {
  const place = finish.indexOf(SEATS[(SEATS.indexOf(finish[0]) + 2) % 4]);
  const gain = 4 - place;
  return SEATS.indexOf(finish[0]) % 2 === 0 ? gain : -gain;
}

const modelOf = ({ byId, level }: Deal, ids: readonly string[]) =>
  createHandModel(
    ids.map((id) => byId.get(id)!),
    level,
  );

function toSolver(
  game: Deal,
  graphs: readonly HandGraph[],
  state: TurnState,
): SolverState {
  const play = state.highest && playOf(state.highest);
  return {
    nodes: SEATS.map((seat, index) =>
      graphs[index].nodeOf(modelOf(game, state.hands[seat])),
    ),
    type: play ? typeCode(play) : -1,
    power: play ? powerOf(play) : 0,
    holder: play ? SEATS.indexOf(state.highestSeat!) : 0,
    turn: SEATS.indexOf(state.current),
    first: state.finished.length > 0 ? SEATS.indexOf(state.finished[0]) : -1,
  };
}

const graphsOf = (game: Deal) =>
  SEATS.map(
    (seat) =>
      new HandGraph(
        modelOf(game, game.state.hands[seat]),
        rankIndex(game.level),
      ),
  );

/** 无剪枝、无置换表的穷举，全程使用规则引擎。 */
function exhaustive(game: Deal, state: TurnState): number {
  if (state.completed) return swingOf(state.finished);
  const values = legalActions(game, state).map((action) =>
    exhaustive(game, step(state, action)),
  );
  return SEATS.indexOf(state.current) % 2 === 0
    ? Math.max(...values)
    : Math.min(...values);
}

describe("残局求解器", () => {
  it("很小的残局：结果与规则引擎穷举一致", () => {
    const sizes = [
      [2, 2, 1, 2],
      [1, 2, 2, 2],
      [2, 3, 0, 3],
      [0, 3, 2, 3],
      [4, 0, 0, 4],
      [3, 1, 1, 2],
    ];
    for (let seed = 1; seed <= 60; seed += 1) {
      const game = deal(seed, sizes[seed % sizes.length], 4);
      const graphs = graphsOf(game);
      const solver = new EndgameSolver(graphs, 1e9);
      expect(
        solver.value(toSolver(game, graphs, game.state)),
        `种子 ${seed}`,
      ).toBe(exhaustive(game, game.state));
    }
  }, 120_000);

  it("较大的残局：每一步的最优值等于规则引擎各后续局面的最优值", () => {
    const sizes = [
      [6, 5, 6, 5],
      [8, 7, 0, 7],
      [5, 5, 7, 4],
      [8, 4, 5, 5],
    ];
    let checked = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const game = deal(1000 + seed, sizes[seed % sizes.length], 6);
      const graphs = graphsOf(game);
      const solver = new EndgameSolver(graphs, 1e9);
      const dice = new Dice(seed);
      let state = game.state;
      while (!state.completed) {
        const actions = legalActions(game, state);
        const children = actions.map((action) => step(state, action));
        const doubled = (after: TurnState) =>
          after.finished.length === 2 &&
          SEATS.indexOf(after.finished[0]) % 2 ===
            SEATS.indexOf(after.finished[1]) % 2;
        const over = (after: TurnState) => after.completed || doubled(after);
        const scoreOf = (after: TurnState) =>
          after.completed
            ? swingOf(after.finished)
            : doubled(after)
              ? SEATS.indexOf(after.finished[0]) % 2 === 0
                ? 3
                : -3
              : solver.value(toSolver(game, graphs, after));
        const values = children.map(scoreOf);
        const best =
          SEATS.indexOf(state.current) % 2 === 0
            ? Math.max(...values)
            : Math.min(...values);
        const here = toSolver(game, graphs, state);
        expect(solver.value(here), `种子 ${seed}`).toBe(best);
        for (const target of [-2, -1, 1, 2, 3])
          expect(solver.reaches(here, target)).toBe(best >= target);
        checked += 1;
        state = children[Math.floor(dice.next() * children.length)];
        if (over(state)) break;
      }
    }
    expect(checked).toBeGreaterThan(80);
  }, 120_000);

  it("同一残局重复求解，展开的局面数完全相同", () => {
    const game = deal(3, [9, 8, 9, 8], 9);
    const graphs = graphsOf(game);
    const visited = [1, 2, 3].map(() => {
      const solver = new EndgameSolver(graphs, 20_000);
      solver.value(toSolver(game, graphs, game.state));
      return solver.visited;
    });
    expect(visited[0]).toBeGreaterThan(1000);
    expect(new Set(visited).size).toBe(1);
  });

  it("手牌图的出法与规则引擎一致（含逢人配与同花顺）", () => {
    for (let seed = 1; seed <= 30; seed += 1) {
      const game = deal(5000 + seed, [11, 1, 1, 1], 7);
      const state = { ...game.state, current: SEATS[0], leader: SEATS[0] };
      const graph = new HandGraph(
        modelOf(game, state.hands.east),
        rankIndex(game.level),
      );
      const expected = new Set(
        legalActions(game, state).map((action) => {
          if (action.type === "pass") return "pass";
          const play = playOf(action.interpretation);
          return `${typeCode(play)}:${powerOf(play)}:${play.size}`;
        }),
      );
      const actual = new Set(
        graph.expand(graph.root).map((index) => {
          const { type, power, size } = graph.moves[index];
          return `${type}:${power}:${size}`;
        }),
      );
      // 单张逢人配以外，图里不含更弱的重复解释，所以两边的种类应完全相同。
      expect([...actual].sort(), `种子 ${seed}`).toEqual([...expected].sort());
      expect(graph.moves.some((move) => move.type > BOMB)).toBe(false);
    }
  }, 120_000);

  it("接入后：残局选择可复现，且与其他三家的真实手牌无关", () => {
    const base: Scenario = {
      level: "7",
      hand: "3s 3d 9c 9d 9h Ks Kd As sj 7h",
      counts: { east: 9, north: 8, west: 10 },
    };
    const scenarios: readonly Scenario[] = [
      base,
      { ...base, table: { seat: "west", cards: "5s 5d" } },
      { ...base, counts: { east: 6, north: 0, west: 7 } },
      { ...base, counts: { east: 0, north: 8, west: 5 } },
    ];
    const choose = (game: TableGame) =>
      describeAction(game, chooseTacticalBotAction(viewOf(game))?.action);
    const first = scenarios.map((item) => choose(scenarioGame(item)));
    // 倒序再算一遍：先前的计算不能影响后面的结果。
    const again = [...scenarios].reverse().map((item) => {
      const game = scenarioGame(item);
      expect(choose(reshuffleHidden(game, 99))).toBe(choose(game));
      return choose(game);
    });
    expect(again.reverse()).toEqual(first);
  });
});

/**
 * 新旧策略对战：同一副牌打两次、互换座位，抵消牌运和首出优势。
 * 事件格式与正式游戏相同（`action.applied`），两边都有正常的记牌信息。
 */
import {
  applyAction,
  chooseNormalVNextBotAction,
  createBotView,
  createTableGame,
  projectPublicActions,
  type Card,
  type Event,
  type Rank,
  type Seat,
  type TableGame,
  type TurnAction
} from "@card-game/guandan-core";
import { getArenaLegalActions } from "./strategy-arena-legal";

type LevelRank = Exclude<Rank, "small-joker" | "big-joker">;
export type ArenaTeam = "eastWest" | "northSouth";
export interface ArenaStrategy {
  readonly name: string;
  readonly choose: (game: TableGame) => ArenaDecision | undefined;
}
export interface ArenaDecision {
  readonly action: TurnAction;
  /** 新策略未给出合法动作、由旧策略代打。 */
  readonly fallback?: boolean;
}

export const SEATS: readonly Seat[] = ["east", "north", "west", "south"];
const LEVELS: readonly LevelRank[] = [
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
const BOMBS = new Set(["normal-bomb", "straight-flush", "four-jokers"]);
const MAX_ACTIONS = 600;
export const teamOf = (seat: Seat): ArenaTeam =>
  seat === "east" || seat === "west" ? "eastWest" : "northSouth";

export function handOf(game: TableGame, seat: Seat): readonly Card[] {
  return game.state.hands[seat].flatMap((id) => {
    const card = game.cardsById.get(id);
    return card ? [card] : [];
  });
}

/** 旧策略：与 `table-controller.ts` 相同的 BotView，只把合法动作换成等价的加速枚举。 */
export const normalVNextStrategy: ArenaStrategy = {
  name: "normal-vNext",
  choose(game) {
    const seat = game.state.current;
    const levelRank = game.levelRank ?? "2";
    const hand = handOf(game, seat);
    const decision = chooseNormalVNextBotAction(
      createBotView({
        selfSeat: seat,
        leader: game.state.leader,
        highestSeat: game.state.highestSeat,
        levelRank,
        hand,
        publicEvents: game.publicEvents,
        publicActions: projectPublicActions(game.publicEvents, game.cardsById),
        remainingCardCounts: Object.fromEntries(
          SEATS.map((item) => [item, game.state.hands[item].length])
        ) as Record<Seat, number>,
        legalActions: getArenaLegalActions({ state: game.state, selfHand: hand, levelRank })
      })
    );
    return decision && { action: decision.action };
  }
};

export interface SideStats {
  decisions: number;
  decisionMs: number[];
  fallbacks: number;
  /** 队友持权时的次数 / 其中选择跟牌的次数。 */
  teammateHolds: number;
  teammateFollows: number;
  /** 对手只剩 1–8 张且持权时的次数 / 其中选择压牌的次数。 */
  blockChances: number;
  blocks: number;
  bombs: number;
  /** 对手最少还有 15 张以上时，用炸弹压非炸弹的次数。 */
  earlyBombs: number;
  bombedTeammate: number;
}
export const emptySideStats = (): SideStats => ({
  decisions: 0,
  decisionMs: [],
  fallbacks: 0,
  teammateHolds: 0,
  teammateFollows: 0,
  blockChances: 0,
  blocks: 0,
  bombs: 0,
  earlyBombs: 0,
  bombedTeammate: 0
});

export interface ArenaGameResult {
  readonly seed: number;
  readonly finish: readonly Seat[];
  readonly actions: number;
  readonly error?: string;
}

export function dealFor(seed: number): { readonly levelRank: LevelRank; readonly leader: Seat } {
  return { levelRank: LEVELS[seed % LEVELS.length], leader: SEATS[Math.floor(seed / 13) % 4] };
}

function record(stats: SideStats, game: TableGame, action: TurnAction): void {
  const { highest, highestSeat, current } = game.state;
  const isBomb = action.type === "play" && BOMBS.has(action.interpretation.type);
  if (isBomb) stats.bombs += 1;
  if (!highest || !highestSeat) return;
  if (teamOf(highestSeat) === teamOf(current)) {
    stats.teammateHolds += 1;
    if (action.type === "play") stats.teammateFollows += 1;
    if (isBomb && game.state.hands[current].length > action.cardIds.length)
      stats.bombedTeammate += 1;
    return;
  }
  const holderCards = game.state.hands[highestSeat].length;
  if (holderCards >= 1 && holderCards <= 8) {
    stats.blockChances += 1;
    if (action.type === "play") stats.blocks += 1;
  }
  const fewest = Math.min(
    ...SEATS.filter((seat) => teamOf(seat) !== teamOf(current))
      .map((seat) => game.state.hands[seat].length)
      .filter((count) => count > 0)
  );
  if (isBomb && !BOMBS.has(highest.type) && fewest >= 15) stats.earlyBombs += 1;
}

export function playArenaGame(
  seed: number,
  strategies: Readonly<Record<ArenaTeam, ArenaStrategy>>,
  stats: Readonly<Record<ArenaTeam, SideStats>>,
  onDecision?: (game: TableGame, action: TurnAction) => void
): ArenaGameResult {
  let game = createTableGame(seed, dealFor(seed));
  const events: Event[] = [];
  let actions = 0;
  const fail = (error: string): ArenaGameResult => ({
    seed,
    finish: game.state.finished,
    actions,
    error
  });
  while (!game.state.completed) {
    if (actions >= MAX_ACTIONS) return fail("max_actions_exceeded");
    const team = teamOf(game.state.current);
    const started = performance.now();
    const decision = strategies[team].choose(game);
    const side = stats[team];
    side.decisionMs.push(performance.now() - started);
    side.decisions += 1;
    if (!decision) return fail(`${strategies[team].name}: no_action`);
    if (decision.fallback) side.fallbacks += 1;
    record(side, game, decision.action);
    onDecision?.(game, decision.action);
    const result = applyAction(game.state, decision.action);
    if (!result.ok) return fail(`${strategies[team].name}: ${result.code}`);
    events.push({
      sequence: actions,
      type: "action.applied",
      actorId: decision.action.actor,
      payload: { action: decision.action }
    });
    game = { ...game, state: result.state, publicEvents: [...events] };
    actions += 1;
  }
  return { seed, finish: game.state.finished, actions };
}

/** 一局的升级数：正数属于 A 方，负数属于对方。 */
export function levelSwing(finish: readonly Seat[], side: ArenaTeam): number {
  const winner = teamOf(finish[0]);
  const partnerPlace = finish.findIndex((seat, index) => index > 0 && teamOf(seat) === winner);
  const gain = partnerPlace === 1 ? 3 : partnerPlace === 2 ? 2 : 1;
  return winner === side ? gain : -gain;
}

export interface PairResult {
  readonly seed: number;
  /** A 方在两局中的头游次数（0–2）、双上次数、被双上次数和净升级。 */
  readonly wins: number;
  readonly doubleWins: number;
  readonly doubleLosses: number;
  readonly swing: number;
  readonly actions: number;
  readonly errors: readonly string[];
}

export function playPair(
  seed: number,
  a: ArenaStrategy,
  b: ArenaStrategy,
  statsA: SideStats,
  statsB: SideStats
): PairResult {
  const total = { wins: 0, doubleWins: 0, doubleLosses: 0, swing: 0, actions: 0 };
  const errors: string[] = [];
  for (const side of ["eastWest", "northSouth"] as const) {
    const other: ArenaTeam = side === "eastWest" ? "northSouth" : "eastWest";
    const result = playArenaGame(
      seed,
      { [side]: a, [other]: b } as Record<ArenaTeam, ArenaStrategy>,
      { [side]: statsA, [other]: statsB } as Record<ArenaTeam, SideStats>
    );
    total.actions += result.actions;
    if (result.error) {
      errors.push(`seed=${seed} A=${side}: ${result.error}`);
      continue;
    }
    const swing = levelSwing(result.finish, side);
    total.swing += swing;
    if (swing > 0) total.wins += 1;
    if (swing === 3) total.doubleWins += 1;
    if (swing === -3) total.doubleLosses += 1;
  }
  return { seed, ...total, errors };
}

export interface Estimate {
  readonly mean: number;
  readonly low: number;
  readonly high: number;
}
/** 以“一副牌”为独立单位的均值与 95% 置信区间。 */
export function estimate(values: readonly number[]): Estimate {
  const mean = values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
  if (values.length < 2) return { mean, low: Number.NEGATIVE_INFINITY, high: Infinity };
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  const margin = 1.96 * Math.sqrt(variance / values.length);
  return { mean, low: mean - margin, high: mean + margin };
}

export function mergeSideStats(all: readonly SideStats[]): SideStats {
  const merged = emptySideStats();
  for (const item of all) {
    for (const value of item.decisionMs) merged.decisionMs.push(value);
    for (const key of Object.keys(merged) as (keyof SideStats)[])
      if (key !== "decisionMs") merged[key] += item[key];
  }
  return merged;
}

export function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

export function summarizePairs(pairs: readonly PairResult[]) {
  const usable = pairs.filter((pair) => pair.errors.length === 0);
  return {
    deals: pairs.length,
    games: pairs.length * 2,
    errors: pairs.flatMap((pair) => pair.errors),
    headRate: estimate(usable.map((pair) => pair.wins / 2)),
    doubleWinRate: estimate(usable.map((pair) => pair.doubleWins / 2)),
    doubleLossRate: estimate(usable.map((pair) => pair.doubleLosses / 2)),
    levelSwingPerGame: estimate(usable.map((pair) => pair.swing / 2)),
    actionsPerGame: usable.reduce((sum, pair) => sum + pair.actions, 0) / (2 * usable.length || 1)
  };
}

/**
 * 整场比赛：从 2 打到过 A，含进贡、还贡和抗贡，走与产品相同的赛局流程。
 * 同一种子双方换边各打一场。还贡按各自版本的选法：P9-12 之前一律还最小的牌（--b-return=lowest）。
 * 用法（在 frontend 目录）：npx vite-node --script scripts/strategy-match.ts -- --a=current --b=P8-06 --b-return=lowest --start=64200000 --matches=20
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyTableSessionAction,
  automatedTributeChoice,
  createTableSession,
  getReturnChoices,
  matchWinner,
  pendingTributeSeats,
  prepareNextTableSession,
  submitReturn,
  submitTribute,
  type Seat,
  type TableSession
} from "@card-game/guandan-core";
import { resolveContestant } from "./strategy-arena-contestants";
import {
  estimate,
  SEATS,
  teamOf,
  type ArenaStrategy,
  type ArenaTeam
} from "./strategy-arena-runner";
import { tacticalStrategy, type TacticalModule } from "./strategy-arena-strategies";

const option = (name: string, fallback: string) =>
  process.argv.find((part) => part.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const start = Number(option("start", "64200000"));
const matches = Number(option("matches", "10"));
/** 一场最多打这么多局，防止互相卡在 A 时无限拖长；打满按未分胜负计。 */
const MOST_ROUNDS = 80;
const outDir = resolve(import.meta.dirname, "../../temp/strategy-arena");
mkdirSync(outDir, { recursive: true });

interface Side {
  readonly strategy: ArenaStrategy;
  readonly lowestReturn: boolean;
}
async function load(side: "a" | "b", fallback: string): Promise<Side> {
  const text = option(side, fallback);
  const { name, module } = await resolveContestant(text, outDir);
  if (!module) throw new Error(`${text} 不能用于整场比赛`);
  return {
    strategy: tacticalStrategy(name, (await import(pathToFileURL(module).href)) as TacticalModule),
    lowestReturn: option(`${side}-return`, "") === "lowest"
  };
}
const a = await load("a", "current");
const b = await load("b", "P8-06");

const ORDER = ["2", "3", "4", "5", "6", "7", "8", "9", "10"];
function lowestReturn(session: TableSession, seat: Seat): string {
  const rank = (id: string) => ORDER.indexOf(session.game.cardsById.get(id)?.rank ?? "");
  return [...getReturnChoices(session, seat)].sort(
    (left, right) => rank(left) - rank(right) || left.localeCompare(right)
  )[0];
}

function finishTribute(initial: TableSession, sides: Record<ArenaTeam, Side>): TableSession {
  let session = initial;
  for (let seats = pendingTributeSeats(session); seats.length > 0;) {
    const seat = seats[0];
    const choice = automatedTributeChoice(session, seat);
    if (!choice) throw new Error(`${seat} 没有可交的牌`);
    if (choice.kind === "tribute") session = submitTribute(session, seat, choice.cardId, SEATS);
    else {
      const cardId = sides[teamOf(seat)].lowestReturn ? lowestReturn(session, seat) : choice.cardId;
      session = submitReturn(session, seat, cardId, SEATS);
    }
    seats = pendingTributeSeats(session);
  }
  return session;
}

/** 返回胜方；rounds 为局数，heads 为各队拿头游的局数。 */
function playMatch(seed: number, sides: Record<ArenaTeam, Side>) {
  let session = createTableSession(seed);
  const heads: Record<ArenaTeam, number> = { eastWest: 0, northSouth: 0 };
  for (let round = 1; round <= MOST_ROUNDS; round += 1) {
    while (!session.game.state.completed) {
      const decision = sides[teamOf(session.game.state.current)].strategy.choose(session.game);
      const result = decision && applyTableSessionAction(session, decision.action);
      if (!result?.ok) throw new Error(`种子 ${seed} 第 ${round} 局出牌失败`);
      session = result.session;
    }
    heads[teamOf(session.game.state.finished[0])] += 1;
    const winner = matchWinner(session);
    if (winner) return { winner, rounds: round, heads };
    session = finishTribute(prepareNextTableSession(session, SEATS), sides);
  }
  return { winner: undefined, rounds: MOST_ROUNDS, heads };
}

const wins: number[] = [];
let rounds = 0;
let headsA = 0;
let unfinished = 0;
for (let seed = start; seed < start + matches; seed += 1) {
  let won = 0;
  for (const side of ["northSouth", "eastWest"] as const) {
    const other: ArenaTeam = side === "eastWest" ? "northSouth" : "eastWest";
    const result = playMatch(seed, { [side]: a, [other]: b } as Record<ArenaTeam, Side>);
    if (!result.winner) unfinished += 1;
    won += result.winner === side ? 1 : result.winner ? 0 : 0.5;
    rounds += result.rounds;
    headsA += result.heads[side];
  }
  wins.push(won / 2);
}
const { mean, low, high } = estimate(wins);
const percent = (value: number) => (value * 100).toFixed(1);
console.log(
  JSON.stringify({ start, wins, rounds, headsA, unfinished }) +
    `\n${a.strategy.name} 对 ${b.strategy.name}：${matches} 个种子、${matches * 2} 场；` +
    `整场胜率 ${percent(mean)}%（${percent(low)}–${percent(high)}），平均每场 ${(rounds / matches / 2).toFixed(1)} 局，` +
    `头游率 ${percent(headsA / rounds)}%，未分胜负 ${unfinished}`
);

// Shared Guandan core source.
import type { Card, Rank, Seat } from "../../platform/types";
import { isDoubleDown, isRoundOver } from "./turns";

const LEVELS: readonly Exclude<Rank, "small-joker" | "big-joker">[] = [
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
  "A",
];

export interface MatchLevels {
  readonly northSouth: Exclude<Rank, "small-joker" | "big-joker">;
  readonly eastWest: Exclude<Rank, "small-joker" | "big-joker">;
}

export type MatchTeam = keyof MatchLevels;

export interface TributeObligation {
  readonly from: Seat;
  readonly to: Seat;
  readonly cardId: string;
}

export interface TributePlan {
  readonly kind: "none" | "single" | "double";
  readonly antiTribute: boolean;
  readonly proof: readonly string[];
  /** 双下时第一项是贡给头游的那家，也就是下一局先出的人。 */
  readonly obligations: readonly TributeObligation[];
}

function teamOf(seat: Seat): MatchTeam {
  return seat === "north" || seat === "south" ? "northSouth" : "eastWest";
}

function teammateOf(seat: Seat): Seat {
  return { east: "west", west: "east", south: "north", north: "south" }[
    seat
  ] as Seat;
}

/** 出牌顺序中的下一家：南 → 东 → 北 → 西。 */
function nextSeat(seat: Seat): Seat {
  return { east: "north", north: "west", west: "south", south: "east" }[
    seat
  ] as Seat;
}

function nextLevel(
  level: MatchLevels[keyof MatchLevels],
  delta: number,
): MatchLevels[keyof MatchLevels] {
  return LEVELS[Math.min(LEVELS.indexOf(level) + delta, LEVELS.length - 1)];
}

export function levelForLeader(
  levels: MatchLevels,
  leader: Seat,
): MatchLevels[keyof MatchLevels] {
  return levels[teamOf(leader)];
}

export function levelsAfterRound(
  levels: MatchLevels,
  finish: readonly Seat[],
): MatchLevels {
  const winnerTeam = teamOf(finish[0]);
  const delta = isDoubleDown(finish)
    ? 3
    : finish[2] === teammateOf(finish[0])
      ? 2
      : 1;
  return { ...levels, [winnerTeam]: nextLevel(levels[winnerTeam], delta) };
}

/**
 * 打 A 过关即赢得整场：打的是本方的 A，本队有人拿头游，且对家不是末游。
 * `levelOwner` 是上一局的头游，本局打的就是他那一方的级；首局没有。
 */
export function winnerAfterRound(
  levels: MatchLevels,
  levelOwner: Seat | undefined,
  finish: readonly Seat[],
): MatchTeam | undefined {
  if (!levelOwner || !isRoundOver(finish)) return undefined;
  const team = teamOf(finish[0]);
  return team === teamOf(levelOwner) &&
    levels[team] === "A" &&
    finish[3] !== teammateOf(finish[0])
    ? team
    : undefined;
}

function value(card: Card, level: MatchLevels[keyof MatchLevels]): number {
  if (card.rank === "big-joker") return 17;
  if (card.rank === "small-joker") return 16;
  if (card.rank === level) return 15;
  return LEVELS.indexOf(card.rank) + 2;
}

function highestTributeCard(
  hand: readonly Card[],
  level: MatchLevels[keyof MatchLevels],
): Card | undefined {
  return [...hand]
    .filter((card) => !(card.rank === level && card.suit === "hearts"))
    .sort(
      (a, b) => value(b, level) - value(a, level) || a.id.localeCompare(b.id),
    )[0];
}

function bigJokers(hand: readonly Card[]): readonly Card[] {
  return hand.filter((card) => card.rank === "big-joker");
}

/** `finish` 为上一局名次；双下只需头游和二游。 */
export function createTributePlan(
  level: MatchLevels[keyof MatchLevels],
  finish: readonly Seat[],
  hands: Readonly<Record<Seat, readonly Card[]>>,
): TributePlan {
  const head = finish[0];
  const second = finish[1];
  const double = isDoubleDown(finish);
  // 双下的两位输家没有名次之分，按座次排：头游的下家在前。
  const loserSeats = double ? [nextSeat(head), nextSeat(second)] : [finish[3]];
  const proof = loserSeats
    .flatMap((seat) => bigJokers(hands[seat]))
    .slice(0, 2);
  if (proof.length === 2)
    return {
      kind: "none",
      antiTribute: true,
      proof: proof.map((card) => card.id),
      obligations: [],
    };

  const tributes = loserSeats
    .map((from) => ({ from, card: highestTributeCard(hands[from], level) }))
    .filter(
      (entry): entry is { from: Seat; card: Card } => entry.card !== undefined,
    );
  if (!double)
    return {
      kind: "single",
      antiTribute: false,
      proof: [],
      obligations: [
        { from: tributes[0].from, to: head, cardId: tributes[0].card.id },
      ],
    };
  // 排序是稳定的：两张一样大时，头游的下家仍在前，贡给头游。
  const [high, low] = [...tributes].sort(
    (a, b) => value(b.card, level) - value(a.card, level),
  );
  return {
    kind: "double",
    antiTribute: false,
    proof: [],
    obligations: [
      { from: high.from, to: head, cardId: high.card.id },
      { from: low.from, to: second, cardId: low.card.id },
    ],
  };
}

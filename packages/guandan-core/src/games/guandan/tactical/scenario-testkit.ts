// Shared Guandan core source.
/**
 * 测试专用：用简短牌面搭出一个与正式游戏结构相同的局面。
 * 未指定的牌由固定种子分给其他玩家，多余的作为“已经打出”的公开牌。
 */
import { generateDeck, shuffleDeck } from "../../../platform/deck";
import type { Card, Event, Rank, Seat, Suit } from "../../../platform/types";
import { recognizePatterns } from "../patterns";
import type { TableGame } from "../table-controller";
import type { TurnAction } from "../turns";

type LevelRank = Exclude<Rank, "small-joker" | "big-joker">;
const TURN_ORDER: readonly Seat[] = ["east", "north", "west", "south"];
const SUIT_BY_LETTER: Readonly<Record<string, Suit>> = {
  s: "spades",
  h: "hearts",
  d: "diamonds",
  c: "clubs",
};

export interface Scenario {
  readonly level?: LevelRank;
  /** 轮到谁出牌，默认南家。 */
  readonly self?: Seat;
  /** 例："3s 4h 10d sj bj"。 */
  readonly hand: string;
  readonly counts: Readonly<Partial<Record<Seat, number>>>;
  /** 桌面当前最大的牌；缺省表示自己领牌。 */
  readonly table?: { readonly seat: Seat; readonly cards: string };
  readonly seed?: number;
}

function draw(deck: Card[], token: string): Card {
  const wanted =
    token === "sj" || token === "bj"
      ? {
          rank: token === "sj" ? "small-joker" : "big-joker",
          suit: "joker" as Suit,
        }
      : { rank: token.slice(0, -1), suit: SUIT_BY_LETTER[token.slice(-1)] };
  const index = deck.findIndex(
    (card) => card.rank === wanted.rank && card.suit === wanted.suit,
  );
  if (index < 0) throw new Error(`牌例写错：没有更多的 ${token}`);
  return deck.splice(index, 1)[0];
}
const drawAll = (deck: Card[], text: string) =>
  text
    .trim()
    .split(/\s+/)
    .map((token) => draw(deck, token));

/** 按记号取牌，不关心其余局面；供理牌测试使用。 */
export function cardsOf(text: string): readonly Card[] {
  return drawAll(
    [...generateDeck({ deckCount: 2, includeJokers: true })],
    text,
  );
}

export function scenarioGame(scenario: Scenario): TableGame {
  const self = scenario.self ?? "south";
  const levelRank = scenario.level ?? "2";
  const all = generateDeck({ deckCount: 2, includeJokers: true });
  const deck = [...all];
  const own = drawAll(deck, scenario.hand);
  const tableCards = scenario.table ? drawAll(deck, scenario.table.cards) : [];
  const rest = [...shuffleDeck(deck, scenario.seed ?? 1)];
  const hands = {} as Record<Seat, string[]>;
  for (const seat of TURN_ORDER)
    hands[seat] =
      seat === self
        ? own.map((card) => card.id)
        : rest.splice(0, scenario.counts[seat] ?? 0).map((card) => card.id);

  const events: Event[] = [];
  const publish = (action: TurnAction) =>
    events.push({
      sequence: events.length,
      type: "action.applied",
      actorId: action.actor,
      payload: { action },
    });
  const play = (actor: Seat, cards: readonly Card[]): TurnAction => {
    const recognized = recognizePatterns(cards, levelRank);
    if (!recognized.ok) throw new Error("牌例写错：桌面牌不是合法牌型");
    return {
      type: "play",
      actor,
      cardIds: cards.map((card) => card.id),
      interpretation: recognized.interpretations[0],
    };
  };
  rest.forEach((card, index) => publish(play(TURN_ORDER[index % 4], [card])));

  const finished = TURN_ORDER.filter((seat) => hands[seat].length === 0);
  let passes = 0;
  let last: Extract<TurnAction, { type: "play" }> | undefined;
  if (scenario.table) {
    const action = play(scenario.table.seat, tableCards);
    if (action.type === "play") last = action;
    publish(action);
    let seat = scenario.table.seat;
    for (;;) {
      seat = TURN_ORDER[(TURN_ORDER.indexOf(seat) + 1) % 4];
      if (seat === self) break;
      if (finished.includes(seat)) continue;
      publish({ type: "pass", actor: seat });
      passes += 1;
    }
  }
  return {
    cardsById: new Map(all.map((card) => [card.id, card])),
    levelRank,
    publicEvents: events,
    state: {
      hands,
      current: self,
      leader: scenario.table?.seat ?? self,
      passes,
      finished,
      ...(last
        ? { highest: last.interpretation, highestSeat: scenario.table!.seat }
        : {}),
    },
  };
}

/** 重新分配其他三家的隐藏手牌；公开信息和自己的手牌不变。 */
export function reshuffleHidden(game: TableGame, seed: number): TableGame {
  const self = game.state.current;
  const others = TURN_ORDER.filter((seat) => seat !== self);
  const hidden = shuffleDeck(
    others.flatMap((seat) =>
      game.state.hands[seat].map((id) => game.cardsById.get(id)!),
    ),
    seed,
  ).map((card) => card.id);
  const hands = { ...game.state.hands } as Record<Seat, readonly string[]>;
  for (const seat of others)
    hands[seat] = hidden.splice(0, game.state.hands[seat].length);
  return { ...game, state: { ...game.state, hands } };
}

/** 把动作写成便于断言的文字，如 "pair:9 9"、"pass"。 */
export function describeAction(
  game: TableGame,
  action: TurnAction | undefined,
): string {
  if (!action) return "none";
  if (action.type === "pass") return "pass";
  const ranks = action.cardIds
    .map((id) => game.cardsById.get(id)!.rank)
    .sort()
    .join(" ");
  return `${action.interpretation.type}:${ranks}`;
}

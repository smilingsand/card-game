/** 自我对局牌谱的读写与重放，供训练脚本共用。 */
import type { Card, Rank, Seat } from "../../packages/guandan-core/src/platform/types";
import { recognizePatterns } from "../../packages/guandan-core/src/games/guandan/patterns";
import type { PublicActionProjection } from "../../packages/guandan-core/src/games/guandan/public-action-projection";
import type { TableGame } from "../../packages/guandan-core/src/games/guandan/table-controller";
import type { TacticalView } from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import type { TurnAction, TurnState } from "../../packages/guandan-core/src/games/guandan/turns";

type LevelRank = Exclude<Rank, "small-joker" | "big-joker">;
const SEATS: readonly Seat[] = ["east", "north", "west", "south"];
const LEVELS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"] as const;

/** 与擂台相同：级牌和首出者随种子轮换。 */
export const dealOf = (seed: number): { levelRank: LevelRank; leader: Seat } => ({
  levelRank: LEVELS[seed % LEVELS.length],
  leader: SEATS[Math.floor(seed / 13) % 4]
});

export interface GameLog {
  readonly seed: number;
  /** 0 为过牌；否则 [第几种牌型解释, ...牌在排序后牌堆中的下标]。 */
  readonly actions: (0 | number[])[];
  /** 偏离首选的动作下标。 */
  readonly explored: number[];
  finish: readonly Seat[];
}

/** 一桌牌：当前状态加公开记录。 */
export class Table {
  state: TurnState;
  readonly level: LevelRank;
  readonly deck: readonly Card[];
  private readonly index: ReadonlyMap<string, number>;
  private readonly actions: PublicActionProjection[] = [];
  constructor(readonly game: TableGame) {
    this.state = game.state;
    this.level = game.levelRank ?? "2";
    this.deck = [...game.cardsById.values()].sort((left, right) => (left.id < right.id ? -1 : 1));
    this.index = new Map(this.deck.map((card, index) => [card.id, index]));
  }
  /** 从当前局面分出一桌，之后互不影响。 */
  fork(): Table {
    const copy = new Table(this.game);
    copy.state = this.state;
    copy.actions.push(...this.actions);
    return copy;
  }
  hand(seat: Seat): readonly Card[] {
    return this.state.hands[seat].map((id) => this.game.cardsById.get(id)!);
  }
  indexOf(id: string): number {
    return this.index.get(id)!;
  }
  view(): TacticalView {
    const { hands, current, highest, highestSeat } = this.state;
    return {
      selfSeat: current,
      levelRank: this.level,
      selfHand: this.hand(current),
      highest,
      highestSeat,
      publicActions: [...this.actions],
      remainingCardCounts: {
        east: hands.east.length,
        north: hands.north.length,
        west: hands.west.length,
        south: hands.south.length
      }
    };
  }
  advance(action: TurnAction, state: TurnState): void {
    this.actions.push({
      sequence: this.actions.length,
      actor: action.actor,
      type: action.type,
      cards:
        action.type === "pass" ? [] : action.cardIds.map((id) => this.game.cardsById.get(id)!),
      ...(action.type === "play" ? { patternType: action.interpretation.type } : {})
    });
    this.state = state;
  }
}

export function encodeAction(action: TurnAction, table: Table): 0 | number[] {
  if (action.type === "pass") return 0;
  const cards = action.cardIds.map((id) => table.game.cardsById.get(id)!);
  const recognized = recognizePatterns(cards, table.level);
  const { type, comparisonKey } = action.interpretation;
  const which = recognized.ok
    ? recognized.interpretations.findIndex(
        (item) => item.type === type && item.comparisonKey.at(-1) === comparisonKey.at(-1)
      )
    : -1;
  return [which, ...action.cardIds.map((id) => table.indexOf(id))];
}

export function decodeAction(code: 0 | number[], table: Table): TurnAction {
  const actor = table.state.current;
  if (code === 0) return { type: "pass", actor };
  const cards = code.slice(1).map((index) => table.deck[index]);
  const recognized = recognizePatterns(cards, table.level);
  if (!recognized.ok) throw new Error("牌谱无法识别");
  return {
    type: "play",
    actor,
    cardIds: cards.map((card) => card.id),
    interpretation: recognized.interpretations[code[0]]
  };
}

/** 一局的升级数：正数属于 seat 一方。 */
export function swingFor(finish: readonly Seat[], seat: Seat): number {
  const side = (item: Seat) => SEATS.indexOf(item) & 1;
  const place = finish.findIndex((item, index) => index > 0 && side(item) === side(finish[0]));
  return (side(finish[0]) === side(seat) ? 1 : -1) * (4 - place);
}

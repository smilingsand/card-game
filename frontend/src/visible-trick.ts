import type { Event, TableSeed } from "@card-game/guandan-core";

export interface VisibleTrickStart {
  /** 这副牌的发牌种子。重开本局时局号不变，只有它能区分新旧两副牌。 */
  readonly roundSeed: TableSeed;
  readonly eventIndex: number;
}

/**
 * Projects public actions onto the currently visible trick.
 *
 * A completed trick is hidden immediately. A round seed mismatch means the
 * cards were dealt again (next round, restarted round or new match), so the old
 * deal's event offset must not be applied to its fresh event stream.
 */
export function selectVisibleTrickEvents(
  events: readonly Event[],
  start: VisibleTrickStart,
  roundSeed: TableSeed,
  trickCleared: boolean
): readonly Event[] {
  if (trickCleared) return [];
  if (start.roundSeed !== roundSeed) return events;
  return events.slice(start.eventIndex);
}

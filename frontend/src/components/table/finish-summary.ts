import { isDoubleDown, type Seat } from "@card-game/guandan-core";

const SEATS: readonly Seat[] = ["south", "east", "north", "west"];
export const FINISH_NAMES = ["头家", "二家", "三家", "末家"] as const;

const doubleDownSeats = (finish: readonly Seat[]) =>
  isDoubleDown(finish) ? SEATS.filter((seat) => !finish.includes(seat)) : [];

/** 本局名次，从头家排起；双下没有三、四名，输方两家合为一项。 */
export function finishRanks(
  finish: readonly Seat[]
): readonly { readonly label: string; readonly seats: readonly Seat[] }[] {
  const ranks = finish.map((seat, index) => ({ label: FINISH_NAMES[index], seats: [seat] }));
  const losers = doubleDownSeats(finish);
  return losers.length > 0 ? [...ranks, { label: "双下", seats: losers }] : ranks;
}

/** 上一局的名次说明；单人和多人共用。双下没有三、四名，直接写明谁双下。 */
export function finishSummary(finish: readonly Seat[], nameOf: (seat: Seat) => string): string {
  const names = (seats: readonly Seat[]) => seats.map(nameOf).join("、");
  const ranked = `完成顺序：${names(finish)}。`;
  const losers = doubleDownSeats(finish);
  return losers.length > 0 ? `${ranked}${names(losers)}双下。` : ranked;
}

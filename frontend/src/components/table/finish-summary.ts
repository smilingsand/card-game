import { isDoubleDown, type Seat } from "@card-game/guandan-core";

const SEATS: readonly Seat[] = ["south", "east", "north", "west"];

/** 上一局的名次说明；单人和多人共用。双下没有三、四名，直接写明谁双下。 */
export function finishSummary(finish: readonly Seat[], nameOf: (seat: Seat) => string): string {
  const names = (seats: readonly Seat[]) => seats.map(nameOf).join("、");
  const ranked = `完成顺序：${names(finish)}。`;
  return isDoubleDown(finish)
    ? `${ranked}${names(SEATS.filter((seat) => !finish.includes(seat)))}双下。`
    : ranked;
}

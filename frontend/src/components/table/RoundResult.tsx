import type { Seat } from "@card-game/guandan-core";
import { useEffect, useRef, type ReactNode } from "react";
import { finishRanks } from "./finish-summary";
import { teammateOf } from "./table-contract";

/** 一局或整场结束后，在牌桌中央公布排名；单人和多人共用。 */
export function RoundResult({
  finish,
  viewerSeat,
  nameOf,
  matchOver,
  children
}: {
  readonly finish: readonly Seat[];
  readonly viewerSeat: Seat;
  readonly nameOf: (seat: Seat) => string;
  readonly matchOver: boolean;
  /** 接下来怎么做：继续的提示，或整场结束后的“重新开赛”。 */
  readonly children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  // 收走刚才那个按钮上的焦点，否则按空格会触发它；手机上也顺便滚到看得见的位置。
  useEffect(() => panel.current?.focus(), []);
  const isOwnTeam = (seat: Seat) => seat === viewerSeat || seat === teammateOf(viewerSeat);
  const won = isOwnTeam(finish[0]);
  const title = matchOver
    ? won
      ? "我方打过 A，赢得整场！"
      : "对方打过 A，赢得整场。"
    : `本局结束，${won ? "我方" : "对方"}胜出`;
  return (
    <section
      ref={panel}
      className={`round-result${won ? " won" : ""}`}
      aria-label={matchOver ? "整场结果" : "本局结果"}
      tabIndex={-1}
    >
      <strong className="round-result-title" role="status">
        {title}
      </strong>
      <dl>
        {finishRanks(finish).map(({ label, seats }) => (
          <div key={label} className={isOwnTeam(seats[0]) ? "own-team" : undefined}>
            <dt>{label}</dt>
            <dd>{seats.map(nameOf).join("、")}</dd>
          </div>
        ))}
      </dl>
      {children}
    </section>
  );
}

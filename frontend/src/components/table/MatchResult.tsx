import type { ReactNode } from "react";

/** 整场结束后取代手牌区；单人和多人共用。 */
export function MatchResult({
  won,
  children
}: {
  /** 本人所在的一方是否获胜。 */
  readonly won: boolean;
  readonly children: ReactNode;
}) {
  return (
    <section className={`match-result${won ? " won" : ""}`} aria-label="整场结果">
      <strong role="status">{won ? "我方打过 A，赢得整场！" : "对方打过 A，赢得整场。"}</strong>
      {children}
    </section>
  );
}

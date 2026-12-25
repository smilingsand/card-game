import type { Card } from "@card-game/guandan-core";
import { CardFace } from "./CardFace";
import type { HandViewGroup, TableViewModel } from "./table-contract";

/** 摊开给大家看的手牌：单人的“明牌”，以及局末亮出的剩牌。 */
export function RevealedHand({
  groups,
  handLayout,
  levelRank,
  ariaLabel
}: {
  readonly groups: readonly HandViewGroup[];
  readonly handLayout: TableViewModel["handLayout"];
  readonly levelRank: Card["rank"];
  readonly ariaLabel: string;
}) {
  return (
    <span className={`revealed-hand card-groups ${handLayout}`} aria-label={ariaLabel}>
      {groups.map((group) => (
        <span className="card-stack" key={group.key}>
          {group.cards.map((card, index) => (
            <CardFace
              card={card}
              compact={handLayout === "stacked" && index > 0}
              key={card.id}
              levelRank={levelRank}
            />
          ))}
        </span>
      ))}
    </span>
  );
}

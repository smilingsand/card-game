/**
 * “随意玩家”：不用评估公式和抽样，只看“还剩几手、用掉多大的牌、舍不舍得用炸弹”，
 * 每个人的习惯不同。粗略模拟业余打法，用来检查策略对不熟悉的打法是否同样有效；不能当作真人水平。
 */
import {
  createHandModel,
  rankIndex
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import {
  isBombType,
  PARTNER,
  TURN_ORDER
} from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import { quickSplit } from "../../packages/guandan-core/src/games/guandan/tactical/quick-split";
import {
  rankTacticalActions,
  type TacticalDecision,
  type TacticalView
} from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";

/** 随意的玩家：每种出法按“剩几手、用掉多大的牌、是否用炸弹”打分，各项轻重因人而异。 */
export function casualChooser(
  random: () => number
): (view: TacticalView) => TacticalDecision | undefined {
  const between = (low: number, high: number) => low + (high - low) * random();
  const perStrength = between(0.02, 0.12);
  const eagerness = between(1, 2.5);
  const bombCost = between(0.3, 3);
  const urgentBomb = between(0, 3);
  const yielding = between(0.3, 3);
  const noise = between(0.05, 0.5);
  return (view) => {
    const levelIndex = rankIndex(view.levelRank);
    const mate = PARTNER[view.selfSeat];
    const foeLeft = Math.min(
      ...TURN_ORDER.filter((seat) => seat !== view.selfSeat && seat !== mate)
        .map((seat) => view.remainingCardCounts[seat])
        .filter((count) => count > 0)
    );
    const groupsAfter = (used: ReadonlySet<string>) => {
      const rest = view.selfHand.filter((card) => !used.has(card.id));
      const split = quickSplit(createHandModel(rest, view.levelRank), levelIndex);
      return split.groups.length - split.bombs.length;
    };
    const before = groupsAfter(new Set());
    let best: TacticalDecision | undefined;
    for (const { action } of rankTacticalActions(view, DEFAULT_PARAMETERS, 40)) {
      let score = noise * random();
      if (action.type === "play") {
        const { type, comparisonKey } = action.interpretation;
        score += before - groupsAfter(new Set(action.cardIds)) - 1;
        if (action.cardIds.length === view.selfHand.length) score += 100;
        else if (isBombType(type)) score += (foeLeft <= 10 ? urgentBomb : 0) - bombCost;
        else score -= perStrength * Math.max(0, (comparisonKey.at(-1) ?? 0) - 6);
        if (view.highest) score += eagerness;
        if (view.highestSeat === mate) score -= yielding;
      }
      if (!best || score > best.score) best = { action, score };
    }
    return best;
  };
}

function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** 供擂台使用：习惯由这名玩家的起手牌决定，同一局里前后一致。 */
export function chooseTacticalBotAction(view: TacticalView): TacticalDecision | undefined {
  const dealt = [
    ...view.selfHand,
    ...(view.publicActions ?? []).flatMap((action) =>
      action.type === "play" && action.actor === view.selfSeat ? action.cards : []
    )
  ];
  let seed = 17;
  for (const id of dealt.map((card) => `${card.rank}${card.suit}`).sort())
    for (const letter of id) seed = Math.imul(seed ^ letter.charCodeAt(0), 0x01000193);
  const random = generator(seed);
  const choose = casualChooser(random);
  // 临场的随意性随剩牌数变化，与习惯分开。
  for (let skip = view.selfHand.length; skip > 0; skip -= 1) random();
  return choose(view);
}

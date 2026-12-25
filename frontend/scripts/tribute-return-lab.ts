/**
 * 还贡选牌测量：同一副牌、同一打法、同一座位，只把还贡换成另一张，比较打完后的升级数。
 * 擂台不含贡牌，所以单独测。两种选法相同的牌局差别必为 0，只打不同的牌局。
 * 用法（在 frontend 目录）：npx vite-node --script scripts/tribute-return-lab.ts -- --start=62500000 --deals=2000 [--prices=0,0.02,0.05] [--full=1]
 *   full=1 用产品完整打法打完，否则只用评估公式（快得多）。
 */
import {
  applyAction,
  createTableGame,
  createTributePlan,
  DEFAULT_PARAMETERS,
  canReturnTributeCard,
  type Card,
  type Seat,
  type TableGame
} from "@card-game/guandan-core";
import { chooseTributeReturn } from "../../packages/guandan-core/src/games/guandan/tactical/tribute-return";
import { rankTacticalDecisions } from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import { dealFor, estimate, levelSwing, teamOf } from "./strategy-arena-runner";
import { tacticalView } from "./strategy-arena-strategies";

const option = (name: string, fallback: string) =>
  process.argv.find((part) => part.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const start = Number(option("start", "62500000"));
const deals = Number(option("deals", "1000"));
const prices = option("prices", "0,0.02,0.05").split(",").map(Number);
const parameters =
  option("full", "0") === "1"
    ? DEFAULT_PARAMETERS
    : { ...DEFAULT_PARAMETERS, worlds: 0, endgameWorlds: 0 };

const ORDER: readonly Seat[] = ["south", "east", "north", "west"];

function swing(initial: TableGame, seat: Seat): number {
  let game = initial;
  while (!game.state.completed) {
    const { action } = rankTacticalDecisions(tacticalView(game), parameters, 1)[0];
    const result = applyAction(game.state, action);
    if (!result.ok) throw new Error(result.code);
    const sequence = game.publicEvents.length;
    game = {
      ...game,
      state: result.state,
      publicEvents: [
        ...game.publicEvents,
        { sequence, type: "action.applied", actorId: action.actor, payload: { action } }
      ]
    };
  }
  return levelSwing(game.state.finished, teamOf(seat));
}

const results = prices.map(() => ({ changed: 0, values: [] as number[], heads: [] as number[] }));
let played = 0;
for (let seed = start; seed < start + deals; seed += 1) {
  const game = createTableGame(seed, dealFor(seed));
  const level = game.levelRank ?? "2";
  const card = (id: string) => game.cardsById.get(id) as Card;
  const hands = Object.fromEntries(
    ORDER.map((seat) => [seat, game.state.hands[seat].map(card)])
  ) as Record<Seat, Card[]>;
  const at = (offset: number) => ORDER[(seed + offset) % 4];
  // 一半单下、一半双下。
  const order = seed % 8 < 4 ? [at(0), at(1), at(2), at(3)] : [at(0), at(2), at(1), at(3)];
  const plan = createTributePlan(level, order, hands);
  if (plan.kind === "none") continue;
  played += 1;
  const { from, to, cardId } = plan.obligations[seed % plan.obligations.length];
  const choices = hands[to].filter((item) => canReturnTributeCard(item, level));
  const value = (item: Card) => ["2", "3", "4", "5", "6", "7", "8", "9", "10"].indexOf(item.rank);
  const lowest = [...choices].sort((a, b) => value(a) - value(b) || a.id.localeCompare(b.id))[0];
  const memo = new Map<string, number>();
  const after = (returned: Card) => {
    const known = memo.get(returned.id);
    if (known !== undefined) return known;
    const swapped = {
      ...game.state.hands,
      [to]: [...game.state.hands[to].filter((id) => id !== returned.id), cardId],
      [from]: [...game.state.hands[from].filter((id) => id !== cardId), returned.id]
    };
    const result = swing(
      { ...game, state: { ...game.state, hands: swapped, leader: from, current: from } },
      to
    );
    memo.set(returned.id, result);
    return result;
  };
  prices.forEach((price, index) => {
    const chosen = chooseTributeReturn(hands[to], card(cardId), choices, level, price) ?? lowest;
    const entry = results[index];
    if (chosen.id === lowest.id) {
      entry.values.push(0);
      entry.heads.push(0);
      return;
    }
    const mine = after(chosen);
    const base = after(lowest);
    entry.changed += 1;
    entry.values.push(mine - base);
    entry.heads.push((mine > 0 ? 1 : 0) - (base > 0 ? 1 : 0));
  });
}
const show = (values: readonly number[], scale = 1) => {
  const { mean, low, high } = estimate(values);
  return `${(mean * scale).toFixed(2)}（${(low * scale).toFixed(2)} 至 ${(high * scale).toFixed(2)}）`;
};
prices.forEach((price, index) => {
  const { changed, values, heads } = results[index];
  console.log(
    `每点代价 ${price}：${played} 副中 ${changed} 副换了牌；还贡方每局净升级 ${show(values)}，头游率 ${show(heads, 100)} 个百分点`
  );
});

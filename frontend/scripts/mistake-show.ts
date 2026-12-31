/**
 * 把具体牌局摆出来看：用 v2 自对弈走到“种子:第几手”，打印轮到谁、手牌、桌面、各家张数，
 * 以及 v2 和tactical-v3各自的选择。每个局面都由种子现算，不依赖牌谱文件。
 *
 * 用法（在 frontend 目录）：
 *   npx vite-node --script scripts/mistake-show.ts -- --at=70000232:60,70000108:52 [--fixes=after-finish]
 */
import type { TableGame, TurnAction } from "@card-game/guandan-core";
import { rankTacticalDecisions } from "@card-game/guandan-core";
import {
  chooseSecondLookAction,
  SECOND_LOOK_FIXES,
  type SecondLookFix,
  type SecondLookSettings
} from "../../packages/guandan-core/src/games/guandan/tactical/second-look";
import { readOptions } from "./strategy-options";
import { tacticalView } from "./strategy-arena-strategies";
import { newGame, step } from "./strategy-replay";

const options = readOptions(process.argv.slice(2));
const plan: Partial<Record<SecondLookFix, SecondLookSettings>> = {};
for (const fix of options
  .text("fixes", Object.keys(SECOND_LOOK_FIXES).join("+"))
  .split("+") as SecondLookFix[]) {
  if (!(fix in SECOND_LOOK_FIXES)) throw new Error(`没有名为 ${fix} 的修正`);
  plan[fix] = SECOND_LOOK_FIXES[fix];
}
const NAMES = { south: "南", east: "东", north: "北", west: "西" } as const;
const SUITS: Record<string, string> = { spades: "♠", hearts: "♥", diamonds: "♦", clubs: "♣" };
const text = (game: TableGame, ids: readonly string[]) =>
  ids
    .map((id) => game.cardsById.get(id)!)
    .map(({ rank, suit }) =>
      rank === "small-joker" ? "小王" : rank === "big-joker" ? "大王" : `${SUITS[suit]}${rank}`
    )
    .join(" ");
const show = (game: TableGame, action: TurnAction) =>
  action.type === "pass" ? "过" : `${action.interpretation.type}（${text(game, action.cardIds)}）`;

for (const point of options.text("at", "").split(",")) {
  const [seed, at] = point.split(":").map(Number);
  let game = newGame(seed);
  let table: TurnAction | undefined;
  for (let turn = 0; turn < at; turn += 1) {
    const { action } = rankTacticalDecisions(tacticalView(game))[0];
    if (action.type === "play") table = action;
    game = step(game, action);
  }
  const { current, hands, highest, highestSeat, finished } = game.state;
  const view = tacticalView(game);
  const ranked = rankTacticalDecisions(view);
  console.log(
    [
      `\n种子 ${seed} 第 ${at} 手，打 ${game.levelRank}，轮到${NAMES[current]}`,
      `  手牌：${text(game, hands[current])}`,
      `  桌面：${highest && table ? `${NAMES[highestSeat!]} ${show(game, table)}` : "无，领牌"}`,
      `  张数：${(["south", "east", "north", "west"] as const)
        .map((seat) => `${NAMES[seat]} ${hands[seat].length}`)
        .join(
          "，"
        )}${finished.length > 0 ? `；已走完：${finished.map((seat) => NAMES[seat]).join("、")}` : ""}`,
      `  v2：${show(game, ranked[0].action)}`,
      `  v3：${show(game, chooseSecondLookAction(view, plan, ranked)!.action)}`
    ].join("\n")
  );
}

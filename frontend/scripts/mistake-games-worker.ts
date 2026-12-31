/** mistake-games.ts 的子进程，用法见那里。 */
import { appendFileSync } from "node:fs";
import {
  rankTacticalDecisions,
  type TacticalDecision
} from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import type { TableGame, TurnAction } from "@card-game/guandan-core";
import { readOptions } from "./strategy-options";
import { levelSwing } from "./strategy-arena-runner";
import { tacticalView } from "./strategy-arena-strategies";
import { encodeMove, newGame, settled, step, type MoveCode } from "./strategy-replay";
import { generator } from "./value-random";

/** 一个决策点：v2 的排名、得分，以及换成第 tried 名之后东西方的升级数。 */
export interface MistakePoint {
  readonly at: number;
  readonly scores: readonly number[];
  readonly options: readonly MoveCode[];
  readonly tried: readonly { readonly index: number; readonly swing: number }[];
}
export interface MistakeGame {
  readonly seed: number;
  readonly moves: readonly MoveCode[];
  readonly swing: number;
  readonly points: readonly MistakePoint[];
}

const options = readOptions(process.argv.slice(2));
const start = options.integer("start", 1, 0);
const games = options.integer("games", 100, 1);
const points = options.integer("points", 8, 1);
const job = options.integer("job", 0, 0);
const jobs = options.integer("jobs", 1, 1);
const file = `${options.text("out", "")}.${job}`;
/** 只看得分差在此以内的替代出法（单位为级）；差得更多的多半确实不好。 */
const MARGIN = Number(options.text("margin", "0.8"));

const rank = (game: TableGame): readonly TacticalDecision[] =>
  rankTacticalDecisions(tacticalView(game));
const swingOf = (game: TableGame) => {
  const { finished } = game.state;
  return levelSwing(finished, "eastWest");
};
function finish(from: TableGame, action: TurnAction): number {
  let game = step(from, action);
  while (!settled(game)) game = step(game, rank(game)[0].action);
  return swingOf(game);
}

for (let seed = start + job; seed < start + games; seed += jobs) {
  const random = generator(seed);
  const moves: MoveCode[] = [];
  const eligible: { game: TableGame; ranked: readonly TacticalDecision[]; at: number }[] = [];
  let game = newGame(seed);
  while (!settled(game)) {
    const ranked = rank(game);
    // 已确认必胜或能一手走完的不看。
    if (ranked.length > 1 && ranked[0].score < 10 && ranked[0].score - ranked[1].score < MARGIN)
      eligible.push({ game, ranked, at: moves.length });
    moves.push(encodeMove(game, ranked[0].action));
    game = step(game, ranked[0].action);
  }
  const picked: MistakePoint[] = [];
  for (let count = 0; count < points && eligible.length > 0; count += 1) {
    const [point] = eligible.splice(Math.floor(random() * eligible.length), 1);
    const { ranked } = point;
    const close = ranked.filter((item) => ranked[0].score - item.score < MARGIN).slice(0, 5);
    // 第二名总是要试，其余随机再试一个。
    const tries = [1];
    if (close.length > 2) tries.push(2 + Math.floor(random() * (close.length - 2)));
    picked.push({
      at: point.at,
      scores: ranked.map((item) => Number(item.score.toFixed(4))),
      options: ranked.map((item) => encodeMove(point.game, item.action)),
      tried: tries.map((index) => ({ index, swing: finish(point.game, ranked[index].action) }))
    });
  }
  const record: MistakeGame = { seed, moves, swing: swingOf(game), points: picked };
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}

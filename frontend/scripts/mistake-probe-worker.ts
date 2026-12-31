/** mistake-probe.ts 的子进程，用法见那里。 */
import { appendFileSync, readFileSync } from "node:fs";
import { rolloutScores } from "../../packages/guandan-core/src/games/guandan/tactical/rollout-judge";
import type { MistakeGame } from "./mistake-games-worker";
import { readOptions } from "./strategy-options";
import { tacticalView } from "./strategy-arena-strategies";
import { decodeMove, newGame, step } from "./strategy-replay";

const options = readOptions(process.argv.slice(2));
const job = options.integer("job", 0, 0);
const jobs = options.integer("jobs", 1, 1);
const worlds = options.integer("worlds", 48, 1);
const file = `${options.text("out", "")}.${job}`;
let spent = 0;
let count = 0;
for (const input of options.text("in", "").split(","))
  for (const [index, line] of readFileSync(input, "utf8").split("\n").entries()) {
    if (!line || index % jobs !== job) continue;
    const record = JSON.parse(line) as MistakeGame;
    const points = new Map(record.points.map((point) => [point.at, point]));
    let game = newGame(record.seed);
    for (const [at, move] of record.moves.entries()) {
      const point = points.get(at);
      if (point) {
        const near = point.scores
          .map((score, place) => ({ gap: point.scores[0] - score, index: place }))
          .slice(0, 6)
          .filter(({ gap }) => gap < 0.8);
        const decisions = near.map(({ index: place }) => ({
          action: decodeMove(game, point.options[place]),
          score: point.scores[place]
        }));
        const began = performance.now();
        const scores = rolloutScores(tacticalView(game), decisions, worlds);
        spent += performance.now() - began;
        count += 1;
        const first = near.slice(1).map(({ gap, index: place }, order) => ({
          index: place,
          gap,
          mean: scores[order + 1].swing - scores[0].swing,
          head: scores[order + 1].head - scores[0].head,
          error: 0
        }));
        appendFileSync(file, `${JSON.stringify({ seed: record.seed, at, first })}\n`);
      }
      game = step(game, decodeMove(game, move));
    }
  }
console.log(`进程 ${job}：${count} 个决策点，平均 ${(spent / count).toFixed(1)} 毫秒`);

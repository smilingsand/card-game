/**
 * 混搭对战：双方各由一名随意玩家和一名机器人组成，只有机器人的版本不同。
 * 擂台里机器人总和自己搭档，而产品里它要和真人搭档；这里检查换了队友是否仍有优势。
 * 随意玩家只是粗略模拟，不能当作真人水平。
 * 用法（在 frontend 目录）：npx vite-node --script scripts/strategy-partner.ts -- --a=current --b=P8-06 --start=64100000 --deals=300
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveContestant } from "./strategy-arena-contestants";
import {
  emptySideStats,
  estimate,
  playPair,
  type ArenaStrategy,
  type PairResult
} from "./strategy-arena-runner";
import { tacticalStrategy, type TacticalModule } from "./strategy-arena-strategies";

const option = (name: string, fallback: string) =>
  process.argv.find((part) => part.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const start = Number(option("start", "64100000"));
const deals = Number(option("deals", "100"));
const outDir = resolve(import.meta.dirname, "../../temp/strategy-arena");
mkdirSync(outDir, { recursive: true });

async function load(text: string): Promise<ArenaStrategy> {
  const { name, module } = await resolveContestant(text, outDir);
  if (!module) throw new Error(`${text} 不能用于混搭对战`);
  return tacticalStrategy(name, (await import(pathToFileURL(module).href)) as TacticalModule);
}
const casual = await load("casual");
const a = await load(option("a", "current"));
const b = await load(option("b", "P8-06"));

/** 每副牌轮换随意玩家坐两个座位中的哪一个。 */
const mixed = (bot: ArenaStrategy, seed: number): ArenaStrategy => ({
  name: `casual+${bot.name}`,
  choose: (game) => {
    const first = ["east", "south"].includes(game.state.current);
    return (first === (seed % 2 === 0) ? casual : bot).choose(game);
  }
});

const pairs: PairResult[] = [];
for (let seed = start; seed < start + deals; seed += 1)
  pairs.push(playPair(seed, mixed(a, seed), mixed(b, seed), emptySideStats(), emptySideStats()));
const errors = pairs.flatMap((pair) => pair.errors);
const heads = estimate(pairs.map((pair) => pair.wins / 2));
const swing = estimate(pairs.map((pair) => pair.swing / 2));
const show = ({ mean, low, high }: typeof heads, scale: number, digits: number) =>
  `${(mean * scale).toFixed(digits)}（${(low * scale).toFixed(digits)} 至 ${(high * scale).toFixed(digits)}）`;
console.log(
  `随意玩家 + ${a.name} 对 随意玩家 + ${b.name}：${deals} 副，种子 ${start} 起；` +
    `头游率 ${show(heads, 100, 1)}%，每局净升级 ${show(swing, 1, 2)}，异常 ${errors.length}`
);
if (errors.length > 0) {
  console.log(errors.slice(0, 10).join("\n"));
  process.exitCode = 1;
}

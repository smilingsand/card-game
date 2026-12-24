/**
 * 离线调参：让两组方向相反的参数扰动互相对战，沿胜出的方向移动（进化策略）。
 * 用法：npm --prefix frontend run guandan:tune -- --iterations=100 --out=../temp/tune.json
 * 只用开发种子段；调完后要用从未用过的种子段验收。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_PARAMETERS, type TacticalParameters } from "@card-game/guandan-core";
import { resolveContestant } from "./strategy-arena-contestants";
import {
  DEFAULT_JOBS,
  DEFAULT_OUTPUT,
  openArenaPool,
  readOptions,
  splitSeeds
} from "./strategy-arena-pool";
import { summarizePairs, type PairResult } from "./strategy-arena-runner";

type Key = keyof TacticalParameters;
const options = readOptions(process.argv.slice(2));
const iterations = options.integer("iterations", 60, 1);
const directions = options.integer("directions", 14, 2);
const deals = options.integer("deals", 24, 1);
const jobs = options.integer("jobs", DEFAULT_JOBS, 1);
const start = options.integer("start", 1_000_000, 0);
const output = resolve(options.text("out", "../temp/strategy-tune.json"));
const STEP = 0.04;
const SPREAD = 0.2;
/** 表示概率的参数不能超过 1。 */
const CHANCES = new Set<Key>([
  "surplus",
  "urgency",
  "contested",
  "foeWill",
  "mateWill",
  "mateOvertake",
  "bombWill",
  "passTrust"
]);

const keys = Object.keys(DEFAULT_PARAMETERS) as Key[];
let randomState = 20_261_223;
const random = () => {
  randomState = (randomState + 0x6d2b79f5) | 0;
  let value = Math.imul(randomState ^ (randomState >>> 15), randomState | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
};
const gaussian = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());

/** 参数都为正，在对数空间移动可保持符号和相对幅度。 */
const resolveParameters = (base: TacticalParameters, offset: readonly number[]) =>
  Object.fromEntries(
    keys.map((key, index) => {
      const value = base[key] * Math.exp(offset[index]);
      return [key, CHANCES.has(key) ? Math.min(1, value) : value];
    })
  ) as unknown as TacticalParameters;

const base: TacticalParameters = existsSync(output)
  ? { ...DEFAULT_PARAMETERS, ...JSON.parse(readFileSync(output, "utf8")).parameters }
  : DEFAULT_PARAMETERS;
const { module } = await resolveContestant("current", DEFAULT_OUTPUT);
const pool = await openArenaPool(jobs);
const center = keys.map(() => 0);
const momentum = keys.map(() => 0);
const energy = keys.map(() => 0);
const save = (iteration: number) =>
  writeFileSync(
    output,
    JSON.stringify({ iteration, parameters: resolveParameters(base, center) }, null, 2)
  );

for (let iteration = 1; iteration <= iterations; iteration += 1) {
  const noises = Array.from({ length: directions }, () => keys.map(gaussian));
  const results = await pool.run(
    noises.map((noise, index) => {
      const shifted = (sign: number) =>
        resolveParameters(
          base,
          center.map((value, axis) => value + sign * SPREAD * noise[axis])
        );
      return {
        a: { name: "plus", module, parameters: shifted(1) },
        b: { name: "minus", module, parameters: shifted(-1) },
        seeds: splitSeeds(
          start + (((iteration * directions + index) * deals) % 800_000),
          deals,
          deals
        )[0]
      };
    })
  );
  const swings = results.map((result) => summarizePairs(result.pairs).levelSwingPerGame.mean);
  keys.forEach((_, axis) => {
    const gradient =
      noises.reduce((sum, noise, index) => sum + noise[axis] * swings[index], 0) / directions;
    momentum[axis] = 0.9 * momentum[axis] + 0.1 * gradient;
    energy[axis] = 0.98 * energy[axis] + 0.02 * gradient ** 2;
    const mean = momentum[axis] / (1 - 0.9 ** iteration);
    const scale = Math.sqrt(energy[axis] / (1 - 0.98 ** iteration));
    center[axis] += (STEP * mean) / (scale + 1e-9);
  });
  if (iteration % 10 === 0 || iteration === iterations) {
    save(iteration);
    const check = await pool.run(
      splitSeeds(900_000_000 + iteration * 1000, 140, 10).map((seeds) => ({
        a: { name: "tuned", module, parameters: resolveParameters(base, center) },
        b: { name: "base", module, parameters: base },
        seeds
      }))
    );
    const summary = summarizePairs(check.flatMap((item): readonly PairResult[] => item.pairs));
    console.log(
      `第 ${iteration} 轮：对起点头游率 ${(summary.headRate.mean * 100).toFixed(1)}%，` +
        `每局净升级 ${summary.levelSwingPerGame.mean.toFixed(3)}（下限 ${summary.levelSwingPerGame.low.toFixed(3)}）`
    );
  }
}
pool.close();

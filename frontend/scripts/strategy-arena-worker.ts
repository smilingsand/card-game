/** 擂台子进程：从父进程领取对战任务，逐副打完后回传结果。 */
import { pathToFileURL } from "node:url";
import type { TacticalParameters } from "@card-game/guandan-core";
import { emptySideStats, playPair, type PairResult, type SideStats } from "./strategy-arena-runner";
import { normalVNextStrategy, type ArenaStrategy } from "./strategy-arena-runner";
import { tacticalStrategy, type TacticalModule } from "./strategy-arena-strategies";

/** 参赛者：策略打包文件，外加可选参数；没有打包文件的是旧策略 normal-vNext。 */
export interface Contestant {
  readonly name: string;
  readonly module?: string;
  readonly parameters?: TacticalParameters;
}
export interface ArenaJob {
  readonly id: number;
  readonly a: Contestant;
  readonly b: Contestant;
  readonly seeds: readonly number[];
}
export interface ArenaJobResult {
  readonly id: number;
  readonly pairs: readonly PairResult[];
  readonly statsA: SideStats;
  readonly statsB: SideStats;
}

const enter = async ({ name, module, parameters }: Contestant): Promise<ArenaStrategy> =>
  module
    ? tacticalStrategy(
        name,
        (await import(/* @vite-ignore */ pathToFileURL(module).href)) as TacticalModule,
        parameters
      )
    : normalVNextStrategy;

process.on("message", async (job: ArenaJob | "stop") => {
  if (job === "stop") process.exit(0);
  const a = await enter(job.a);
  const b = await enter(job.b);
  const statsA = emptySideStats();
  const statsB = emptySideStats();
  const pairs = job.seeds.map((seed) => playPair(seed, a, b, statsA, statsB));
  process.send?.({ id: job.id, pairs, statsA, statsB } satisfies ArenaJobResult);
});

/** 擂台子进程：从父进程领取对战任务，逐副打完后回传结果。 */
import type { TacticalParameters } from "@card-game/guandan-core";
import { emptySideStats, playPair, type PairResult, type SideStats } from "./strategy-arena-runner";
import { arenaStrategy, tacticalStrategy } from "./strategy-arena-strategies";

/** 参赛者：登记过的策略名，或带参数的新策略。 */
export interface Contestant {
  readonly name: string;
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

const enter = ({ name, parameters }: Contestant) =>
  parameters ? tacticalStrategy(name, parameters) : arenaStrategy(name);

process.on("message", (job: ArenaJob | "stop") => {
  if (job === "stop") process.exit(0);
  const a = enter(job.a);
  const b = enter(job.b);
  const statsA = emptySideStats();
  const statsB = emptySideStats();
  const pairs = job.seeds.map((seed) => playPair(seed, a, b, statsA, statsB));
  process.send?.({ id: job.id, pairs, statsA, statsB } satisfies ArenaJobResult);
});

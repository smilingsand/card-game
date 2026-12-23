/** 多进程对战池：打包一次子进程代码，按空闲情况派发任务。 */
import { fork, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { ArenaJob, ArenaJobResult } from "./strategy-arena-worker";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUTPUT = resolve(here, "../../temp/strategy-arena");
/** 留一个核给系统，避免把电脑占满。 */
export const DEFAULT_JOBS = Math.max(1, availableParallelism() - 1);

export function readOptions(argv: readonly string[]) {
  const options = Object.fromEntries(
    argv.flatMap((part) => {
      const match = /^--([^=]+)=(.*)$/.exec(part);
      return match ? [[match[1], match[2]] as const] : [];
    })
  );
  return {
    text: (name: string, fallback: string) => options[name] ?? fallback,
    integer(name: string, fallback: number, minimum: number) {
      const value = Number(options[name] ?? fallback);
      if (!Number.isInteger(value) || value < minimum)
        throw new Error(`--${name} 必须是不小于 ${minimum} 的整数`);
      return value;
    }
  };
}

export interface ArenaPool {
  run(jobs: readonly Omit<ArenaJob, "id">[]): Promise<readonly ArenaJobResult[]>;
  close(): void;
}

export async function openArenaPool(size: number, outputDir = DEFAULT_OUTPUT): Promise<ArenaPool> {
  mkdirSync(outputDir, { recursive: true });
  const file = `worker-${process.pid}.mjs`;
  await build({
    configFile: false,
    logLevel: "error",
    build: {
      ssr: resolve(here, "strategy-arena-worker.ts"),
      outDir: outputDir,
      emptyOutDir: false,
      minify: false,
      rollupOptions: { output: { entryFileNames: file } }
    },
    ssr: { noExternal: true }
  });
  const workers = Array.from({ length: size }, () => fork(resolve(outputDir, file)));
  return {
    run(jobs) {
      const queue = jobs.map((job, id) => ({ ...job, id }));
      const results: ArenaJobResult[] = new Array(jobs.length);
      const serve = (worker: ChildProcess) =>
        new Promise<void>((done, reject) => {
          const finish = (settle: () => void) => {
            worker.off("message", receive);
            worker.off("exit", crash);
            settle();
          };
          const crash = (code: number | null) =>
            finish(() => reject(new Error(`对战子进程异常退出：${code}`)));
          const next = () => {
            const job = queue.shift();
            if (job) worker.send(job);
            else finish(done);
          };
          const receive = (result: ArenaJobResult) => {
            results[result.id] = result;
            next();
          };
          worker.on("message", receive);
          worker.on("exit", crash);
          next();
        });
      return Promise.all(workers.map(serve)).then(() => results);
    },
    close: () => workers.forEach((worker) => worker.send("stop"))
  };
}

/** 把一段种子切成小任务，使快慢不一的牌局能均匀分给各进程。 */
export function splitSeeds(start: number, deals: number, chunk: number): readonly number[][] {
  return Array.from({ length: Math.ceil(deals / chunk) }, (_, index) =>
    Array.from(
      { length: Math.min(chunk, deals - index * chunk) },
      (_unused, offset) => start + index * chunk + offset
    )
  );
}

/**
 * 参赛者解析：把策略打包成独立文件，对战开始后改动源码不影响结果。
 *   current          工作区里的 tactical-v2（同义词）；tactical-v1 即冻结的 P8-06，不含 P14 对逢人配的修正
 *   normal-vNext     更早的旧策略，很慢
 *   casual           随意玩家，粗略模拟业余打法，见 strategy-casual.ts
 *   tactical-v3      游戏里的默认策略（ADR-0044），见 strategy-tactical-v3.ts
 *   P8-06 等冻结版本   见 FROZEN
 *   git:<提交或分支>   任意历史版本
 *   dir:<仓库目录>     另一个工作区（如 git worktree）里的策略
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "vite";
import type { Contestant } from "./strategy-arena-worker";

const ROOT = resolve(import.meta.dirname, "../..");
const CORE = "packages/guandan-core/src";
const ENTRY = `${CORE}/games/guandan/tactical/tactical-bot.ts`;
const CACHE = resolve(ROOT, "temp/strategy-baselines");

/** 冻结的基准与陪练。提交号不可变，因此不需要在仓库里另存源码副本。 */
export const FROZEN: Readonly<Record<string, string>> = {
  /** 本轮升级前的线上版本，主基准。 */
  "P8-06": "d0c4f4b",
  /** 首次接入产品的版本。 */
  "P8-02": "1ed83b0",
  /** 第一版 tactical，参数和收尾判断都较弱。 */
  "P8-01": "cc5bf7c"
};

export async function bundle(entry: string, outDir: string, file: string): Promise<string> {
  await build({
    configFile: false,
    logLevel: "error",
    build: {
      ssr: entry,
      outDir,
      emptyOutDir: false,
      minify: false,
      rollupOptions: { output: { entryFileNames: file } }
    },
    ssr: { noExternal: true }
  });
  return resolve(outDir, file);
}

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

async function bundleRevision(revision: string): Promise<string> {
  const sha = git("rev-parse", "--verify", `${revision}^{commit}`).slice(0, 12);
  const file = resolve(CACHE, `${sha}.mjs`);
  if (existsSync(file)) return file;
  const source = resolve(CACHE, `source-${sha}-${process.pid}`);
  mkdirSync(source, { recursive: true });
  try {
    const archive = resolve(source, "core.tar");
    git("archive", "--format=tar", `--output=${archive}`, sha, CORE);
    execFileSync("tar", ["-xf", "core.tar"], { cwd: source });
    const temporary = `${sha}-${process.pid}.mjs`;
    renameSync(await bundle(resolve(source, ENTRY), CACHE, temporary), file);
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
  return file;
}

export async function resolveContestant(text: string, outDir: string): Promise<Contestant> {
  if (text === "normal-vNext") return { name: text };
  if (text === "casual" || text === "tactical-v3")
    return {
      name: text,
      module: await bundle(
        resolve(import.meta.dirname, `strategy-${text}.ts`),
        outDir,
        `strategy-${text}-${process.pid}.mjs`
      )
    };
  if (text === "tactical-v1") return { name: text, module: await bundleRevision(FROZEN["P8-06"]) };
  if (FROZEN[text]) return { name: text, module: await bundleRevision(FROZEN[text]) };
  if (text.startsWith("git:"))
    return { name: text.replace(/[^\w.-]+/g, "_"), module: await bundleRevision(text.slice(4)) };
  const directory =
    text === "current" || text === "tactical-v2"
      ? ROOT
      : text.startsWith("dir:")
        ? resolve(text.slice(4))
        : undefined;
  if (!directory)
    throw new Error(
      `未知策略 ${text}，可选：current、normal-vNext、casual、${Object.keys(FROZEN).join("、")}、git:<提交>、dir:<目录>`
    );
  mkdirSync(outDir, { recursive: true });
  const name = text.startsWith("dir:") ? `dir-${directory.split(/[\\/]/).at(-1)}` : "current";
  return {
    name,
    module: await bundle(resolve(directory, ENTRY), outDir, `strategy-${name}-${process.pid}.mjs`)
  };
}

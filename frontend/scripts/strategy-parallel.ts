/**
 * 让离线脚本自己分成多个进程跑：父进程先把脚本打包（比 vite-node 直接运行快），再按序号启动子进程。
 * 子进程各自处理 (种子 - 起始) % 进程数 === 序号 的部分，互不依赖，结果与进程数无关。
 */
import { fork } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { bundle } from "./strategy-arena-contestants";

const OUTPUT = resolve(import.meta.dirname, "../../temp/strategy-lab");

/** 打包 entry 并启动 jobs 个子进程，收齐每个子进程用 process.send 发回的消息。 */
export async function runParallel<Message>(
  entry: string,
  jobs: number,
  argv: readonly string[]
): Promise<readonly Message[]> {
  mkdirSync(OUTPUT, { recursive: true });
  const file = await bundle(entry, OUTPUT, `${process.pid}-${Date.now()}.mjs`);
  const messages: Message[] = [];
  try {
    await Promise.all(
      Array.from(
        { length: jobs },
        (_, job) =>
          new Promise<void>((done, reject) => {
            const child = fork(file, [...argv, `--job=${job}`, `--jobs=${jobs}`]);
            child.on("message", (message) => messages.push(message as Message));
            child.on("exit", (code) =>
              code === 0 ? done() : reject(new Error(`子进程 ${job} 异常退出：${code}`))
            );
          })
      )
    );
  } finally {
    rmSync(file, { force: true });
  }
  return messages;
}

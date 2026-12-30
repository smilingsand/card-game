import { convertV4MiniflareOptions, Miniflare } from "miniflare";

/** Fetch 规范禁止访问的端口（1024 以上部分）。 */
const BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
  6667, 6668, 6669, 6679, 6697, 10080,
]);

/**
 * 各测试按 Miniflare 4 的写法给选项。官方转换函数会丢掉 durableObjectsPersist，
 * 需要另行指定持久化目录，否则重启后状态丢失。
 */
function toOptions({ durableObjectsPersist, ...options }) {
  return {
    ...convertV4MiniflareOptions(options),
    resourcePersistencePath: durableObjectsPersist,
  };
}

/**
 * 启动本机 Worker 运行环境。端口由系统随机分配，Windows 上可能恰好落在被禁用的端口，
 * 表现为偶发的 “bad port”；遇到时换一个端口重来。
 */
export async function startMiniflare(options) {
  for (;;) {
    const instance = new Miniflare(toOptions(options));
    const { port } = await instance.ready;
    if (!BLOCKED_PORTS.has(Number(port))) return instance;
    await instance.dispose();
  }
}

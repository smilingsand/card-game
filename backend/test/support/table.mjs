/**
 * 多人后端测试的共用底座：在本机 Miniflare 里跑真实的 Worker + SQLite Durable Object。
 *
 * 时间：测试模式下没有自动闹钟，由测试用 `now` 推进时钟，并用 `tick()` 触发一次房间核对，
 * 等价于线上闹钟到点。`realTime: true` 则使用真实闹钟。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../../frontend/node_modules/esbuild/lib/main.js";
import { startMiniflare } from "./miniflare.mjs";

export const SEATS = ["south", "east", "north", "west"];
export const NAMES = {
  south: "曹操",
  east: "刘备",
  north: "孙权",
  west: "周瑜",
};
/** 机器人思考时间的上限是 1.34 秒；推进这么久必定轮到它行动。 */
export const BOT_TURN_MS = 1_500;

const TEST_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const temporaryPaths = [];
const instances = new Set();
let bundled;

/** 同一个测试文件只打包一次 Worker。 */
async function workerScript() {
  bundled ??= (async () => {
    const directory = await mkdtemp(join(tmpdir(), "mp-worker-"));
    const outfile = join(directory, "worker.mjs");
    await build({
      bundle: true,
      entryPoints: [
        fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
      ],
      format: "esm",
      outfile,
      platform: "browser",
      target: "es2022",
    });
    return outfile;
  })();
  return bundled;
}

export async function createRuntime({ seed, realTime = false, storage } = {}) {
  const directory = storage ?? (await mkdtemp(join(tmpdir(), "mp-room-")));
  if (!storage) temporaryPaths.push(directory);
  const durableObject = (className) => ({ className, useSQLite: true });
  const instance = await startMiniflare({
    modules: true,
    scriptPath: await workerScript(),
    compatibilityDate: "2026-07-23",
    durableObjects: {
      AUTH_SESSION: durableObject("AuthSessionDurableObject"),
      RATE_LIMITER: durableObject("RateLimiterDurableObject"),
      AUTHORITY_GAME: durableObject("AuthorityGameDurableObject"),
      ROOM: durableObject("RoomDurableObject"),
      REALTIME_ROOM: durableObject("RealtimeRoomDurableObject"),
    },
    durableObjectsPersist: join(directory, "sqlite"),
    bindings: {
      ENVIRONMENT: "local",
      SESSION_TTL_SECONDS: "3600",
      RATE_LIMIT_PER_MINUTE: "1000",
      ROOM_SEED_ENCRYPTION_KEY: TEST_KEY,
      ROOM_INVITE_HASH_KEY: TEST_KEY,
      ...(realTime ? {} : { P3_TEST_MODE: "true" }),
      ...(seed ? { P3_TEST_SEED: seed } : {}),
    },
  });
  instances.add(instance);
  return instance;
}

/** 供 `afterEach` 使用：关掉所有实例并删除本测试自己建的临时目录。 */
export async function cleanUp() {
  await Promise.all([...instances].map((item) => item.dispose()));
  instances.clear();
  await Promise.all(
    temporaryPaths
      .splice(0)
      .map((path) =>
        rm(path, { recursive: true, force: true, maxRetries: 5 }).catch(
          () => undefined,
        ),
      ),
  );
}

export async function request(instance, method, path, cookie, body) {
  const response = await instance.dispatchFetch(`https://local.test${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json(), response };
}

export async function signIn(instance) {
  const issued = await request(instance, "POST", "/v1/session", undefined, {});
  return issued.response.headers.get("set-cookie");
}

let commandNumber = 0;

/** 一位真人玩家：只通过公开接口操作，与浏览器客户端能做的事完全一致。 */
class Player {
  constructor(table, seat, cookie) {
    this.table = table;
    this.seat = seat;
    this.cookie = cookie;
  }
  get(path) {
    return request(
      this.table.instance,
      "GET",
      `/v1/rooms/${this.table.roomId}/${path}`,
      this.cookie,
    );
  }
  post(path, body = {}) {
    return request(
      this.table.instance,
      "POST",
      `/v1/rooms/${this.table.roomId}/${path}`,
      this.cookie,
      { now: this.table.now, ...body },
    );
  }
  async view() {
    const { status, body } = await this.get("game-view");
    if (status !== 200)
      throw new Error(`game-view ${status}: ${JSON.stringify(body)}`);
    return body;
  }
  async act(kind, cardIds, options = {}) {
    return this.post("actions", {
      commandId: options.commandId ?? `test-command-${(commandNumber += 1)}`,
      expectedEventSequence:
        options.expectedEventSequence ?? (await this.view()).eventSequence,
      kind,
      ...(cardIds ? { cardIds } : {}),
    });
  }
  /** 按服务端给本人的提示出牌。 */
  async actOnHint(view) {
    const current = view ?? (await this.view());
    if (current.tributeAction)
      return this.act(current.tributeAction.kind, [
        current.tributeAction.cardIds[0],
      ]);
    return current.hintCardIds.length > 0
      ? this.act("play", current.hintCardIds)
      : this.act("pass");
  }
  /** 局末点“继续”；`view` 是点击时看到的那一局。 */
  continueRound(view) {
    return this.post("continue-round", {
      expectedEventSequence: view.eventSequence,
    });
  }
  presence(connected, extra = {}) {
    return this.post("presence", { connected, ...extra });
  }
  async openSocket() {
    const response = await this.table.instance.dispatchFetch(
      `https://local.test/v1/rooms/${this.table.roomId}/realtime`,
      { headers: { upgrade: "websocket", cookie: this.cookie } },
    );
    if (response.status !== 101)
      throw new Error(`websocket ${response.status}`);
    const socket = response.webSocket;
    const messages = [];
    socket.addEventListener("message", (event) =>
      messages.push(JSON.parse(event.data)),
    );
    socket.accept();
    return { socket, messages };
  }
}

export class Table {
  constructor(instance, runtimeOptions, storage) {
    this.instance = instance;
    this.runtimeOptions = runtimeOptions;
    this.storage = storage;
    this.now = Date.now();
    this.players = {};
  }
  get host() {
    return this.players[this.humanSeats[0]];
  }
  /** 关掉服务再用同一份存储启动，模拟服务重启。 */
  async restart() {
    instances.delete(this.instance);
    await this.instance.dispose();
    this.instance = await createRuntime({
      ...this.runtimeOptions,
      storage: this.storage,
    });
  }
  /** 时间前进，并由一位在线玩家触发一次房间核对。 */
  async tick(milliseconds = BOT_TURN_MS, by) {
    this.now += milliseconds;
    const player = by ?? this.host;
    return player.presence(true, { recover: true });
  }
}

/** 建房并让其余真人入座；`humanSeats[0]` 是房主。 */
export async function openRoom({ humanSeats, ...runtimeOptions }) {
  const storage = await mkdtemp(join(tmpdir(), "mp-room-"));
  temporaryPaths.push(storage);
  const table = new Table(
    await createRuntime({ ...runtimeOptions, storage }),
    runtimeOptions,
    storage,
  );
  table.humanSeats = humanSeats;
  for (const seat of humanSeats)
    table.players[seat] = new Player(table, seat, await signIn(table.instance));
  const [hostSeat, ...guestSeats] = humanSeats;
  const created = await request(
    table.instance,
    "POST",
    "/v1/rooms",
    table.players[hostSeat].cookie,
    { displayName: NAMES[hostSeat], seat: hostSeat, now: table.now },
  );
  if (created.status !== 201)
    throw new Error(
      `create ${created.status}: ${JSON.stringify(created.body)}`,
    );
  table.roomId = created.body.roomId;
  table.inviteCode = created.body.inviteCode;
  for (const seat of guestSeats) {
    const joined = await table.players[seat].post("join", {
      displayName: NAMES[seat],
      seat,
      inviteCode: table.inviteCode,
    });
    if (joined.status !== 200)
      throw new Error(`join ${joined.status}: ${JSON.stringify(joined.body)}`);
  }
  return table;
}

/** 建房、入座、全员在线并准备、开局。 */
export async function startTable({ leader, ...options }) {
  const table = await openRoom(options);
  for (const seat of table.humanSeats) {
    await table.players[seat].presence(true);
    await table.players[seat].post("ready");
  }
  const started = await table.host.post("start", {
    ...(leader ? { initialLeader: leader } : {}),
  });
  if (started.status !== 200)
    throw new Error(`start ${started.status}: ${JSON.stringify(started.body)}`);
  return table;
}

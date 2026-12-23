// @vitest-environment node
import { afterEach, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../frontend/node_modules/esbuild/lib/main.js";
import { startMiniflare } from "./support/miniflare.mjs";

const temporaryPaths = [];

async function createRuntime() {
  const directory = await mkdtemp(join(tmpdir(), "p3-08-takeover-"));
  temporaryPaths.push(directory);
  const scriptPath = join(directory, "worker.mjs");
  await build({
    bundle: true,
    entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
    format: "esm",
    outfile: scriptPath,
    platform: "browser",
    target: "es2022",
  });
  return startMiniflare({
    modules: true,
    scriptPath,
    compatibilityDate: "2026-07-23",
    durableObjects: {
      AUTH_SESSION: { className: "AuthSessionDurableObject", useSQLite: true },
      RATE_LIMITER: { className: "RateLimiterDurableObject", useSQLite: true },
      AUTHORITY_GAME: {
        className: "AuthorityGameDurableObject",
        useSQLite: true,
      },
      ROOM: { className: "RoomDurableObject", useSQLite: true },
      REALTIME_ROOM: {
        className: "RealtimeRoomDurableObject",
        useSQLite: true,
      },
    },
    durableObjectsPersist: join(directory, "sqlite"),
    bindings: {
      ENVIRONMENT: "local",
      SESSION_TTL_SECONDS: "3600",
      RATE_LIMIT_PER_MINUTE: "100",
      ROOM_SEED_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      ROOM_INVITE_HASH_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      P3_TEST_MODE: "true",
    },
  });
}

async function post(runtime, pathname, body, cookie) {
  return runtime.dispatchFetch(`https://local.test${pathname}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function identity(runtime) {
  return (await post(runtime, "/v1/session", {})).headers.get("set-cookie");
}

async function openRealtime(runtime, roomId, cookie) {
  const response = await runtime.dispatchFetch(
    `https://local.test/v1/rooms/${roomId}/realtime`,
    { headers: { upgrade: "websocket", cookie } },
  );
  expect(response.status).toBe(101);
  response.webSocket.accept();
  return response.webSocket;
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

afterEach(async () => {
  await Promise.all(
    temporaryPaths
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

test("P3-08: 所有真人都断线时牌局暂停，不让机器人空打；重连后从原处继续", async () => {
  const runtime = await createRuntime();
  try {
    const base = Date.now();
    const east = await identity(runtime);
    const created = await post(
      runtime,
      "/v1/rooms",
      { displayName: "曹操", seat: "east", now: base },
      east,
    );
    const { roomId } = await created.json();
    for (const step of ["ready", "start"])
      expect(
        (
          await post(
            runtime,
            `/v1/rooms/${roomId}/${step}`,
            { now: base },
            east,
          )
        ).status,
      ).toBe(200);
    const view = async () => {
      const response = await runtime.dispatchFetch(
        `https://local.test/v1/rooms/${roomId}/game-view`,
        { headers: { cookie: east } },
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const before = await view();
    expect(before.hand).toHaveLength(27);
    // 断线后反复核对房间（线上由闹钟触发），牌局都停在原处。
    for (const elapsed of [1_000, 11_001, 13_000, 60_000])
      expect(
        (
          await post(
            runtime,
            `/v1/rooms/${roomId}/presence`,
            { connected: false, recover: true, now: base + elapsed },
            east,
          )
        ).status,
      ).toBe(200);
    expect(await view()).toEqual(before);
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${roomId}/presence`,
          { connected: true, now: base + 61_000 },
          east,
        )
      ).status,
    ).toBe(200);
    const resumed = await view();
    expect(resumed).toEqual(before);
    expect(JSON.stringify(resumed)).not.toMatch(
      /seed|encryptedSeed|cardsById|reasons/i,
    );
  } finally {
    await runtime.dispose();
  }
}, 30_000);

test("P3-08: WebSocket 正常关闭立即断线，十秒宽限后由 Authority 内部机器人命令接管", async () => {
  const runtime = await createRuntime();
  try {
    const base = Date.now();
    const east = await identity(runtime);
    const south = await identity(runtime);
    const created = await post(
      runtime,
      "/v1/rooms",
      { displayName: "曹操", seat: "east", now: base },
      east,
    );
    const { roomId, inviteCode } = await created.json();
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${roomId}/join`,
          { displayName: "刘备", seat: "south", inviteCode, now: base },
          south,
        )
      ).status,
    ).toBe(200);
    expect(
      (await post(runtime, `/v1/rooms/${roomId}/ready`, { now: base }, east))
        .status,
    ).toBe(200);
    expect(
      (await post(runtime, `/v1/rooms/${roomId}/ready`, { now: base }, south))
        .status,
    ).toBe(200);
    expect(
      (await post(runtime, `/v1/rooms/${roomId}/start`, { now: base }, east))
        .status,
    ).toBe(200);

    const socket = await openRealtime(runtime, roomId, east);
    socket.close(1000, "normal");
    await settle();
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${roomId}/presence`,
          { connected: true, recover: true, now: base + 20_000 },
          south,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${roomId}/presence`,
          { connected: true, recover: true, now: base + 22_000 },
          south,
        )
      ).status,
    ).toBe(200);

    const recovered = await runtime.dispatchFetch(
      `https://local.test/v1/rooms/${roomId}/game-view`,
      { headers: { cookie: east } },
    );
    expect(recovered.status).toBe(200);
    expect((await recovered.json()).hand.length).toBeLessThan(27);
  } finally {
    await runtime.dispose();
  }
}, 30_000);

test("P3-08: 在线真人没有回合超时；断线后才会在动作边界由机器人接管", async () => {
  const runtime = await createRuntime();
  try {
    const base = Date.now();
    const east = await identity(runtime);
    const south = await identity(runtime);
    const created = await post(
      runtime,
      "/v1/rooms",
      { displayName: "曹操", seat: "east", now: base },
      east,
    );
    const { roomId, inviteCode } = await created.json();
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${roomId}/join`,
          { displayName: "刘备", seat: "south", inviteCode, now: base },
          south,
        )
      ).status,
    ).toBe(200);
    expect(
      (await post(runtime, `/v1/rooms/${roomId}/ready`, { now: base }, east))
        .status,
    ).toBe(200);
    expect(
      (await post(runtime, `/v1/rooms/${roomId}/ready`, { now: base }, south))
        .status,
    ).toBe(200);
    expect(
      (await post(runtime, `/v1/rooms/${roomId}/start`, { now: base }, east))
        .status,
    ).toBe(200);
    const initial = await runtime.dispatchFetch(
      `https://local.test/v1/rooms/${roomId}/game-view`,
      { headers: { cookie: east } },
    );
    const action = (await initial.json()).hand[0];
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${roomId}/presence`,
          { connected: true, now: base + 9_999 },
          east,
        )
      ).status,
    ).toBe(200);

    // A still-online player remains in control after the former 30-second
    // deadline. Only an actual disconnect may enable temporary bot control.
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${roomId}/presence`,
          { connected: true, recover: true, now: base + 39_999 },
          south,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${roomId}/presence`,
          { connected: true, recover: true, now: base + 42_000 },
          south,
        )
      ).status,
    ).toBe(200);
    const stillHuman = await runtime.dispatchFetch(
      `https://local.test/v1/rooms/${roomId}/game-view`,
      { headers: { cookie: east } },
    );
    expect(stillHuman.status).toBe(200);
    expect((await stillHuman.json()).hand).toHaveLength(27);
  } finally {
    await runtime.dispose();
  }
}, 30_000);

test("P3-08: 大厅房主断线六十秒转让给最早在线真人；无人时五分钟关闭", async () => {
  const runtime = await createRuntime();
  try {
    const base = Date.now();
    const host = await identity(runtime);
    const guest = await identity(runtime);
    const created = await post(
      runtime,
      "/v1/rooms",
      { displayName: "曹操", now: base },
      host,
    );
    const { roomId, inviteCode } = await created.json();
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${roomId}/join`,
          { displayName: "刘备", inviteCode, now: base },
          guest,
        )
      ).status,
    ).toBe(200);
    await post(
      runtime,
      `/v1/rooms/${roomId}/presence`,
      { connected: true, now: base },
      guest,
    );
    await post(
      runtime,
      `/v1/rooms/${roomId}/presence`,
      { connected: true, now: base },
      host,
    );
    await post(
      runtime,
      `/v1/rooms/${roomId}/presence`,
      { connected: false, now: base },
      host,
    );
    await post(
      runtime,
      `/v1/rooms/${roomId}/presence`,
      { connected: true, now: base + 50_000 },
      guest,
    );
    const transferred = await post(
      runtime,
      `/v1/rooms/${roomId}/presence`,
      { connected: true, recover: true, now: base + 60_000 },
      guest,
    );
    expect(
      (await transferred.json()).room.seats.find(
        (seat) => seat.displayName === "刘备",
      ).isHost,
    ).toBe(true);

    const solo = await identity(runtime);
    const soloCreated = await post(
      runtime,
      "/v1/rooms",
      { displayName: "孙权", now: base },
      solo,
    );
    const { roomId: soloRoomId } = await soloCreated.json();
    await post(
      runtime,
      `/v1/rooms/${soloRoomId}/presence`,
      { connected: true, now: base },
      solo,
    );
    await post(
      runtime,
      `/v1/rooms/${soloRoomId}/presence`,
      { connected: false, now: base },
      solo,
    );
    expect(
      (
        await post(
          runtime,
          `/v1/rooms/${soloRoomId}/presence`,
          { connected: false, recover: true, now: base + 300_000 },
          solo,
        )
      ).status,
    ).toBe(410);
  } finally {
    await runtime.dispose();
  }
}, 30_000);

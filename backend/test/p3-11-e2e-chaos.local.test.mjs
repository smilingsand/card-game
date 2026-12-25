// @vitest-environment node
import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRoundOver } from "@card-game/guandan-core";
import { build } from "../../frontend/node_modules/esbuild/lib/main.js";
import { startMiniflare } from "./support/miniflare.mjs";

const temporaryPaths = [];
const names = ["曹操", "刘备", "孙权", "周瑜"];
const seats = ["south", "east", "north", "west"];

async function runtime(directory, testSeed) {
  const root = directory ?? (await mkdtemp(join(tmpdir(), "p3-11-chaos-")));
  if (!directory) temporaryPaths.push(root);
  const scriptPath = join(root, "worker.mjs");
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
    durableObjectsPersist: join(root, "sqlite"),
    bindings: {
      ENVIRONMENT: "local",
      SESSION_TTL_SECONDS: "3600",
      RATE_LIMIT_PER_MINUTE: "1000",
      ROOM_SEED_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      ROOM_INVITE_HASH_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      P3_TEST_MODE: "true",
      ...(testSeed ? { P3_TEST_SEED: testSeed } : {}),
    },
  });
}
async function post(instance, path, body, cookie) {
  return instance.dispatchFetch(`https://local.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}
async function identity(instance) {
  return (await post(instance, "/v1/session", {})).headers.get("set-cookie");
}
async function started(instance, humanCount, now, initialLeader) {
  const cookies = await Promise.all(
    Array.from({ length: humanCount }, () => identity(instance)),
  );
  const created = await post(
    instance,
    "/v1/rooms",
    { displayName: names[0], seat: seats[0], now },
    cookies[0],
  );
  const { roomId, inviteCode } = await created.json();
  for (let index = 1; index < humanCount; index += 1)
    expect(
      (
        await post(
          instance,
          `/v1/rooms/${roomId}/join`,
          { displayName: names[index], seat: seats[index], inviteCode, now },
          cookies[index],
        )
      ).status,
    ).toBe(200);
  for (const cookie of cookies)
    expect(
      (await post(instance, `/v1/rooms/${roomId}/ready`, { now }, cookie))
        .status,
    ).toBe(200);
  const start = await post(
    instance,
    `/v1/rooms/${roomId}/start`,
    { now, ...(initialLeader ? { initialLeader } : {}) },
    cookies[0],
  );
  if (!start.ok)
    throw new Error(
      JSON.stringify({ roomId, initialLeader, start: await start.json() }),
    );
  return { roomId, cookies };
}
async function replay(instance, roomId, cookie) {
  const response = await instance.dispatchFetch(
    `https://local.test/v1/authority/${roomId}/replay`,
    { headers: { cookie } },
  );
  expect(response.status).toBe(200);
  return response.json();
}
function assertSafe(value) {
  expect(JSON.stringify(value)).not.toMatch(
    /seed|encryptedSeed|token|cookie|evaluation|cardsById/i,
  );
}
/** 按服务端给本人的提示行动；空提示表示过牌。 */
function hintedAction(view) {
  if (!view.hintCardIds)
    throw new Error(`no hint for ${view.seat}, current ${view.current}`);
  return view.hintCardIds.length > 0
    ? { kind: "play", cardIds: view.hintCardIds }
    : { kind: "pass" };
}
/** 测试模式没有闹钟：推进时钟并核对房间，让到点的机器人行动一手。 */
async function runDueBot(instance, roomId, cookie, now) {
  const response = await post(
    instance,
    `/v1/rooms/${roomId}/presence`,
    { connected: true, recover: true, now },
    cookie,
  );
  expect(response.status).toBe(200);
}
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 40));
}
/** 等到这类消息收够为止（机器忙时固定等几十毫秒不够），再停一下看有没有多余的。 */
async function receive(received, type, count = 1, matches = () => true) {
  await vi.waitFor(
    () =>
      expect(
        received.filter((item) => item.type === type && matches(item)).length,
      ).toBeGreaterThanOrEqual(count),
    5_000,
  );
  await settle();
}
async function openRealtime(instance, roomId, cookie) {
  const response = await instance.dispatchFetch(
    `https://local.test/v1/rooms/${roomId}/realtime`,
    { headers: { upgrade: "websocket", cookie } },
  );
  expect(response.status).toBe(101);
  response.webSocket.accept();
  return response.webSocket;
}
function receivedMessages(socket) {
  const received = [];
  socket.addEventListener("message", (event) =>
    received.push(JSON.parse(event.data)),
  );
  return received;
}
async function startedAtSeat(instance, seat, now) {
  const cookie = await identity(instance);
  const created = await post(
    instance,
    "/v1/rooms",
    { displayName: names[seats.indexOf(seat)], seat, now },
    cookie,
  );
  expect(created.status).toBe(201);
  const { roomId } = await created.json();
  expect(
    (await post(instance, `/v1/rooms/${roomId}/ready`, { now }, cookie)).status,
  ).toBe(200);
  expect(
    (await post(instance, `/v1/rooms/${roomId}/start`, { now }, cookie)).status,
  ).toBe(200);
  return { roomId, cookie };
}
afterEach(async () =>
  Promise.all(
    temporaryPaths
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  ),
);

test("P3-11: 1–3 真人空座机器人各三局、四真人三局均经 Authority 推进且个人投影安全", async () => {
  const instance = await runtime();
  try {
    let now = Date.now();
    for (const humanCount of [1, 2, 3, 4])
      for (let game = 0; game < 3; game += 1) {
        const { roomId, cookies } = await started(
          instance,
          humanCount,
          (now += 1000),
          humanCount < 4 ? seats[humanCount] : undefined,
        );
        const before = await replay(instance, roomId, cookies[0]);
        const views = await Promise.all(
          cookies.map((cookie) =>
            instance
              .dispatchFetch(
                `https://local.test/v1/rooms/${roomId}/game-view`,
                { headers: { cookie } },
              )
              .then(async (response) => ({
                status: response.status,
                body: await response.json(),
              })),
          ),
        );
        for (const [index, view] of views.entries()) {
          expect(view.status).toBe(200);
          expect(view.body.seat).toBe(seats[index]);
          expect(view.body.positions.bottom).toBe(seats[index]);
          assertSafe(view.body);
        }
        if (humanCount < 4)
          await runDueBot(instance, roomId, cookies[0], (now += 1_500));
        const after = await replay(instance, roomId, cookies[0]);
        expect(after.eventCount).toBeGreaterThanOrEqual(before.eventCount);
        // 1–3 名真人时由空座的机器人首出，只能经 Authority 内部命令行动。
        if (humanCount < 4) expect(after.eventCount).toBeGreaterThan(0);
      }
  } finally {
    await instance.dispose();
  }
}, 120_000);

test("P3-11: 五次重启与协议/ACK 混沌保持连续个人重放，且拒绝旧协议", async () => {
  const root = await mkdtemp(join(tmpdir(), "p3-11-restart-"));
  temporaryPaths.push(root);
  let instance = await runtime(root);
  try {
    const { roomId, cookies } = await started(instance, 1, Date.now());
    for (let index = 0; index < 5; index += 1) {
      const before = await replay(instance, roomId, cookies[0]);
      await instance.dispose();
      instance = await runtime(root);
      const after = await replay(instance, roomId, cookies[0]);
      expect(after).toEqual(before);
    }
    for (let index = 0; index < 3; index += 1) {
      const socket = await openRealtime(instance, roomId, cookies[0]);
      const received = receivedMessages(socket);
      socket.send(
        JSON.stringify({
          type: "hello",
          protocolVersion: "p3-ws-v1",
          roomId,
          payload: { lastEventSequence: 0 },
        }),
      );
      await receive(received, "hello.accepted");
      expect(received).toContainEqual(
        expect.objectContaining({ type: "hello.accepted" }),
      );
      assertSafe(received);
      socket.close(1000, "p3-11-compatible-protocol-complete");
    }
    for (let index = 0; index < 3; index += 1) {
      const response = await instance.dispatchFetch(
        `https://local.test/v1/rooms/${roomId}/realtime`,
        { headers: { upgrade: "websocket", cookie: cookies[0] } },
      );
      expect(response.status).toBe(101);
      response.webSocket.accept();
      const received = [];
      response.webSocket.addEventListener("message", (event) =>
        received.push(JSON.parse(event.data)),
      );
      response.webSocket.send(
        JSON.stringify({
          type: "hello",
          protocolVersion: "p3-ws-v0",
          roomId,
          payload: { lastEventSequence: 0 },
        }),
      );
      await receive(received, "protocol.unsupported");
      // 重新连上时的房间更新通知与协议协商无关。
      expect(received.filter((item) => item.type !== "roomChanged")).toEqual([
        expect.objectContaining({ type: "protocol.unsupported" }),
      ]);
      assertSafe(received);
    }
  } finally {
    await instance.dispose();
  }
}, 120_000);

test("P3-11: ACK 重复、乱序和缺口重放各五次保持连续且不泄露个人投影", async () => {
  const instance = await runtime();
  try {
    const { roomId, cookie } = await startedAtSeat(
      instance,
      "east",
      Date.now(),
    );
    const socket = await openRealtime(instance, roomId, cookie);
    const received = receivedMessages(socket);
    socket.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: "p3-ws-v1",
        roomId,
        payload: { lastEventSequence: 0 },
      }),
    );
    await receive(received, "hello.accepted");
    let expected = 1;
    for (let index = 0; index < 5; index += 1) {
      const command = {
        type: "command",
        protocolVersion: "p3-ws-v1",
        roomId,
        payload: {
          clientCommandId: `p3-11-sync-${index}`,
          expectedEventSequence: expected,
          kind: "sync",
        },
      };
      socket.send(JSON.stringify(command));
      await receive(received, "ack", index * 2 + 1);
      socket.send(JSON.stringify(command));
      await receive(received, "ack", index * 2 + 2);
      socket.send(
        JSON.stringify({
          ...command,
          payload: {
            ...command.payload,
            clientCommandId: `p3-11-stale-${index}`,
            expectedEventSequence: expected - 1,
          },
        }),
      );
      await receive(received, "command.conflict", index + 1);
      socket.send(
        JSON.stringify({
          type: "resync",
          protocolVersion: "p3-ws-v1",
          roomId,
          payload: { afterEventSequence: Math.max(0, expected - 1) },
        }),
      );
      const next = expected + 1;
      await receive(
        received,
        "serverEvent",
        1,
        (item) => item.payload.eventSequence === next,
      );
      expected = next;
    }
    const acknowledgements = received.filter(
      (message) => message.type === "ack",
    );
    expect(acknowledgements).toHaveLength(10);
    for (let index = 0; index < 5; index += 1)
      expect(acknowledgements[index * 2]).toEqual(
        acknowledgements[index * 2 + 1],
      );
    expect(
      received.filter((message) => message.type === "command.conflict"),
    ).toHaveLength(5);
    const sequences = [
      ...new Set(
        received
          .filter((message) => message.type === "serverEvent")
          .map((message) => message.payload.eventSequence),
      ),
    ];
    expect(sequences).toEqual([1, 2, 3, 4, 5, 6]);
    assertSafe(received);
  } finally {
    await instance.dispose();
  }
}, 120_000);

test("P3-11: 五个固定 seed 的真实 Authority 动作可正常结算；过期房间三次稳定拒绝后续动作", async () => {
  const fixedSeeds = [
    "0123456789abcdef00112233445566778899aabbccddeefffedcba9876543210",
    "1123456789abcdef00112233445566778899aabbccddeefffedcba9876543210",
    "2123456789abcdef00112233445566778899aabbccddeefffedcba9876543210",
    "3123456789abcdef00112233445566778899aabbccddeefffedcba9876543210",
    "4123456789abcdef00112233445566778899aabbccddeefffedcba9876543210",
  ];
  for (const seed of fixedSeeds) {
    const instance = await runtime(undefined, seed);
    try {
      const base = Date.now();
      const { roomId, cookies } = await started(instance, 4, base);
      for (const cookie of cookies)
        expect(
          (
            await post(
              instance,
              `/v1/rooms/${roomId}/presence`,
              { connected: true, now: base },
              cookie,
            )
          ).status,
        ).toBe(200);
      let completed = false;
      for (let step = 0; step < 1_000; step += 1) {
        const now = base + step + 1;
        // The fixture advances a logical clock rather than waiting on wall
        // time. Keep all four real clients heartbeating on that same clock so
        // this settlement test exercises card play, not the separate P3-08
        // timeout/takeover path.
        if (step % 10 === 0)
          for (const cookie of cookies)
            expect(
              (
                await post(
                  instance,
                  `/v1/rooms/${roomId}/presence`,
                  { connected: true, now },
                  cookie,
                )
              ).status,
            ).toBe(200);
        const completeView = await instance.dispatchFetch(
          `https://local.test/v1/rooms/${roomId}/game-view`,
          { headers: { cookie: cookies[0] } },
        );
        expect(completeView.status).toBe(200);
        const publicView = await completeView.json();
        if (isRoundOver(publicView.finished)) {
          completed = true;
          break;
        }
        const actorIndex = seats.indexOf(publicView.current);
        const actorView = await instance.dispatchFetch(
          `https://local.test/v1/rooms/${roomId}/game-view`,
          { headers: { cookie: cookies[actorIndex] } },
        );
        const view = await actorView.json();
        const currentReplay = await replay(
          instance,
          roomId,
          cookies[actorIndex],
        );
        const action = hintedAction(view);
        const submitted = await post(
          instance,
          `/v1/rooms/${roomId}/actions`,
          {
            commandId: `settlement-${step}`,
            expectedEventSequence: currentReplay.eventCount - 1,
            now,
            ...action,
          },
          cookies[actorIndex],
        );
        if (!submitted.ok)
          throw new Error(
            JSON.stringify({
              roomId,
              seed,
              eventSequence: currentReplay.eventCount,
              replay: currentReplay,
              error: await submitted.json(),
            }),
          );
      }
      expect(completed).toBe(true);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { roomId: expiredRoom, cookie } = await startedAtSeat(
          instance,
          "east",
          base + attempt * 1_000,
        );
        const expired = await post(
          instance,
          `/v1/rooms/${expiredRoom}/actions`,
          {
            commandId: `expired-${attempt}`,
            expectedEventSequence: 0,
            kind: "pass",
            now: base + 2_592_000_000 + attempt * 1_000,
          },
          cookie,
        );
        expect(expired.status).not.toBe(200);
        expect([410, 503]).toContain(expired.status);
      }
    } finally {
      await instance.dispose();
    }
  }
}, 240_000);

test("P3-11: single human action is acknowledged before subsequent bot turns", async () => {
  const instance = await runtime();
  try {
    const now = Date.now();
    const { roomId, cookies } = await started(instance, 1, now, "west");
    await runDueBot(instance, roomId, cookies[0], now + 1_500);
    const beforeResponse = await instance.dispatchFetch(
      `https://local.test/v1/rooms/${roomId}/game-view`,
      { headers: { cookie: cookies[0] } },
    );
    expect(beforeResponse.status).toBe(200);
    const before = await beforeResponse.json();
    expect(before.current).toBe("south");
    const action = hintedAction(before);
    const submittedAt = Date.now();
    const submitted = await post(
      instance,
      `/v1/rooms/${roomId}/actions`,
      {
        commandId: "human-action-before-bot-run",
        expectedEventSequence: before.eventSequence,
        now: now + 1_501,
        ...action,
      },
      cookies[0],
    );
    expect(submitted.status).toBe(200);
    expect(Date.now() - submittedAt).toBeLessThan(1_000);
    const acknowledged = await submitted.json();
    expect(acknowledged.view.eventSequence).toBe(before.eventSequence + 1);
    expect(acknowledged.view.remainingCardCounts.south).toBe(
      before.remainingCardCounts.south - (action.cardIds?.length ?? 0),
    );
    expect(acknowledged.view.current).toBe("east");
    await settle();
    // Test mode has no wall-clock alarm: explicitly advance the same controlled
    // clock to run the pending internal bot command after the human ACK.
    await runDueBot(instance, roomId, cookies[0], now + 1_502);
    await runDueBot(instance, roomId, cookies[0], now + 3_100);
    const afterResponse = await instance.dispatchFetch(
      `https://local.test/v1/rooms/${roomId}/game-view`,
      { headers: { cookie: cookies[0] } },
    );
    expect(afterResponse.status).toBe(200);
    const after = await afterResponse.json();
    expect(after.eventSequence).toBeGreaterThan(
      acknowledged.view.eventSequence,
    );
  } finally {
    await instance.dispose();
  }
}, 30_000);

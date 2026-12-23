// @vitest-environment node
/** 多人验收 A 组（大厅）和 D 组（断线与命令）。标准见 docs/multiplayer-acceptance.md。 */
import { afterEach, expect, test } from "vitest";
import {
  BOT_TURN_MS,
  NAMES,
  SEATS,
  cleanUp,
  openRoom,
  startTable,
} from "./support/table.mjs";

afterEach(cleanUp);

const settle = (milliseconds = 60) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

test("A1 服务端告诉每个人自己坐哪，客人不会被当成房主", async () => {
  const table = await openRoom({ humanSeats: ["south", "east", "north"] });
  for (const seat of table.humanSeats) {
    const { status, body } = await table.players[seat].get("view");
    expect(status).toBe(200);
    expect(body.viewerSeat).toBe(seat);
    const own = body.room.seats.find((item) => item.seat === body.viewerSeat);
    expect(own.isHost).toBe(seat === "south");
  }
  const ready = await table.players.east.post("ready");
  expect(ready.body.viewerSeat).toBe("east");
}, 30_000);

test("A2 客人在大厅主动离开后座位空出，由机器人补位，房主可以开局，别人可以再坐", async () => {
  const table = await openRoom({ humanSeats: ["south", "east", "north"] });
  await table.host.post("ready");
  await table.players.north.post("ready");
  // 东家没准备就走了。
  expect((await table.host.post("start")).status).toBe(422);
  expect((await table.players.east.post("leave")).status).toBe(200);
  expect((await table.players.east.get("view")).status).toBe(403);
  const { body } = await table.host.get("view");
  expect(body.room.seats.find((seat) => seat.seat === "east")).toMatchObject({
    controller: "bot",
    ready: true,
  });
  const rejoined = await table.players.east.post("join", {
    displayName: NAMES.east,
    seat: "east",
    inviteCode: table.inviteCode,
  });
  expect(rejoined.status).toBe(200);
  expect((await table.players.east.post("leave")).status).toBe(200);
  expect((await table.host.post("start")).status).toBe(200);
}, 30_000);

test("A3 房主断线六十秒后，房主身份转给在线最久的客人；原房主回来仍有座位", async () => {
  const table = await openRoom({ humanSeats: ["south", "east", "north"] });
  const { south, east, north } = table.players;
  await south.presence(true);
  await east.presence(true);
  table.now += 1_000;
  await north.presence(true);
  await south.presence(false);
  const hostSeat = async () =>
    (await east.get("view")).body.room.seats.find((seat) => seat.isHost).seat;
  await table.tick(59_000 - 30_000, east);
  await table.tick(29_000, east);
  expect(await hostSeat()).toBe("south");
  await north.presence(true);
  await table.tick(2_000, east);
  expect(await hostSeat()).toBe("east");
  await south.presence(true);
  expect((await south.get("view")).status).toBe(200);
  expect(await hostSeat()).toBe("east");
}, 30_000);

test("A4 大厅里的客人掉线五分钟仍没回来，座位自动空出；五分钟内回来则保留", async () => {
  const table = await openRoom({ humanSeats: ["south", "east", "north"] });
  const { south, east, north } = table.players;
  for (const player of [south, east, north]) await player.presence(true);
  await east.presence(false);
  await north.presence(false);
  for (let elapsed = 0; elapsed < 280_000; elapsed += 20_000)
    await table.tick(20_000, south);
  await north.presence(true);
  await table.tick(21_000, south);
  const seats = (await south.get("view")).body.room.seats;
  expect(seats.find((seat) => seat.seat === "east").controller).toBe("bot");
  expect(seats.find((seat) => seat.seat === "north").controller).toBe("human");
}, 30_000);

test("A7 客人加入后还没连上就消失，座位同样会空出，不会让房主永远开不了局", async () => {
  const table = await openRoom({ humanSeats: ["south", "east"] });
  const { south } = table.players;
  await south.presence(true);
  await south.post("ready");
  for (let elapsed = 0; elapsed < 340_000; elapsed += 20_000)
    await table.tick(20_000, south);
  const seats = (await south.get("view")).body.room.seats;
  expect(seats.find((seat) => seat.seat === "east").controller).toBe("bot");
  expect((await south.post("start")).status).toBe(200);
}, 30_000);

test("A5 只有房主能开局、重开和关闭房间；未准备不能开局", async () => {
  const table = await openRoom({ humanSeats: ["south", "east"] });
  const { south, east } = table.players;
  expect((await south.post("start")).status).toBe(422);
  await south.post("ready");
  await east.post("ready");
  expect((await east.post("start")).status).toBe(403);
  expect((await south.post("start")).status).toBe(200);
  const restart = { clientCommandId: "restart-1", expectedEventSequence: -1 };
  expect((await east.post("restart-match", restart)).status).toBe(403);
  expect((await east.post("restart-round", restart)).status).toBe(403);
  expect((await east.post("close")).status).toBe(403);
  expect((await south.post("close")).status).toBe(200);
  expect((await east.get("game-view")).status).toBe(404);
}, 30_000);

test("D1 同一玩家重新连接时，旧连接晚到的关闭不会把他误判为掉线", async () => {
  const table = await startTable({
    humanSeats: ["south", "east"],
    leader: "south",
  });
  const { south, east } = table.players;
  const old = await east.openSocket();
  const fresh = await east.openSocket();
  old.socket.close(1000, "replaced");
  await settle();
  // 若被误判掉线，此时东家会被机器人接管。
  await table.tick(BOT_TURN_MS, south);
  expect((await south.actOnHint()).status).toBe(200);
  const view = await east.view();
  expect(view.current).toBe("east");
  expect((await east.actOnHint(view)).status).toBe(200);
  fresh.socket.close(1000, "done");
}, 30_000);

test("D2 轮到的真人掉线：十秒内不代打，之后机器人只代打一手，回来后恢复本人", async () => {
  for (const seat of SEATS) {
    const other = seat === "south" ? "east" : "south";
    const table = await startTable({ humanSeats: [other, seat], leader: seat });
    const online = table.players[other];
    const absent = table.players[seat];
    await absent.presence(false);
    await table.tick(9_000);
    expect((await online.view()).eventSequence).toBe(-1);
    await table.tick(1_500);
    await table.tick(BOT_TURN_MS);
    expect((await online.view()).eventSequence).toBe(0);
    await absent.presence(true);
    // 打到再次轮到他，由本人决定。
    for (let step = 0; step < 24; step += 1) {
      const view = await online.view();
      if (view.current === seat) break;
      if (view.current === other) await online.actOnHint(view);
      await table.tick();
    }
    const view = await absent.view();
    expect(view.current).toBe(seat);
    await table.tick();
    await table.tick();
    expect((await absent.view()).eventSequence).toBe(view.eventSequence);
    expect((await absent.actOnHint()).status).toBe(200);
    await cleanUp();
  }
}, 60_000);

test("D3 开局后从未连上的真人也按掉线处理，不会让全桌干等", async () => {
  const table = await openRoom({ humanSeats: ["south", "east"] });
  const { south, east } = table.players;
  await south.presence(true);
  await south.post("ready");
  await east.post("ready");
  await south.post("start", { initialLeader: "east" });
  for (let elapsed = 0; elapsed < 45_000; elapsed += 5_000)
    await table.tick(5_000, south);
  expect((await south.view()).eventSequence).toBeGreaterThanOrEqual(0);
}, 30_000);

test("D4 重复提交同一命令只生效一次，返回同样的结果", async () => {
  const table = await startTable({ humanSeats: ["south"], leader: "south" });
  const before = await table.host.view();
  const options = {
    commandId: "same-command",
    expectedEventSequence: before.eventSequence,
  };
  const first = await table.host.act("play", before.hintCardIds, options);
  const second = await table.host.act("play", before.hintCardIds, options);
  expect(first.status).toBe(200);
  expect(second.body).toEqual(first.body);
  expect((await table.host.view()).eventSequence).toBe(
    before.eventSequence + 1,
  );
}, 30_000);

test("D5 用别人的命令号读不到别人的手牌", async () => {
  const table = await startTable({
    humanSeats: ["south", "east"],
    leader: "south",
  });
  const { south, east } = table.players;
  const view = await south.view();
  expect(
    (await south.act("play", view.hintCardIds, { commandId: "shared-id" }))
      .status,
  ).toBe(200);
  const stolen = await east.act("pass", undefined, { commandId: "shared-id" });
  expect(stolen.status).toBe(409);
  const visible = JSON.stringify(stolen.body);
  for (const card of (await south.view()).hand)
    expect(visible).not.toContain(card.id);
}, 30_000);

test("D6 玩家不能冒用机器人的命令号让机器人停手", async () => {
  const table = await startTable({ humanSeats: ["south"], leader: "south" });
  const reserved = await table.host.act("play", undefined, {
    commandId: "bot-east-1",
  });
  const view = await table.host.view();
  const hijack = await table.host.act("play", view.hintCardIds, {
    commandId: "bot-east-1",
  });
  expect([reserved.status, hijack.status]).toEqual([422, 422]);
  expect((await table.host.actOnHint()).status).toBe(200);
  await table.tick();
  await table.tick();
  expect((await table.host.view()).eventSequence).toBeGreaterThan(0);
}, 30_000);

test("A6 有人加入、准备或离开时，房主的界面会收到更新通知", async () => {
  const table = await openRoom({ humanSeats: ["south", "east"] });
  const { south, east } = table.players;
  const { socket, messages } = await south.openSocket();
  const notified = async (operation) => {
    await settle();
    const before = messages.length;
    expect((await operation()).status).toBe(200);
    await settle();
    return messages.slice(before).some((item) => item.type === "roomChanged");
  };
  expect(await notified(() => east.post("ready"))).toBe(true);
  expect(await notified(() => east.post("leave"))).toBe(true);
  expect(
    await notified(() =>
      east.post("join", {
        displayName: NAMES.east,
        seat: "west",
        inviteCode: table.inviteCode,
      }),
    ),
  ).toBe(true);
  socket.close(1000, "done");
}, 30_000);

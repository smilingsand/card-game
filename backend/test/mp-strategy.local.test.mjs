// @vitest-environment node
/** 多人房间选择机器人策略：权限、默认值、提示、换策略后重放。 */
import { afterEach, expect, test } from "vitest";
import { cleanUp, openRoom, startTable } from "./support/table.mjs";

afterEach(cleanUp);

/** 第二局两队各有一张大王，无论哪边赢都必须进贡。 */
const SEED = "0123456759abcdef00112233445566778899aabbccddeefffedcba9876543211";

test("S1 默认用最新策略；只有房主能换，全桌都看得到", async () => {
  const table = await openRoom({ humanSeats: ["south", "east"] });
  const { south, east } = table.players;
  const strategyOf = async (player) =>
    (await player.get("view")).body.room.botStrategy;
  expect(await strategyOf(south)).toBe("tactical-v3");

  const denied = await east.post("bot-strategy", {
    botStrategy: "tactical-v1",
  });
  expect(denied.status).toBe(403);
  const unknown = await south.post("bot-strategy", {
    botStrategy: "normal-vNext",
  });
  expect(unknown).toMatchObject({
    status: 422,
    body: { error: "invalid_strategy" },
  });
  expect(await strategyOf(east)).toBe("tactical-v3");

  const changed = await south.post("bot-strategy", {
    botStrategy: "tactical-v1",
  });
  expect(changed.status).toBe(200);
  expect(await strategyOf(east)).toBe("tactical-v1");
  expect(changed.body.room.seats.find((s) => s.seat === "west").strategy).toBe(
    "tactical-v1",
  );
}, 30_000);

test("S2 对局中换策略：提示和机器人改用新策略，牌局不中断，重启后仍有效", async () => {
  const hints = {};
  for (const botStrategy of ["tactical-v1", "tactical-v2", "tactical-v3"]) {
    const table = await startTable({
      humanSeats: ["south"],
      seed: SEED,
      leader: "south",
    });
    const { south } = table.players;
    expect((await south.view()).botStrategy).toBe("tactical-v3");
    expect((await south.post("bot-strategy", { botStrategy })).status).toBe(
      200,
    );
    // 跟着提示打几轮，机器人也照常行动。
    hints[botStrategy] = [];
    for (let step = 0; step < 24; step += 1) {
      const view = await south.view();
      expect(view.botStrategy).toBe(botStrategy);
      if (view.current === "south") {
        hints[botStrategy].push(view.hintCardIds.join());
        expect((await south.actOnHint(view)).status).toBe(200);
      } else {
        // 一次安排机器人行动，一次执行；真人刚出过牌时两次都需要。
        await table.tick();
        await table.tick();
        expect((await south.view()).eventSequence).toBeGreaterThan(
          view.eventSequence,
        );
      }
    }
    await table.restart();
    expect((await south.view()).botStrategy).toBe(botStrategy);
    await cleanUp();
  }
  expect(hints["tactical-v1"]).not.toEqual(hints["tactical-v2"]);
}, 60_000);

test("S3 机器人还贡后再换策略并重启：重放得到同一副手牌", async () => {
  const returned = {};
  for (const [used, later] of [
    ["tactical-v1", "tactical-v2"],
    ["tactical-v2", "tactical-v1"],
    ["tactical-v3", "tactical-v1"],
  ]) {
    // 南家进贡，北、西两家机器人还贡或收贡。
    const table = await startTable({
      humanSeats: ["south"],
      seed: SEED,
      leader: "south",
    });
    const { south } = table.players;
    await south.post("bot-strategy", { botStrategy: used });
    const completed = await south.post("complete-round", {
      finish: ["east", "west"],
    });
    expect(completed.status).toBe(200);
    expect((await south.actOnHint()).status).toBe(200);
    const before = await south.view();
    expect(before.tributeAction).toBeUndefined();
    returned[used] = before.match.tributeSummary;

    await south.post("bot-strategy", { botStrategy: later });
    await table.restart();
    const after = await south.view();
    expect(after.botStrategy).toBe(later);
    expect(after.hand).toEqual(before.hand);
    expect(after.match).toEqual(before.match);
    await cleanUp();
  }
  expect(returned["tactical-v3"]).toEqual(returned["tactical-v2"]);
  // v1 与 v2 还的牌不同，上面的重放检查才有意义。
  expect(returned["tactical-v1"]).not.toEqual(returned["tactical-v2"]);
}, 60_000);

// @vitest-environment node
/** 多人验收 B 组（整局与连续多局）和 E 组（速度、保密）。标准见 docs/multiplayer-acceptance.md。 */
import { afterEach, expect, test } from "vitest";
import { isRoundOver } from "@card-game/guandan-core";
import { BOT_TURN_MS, SEATS, cleanUp, startTable } from "./support/table.mjs";

afterEach(cleanUp);

/** 用这个种子，几局之内就有一方打过 A；换种子可能要打很多局。 */
const MATCH_WIN_SEED = (15_838).toString(16).padStart(64, "0");

/** 用这个种子且南家先出，第一局打成双下。 */
const DOUBLE_DOWN_SEED = (1).toString(16).padStart(64, "0");

/** 本局结束后，全桌看到同一份亮牌：只有手里还有牌的人，张数和本人的手牌都对得上。 */
function expectRevealed(views) {
  const [{ remainingCardCounts, revealedHands }] = views;
  for (const seat of SEATS)
    expect(revealedHands[seat]?.length ?? 0).toBe(remainingCardCounts[seat]);
  for (const view of views) {
    expect(view.revealedHands).toEqual(revealedHands);
    expect(view.revealedHands[view.seat] ?? []).toEqual(view.hand);
  }
}

/**
 * 真人都按提示出牌，直到打完 `rounds` 局，或整场分出胜负。每一步核对：
 * 序号连续、四家牌数一致、每人只看得到自己的牌。
 */
async function playRounds(table, rounds) {
  const players = table.humanSeats.map((seat) => table.players[seat]);
  const durations = { view: [], action: [] };
  const timed = async (kind, operation) => {
    const startedAt = performance.now();
    const result = await operation();
    durations[kind].push(performance.now() - startedAt);
    return result;
  };
  let stalled = 0;
  let last = "";
  for (let step = 0; step < rounds * 500; step += 1) {
    const views = [];
    for (const player of players)
      views.push(await timed("view", () => player.view()));
    if (isRoundOver(views[0].finished)) expectRevealed(views);
    if (views[0].match.winner || views[0].match.roundNumber > rounds)
      return { durations, views };
    expect(new Set(views.map((view) => view.eventSequence)).size).toBe(1);
    for (const [index, view] of views.entries()) {
      expect(view.seat).toBe(table.humanSeats[index]);
      expect(view.hand).toHaveLength(view.remainingCardCounts[view.seat]);
      if (isRoundOver(view.finished)) continue;
      // 本局没结束，谁的手牌都不能提前亮。
      expect(view.revealedHands).toBeUndefined();
      expect(view.continuedSeats).toBeUndefined();
      const others = views.filter((_, other) => other !== index);
      const publicIds = new Set(
        [
          ...view.publicActions,
          ...(view.completedTrickActions ?? []),
          ...(view.highestPlay ? [view.highestPlay] : []),
        ].flatMap((action) => action.cards.map((card) => card.id)),
      );
      const serialized = JSON.stringify(view);
      for (const card of others.flatMap((other) => other.hand))
        if (!publicIds.has(card.id))
          expect(serialized.includes(`"${card.id}"`)).toBe(false);
    }
    if (isRoundOver(views[0].finished)) {
      for (const player of players)
        expect((await player.continueRound(views[0])).status).toBe(200);
      continue;
    }
    const key = `${views[0].gameId}:${views[0].eventSequence}`;
    stalled = key === last ? stalled + 1 : 0;
    last = key;
    if (stalled > 4)
      throw new Error(
        `牌局卡住：第 ${views[0].match.roundNumber} 局，轮到 ${views[0].current}`,
      );
    const actor = views.find(
      (view) =>
        view.tributeAction ||
        (view.current === view.seat && view.hintCardIds !== undefined),
    );
    if (actor) {
      const result = await timed("action", () =>
        table.players[actor.seat].actOnHint(actor),
      );
      if (result.status !== 200)
        throw new Error(
          `${actor.seat} 按提示出牌被拒：${JSON.stringify(result.body)}`,
        );
    }
    table.now += BOT_TURN_MS;
    for (const player of players)
      await player.presence(true, { recover: true });
  }
  throw new Error(`没能在限定步数内打完 ${rounds} 局`);
}

for (const humanSeats of [["south"], ["west"], ["east", "north"], SEATS])
  test(`B1 真人在 ${humanSeats.join("、")}，其余机器人：连续打完三局，含贡牌，不卡住、不泄露手牌`, async () => {
    const table = await startTable({ humanSeats });
    const { durations } = await playRounds(table, 3);
    // 用 95 分位而不是最大值：测试机瞬时繁忙时，个别请求会停顿数秒。
    for (const values of Object.values(durations)) {
      values.sort((left, right) => left - right);
      expect(values[Math.floor(values.length * 0.95)]).toBeLessThan(300);
    }
  }, 120_000);

test("B2 重开本局保留等级，重新开赛清零；旧命令不能影响新牌局", async () => {
  const table = await startTable({ humanSeats: ["south", "east"] });
  await playRounds(table, 1);
  const { south } = table.players;
  const second = await south.view();
  expect(second.match.roundNumber).toBe(2);
  const restarted = await south.post("restart-round", {
    clientCommandId: "restart-round-1",
    expectedEventSequence: second.eventSequence,
  });
  expect(restarted.status).toBe(200);
  const redealt = await south.view();
  expect(redealt.match.roundNumber).toBe(2);
  expect(redealt.match.levels).toEqual(second.match.levels);
  expect(redealt.gameId).not.toBe(second.gameId);
  expect(redealt.hand).not.toEqual(second.hand);
  const rematch = await south.post("restart-match", {
    clientCommandId: "restart-match-1",
    expectedEventSequence: redealt.eventSequence,
  });
  expect(rematch.status).toBe(200);
  const fresh = await south.view();
  expect(fresh.match).toMatchObject({
    roundNumber: 1,
    levels: { northSouth: "2", eastWest: "2" },
  });
  const stale = await south.act("play", [redealt.hand[0].id], {
    expectedEventSequence: redealt.eventSequence,
  });
  expect(stale.status).toBe(409);
}, 90_000);

test("B10 重开本局后，全桌都看得到每一手新出的牌", async () => {
  const table = await startTable({ humanSeats: ["south", "east"] });
  const { south, east } = table.players;
  const step = async () => {
    const views = [await south.view(), await east.view()];
    const actor = views.findIndex(
      (view) => view.tributeAction || view.hintCardIds,
    );
    if (actor === -1) await table.tick();
    else await [south, east][actor].actOnHint(views[actor]);
  };
  // 先打过至少一墩，再重开。
  for (let count = 0; count < 12; count += 1) await step();
  const before = await south.view();
  const restarted = await south.post("restart-round", {
    clientCommandId: "restart-round-visible",
    expectedEventSequence: before.eventSequence,
  });
  expect(restarted.status).toBe(200);
  expect((await south.view()).publicActions).toEqual([]);
  const actors = new Set();
  for (let count = 0; count < 12; count += 1) {
    await step();
    for (const view of [await south.view(), await east.view()]) {
      if (!view.highestPlay) continue;
      const shown = view.publicActions.find(
        (action) => action.actor === view.highestPlay.actor,
      );
      expect(shown?.cards).toEqual(view.highestPlay.cards);
      for (const action of view.publicActions) actors.add(action.actor);
    }
  }
  expect([...actors].sort()).toEqual(["east", "north", "south", "west"]);
}, 90_000);

test("B5 打过 A：整场结束，全桌结果一致且不再发牌；房主重新开赛后从 2 开始", async () => {
  const table = await startTable({
    humanSeats: ["south", "east"],
    seed: MATCH_WIN_SEED,
  });
  const { south, east } = table.players;
  // 首局直接给出南北双上，J 升到 A；从第二局开始真实打 A。
  const prepared = await south.post("complete-round", {
    finish: ["south", "north"],
    levels: { northSouth: "J", eastWest: "2" },
  });
  expect(prepared.status).toBe(200);
  expect((await south.view()).match).toMatchObject({
    roundNumber: 2,
    levels: { northSouth: "A", eastWest: "2" },
  });
  const { views } = await playRounds(table, 12);
  const [head, , , last] = views[0].finished;
  const team = ["south", "north"].includes(head) ? "northSouth" : "eastWest";
  for (const view of views) {
    expect(view.match.winner).toBe(team);
    expect(view.match.levels[team]).toBe("A");
    expect(view.finished).toEqual(views[0].finished);
    expect(view.canPass).toBe(false);
    expect(view.hintCardIds).toBeUndefined();
  }
  expect(["south", "north"].includes(last)).toBe(team !== "northSouth");

  // 时间过去多久都停在这里，服务重启后也一样。
  const frozen = await south.view();
  for (let count = 0; count < 5; count += 1) await table.tick();
  await table.restart();
  await table.tick();
  expect(await south.view()).toEqual(frozen);

  const played = await south.act("pass");
  expect(played.status).toBe(409);
  expect(played.body.error).toBe("match_over");
  const redeal = await south.post("restart-round", {
    clientCommandId: "after-win-round",
    expectedEventSequence: frozen.eventSequence,
  });
  expect(redeal.status).toBe(409);
  expect(redeal.body.error).toBe("match_over");
  const rematchInput = {
    clientCommandId: "after-win-match",
    expectedEventSequence: frozen.eventSequence,
  };
  expect((await east.post("restart-match", rematchInput)).status).toBe(403);
  expect((await south.post("restart-match", rematchInput)).status).toBe(200);
  const fresh = await east.view();
  expect(fresh.match.winner).toBeUndefined();
  expect(fresh.match).toMatchObject({
    roundNumber: 1,
    levels: { northSouth: "2", eastWest: "2" },
  });
  await playRounds(table, 1);
  expect((await south.view()).match.roundNumber).toBe(2);
}, 120_000);

test("B6 双下：对方两家出完即结束本局，输方两人各贡一张，全桌看到的一致", async () => {
  const table = await startTable({
    humanSeats: ["south", "east"],
    seed: DOUBLE_DOWN_SEED,
    leader: "south",
  });
  const { views } = await playRounds(table, 1);
  const [head, second] = views[0].match.previousFinish;
  const opposite = {
    south: "north",
    north: "south",
    east: "west",
    west: "east",
  };
  expect(second).toBe(opposite[head]);
  const team = ["south", "north"].includes(head) ? "northSouth" : "eastWest";
  for (const view of views) {
    expect(view.match.previousFinish).toEqual([head, second]);
    expect(view.match.levels[team]).toBe("5");
    expect(view.finished).toEqual([]);
    expect(view.hand).toHaveLength(27);
  }
  // 贡牌走完后能接着打完第二局。
  await playRounds(table, 2);
  expect((await table.players.east.view()).match.roundNumber).toBe(3);
}, 90_000);

test("B7 一局打完停住：全桌看到名次和输家剩牌，在线真人都点过继续才发下一局", async () => {
  const table = await startTable({
    humanSeats: SEATS,
    seed: DOUBLE_DOWN_SEED,
    leader: "south",
  });
  const { south, east, north, west } = table.players;
  const early = await south.continueRound(await south.view());
  expect([early.status, early.body.error]).toEqual([409, "round_not_over"]);
  let view = await south.view();
  while (view.finished.length < 2) {
    table.now += 100;
    const actor = table.players[view.current];
    expect((await actor.actOnHint()).status).toBe(200);
    view = await south.view();
  }
  const losers = SEATS.filter((seat) => !view.finished.includes(seat));
  const settled = async (continuedSeats) => {
    const views = [];
    for (const seat of SEATS) views.push(await table.players[seat].view());
    expectRevealed(views);
    expect(Object.keys(views[0].revealedHands).sort()).toEqual(
      [...losers].sort(),
    );
    for (const seen of views) {
      expect(seen.finished).toEqual(view.finished);
      expect(seen.match.roundNumber).toBe(1);
      expect(seen.highestPlay.actor).toBe(view.finished[1]);
      expect(seen.canPass).toBe(false);
      expect(seen.hintCardIds).toBeUndefined();
      expect([...seen.continuedSeats].sort()).toEqual(
        [...continuedSeats].sort(),
      );
    }
  };
  // 没人点就一直停着，过多久都一样。
  for (let count = 0; count < 4; count += 1) {
    for (const seat of SEATS) await table.players[seat].presence(true);
    await table.tick(20_000);
  }
  await settled([]);

  const [loser] = losers;
  const { hand, eventSequence } = await table.players[loser].view();
  const late = await table.players[loser].act("play", [hand[0].id]);
  expect([late.status, late.body.error]).toEqual([409, "round_over"]);
  const redo = await south.post("restart-round", {
    clientCommandId: "restart-after-loss",
    expectedEventSequence: eventSequence,
  });
  expect([redo.status, redo.body.error]).toEqual([409, "round_over"]);

  // 过期的点击不算；同一人重复点只算一次；服务重启不丢已点过的人。
  const stale = await south.continueRound({ eventSequence: eventSequence - 1 });
  expect([stale.status, stale.body.error]).toEqual([
    409,
    "event_sequence_conflict",
  ]);
  for (const player of [south, south, east, north])
    expect((await player.continueRound(view)).status).toBe(200);
  await settled(["south", "east", "north"]);
  await table.restart();
  await table.tick(100);
  await settled(["south", "east", "north"]);

  expect((await west.continueRound(view)).status).toBe(200);
  const next = await south.view();
  expect(next.match).toMatchObject({
    roundNumber: 2,
    previousFinish: view.finished,
  });
  expect(next.hand).toHaveLength(27);
  expect(next.revealedHands).toBeUndefined();
  expect(next.continuedSeats).toBeUndefined();
  // 晚到的重复点击不会带到新的一局。
  expect((await south.continueRound(view)).status).toBe(409);
}, 60_000);

test("B8 真实时钟：其他人都点过继续，剩下的一人断线满十秒后，服务端自己发下一局", async () => {
  const table = await startTable({ humanSeats: SEATS, realTime: true });
  const { south, east, north, west } = table.players;
  const { messages } = await south.openSocket();
  let view = await south.view();
  while (!isRoundOver(view.finished)) {
    table.now = Date.now();
    expect((await table.players[view.current].actOnHint()).status).toBe(200);
    view = await south.view();
  }
  expect(view.match.roundNumber).toBe(1);
  table.now = Date.now();
  await west.presence(false);
  for (const player of [south, east, north])
    expect((await player.continueRound(view)).status).toBe(200);
  await new Promise((resolve) => setTimeout(resolve, 7_000));
  expect((await south.view()).match.roundNumber).toBe(1);
  const heard = messages.length;
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  // 先收到更新通知，再看到新的一局。
  expect(messages.length).toBeGreaterThan(heard);
  expect((await south.view()).match.roundNumber).toBe(2);
}, 60_000);

test("B9 唯一的真人在局末断线：一直停在结果；回来后自己点过才继续", async () => {
  const table = await startTable({
    humanSeats: ["south"],
    seed: DOUBLE_DOWN_SEED,
    leader: "south",
  });
  const { south } = table.players;
  let view = await south.view();
  for (let step = 0; !isRoundOver(view.finished); step += 1) {
    expect(step).toBeLessThan(400);
    if (view.hintCardIds)
      expect((await south.actOnHint(view)).status).toBe(200);
    await table.tick();
    view = await south.view();
  }
  await south.presence(false);
  table.now += 60_000;
  await south.presence(true);
  await table.tick();
  expect(await south.view()).toMatchObject({
    match: { roundNumber: 1 },
    finished: view.finished,
    continuedSeats: [],
  });
  expect((await south.continueRound(view)).status).toBe(200);
  expect((await south.view()).match.roundNumber).toBe(2);
}, 60_000);

test("B3 牌桌数据保持小巧，不下发全部合法出牌清单", async () => {
  const table = await startTable({ humanSeats: ["south"], leader: "south" });
  const view = await table.host.view();
  expect(view.legalActions).toBeUndefined();
  // 领出时不能过牌。
  expect(view.canPass).toBe(false);
  expect(JSON.stringify(view).length).toBeLessThan(16_000);
}, 30_000);

test("B4 真人的牌由服务端判定：不成牌型、压不住、不是自己的牌都会被拒，牌局不变", async () => {
  const table = await startTable({
    humanSeats: ["south", "east"],
    leader: "south",
  });
  const { south, east } = table.players;
  const view = await south.view();
  const eastHand = (await east.view()).hand;
  const single = view.hand.find((card) => card.rank !== "2");
  const mismatched = view.hand.find(
    (card) => card.rank !== single.rank && card.rank !== "2",
  );
  for (const cardIds of [
    [single.id, mismatched.id],
    [eastHand[0].id],
    ["no-such-card"],
    [single.id, single.id],
    [],
  ])
    expect((await south.act("play", cardIds)).status, String(cardIds)).toBe(
      422,
    );
  expect((await south.act("pass")).status).toBe(422);
  expect((await south.view()).eventSequence).toBe(view.eventSequence);
}, 30_000);

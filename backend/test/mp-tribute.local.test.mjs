// @vitest-environment node
/** 多人验收 C 组：贡牌。标准见 docs/multiplayer-acceptance.md。 */
import { afterEach, expect, test } from "vitest";
import {
  BOT_TURN_MS,
  SEATS,
  cleanUp,
  createRuntime,
  startTable,
} from "./support/table.mjs";

afterEach(cleanUp);

/** 第二局两队各有一张大王，无论哪边赢都必须进贡。 */
const SEED = "0123456759abcdef00112233445566778899aabbccddeefffedcba9876543211";
/** 第二局的两张大王都在南北手里，东西双上时南北抗贡。 */
const ANTI_TRIBUTE_SEED =
  "0123456789abcdef00112233445566778899aabbccddeefffedcba9876543210";
const NORTH_SOUTH_WIN = ["south", "north"];
const EAST_WEST_WIN = ["east", "west"];
/** 单下：只有末游西家向头游南家进贡。 */
const SOUTH_FIRST = ["south", "east", "north", "west"];

/** 直接结束第一局，停在第二局的贡牌阶段。 */
async function tributeTable(humanSeats, finish, seed = SEED) {
  const table = await startTable({ humanSeats, seed, leader: "south" });
  const completed = await table.host.post("complete-round", { finish });
  expect(completed.status).toBe(200);
  const { match } = await table.host.view();
  expect(match.roundNumber).toBe(2);
  if (seed === SEED) expect(match.tributeSummary.join()).not.toContain("抗贡");
  return table;
}

/** 牌局已离开贡牌阶段，并且轮到的人确实能继续：机器人会出牌，真人有牌权。 */
async function expectPlayable(table, absentSeat) {
  const view = await table.host.view();
  expect(view.tributeAction).toBeUndefined();
  if (table.humanSeats.includes(view.current) && view.current !== absentSeat) {
    const actor = table.players[view.current];
    expect((await actor.actOnHint()).status).toBe(200);
  } else {
    await table.tick();
    await table.tick();
  }
  expect((await table.host.view()).eventSequence).toBeGreaterThan(
    view.eventSequence,
  );
}

test("C1 只有非南家真人时，南家机器人自动进贡或还贡，牌局不会卡住", async () => {
  for (const seat of ["east", "north", "west"])
    for (const finish of [NORTH_SOUTH_WIN, EAST_WEST_WIN, SOUTH_FIRST]) {
      const table = await tributeTable([seat], finish);
      for (let step = 0; step < 3; step += 1) {
        const view = await table.host.view();
        if (!view.tributeAction) break;
        expect((await table.host.actOnHint(view)).status).toBe(200);
      }
      expect((await table.host.view()).match.tributeSummary).toHaveLength(
        finish === SOUTH_FIRST ? 1 : 2,
      );
      await expectPlayable(table);
      await cleanUp();
    }
}, 60_000);

test("C2 每位真人都自己选进贡或还贡的牌，系统不替他决定", async () => {
  for (const humanSeats of [
    ["east"],
    ["west"],
    ["south", "east"],
    ["north", "west"],
    SEATS,
  ]) {
    const table = await tributeTable(humanSeats, NORTH_SOUTH_WIN);
    // 东、西输了要进贡；南、北赢了要还贡。
    for (const [kind, seats] of [
      ["tribute", ["east", "west"]],
      ["return", ["south", "north"]],
    ])
      for (const seat of seats.filter((item) => humanSeats.includes(item))) {
        const player = table.players[seat];
        const view = await player.view();
        expect(view.tributeAction?.kind, `${humanSeats} 的 ${seat}`).toBe(kind);
        expect(view.hand.map((card) => card.id)).toEqual(
          expect.arrayContaining(view.tributeAction.cardIds),
        );
        const chosen = view.tributeAction.cardIds.at(-1);
        expect((await player.act(kind, [chosen])).status).toBe(200);
      }
    await expectPlayable(table);
    await cleanUp();
  }
}, 60_000);

test("C3 贡牌只能本人在自己的步骤里提交，且必须是允许的牌", async () => {
  const table = await tributeTable(["south", "east", "west"], NORTH_SOUTH_WIN);
  const { south, east, west } = table.players;
  const eastView = await east.view();
  const westView = await west.view();
  // 还没轮到还贡。
  expect(
    (await south.act("return", [(await south.view()).hand[0].id])).status,
  ).toBe(422);
  // 不能替别人进贡，也不能随便挑小牌。
  expect(
    (await east.act("tribute", [westView.tributeAction.cardIds[0]])).status,
  ).toBe(422);
  const notAllowed = eastView.hand.find(
    (card) => !eastView.tributeAction.cardIds.includes(card.id),
  );
  expect((await east.act("tribute", [notAllowed.id])).status).toBe(422);
  // 贡牌期间不能出牌。
  for (const player of [south, east, west]) {
    const view = await player.view();
    expect((await player.act("play", [view.hand[0].id])).status).toBe(409);
  }
  expect((await east.view()).eventSequence).toBe(eastView.eventSequence);
}, 30_000);

test("C4 该进贡或还贡的真人断线满十秒后由机器人代为完成，牌局继续", async () => {
  for (const [kind, finish] of [
    ["tribute", NORTH_SOUTH_WIN],
    ["return", EAST_WEST_WIN],
  ]) {
    const table = await tributeTable(["south", "east"], finish);
    const { south, east } = table.players;
    if (kind === "return") expect((await south.actOnHint()).status).toBe(200);
    expect((await east.view()).tributeAction?.kind).toBe(kind);
    await east.presence(false);
    // 宽限期内不代劳。
    await table.tick(9_000);
    expect((await east.view()).tributeAction?.kind).toBe(kind);
    await table.tick(BOT_TURN_MS);
    expect((await east.view()).tributeAction).toBeUndefined();
    if (kind === "tribute") expect((await south.actOnHint()).status).toBe(200);
    await expectPlayable(table, "east");
    await cleanUp();
  }
}, 60_000);

test("C5 贡牌进行到一半时服务重启，进度不丢、选择不变", async () => {
  const table = await tributeTable(["south", "east", "west"], NORTH_SOUTH_WIN);
  const { south, east, west } = table.players;
  const choice = (await east.view()).tributeAction.cardIds[0];
  expect((await east.act("tribute", [choice])).status).toBe(200);
  const before = await Promise.all([south, east, west].map((p) => p.view()));
  await table.restart();
  const after = await Promise.all([south, east, west].map((p) => p.view()));
  expect(after).toEqual(before);
  expect((await east.view()).tributeAction).toBeUndefined();
  for (const player of [west, south])
    expect((await player.actOnHint()).status).toBe(200);
  await expectPlayable(table);
}, 30_000);

test("C6 抗贡时没有人需要进贡，全桌看得到是谁的大王，直接开打", async () => {
  const table = await tributeTable(
    ["south", "east"],
    EAST_WEST_WIN,
    ANTI_TRIBUTE_SEED,
  );
  for (const player of Object.values(table.players)) {
    const view = await player.view();
    const reason = expect.stringMatching(
      /^抗贡：(?:(?:南|北)家两个大王|(?:南家大王，北家大王)|(?:北家大王，南家大王))$/u,
    );
    expect(view.match.tributeSummary).toEqual([reason]);
    const [summary] = view.match.tributeSummary;
    expect(view.match.tributeHint).toBe(
      `本局抗贡，无需进贡（${summary.slice("抗贡：".length)}）`,
    );
    expect(view.tributeWaitingSeats).toBeUndefined();
  }
  await expectPlayable(table);
}, 30_000);

test("C7 等别人进贡或还贡时，所有人都看得到在等谁，且没有人能抢先出牌", async () => {
  const table = await tributeTable(["south", "east", "west"], NORTH_SOUTH_WIN);
  const { south, east, west } = table.players;
  // 没交之前，不能让别人先看到他手里会交哪张。
  expect((await south.view()).match.tributeSummary).toEqual([]);
  expect((await east.actOnHint()).status).toBe(200);
  for (const player of [south, east, west]) {
    const view = await player.view();
    expect(view.tributeWaitingSeats).toEqual(["west"]);
    expect(view.match.tributeSummary).toEqual([
      expect.stringMatching(/^东家贡/u),
    ]);
    expect(view.canPass).toBe(false);
    expect(view.hintCardIds).toBeUndefined();
  }
}, 30_000);

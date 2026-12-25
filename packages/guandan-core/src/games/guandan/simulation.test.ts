// Shared Guandan core test.
import { expect, test } from "vitest";
import { runSimulation, runSimulationBatch } from "./simulation";
import { isRoundOver } from "./turns";

/*
 * 这里的模拟器只驱动旧机器人（basic / normal），供离线对照。旧机器人每手都枚举全部
 * 合法出牌，一局要几秒到一分多钟，所以只跑固定的短局。
 * 产品机器人的批量整局测试在 table-session.test.ts 和 tactical/ 里。
 */
const SHORT_GAME_SEED = 20;

test("固定 seed 的自动对局只提交合法动作并可完成结算", () => {
  const result = runSimulation(SHORT_GAME_SEED);

  expect(result).toMatchObject({
    seed: SHORT_GAME_SEED,
    ok: true,
    actionCount: expect.any(Number),
    settlement: { rulesVersion: "guandan-v1" },
  });
  expect(result.actionCount).toBeGreaterThan(0);
  if (result.ok) expect(isRoundOver(result.finish)).toBe(true);
}, 60_000);

test("固定 seed 可按座位混合初级与普通机器人", () => {
  const result = runSimulation(SHORT_GAME_SEED, {
    east: "normal",
    west: "normal",
    south: "basic",
    north: "basic",
  });

  expect(result).toMatchObject({ ok: true, seed: SHORT_GAME_SEED });
}, 60_000);

test("批量自动对局在全部成功时不报告失败 seed", () => {
  const result = runSimulationBatch({
    startSeed: SHORT_GAME_SEED,
    gameCount: 2,
  });

  expect(result).toEqual({ gameCount: 2, firstFailureSeed: undefined });
}, 60_000);

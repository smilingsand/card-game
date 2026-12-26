// Shared Guandan core source.
/** 固定牌例（见测试设计 B–E）：只写人能认同的结论，不写分数。 */
import type { Scenario } from "./scenario-testkit";

export interface TacticalCase {
  readonly id: string;
  readonly name: string;
  readonly scenario: Scenario;
  /** 参数形如 "single:9"、"pass"。 */
  readonly accept: (action: string) => boolean;
}
const isBomb = (action: string) =>
  /^(normal-bomb|straight-flush|four-jokers):/.test(action);

export const TACTICAL_CASES: readonly TacticalCase[] = [
  {
    id: "B1",
    name: "剩余手牌恰好一手时一次出完",
    scenario: {
      hand: "3s 3h 3d 5s 5c",
      counts: { east: 8, north: 9, west: 10 },
    },
    accept: (action) => action === "three-with-pair:3 3 3 5 5",
  },
  {
    id: "B2",
    name: "先出压不住的大牌，再出最后一手小牌",
    scenario: { hand: "bj 3s", counts: { east: 3, north: 3, west: 3 } },
    accept: (action) => action === "single:big-joker",
  },
  {
    id: "B3",
    name: "开局不先打王、级牌和炸弹",
    scenario: {
      hand:
        "3s 4h 5d 6c 7s 9h 9d 10s 10c Jh Jd" +
        " Ks Kh Kd As Ac 2s 2d sj bj 8s 8h 8d 8c 4s Qc 6d",
      counts: { east: 27, north: 27, west: 27 },
    },
    accept: (action) => !isBomb(action) && !/joker|(^|[ :])2( |$)/.test(action),
  },
  {
    id: "B4",
    name: "下家对手只剩 1 张时不领小单张",
    scenario: {
      hand: "3s 5s 5h 9d Jc Jd 7s 7h",
      counts: { east: 1, north: 12, west: 14 },
    },
    accept: (action) => !action.startsWith("single:"),
  },
  {
    id: "B5",
    name: "对家只剩 1 张时领小单张送走",
    scenario: {
      hand: "3s 5s 5h 9d 9c Kc Kd 7s 7h 7d",
      counts: { east: 16, north: 1, west: 17 },
    },
    accept: (action) => action === "single:3",
  },
  {
    id: "B6",
    name: "整手牌再好，开局也不先领王或炸弹",
    scenario: {
      level: "8",
      self: "west",
      hand: "3s 3h 4s 4h 5h 5s 6s 6h 7h 8c 8c 8h 8s 9c Jc Qc Ac Ah As Ah sj sj",
      counts: { east: 27, north: 27, south: 27 },
    },
    // 领单张 8（级牌）可以：重发隐藏牌 600 次打完，与领 3 没有可测差别（−0.08±0.12 级）。
    accept: (action) => !isBomb(action) && !/joker/.test(action),
  },
  {
    id: "B7",
    name: "手牌弱又还多时，不先领掉手里最大的 QQQKKK（用户试玩反馈）",
    scenario: {
      level: "3",
      self: "east",
      hand: "Kd Kh Kh Qh Qh Qs Jd 10s 10h 9s 9h 9d 9c 8d 8c 7s 7h 6s 6d 6c 5c 4s 4c 4c 2h 2h 2c",
      counts: { south: 27, north: 27, west: 27 },
    },
    accept: (action) => !isBomb(action) && !/[QK]/.test(action),
  },
  {
    id: "C1",
    name: "对手快走完时不再攥着级牌和炸弹过牌",
    scenario: {
      self: "north",
      hand: "2s 2c 2d Ks Kh Kd Qs Qh Qd 7s 7h 7d 7c 3s 4s 4h 5d 6c 8s 8h 9d 10c",
      counts: { east: 20, west: 8, south: 20 },
      table: { seat: "west", cards: "Kc" },
    },
    accept: (action) => action !== "pass",
  },
  {
    id: "C2",
    name: "用散牌跟小单张，不拆对子",
    scenario: {
      hand: "6s 6h 8s 8d 9c Js Jd Qs Qh Qd 3s 3h 4d 5c",
      counts: { east: 20, north: 20, west: 20 },
      table: { seat: "west", cards: "5s" },
    },
    accept: (action) => action === "single:9",
  },
  {
    id: "C3",
    name: "对手剩 1 张时用王压单张",
    scenario: {
      hand: "bj 3s 3h 4s 4d 6s 6h",
      counts: { east: 1, north: 10, west: 12 },
      table: { seat: "east", cards: "As" },
    },
    accept: (action) => action === "single:big-joker",
  },
  {
    id: "C4",
    name: "对手剩 2 张时用炸弹拦对子",
    scenario: {
      hand: "8s 8h 8d 8c 3s 5d 9c Js",
      counts: { east: 12, north: 14, west: 2 },
      table: { seat: "west", cards: "Qs Qd" },
    },
    accept: (action) => action === "normal-bomb:8 8 8 8",
  },
  {
    id: "D1",
    name: "开局不用六张炸弹炸一对 Q",
    scenario: {
      level: "J",
      self: "north",
      hand: "6c 9d Qd 4h 7d Ks 4c 2c Kc 10d 2s 6c 2d 4h 2c 5d Js Jh 5c 2s 9h 6h 9h Kd 2h",
      counts: { east: 25, west: 25, south: 25 },
      table: { seat: "east", cards: "Qc Qs" },
    },
    accept: (action) => !isBomb(action),
  },
  {
    id: "D2",
    name: "开局不用五张炸弹炸大王",
    scenario: {
      level: "6",
      self: "east",
      hand: "5h 8s Ad 9h 3s Qd 3c Jc 6h 8d 7d 3h 10c 9c Ks 9s 3d 7d 9d 3d Jd 4d 4h sj 7c 10s",
      counts: { north: 26, west: 27, south: 27 },
      table: { seat: "north", cards: "bj" },
    },
    accept: (action) => !isBomb(action),
  },
  {
    id: "D4",
    name: "对手第一手出顺子时不用六张炸弹",
    scenario: {
      level: "4",
      hand: "Qd Js Ah 7s 3s 4s 8s bj 8d Qs 4s 2c 4c 3c 7c 5h 8c Qc 6c Qs 5h Qh 8h 6d Qd 6c Kh",
      counts: { east: 27, north: 27, west: 22 },
      table: { seat: "west", cards: "5c 6s 7s 8h 9d" },
    },
    accept: (action) => !isBomb(action),
  },
  {
    id: "D3",
    name: "只剩炸弹和两小手牌时，炸下来或留着炸弹，不拆牌",
    scenario: {
      hand: "8s 8h 8d 8c 5s 5h 5d 3s 3d",
      counts: { east: 9, north: 12, west: 10 },
      table: { seat: "west", cards: "As" },
    },
    // 重发隐藏牌 600 次打完，过牌比立刻炸好 0.15±0.05 级，两种都算对。
    accept: (action) => action === "normal-bomb:8 8 8 8" || action === "pass",
  },
  {
    id: "E1",
    name: "队友出小单张时顺走自己的散牌",
    scenario: {
      hand: "6s 8s 8d Js Jd Qs Qh Qd 3s 3h 4d 4c 9s 9h",
      counts: { east: 20, north: 20, west: 21 },
      table: { seat: "north", cards: "4s" },
    },
    accept: (action) => action === "single:6",
  },
  {
    id: "E2",
    name: "队友出了大牌就过",
    scenario: {
      hand: "6s 8s 8d Js Jd Qs Qh Qd 3s 3h 4d 4c sj bj",
      counts: { east: 20, north: 20, west: 21 },
      table: { seat: "north", cards: "As" },
    },
    accept: (action) => action === "pass",
  },
  {
    id: "E3",
    name: "队友剩 1 张且持有牌权时不抢",
    scenario: {
      hand: "9s 9h 9d 9c 3s 3h 4d 4c Kd Kc",
      counts: { east: 10, north: 1, west: 12 },
      table: { seat: "north", cards: "As Ah Ad" },
    },
    accept: (action) => action === "pass",
  },
  {
    id: "G1",
    name: "只剩炸弹和一小手牌时先出小牌：炸弹随时能走，走完由队友接风（用户试玩反馈）",
    scenario: {
      level: "5",
      self: "north",
      hand: "8s 8c 8d 8c 7c 7d",
      counts: { east: 1, west: 10, south: 2 },
    },
    accept: (action) => action === "pair:7 7",
  },
  {
    id: "G2",
    name: "对手剩 2 张、可能压住小对子直接走完时，不先出小对子",
    scenario: {
      level: "5",
      self: "north",
      hand: "As Ac Ad Ah 3c 3d",
      counts: { east: 2, west: 2, south: 20 },
    },
    accept: (action) => action !== "pair:3 3",
  },
  {
    id: "G3",
    name: "对手剩 4 张、可能整手就是炸弹时，不先出小对子",
    scenario: {
      level: "5",
      self: "north",
      hand: "As Ac Ad Ah 3c 3d",
      counts: { east: 4, west: 4, south: 20 },
    },
    accept: (action) => action !== "pair:3 3",
  },
  {
    id: "H1",
    name: "最后一手 ♣7653 加逢人配，按同花顺出，不当普通顺子（用户试玩反馈）",
    scenario: {
      level: "J",
      self: "west",
      hand: "7c 6c 5c Jh 3c",
      counts: { east: 18, north: 15, south: 21 },
    },
    accept: (action) => action.startsWith("straight-flush:"),
  },
];

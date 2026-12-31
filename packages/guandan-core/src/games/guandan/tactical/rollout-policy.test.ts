import { describe, expect, it } from "vitest";
import { createHandModel } from "./hand-model";
import {
  bombPower,
  BOMB,
  FULL,
  PAIR,
  SINGLE,
  TRIPLE,
  type PlayoutStart,
} from "./playout";
import { rolloutHand, RuleRollout, type RolloutHand } from "./rollout-policy";
import { rolloutSplit, STRAIGHT } from "./rollout-split";
import { cardsOf } from "./scenario-testkit";
import type { Play } from "./public-memory";

/** 打 2；座位依次为自己、下家、对家、上家。 */
const hand = (text: string): RolloutHand => {
  const model = createHandModel(text ? cardsOf(text) : [], "2");
  return rolloutHand(model, rolloutSplit(model, 0), 0);
};
const lead: PlayoutStart = { holder: 0, passes: 0, turn: 0, finished: [] };
const facing = (holder: number, current: Play): PlayoutStart => ({
  current,
  holder,
  passes: 0,
  turn: 0,
  finished: [],
});
const single = (strength: number): Play => ({
  type: "single",
  strength,
  size: 1,
});
const long = "3s 4h 6d 7c 9s 10d Jd Qh Kd";

describe("快速规则打法：选一步", () => {
  const rollout = new RuleRollout(0);

  it("一手能走完就走完", () => {
    const hands = ["9s 9h 9d 5s 5c", long, long, long].map(hand);
    expect(rollout.firstMove(hands, lead)).toEqual({ type: FULL, power: 9 });
    expect(
      rollout.firstMove(
        ["Ks", long, long, long].map(hand),
        facing(3, single(12)),
      ),
    ).toEqual({ type: SINGLE, power: 13 });
  });

  it("压不住就过牌", () => {
    const hands = ["3s 5d 8c", long, long, long].map(hand);
    expect(rollout.firstMove(hands, facing(3, single(14))).type).toBe(-1);
  });

  it("队友的大牌站得住时不抢，也不用炸弹炸队友", () => {
    const hands = ["bj 3s 3h 7d 7c 7s 7h 9d", long, "4s", long].map(hand);
    expect(rollout.firstMove(hands, facing(2, single(16))).type).toBe(-1);
  });

  it("对手只剩一张还领到牌权时，用炸弹拦下来", () => {
    const hands = ["7d 7c 7s 7h 9d 9c", long, long, "4s"].map(hand);
    expect(rollout.firstMove(hands, facing(3, single(17)))).toEqual({
      type: BOMB,
      power: bombPower("normal-bomb", 4, 7),
    });
  });

  it.each([
    ["对子拆成单张", "As Ah 3s 3h", single(13), SINGLE, 14],
    [
      "三张拆成对子",
      "As Ah Ad 3s",
      { type: "pair", strength: 13, size: 2 } as Play,
      PAIR,
      14,
    ],
    [
      "三带二拆出三张",
      "As Ah Ad 3s 3h 4c",
      { type: "triple", strength: 13, size: 3 } as Play,
      TRIPLE,
      14,
    ],
  ])("对手快走完时会拆牌去压：%s", (_name, own, current, type, power) => {
    const hands = [own, long, long, "5s 6d"].map(hand);
    expect(rollout.firstMove(hands, facing(3, current))).toEqual({
      type,
      power,
    });
  });
});

describe("快速规则打法：容易漏掉的出法", () => {
  const rollout = new RuleRollout(0);
  const straight = (strength: number): Play => ({
    type: "straight",
    strength,
    size: 5,
  });

  it("逢人配能把剩下的牌补成一手时，一次走完", () => {
    const hands = ["9s 9h 9d 5s 2h", long, long, long].map(hand);
    expect(rollout.firstMove(hands, lead)).toEqual({ type: FULL, power: 9 });
    const pair = ["Ks 2h", long, long, long].map(hand);
    expect(rollout.firstMove(pair, lead)).toEqual({ type: PAIR, power: 13 });
  });

  it("分成两张单张的王，可以合成对子去压", () => {
    const hands = ["bj bj 5s", long, long, "7s 8d"].map(hand);
    expect(
      rollout.firstMove(
        hands,
        facing(3, { type: "pair", strength: 14, size: 2 }),
      ),
    ).toEqual({ type: PAIR, power: 17 });
  });

  it("没有现成的顺子时，拆对子拼一手去压", () => {
    const hands = ["7s 7h 8d 8c 9s 9h 10d Jc Jd", long, long, "5s 6d"].map(
      hand,
    );
    expect(rollout.firstMove(hands, facing(3, straight(10)))).toEqual({
      type: STRAIGHT,
      power: 11,
    });
  });

  it("级牌在顺子里按原来的点数算", () => {
    // 打 9：7 8 9 10 J 是顺子。
    const nine = new RuleRollout(7);
    const hands = ["7s 8d 9c 10d Jc", long, long, "5s 6d"].map((text) => {
      const model = createHandModel(cardsOf(text), "9");
      return rolloutHand(model, rolloutSplit(model, 7), 7);
    });
    expect(nine.firstMove(hands, facing(3, straight(10)))).toEqual({
      type: STRAIGHT,
      power: 11,
    });
  });

  it("最大的牌收得回牌权时先出大牌，不把小单张留给对手", () => {
    const hands = ["bj 10c", "sj 4d", "5s", "Ks 6d 7d"].map(hand);
    expect(rollout.firstMove(hands, lead)).toEqual({ type: SINGLE, power: 17 });
  });

  it("只看自己的牌：别家手牌互换后，选择不变", () => {
    const seats = [
      "3s 3h 5d 7c 9s Jd Kc Kd As",
      "4s 4h 6d 8c Qs Qh 10d",
      "3d 6s 10c Kh Ks 8d 7h",
      "8s 9c Qd Qc Ah Ad Jc",
    ];
    // 三家各 7 张，合起来的牌不变，只换谁拿着。
    const pool = seats.slice(1).join(" ").split(" ");
    const moves = [0, 5, 11].map((shift) => {
      const mixed = pool.map((_, at) => pool[(at * 8 + shift) % pool.length]);
      const others = [0, 7, 14].map((from) =>
        mixed.slice(from, from + 7).join(" "),
      );
      return [seats[0], ...others].map(hand);
    });
    for (const start of [lead, facing(3, single(8)), facing(2, single(12))]) {
      const picked = moves.map((hands) => rollout.firstMove(hands, start));
      expect(picked[1]).toEqual(picked[0]);
      expect(picked[2]).toEqual(picked[0]);
    }
  });
});

describe("快速规则打法：打完一局", () => {
  const rollout = new RuleRollout(0);
  const deal = [
    "3s 3h 5d 7c 9s Jd",
    "4s 4h 6d 8c",
    "3d 6s 10c Kh Kc",
    "8d 9c Qs Qd As",
  ].map(hand);

  it("同样的输入得到同样的结果，且不改动输入", () => {
    const before = JSON.stringify(deal);
    const first = rollout.run(deal, lead);
    expect(rollout.run(deal, lead)).toBe(first);
    expect(new RuleRollout(0).run(deal, lead)).toBe(first);
    expect(JSON.stringify(deal)).toBe(before);
    expect([-3, -2, -1, 1, 2, 3]).toContain(first);
  });

  it("升级数按团队名次：双上 3、三游 2、末游 1，输了为负", () => {
    const start = (finished: number[]): PlayoutStart => ({ ...lead, finished });
    const none = hand("");
    // 自己先走完，对家已经或正要走完。
    expect(rollout.run([none, deal[1], none, deal[3]], start([0, 2]))).toBe(3);
    // 下家头游、上家也走完：对方双上。
    expect(rollout.run([deal[0], none, deal[2], none], start([1, 3]))).toBe(-3);
    // 自己一手走完得头游，对家只剩一张大王。
    const result = rollout.run(
      [hand("As"), deal[1], hand("bj"), deal[3]],
      lead,
    );
    expect(result).toBeGreaterThan(0);
  });

  it("从各种完整发牌开始都能打完，手牌多少与分手结果一致", () => {
    const ranks = "3 4 5 6 7 8 9 10 J Q K A".split(" ");
    for (let shift = 0; shift < 12; shift += 1) {
      const hands = [0, 1, 2, 3].map((seat) =>
        hand(
          Array.from(
            { length: 24 },
            (_, index) =>
              `${ranks[(index * 5 + shift) % 12]}${"shdc"[(seat + Math.floor(index / 12)) % 4]}`,
          ).join(" "),
        ),
      );
      const result = rollout.run(hands, lead);
      expect(Math.abs(result)).toBeGreaterThanOrEqual(1);
      expect(Math.abs(result)).toBeLessThanOrEqual(3);
    }
  });
});

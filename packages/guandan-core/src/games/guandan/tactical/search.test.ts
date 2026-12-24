import { describe, expect, it } from "vitest";
import { createHandModel } from "./hand-model";
import {
  bombSize,
  Dice,
  groupType,
  Playout,
  type SplitHand,
  TYPE_SIZE,
} from "./playout";
import { quickSplit } from "./quick-split";
import { cardsOf } from "./scenario-testkit";
import { VALUE_FEATURE_COUNT } from "./value-features";
import { ValueNet } from "./value-net";
import { VALUE_WEIGHTS } from "./value-weights";
import { WORLD_FEATURE_COUNT } from "./world-features";

const split = (text: string): SplitHand =>
  quickSplit(createHandModel(cardsOf(text), "2"), 0);
const cardsIn = ({ groups, bombs }: SplitHand) =>
  groups.reduce((sum, group) => sum + TYPE_SIZE[groupType(group)], 0) +
  bombs.reduce((sum, bomb) => sum + bombSize(bomb), 0);

describe("快速分手", () => {
  it.each([
    ["3s 4h 5d 6s 7c 9h 9d", 2],
    ["8s 8h 8d 5s 5c Ks", 2],
    ["3s 3h 4d 4s 5c 5h", 1],
    ["9s 9h 9d 9c 2h Ks Kd Kc", 2],
    ["sj sj bj bj 3s", 2],
  ])("%s 分成 %i 手，且一张不多一张不少", (text, count) => {
    const hand = split(text);
    expect(hand.groups.length + hand.bombs.length).toBe(count);
    expect(cardsIn(hand)).toBe(text.split(" ").length);
  });
});

describe("简化推演", () => {
  const start = { holder: 0, passes: 0, turn: 0, finished: [] };
  const weak = "3s 3h 5d 7c 9s Jd";

  it("一手能走完时必得头游；同样的种子结果相同", () => {
    const hands = ["As", weak, "4s 4h 6d 8c", "3d 6s 10c"].map(split);
    const results = [1, 2, 3].map((seed) =>
      new Playout().run(hands, start, new Dice(seed)),
    );
    for (const result of results) expect(result).toBeGreaterThan(0);
    expect(new Playout().run(hands, start, new Dice(1))).toBe(results[0]);
  });

  it("对手一手走完时，己方必输", () => {
    const hands = [weak, "As", "4s 4h 6d 8c", "3d 6s 10c"].map(split);
    expect(
      new Playout().run(
        hands,
        { ...start, holder: 1, turn: 1 },
        new Dice(1),
      ),
    ).toBeLessThan(0);
  });
});

describe("终局估值", () => {
  const inputs = VALUE_FEATURE_COUNT + WORLD_FEATURE_COUNT;

  it("权重大小与输入一致", () => {
    expect(() => new ValueNet(VALUE_WEIGHTS, inputs)).not.toThrow();
    expect(() => new ValueNet(VALUE_WEIGHTS, inputs + 1)).toThrow();
  });

  it("输入分两段累加，与一次累加的估值相同", () => {
    const net = new ValueNet(VALUE_WEIGHTS, inputs);
    const input = Float32Array.from({ length: inputs }, (_, index) =>
      index % 7 === 0 ? (index % 5) / 5 : 0,
    );
    const whole = new Float32Array(net.width);
    net.accumulate(input, 0, whole);
    const parts = new Float32Array(net.width);
    net.accumulate(input.slice(0, 200), 0, parts);
    net.accumulate(input.slice(200), 200, parts);
    expect(net.estimate(parts, 1)).toBeCloseTo(net.estimate(whole, 1), 3);
    expect(net.estimate(whole, 0)).not.toBe(net.estimate(whole, 1));
  });
});

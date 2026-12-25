/**
 * 训练数据的行：公开信息输入 + 三家真实手牌输入（Float16），标签为该方最终升级数。
 * 真实手牌只用于离线训练；运行时同样位置填的是抽样得到的假设手牌。
 * 输出：前缀.x 与前缀.y（每行 4 个 Float32：升级数、自己剩牌、场上最少剩牌、局号或组号）。
 */
import { closeSync, openSync, writeSync } from "node:fs";
import type { Seat } from "../../packages/guandan-core/src/platform/types";
import {
  changeCard,
  createHandModel
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import { quickSplit } from "../../packages/guandan-core/src/games/guandan/tactical/quick-split";
import { TURN_ORDER } from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import {
  playOf,
  prepare
} from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import { Simulator } from "../../packages/guandan-core/src/games/guandan/tactical/search";
import {
  VALUE_FEATURE_COUNT,
  ValueFeatures
} from "../../packages/guandan-core/src/games/guandan/tactical/value-features";
import {
  fillWorld,
  WORLD_FEATURE_COUNT
} from "../../packages/guandan-core/src/games/guandan/tactical/world-features";
import type { TurnAction } from "../../packages/guandan-core/src/games/guandan/turns";
import { swingFor, type Table } from "./value-log";

export const ROW = VALUE_FEATURE_COUNT + WORLD_FEATURE_COUNT;

/**
 * 训练时简化推演的次数。运行时要对几十副假设的牌取平均，随机误差很小；训练行只有一副牌，
 * 次数太少会让网络低估推演结果的作用。
 */
const TRAINING_RUNS = 16;

/** 当前行动者做出 action 之后的局面。 */
export function describe(table: Table, action: TurnAction, seed = 1): Float32Array {
  const row = new Float32Array(ROW);
  const view = table.view();
  const { hand, memory, evaluator, levelIndex, current } = prepare(view, DEFAULT_PARAMETERS);
  const play = action.type === "play" ? playOf(action.interpretation) : undefined;
  if (action.type === "play")
    for (const id of action.cardIds)
      changeCard(hand, table.game.cardsById.get(id)!, table.level, -1);
  const prior = play ? evaluator.scorePlay(play, hand) : evaluator.scorePass(hand);
  const context = {
    self: view.selfSeat,
    level: table.level,
    levelIndex,
    remaining: view.remainingCardCounts,
    current,
    holder: view.highestSeat,
    publicActions: view.publicActions ?? [],
    memory,
    evaluator
  };
  new ValueFeatures(context).fill(row, 0, play, hand, prior);
  const self = TURN_ORDER.indexOf(view.selfSeat);
  const others = [1, 2, 3].map((offset) => {
    const model = createHandModel(table.hand(TURN_ORDER[(self + offset) % 4]), table.level);
    return { model, split: quickSplit(model, levelIndex) };
  });
  const outcome = new Simulator([{ play, after: hand, prior }], context, TRAINING_RUNS).run(
    0,
    others,
    seed
  );
  fillWorld(row, VALUE_FEATURE_COUNT, others, play ?? current!, outcome, levelIndex);
  return row;
}

interface Pending {
  readonly row: Float32Array;
  readonly seat: Seat;
  readonly cards: number;
  readonly fewest: number;
}

export class RowWriter {
  private readonly inputs: number;
  private readonly labels: number;
  private pending: Pending[] = [];
  total = 0;
  constructor(prefix: string) {
    this.inputs = openSync(`${prefix}.x`, "w");
    this.labels = openSync(`${prefix}.y`, "w");
  }
  add(table: Table, action: TurnAction): void {
    const { hands, current } = table.state;
    const used = action.type === "play" ? action.cardIds.length : 0;
    this.pending.push({
      // 推演的随机数每行不同即可。
      row: describe(table, action, Math.imul(this.total + this.pending.length + 1, 0x9e3779b1)),
      seat: current,
      cards: hands[current].length - used,
      fewest: Math.min(
        ...TURN_ORDER.filter((seat) => seat !== current && hands[seat].length > 0).map(
          (seat) => hands[seat].length
        )
      )
    });
  }
  /** 一局结束，补上标签写出；mark 写入第 4 列（局号或分叉组号）。 */
  finish(finish: readonly Seat[], mark: number): void {
    const x = new Float16Array(this.pending.length * ROW);
    const y = new Float32Array(this.pending.length * 4);
    this.pending.forEach(({ row, seat, cards, fewest }, index) => {
      x.set(row, index * ROW);
      y.set([swingFor(finish, seat), cards, fewest, mark], index * 4);
    });
    writeSync(this.inputs, new Uint8Array(x.buffer));
    writeSync(this.labels, new Uint8Array(y.buffer));
    this.total += this.pending.length;
    this.pending = [];
  }
  close(): void {
    closeSync(this.inputs);
    closeSync(this.labels);
  }
}

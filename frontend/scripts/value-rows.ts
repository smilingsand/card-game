/**
 * 训练数据的行：公开信息输入 + 三家真实手牌输入（Float16），标签为该方最终升级数。
 * 真实手牌只用于离线训练；运行时同样位置填的是抽样得到的假设手牌。
 * 输出：前缀.x 与前缀.y（每行 4 个 Float32：升级数、自己剩牌、场上最少剩牌、局号）。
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
import { playOf, prepare } from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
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

/** 当前行动者做出 action 之后的局面。 */
export function describe(table: Table, action: TurnAction): Float32Array {
  const row = new Float32Array(ROW);
  const view = table.view();
  const { hand, memory, evaluator, levelIndex, current } = prepare(view, DEFAULT_PARAMETERS);
  const play = action.type === "play" ? playOf(action.interpretation) : undefined;
  if (action.type === "play")
    for (const id of action.cardIds)
      changeCard(hand, table.game.cardsById.get(id)!, table.level, -1);
  const prior = play ? evaluator.scorePlay(play, hand) : evaluator.scorePass(hand);
  new ValueFeatures({
    self: view.selfSeat,
    level: table.level,
    levelIndex,
    remaining: view.remainingCardCounts,
    current,
    holder: view.highestSeat,
    publicActions: view.publicActions ?? [],
    memory,
    evaluator
  }).fill(row, 0, play, hand, prior);
  const self = TURN_ORDER.indexOf(view.selfSeat);
  const others = [1, 2, 3].map((offset) =>
    quickSplit(
      createHandModel(table.hand(TURN_ORDER[(self + offset) % 4]), table.level),
      levelIndex
    )
  );
  fillWorld(row, VALUE_FEATURE_COUNT, others, play ?? current!);
  return row;
}

export class RowWriter {
  private readonly inputs: number;
  private readonly labels: number;
  private pending: { row: Float32Array; seat: Seat; cards: number; fewest: number }[] = [];
  total = 0;
  constructor(prefix: string) {
    this.inputs = openSync(`${prefix}.x`, "w");
    this.labels = openSync(`${prefix}.y`, "w");
  }
  add(table: Table, action: TurnAction): void {
    const { hands, current } = table.state;
    const used = action.type === "play" ? action.cardIds.length : 0;
    this.pending.push({
      row: describe(table, action),
      seat: current,
      cards: hands[current].length - used,
      fewest: Math.min(
        ...TURN_ORDER.filter((seat) => seat !== current && hands[seat].length > 0).map(
          (seat) => hands[seat].length
        )
      )
    });
  }
  /** 一局结束，补上标签写出。 */
  finish(finish: readonly Seat[], seed: number): void {
    const x = new Float16Array(this.pending.length * ROW);
    const y = new Float32Array(this.pending.length * 4);
    this.pending.forEach(({ row, seat, cards, fewest }, index) => {
      x.set(row, index * ROW);
      y.set([swingFor(finish, seat), cards, fewest, seed % 1e6], index * 4);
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

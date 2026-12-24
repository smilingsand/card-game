// Shared Guandan core source.
/**
 * 终局估值的输入：把“出完这手（或过牌）之后”的局面写成一串数字。
 *
 * 只用自己的手牌和公开信息。座位一律用相对编号：0 自己、1 下家、2 对家、3 上家。
 * 训练脚本与正式运行共用本文件；改动任何一项都必须重新训练权重。
 */
import type { Seat } from "../../../platform/types";
import type { PatternType } from "../patterns";
import type { PublicActionProjection } from "../public-action-projection";
import type { TacticalEvaluator } from "./evaluation";
import {
  RANK_COUNT,
  strengthOf,
  type HandModel,
  type LevelRank,
} from "./hand-model";
import {
  isBombType,
  publicPlay,
  TURN_ORDER,
  type Play,
  type PublicMemory,
} from "./public-memory";

export interface ValueContext {
  readonly self: Seat;
  readonly level: LevelRank;
  readonly levelIndex: number;
  readonly remaining: Readonly<Record<Seat, number>>;
  readonly current?: Play;
  readonly holder?: Seat;
  readonly publicActions: readonly PublicActionProjection[];
  readonly memory: PublicMemory;
  readonly evaluator: TacticalEvaluator;
}

const TYPES: readonly PatternType[] = [
  "single",
  "pair",
  "triple",
  "three-with-pair",
  "three-consecutive-pairs",
  "steel-plate",
  "straight",
  "normal-bomb",
  "straight-flush",
  "four-jokers",
];
const TYPE_INDEX = new Map(TYPES.map((type, index) => [type, index]));
/** 剩牌数的分档：0–6 张逐张分开，再往上合并。 */
const COUNT_STEPS = [1, 2, 3, 4, 5, 6, 7, 9, 11, 14, 18, 23];
/** 各家打法记录中的牌型归类：单张、对子、三张与三带二、连续牌型、炸弹。 */
const FAMILY = [0, 1, 2, 2, 3, 3, 3, 4, 4, 4];
const FAMILIES = 4;

/** 某家到目前为止透露的打法。 */
interface SeatRecord {
  /** 对手持牌时，各类牌型过掉的最小比较值（18 表示没过过）。 */
  readonly passed: number[];
  /** 各类牌型领出的次数与最近一次的大小。 */
  readonly led: number[];
  readonly ledStrength: number[];
  bombs: number;
}

export const VALUE_FEATURE_COUNT = 277;

export class ValueFeatures {
  private readonly records: readonly SeatRecord[];
  private readonly seats: readonly Seat[];
  private readonly finished: readonly number[];
  private readonly passes: number;
  private out: Float32Array = new Float32Array(0);
  private at = 0;

  constructor(private readonly context: ValueContext) {
    const self = TURN_ORDER.indexOf(context.self);
    this.seats = [0, 1, 2, 3].map((offset) => TURN_ORDER[(self + offset) % 4]);
    const actions = [...context.publicActions].sort(
      (left, right) => left.sequence - right.sequence,
    );
    this.records = this.readRecords(actions);
    this.finished = this.readFinished(actions);
    let passes = 0;
    for (
      let index = actions.length - 1;
      index >= 0 && actions[index].type === "pass";
      index -= 1
    )
      passes += 1;
    this.passes = passes;
  }

  private readRecords(
    actions: readonly PublicActionProjection[],
  ): readonly SeatRecord[] {
    const { level, levelIndex, remaining } = this.context;
    const records = this.seats.map(() => ({
      passed: Array<number>(FAMILIES).fill(18),
      led: Array<number>(FAMILIES).fill(0),
      ledStrength: Array<number>(FAMILIES).fill(0),
      bombs: 0,
    }));
    const left = this.seats.map((seat) => remaining[seat]);
    for (const action of actions)
      left[this.seats.indexOf(action.actor)] += action.cards.length;
    let holder = -1;
    let play: Play | undefined;
    let passes = 0;
    for (const action of actions) {
      const seat = this.seats.indexOf(action.actor);
      if (action.type === "pass") {
        passes += 1;
        if (play && holder >= 0 && !((holder ^ seat) === 2)) {
          const family = FAMILY[TYPE_INDEX.get(play.type)!];
          if (family < FAMILIES)
            records[seat].passed[family] = Math.min(
              records[seat].passed[family],
              play.strength,
            );
        }
        const active =
          left.filter((count) => count > 0).length - (left[holder] > 0 ? 1 : 0);
        if (passes >= active) play = undefined;
        continue;
      }
      const next = publicPlay(action, level, levelIndex);
      if (next) {
        const family = FAMILY[TYPE_INDEX.get(next.type)!];
        if (family === FAMILIES) records[seat].bombs += 1;
        else if (!play) {
          records[seat].led[family] += 1;
          records[seat].ledStrength[family] = next.strength;
        }
      }
      left[seat] -= action.cards.length;
      play = next;
      holder = seat;
      passes = 0;
    }
    return records;
  }

  /** 已走完的座位，按先后。 */
  private readFinished(actions: readonly PublicActionProjection[]): number[] {
    const last = new Map<Seat, number>();
    for (const action of actions)
      if (action.type === "play") last.set(action.actor, action.sequence);
    return [0, 1, 2, 3]
      .filter((seat) => this.context.remaining[this.seats[seat]] === 0)
      .sort(
        (left, right) =>
          (last.get(this.seats[left]) ?? -1) -
          (last.get(this.seats[right]) ?? -1),
      );
  }

  private put(value: number): void {
    this.out[this.at] = value;
    this.at += 1;
  }
  private oneHot(index: number, size: number): void {
    if (index >= 0 && index < size) this.out[this.at + index] = 1;
    this.at += size;
  }
  private count(value: number): void {
    this.put(value / 27);
    for (const step of COUNT_STEPS) this.put(value >= step ? 1 : 0);
  }

  /** 写入一种出法之后的局面；play 为空表示过牌。 */
  fill(
    out: Float32Array,
    offset: number,
    play: Play | undefined,
    after: HandModel,
    prior: number,
  ): void {
    out.fill(0, offset, offset + VALUE_FEATURE_COUNT);
    this.out = out;
    this.at = offset;
    const finished =
      play && after.size === 0 ? [...this.finished, 0] : this.finished;
    this.table(play, after, prior, finished);
    this.ownHand(after);
    this.others(play ?? this.context.current!, finished);
    if (this.at - offset !== VALUE_FEATURE_COUNT)
      throw new Error(`估值输入应为 ${this.at - offset} 项`);
  }

  private table(
    play: Play | undefined,
    after: HandModel,
    prior: number,
    finished: readonly number[],
  ): void {
    const { current, holder, remaining } = this.context;
    const top = play ?? current!;
    const holding = play ? 0 : this.seats.indexOf(holder!);
    const left = (seat: number) =>
      seat === 0 ? after.size : remaining[this.seats[seat]];
    // 过牌后这一轮若就此结束，由谁领牌。
    const active = 4 - finished.length - (left(holding) > 0 ? 1 : 0);
    let leader = -1;
    if (!play && this.passes + 1 >= active) {
      leader = left(holding) > 0 ? holding : holding ^ 2;
      while (left(leader) === 0) leader = (leader + 1) & 3;
    }
    let turn = 1;
    while (turn < 3 && left(turn) === 0) turn += 1;
    this.put(Math.max(-1.5, Math.min(1.5, prior / 8)));
    this.put(play ? 1 : 0);
    this.put(play && !current ? 1 : 0);
    this.put(play && isBombType(play.type) && current ? 1 : 0);
    this.oneHot(TYPE_INDEX.get(top.type)!, TYPES.length);
    this.put(top.strength / 17);
    this.put(top.size / 8);
    this.oneHot(holding, 4);
    this.oneHot(leader, 4);
    this.oneHot(turn, 4);
    this.put(play ? 0 : (this.passes + 1) / 3);
    this.count(after.size);
    // 名次：已走完几家、头游在哪一方、我方与对方各走了几家。
    this.oneHot(finished.length, 4);
    this.put(finished.length === 0 ? 0 : finished[0] & 1 ? -1 : 1);
    this.oneHot(finished.length === 0 ? -1 : finished[0], 4);
  }

  private ownHand(after: HandModel): void {
    const { evaluator, levelIndex } = this.context;
    const start = this.at;
    const singles = start;
    const pairs = singles + 16;
    const triples = pairs + 16;
    const runs = triples + 14 * 2;
    const bombs = runs + 3 * 4;
    this.at = bombs + 7;
    const { out } = this;
    let normal = 0;
    let bombCount = 0;
    let weak = 0;
    let control = 0;
    let least = 1;
    let second = 1;
    for (const group of evaluator.planner.plan(after)) {
      const { strength, size } = group;
      const type = TYPE_INDEX.get(group.type)!;
      if (type >= 7) {
        bombCount += 1;
        const tier =
          group.type === "four-jokers"
            ? 5
            : group.type === "straight-flush"
              ? 2
              : size === 4
                ? 0
                : size === 5
                  ? 1
                  : size === 6
                    ? 3
                    : 4;
        out[bombs + tier] += 1;
        out[bombs + 6] += strength / 34;
        continue;
      }
      normal += 1;
      const hold = evaluator.control(group);
      control += hold;
      if (hold < 0.5) weak += 1;
      if (hold < least) {
        second = least;
        least = hold;
      } else if (hold < second) second = hold;
      if (type === 0) out[singles + strength - 2] += 1;
      else if (type === 1) out[pairs + strength - 2] += 1;
      else if (type <= 3) out[triples + (type - 2) * 14 + strength - 2] += 1;
      else
        out[
          runs +
            (type - 4) * 4 +
            (strength < 8 ? 0 : strength < 11 ? 1 : strength < 13 ? 2 : 3)
        ] += 1;
    }
    this.put(normal / 8);
    this.put(bombCount / 3);
    this.put(weak / 6);
    this.put((normal - control) / 6);
    this.put(control / 4);
    this.put(least);
    this.put(second);
    for (const steps of [1, 2, 3, 4, 5]) this.put(normal <= steps ? 1 : 0);
    for (const steps of [0, 1, 2, 3]) this.put(weak <= steps ? 1 : 0);
    this.put(evaluator.planner.cost(after) / 8);
    const { route, last } = evaluator.finishRoute(after);
    this.put(route);
    this.put(last);
    this.byStrength(after, 4);
    this.put(levelIndex / 12);
  }

  /** 各点数的张数，按大小顺序排列（级牌在 A 之后）。 */
  private byStrength(hand: HandModel, unit: number): void {
    for (let rank = 0; rank < RANK_COUNT; rank += 1)
      this.out[this.at + strengthOf(rank, this.context.levelIndex) - 2] =
        hand.counts[rank] / unit;
    this.at += 16;
    this.put(hand.wilds / 2);
  }

  private others(top: Play, finished: readonly number[]): void {
    const { memory, remaining } = this.context;
    this.byStrength(memory.unseen, 8);
    this.put(memory.unseen.size / 81);
    for (const seat of [1, 2, 3]) {
      const name = this.seats[seat];
      const record = this.records[seat];
      this.count(remaining[name]);
      const out = finished.includes(seat);
      this.put(out ? 0 : memory.beats(name, top));
      this.put(out ? 0 : memory.bombs(name, top));
      this.put(out ? 0 : memory.passedOn(name, top) ? 1 : 0);
      for (const strength of record.passed) this.put(1 - strength / 18);
      for (const times of record.led) this.put(Math.min(3, times) / 3);
      for (const strength of record.ledStrength) this.put(strength / 17);
      this.put(record.bombs / 3);
    }
    const own = this.records[0];
    for (const times of own.led) this.put(Math.min(3, times) / 3);
    this.put(own.bombs / 3);
  }
}

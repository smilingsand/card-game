// Shared Guandan core source.
/**
 * 抽样推演：把未见的牌按推断和各家张数随机分配多次，对每种候选出法在每副假设的牌上
 * 估计终局（终局估值，或用简化打法打完一局），比较平均结果。只使用自己的手牌和公开信息；随机数种子也由它们算出，
 * 因此同一局面必得同一选择。计算量按次数限制，不看时钟。
 */
import type { Seat } from "../../../platform/types";
import type { PublicActionProjection } from "../public-action-projection";
import type { TacticalEvaluator } from "./evaluation";
import { strengthOf, type HandModel, type LevelRank } from "./hand-model";
import {
  Dice,
  Playout,
  splitHand,
  type PlayoutStart,
  type SplitHand,
} from "./playout";
import type { TacticalParameters } from "./parameters";
import { TURN_ORDER, type Play, type PublicMemory } from "./public-memory";
import { VALUE_FEATURE_COUNT, ValueFeatures } from "./value-features";
import { ValueNet } from "./value-net";
import { VALUE_WEIGHTS } from "./value-weights";
import {
  fillWorldCross,
  fillWorldHand,
  WORLD_CROSS_FEATURES,
  WORLD_FEATURE_COUNT,
  WORLD_HAND_FEATURES,
} from "./world-features";
import { seedOf, type World } from "./worlds";

export interface SearchOption {
  /** 出这手牌之后自己剩下的牌；play 为空表示过牌。 */
  readonly play?: Play;
  readonly after: HandModel;
  /** 评估公式给出的得分，作为先验。 */
  readonly prior: number;
}

export interface SearchContext {
  readonly self: Seat;
  readonly level: LevelRank;
  readonly remaining: Readonly<Record<Seat, number>>;
  readonly current?: Play;
  readonly holder?: Seat;
  readonly publicActions: readonly PublicActionProjection[];
  readonly memory: PublicMemory;
  readonly evaluator: TacticalEvaluator;
  readonly levelIndex: number;
}

let sharedNet: ValueNet | undefined;

/** 在假设的牌面 worlds 上比较各候选，返回综合得分，单位为级，顺序与输入一致。 */
export function searchOptions(
  options: readonly SearchOption[],
  context: SearchContext,
  settings: TacticalParameters,
  worlds: readonly World[],
): readonly number[] {
  const { levelIndex, evaluator } = context;
  const totals = options.map(({ prior }) => prior * settings.priorWeight);
  // 与抽样牌面错开，避免推演的随机数和牌面相关。
  const dice = new Dice(seedOf(context) ^ 0x5bd1e995);
  const valued = settings.valueWeight > 0;
  const valuer = valued ? new WorldValuer(options, context) : undefined;
  const simulated = settings.playoutWeight > 0;
  const playout = new Playout(settings);
  const own = simulated
    ? options.map((option) =>
        splitHand(evaluator.planner.plan(option.after), (rank) =>
          strengthOf(rank, levelIndex),
        ),
      )
    : [];
  const starts = simulated
    ? options.map((option) => startAfter(option, context))
    : [];
  for (const { splits: others } of worlds.slice(0, settings.worlds)) {
    // 各候选用同一副假设的牌和同一串随机数，差异只来自出法本身。
    const seed = Math.floor(dice.next() * 4294967296);
    valuer?.enter(others);
    for (let index = 0; index < options.length; index += 1) {
      if (valuer)
        totals[index] +=
          (settings.valueWeight * valuer.estimate(index)) / settings.worlds;
      if (simulated) {
        const swing = playout.run(
          [own[index], ...others],
          starts[index],
          new Dice(seed),
        );
        totals[index] +=
          (settings.playoutWeight *
            (swing + settings.headBonus * Math.sign(swing))) /
          settings.worlds;
      }
    }
  }
  return totals;
}

/** 用终局估值评价“候选 × 假设的手牌”；两部分各自只算一次。 */
class WorldValuer {
  private readonly net: ValueNet;
  private readonly tops: readonly Play[];
  private readonly mine: readonly Float32Array[];
  private readonly theirs: Float32Array;
  private readonly sum: Float32Array;
  private readonly hand = new Float32Array(WORLD_HAND_FEATURES);
  private readonly cross = new Float32Array(3 * WORLD_CROSS_FEATURES);
  private others: readonly SplitHand[] = [];

  constructor(options: readonly SearchOption[], context: SearchContext) {
    sharedNet ??= new ValueNet(
      VALUE_WEIGHTS,
      VALUE_FEATURE_COUNT + WORLD_FEATURE_COUNT,
    );
    this.net = sharedNet;
    this.theirs = new Float32Array(this.net.width);
    this.sum = new Float32Array(this.net.width);
    this.tops = options.map(({ play }) => play ?? context.current!);
    const features = new ValueFeatures(context);
    const input = new Float32Array(VALUE_FEATURE_COUNT);
    this.mine = options.map(({ play, after, prior }) => {
      const sum = new Float32Array(this.net.width);
      features.fill(input, 0, play, after, prior);
      this.net.accumulate(input, 0, sum);
      return sum;
    });
  }

  enter(others: readonly SplitHand[]): void {
    this.others = others;
    this.theirs.fill(0);
    others.forEach((other, seat) => {
      this.hand.fill(0);
      fillWorldHand(this.hand, 0, other);
      this.net.accumulate(
        this.hand,
        VALUE_FEATURE_COUNT + seat * WORLD_HAND_FEATURES,
        this.theirs,
      );
    });
  }

  estimate(index: number): number {
    const { sum, theirs, cross } = this;
    const mine = this.mine[index];
    for (let unit = 0; unit < sum.length; unit += 1)
      sum[unit] = mine[unit] + theirs[unit];
    this.others.forEach((other, seat) =>
      fillWorldCross(
        cross,
        seat * WORLD_CROSS_FEATURES,
        other,
        this.tops[index],
      ),
    );
    this.net.accumulate(
      cross,
      VALUE_FEATURE_COUNT + 3 * WORLD_HAND_FEATURES,
      sum,
    );
    return this.net.estimate(sum);
  }
}

export function startAfter(
  option: SearchOption,
  context: SearchContext,
): PlayoutStart {
  const self = TURN_ORDER.indexOf(context.self);
  const relative = (seat: Seat) => (TURN_ORDER.indexOf(seat) - self + 4) % 4;
  const left = (seat: number) =>
    seat === 0
      ? option.after.size
      : context.remaining[TURN_ORDER[(self + seat) % 4]];
  const finished = finishOrder(context).map(relative);
  let turn = 0;
  const advance = () => {
    do turn = (turn + 1) & 3;
    while (left(turn) === 0);
  };
  if (option.play) {
    if (option.after.size === 0) finished.push(0);
    advance();
    return { current: option.play, holder: 0, passes: 0, turn, finished };
  }
  const holder = relative(context.holder!);
  const passes = trailingPasses(context.publicActions) + 1;
  const active = 4 - finished.length - (left(holder) > 0 ? 1 : 0);
  if (passes < active) {
    advance();
    return { current: context.current, holder, passes, turn, finished };
  }
  turn = left(holder) > 0 ? holder : holder ^ 2;
  if (left(turn) === 0) advance();
  return { holder: turn, passes: 0, turn, finished };
}

/** 已走完的人，按走完的先后；记录里找不到的排在最前。 */
function finishOrder(context: SearchContext): Seat[] {
  const last = new Map<Seat, number>();
  for (const action of context.publicActions)
    if (action.type === "play") last.set(action.actor, action.sequence);
  return TURN_ORDER.filter((seat) => context.remaining[seat] === 0).sort(
    (left, right) => (last.get(left) ?? -1) - (last.get(right) ?? -1),
  );
}

function trailingPasses(actions: readonly PublicActionProjection[]): number {
  let latest = -1;
  let passes = 0;
  for (const action of actions)
    if (action.type === "play") latest = Math.max(latest, action.sequence);
  for (const action of actions)
    if (action.type === "pass" && action.sequence > latest) passes += 1;
  return passes;
}

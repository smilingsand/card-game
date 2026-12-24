/**
 * 手牌推断的离线拟合与检验。这里可以看到真实手牌，策略不可以。
 *
 *   fit      用自我对局拟合 inference-weights.ts 的系数
 *   measure  在另一段种子上比较均匀假设与推断的对数损失、Brier 分
 *
 * 用法（在 frontend 目录）：
 *   npx vite-node --script scripts/inference-lab.ts --mode=fit --start=30000000 \
 *     --matchups=<甲>*400,<甲>+<乙>*200,normal-vNext*30 --out=weights.json
 *   npx vite-node --script scripts/inference-lab.ts --mode=measure --start=30900000 --matchups=<甲>*80
 * 甲、乙是策略打包文件，擂台会把历史版本留在 temp/strategy-baselines；只写一个表示自我对局。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { deserialize, serialize } from "node:v8";
import { projectPublicActions, type Seat, type TableGame } from "@card-game/guandan-core";
import { generateCandidates } from "../../packages/guandan-core/src/games/guandan/tactical/candidates";
import {
  Allocation,
  linearTilts,
  CLASS_COUNT,
  classOf,
  FEATURE_COUNT,
  FEATURE_NAMES,
  flushChance,
  KINDS,
  normalBombChance,
  seatFeatures,
  unseenKinds
} from "../../packages/guandan-core/src/games/guandan/tactical/inference";
import {
  createHandModel,
  rankIndex,
  strengthOf,
  type HandModel
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import {
  observe,
  PARTNER,
  PublicMemory,
  TURN_ORDER,
  type Play
} from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import { Dice } from "../../packages/guandan-core/src/games/guandan/tactical/playout";
import { createDealer } from "../../packages/guandan-core/src/games/guandan/tactical/search";
import {
  emptySideStats,
  handOf,
  normalVNextStrategy,
  playArenaGame,
  type ArenaStrategy
} from "./strategy-arena-runner";
import { tacticalStrategy, type TacticalModule } from "./strategy-arena-strategies";

const options = Object.fromEntries(
  process.argv.slice(2).flatMap((part) => {
    const match = /^--([^=]+)=(.*)$/.exec(part);
    return match ? [[match[1], match[2]]] : [];
  })
) as Record<string, string | undefined>;
const start = Number(options.start ?? 30_000_000);
/** 每隔几步取一个决策点。 */
const every = Number(options.every ?? 7);

/** 对阵表：每项为 [一队, 另一队, 局数]。 */
const matchups = await Promise.all(
  (options.matchups ?? "").split(",").map(async (text) => {
    const [names, deals] = text.split("*");
    const load = async (name: string): Promise<ArenaStrategy> =>
      name === "normal-vNext"
        ? normalVNextStrategy
        : tacticalStrategy(name, (await import(pathToFileURL(name).href)) as TacticalModule);
    const [one, two] = names.split("+");
    const first = await load(one);
    return [first, two ? await load(two) : first, Number(deals)] as const;
  })
);

/** 依次打完对阵表，对取到的决策点调用 visit。 */
function eachPoint(visit: (game: TableGame, seed: number) => void): void {
  let seed = start;
  for (const [one, two, deals] of matchups)
    for (const end = seed + deals; seed < end; seed += 1) {
      let step = seed % every;
      const [eastWest, northSouth] = seed % 2 === 0 ? [one, two] : [two, one];
      playArenaGame(
        seed,
        { eastWest, northSouth },
        { eastWest: emptySideStats(), northSouth: emptySideStats() },
        (game) => {
          step += 1;
          if (step % every === 0) visit(game, seed);
        }
      );
    }
}

function lookAt(game: TableGame) {
  const self = game.state.current;
  const level = game.levelRank ?? "2";
  const remaining = Object.fromEntries(
    TURN_ORDER.map((seat) => [seat, game.state.hands[seat].length])
  ) as Record<Seat, number>;
  const from = TURN_ORDER.indexOf(self);
  return {
    self,
    level,
    levelIndex: rankIndex(level),
    remaining,
    actions: projectPublicActions(game.publicEvents, game.cardsById),
    others: [1, 2, 3].map((step) => TURN_ORDER[(from + step) % 4]),
    cards: handOf(game, self)
  };
}

/** 阶段、阶段²、紧急时没炸、已出炸弹。 */
const SHARED_EVIDENCE = [0, 1, FEATURE_COUNT - 2, FEATURE_COUNT - 1];

function fit(): void {
  interface Point {
    readonly kinds: Uint8Array;
    readonly hands: number[];
    readonly features: Float32Array[];
    readonly truth: Uint8Array[];
  }
  const cached = options.points && existsSync(options.points);
  const points: Point[] = cached ? (deserialize(readFileSync(options.points!)) as Point[]) : [];
  if (!cached)
    eachPoint((game) => {
      const { self, level, levelIndex, remaining, actions, others, cards } = lookAt(game);
      const memory = new PublicMemory(cards, actions, remaining, level, levelIndex, self);
      const observed = observe(actions, remaining, level, levelIndex);
      points.push({
        kinds: unseenKinds(memory.unseen),
        hands: others.map((seat) => remaining[seat]),
        features: others.map((seat) =>
          Float32Array.from(seatFeatures(seat, PARTNER[seat], remaining, observed, levelIndex))
        ),
        truth: others.map((seat) => unseenKinds(createHandModel(handOf(game, seat), level)))
      });
    });
  if (options.points && !cached) writeFileSync(options.points, serialize(points));
  console.log(`决策点 ${points.length}`);
  const size = CLASS_COUNT * FEATURE_COUNT;
  const weights = new Float64Array(size);
  const mean = new Float64Array(size);
  const spread = new Float64Array(size);
  const epochs = Number(options.epochs ?? 8);
  const batch = 256;
  const ridge = Number(options.ridge ?? 0.0002);
  let step = 0;
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    let loss = 0;
    let cells = 0;
    for (let from = 0; from < points.length; from += batch) {
      const gradient = new Float64Array(size);
      let count = 0;
      // 相邻决策点高度相关，按固定步长打散。
      for (let offset = from; offset < Math.min(points.length, from + batch); offset += 1) {
        const point = points[(((offset * 7919) % points.length) + epoch) % points.length];
        const joint = new Allocation(
          point.kinds,
          point.hands,
          point.features.map((features) =>
            linearTilts(features as unknown as Float64Array, weights)
          )
        );
        for (let seat = 0; seat < 3; seat += 1)
          for (let rank = 0; rank < KINDS; rank += 1) {
            if (point.kinds[rank] === 0 || point.hands[seat] === 0) continue;
            const actual = point.truth[seat][rank];
            const share = joint.shares[seat];
            loss -= Math.log(Math.max(1e-9, share[rank * 9 + actual]));
            cells += 1;
            count += 1;
            for (let group = 0; group < CLASS_COUNT; group += 1) {
              let residual = actual > 0 && classOf(actual) === group ? 1 : 0;
              for (let held = group + 1; held <= point.kinds[rank]; held += 1) {
                if (classOf(held) === group) residual -= share[rank * 9 + held];
                else break;
              }
              if (residual === 0) continue;
              for (let index = 0; index < FEATURE_COUNT; index += 1)
                gradient[group * FEATURE_COUNT + index] +=
                  residual * point.features[seat][rank * FEATURE_COUNT + index];
            }
          }
      }
      step += 1;
      // 对各点数都相同的证据，整体多寡已由剩牌张数决定；固定第一组以免系数无意义地漂移。
      for (const index of SHARED_EVIDENCE) gradient[index] = 0;
      const rate = 0.08 * (1 - (epoch + from / points.length) / epochs) + 0.002;
      for (let index = 0; index < size; index += 1) {
        const slope = gradient[index] / count - ridge * weights[index];
        mean[index] = 0.9 * mean[index] + 0.1 * slope;
        spread[index] = 0.99 * spread[index] + 0.01 * slope * slope;
        weights[index] +=
          (rate * (mean[index] / (1 - 0.9 ** step))) /
          (Math.sqrt(spread[index] / (1 - 0.99 ** step)) + 1e-6);
      }
    }
    console.log(`第 ${epoch + 1} 遍：每格对数损失 ${(loss / cells).toFixed(5)}`);
  }
  const groups = Array.from({ length: CLASS_COUNT }, (_, group) =>
    Array.from(weights.subarray(group * FEATURE_COUNT, (group + 1) * FEATURE_COUNT), (value) =>
      Number(value.toFixed(3))
    )
  );
  for (let index = 0; index < FEATURE_COUNT; index += 1)
    console.log(
      FEATURE_NAMES[index].padEnd(12, "　"),
      groups.map((group) => group[index].toFixed(2).padStart(7)).join("")
    );
  if (options.out) writeFileSync(options.out, JSON.stringify(groups));
}

function measure(): void {
  const groups: number[][] | undefined =
    options.weights && JSON.parse(readFileSync(options.weights, "utf8"));
  const custom = groups && Float64Array.from(groups.flat());
  const calibration = options.calibration?.split(",").map(Number) as
    [number, number, number] | undefined;
  const PASS_TRUST = 0.207;
  const VARIANTS = ["均匀", "均匀+过牌折扣", "推断", "推断+过牌折扣"];
  interface Score {
    count: number;
    hits: number;
    readonly loss: number[];
    readonly brier: number[];
    readonly sum: number[];
  }
  const scores = new Map<string, Score>();
  const add = (key: string, truth: boolean, chances: readonly number[]) => {
    let score = scores.get(key);
    if (!score) {
      const zeros = () => VARIANTS.map(() => 0);
      score = { count: 0, hits: 0, loss: zeros(), brier: zeros(), sum: zeros() };
      scores.set(key, score);
    }
    score.count += 1;
    score.hits += truth ? 1 : 0;
    chances.forEach((chance, index) => {
      const safe = Math.min(0.999, Math.max(0.001, chance));
      score.loss[index] -= Math.log(truth ? safe : 1 - safe);
      score.brier[index] += (chance - (truth ? 1 : 0)) ** 2;
      score.sum[index] += chance;
    });
  };
  /** 每格 = 某家持有某点数的张数；对数损失越低，推断对真实手牌越有把握。 */
  const likelihood = { cells: 0, hands: 0, loss: [0, 0] };
  /** 供同花顺概率的校正：[推断的对数几率, 阶段, 是否真有]。 */
  const flushSamples: [number, number, number][] = [];
  eachPoint((game) => {
    const { self, level, levelIndex, remaining, actions, others, cards } = lookAt(game);
    const plain = new PublicMemory(cards, actions, remaining, level, levelIndex, self);
    const inferred = new PublicMemory(
      cards,
      actions,
      remaining,
      level,
      levelIndex,
      self,
      Number(options.trust ?? 1),
      true,
      custom,
      calibration
    );
    // 系数全为 0 就是均匀随机的联合分配。
    const flatWeights = new Float64Array(CLASS_COUNT * FEATURE_COUNT);
    const flat = new PublicMemory(
      cards,
      actions,
      remaining,
      level,
      levelIndex,
      self,
      1,
      true,
      flatWeights
    );
    const joints = [flat, inferred].map((memory) => memory.allocation()!);
    others.forEach((seat, index) => {
      if (remaining[seat] === 0) return;
      const truth = unseenKinds(createHandModel(handOf(game, seat), level));
      const kinds = unseenKinds(plain.unseen);
      kinds.forEach((copies, rank) => {
        if (copies === 0) return;
        likelihood.cells += 1;
        joints.forEach((joint, which) => {
          const share = joint.shares[index][rank * 9 + truth[rank]];
          likelihood.loss[which] -= Math.log(Math.max(1e-9, share));
        });
      });
      likelihood.hands += 1;
    });
    const plays = new Map<string, Play>();
    for (const play of generateCandidates(cards, createHandModel(cards, level), level))
      if (!/bomb|flush|jokers/.test(play.type)) plays.set(`${play.type}:${play.strength}`, play);
    if (options.worlds) sampleHands(game, plain, inferred, others, remaining);
    for (const seat of others) {
      if (remaining[seat] === 0) continue;
      const hand = createHandModel(handOf(game, seat), level);
      const role = seat === PARTNER[self] ? "队友" : "对手";
      const stage = stageOf(remaining[seat]);
      for (const play of plays.values()) {
        if (plain.beats(seat, play) === 0) continue;
        const discount = plain.passedOn(seat, play) ? 1 - PASS_TRUST : 1;
        const before = plain.beats(seat, play);
        const after = inferred.beats(seat, play);
        const chances = [before, before * discount, after, after * discount];
        const truth = canBeat(hand, play, levelIndex);
        add(`压 ${play.type}`, truth, chances);
        add(`压 全部 ${stage}`, truth, chances);
        add(`压 全部 ${role}`, truth, chances);
      }
      const probe: Play = { type: "single", strength: 2, size: 1 };
      const before = plain.bombs(seat, probe);
      if (before > 0) {
        const after = inferred.bombs(seat, probe);
        const truth = hasBomb(hand);
        const chances = [before, before, after, after];
        add(`炸弹 ${stage}`, truth, chances);
        add(`炸弹 全部`, truth, chances);
      }
      const odds = inferred.oddsOf(seat);
      if (odds && odds.hand >= 5) {
        const normal = normalBombChance(odds, probe);
        const natural = Math.max(0, ...hand.counts.subarray(0, 13));
        add(`分项 普通炸弹 ${stage}`, natural + hand.wilds >= 4, [normal, normal, normal, normal]);
        const flush = Math.min(0.9999, Math.max(0.0001, flushChance(odds, 0, plain.unseen)));
        flushSamples.push([Math.log(flush / (1 - flush)), odds.stage, hasFlush(hand) ? 1 : 0]);
      }
      const higher: Play = { type: "normal-bomb", strength: 9, size: 4 };
      if (plain.bombs(seat, higher) > 0) {
        const one = plain.bombs(seat, higher);
        const two = inferred.bombs(seat, higher);
        add("炸弹 大于四张9", hasBomb(hand, 4, 9, levelIndex), [one, one, two, two]);
      }
    }
  });
  const [flat, sharp] = likelihood.loss;
  console.log(
    `真实手牌的对数损失：每格 均匀 ${(flat / likelihood.cells).toFixed(4)}，推断 ${(sharp / likelihood.cells).toFixed(4)}；` +
      `每家每手的对数似然提升 ${((flat - sharp) / likelihood.hands).toFixed(2)}（${likelihood.hands} 手）`
  );
  reportSamples();
  if (options.calibrate) console.log("同花顺校正", calibrate(flushSamples));
  console.log(`事件 | 次数 | 实际 | ${VARIANTS.join(" / ")}：平均预测；对数损失；Brier`);
  for (const [key, score] of [...scores].sort(([left], [right]) => (left < right ? -1 : 1))) {
    const show = (values: readonly number[], digits: number) =>
      values.map((value) => (value / score.count).toFixed(digits)).join(" ");
    console.log(
      `${key} | ${score.count} | ${(score.hits / score.count).toFixed(3)} | ${show(score.sum, 3)} | ${show(score.loss, 4)} | ${show(score.brier, 4)}`
    );
  }
}

const stageOf = (cards: number) =>
  cards <= 5 ? "剩1-5" : cards <= 10 ? "剩6-10" : cards <= 17 ? "剩11-17" : "剩18+";

/** 抽样手牌与真实手牌的组成是否相符：各抽 worlds 副，统计常见特征的比例。 */
const composition = new Map<
  string,
  { actual: number; uniform: number; inferred: number; n: number }
>();
function sampleHands(
  game: TableGame,
  plain: PublicMemory,
  inferred: PublicMemory,
  others: readonly Seat[],
  remaining: Readonly<Record<Seat, number>>
): void {
  const worlds = Number(options.worlds);
  const counts = others.map((seat) => remaining[seat]);
  const level = game.levelRank ?? "2";
  const dice = new Dice(game.publicEvents.length + 1);
  const describe = (hand: HandModel): Record<string, number> => ({
    有炸弹: hasBomb(hand) ? 1 : 0,
    有同花顺: hasFlush(hand) ? 1 : 0,
    单张点数: hand.counts.reduce((sum, count) => sum + (count === 1 ? 1 : 0), 0),
    对子点数: hand.counts.reduce((sum, count) => sum + (count === 2 ? 1 : 0), 0),
    三张点数: hand.counts.reduce((sum, count) => sum + (count === 3 ? 1 : 0), 0),
    四张以上: hand.counts.reduce((sum, count) => sum + (count > 3 ? 1 : 0), 0)
  });
  others.forEach((seat, index) => {
    if (counts[index] === 0) return;
    const real = describe(createHandModel(handOf(game, seat), level));
    const average = (memory: PublicMemory) => {
      const total: Record<string, number> = {};
      const deal = createDealer(memory, others, counts, dice);
      for (let world = 0; world < worlds; world += 1)
        for (const [key, value] of Object.entries(describe(deal()[index])))
          total[key] = (total[key] ?? 0) + value / worlds;
      return total;
    };
    const [one, two] = [average(plain), average(inferred)];
    const stage = stageOf(counts[index]);
    for (const key of Object.keys(real)) {
      const name = `${key} ${stage}`;
      const entry = composition.get(name) ?? { actual: 0, uniform: 0, inferred: 0, n: 0 };
      entry.actual += real[key];
      entry.uniform += one[key];
      entry.inferred += two[key];
      entry.n += 1;
      composition.set(name, entry);
    }
  });
}

/** 逻辑回归：校正后的对数几率 = a·原值 + b + c·阶段。 */
function calibrate(samples: readonly (readonly [number, number, number])[]): number[] {
  const fitted = [1, 0, 0];
  for (let round = 0; round < 20000; round += 1) {
    const slope = [0, 0, 0];
    for (const [value, stage, truth] of samples) {
      const chance = 1 / (1 + Math.exp(-(fitted[0] * value + fitted[1] + fitted[2] * stage)));
      slope[0] += (truth - chance) * value;
      slope[1] += truth - chance;
      slope[2] += (truth - chance) * stage;
    }
    slope.forEach((value, index) => (fitted[index] += (0.3 * value) / samples.length));
  }
  return fitted;
}

function reportSamples(): void {
  if (composition.size === 0) return;
  console.log("抽样手牌的组成 | 次数 | 实际 | 均匀抽样 | 按推断抽样");
  for (const [key, item] of [...composition].sort(([left], [right]) => (left < right ? -1 : 1)))
    console.log(
      `${key} | ${item.n} | ${[item.actual, item.uniform, item.inferred].map((value) => (value / item.n).toFixed(3)).join(" | ")}`
    );
}

/** 真实手牌能否用同牌型压住；逢人配按规则可替任意普通牌。 */
function canBeat(hand: HandModel, play: Play, levelIndex: number): boolean {
  const { counts, wilds } = hand;
  const strength = (rank: number) => strengthOf(rank, levelIndex);
  const run = (length: number, each: number) => {
    for (let high = play.strength + 1; high <= 14; high += 1) {
      let missing = 0;
      for (let value = high - length + 1; value <= high; value += 1)
        missing += Math.max(0, each - counts[value === 1 ? 12 : value - 2]);
      if (missing <= wilds) return true;
    }
    return false;
  };
  switch (play.type) {
    case "straight":
      return run(5, 1);
    case "three-consecutive-pairs":
      return run(3, 2);
    case "steel-plate":
      return run(2, 3);
  }
  if (play.type === "single" && wilds > 0 && play.strength < 15) return true;
  if (play.type === "pair" && wilds === 2 && play.strength < 15) return true;
  const need = play.type === "single" ? 1 : play.type === "pair" ? 2 : 3;
  for (let rank = 0; rank < (need === 3 ? 13 : 15); rank += 1) {
    if (strength(rank) <= play.strength || counts[rank] === 0) continue;
    const missing = Math.max(0, need - counts[rank]);
    if (missing > (rank >= 13 ? 0 : wilds)) continue;
    if (play.type !== "three-with-pair") return true;
    for (let other = 0; other < 15; other += 1)
      if (
        other !== rank &&
        counts[other] > 0 &&
        Math.max(0, 2 - counts[other]) <= (other >= 13 ? 0 : wilds - missing)
      )
        return true;
  }
  return false;
}

function hasBomb(hand: HandModel, size = 4, above = 0, levelIndex = 0): boolean {
  if (hand.counts[13] + hand.counts[14] === 4) return true;
  for (let rank = 0; rank < 13; rank += 1)
    if (
      hand.counts[rank] > 0 &&
      hand.counts[rank] + hand.wilds >= size + (strengthOf(rank, levelIndex) > above ? 0 : 1)
    )
      return true;
  return hasFlush(hand);
}

function hasFlush(hand: HandModel): boolean {
  for (let suit = 0; suit < 4; suit += 1)
    for (let high = 5; high <= 14; high += 1) {
      let missing = 0;
      for (let value = high - 4; value <= high; value += 1)
        if (hand.suits[suit * 13 + (value === 1 ? 12 : value - 2)] === 0) missing += 1;
      if (missing <= hand.wilds) return true;
    }
  return false;
}

if (options.mode === "fit") fit();
else if (options.mode === "measure") measure();
else throw new Error("--mode 只能是 fit 或 measure");

/**
 * 检验假设牌面的质量：用抽样牌面估计各家“有没有炸弹、能不能压住桌面、还剩几手”的概率，与真实手牌比较。
 * 用法：npx vite-node --script scripts/world-check.ts --in=牌谱.jsonl [--games=200] [--every=9] [--worlds=60] [--drafts=120,180] [--trusts=0.5,1]
 * 各列依次为：均匀抽样、线性推断、网络推断、网络推断加整手牌加权重抽（drafts 与 trusts 的每种组合各一列）。数值为对数损失，越低越好。
 */
import { readFileSync } from "node:fs";
import type { Seat } from "../../packages/guandan-core/src/platform/types";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import { createTableGame } from "../../packages/guandan-core/src/games/guandan/table-controller";
import {
  createHandModel,
  rankIndex
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { INFERENCE_WEIGHTS } from "../../packages/guandan-core/src/games/guandan/tactical/inference-weights";
import {
  Dice,
  type SplitHand
} from "../../packages/guandan-core/src/games/guandan/tactical/playout";
import {
  isBombType,
  observe,
  PublicMemory,
  TURN_ORDER
} from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import { quickSplit } from "../../packages/guandan-core/src/games/guandan/tactical/quick-split";
import {
  assumeWorlds,
  createDealer
} from "../../packages/guandan-core/src/games/guandan/tactical/worlds";
import {
  fillWorldPair,
  WORLD_PAIR_FEATURES
} from "../../packages/guandan-core/src/games/guandan/tactical/world-features";
import { dealOf, decodeAction, Table } from "./value-log";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const every = Number(option("every", "9"));
const worlds = Number(option("worlds", "60"));
const drafts = option("drafts", "180").split(",").map(Number);
const trusts = option("trusts", "0.5").split(",").map(Number);
const settings = drafts.flatMap((draftWorlds) =>
  trusts.map((draftTrust) => ({ draftWorlds, draftTrust }))
);
const NAMES = [
  "均匀",
  "线性",
  "网络",
  ...settings.map((item) => `${item.draftWorlds} 副加权${item.draftTrust}`)
];
const totals = new Map<string, { n: number; hits: number; loss: number[]; mean: number[] }>();

function record(name: string, truth: boolean, chances: readonly number[]): void {
  let item = totals.get(name);
  if (!item)
    totals.set(
      name,
      (item = { n: 0, hits: 0, loss: NAMES.map(() => 0), mean: NAMES.map(() => 0) })
    );
  item.n += 1;
  item.hits += truth ? 1 : 0;
  chances.forEach((chance, index) => {
    // 有限副牌面的比例可能恰为 0 或 1，按多见到半副修正。
    const safe = (chance * worlds + 0.5) / (worlds + 1);
    item!.loss[index] -= Math.log(truth ? safe : 1 - safe);
    item!.mean[index] += chance;
  });
}

function check(table: Table): void {
  const {
    selfSeat,
    selfHand,
    highest,
    highestSeat,
    publicActions,
    remainingCardCounts,
    levelRank
  } = table.view();
  const levelIndex = rankIndex(levelRank);
  const remaining = remainingCardCounts as Readonly<Record<Seat, number>>;
  const from = TURN_ORDER.indexOf(selfSeat);
  const seats = [1, 2, 3].map((step) => TURN_ORDER[(from + step) % 4]);
  const counts = seats.map((seat) => remaining[seat]);
  const actions = publicActions ?? [];
  const remember = (trust: number, model?: Float64Array) =>
    new PublicMemory(
      selfHand,
      actions,
      remaining,
      levelRank,
      levelIndex,
      selfSeat,
      trust,
      false,
      model
    );
  const dice = new Dice(actions.length * 7919 + 17);
  const splitter = (memory: PublicMemory) => {
    const deal = createDealer(memory, seats, counts, dice);
    return () => deal().map((hand) => quickSplit(hand, levelIndex));
  };
  const memory = remember(1);
  const context = {
    self: selfSeat,
    remaining,
    publicActions: actions,
    level: levelRank,
    levelIndex,
    memory
  };
  const sets = [
    ...[remember(0), remember(1, INFERENCE_WEIGHTS), memory].map((item) =>
      Array.from({ length: worlds }, splitter(item))
    ),
    ...settings.map((item) => assumeWorlds(worlds, context, item).map(({ splits }) => splits))
  ];
  const seen = highest ? observe(actions, remaining, levelRank, levelIndex) : [];
  const top = highestSeat ? seen.filter((item) => item.play).at(-1)?.play : undefined;
  const cross = new Float32Array(WORLD_PAIR_FEATURES);
  const events: [string, (hand: SplitHand) => boolean][] = [
    ["有炸弹", (hand) => hand.bombs.length > 0],
    ["两个以上炸弹", (hand) => hand.bombs.length > 1],
    ["普通牌不超过 2 手", (hand) => hand.groups.length <= 2],
    ["普通牌不超过 4 手", (hand) => hand.groups.length <= 4],
    ["普通牌不超过 6 手", (hand) => hand.groups.length <= 6]
  ];
  if (top && !isBombType(top.type))
    events.push([
      "有现成的牌压住桌面",
      (hand) => {
        const model = createHandModel([], levelRank);
        fillWorldPair(cross, 0, [{ split: hand, model }], top, { swing: 0, head: 0 });
        return cross[0] > 0;
      }
    ]);
  seats.forEach((seat, index) => {
    if (counts[index] === 0) return;
    const real = quickSplit(createHandModel(table.hand(seat), levelRank), levelIndex);
    for (const [name, test] of events)
      record(
        name,
        test(real),
        sets.map((set) => set.filter((hands) => test(hands[index])).length / worlds)
      );
  });
}

for (const line of readFileSync(option("in", ""), "utf8")
  .trim()
  .split("\n")
  .slice(0, Number(option("games", "200")))) {
  const { seed, actions } = JSON.parse(line) as { seed: number; actions: (0 | number[])[] };
  const table = new Table(createTableGame(seed, dealOf(seed)));
  actions.forEach((code, step) => {
    if ((step + seed) % every === 0 && step > 2) check(table);
    const action = decodeAction(code, table);
    const result = applyAction(table.state, action);
    if (!result.ok) throw new Error(`${seed}: ${result.code}`);
    table.advance(action, result.state);
  });
}
console.log(`事件 | 次数 | 实际 | 平均预测（${NAMES.join(" / ")}） | 对数损失`);
for (const [name, { n, hits, loss, mean }] of totals) {
  const show = (values: readonly number[]) =>
    values.map((value) => (value / n).toFixed(3)).join(" ");
  console.log(`${name} | ${n} | ${(hits / n).toFixed(3)} | ${show(mean)} | ${show(loss)}`);
}

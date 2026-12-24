/**
 * 用“运行时的样子”提取分叉数据：手牌换成抽样得到的假设牌面（只用公开信息），标签仍是真实结果。
 * 训练时对几副假设取平均后再比误差（value-mean-train.py），使网络适应推断的误差。
 * 输出：前缀.w 每行 = 公开输入 + 副数 × 每副输入（Float16）；前缀.y 与 value-rows.ts 相同（组号从 1 起）。
 * 用法：npx vite-node --script value-worlds.ts -- --in=分叉牌谱 --out=前缀 [--worlds=8]
 */
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import type { Seat } from "../../packages/guandan-core/src/platform/types";
import {
  createTableGame,
  type TableGame
} from "../../packages/guandan-core/src/games/guandan/table-controller";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import {
  changeCard,
  type HandModel
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { DEFAULT_PARAMETERS } from "../../packages/guandan-core/src/games/guandan/tactical/parameters";
import { Dice } from "../../packages/guandan-core/src/games/guandan/tactical/playout";
import { Simulator } from "../../packages/guandan-core/src/games/guandan/tactical/search";
import { playOf, prepare } from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";
import {
  VALUE_FEATURE_COUNT,
  ValueFeatures
} from "../../packages/guandan-core/src/games/guandan/tactical/value-features";
import {
  fillWorld,
  WORLD_FEATURE_COUNT
} from "../../packages/guandan-core/src/games/guandan/tactical/world-features";
import {
  assumeWorlds,
  seedOf
} from "../../packages/guandan-core/src/games/guandan/tactical/worlds";
import { dealOf, decodeAction, swingFor, Table } from "./value-log";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const count = Number(option("worlds", "8"));
const row = VALUE_FEATURE_COUNT + count * WORLD_FEATURE_COUNT;
const inputs = openSync(`${option("out", "rows")}.w`, "w");
const labels = openSync(`${option("out", "rows")}.y`, "w");

interface Branch {
  readonly at: number;
  readonly options: { readonly action: 0 | number[]; readonly finish: readonly Seat[] }[];
}

function write(table: Table, branch: Branch, group: number): void {
  const view = table.view();
  const { hand, memory, evaluator, levelIndex, current } = prepare(view, DEFAULT_PARAMETERS);
  const options = branch.options.map(({ action: code }) => {
    const action = decodeAction(code, table);
    const play = action.type === "play" ? playOf(action.interpretation) : undefined;
    const ids = action.type === "play" ? action.cardIds : [];
    for (const id of ids) changeCard(hand, table.game.cardsById.get(id)!, table.level, -1);
    const prior = play ? evaluator.scorePlay(play, hand) : evaluator.scorePass(hand);
    const after: HandModel = {
      counts: hand.counts.slice(),
      suits: hand.suits.slice(),
      wilds: hand.wilds,
      size: hand.size
    };
    for (const id of ids) changeCard(hand, table.game.cardsById.get(id)!, table.level, 1);
    return { play, after, prior };
  });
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
  const x = new Float32Array(options.length * row);
  const features = new ValueFeatures(context);
  options.forEach(({ play, after, prior }, index) =>
    features.fill(x, index * row, play, after, prior)
  );
  const dice = new Dice(seedOf(context) ^ 0x5bd1e995);
  const simulator = new Simulator(options, context);
  assumeWorlds(count, context, DEFAULT_PARAMETERS).forEach(({ hands, splits }, world) => {
    const others = hands.map((model, seat) => ({ model, split: splits[seat] }));
    const seed = Math.floor(dice.next() * 4294967296);
    options.forEach(({ play }, index) =>
      fillWorld(
        x,
        index * row + VALUE_FEATURE_COUNT + world * WORLD_FEATURE_COUNT,
        others,
        play ?? current!,
        simulator.run(index, others, seed),
        levelIndex
      )
    );
  });
  const total = Object.values(view.remainingCardCounts).reduce((sum, cards) => sum + cards, 0);
  const y = branch.options.flatMap(({ finish }, index) => [
    swingFor(finish, view.selfSeat),
    options[index].after.size,
    total,
    group
  ]);
  writeSync(inputs, new Uint8Array(Float16Array.from(x).buffer));
  writeSync(labels, new Uint8Array(Float32Array.from(y).buffer));
}

let group = 0;
const began = performance.now();
for (const line of readFileSync(option("in", ""), "utf8").trimEnd().split("\n")) {
  const log = JSON.parse(line) as {
    seed: number;
    actions: (0 | number[])[];
    branches: Branch[];
  };
  const table = new Table(createTableGame(log.seed, dealOf(log.seed)) as TableGame);
  log.actions.forEach((code, index) => {
    for (const branch of log.branches)
      if (branch.at === index) write(table, branch, (group += 1));
    const action = decodeAction(code, table);
    const result = applyAction(table.state, action);
    if (!result.ok) throw new Error(`${log.seed}: ${result.code}`);
    table.advance(action, result.state);
  });
}
closeSync(inputs);
closeSync(labels);
console.log(`${group} 组，每组 ${((performance.now() - began) / group).toFixed(1)} 毫秒`);

/**
 * 重放 inference-games.ts 的牌谱，写出训练推断网络用的数据。
 * 用法：npx vite-node --script scripts/inference-dump.ts --in=牌谱.jsonl --out=前缀 [--every=4]
 * 每个决策点三家各 16 类点数：前缀.x 为 float16 证据；前缀.y 为 uint8：
 * 未见张数 16、三家剩牌 3、真实张数 3×16、打法编号 1、对局序号低两位字节 2。
 */
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import type { Seat } from "../../packages/guandan-core/src/platform/types";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import { createTableGame } from "../../packages/guandan-core/src/games/guandan/table-controller";
import { INFERENCE_WEIGHTS } from "../../packages/guandan-core/src/games/guandan/tactical/inference-weights";
import {
  createHandModel,
  rankIndex
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { unseenKinds } from "../../packages/guandan-core/src/games/guandan/tactical/inference";
import {
  EVIDENCE_COUNT,
  gatherEvidence
} from "../../packages/guandan-core/src/games/guandan/tactical/inference-evidence";
import {
  observe,
  PublicMemory,
  TURN_ORDER
} from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import { dealOf, decodeAction, Table } from "./value-log";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const every = Number(option("every", "4"));
const prefix = option("out", "inference");
const STYLES = ["current", "formula", "old", "random", "vnext", "casual"];
const HALF = new Float32Array(1);
const BITS = new Uint32Array(HALF.buffer);
/** 数值都在 [-4, 4] 内，无须处理溢出。 */
function toHalf(value: number): number {
  HALF[0] = value;
  const bits = BITS[0];
  const sign = (bits >>> 16) & 0x8000;
  const exponent = ((bits >>> 23) & 255) - 112;
  if (exponent <= 0) return sign;
  return sign | (((exponent << 10) | ((bits >>> 13) & 1023)) + ((bits >>> 12) & 1));
}

const x = openSync(`${prefix}.x`, "w");
const y = openSync(`${prefix}.y`, "w");
let points = 0;
for (const line of readFileSync(option("in", ""), "utf8").trim().split("\n")) {
  const { seed, styles, actions } = JSON.parse(line) as {
    seed: number;
    styles: string[];
    actions: (0 | number[])[];
  };
  const table = new Table(createTableGame(seed, dealOf(seed)));
  actions.forEach((code, step) => {
    if ((step + seed) % every === 0 && step > 2) write(table, seed, styles);
    const action = decodeAction(code, table);
    const result = applyAction(table.state, action);
    if (!result.ok) throw new Error(`${seed}: ${result.code}`);
    table.advance(action, result.state);
  });
}
closeSync(x);
closeSync(y);
console.log(`${points} 个决策点，每行 ${EVIDENCE_COUNT} 项`);

function write(table: Table, seed: number, styles: readonly string[]): void {
  const { selfSeat: self, selfHand, publicActions, remainingCardCounts, levelRank } = table.view();
  const levelIndex = rankIndex(levelRank);
  const remaining = remainingCardCounts as Readonly<Record<Seat, number>>;
  const from = TURN_ORDER.indexOf(self);
  const seats = [1, 2, 3].map((step) => TURN_ORDER[(from + step) % 4]);
  // 这里只取未见牌。换成线性系数，免得证据项数改变后、重训之前网络权重对不上。
  const memory = new PublicMemory(
    selfHand,
    publicActions ?? [],
    remaining,
    levelRank,
    levelIndex,
    self,
    0,
    false,
    INFERENCE_WEIGHTS
  );
  const unseen = unseenKinds(memory.unseen);
  const evidence = gatherEvidence({
    self,
    seats,
    remaining,
    actions: observe(publicActions ?? [], remaining, levelRank, levelIndex),
    unseen,
    own: createHandModel(selfHand, levelRank),
    levelIndex
  });
  for (const rows of evidence) writeSync(x, Uint16Array.from(rows, toHalf));
  const hidden = seats.flatMap((seat) => [
    ...unseenKinds(createHandModel(table.hand(seat), levelRank))
  ]);
  // 打法编号：两队相同时记该打法，不同时记 9。
  const style = styles[0] === styles[1] ? STYLES.indexOf(styles[0]) : 9;
  writeSync(
    y,
    Uint8Array.from([
      ...unseen,
      ...seats.map((seat) => remaining[seat]),
      ...hidden,
      style,
      seed & 255,
      (seed >> 8) & 255
    ])
  );
  points += 1;
}

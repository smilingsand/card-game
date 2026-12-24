/**
 * 写出训练假设牌面可信度（world-weight.ts）的数据：每个决策点一副真实牌面，另按现有推断抽 worlds 副。
 * 用法：npx vite-node --script scripts/world-dump.ts --in=牌谱.jsonl --out=前缀 [--every=8] [--worlds=11]
 * 前缀.x 为 uint8（数值 × 40）：[牌面][下家、对家、上家][项]，每组第一副为真实牌面。
 */
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import type { Seat } from "../../packages/guandan-core/src/platform/types";
import { applyAction } from "../../packages/guandan-core/src/games/guandan/turns";
import { createTableGame } from "../../packages/guandan-core/src/games/guandan/table-controller";
import {
  createHandModel,
  rankIndex
} from "../../packages/guandan-core/src/games/guandan/tactical/hand-model";
import { Dice } from "../../packages/guandan-core/src/games/guandan/tactical/playout";
import {
  observe,
  PublicMemory,
  TURN_ORDER
} from "../../packages/guandan-core/src/games/guandan/tactical/public-memory";
import { quickSplit } from "../../packages/guandan-core/src/games/guandan/tactical/quick-split";
import { createDealer } from "../../packages/guandan-core/src/games/guandan/tactical/worlds";
import {
  SeatRecord,
  WORLD_WEIGHT_FEATURES
} from "../../packages/guandan-core/src/games/guandan/tactical/world-weight";
import { dealOf, decodeAction, Table } from "./value-log";

const option = (name: string, fallback: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const every = Number(option("every", "8"));
const worlds = Number(option("worlds", "11"));
const file = openSync(`${option("out", "worlds")}.x`, "w");
const dice = new Dice(20260724);
let points = 0;

for (const line of readFileSync(option("in", ""), "utf8").trim().split("\n")) {
  const { seed, actions } = JSON.parse(line) as { seed: number; actions: (0 | number[])[] };
  const table = new Table(createTableGame(seed, dealOf(seed)));
  actions.forEach((code, step) => {
    if ((step + seed) % every === 0 && step > 2) write(table);
    const action = decodeAction(code, table);
    const result = applyAction(table.state, action);
    if (!result.ok) throw new Error(`${seed}: ${result.code}`);
    table.advance(action, result.state);
  });
}
closeSync(file);
console.log(`${points} 个决策点，每家 ${WORLD_WEIGHT_FEATURES} 项`);

function write(table: Table): void {
  const { selfSeat: self, selfHand, publicActions, remainingCardCounts, levelRank } = table.view();
  const levelIndex = rankIndex(levelRank);
  const remaining = remainingCardCounts as Readonly<Record<Seat, number>>;
  const from = TURN_ORDER.indexOf(self);
  const seats = [1, 2, 3].map((step) => TURN_ORDER[(from + step) % 4]);
  const counts = seats.map((seat) => remaining[seat]);
  const memory = new PublicMemory(
    selfHand,
    publicActions ?? [],
    remaining,
    levelRank,
    levelIndex,
    self,
    1
  );
  if (!memory.allocation()) return;
  const seen = observe(publicActions ?? [], remaining, levelRank, levelIndex);
  const records = seats.map((seat) => new SeatRecord(seat, self, remaining, seen));
  const deal = createDealer(memory, seats, counts, dice);
  const out = new Float32Array((worlds + 1) * 3 * WORLD_WEIGHT_FEATURES);
  for (let world = 0; world <= worlds; world += 1) {
    const hands =
      world === 0 ? seats.map((seat) => createHandModel(table.hand(seat), levelRank)) : deal();
    hands.forEach((hand, seat) => {
      const at = (world * 3 + seat) * WORLD_WEIGHT_FEATURES;
      records[seat].fillContext(out, at);
      records[seat].fill(out, at, quickSplit(hand, levelIndex));
    });
  }
  writeSync(
    file,
    Uint8Array.from(out, (value) => Math.min(255, Math.round(value * 40)))
  );
  points += 1;
}

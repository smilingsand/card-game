/** 训练数据生成用的随机数与偏离首选的方式。只用于离线脚本。 */
import type { TacticalDecision } from "../../packages/guandan-core/src/games/guandan/tactical/tactical-bot";

export function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** 一半按得分软选择（像是合理的另一种打法），一半在前八名里均匀选。 */
export function deviate(
  ranked: readonly TacticalDecision[],
  random: () => number
): TacticalDecision {
  if (random() < 0.5) return ranked[Math.floor(random() * ranked.length)];
  const weights = ranked.map((item) => Math.exp((item.score - ranked[0].score) / 0.5));
  let left = random() * weights.reduce((sum, value) => sum + value, 0);
  for (let index = 0; index < ranked.length; index += 1) {
    left -= weights[index];
    if (left <= 0) return ranked[index];
  }
  return ranked[0];
}

// Shared Guandan core source.
/**
 * 手牌推断网络：由一家某点数的证据，给出他持有 1、2、3、4、5、6 张以上该点数的倾向。
 * 各座、各点数共用同一组权重。离线训练见 frontend/scripts/inference-train.py。
 */
import { KINDS } from "./inference";
import { EVIDENCE_COUNT, WHOLE_FIRST, WHOLE_LAST } from "./inference-evidence";
import { INFERENCE_NET } from "./inference-net-weights";
import { decode, type NetWeights } from "./value-net";

/** 持有张数分成几类；最后一类是“这么多张或更多”。 */
export const NET_CLASSES = 6;

export class InferenceNet {
  private readonly layers: Readonly<Record<keyof NetWeights, Float32Array>>;
  private readonly first: Float32Array;
  private readonly second: Float32Array;

  constructor(weights: NetWeights = INFERENCE_NET) {
    this.layers = Object.fromEntries(
      Object.entries(weights).map(([name, { data, scale }]) => [
        name,
        decode(data, scale),
      ]),
    ) as Record<keyof NetWeights, Float32Array>;
    this.first = new Float32Array(this.layers.b1.length);
    this.second = new Float32Array(this.layers.b2.length);
    if (this.layers.skip.length !== EVIDENCE_COUNT * NET_CLASSES)
      throw new Error("推断权重与证据不匹配，需要重新训练");
  }

  /**
   * evidence 为一家的 KINDS 行证据；返回 [点数 * NET_CLASSES + 类] 的倾向。
   * unseen 为 0 的点数不影响分配，跳过不算。
   */
  tilts(evidence: Float32Array, unseen: Uint8Array): Float32Array {
    const { w1, b1, w2, b2, w3, b3, skip } = this.layers;
    const { first, second } = this;
    const [wide, narrow] = [first.length, second.length];
    const result = new Float32Array(KINDS * NET_CLASSES);
    /** 把第 rank 行的若干项证据累加进第一层和直连输出。 */
    const add = (
      rank: number,
      from: number,
      to: number,
      units: Float32Array,
      direct: Float32Array,
      out: number,
    ) => {
      for (let item = from; item < to; item += 1) {
        const value = evidence[rank * EVIDENCE_COUNT + item];
        if (value === 0) continue;
        for (let unit = 0; unit < wide; unit += 1)
          units[unit] += value * w1[item * wide + unit];
        for (let group = 0; group < NET_CLASSES; group += 1)
          direct[out + group] += value * skip[item * NET_CLASSES + group];
      }
    };
    // 该家的整体情况在各点数的行里相同，只累加一次。
    const base = b1.slice();
    const straight = b3.slice();
    add(0, WHOLE_FIRST, WHOLE_LAST, base, straight, 0);
    for (let rank = 0; rank < KINDS; rank += 1) {
      if (unseen[rank] === 0) continue;
      const out = rank * NET_CLASSES;
      first.set(base);
      second.set(b2);
      result.set(straight, out);
      add(rank, 0, WHOLE_FIRST, first, result, out);
      add(rank, WHOLE_LAST, EVIDENCE_COUNT, first, result, out);
      for (let unit = 0; unit < wide; unit += 1) {
        const value = first[unit];
        if (value <= 0) continue;
        for (let to = 0; to < narrow; to += 1)
          second[to] += value * w2[unit * narrow + to];
      }
      for (let unit = 0; unit < narrow; unit += 1) {
        const value = second[unit];
        if (value <= 0) continue;
        for (let group = 0; group < NET_CLASSES; group += 1)
          result[out + group] += value * w3[unit * NET_CLASSES + group];
      }
    }
    return result;
  }
}

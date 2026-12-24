// Shared Guandan core source.
/**
 * 终局估值：两层小型神经网络，估计“出完这手之后，本局最终升几级”。
 *
 * 它相当于把离线的大量整局推演压缩成一个公式：权重由基准策略自我对局的真实结果
 * 训练得到（frontend/scripts/value-*.ts、value-train.py），运行时只做乘加，结果确定。
 */
const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** 权重按 16 位整数存成 base64（小端），再乘以各自的比例。 */
function decode(text: string, scale: number): Float32Array {
  const values = new Float32Array(Math.floor((text.length * 6) / 16));
  let bits = 0;
  let held = 0;
  let low = -1;
  let at = 0;
  for (const letter of text) {
    bits = (bits << 6) | ALPHABET.indexOf(letter);
    held += 6;
    if (held < 8) continue;
    held -= 8;
    const byte = (bits >> held) & 255;
    bits &= (1 << held) - 1;
    if (low < 0) low = byte;
    else {
      values[at] = ((((byte << 8) | low) << 16) >> 16) * scale;
      at += 1;
      low = -1;
    }
  }
  return values;
}

export type NetWeights = Readonly<
  Record<
    "w1" | "b1" | "w2" | "b2" | "w3" | "b3" | "skip",
    { readonly scale: number; readonly data: string }
  >
>;

/** 两个输出：平均升级数（已除以 3）、平均胜负（−1 到 1）。 */
const OUTPUTS = 2;

/**
 * 第一层是对输入的线性累加，因此可以把“候选”和“假设的手牌”两部分分别算好再相加，
 * 每一对组合只需重算后两层。
 */
export class ValueNet {
  private readonly w1: Float32Array;
  private readonly b1: Float32Array;
  private readonly w2: Float32Array;
  private readonly b2: Float32Array;
  private readonly w3: Float32Array;
  private readonly b3: Float32Array;
  private readonly skip: Float32Array;
  private readonly hidden: Float32Array;
  /** 累加结果的长度：第一层各单元，末尾是直连两个输出的部分。 */
  readonly width: number;

  constructor(weights: NetWeights, inputs: number) {
    const load = (name: keyof NetWeights) =>
      decode(weights[name].data, weights[name].scale);
    this.w1 = load("w1");
    this.b1 = load("b1");
    this.w2 = load("w2");
    this.b2 = load("b2");
    this.w3 = load("w3");
    this.b3 = load("b3");
    this.skip = load("skip");
    this.hidden = new Float32Array(this.b2.length);
    this.width = this.b1.length + OUTPUTS;
    if (this.skip.length !== inputs * OUTPUTS)
      throw new Error("估值权重与输入不匹配，需要重新训练");
  }

  /** 把一段输入（从总输入的第 first 项开始）累加进 sum；输入大多为零，直接跳过。 */
  accumulate(input: Float32Array, first: number, sum: Float32Array): void {
    const { w1, skip } = this;
    const units = this.b1.length;
    for (let index = 0; index < input.length; index += 1) {
      const value = input[index];
      if (value === 0) continue;
      const row = (first + index) * units;
      for (let unit = 0; unit < units; unit += 1)
        sum[unit] += value * w1[row + unit];
      for (let output = 0; output < OUTPUTS; output += 1)
        sum[units + output] += value * skip[(first + index) * OUTPUTS + output];
    }
  }

  /** 由累加结果算出估值，单位为级：升级数 + 头游奖励 × 胜负，正数对自己一方有利。 */
  estimate(sum: Float32Array, headBonus: number): number {
    const { b1, w2, b2, w3, b3, hidden } = this;
    const units = b1.length;
    const width = b2.length;
    hidden.set(b2);
    for (let unit = 0; unit < units; unit += 1) {
      const value = sum[unit] + b1[unit];
      if (value <= 0) continue;
      const row = unit * width;
      for (let to = 0; to < width; to += 1) hidden[to] += value * w2[row + to];
    }
    let swing = b3[0] + sum[units];
    let head = b3[1] + sum[units + 1];
    for (let to = 0; to < width; to += 1)
      if (hidden[to] > 0) {
        swing += hidden[to] * w3[to * OUTPUTS];
        head += hidden[to] * w3[to * OUTPUTS + 1];
      }
    return 3 * swing + headBonus * head;
  }
}

// Shared Guandan core source.
/**
 * 假设牌面的可信度：点数推断只看“某点数有几张”，这里再看整手牌是否与该家的出牌相符，
 * 例如手里有现成的合适小对却过牌、领牌时留着更小的散牌、有炸弹却放对手走。
 *
 * 权重由 frontend/scripts/world-train.py 训练：在“真实牌面 + 若干抽样牌面”里认出真实的
 * 那副，学到的正好是真实分布与抽样分布之比，即重要性权重。
 */
import type { Seat } from "../../../platform/types";
import { slotOf, type ObservedAction } from "./inference";
import {
  groupStrength,
  groupType,
  FULL,
  PAIR,
  SINGLE,
  type SplitHand,
} from "./playout";
import { isBombType, PARTNER, type Play } from "./public-memory";
import { fillWorldHand, WORLD_HAND_FEATURES } from "./world-features";

/** 单张、对子、三张（含三带二）、连续牌型。 */
const FAMILIES = 4;
const PER_FAMILY = 7;
const BOMB_ITEMS = 5;
const CONTEXT = 7;
export const WORLD_WEIGHT_FEATURES =
  WORLD_HAND_FEATURES + FAMILIES * PER_FAMILY + BOMB_ITEMS + CONTEXT;

const NEAR = 4;
const URGENT_CARDS = 10;
const saturate = (count: number) => 1 - 2 ** -count;
const familyOf = (play: Play) => (slotOf(play) < 0 ? 3 : slotOf(play));
const familyOfGroup = (group: number) => {
  const type = groupType(group);
  return type === SINGLE ? 0 : type === PAIR ? 1 : type <= FULL ? 2 : 3;
};

interface Range {
  readonly family: number;
  /** 牌型内的项次，见 fill。 */
  readonly item: number;
  /** 手里若有比较值落在其中的同类牌，就与当时的选择不符；第 n 位代表比较值 n。 */
  readonly strengths: number;
}

/** 比较值在 (above, below) 之间的位图；比较值最大 17。 */
const between = (above: number, below: number) =>
  ((1 << Math.min(18, Math.max(0, below))) - 1) & ~((1 << (above + 1)) - 1);

/** 一家的出牌记录，整理成可反复用来检验假设手牌的形式。 */
export class SeatRecord {
  private readonly ranges: Range[] = [];
  /** 领出其他牌型时的比较值：手里更小的散单、小对说明没有先出小牌。 */
  private readonly leads: number[] = [];
  private readonly context: number[];
  private readonly bombs: number[];

  constructor(
    seat: Seat,
    self: Seat,
    remaining: Readonly<Record<Seat, number>>,
    actions: readonly ObservedAction[],
  ) {
    const left = { ...remaining };
    for (const { seat: actor, play } of actions)
      if (play) left[actor] += play.size;
    let quiet = 0;
    let used = 0;
    let passes = 0;
    let recent: Range[] = [];
    let idle = 0;
    for (const { seat: actor, play, current, holder } of actions) {
      if (play) left[actor] -= play.size;
      if (actor !== seat) continue;
      if (!play) {
        if (!current || !holder || isBombType(current.type)) continue;
        const family = familyOf(current);
        const above = current.strength;
        if (holder === PARTNER[seat]) {
          this.ranges.push({ family, item: 3, strengths: between(above, 99) });
          continue;
        }
        passes += 1;
        idle += 1;
        if (left[holder] <= URGENT_CARDS) quiet += 1;
        this.ranges.push(
          { family, item: 0, strengths: between(above, above + NEAR + 1) },
          { family, item: 1, strengths: between(above + NEAR, 99) },
        );
        recent.push({ family, item: 2, strengths: between(above, 99) });
        continue;
      }
      recent = [];
      idle = 0;
      if (isBombType(play.type)) {
        used += 1;
        continue;
      }
      const family = familyOf(play);
      this.ranges.push({
        family,
        item: current ? 4 : 5,
        strengths: between(
          current && !isBombType(current.type) ? current.strength : 0,
          play.strength,
        ),
      });
      if (!current && family > 0) this.leads.push(play.strength);
    }
    this.ranges.push(...recent);
    const hand = remaining[seat];
    this.bombs = [
      1,
      saturate(quiet),
      saturate(passes),
      saturate(idle),
      saturate(used),
    ];
    this.context = [
      hand / 27,
      hand <= 5 ? 1 : 0,
      hand <= 10 ? 1 : 0,
      PARTNER[seat] === self ? 1 : 0,
      passes / 10,
      saturate(quiet),
      saturate(used),
    ];
  }

  /** 写入与假设手牌无关的几项；每家只需写一次。 */
  fillContext(out: Float32Array, offset: number): void {
    out.set(this.context, offset + WORLD_WEIGHT_FEATURES - CONTEXT);
  }

  /** 把一副假设手牌与记录的关系写进 out（长度 WORLD_WEIGHT_FEATURES，须先清零）。 */
  fill(out: Float32Array, offset: number, hand: SplitHand): void {
    fillWorldHand(out, offset, hand);
    let at = offset + WORLD_HAND_FEATURES;
    const held = [0, 0, 0, 0];
    for (const group of hand.groups)
      held[familyOfGroup(group)] |= 1 << groupStrength(group);
    for (const { family, item, strengths } of this.ranges)
      if (held[family] & strengths) out[at + family * PER_FAMILY + item] += 0.5;
    // 领出别的牌型时留着的小牌。
    for (const lead of this.leads)
      for (const group of hand.groups)
        if (groupStrength(group) < Math.min(lead, 10))
          out[at + familyOfGroup(group) * PER_FAMILY + 6] += 0.25;
    at += FAMILIES * PER_FAMILY;
    const bombs = Math.min(2, hand.bombs.length) / 2;
    for (const evidence of this.bombs) {
      out[at] = bombs * evidence;
      at += 1;
    }
  }
}

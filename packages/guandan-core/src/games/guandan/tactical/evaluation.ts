// Shared Guandan core source.
/**
 * 评估：比较“出这手之后”的局面。
 *
 * 得分 = −（剩余手牌还要付出的代价）+ 各家赢得这一轮的概率 × 各自拿到牌权的价值。
 * 拦截、配合、炸弹时机和收尾都由同一个式子得出，不为具体牌例单设规则。
 */
import type { Seat } from "../../../platform/types";
import {
  RANK_COUNT,
  SMALL_JOKER,
  strengthOf,
  type HandModel,
} from "./hand-model";
import { HandPlanner, type GroupCosts } from "./hand-planner";
import type { Play, PublicMemory } from "./public-memory";
import type { TacticalParameters } from "./parameters";

/** 出牌顺序：东 → 北 → 西 → 南。 */
const TURN_ORDER: readonly Seat[] = ["east", "north", "west", "south"];

/** 已确认“这手没人压得住、之后每手也都收得回来”时的加分，压过其他一切考虑。 */
const SURE_WIN = 20;
const CERTAIN = 0.9999;

export interface Table {
  readonly self: Seat;
  readonly remaining: Readonly<Record<Seat, number>>;
  /** 桌面当前最大的牌；领牌时为空。 */
  readonly current?: Play;
  readonly holder?: Seat;
}

export class TacticalEvaluator {
  readonly planner: HandPlanner;
  /** 依出牌顺序排在自己之后的三家：下家、对家、上家。 */
  private readonly next: Seat;
  private readonly mate: Seat;
  private readonly previous: Seat;
  private readonly costWeight: number;

  constructor(
    private readonly table: Table,
    private readonly memory: PublicMemory,
    levelIndex: number,
    private readonly parameters: TacticalParameters,
  ) {
    const seat = TURN_ORDER.indexOf(table.self);
    this.next = TURN_ORDER[(seat + 1) % 4];
    this.mate = TURN_ORDER[(seat + 2) % 4];
    this.previous = TURN_ORDER[(seat + 3) % 4];
    this.planner = new HandPlanner(levelIndex, this.groupCosts(levelIndex));
    const closest = Math.max(
      ...[this.next, this.previous]
        .filter((foe) => table.remaining[foe] > 0)
        .map((foe) => this.nearness(table.remaining[foe])),
      0,
    );
    this.costWeight = 1 - Math.min(1, parameters.urgency) * closest;
  }

  /** 两个对手都没有同牌型更大牌的概率。 */
  private control(play: Play): number {
    return (
      (1 - this.beats(this.next, play)) * (1 - this.beats(this.previous, play))
    );
  }

  /** 某家有同牌型更大牌的概率，已计入他此前过牌透露的信息。 */
  private beats(seat: Seat, play: Play): number {
    const chance = this.memory.beats(seat, play);
    return this.memory.passedOn(seat, play)
      ? chance * (1 - this.parameters.passTrust)
      : chance;
  }

  /** 剩余手牌的代价：控制牌富余部分打折；对手快走完时整体降权。 */
  private burden(hand: HandModel): number {
    const p = this.parameters;
    const cost = this.planner.cost(hand);
    return (cost < 0 ? cost * p.surplus : cost) * this.costWeight;
  }

  private groupCosts(levelIndex: number): GroupCosts {
    const p = this.parameters;
    const cost = (base: number, relief: number, play: Play) =>
      base -
      p.controlValue * this.control(play) -
      relief * (play.strength / 17);
    const byRank = (
      type: "single" | "pair" | "triple",
      size: number,
      base: number,
      relief: number,
      length: number,
    ) =>
      Float64Array.from({ length }, (_, rank) =>
        cost(base, relief, {
          type,
          size,
          strength: strengthOf(rank, levelIndex),
        }),
      );
    const byHigh = (type: Play["type"], size: number, base: number) =>
      Float64Array.from({ length: 15 }, (_, strength) =>
        strength < 2 ? base : cost(base, p.runRelief, { type, size, strength }),
      );
    return {
      single: byRank("single", 1, p.singleBase, p.rankRelief, RANK_COUNT),
      pair: byRank("pair", 2, p.pairBase, p.groupRelief, RANK_COUNT),
      triple: byRank("triple", 3, p.tripleBase, p.groupRelief, SMALL_JOKER),
      attachedPair: Float64Array.from(
        { length: RANK_COUNT },
        (_, rank) => p.attachLoss * (strengthOf(rank, levelIndex) / 17),
      ),
      pairRun: byHigh("three-consecutive-pairs", 6, p.runBase),
      plate: byHigh("steel-plate", 6, p.runBase),
      straight: byHigh("straight", 5, p.straightBase),
      straightFlush: Float64Array.from(
        { length: 15 },
        (_, high) => -p.flushValue - (p.bombRank * high) / 17,
      ),
      fourJokers: -p.fourJokerValue,
      bomb: (size, strength) =>
        -p.bombBase - p.bombSize * (size - 4) - (p.bombRank * strength) / 17,
    };
  }

  /** 剩牌越少越接近 1。 */
  private nearness(cards: number): number {
    const gap = Math.max(0, this.parameters.nearCards - cards);
    return (gap / this.parameters.nearCards) ** 2;
  }

  private foeValue(cards: number): number {
    const p = this.parameters;
    return cards <= 0
      ? p.foeFinish
      : p.foeLead + p.foeNear * this.nearness(cards);
  }

  private mateValue(cards: number): number {
    const p = this.parameters;
    if (this.table.remaining[this.mate] === 0) return 0;
    return cards <= 0
      ? p.mateFinish
      : p.mateLead + p.mateNear * this.nearness(cards);
  }

  /** 自己拿到牌权的价值。 */
  private selfValue(after: HandModel): number {
    const p = this.parameters;
    return (
      p.selfLead +
      p.selfNear * this.nearness(after.size) +
      p.selfFinish * this.finishRoute(after)
    );
  }

  /** 持有牌权时一路走完的机会：除最后一手外，每手都要收得回来。 */
  private finishRoute(after: HandModel): number {
    if (after.size > 14) return 0;
    let others = 1;
    let weakest = 1;
    for (const group of this.planner.plan(after)) {
      const hold =
        (1 - this.foeCanBeat(this.next, group, after.size)) *
        (1 - this.foeCanBeat(this.previous, group, after.size));
      // 把握最小的一手留到最后出，不需要收回牌权。
      others *= Math.max(weakest, hold);
      weakest = Math.min(weakest, hold);
    }
    return others;
  }

  /** 对手有牌可压的概率；与 foeBeats 不同，不打“愿不愿意压”的折扣。 */
  private foeCanBeat(seat: Seat, play: Play, cardsAfter: number): number {
    if (this.table.remaining[seat] === 0) return 0;
    const normal = this.beats(seat, play);
    return normal + (1 - normal) * this.bombRisk(seat, play, cardsAfter);
  }

  /** 这手和之后的每一手都确定压不住：必胜路线。 */
  private isSureWin(play: Play, after: HandModel): boolean {
    const safe = [this.next, this.previous].every(
      (seat) =>
        this.table.remaining[seat] === 0 ||
        (this.memory.beats(seat, play) === 0 &&
          this.memory.bombs(seat, play) === 0),
    );
    return safe && this.finishRoute(after) >= CERTAIN;
  }

  private bombRisk(seat: Seat, play: Play, cardsAfter: number): number {
    const p = this.parameters;
    const will = Math.min(
      1,
      p.bombWill + p.bombWillNear * this.nearness(cardsAfter),
    );
    return this.memory.bombs(seat, play) * will;
  }

  /** 对手会不会压住我这手牌。 */
  private foeBeats(seat: Seat, play: Play, cardsAfter: number): number {
    if (this.table.remaining[seat] === 0) return 0;
    const finishing = this.table.remaining[seat] === play.size;
    const normal =
      this.beats(seat, play) * (finishing ? 1 : this.parameters.foeWill);
    return normal + (1 - normal) * this.bombRisk(seat, play, cardsAfter);
  }

  /** 出完这手牌、剩余手牌为 after 时的得分。 */
  scorePlay(play: Play, after: HandModel): number {
    const p = this.parameters;
    const { remaining, current, holder } = this.table;
    const left = after.size;
    // 抢下队友本来能站住的牌，等于白费他的一手好牌。
    const wasted =
      current && holder === this.mate
        ? p.mateYield *
          (1 - this.foeBeats(this.next, current, remaining[this.mate]))
        : 0;
    const byNext = this.foeBeats(this.next, play, left);
    const byPrevious = this.foeBeats(this.previous, play, left);
    let mateTakes = 0;
    if (remaining[this.mate] >= play.size) {
      const finishes = remaining[this.mate] === play.size;
      mateTakes = this.beats(this.mate, play) * (finishes ? 1 : p.mateOvertake);
    }
    const open = 1 - byNext;
    const mine = open * (1 - mateTakes) * (1 - byPrevious);
    return (
      (this.isSureWin(play, after) ? SURE_WIN : 0) -
      this.burden(after) -
      wasted +
      mine * this.selfValue(after) +
      open * mateTakes * this.mateValue(remaining[this.mate] - play.size) -
      byNext * this.lossTo(this.next, play) -
      open * (1 - mateTakes) * byPrevious * this.lossTo(this.previous, play)
    );
  }

  /** 对手压住后走完是定局；否则牌权仍可争夺，损失打折。 */
  private lossTo(seat: Seat, play: Play): number {
    const left = this.table.remaining[seat] - play.size;
    return left <= 0
      ? this.parameters.foeFinish
      : this.parameters.contested * this.foeValue(left);
  }

  /** 过牌、手牌不变时的得分。 */
  scorePass(hand: HandModel): number {
    const p = this.parameters;
    const { current, holder, remaining } = this.table;
    const base = -this.burden(hand);
    if (!current || !holder) return Number.NEGATIVE_INFINITY;
    if (holder === this.mate) {
      const byNext = this.foeBeats(this.next, current, remaining[this.mate]);
      // 队友出完最后一手且没人压住时，由我接风。
      const kept =
        remaining[this.mate] === 0
          ? this.selfValue(hand)
          : this.mateValue(remaining[this.mate]);
      return (
        base + (1 - byNext) * kept - byNext * this.lossTo(this.next, current)
      );
    }
    // 对手出完最后一手时，由他的对家接风。
    const leader =
      remaining[holder] > 0
        ? holder
        : holder === this.next
          ? this.previous
          : this.next;
    // 上家刚出、对家还没轮到时，队友可能替我压住。
    const mateHelps =
      holder === this.previous && remaining[this.mate] > 0
        ? this.beats(this.mate, current) * p.mateWill
        : 0;
    return (
      base +
      mateHelps * this.mateValue(remaining[this.mate] - current.size) -
      (1 - mateHelps) * this.foeValue(remaining[leader])
    );
  }
}

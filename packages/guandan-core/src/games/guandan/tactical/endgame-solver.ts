// Shared Guandan core source.
/**
 * 完整信息下的残局求解：四家手牌已知，两队对抗，alpha-beta 加置换表求最终升级数。
 *
 * 只在“假设的牌”上运行，不接触真实牌局。座位用相对编号：0 自己、1 下家、2 对家、
 * 3 上家，偶数座位是自己一方。规则（轮转、接风、终局）与 `turns.ts` 相同，
 * 一致性由 `endgame.test.ts` 与规则引擎逐步核对。
 */
import { SMALL_HAND, type HandGraph, type HandNode } from "./hand-graph";
import { BOMB } from "./playout";

/** 轮到 turn 行动的局面；type < 0 表示领牌。 */
export interface SolverState {
  readonly nodes: readonly HandNode[];
  readonly type: number;
  readonly power: number;
  readonly holder: number;
  readonly turn: number;
  /** 头游座位；尚未产生时为 -1。 */
  readonly first: number;
}

/**
 * 置换表，每个局面占四个数：两个手牌键、“桌面 + 代号”、结果。
 * 所有求解器共用一张，用代号区分；代号用完一轮时清空，因此旧结果不会被误用。
 */
const TABLE_SIZE = 1 << 16;
const table = new Int32Array(TABLE_SIZE * 4);
const STATE_BITS = 18;
const GENERATIONS = 1 << (32 - STATE_BITS);
let generation = 0;
/** 结果的编码：最佳出法、下界、上界。 */
const pack = (best: number, low: number, high: number) =>
  ((best + 2) << 6) | ((low + 3) << 3) | (high + 3);
const bestIn = (packed: number) => (packed >> 6) - 2;
const lowIn = (packed: number) => ((packed >> 3) & 7) - 3;
const highIn = (packed: number) => (packed & 7) - 3;

const PASS = -1;
const UNKNOWN = -2;
/** 该类型已无人能压、只剩炸弹可用时的统一编码。 */
const ONLY_BOMBS = 1022;
const NOBODY = 1023;

export class EndgameSolver {
  /** 已展开的局面数；超过上限时结果作废。 */
  visited = 0;
  private readonly at: HandNode[] = [];
  /** 各类型按“场上还有哪些更大的牌”合并后的大小编码。 */
  private readonly codes: readonly Int16Array[];
  private readonly bombs: readonly number[];
  private readonly generation: number;
  /** 各座位面对同样的牌时，最近一次奏效的出法。 */
  private readonly replies = new Int32Array(4096).fill(-1);

  constructor(
    private readonly graphs: readonly HandGraph[],
    public limit: number,
    /** 局面较大时只考虑每类牌的最小和最大两种，否则考虑全部。 */
    private readonly thin = false,
  ) {
    generation = (generation + 1) % GENERATIONS;
    if (generation === 0) {
      table.fill(0);
      generation = 1;
    }
    this.generation = generation << STATE_BITS;
    const powers = Array.from({ length: BOMB }, () => new Uint8Array(18));
    const bombs = new Set<number>();
    for (const graph of graphs)
      for (const move of graph.moves)
        if (move.type === BOMB) bombs.add(move.power);
        else powers[move.type][move.power] = 1;
    this.bombs = [...bombs].sort((left, right) => left - right);
    this.codes = powers.map((present, type) => {
      const codes = new Int16Array(18);
      let code = this.bombs.length > 0 ? ONLY_BOMBS : NOBODY;
      for (let power = 17; power >= 0; power -= 1) {
        codes[power] = code;
        if (present[power]) code = type * 32 + power;
      }
      return codes;
    });
  }

  get exhausted(): boolean {
    return this.visited > this.limit;
  }

  /** 自己一方的升级数是否不低于 target；超出上限时返回值无意义。 */
  reaches(state: SolverState, target: number): boolean {
    for (let seat = 0; seat < 4; seat += 1) this.at[seat] = state.nodes[seat];
    return (
      this.search(
        state.type,
        state.power,
        state.holder,
        state.turn,
        state.first,
        target - 1,
        target,
      ) >= target
    );
  }

  /** 自己一方的升级数：赢为 1–3，输为 -1 至 -3。 */
  value(state: SolverState, alpha = -3, beta = 3): number {
    for (let seat = 0; seat < 4; seat += 1) this.at[seat] = state.nodes[seat];
    return this.search(
      state.type,
      state.power,
      state.holder,
      state.turn,
      state.first,
      alpha,
      beta,
    );
  }

  private codeOf(type: number, power: number): number {
    if (type !== BOMB) return this.codes[type][power];
    const { bombs } = this;
    let index = bombs.length;
    while (index > 0 && bombs[index - 1] > power) index -= 1;
    return index === bombs.length ? NOBODY : 512 + index;
  }

  private search(
    type: number,
    power: number,
    holder: number,
    turn: number,
    first: number,
    alpha: number,
    beta: number,
  ): number {
    const { at, graphs } = this;
    // 没有任何牌可压的玩家只能过牌，不算一个局面。
    let from = 0;
    let to = 0;
    let bombFrom = 0;
    for (;;) {
      const node = at[turn];
      const moves = node.moves ?? graphs[turn].expand(node);
      if (type < 0) {
        from = 0;
        to = moves.length;
        bombFrom = to;
        break;
      }
      const list = graphs[turn].moves;
      bombFrom = node.start[BOMB];
      to = moves.length;
      if (type === BOMB) {
        while (bombFrom < to && list[moves[bombFrom]].power <= power)
          bombFrom += 1;
        from = bombFrom;
      } else {
        const end = node.start[type + 1];
        from = node.start[type];
        while (from < end && list[moves[from]].power <= power) from += 1;
        if (from === end) from = bombFrom;
      }
      if (from < to) break;
      // 过牌；轮回到持牌人则由他（或接风的队友）领牌。
      let crossed = false;
      do {
        turn = (turn + 1) & 3;
        if (turn === holder) crossed = true;
      } while (!crossed && at[turn].cards === 0);
      if (crossed) {
        turn = this.leaderAfter(holder);
        type = -1;
      }
    }
    if (this.visited > this.limit) return 0;
    this.visited += 1;

    const code = type < 0 ? 0 : this.codeOf(type, power);
    const keep = type < 0 ? 0 : holder + 1;
    const a = at[0].id | (at[1].id << 16);
    const b = at[2].id | (at[3].id << 16);
    const state = code | (keep << 10) | (turn << 13) | ((first + 1) << 15);
    const c = state | this.generation;
    // 散列不含代号：哪些局面互相挤占必须与之前算过什么无关，结果才可复现。
    let slot = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b);
    slot = Math.imul(slot ^ (slot >>> 15) ^ state, 0xc2b2ae35);
    slot = ((slot ^ (slot >>> 16)) & (TABLE_SIZE - 1)) << 2;
    let hint = UNKNOWN;
    if (table[slot] === a && table[slot + 1] === b && table[slot + 2] === c) {
      const known = table[slot + 3];
      const atLeast = lowIn(known);
      const atMost = highIn(known);
      if (atLeast >= beta || atLeast === atMost) return atLeast;
      if (atMost <= alpha) return atMost;
      hint = bestIn(known);
    }

    const ours = (turn & 1) === 0;
    const node = at[turn];
    const list = graphs[turn].moves;
    const moves = node.moves!;
    let score = ours ? -9 : 9;
    let choice = PASS;
    let lower = alpha;
    let upper = beta;
    /** 试一种出法；返回是否已经足够好、可以停止。 */
    const attempt = (index: number): boolean => {
      let result: number;
      if (index === PASS) {
        let next = turn;
        let crossed = false;
        do {
          next = (next + 1) & 3;
          if (next === holder) crossed = true;
        } while (!crossed && at[next].cards === 0);
        result = crossed
          ? this.search(-1, 0, 0, this.leaderAfter(holder), first, lower, upper)
          : this.search(type, power, holder, next, first, lower, upper);
      } else {
        const move = list[moves[index]];
        const child = graphs[turn].follow(node, index);
        at[turn] = child;
        result = this.afterPlay(
          move.type,
          move.power,
          turn,
          first,
          child.cards === 0,
          lower,
          upper,
        );
        at[turn] = node;
      }
      if (ours ? result > score : result < score) {
        score = result;
        choice = index;
        if (ours) lower = Math.max(lower, score);
        else upper = Math.min(upper, score);
      }
      return lower >= upper;
    };

    this.tryAll(
      attempt,
      hint,
      turn * 1024 + code,
      type,
      holder,
      turn,
      from,
      to,
      bombFrom,
      node,
    );
    if (this.visited > this.limit) return 0;
    // 往下搜时这一格可能已被别的局面占用，需重新核对。
    let atLeast = -3;
    let atMost = 3;
    if (table[slot] === a && table[slot + 1] === b && table[slot + 2] === c) {
      atLeast = lowIn(table[slot + 3]);
      atMost = highIn(table[slot + 3]);
    } else {
      table[slot] = a;
      table[slot + 1] = b;
      table[slot + 2] = c;
    }
    if (score > alpha) atLeast = Math.max(atLeast, score);
    if (score < beta) atMost = Math.min(atMost, score);
    table[slot + 3] = pack(choice, atLeast, atMost);
    return score;
  }

  /**
   * 依次尝试各种出法，直到已经足够好。先后顺序只影响速度：
   * 上次的最佳 → 对同样的牌最近奏效过的 → 能走完的 → 其余；
   * 对手持牌时先试炸弹和大牌、最后才过牌，队友持牌时先过牌。
   */
  private tryAll(
    attempt: (index: number) => boolean,
    hint: number,
    reply: number,
    type: number,
    holder: number,
    turn: number,
    from: number,
    to: number,
    bombFrom: number,
    node: HandNode,
  ): void {
    const { replies } = this;
    const moves = node.moves!;
    const list = this.graphs[turn].moves;
    /** 同类型的出法到此为止，其后是炸弹。 */
    const same = type >= 0 && type < BOMB ? node.start[type + 1] : bombFrom;
    const works = (index: number): boolean => {
      if (!attempt(index)) return false;
      if (index !== PASS) replies[reply] = moves[index];
      return true;
    };
    if (hint !== UNKNOWN && works(hint)) return;
    let tried = replies[reply] < 0 ? UNKNOWN : moves.indexOf(replies[reply]);
    if (tried < 0 || !((tried >= from && tried < same) || tried >= bombFrom))
      tried = UNKNOWN;
    if (tried !== UNKNOWN && tried !== hint && works(tried)) return;
    let finish = UNKNOWN;
    for (let index = to - 1; index >= from; index -= 1) {
      if (index < bombFrom && index >= same) continue;
      if (list[moves[index]].size !== node.cards) continue;
      finish = index;
      if (index !== hint && index !== tried && works(index)) return;
      break;
    }
    const fresh = (index: number) =>
      index !== hint && index !== tried && index !== finish;
    const thin = this.thin && node.cards > SMALL_HAND;
    if (type < 0) {
      // 领牌：牌多的先出，炸弹最后。
      for (const kind of LEAD_ORDER) {
        const begin = node.start[kind];
        const end = node.start[kind + 1];
        for (let index = begin; index < end; index += 1) {
          if (thin && index > begin && index < end - 1) continue;
          if (fresh(index) && works(index)) return;
        }
      }
      return;
    }
    const friendly = holder === (turn ^ 2);
    if (friendly && hint !== PASS && works(PASS)) return;
    if (!friendly)
      for (let index = bombFrom; index < to; index += 1)
        if (fresh(index) && works(index)) return;
    for (let index = same - 1; index >= from; index -= 1) {
      if (thin && index > from && index < same - 1) continue;
      if (fresh(index) && works(index)) return;
    }
    if (friendly)
      for (let index = bombFrom; index < to; index += 1)
        if (fresh(index) && works(index)) return;
    if (!friendly && hint !== PASS) attempt(PASS);
  }

  /** seat 刚出完一手：判断名次是否已定，否则轮到下一家。 */
  private afterPlay(
    type: number,
    power: number,
    seat: number,
    first: number,
    finished: boolean,
    alpha: number,
    beta: number,
  ): number {
    const { at } = this;
    if (finished) {
      if (first < 0) {
        first = seat;
        // 头游已定，升级数的正负随之确定。
        if ((seat & 1) === 0 ? beta <= 1 : alpha >= -1)
          return (seat & 1) === 0 ? 1 : -1;
      } else {
        // 头游的队友先走完得 3 级，第三个走完得 2 级，垫底得 1 级。
        const sign = (first & 1) === 0 ? 1 : -1;
        const others =
          (at[1].cards > 0 ? 1 : 0) +
          (at[3].cards > 0 ? 1 : 0) +
          (at[0].cards > 0 ? 1 : 0) +
          (at[2].cards > 0 ? 1 : 0);
        if (seat === (first ^ 2)) return others === 2 ? 3 * sign : 2 * sign;
        if (others === 1) return sign;
      }
    }
    let turn = seat;
    do turn = (turn + 1) & 3;
    while (at[turn].cards === 0);
    return this.search(type, power, seat, turn, first, alpha, beta);
  }

  /** 一轮结束后由谁领牌：持牌人；他已走完则由队友接风，队友也走完则顺延。 */
  private leaderAfter(holder: number): number {
    const { at } = this;
    if (at[holder].cards > 0) return holder;
    let turn = holder ^ 2;
    while (at[turn].cards === 0) turn = (turn + 1) & 3;
    return turn;
  }
}

/** 三带二、顺子、钢板、连对、三张、对子、单张、炸弹。 */
const LEAD_ORDER = [3, 6, 5, 4, 2, 1, 0, 7];

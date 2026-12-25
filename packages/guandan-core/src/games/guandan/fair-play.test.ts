// Shared Guandan core test.
/**
 * 独立裁判：防止“抽老千”。
 *
 * 裁判自己记账、自己判牌型和大小、自己推算轮次，依据是 docs/resolved-rules.md，
 * 不调用 patterns / comparison / turns 里的任何判定函数。否则规则代码出错时，
 * 测试会和它一起错。每局走的是单机界面使用的同一组入口。
 *
 * 大批量核对：`FAIR_PLAY_ROUNDS=400 FAIR_PLAY_SEED=1000`。
 */
import { afterEach, expect, test } from "vitest";
import type { Seat } from "../../platform/types";
import {
  dealFourPlayers,
  generateDeck,
  shuffleDeck,
} from "../../platform/deck";
import {
  chooseTableBotAction,
  chooseTableHintAction,
  type TableGame,
} from "./table-controller";
import {
  applyTableSessionAction,
  createTableSession,
  getSouthReturnChoices,
  getSouthTributeChoices,
  matchWinner,
  prepareNextTableSession,
  restoreTableSession,
  serializeTableSession,
  submitSouthReturn,
  submitSouthTribute,
  type TableSession,
} from "./table-session";
import type { TurnAction } from "./turns";

type Face = { readonly rank: string; readonly suit: string };
type Play = Extract<TurnAction, { readonly type: "play" }>;
type Hands = Record<Seat, string[]>;

/** 出牌顺序：南 → 东 → 北 → 西。 */
const ORDER: readonly Seat[] = ["south", "east", "north", "west"];
const NATURAL = "2 3 4 5 6 7 8 9 10 J Q K A".split(" ");
const SUITS = ["spades", "hearts", "diamonds", "clubs"];
const natural = (rank: string) => NATURAL.indexOf(rank) + 2;
const partnerOf = (seat: Seat) => ORDER[(ORDER.indexOf(seat) + 2) % 4];

/** 牌面直接从实体牌编号读出，不信任游戏给的牌面。 */
function faceOf(cardId: string): Face {
  const match =
    /^deck-[12]-(?:(spades|hearts|diamonds|clubs)-(10|[2-9JQKA])|(joker)-(small-joker|big-joker))$/u.exec(
      cardId,
    );
  if (!match) throw new Error(`不认识的牌 ${cardId}`);
  return { suit: match[1] ?? match[3], rank: match[2] ?? match[4] };
}

function singleValue(rank: string, level: string): number {
  if (rank === "big-joker") return 17;
  if (rank === "small-joker") return 16;
  return rank === level ? 15 : natural(rank);
}

/** 连续牌的最大点；A 可以当 1。不连续返回 undefined。 */
function runTop(ranks: readonly string[]): number | undefined {
  if (ranks.some((rank) => !NATURAL.includes(rank))) return undefined;
  for (const aceLow of [true, false]) {
    const values = ranks
      .map((rank) => (rank === "A" && aceLow ? 1 : natural(rank)))
      .sort((left, right) => left - right);
    if (
      values.every(
        (value, index) => index === 0 || value === values[index - 1] + 1,
      )
    )
      return values.at(-1);
  }
  return undefined;
}

/** 按声明的配法摊开后，判断是不是所声明的牌型；返回大小。不是则返回 undefined。 */
function strengthAs(
  type: string,
  faces: readonly Face[],
  level: string,
): number | undefined {
  const byRank = new Map<string, number>();
  for (const { rank } of faces) byRank.set(rank, (byRank.get(rank) ?? 0) + 1);
  const ranks = [...byRank.keys()];
  const shape = [...byRank.values()].sort((a, b) => a - b).join("+");
  const sameSuit = faces.every((face) => face.suit === faces[0].suit);
  switch (type) {
    case "single":
      return shape === "1" ? singleValue(ranks[0], level) : undefined;
    case "pair":
      return shape === "2" ? singleValue(ranks[0], level) : undefined;
    case "triple":
      return shape === "3" ? singleValue(ranks[0], level) : undefined;
    case "three-with-pair":
      return shape === "2+3"
        ? singleValue(
            ranks.find((rank) => byRank.get(rank) === 3)!,
            level,
          )
        : undefined;
    case "three-consecutive-pairs":
      return shape === "2+2+2" ? runTop(ranks) : undefined;
    case "steel-plate":
      return shape === "3+3" ? runTop(ranks) : undefined;
    case "straight":
      return shape === "1+1+1+1+1" && !sameSuit ? runTop(ranks) : undefined;
    case "straight-flush":
      return shape === "1+1+1+1+1" && sameSuit ? runTop(ranks) : undefined;
    case "normal-bomb":
      return ranks.length === 1 &&
        NATURAL.includes(ranks[0]) &&
        faces.length >= 4 &&
        faces.length <= 10
        ? singleValue(ranks[0], level)
        : undefined;
    case "four-jokers":
      return faces.length === 4 && faces.every((face) => face.suit === "joker")
        ? 1
        : undefined;
    default:
      return undefined;
  }
}

/** 炸弹层级；0 表示普通牌型。 */
function bombTier(type: string, size: number): number {
  if (type === "four-jokers") return 100;
  if (type === "straight-flush") return 5.5;
  return type === "normal-bomb" ? size : 0;
}

type Judged = { type: string; size: number; strength: number };

function beats(next: Judged, current: Judged): boolean {
  const nextTier = bombTier(next.type, next.size);
  const currentTier = bombTier(current.type, current.size);
  if (nextTier !== currentTier) return nextTier > currentTier;
  return (
    next.type === current.type &&
    next.size === current.size &&
    next.strength > current.strength
  );
}

/** 判一手牌；只有红桃级牌能当别的牌用。 */
function judge(play: Play, level: string): Judged {
  const { type, wildcardAs, cardIds } = play.interpretation;
  expect([...cardIds].sort()).toEqual([...play.cardIds].sort());
  const faces = play.cardIds.map((cardId) => {
    const printed = faceOf(cardId);
    const used = wildcardAs[cardId];
    if (!used) return printed;
    if (printed.suit !== "hearts" || printed.rank !== level)
      throw new Error(
        `${cardId} 不是逢人配，却被当成 ${used.suit} ${used.rank}`,
      );
    expect(NATURAL).toContain(used.rank);
    expect(SUITS).toContain(used.suit);
    return used;
  });
  for (const cardId of Object.keys(wildcardAs))
    expect(play.cardIds).toContain(cardId);
  const strength = strengthAs(type, faces, level);
  if (strength === undefined)
    throw new Error(`${play.cardIds.join(" ")} 不能算 ${type}`);
  return { type, size: faces.length, strength };
}

/** 一局牌的独立账本。 */
class Referee {
  readonly hands: Hands;
  private readonly finished: Seat[] = [];
  private highest: (Judged & { seat: Seat }) | undefined;
  private readonly passed = new Set<Seat>();
  private expected: readonly Seat[];
  private over = false;

  constructor(
    hands: Hands,
    leader: Seat,
    private readonly level: string,
  ) {
    this.hands = hands;
    this.expected = [leader];
  }

  private following(seat: Seat): Seat {
    for (let step = 1; step < 4; step += 1) {
      const next = ORDER[(ORDER.indexOf(seat) + step) % 4];
      if (!this.finished.includes(next)) return next;
    }
    return seat;
  }

  record(action: TurnAction): void {
    const { actor } = action;
    expect(this.over, "本局已结束，不能再出牌").toBe(false);
    expect(this.expected, "没轮到他").toContain(actor);
    if (action.type === "pass") {
      if (!this.highest) throw new Error("领出时不能过牌");
      this.passed.add(actor);
      const { seat: winner } = this.highest;
      const waiting = ORDER.filter(
        (seat) =>
          seat !== winner &&
          !this.finished.includes(seat) &&
          !this.passed.has(seat),
      );
      if (waiting.length > 0) {
        this.expected = [this.following(actor)];
        return;
      }
      // 都不要：赢家领出；赢家已走完则对家接风。
      const partner = partnerOf(winner);
      this.expected = !this.finished.includes(winner)
        ? [winner]
        : !this.finished.includes(partner)
          ? [partner]
          : ORDER.filter((seat) => !this.finished.includes(seat));
      this.highest = undefined;
      this.passed.clear();
      return;
    }
    // 核心：每张牌此刻都在他手里，且没有一张用两次。
    expect(new Set(action.cardIds).size).toBe(action.cardIds.length);
    for (const cardId of action.cardIds) {
      const index = this.hands[actor].indexOf(cardId);
      if (index < 0) throw new Error(`${actor} 打出了手里没有的 ${cardId}`);
      this.hands[actor].splice(index, 1);
    }
    const judged = judge(action, this.level);
    if (this.highest && !beats(judged, this.highest))
      throw new Error(
        `${JSON.stringify(judged)} 压不过 ${JSON.stringify(this.highest)}`,
      );
    this.highest = { ...judged, seat: actor };
    this.passed.clear();
    if (this.hands[actor].length === 0) this.finished.push(actor);
    // 对方两家都出完就是双下，不再比后两名；否则打到第三家出完。
    const [head, second] = this.finished;
    this.over =
      this.finished.length === 3 ||
      (second !== undefined && second === partnerOf(head));
    this.expected = [this.following(actor)];
  }

  /** 四家手牌必须与账本一张不差；包括没出牌的人。 */
  expectSameHands(game: TableGame): void {
    for (const seat of ORDER)
      expect([...game.state.hands[seat]].sort(), `${seat} 的手牌变了`).toEqual(
        [...this.hands[seat]].sort(),
      );
  }

  expectResult(game: TableGame): void {
    expect(this.over).toBe(true);
    expect(game.state.finished).toEqual(
      this.finished.length === 2
        ? this.finished
        : [
            ...this.finished,
            ORDER.find((seat) => !this.finished.includes(seat)),
          ],
    );
  }
}

const copyHands = (hands: TableGame["state"]["hands"]): Hands => ({
  south: [...hands.south],
  east: [...hands.east],
  north: [...hands.north],
  west: [...hands.west],
});

/** 按本局种子重新发一次牌：贡牌之前每个人应有的手牌。 */
function dealtHands(session: TableSession): Hands {
  const deal = dealFourPlayers(
    shuffleDeck(
      generateDeck({ deckCount: 2, includeJokers: true }),
      session.match.roundSeed,
    ),
  );
  return {
    south: deal.south.map((card) => card.id),
    east: deal.east.map((card) => card.id),
    north: deal.north.map((card) => card.id),
    west: deal.west.map((card) => card.id),
  };
}

/** 发的牌加上公开的贡牌记录，应正好等于开打时的手牌。 */
function expectHonestDeal(session: TableSession): void {
  const expected = dealtHands(session);
  const move = (cardId: string, from: Seat, to: Seat) => {
    const index = expected[from].indexOf(cardId);
    if (index < 0) throw new Error(`${from} 交出了手里没有的 ${cardId}`);
    expected[from].splice(index, 1);
    expected[to].push(cardId);
  };
  for (const { from, to, cardId } of session.match.tributePlan.obligations)
    move(cardId, from, to);
  for (const { from, to, cardId } of session.match.submittedReturns)
    move(cardId, from, to);
  const all = ORDER.flatMap((seat) => {
    const actual = [...session.game.state.hands[seat]].sort();
    expect(actual, `${seat} 开局手牌`).toEqual([...expected[seat]].sort());
    expect(actual).toHaveLength(27);
    return actual;
  });
  expect(new Set(all).size).toBe(108);
  // 每种牌面恰好两张。
  const faces = new Map<string, number>();
  for (const cardId of all) {
    const { suit, rank } = faceOf(cardId);
    faces.set(`${suit}-${rank}`, (faces.get(`${suit}-${rank}`) ?? 0) + 1);
    // 界面显示的牌面必须就是编号写的牌面。
    expect(session.game.cardsById.get(cardId)).toMatchObject({ suit, rank });
  }
  expect(faces.size).toBe(54);
  expect([...faces.values()].every((count) => count === 2)).toBe(true);
}

const teamName = (seat: Seat) =>
  seat === "south" || seat === "north" ? "northSouth" : "eastWest";

/** 打本方的 A，自己人头游、对家不是末游，才算赢下整场。 */
function expectedMatchWinner(session: TableSession) {
  const [head, , , last] = session.game.state.finished;
  const owner = session.match.previousFinish?.[0];
  return session.match.levelRank === "A" &&
    owner !== undefined &&
    teamName(owner) === teamName(head) &&
    last !== partnerOf(head)
    ? teamName(head)
    : undefined;
}

/** 升级、进贡、还贡、抗贡和先手，按规则文字另算一遍。 */
function expectSettlement(
  before: TableSession,
  after: TableSession,
): "anti" | "single" | "double" {
  const finish = before.game.state.finished;
  const [head, second, third, last] = finish;
  const partner = partnerOf(head);
  const team = teamName(head);
  const other = team === "northSouth" ? "eastWest" : "northSouth";
  const steps = second === partner ? 3 : third === partner ? 2 : 1;
  const level =
    NATURAL[
      Math.min(
        NATURAL.indexOf(before.match.levels[team]) + steps,
        NATURAL.length - 1,
      )
    ];
  expect(after.match.levels[team]).toBe(level);
  expect(after.match.levels[other]).toBe(before.match.levels[other]);
  expect(after.match.levelRank).toBe(level);

  const hands = dealtHands(after);
  // 双下的两位输家，头游的下家在前。
  const givers =
    second === partner
      ? [1, 3].map((step) => ORDER[(ORDER.indexOf(head) + step) % 4])
      : [last];
  const { obligations, antiTribute } = after.match.tributePlan;
  const returns = after.match.submittedReturns;
  const leader = after.game.state.current;
  const bigJokers = givers.flatMap((seat) =>
    hands[seat].filter((cardId) => faceOf(cardId).rank === "big-joker"),
  );
  expect(antiTribute).toBe(bigJokers.length === 2);
  if (antiTribute) {
    expect(obligations).toHaveLength(0);
    expect(returns).toHaveLength(0);
    expect(leader).toBe(head);
    return "anti";
  }
  const value = (cardId: string) => singleValue(faceOf(cardId).rank, level);
  const largest = (seat: Seat) =>
    Math.max(
      ...hands[seat]
        .filter((cardId) => {
          const { rank, suit } = faceOf(cardId);
          return !(rank === level && suit === "hearts");
        })
        .map(value),
    );
  expect(obligations.map((item) => item.from).sort()).toEqual(
    [...givers].sort(),
  );
  for (const { from, cardId } of obligations) {
    expect(hands[from]).toContain(cardId);
    expect(faceOf(cardId)).not.toEqual({ suit: "hearts", rank: level });
    expect(value(cardId), `${from} 应贡最大的牌`).toBe(largest(from));
  }
  // 还贡：收到贡的人还给进贡者，只能还 2 到 10 的非级牌（ADR-0041 第 5 条）。
  expect(returns.map((item) => `${item.from}>${item.to}`).sort()).toEqual(
    obligations.map((item) => `${item.to}>${item.from}`).sort(),
  );
  for (const { cardId } of returns)
    expect(
      NATURAL.slice(0, 9).filter((rank) => rank !== level),
      `打 ${level} 时还了 ${cardId}`,
    ).toContain(faceOf(cardId).rank);
  if (obligations.length === 1) {
    expect(obligations[0].to).toBe(head);
    expect(leader).toBe(last);
    return "single";
  }
  const toHead = obligations.find((item) => item.to === head)!;
  const toPartner = obligations.find((item) => item.to === partner)!;
  const difference = value(toHead.cardId) - value(toPartner.cardId);
  expect(difference).toBeGreaterThanOrEqual(0);
  if (difference === 0) {
    count.tiedTributes += 1;
    // 一样大：头游的下家贡给头游，并且先出。
    expect(toHead.from).toBe(givers[0]);
  }
  expect(leader).toBe(toHead.from);
  return "double";
}

/** 把其他三家的手牌互相打乱；机器人若没偷看，选择应当不变。 */
function withOtherHandsShuffled(game: TableGame, salt: number): TableGame {
  const self = game.state.current;
  const others = ORDER.filter((seat) => seat !== self);
  const pool = others.flatMap((seat) => game.state.hands[seat]).sort();
  let state = salt + 1;
  for (let index = pool.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    const other = state % (index + 1);
    [pool[index], pool[other]] = [pool[other], pool[index]];
  }
  const hands = copyHands(game.state.hands);
  for (const seat of others)
    hands[seat] = pool.splice(0, game.state.hands[seat].length);
  return { ...game, state: { ...game.state, hands } };
}

function finishSouthTribute(session: TableSession): TableSession {
  let current = session;
  for (let step = 0; step < 2; step += 1) {
    const tribute = getSouthTributeChoices(current)[0];
    const returned = getSouthReturnChoices(current)[0];
    if (tribute) current = submitSouthTribute(current, tribute);
    else if (returned) current = submitSouthReturn(current, returned);
  }
  expect(current.match.tributePhase).toBe("ready");
  return current;
}

const environment = (
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env;
const ROUNDS = Number(environment?.FAIR_PLAY_ROUNDS ?? 48);
const FIRST_SEED = Number(environment?.FAIR_PLAY_SEED ?? 1);
const ROUNDS_PER_MATCH = 16;
const MATCH_SEEDS = Array.from(
  { length: Math.ceil(ROUNDS / ROUNDS_PER_MATCH) },
  (_, index) => FIRST_SEED + index,
);

const count = {
  rounds: 0,
  matchesWon: 0,
  plays: 0,
  passes: 0,
  settlements: { anti: 0, single: 0, double: 0 },
  tiedTributes: 0,
  lateBotPlays: 0,
  lateBotBombs: 0,
  lateBotStraightFlushes: 0,
  lateBotStraightFlushesWithWildcard: 0,
  roundsWithLateBotBomb: 0,
  roundsWithLateBotStraightFlush: 0,
  peekChecks: 0,
};
const levels = new Set<string>();

/** 打完一局，每一手都由裁判核对。 */
function playRound(start: TableSession, label: string): TableSession {
  let session = start;
  expectHonestDeal(session);
  levels.add(session.match.levelRank);
  const referee = new Referee(
    copyHands(session.game.state.hands),
    session.game.state.current,
    session.match.levelRank,
  );
  let lateBomb = false;
  let lateFlush = false;
  for (let step = 0; !session.game.state.completed; step += 1) {
    const { game } = session;
    const actor = game.state.current;
    const where = `${label}第 ${step + 1} 手 ${actor}`;
    const action =
      actor === "south"
        ? chooseTableHintAction(game)
        : chooseTableBotAction(game);
    if (!action || step > 400) throw new Error(`${where} 卡住`);
    if (actor !== "south" && step % 5 === 0) {
      expect(
        chooseTableBotAction(withOtherHandsShuffled(game, step)),
        `${where} 的选择受别人手牌影响`,
      ).toEqual(action);
      count.peekChecks += 1;
    }
    const heldBefore = game.state.hands[actor].length;
    const result = applyTableSessionAction(session, action);
    if (!result.ok) throw new Error(`${where} 被拒：${result.code}`);
    session = result.session;
    try {
      referee.record(action);
      referee.expectSameHands(session.game);
    } catch (error) {
      throw new Error(`${where}：${(error as Error).message}`);
    }
    if (action.type === "pass") {
      count.passes += 1;
      continue;
    }
    count.plays += 1;
    if (actor === "south" || heldBefore > 8) continue;
    const { type, wildcardAs } = action.interpretation;
    count.lateBotPlays += 1;
    if (bombTier(type, action.cardIds.length) === 0) continue;
    count.lateBotBombs += 1;
    lateBomb = true;
    if (type !== "straight-flush") continue;
    count.lateBotStraightFlushes += 1;
    lateFlush = true;
    if (Object.keys(wildcardAs).length > 0)
      count.lateBotStraightFlushesWithWildcard += 1;
  }
  referee.expectResult(session.game);
  count.rounds += 1;
  if (lateBomb) count.roundsWithLateBotBomb += 1;
  if (lateFlush) count.roundsWithLateBotStraightFlush += 1;
  return session;
}

// 每场之间让出一次执行权，大批量运行时测试工具才能及时收到进度。
afterEach(() => new Promise((resolve) => setTimeout(resolve, 0)));

test.each(MATCH_SEEDS)(
  "独立裁判核对整场比赛（种子 %i）：没有换牌、没有偷看，出牌、贡牌和升级都合规则",
  async (seed) => {
    let session = createTableSession(seed);
    for (let round = 1; round <= ROUNDS_PER_MATCH; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const finished = playRound(session, `种子 ${seed} 第 ${round} 局`);
      // 存档再读档，手牌也不能变。
      expect(
        restoreTableSession(serializeTableSession(finished)).game.state.hands,
      ).toEqual(finished.game.state.hands);
      const winner = expectedMatchWinner(finished);
      expect(matchWinner(finished), `种子 ${seed} 第 ${round} 局`).toBe(winner);
      if (winner) {
        expect(() => prepareNextTableSession(finished)).toThrow(
          "match is over",
        );
        count.matchesWon += 1;
        return;
      }
      session = finishSouthTribute(prepareNextTableSession(finished));
      count.settlements[expectSettlement(finished, session)] += 1;
    }
  },
  180_000,
);

test("上面的对局覆盖了三种贡牌结果，并做过足够多的“换掉别人手牌”检查", () => {
  if (environment?.FAIR_PLAY_ROUNDS)
    console.info(
      `FAIR_PLAY ${JSON.stringify({ ...count, levels: [...levels] })}`,
    );
  expect(count.settlements.single).toBeGreaterThan(0);
  expect(count.settlements.double).toBeGreaterThan(0);
  expect(count.settlements.anti).toBeGreaterThan(0);
  expect(count.peekChecks).toBeGreaterThan(100);
});

test("裁判本身有效：换牌、重复用牌、冒充牌型、压不过硬压都会被抓住", () => {
  const card = (suit: string, rank: string, deck = 1) =>
    `deck-${deck}-${suit}-${rank}`;
  const run = ["5", "6", "7", "8", "9"].map((rank) => card("spades", rank));
  const wild = card("hearts", "2");
  const other = card("clubs", "9");
  const referee = () =>
    new Referee(
      {
        south: [...run, wild, other, card("hearts", "3")],
        east: [card("clubs", "4"), card("clubs", "K")],
        north: [card("clubs", "J")],
        west: [card("clubs", "Q")],
      },
      "south",
      "2",
    );
  const play = (
    actor: Seat,
    type: Play["interpretation"]["type"],
    cardIds: readonly string[],
    wildcardAs: Play["interpretation"]["wildcardAs"] = {},
  ): Play => ({
    type: "play",
    actor,
    cardIds,
    interpretation: { type, cardIds, wildcardAs, comparisonKey: [] },
  });
  // 正当的同花顺，以及用逢人配补一张的同花顺。
  referee().record(play("south", "straight-flush", run));
  const patched = [...run.slice(0, 4), wild];
  referee().record(
    play("south", "straight-flush", patched, {
      [wild]: { rank: "9", suit: "spades" },
    }),
  );
  // 手里没有的牌（换牌）。
  expect(() =>
    referee().record(
      play("south", "straight-flush", [
        ...run.slice(0, 4),
        card("spades", "9", 2),
      ]),
    ),
  ).toThrow("手里没有");
  // 同一张用两次。
  expect(() =>
    referee().record(play("south", "pair", [other, other])),
  ).toThrow();
  // 梅花 9 冒充黑桃 9。
  expect(() =>
    referee().record(
      play("south", "straight-flush", [...run.slice(0, 4), other]),
    ),
  ).toThrow("不能算");
  expect(() =>
    referee().record(
      play("south", "straight-flush", [...run.slice(0, 4), other], {
        [other]: { rank: "9", suit: "spades" },
      }),
    ),
  ).toThrow("不是逢人配");
  // 小牌压大牌；没轮到就出。
  const smaller = referee();
  smaller.record(play("south", "single", [other]));
  expect(() =>
    smaller.record(play("east", "single", [card("clubs", "4")])),
  ).toThrow("压不过");
  expect(() =>
    referee().record(play("north", "single", [card("clubs", "J")])),
  ).toThrow();
  // 别人的手牌被悄悄换掉。
  const watching = referee();
  const swapped = copyHands(watching.hands);
  swapped.west = [card("spades", "A")];
  expect(() =>
    watching.expectSameHands({ state: { hands: swapped } } as TableGame),
  ).toThrow("west 的手牌变了");
});

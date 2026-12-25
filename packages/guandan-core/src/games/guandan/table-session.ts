// Shared Guandan core source.
import {
  EVENT_SCHEMA_VERSION,
  appendEvent,
  createEventStream,
  createSnapshot,
  replayEvents,
  type EventStream,
  type Snapshot,
} from "../../platform/event-store";
import type { Event } from "../../platform/types";
import { GUANDAN_CORE_RULES_VERSION } from "../../metadata";
import {
  deriveSecureSeed,
  parseSecureSeed,
  type SecureSeed,
} from "../../platform/secure-seed";
import {
  createTableGame,
  formatCard,
  submitTableAction,
  type TableGame,
} from "./table-controller";
import {
  createTributePlan,
  levelForLeader,
  levelsAfterRound,
  winnerAfterRound,
  type MatchLevels,
  type MatchTeam,
  type TributeObligation,
  type TributePlan,
} from "./match";
import {
  applyTributeExchange,
  canReturnTributeCard,
  isRequiredTributeCard,
  type TributeReturn,
} from "./tribute";
import {
  DEFAULT_TABLE_STRATEGY,
  TABLE_STRATEGIES,
  type TableStrategyId,
} from "./table-strategies";
import { projectPublicActions } from "./public-action-projection";
import type { TurnAction, TurnResult, TurnState } from "./turns";
import type { StrategyMatchContext } from "./bot-view";

export const TABLE_RULES_VERSION = GUANDAN_CORE_RULES_VERSION;
export const TABLE_SAVE_SCHEMA_VERSION = 4;
export type TableSeed = number | SecureSeed;

/** 由真人控制的座位；单机只有一个，多人房间可有一到四个。 */
export type HumanSeats =
  | import("../../platform/types").Seat
  | readonly import("../../platform/types").Seat[];

function isHumanSeat(
  humanSeats: HumanSeats,
  seat: import("../../platform/types").Seat,
): boolean {
  return typeof humanSeats === "string"
    ? humanSeats === seat
    : humanSeats.includes(seat);
}

export type TributePhase = "ready" | "awaiting-tribute" | "awaiting-return";

/** Serializable, public match facts that span individual tables. */
export interface MatchSessionState {
  readonly roundNumber: number;
  readonly roundSeed: TableSeed;
  readonly levels: MatchLevels;
  readonly leader: import("../../platform/types").Seat;
  readonly levelRank: MatchLevels[keyof MatchLevels];
  readonly currentFinish?: readonly import("../../platform/types").Seat[];
  readonly previousFinish?: readonly import("../../platform/types").Seat[];
  readonly tributePlan: TributePlan;
  readonly tributePhase: TributePhase;
  /** 已确认交出的贡牌；机器人会自动填入，南家由界面提交。 */
  readonly submittedTributes: readonly string[];
  /** 已确认的还贡；机器人会自动填入，南家由界面提交。 */
  readonly submittedReturns: readonly TributeReturn[];
}

type TableActionEvent = Event<{ readonly action: TurnAction }>;
type RoundStartedEvent = Event<{ readonly match: MatchSessionState }>;
type TributeProgressEvent = Event<{ readonly match: MatchSessionState }>;
type TributeResolvedEvent = Event<{
  readonly match: MatchSessionState;
  readonly hands: Readonly<
    Record<import("../../platform/types").Seat, readonly string[]>
  >;
}>;
type TableSessionEvent =
  | TableActionEvent
  | RoundStartedEvent
  | TributeProgressEvent
  | TributeResolvedEvent;

interface TableSnapshotState {
  readonly state: TurnState;
  readonly publicEvents: readonly TableActionEvent[];
  readonly match: MatchSessionState;
}

export interface TableSession {
  readonly seed: TableSeed;
  readonly game: TableGame;
  readonly match: MatchSessionState;
  readonly stream: EventStream<TableSessionEvent>;
  readonly snapshot: Snapshot<TableSnapshotState>;
  /** 仅真人 UI 偏好，刻意不写入游戏状态、事件或快照。 */
  readonly humanDisplayOrder?: readonly string[];
}

export interface TableSave {
  readonly saveSchemaVersion: typeof TABLE_SAVE_SCHEMA_VERSION;
  readonly seed: TableSeed;
  readonly stream: EventStream<TableSessionEvent>;
  readonly snapshot: Snapshot<TableSnapshotState>;
  readonly humanDisplayOrder?: readonly string[];
}

export interface LegacyTableSave {
  readonly saveSchemaVersion: number;
  readonly seed: number;
  readonly stream: EventStream<TableActionEvent>;
  readonly snapshot: Snapshot<TableSnapshotState>;
}

export type RestorableTableSave = TableSave | LegacyTableSave;

export class TableSaveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TableSaveError";
  }
}

function noTributePlan(): TributePlan {
  return { kind: "none", antiTribute: false, proof: [], obligations: [] };
}

function initialMatch(
  seed: TableSeed,
  leader: import("../../platform/types").Seat = "south",
): MatchSessionState {
  return {
    roundNumber: 1,
    roundSeed: seed,
    levels: { northSouth: "2", eastWest: "2" },
    leader,
    levelRank: "2",
    tributePlan: noTributePlan(),
    tributePhase: "ready",
    submittedTributes: [],
    submittedReturns: [],
  };
}

function strategyMatchContext(match: MatchSessionState): StrategyMatchContext {
  return {
    roundNumber: match.roundNumber,
    teamLevels: { ...match.levels },
    aStageTeams: (
      Object.entries(match.levels) as Array<
        ["northSouth" | "eastWest", MatchSessionState["levelRank"]]
      >
    )
      .filter(([, level]) => level === "A")
      .map(([team]) => team),
    tribute: {
      phase: match.tributePhase,
      kind: match.tributePlan.kind,
      antiTribute: match.tributePlan.antiTribute,
    },
    firstLeadSource:
      match.roundNumber === 1
        ? "initial-south"
        : match.tributePlan.antiTribute
          ? "anti-tribute"
          : match.tributePlan.kind === "none"
            ? "round-leader"
            : "tribute",
  };
}

function snapshotState(
  session: Pick<TableSession, "game" | "match">,
): TableSnapshotState {
  return {
    state: session.game.state,
    publicEvents: session.game.publicEvents as readonly TableActionEvent[],
    match: session.match,
  };
}

function eventFor(sequence: number, action: TurnAction): TableActionEvent {
  return {
    sequence,
    type: "action.applied",
    actorId: action.actor,
    payload: { action },
  };
}

interface ReplayState {
  readonly game: TableGame;
  readonly match: MatchSessionState;
}

function applyEvent(state: ReplayState, event: TableSessionEvent): ReplayState {
  if (event.type === "round.started" && "match" in event.payload) {
    const match = event.payload.match;
    return {
      match,
      game: createTableGame(match.roundSeed, {
        levelRank: match.levelRank,
        leader: match.leader,
      }),
    };
  }
  if (event.type === "tribute.progressed" && "match" in event.payload)
    return { ...state, match: event.payload.match };
  if (
    event.type === "tribute.resolved" &&
    "match" in event.payload &&
    "hands" in event.payload
  )
    return {
      match: event.payload.match,
      game: {
        ...state.game,
        levelRank: event.payload.match.levelRank,
        state: {
          ...state.game.state,
          hands: event.payload.hands,
          leader: event.payload.match.leader,
          current: event.payload.match.leader,
        },
      },
    };
  if (event.type !== "action.applied" || !("action" in event.payload))
    throw new TableSaveError(`unsupported event: ${event.type}`);
  const result = submitTableAction(state.game, event.payload.action);
  if (!result.ok)
    throw new TableSaveError(`stored action is invalid: ${result.code}`);
  return {
    game: {
      ...state.game,
      state: result.state,
      publicEvents: [...state.game.publicEvents, event],
    },
    match: result.state.completed
      ? { ...state.match, currentFinish: [...result.state.finished] }
      : state.match,
  };
}

function assertCompatible(save: RestorableTableSave): void {
  if (save.saveSchemaVersion !== TABLE_SAVE_SCHEMA_VERSION)
    throw new TableSaveError("legacy single-round saves cannot be restored");
  if (typeof save.seed === "string") {
    try {
      parseSecureSeed(save.seed);
    } catch {
      throw new TableSaveError("save seed must be a valid secure seed");
    }
  } else if (!Number.isInteger(save.seed)) {
    throw new TableSaveError(
      "save seed must be a legacy number or secure seed",
    );
  }
  if (
    save.stream.schemaVersion !== EVENT_SCHEMA_VERSION ||
    save.snapshot.schemaVersion !== EVENT_SCHEMA_VERSION
  ) {
    throw new TableSaveError("unsupported event schema");
  }
  if (
    save.stream.rulesVersion !== TABLE_RULES_VERSION ||
    save.snapshot.rulesVersion !== TABLE_RULES_VERSION
  ) {
    throw new TableSaveError(
      "rules version mismatch; migration is not available",
    );
  }
  if (save.snapshot.eventSequence !== save.stream.events.length - 1) {
    throw new TableSaveError(
      "snapshot must cover the complete P1 event stream",
    );
  }
}

function createSessionFromGame(
  seed: TableSeed,
  game: TableGame,
  match: MatchSessionState,
  stream: EventStream<TableSessionEvent>,
  humanDisplayOrder?: readonly string[],
): TableSession {
  const contextualGame: TableGame = {
    ...game,
    strategyMatchContext: strategyMatchContext(match),
  };
  const session = {
    seed,
    game: contextualGame,
    match,
    stream,
    snapshot: undefined as unknown as Snapshot<TableSnapshotState>,
    humanDisplayOrder,
  };
  return {
    ...session,
    snapshot: createSnapshot(stream, snapshotState(session)),
  };
}

export function createTableSession(
  seed: TableSeed = 0,
  options: {
    readonly initialLeader?: import("../../platform/types").Seat;
  } = {},
): TableSession {
  const match = initialMatch(seed, options.initialLeader ?? "south");
  const game = createTableGame(seed, {
    levelRank: match.levelRank,
    leader: match.leader,
  });
  return createSessionFromGame(
    seed,
    game,
    match,
    createEventStream<TableSessionEvent>(TABLE_RULES_VERSION),
  );
}

export function applyTableSessionAction(
  session: TableSession,
  action: TurnAction,
): TurnResult & { readonly session: TableSession } {
  const result = submitTableAction(session.game, action);
  if (!result.ok) return { ...result, session };
  const stream = appendEvent(
    session.stream,
    eventFor(session.stream.events.length, action),
  );
  const game = {
    ...session.game,
    state: result.state,
    publicEvents: [...session.game.publicEvents, stream.events.at(-1)!],
  };
  return {
    ok: true,
    state: result.state,
    session: createSessionFromGame(
      session.seed,
      game,
      result.state.completed
        ? { ...session.match, currentFinish: [...result.state.finished] }
        : session.match,
      stream,
      session.humanDisplayOrder,
    ),
  };
}

export function setHumanDisplayOrder(
  session: TableSession,
  humanDisplayOrder: readonly string[],
): TableSession {
  return { ...session, humanDisplayOrder: [...humanDisplayOrder] };
}

/** 整场的胜方；整场还没结束时为空。由已有的等级和名次算出，不另存。 */
export function matchWinner(session: TableSession): MatchTeam | undefined {
  const { levels, previousFinish, currentFinish } = session.match;
  if (!session.game.state.completed || !currentFinish) return undefined;
  return winnerAfterRound(levels, previousFinish?.[0], currentFinish);
}

function assertMatchContinues(session: TableSession): void {
  if (matchWinner(session)) throw new TableSaveError("match is over");
}

function nextRoundSeed(seed: TableSeed, roundNumber: number): TableSeed {
  if (typeof seed !== "number") return deriveSecureSeed(seed, roundNumber);
  return (Math.imul(seed ^ roundNumber, 1_103_515_245) + 12_345) >>> 0;
}

function cardsForHands(game: TableGame) {
  const cards = (seat: import("../../platform/types").Seat) =>
    game.state.hands[seat]
      .map((id) => game.cardsById.get(id))
      .filter(
        (card): card is import("../../platform/types").Card =>
          card !== undefined,
      );
  return {
    east: cards("east"),
    south: cards("south"),
    west: cards("west"),
    north: cards("north"),
  };
}

function gameWithHands(
  game: TableGame,
  hands: Readonly<
    Record<
      import("../../platform/types").Seat,
      readonly import("../../platform/types").Card[]
    >
  >,
  leader = game.state.leader,
  levelRank = game.levelRank,
): TableGame {
  return {
    ...game,
    levelRank,
    state: {
      ...game.state,
      leader,
      current: leader,
      hands: {
        east: hands.east.map((card) => card.id),
        south: hands.south.map((card) => card.id),
        west: hands.west.map((card) => card.id),
        north: hands.north.map((card) => card.id),
      },
    },
  };
}

/** 抗贡时头游先出；否则贡牌最大的输家先出，一样大时已把头游的下家排在第一项。 */
function leaderAfterTribute(
  session: TableSession,
): import("../../platform/types").Seat {
  const { tributePlan, previousFinish, leader } = session.match;
  return tributePlan.obligations[0]?.from ?? previousFinish?.[0] ?? leader;
}

function appendProgress(
  session: TableSession,
  match: MatchSessionState,
): TableSession {
  const stream = appendEvent(session.stream, {
    sequence: session.stream.events.length,
    type: "tribute.progressed",
    payload: { match },
  });
  return createSessionFromGame(
    session.seed,
    session.game,
    match,
    stream,
    session.humanDisplayOrder,
  );
}

/** 机器人还贡：在规则允许的牌里，按所选策略的办法挑一张。 */
function botReturnCard(
  session: TableSession,
  obligation: TributePlan["obligations"][number],
  strategy: TableStrategyId,
): import("../../platform/types").Card | undefined {
  const { levelRank } = session.match;
  const hand = cardsForHands(session.game)[obligation.to];
  const tribute = session.game.cardsById.get(obligation.cardId);
  if (!tribute) throw new TableSaveError("tribute card is missing");
  return TABLE_STRATEGIES[strategy].chooseReturn(
    hand,
    tribute,
    hand.filter((card) => canReturnTributeCard(card, levelRank)),
    levelRank,
  );
}

function advanceAutomatedTribute(
  session: TableSession,
  humanSeats: HumanSeats,
  strategy: TableStrategyId,
): TableSession {
  let match = session.match;
  if (match.tributePhase === "ready") return session;
  const hands = cardsForHands(session.game);
  if (match.tributePhase === "awaiting-tribute") {
    const submittedTributes = [...match.submittedTributes];
    for (const obligation of match.tributePlan.obligations) {
      if (
        !isHumanSeat(humanSeats, obligation.from) &&
        !submittedTributes.includes(obligation.cardId)
      )
        submittedTributes.push(obligation.cardId);
    }
    const allSubmitted = match.tributePlan.obligations.every((item) =>
      submittedTributes.includes(item.cardId),
    );
    match = {
      ...match,
      submittedTributes,
      tributePhase: allSubmitted ? "awaiting-return" : "awaiting-tribute",
    };
  }
  if (match.tributePhase === "awaiting-return") {
    const submittedReturns = [...match.submittedReturns];
    for (const obligation of match.tributePlan.obligations) {
      if (
        isHumanSeat(humanSeats, obligation.to) ||
        submittedReturns.some(
          (item) => item.from === obligation.to && item.to === obligation.from,
        )
      )
        continue;
      const choice = botReturnCard(session, obligation, strategy);
      if (!choice)
        throw new TableSaveError("recipient has no legal return card");
      submittedReturns.push({
        from: obligation.to,
        to: obligation.from,
        cardId: choice.id,
      });
    }
    const allReturned = match.tributePlan.obligations.every((obligation) =>
      submittedReturns.some(
        (item) => item.from === obligation.to && item.to === obligation.from,
      ),
    );
    match = {
      ...match,
      submittedReturns,
      tributePhase: allReturned ? "ready" : "awaiting-return",
    };
  }
  if (match.tributePhase !== "ready") return appendProgress(session, match);
  const exchange = applyTributeExchange(
    match.levelRank,
    match.tributePlan,
    hands,
    match.submittedReturns,
  );
  const leader = leaderAfterTribute({ ...session, match });
  match = { ...match, leader };
  const game = gameWithHands(
    session.game,
    exchange.hands,
    leader,
    match.levelRank,
  );
  const stream = appendEvent(session.stream, {
    sequence: session.stream.events.length,
    type: "tribute.resolved",
    payload: { match, hands: game.state.hands },
  });
  return createSessionFromGame(
    session.seed,
    game,
    match,
    stream,
    session.humanDisplayOrder,
  );
}

const SEAT_NAMES: Readonly<Record<TributeObligation["from"], string>> = {
  south: "南家",
  east: "东家",
  north: "北家",
  west: "西家",
};

/** 一笔贡牌的公开说明：“南家贡大王，西家还♣5”；还没还牌时只有前半句。 */
export function describeTribute(
  session: TableSession,
  { from, to, cardId }: TributeObligation,
): string {
  const face = (id: string) => {
    const card = session.game.cardsById.get(id);
    return card ? formatCard(card) : "牌";
  };
  const returned = session.match.submittedReturns.find(
    (item) => item.from === to && item.to === from,
  );
  return `${SEAT_NAMES[from]}贡${face(cardId)}${
    returned ? `，${SEAT_NAMES[to]}还${face(returned.cardId)}` : ""
  }`;
}

/**
 * 抗贡理由：“南家大王，北家大王”或“西家两个大王”，规则要求公开。
 * 大王可能已经打出，所以手牌里没有时到公开出牌记录里找，保证整局文字不变。
 */
export function describeAntiTribute(session: TableSession): string {
  const { proof } = session.match.tributePlan;
  const played = projectPublicActions(
    session.game.publicEvents,
    session.game.cardsById,
  );
  const holders = proof.map(
    (cardId) =>
      (Object.keys(SEAT_NAMES) as (keyof typeof SEAT_NAMES)[]).find((seat) =>
        session.game.state.hands[seat].includes(cardId),
      ) ??
      played.find(({ cards }) => cards.some(({ id }) => id === cardId))?.actor,
  );
  return [...new Set(holders)]
    .flatMap((seat) => (seat ? [seat] : []))
    .map((seat) => {
      const both = holders.every((holder) => holder === seat);
      return `${SEAT_NAMES[seat]}${both ? "两个" : ""}大王`;
    })
    .join("，");
}

/** 南家需要交贡时返回所有同为最大且非红桃级牌的可选实体牌。 */
export function getSouthTributeChoices(
  session: TableSession,
): readonly string[] {
  return getTributeChoices(session, "south");
}

/** Returns the required tribute cards for the one human-controlled seat. */
export function getTributeChoices(
  session: TableSession,
  seat: import("../../platform/types").Seat,
): readonly string[] {
  if (session.match.tributePhase !== "awaiting-tribute") return [];
  const obligation = session.match.tributePlan.obligations.find(
    (item) => item.from === seat,
  );
  if (
    !obligation ||
    session.match.submittedTributes.includes(obligation.cardId)
  )
    return [];
  return cardsForHands(session.game)
    [seat].filter((card) =>
      isRequiredTributeCard(
        card.id,
        cardsForHands(session.game)[seat],
        session.match.levelRank,
      ),
    )
    .map((card) => card.id);
}

/** 提交南家的手动进贡，随后自动推进所有机器人的交贡和还贡。 */
export function submitSouthTribute(
  session: TableSession,
  cardId: string,
  strategy?: TableStrategyId,
): TableSession {
  return submitTribute(session, "south", cardId, "south", strategy);
}

/**
 * Records one human-controlled seat's tribute, then resolves all bot exchanges.
 * 房间里还有其他真人时必须传入全部真人座位，否则会替他们自动选牌。
 */
export function submitTribute(
  session: TableSession,
  seat: import("../../platform/types").Seat,
  cardId: string,
  humanSeats: HumanSeats = seat,
  strategy: TableStrategyId = DEFAULT_TABLE_STRATEGY,
): TableSession {
  const obligation = session.match.tributePlan.obligations.find(
    (item) => item.from === seat,
  );
  if (!obligation || !getTributeChoices(session, seat).includes(cardId))
    throw new TableSaveError("invalid south tribute card");
  const tributePlan: TributePlan = {
    ...session.match.tributePlan,
    obligations: session.match.tributePlan.obligations.map((item) =>
      item === obligation ? { ...item, cardId } : item,
    ),
  };
  return advanceAutomatedTribute(
    appendProgress(session, {
      ...session.match,
      tributePlan,
      submittedTributes: [...session.match.submittedTributes, cardId],
    }),
    humanSeats,
    strategy,
  );
}

/** 南家收贡后可还的牌；牌面不得大于 10。 */
export function getSouthReturnChoices(
  session: TableSession,
): readonly string[] {
  return getReturnChoices(session, "south");
}

/** Returns legal return cards for the one human-controlled recipient seat. */
export function getReturnChoices(
  session: TableSession,
  seat: import("../../platform/types").Seat,
): readonly string[] {
  if (session.match.tributePhase !== "awaiting-return") return [];
  const obligation = session.match.tributePlan.obligations.find(
    (item) => item.to === seat,
  );
  if (
    !obligation ||
    session.match.submittedReturns.some(
      (item) => item.from === seat && item.to === obligation.from,
    )
  )
    return [];
  return cardsForHands(session.game)
    [seat].filter((card) => canReturnTributeCard(card, session.match.levelRank))
    .map((card) => card.id);
}

/** 提交南家的手动还贡，随后自动推进其余机器人动作并交换实体牌。 */
export function submitSouthReturn(
  session: TableSession,
  cardId: string,
  strategy?: TableStrategyId,
): TableSession {
  return submitReturn(session, "south", cardId, "south", strategy);
}

/** Records one human-controlled seat's return, then resolves all bot exchanges. */
export function submitReturn(
  session: TableSession,
  seat: import("../../platform/types").Seat,
  cardId: string,
  humanSeats: HumanSeats = seat,
  strategy: TableStrategyId = DEFAULT_TABLE_STRATEGY,
): TableSession {
  const obligation = session.match.tributePlan.obligations.find(
    (item) => item.to === seat,
  );
  if (!obligation || !getReturnChoices(session, seat).includes(cardId))
    throw new TableSaveError("invalid south return card");
  return advanceAutomatedTribute(
    appendProgress(session, {
      ...session.match,
      submittedReturns: [
        ...session.match.submittedReturns,
        { from: seat, to: obligation.from, cardId },
      ],
    }),
    humanSeats,
    strategy,
  );
}

/** 当前这一步还没交出贡牌或还贡牌的座位；为空表示可以正常出牌。 */
export function pendingTributeSeats(
  session: TableSession,
): readonly import("../../platform/types").Seat[] {
  return (["south", "east", "north", "west"] as const).filter(
    (seat) =>
      getTributeChoices(session, seat).length > 0 ||
      getReturnChoices(session, seat).length > 0,
  );
}

/** 真人掉线时由机器人代选的贡牌或还贡牌，选法与机器人自己进贡、还贡相同。 */
export function automatedTributeChoice(
  session: TableSession,
  seat: import("../../platform/types").Seat,
  strategy: TableStrategyId = DEFAULT_TABLE_STRATEGY,
):
  { readonly kind: "tribute" | "return"; readonly cardId: string } | undefined {
  if (getTributeChoices(session, seat).length > 0) {
    // 进贡计划里已按规则为每家定好默认的一张，机器人交的就是它。
    const planned = session.match.tributePlan.obligations.find(
      (item) => item.from === seat,
    );
    return planned && { kind: "tribute", cardId: planned.cardId };
  }
  if (getReturnChoices(session, seat).length === 0) return undefined;
  const obligation = session.match.tributePlan.obligations.find(
    (item) => item.to === seat,
  );
  const card = obligation && botReturnCard(session, obligation, strategy);
  return card && { kind: "return", cardId: card.id };
}

/**
 * Creates the next dealt round after a completed table. Tribute transfer is intentionally
 * not performed here; upper layers must resolve the exposed plan before allowing play.
 */
export function prepareNextTableSession(
  session: TableSession,
  humanSeats: HumanSeats = "south",
  strategy: TableStrategyId = DEFAULT_TABLE_STRATEGY,
): TableSession {
  return prepareNextTableSessionWithRoundSeed(
    session,
    nextRoundSeed(session.seed, session.match.roundNumber + 1),
    humanSeats,
    strategy,
  );
}

/**
 * Authority-only next-round entry: the caller supplies a newly generated
 * 256-bit seed. Legacy callers continue to use prepareNextTableSession().
 */
export function prepareNextTableSessionWithSecureSeed(
  session: TableSession,
  roundSeed: SecureSeed,
  humanSeats: HumanSeats = "south",
  strategy: TableStrategyId = DEFAULT_TABLE_STRATEGY,
): TableSession {
  if (roundSeed === session.match.roundSeed)
    throw new TableSaveError("next round must use a new secure seed");
  return prepareNextTableSessionWithRoundSeed(
    session,
    roundSeed,
    humanSeats,
    strategy,
  );
}

function prepareNextTableSessionWithRoundSeed(
  session: TableSession,
  roundSeed: TableSeed,
  humanSeats: HumanSeats,
  strategy: TableStrategyId,
): TableSession {
  const finish = session.match.currentFinish ?? session.game.state.finished;
  if (!session.game.state.completed)
    throw new TableSaveError(
      "cannot prepare next round before the current round completes",
    );
  assertMatchContinues(session);
  const leader = finish[0];
  const levels = levelsAfterRound(session.match.levels, finish);
  const roundNumber = session.match.roundNumber + 1;
  // 级牌取上一局胜方（头游方）升级后的等级，与进贡确定的先手分离。
  const levelRank = levelForLeader(levels, finish[0]);
  const game = createTableGame(roundSeed, { leader, levelRank });
  const tributePlan = createTributePlan(levelRank, finish, cardsForHands(game));
  const match: MatchSessionState = {
    roundNumber,
    roundSeed,
    levels,
    leader,
    levelRank,
    previousFinish: [...finish],
    tributePlan,
    tributePhase: tributePlan.kind === "none" ? "ready" : "awaiting-tribute",
    submittedTributes: [],
    submittedReturns: [],
  };
  const roundEvent: RoundStartedEvent = {
    sequence: session.stream.events.length,
    type: "round.started",
    payload: { match },
  };
  const prepared = createSessionFromGame(
    session.seed,
    game,
    match,
    appendEvent(session.stream, roundEvent),
    undefined,
  );
  return tributePlan.kind === "none"
    ? prepared
    : advanceAutomatedTribute(prepared, humanSeats, strategy);
}

/**
 * Re-deals the current round without changing the result of the prior round.
 * The new hand must produce a new tribute plan, and may therefore produce a new leader.
 */
export function restartCurrentTableSession(
  session: TableSession,
  roundSeed: TableSeed,
  humanSeats: HumanSeats = "south",
  strategy: TableStrategyId = DEFAULT_TABLE_STRATEGY,
): TableSession {
  assertMatchContinues(session);
  const leader = session.match.previousFinish?.[0] ?? "south";
  const game = createTableGame(roundSeed, {
    leader,
    levelRank: session.match.levelRank,
  });
  const tributePlan = session.match.previousFinish
    ? createTributePlan(
        session.match.levelRank,
        session.match.previousFinish,
        cardsForHands(game),
      )
    : noTributePlan();
  const match: MatchSessionState = {
    ...session.match,
    roundSeed,
    leader,
    currentFinish: undefined,
    tributePlan,
    tributePhase: tributePlan.kind === "none" ? "ready" : "awaiting-tribute",
    submittedTributes: [],
    submittedReturns: [],
  };
  const roundEvent: RoundStartedEvent = {
    sequence: session.stream.events.length,
    type: "round.started",
    payload: { match },
  };
  const restarted = createSessionFromGame(
    session.seed,
    game,
    match,
    appendEvent(session.stream, roundEvent),
    undefined,
  );
  return tributePlan.kind === "none"
    ? restarted
    : advanceAutomatedTribute(restarted, humanSeats, strategy);
}

export function serializeTableSession(session: TableSession): TableSave {
  return {
    saveSchemaVersion: TABLE_SAVE_SCHEMA_VERSION,
    seed: session.seed,
    stream: session.stream,
    snapshot: session.snapshot,
    humanDisplayOrder: session.humanDisplayOrder,
  };
}

function restoredDisplayOrder(
  save: TableSave,
  hand: readonly string[],
): readonly string[] | undefined {
  const value = save.humanDisplayOrder;
  if (
    !Array.isArray(value) ||
    !value.every((cardId) => typeof cardId === "string")
  )
    return undefined;
  const handIds = new Set(hand);
  const normalized = value.filter(
    (cardId, index) => handIds.has(cardId) && value.indexOf(cardId) === index,
  );
  return normalized.length === 0 ? undefined : normalized;
}

export function restoreTableSession(save: RestorableTableSave): TableSession {
  assertCompatible(save);
  const initialMatchState = initialMatch(save.seed);
  const initial: ReplayState = {
    match: initialMatchState,
    game: createTableGame(save.seed, {
      levelRank: initialMatchState.levelRank,
      leader: initialMatchState.leader,
    }),
  };
  let replayed: ReplayState;
  try {
    replayed = replayEvents(
      {
        initialState: () => initial,
        applyEvent,
      },
      0,
      save.stream.events,
    );
  } catch (error) {
    throw new TableSaveError(
      `cannot replay saved event stream: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
  if (
    JSON.stringify(replayed.game.state) !==
      JSON.stringify(save.snapshot.state.state) ||
    JSON.stringify(replayed.game.publicEvents) !==
      JSON.stringify(save.snapshot.state.publicEvents) ||
    JSON.stringify(replayed.match) !== JSON.stringify(save.snapshot.state.match)
  ) {
    throw new TableSaveError("snapshot does not match replayed event stream");
  }
  return {
    seed: save.seed,
    game: {
      ...replayed.game,
      strategyMatchContext: strategyMatchContext(replayed.match),
    },
    match: replayed.match,
    stream: save.stream,
    snapshot: save.snapshot,
    humanDisplayOrder: restoredDisplayOrder(
      save as TableSave,
      replayed.game.state.hands.south,
    ),
  };
}

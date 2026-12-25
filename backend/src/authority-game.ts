import {
  applyTableSessionAction,
  automatedTributeChoice,
  createTableSession,
  chooseTableBotAction,
  chooseTableHintAction,
  DEFAULT_TABLE_STRATEGY,
  describeAntiTribute,
  describeTribute,
  formatInterpretation,
  getReturnChoices,
  getTributeChoices,
  getSelectedPlayActions,
  isTableStrategyId,
  latestCompletedTrickActions,
  latestRecentActionsBySeat,
  parseSecureSeed,
  pendingTributeSeats,
  matchWinner,
  prepareNextTableSessionWithSecureSeed,
  restartCurrentTableSession,
  submitReturn,
  submitTableAction,
  submitTribute,
  type Seat,
  type TableSession,
  type TableStrategyId,
  type TurnAction,
} from "@card-game/guandan-core";
import {
  backupChecksum,
  operationalLog,
  verifyAuthorityBackup,
  type AuthorityBackup,
} from "./observability";

export interface AuthorityEnv {
  readonly ROOM_SEED_ENCRYPTION_KEY?: string;
  /** 仅供 Miniflare 验收夹具使用；生产环境绝不设置。 */
  readonly P3_TEST_MODE?: string;
  /** 仅供可重现的 Miniflare 固定牌例使用；不可用于生产。 */
  readonly P3_TEST_SEED?: string;
}

interface MetaRow extends Record<string, SqlStorageValue> {
  readonly gameId: string;
  readonly ownerId: string;
  readonly encryptedSeed: string;
  readonly expiresAt: number;
  readonly initialLeader: Seat;
}

interface ControllerRow extends Record<string, SqlStorageValue> {
  readonly seat: Seat;
  readonly subjectId: string;
}

interface EventRow extends Record<string, SqlStorageValue> {
  readonly sequence: number;
  readonly payload: string;
}

interface CommandRow extends Record<string, SqlStorageValue> {
  readonly commandId: string;
  readonly response: string;
}

/** 记录策略名之前的房间，机器人还贡一律还最小的牌，即 tactical-v1 的办法。 */
const LEGACY_TRIBUTE_STRATEGY: TableStrategyId = "tactical-v1";

/**
 * 机器人的还贡在重放时重新算出，所以可能引发还贡的事件都要记下当时的策略，
 * 否则中途换策略后，重放会得到不同的手牌。
 */
type StoredEvent =
  | { readonly kind: "action"; readonly action: TurnAction }
  | {
      readonly kind: "tribute";
      readonly action: "tribute" | "return";
      readonly cardId: string;
      /** Legacy records predate selectable human seats and always mean south. */
      readonly seat?: Seat;
      /** 提交当时全部真人座位；旧记录没有，按只有 `seat` 一位真人重放。 */
      readonly humanSeats?: readonly Seat[];
      readonly strategy?: TableStrategyId;
    }
  | {
      readonly kind: "next-round";
      readonly encryptedSeed: string;
      /** 旧记录只记一位真人；新记录一律写 `humanSeats`。 */
      readonly humanSeat?: Seat;
      readonly humanSeats?: readonly Seat[];
      readonly strategy?: TableStrategyId;
    }
  | {
      readonly kind: "restart-current-round";
      readonly encryptedSeed: string;
      /** 旧记录只记一位真人；新记录一律写 `humanSeats`。 */
      readonly humanSeat?: Seat;
      readonly humanSeats?: readonly Seat[];
      readonly strategy?: TableStrategyId;
    }
  | {
      readonly kind: "test-complete-fixture";
      readonly finish?: readonly Seat[];
      readonly levels?: TableSession["match"]["levels"];
    };

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function secureSeed(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}
function opaqueId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function key(env: AuthorityEnv): Promise<CryptoKey> {
  const encoded = env.ROOM_SEED_ENCRYPTION_KEY;
  if (!encoded || !/^[A-Za-z0-9_-]{43}$/.test(encoded))
    throw new Error("seed_key_unavailable");
  const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return crypto.subtle.importKey(
    "raw",
    bytes.buffer as ArrayBuffer,
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function base64UrlToBytes(value: string): Uint8Array {
  const padded =
    value.replaceAll("-", "+").replaceAll("_", "/") +
    "=".repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function encryptSeed(seed: string, env: AuthorityEnv): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
    await key(env),
    new TextEncoder().encode(seed),
  );
  return `${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`;
}

async function decryptSeed(value: string, env: AuthorityEnv): Promise<string> {
  const [iv, ciphertext] = value.split(".");
  if (!iv || !ciphertext) throw new Error("seed_decrypt_failed");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64UrlToBytes(iv).buffer as ArrayBuffer },
    await key(env),
    base64UrlToBytes(ciphertext).buffer as ArrayBuffer,
  );
  return new TextDecoder().decode(plain);
}

const SEATS: readonly Seat[] = ["south", "east", "north", "west"];

/**
 * 某个座位能看到的牌桌。`gameId` 只在发给玩家时传入；存档快照不传，
 * 以保持已存快照的既有格式。`hintStrategy` 为本人附上按该策略给的出牌建议。
 */
function view(
  session: TableSession,
  seat: Seat,
  gameId?: string,
  hintStrategy?: TableStrategyId,
) {
  const downstream: Record<Seat, Seat> = {
    south: "east",
    east: "north",
    north: "west",
    west: "south",
  };
  const upstream: Record<Seat, Seat> = {
    south: "west",
    east: "south",
    north: "east",
    west: "north",
  };
  const cards = session.game.state.hands[seat]
    .map((id) => session.game.cardsById.get(id))
    .filter((card) => card !== undefined);
  const highestPlay =
    session.game.state.highestSeat && session.game.state.highest
      ? {
          actor: session.game.state.highestSeat,
          cards: session.game.state.highest.cardIds
            .map((id) => session.game.cardsById.get(id))
            .filter((card) => card !== undefined),
          wildcardAs: session.game.state.highest.wildcardAs,
          patternLabel: formatInterpretation(session.game.state.highest),
        }
      : undefined;
  const publicActions = latestRecentActionsBySeat(
    session.game.publicEvents,
  ).map((action) => ({
    actor: action.actor,
    type: action.type,
    cards:
      action.type === "play"
        ? action.cardIds
            .map((id) => session.game.cardsById.get(id))
            .filter((card) => card !== undefined)
        : [],
    wildcardAs: action.type === "play" ? action.interpretation.wildcardAs : {},
  }));
  const completedTrickActions = latestCompletedTrickActions(
    session.game.publicEvents,
  ).map((action) => ({
    actor: action.actor,
    type: action.type,
    cards:
      action.type === "play"
        ? action.cardIds
            .map((id) => session.game.cardsById.get(id))
            .filter((card) => card !== undefined)
        : [],
    wildcardAs: action.type === "play" ? action.interpretation.wildcardAs : {},
  }));
  const activeLevelTeam =
    (session.match.previousFinish?.[0] ?? session.match.leader) === "south" ||
    (session.match.previousFinish?.[0] ?? session.match.leader) === "north"
      ? "northSouth"
      : "eastWest";
  // 只公布已经交出的牌；还没交时，不能让别人先看到他会交哪张。
  const submittedObligations = session.match.tributePlan.obligations.filter(
    (obligation) => session.match.submittedTributes.includes(obligation.cardId),
  );
  // 不带 gameId 的是存档快照，要与已存的逐字一致，所以不加理由。
  const antiTributeReason =
    gameId && session.match.tributePlan.antiTribute
      ? describeAntiTribute(session)
      : undefined;
  const tributeSummary = session.match.tributePlan.antiTribute
    ? [antiTributeReason ? `抗贡：${antiTributeReason}` : "抗贡"]
    : // 贡牌和还牌都是公开的；这里只写交换的牌，不涉及任何人其余的手牌。
      submittedObligations.map((obligation) =>
        describeTribute(session, obligation),
      );
  const winner = matchWinner(session);
  const tributeHint = winner
    ? "整场比赛结束。"
    : session.game.state.completed
      ? // 不带 gameId 的是存档快照，要与已存的逐字一致，不能改。
        gameId
        ? "本局结束。"
        : "即将发下一局。"
      : session.match.previousFinish
        ? session.match.tributePlan.antiTribute
          ? `本局抗贡，无需进贡${antiTributeReason ? `（${antiTributeReason}）` : ""}`
          : session.match.tributePhase === "ready"
            ? "下一局已准备完成"
            : "正在准备进贡"
        : "首局由南家先出";
  const tributeChoices =
    session.match.tributePhase === "awaiting-tribute"
      ? getTributeChoices(session, seat)
      : session.match.tributePhase === "awaiting-return"
        ? getReturnChoices(session, seat)
        : [];
  const tributeAction =
    tributeChoices.length > 0
      ? {
          kind:
            session.match.tributePhase === "awaiting-tribute"
              ? "tribute"
              : "return",
          cardIds: tributeChoices,
        }
      : undefined;
  const tributeWaitingSeats = gameId ? pendingTributeSeats(session) : [];
  const canAct =
    !session.game.state.completed &&
    tributeWaitingSeats.length === 0 &&
    session.game.state.current === seat;
  // 提示与机器人用同一策略，且只依据本人可见的信息；只发给轮到出牌的本人。
  const hint =
    hintStrategy && canAct
      ? chooseTableHintAction(session.game, hintStrategy)
      : undefined;
  // 本局一结束，手里还有牌的人都亮出来；在那之前绝不下发别人的手牌。
  const revealedHands =
    gameId && session.game.state.completed
      ? Object.fromEntries(
          SEATS.filter(
            (owner) => session.game.state.hands[owner].length > 0,
          ).map((owner) => [
            owner,
            session.game.state.hands[owner]
              .map((id) => session.game.cardsById.get(id))
              .filter((card) => card !== undefined),
          ]),
        )
      : undefined;
  return {
    ...(gameId ? { gameId } : {}),
    seat,
    // This is a public monotonic authority revision used for optimistic action
    // submission.  It is deliberately distinct from the relay's per-room
    // WebSocket sequence and contains no private game data.
    eventSequence: session.stream.events.length - 1,
    hand: cards,
    current: session.game.state.current,
    levelRank: session.game.levelRank ?? session.match.levelRank,
    match: {
      roundNumber: session.match.roundNumber,
      levels: session.match.levels,
      activeLevelTeam,
      previousFinish: session.match.previousFinish,
      tributeSummary,
      tributeHint,
      ...(winner ? { winner } : {}),
    },
    ...(tributeAction ? { tributeAction } : {}),
    leader: session.game.state.leader,
    passes: session.game.state.passes,
    finished: session.game.state.finished,
    remainingCardCounts: Object.fromEntries(
      (["east", "south", "west", "north"] as const).map((s) => [
        s,
        session.game.state.hands[s].length,
      ]),
    ),
    publicActions,
    ...(completedTrickActions.length > 0 ? { completedTrickActions } : {}),
    ...(revealedHands ? { revealedHands } : {}),
    // The current winning play is public table state.  Send its card faces so
    // clients never have to infer them from a private hand projection.
    ...(highestPlay ? { highestPlay } : {}),
    // 不下发全部合法出牌：有逢人配时枚举要数秒、数据可达数 MB，而出牌是否合法
    // 本来就由服务端判定。界面只需要知道能不能过牌。
    ...(gameId
      ? {
          canPass:
            canAct &&
            submitTableAction(session.game, { type: "pass", actor: seat }).ok,
          ...(tributeWaitingSeats.length > 0 ? { tributeWaitingSeats } : {}),
        }
      : { legalActions: [] }),
    ...(hint ? { hintCardIds: hint.type === "play" ? hint.cardIds : [] } : {}),
    positions: {
      bottom: seat,
      left: upstream[seat],
      right: downstream[seat],
      top: downstream[downstream[seat]],
    },
  };
}

function isSeat(value: unknown): value is Seat {
  return (
    value === "south" ||
    value === "east" ||
    value === "north" ||
    value === "west"
  );
}

function completedFixture(
  session: TableSession,
  finish: readonly Seat[] = ["south", "north"],
  levels: TableSession["match"]["levels"] = session.match.levels,
): TableSession {
  return {
    ...session,
    game: {
      ...session.game,
      state: { ...session.game.state, completed: true, finished: finish },
    },
    match: { ...session.match, levels, currentFinish: finish },
  };
}

/** Internal-only DO: P3-05 owns public room lifecycle and seat allocation. */
export class AuthorityGameDurableObject {
  /**
   * 最近一次的完整牌局，避免每个请求都从头重放整场比赛。
   * 只在存储指纹完全一致时使用，数据库始终是唯一事实来源。
   */
  private cached?: {
    readonly fingerprint: string;
    readonly session: TableSession;
  };

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: AuthorityEnv,
  ) {}

  private setup(): void {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK(id=1), game_id TEXT NOT NULL, owner_id TEXT NOT NULL, encrypted_seed TEXT NOT NULL, expires_at INTEGER NOT NULL, initial_leader TEXT NOT NULL DEFAULT 'south')",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS controllers (seat TEXT PRIMARY KEY, subject_id TEXT NOT NULL UNIQUE)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY, payload TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS commands (command_id TEXT PRIMARY KEY, response TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS snapshots (event_sequence INTEGER PRIMARY KEY, payload TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS turn_state (id INTEGER PRIMARY KEY CHECK(id=1), started_at INTEGER NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS bot_controls (seat TEXT PRIMARY KEY)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS round_continues (seat TEXT PRIMARY KEY, game_id TEXT NOT NULL, event_sequence INTEGER NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS backup_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, outcome TEXT NOT NULL, reason TEXT, event_sequence INTEGER)",
    );
  }
  /**
   * 新一局的种子。只有本地测试夹具可复现：在固定种子上按事件序号变化，
   * 让每一局都不同、但每次运行都相同。
   */
  private freshRoundSeed(eventSequence: number): string {
    if (this.env.P3_TEST_MODE === "true" && this.env.P3_TEST_SEED)
      return (
        (eventSequence + 2).toString(16).padStart(8, "0") +
        parseSecureSeed(this.env.P3_TEST_SEED).slice(8)
      );
    return secureSeed();
  }
  private meta(): MetaRow | undefined {
    return [
      ...this.ctx.storage.sql.exec<MetaRow>(
        "SELECT game_id as gameId, owner_id as ownerId, encrypted_seed as encryptedSeed, expires_at as expiresAt, initial_leader as initialLeader FROM meta WHERE id=1",
      ),
    ][0];
  }
  private latestSnapshot():
    { readonly eventSequence: number; readonly payload: string } | undefined {
    return [
      ...this.ctx.storage.sql.exec<{ eventSequence: number; payload: string }>(
        "SELECT event_sequence as eventSequence, payload FROM snapshots ORDER BY event_sequence DESC LIMIT 1",
      ),
    ][0];
  }
  /** 牌局号、事件条数与末序号、最新快照原文；任何一项变化都会触发完整重放。 */
  private fingerprint(gameId: string): string {
    const events = [
      ...this.ctx.storage.sql.exec<{ count: number; last: number | null }>(
        "SELECT COUNT(*) as count, MAX(sequence) as last FROM events",
      ),
    ][0];
    return `${gameId}:${events.count}:${events.last}:${this.latestSnapshot()?.payload}`;
  }
  private async restore(meta: MetaRow): Promise<TableSession> {
    const fingerprint = this.fingerprint(meta.gameId);
    if (this.cached?.fingerprint === fingerprint) return this.cached.session;
    const session = await this.replayStored(meta);
    this.cached = { fingerprint, session };
    return session;
  }
  private async replayStored(meta: MetaRow): Promise<TableSession> {
    const seed = parseSecureSeed(
      await decryptSeed(meta.encryptedSeed, this.env),
    );
    const latestSnapshot = this.latestSnapshot();
    if (latestSnapshot) {
      let snapshot: { readonly eventSequence?: unknown };
      try {
        snapshot = JSON.parse(latestSnapshot.payload) as {
          readonly eventSequence?: unknown;
        };
      } catch {
        throw new Error("snapshot_corrupt");
      }
      if (snapshot.eventSequence !== latestSnapshot.eventSequence)
        throw new Error("snapshot_sequence_mismatch");
    }
    let session = createTableSession(seed, {
      initialLeader: meta.initialLeader,
    });
    // P4 had one human controller before tribute events started recording its
    // seat. Use that binding only for legacy replay; new records carry it.
    const legacyHumanSeat = this.controllerSeat(meta.ownerId) ?? "south";
    let replayedLegacyHumanSeat = false;
    for (const row of this.ctx.storage.sql.exec<EventRow>(
      "SELECT sequence, payload FROM events ORDER BY sequence",
    )) {
      const stored = JSON.parse(row.payload) as StoredEvent;
      if (stored.kind === "action") {
        const next = applyTableSessionAction(session, stored.action);
        if (!next.ok || next.session.stream.events.length - 1 !== row.sequence)
          throw new Error("stored_event_invalid");
        session = next.session;
      } else if (stored.kind === "next-round") {
        replayedLegacyHumanSeat ||=
          stored.humanSeats === undefined && stored.humanSeat === undefined;
        const roundSeed = parseSecureSeed(
          await decryptSeed(stored.encryptedSeed, this.env),
        );
        session = prepareNextTableSessionWithSecureSeed(
          session,
          roundSeed,
          stored.humanSeats ?? stored.humanSeat ?? legacyHumanSeat,
          stored.strategy ?? LEGACY_TRIBUTE_STRATEGY,
        );
        if (session.stream.events.length - 1 !== row.sequence)
          throw new Error("stored_event_invalid");
      } else if (stored.kind === "tribute") {
        replayedLegacyHumanSeat ||= stored.seat === undefined;
        session =
          stored.action === "tribute"
            ? submitTribute(
                session,
                stored.seat ?? legacyHumanSeat,
                stored.cardId,
                stored.humanSeats,
                stored.strategy ?? LEGACY_TRIBUTE_STRATEGY,
              )
            : submitReturn(
                session,
                stored.seat ?? legacyHumanSeat,
                stored.cardId,
                stored.humanSeats,
                stored.strategy ?? LEGACY_TRIBUTE_STRATEGY,
              );
        if (session.stream.events.length - 1 !== row.sequence)
          throw new Error("stored_event_invalid");
      } else if (stored.kind === "restart-current-round") {
        replayedLegacyHumanSeat ||=
          stored.humanSeats === undefined && stored.humanSeat === undefined;
        const roundSeed = parseSecureSeed(
          await decryptSeed(stored.encryptedSeed, this.env),
        );
        session = restartCurrentTableSession(
          session,
          roundSeed,
          stored.humanSeats ?? stored.humanSeat ?? legacyHumanSeat,
          stored.strategy ?? LEGACY_TRIBUTE_STRATEGY,
        );
        if (session.stream.events.length - 1 !== row.sequence)
          throw new Error("stored_event_invalid");
      } else if (
        stored.kind === "test-complete-fixture" &&
        this.env.P3_TEST_MODE === "true"
      ) {
        session = completedFixture(session, stored.finish, stored.levels);
      } else {
        throw new Error("stored_event_invalid");
      }
    }
    if (
      latestSnapshot &&
      latestSnapshot.eventSequence !== session.stream.events.length - 1
    )
      throw new Error("snapshot_event_gap");
    if (
      latestSnapshot &&
      !replayedLegacyHumanSeat &&
      latestSnapshot.payload !==
        JSON.stringify({
          eventSequence: latestSnapshot.eventSequence,
          state: view(session, "south"),
        })
    )
      throw new Error("snapshot_replay_mismatch");
    return session;
  }

  private async auditSeed(meta: MetaRow): Promise<{
    readonly seedFingerprint: string;
    readonly seedHexLength: number;
    readonly roundSeedFingerprint: string;
    readonly roundNumber: number;
  }> {
    const seed = await decryptSeed(meta.encryptedSeed, this.env);
    const fingerprint = async (value: string) =>
      bytesToBase64Url(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(value),
          ),
        ),
      );
    const session = await this.restore(meta);
    return {
      seedFingerprint: await fingerprint(seed),
      seedHexLength: seed.length,
      roundSeedFingerprint: await fingerprint(String(session.match.roundSeed)),
      roundNumber: session.match.roundNumber,
    };
  }

  private async backup(meta: MetaRow): Promise<AuthorityBackup> {
    const session = await this.restore(meta);
    const events = [
      ...this.ctx.storage.sql.exec<EventRow>(
        "SELECT sequence, payload FROM events ORDER BY sequence",
      ),
    ];
    const snapshot = this.latestSnapshot() ?? null;
    const commands = [
      ...this.ctx.storage.sql.exec<CommandRow>(
        "SELECT command_id as commandId, response FROM commands ORDER BY command_id",
      ),
    ];
    const unsigned = {
      format: "p3-authority-backup-v1" as const,
      roomId: meta.ownerId.startsWith("room:")
        ? meta.ownerId.slice("room:".length)
        : meta.gameId,
      gameId: meta.gameId,
      rulesVersion: session.stream.rulesVersion,
      roundNumber: session.match.roundNumber,
      eventSequence: session.stream.events.length - 1,
      initialLeader: meta.initialLeader,
      encryptedSeed: meta.encryptedSeed,
      events,
      commands,
      snapshot,
    };
    return { ...unsigned, checksum: await backupChecksum(unsigned) };
  }

  private auditBackup(
    now: number,
    outcome: "ok" | "failed",
    reason: string | undefined,
    eventSequence: number | undefined,
    roomId: string,
  ): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO backup_audit (created_at, outcome, reason, event_sequence) VALUES (?, ?, ?, ?)",
      now,
      outcome,
      reason ?? null,
      eventSequence ?? null,
    );
    operationalLog("authority_backup", {
      roomId,
      outcome,
      reason,
      eventSequence,
    });
  }

  private async restoreBackup(
    backup: AuthorityBackup,
    now: number,
    roomId: string,
  ): Promise<"ok" | "checksum_mismatch" | "event_sequence_gap"> {
    const verified = await verifyAuthorityBackup(backup);
    if (verified !== "ok") {
      this.auditBackup(now, "failed", verified, undefined, roomId);
      return verified;
    }
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM commands");
      this.ctx.storage.sql.exec("DELETE FROM snapshots");
      this.ctx.storage.sql.exec("DELETE FROM events");
      this.ctx.storage.sql.exec(
        "UPDATE meta SET game_id=?, encrypted_seed=?, initial_leader=? WHERE id=1",
        backup.gameId,
        backup.encryptedSeed,
        backup.initialLeader,
      );
      for (const event of backup.events)
        this.ctx.storage.sql.exec(
          "INSERT INTO events (sequence, payload) VALUES (?, ?)",
          event.sequence,
          event.payload,
        );
      if (backup.snapshot)
        this.ctx.storage.sql.exec(
          "INSERT INTO snapshots (event_sequence, payload) VALUES (?, ?)",
          backup.snapshot.eventSequence,
          backup.snapshot.payload,
        );
      for (const command of backup.commands)
        this.ctx.storage.sql.exec(
          "INSERT INTO commands (command_id, response) VALUES (?, ?)",
          command.commandId,
          command.response,
        );
    });
    this.auditBackup(now, "ok", undefined, backup.eventSequence, roomId);
    return "ok";
  }

  private unavailableState(): Response {
    // Never expose encrypted storage, a seed, or a parser/replay error to callers.
    return json({ error: "authority_state_unavailable" }, 503);
  }
  private controllerSeat(subjectId: string): Seat | undefined {
    return [
      ...this.ctx.storage.sql.exec<ControllerRow>(
        "SELECT seat, subject_id as subjectId FROM controllers WHERE subject_id=?",
        subjectId,
      ),
    ][0]?.seat;
  }
  private humanSeats(): readonly Seat[] {
    const seats = new Set(
      [
        ...this.ctx.storage.sql.exec<{ seat: Seat }>(
          "SELECT seat FROM controllers",
        ),
      ].map((row) => row.seat),
    );
    return (["south", "east", "north", "west"] as const).filter((seat) =>
      seats.has(seat),
    );
  }
  /** 把一个新事件连同快照、命令回执一次写入；`newGameId` 用于重开本局。 */
  private commit(input: {
    readonly meta: MetaRow;
    readonly session: TableSession;
    readonly stored: StoredEvent;
    readonly commandId: string;
    readonly response: Record<string, unknown>;
    readonly now: number;
    readonly newGameId?: string;
  }): Response {
    const sequence = input.session.stream.events.length - 1;
    this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      if (input.newGameId) {
        sql.exec("DELETE FROM commands");
        sql.exec("DELETE FROM snapshots");
        sql.exec("UPDATE meta SET game_id=? WHERE id=1", input.newGameId);
      }
      sql.exec(
        "INSERT INTO events (sequence, payload) VALUES (?, ?)",
        sequence,
        JSON.stringify(input.stored),
      );
      sql.exec(
        "INSERT INTO snapshots (event_sequence, payload) VALUES (?, ?)",
        sequence,
        JSON.stringify({
          eventSequence: sequence,
          state: view(input.session, "south"),
        }),
      );
      sql.exec(
        "INSERT INTO commands (command_id, response) VALUES (?, ?)",
        input.commandId,
        JSON.stringify(input.response),
      );
      sql.exec("UPDATE turn_state SET started_at=? WHERE id=1", input.now);
    });
    this.cached = {
      fingerprint: this.fingerprint(input.newGameId ?? input.meta.gameId),
      session: input.session,
    };
    return json(input.response);
  }
  /** 本人提交，或掉线时由机器人代为提交，一张贡牌或还贡牌。 */
  private submitTributeCard(input: {
    readonly meta: MetaRow;
    readonly session: TableSession;
    readonly seat: Seat;
    readonly kind: "tribute" | "return";
    readonly cardId: string;
    readonly strategy: TableStrategyId;
    readonly commandId: string;
    readonly now: number;
    readonly byBot?: boolean;
  }): Response {
    const humanSeats = this.humanSeats();
    let next: TableSession;
    try {
      next = (input.kind === "tribute" ? submitTribute : submitReturn)(
        input.session,
        input.seat,
        input.cardId,
        humanSeats,
        input.strategy,
      );
    } catch {
      return json({ error: "invalid_tribute_card" }, 422);
    }
    const eventSequence = next.stream.events.length - 1;
    return this.commit({
      meta: input.meta,
      session: next,
      stored: {
        kind: "tribute",
        action: input.kind,
        cardId: input.cardId,
        seat: input.seat,
        humanSeats,
        strategy: input.strategy,
      },
      commandId: input.commandId,
      response: {
        acknowledged: true,
        commandId: input.commandId,
        eventSequence,
        ...(input.byBot
          ? {}
          : {
              accepted: true,
              appliedEventSequence: eventSequence,
              appliedCardIds: [input.cardId],
              view: view(next, input.seat, input.meta.gameId),
            }),
      },
      now: input.now,
    });
  }
  private botControlled(seat: Seat): boolean {
    return Boolean(
      [
        ...this.ctx.storage.sql.exec<{ seat: Seat }>(
          "SELECT seat FROM bot_controls WHERE seat=?",
          seat,
        ),
      ][0],
    );
  }
  /** 本局已打完：下一局发牌前不能出牌，也不能靠“重开本局”改掉结果。 */
  private finishedError(session: TableSession): Response | undefined {
    if (matchWinner(session)) return json({ error: "match_over" }, 409);
    if (session.game.state.completed) return json({ error: "round_over" }, 409);
    return undefined;
  }
  /** 本局结束后已点“继续”的座位；按牌局号和序号认，换局后旧记录自然失效。 */
  private continuedSeats(
    gameId: string,
    session: TableSession,
  ): readonly Seat[] {
    return [
      ...this.ctx.storage.sql.exec<{ seat: Seat }>(
        "SELECT seat FROM round_continues WHERE game_id=? AND event_sequence=?",
        gameId,
        session.stream.events.length - 1,
      ),
    ].map((row) => row.seat);
  }
  private markContinued(
    gameId: string,
    session: TableSession,
    seat: Seat,
  ): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO round_continues (seat, game_id, event_sequence) VALUES (?, ?, ?)",
      seat,
      gameId,
      session.stream.events.length - 1,
    );
  }
  private turnStartedAt(): number {
    return (
      [
        ...this.ctx.storage.sql.exec<{ startedAt: number }>(
          "SELECT started_at as startedAt FROM turn_state WHERE id=1",
        ),
      ][0]?.startedAt ?? 0
    );
  }
  async fetch(request: Request): Promise<Response> {
    this.setup();
    const path = new URL(request.url).pathname;
    const payload =
      request.method === "GET"
        ? {}
        : ((await request.json()) as Record<string, unknown>);
    if (path === "/initialize") {
      if (
        typeof payload.ownerId !== "string" ||
        typeof payload.now !== "number"
      )
        return json({ error: "invalid_payload" }, 400);
      const now = payload.now;
      if (this.meta()) return json({ error: "already_initialized" }, 409);
      const controllers = payload.controllers;
      const suppliedControllers =
        controllers &&
        typeof controllers === "object" &&
        !Array.isArray(controllers)
          ? Object.entries(controllers as Record<string, unknown>)
          : [];
      if (
        suppliedControllers.some(
          ([seat, subjectId]) => !isSeat(seat) || typeof subjectId !== "string",
        ) ||
        new Set(suppliedControllers.map(([, subjectId]) => subjectId)).size !==
          suppliedControllers.length
      )
        return json({ error: "invalid_controllers" }, 400);
      const initialLeader = isSeat(payload.initialLeader)
        ? payload.initialLeader
        : "south";
      const bindings = suppliedControllers.length
        ? suppliedControllers.map(
            ([seat, subjectId]) => [seat as Seat, subjectId as string] as const,
          )
        : [["south", payload.ownerId] as const];
      let seed = secureSeed();
      if (this.env.P3_TEST_MODE === "true" && this.env.P3_TEST_SEED)
        try {
          seed = parseSecureSeed(this.env.P3_TEST_SEED);
        } catch {
          return json({ error: "invalid_test_seed" }, 422);
        }
      const encryptedSeed = await encryptSeed(seed, this.env);
      const gameId = opaqueId();
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "INSERT INTO meta (id, game_id, owner_id, encrypted_seed, expires_at, initial_leader) VALUES (1, ?, ?, ?, ?, ?)",
          gameId,
          payload.ownerId,
          encryptedSeed,
          now + 2_592_000_000,
          initialLeader,
        );
        for (const [seat, subjectId] of bindings)
          this.ctx.storage.sql.exec(
            "INSERT INTO controllers (seat, subject_id) VALUES (?, ?)",
            seat,
            subjectId,
          );
        this.ctx.storage.sql.exec(
          "INSERT INTO turn_state (id, started_at) VALUES (1, ?)",
          now,
        );
      });
      return json({ ok: true, gameId }, 201);
    }
    const meta = this.meta();
    if (!meta) return json({ error: "not_initialized" }, 404);
    if (path === "/destroy") {
      if (payload.subjectId !== meta.ownerId)
        return json({ error: "forbidden" }, 403);
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM backup_audit");
        this.ctx.storage.sql.exec("DELETE FROM bot_controls");
        this.ctx.storage.sql.exec("DELETE FROM round_continues");
        this.ctx.storage.sql.exec("DELETE FROM turn_state");
        this.ctx.storage.sql.exec("DELETE FROM snapshots");
        this.ctx.storage.sql.exec("DELETE FROM commands");
        this.ctx.storage.sql.exec("DELETE FROM events");
        this.ctx.storage.sql.exec("DELETE FROM controllers");
        this.ctx.storage.sql.exec("DELETE FROM meta");
      });
      return json({ closed: true });
    }
    if (typeof payload.now !== "number" || payload.now >= meta.expiresAt) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM commands");
        this.ctx.storage.sql.exec("DELETE FROM controllers");
        this.ctx.storage.sql.exec("DELETE FROM snapshots");
        this.ctx.storage.sql.exec("DELETE FROM events");
        this.ctx.storage.sql.exec("DELETE FROM meta");
      });
      return json({ error: "room_expired" }, 410);
    }
    const subjectSeat =
      typeof payload.subjectId === "string"
        ? this.controllerSeat(payload.subjectId)
        : undefined;
    const isOwner = payload.subjectId === meta.ownerId;
    // 由房间随每次请求给出，房间是唯一的保存处。
    const strategy = isTableStrategyId(payload.strategy)
      ? payload.strategy
      : DEFAULT_TABLE_STRATEGY;
    if (!isOwner && !subjectSeat) return json({ error: "forbidden" }, 403);
    if (path === "/turn-status") {
      try {
        const session = await this.restore(meta);
        return json({
          gameId: meta.gameId,
          current: session.game.state.current,
          eventSequence: session.stream.events.length - 1,
          turnStartedAt: this.turnStartedAt(),
          botControlled: this.botControlled(session.game.state.current),
          completed: session.game.state.completed,
          continuedSeats: this.continuedSeats(meta.gameId, session),
          matchOver: matchWinner(session) !== undefined,
          tributePending: session.match.tributePhase !== "ready",
          tributeSeats: pendingTributeSeats(session),
        });
      } catch {
        return this.unavailableState();
      }
    }
    if (path === "/bot-control") {
      if (
        !isOwner ||
        !isSeat(payload.seat) ||
        typeof payload.enabled !== "boolean"
      )
        return json({ error: "forbidden" }, 403);
      this.ctx.storage.transactionSync(() => {
        if (payload.enabled)
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO bot_controls (seat) VALUES (?)",
            payload.seat,
          );
        else
          this.ctx.storage.sql.exec(
            "DELETE FROM bot_controls WHERE seat=?",
            payload.seat,
          );
      });
      return json({ ok: true });
    }
    // These routes are deliberately unreachable from the public Worker router and
    // only enabled by the local Miniflare fixture. They prove persistence invariants
    // without adding a client-facing audit or state-mutation API.
    if (this.env.P3_TEST_MODE === "true" && path === "/internal-audit")
      return json({ gameId: meta.gameId, ...(await this.auditSeed(meta)) });
    if (this.env.P3_TEST_MODE === "true" && path === "/internal-action-trace") {
      const commands = [
        ...this.ctx.storage.sql.exec<CommandRow>(
          "SELECT command_id as commandId, response FROM commands ORDER BY command_id",
        ),
      ].map((command) => {
        const response = JSON.parse(command.response) as {
          readonly acknowledged?: boolean;
          readonly eventSequence?: number;
        };
        return {
          commandId: command.commandId,
          acknowledged: response.acknowledged === true,
          eventSequence: response.eventSequence,
        };
      });
      const actions = [
        ...this.ctx.storage.sql.exec<EventRow>(
          "SELECT sequence, payload FROM events ORDER BY sequence",
        ),
      ].flatMap((row) => {
        const stored = JSON.parse(row.payload) as StoredEvent;
        if (stored.kind !== "action") return [];
        return [
          {
            eventSequence: row.sequence,
            actorSeat: stored.action.actor,
            actionType: stored.action.type,
            appliedCardIds:
              stored.action.type === "play" ? stored.action.cardIds : [],
          },
        ];
      });
      return json({ gameId: meta.gameId, commands, actions });
    }
    if (this.env.P3_TEST_MODE === "true" && path === "/internal-backup") {
      const roomId = meta.ownerId.startsWith("room:")
        ? meta.ownerId.slice("room:".length)
        : meta.gameId;
      try {
        const backup = await this.backup(meta);
        this.auditBackup(
          payload.now,
          "ok",
          undefined,
          backup.eventSequence,
          roomId,
        );
        return json(backup);
      } catch {
        this.auditBackup(
          payload.now,
          "failed",
          "backup_export_failed",
          undefined,
          roomId,
        );
        return json({ error: "backup_unavailable" }, 503);
      }
    }
    if (this.env.P3_TEST_MODE === "true" && path === "/internal-restore") {
      const backup = payload.backup as AuthorityBackup | undefined;
      if (!backup || typeof backup !== "object")
        return json({ error: "invalid_backup" }, 422);
      const roomId = meta.ownerId.startsWith("room:")
        ? meta.ownerId.slice("room:".length)
        : meta.gameId;
      const result = await this.restoreBackup(backup, payload.now, roomId);
      return result === "ok"
        ? json({ ok: true, eventSequence: backup.eventSequence })
        : json({ error: `backup_${result}` }, 422);
    }
    if (
      this.env.P3_TEST_MODE === "true" &&
      path === "/internal-corrupt-snapshot"
    ) {
      this.ctx.storage.sql.exec(
        "UPDATE snapshots SET payload=? WHERE event_sequence=(SELECT MAX(event_sequence) FROM snapshots)",
        JSON.stringify({ eventSequence: -1, state: { corrupt: true } }),
      );
      return json({ ok: true });
    }
    if (
      this.env.P3_TEST_MODE === "true" &&
      path === "/internal-corrupt-event-gap"
    ) {
      this.ctx.storage.sql.exec("DELETE FROM events WHERE sequence=0");
      return json({ ok: true });
    }
    if (
      this.env.P3_TEST_MODE === "true" &&
      path === "/internal-complete-round"
    ) {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO events (sequence, payload) VALUES (?, ?)",
        -1,
        JSON.stringify({
          kind: "test-complete-fixture",
          ...(Array.isArray(payload.finish)
            ? { finish: payload.finish as readonly Seat[] }
            : {}),
          ...(payload.levels
            ? { levels: payload.levels as TableSession["match"]["levels"] }
            : {}),
        } satisfies StoredEvent),
      );
      // 直接给出结果的测试不关心局末的“继续”，视为全部真人都点过。
      const session = await this.restore(meta);
      for (const seat of this.humanSeats())
        this.markContinued(meta.gameId, session, seat);
      return json({ ok: true });
    }
    if (path === "/new-game") {
      if (
        !isOwner ||
        typeof payload.commandId !== "string" ||
        !Number.isInteger(payload.expectedEventSequence)
      )
        return json({ error: "forbidden" }, 403);
      const duplicate = [
        ...this.ctx.storage.sql.exec<{ response: string }>(
          "SELECT response FROM commands WHERE command_id=?",
          payload.commandId,
        ),
      ][0];
      if (duplicate) return json(JSON.parse(duplicate.response));
      let current: TableSession;
      try {
        current = await this.restore(meta);
      } catch {
        return this.unavailableState();
      }
      if (payload.expectedEventSequence !== current.stream.events.length - 1)
        return json(
          {
            error: "event_sequence_conflict",
            eventSequence: current.stream.events.length - 1,
          },
          409,
        );
      const initialLeader = isSeat(payload.initialLeader)
        ? payload.initialLeader
        : meta.initialLeader;
      const seed = secureSeed();
      const encryptedSeed = await encryptSeed(seed, this.env);
      const gameId = opaqueId();
      const restarted = createTableSession(parseSecureSeed(seed), {
        initialLeader,
      });
      const response = {
        acknowledged: true,
        commandId: payload.commandId,
        gameId,
        eventSequence: restarted.stream.events.length - 1,
      };
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM commands");
        this.ctx.storage.sql.exec("DELETE FROM snapshots");
        this.ctx.storage.sql.exec("DELETE FROM events");
        this.ctx.storage.sql.exec(
          "UPDATE meta SET game_id=?, encrypted_seed=?, initial_leader=? WHERE id=1",
          gameId,
          encryptedSeed,
          initialLeader,
        );
        this.ctx.storage.sql.exec(
          "INSERT INTO commands (command_id, response) VALUES (?, ?)",
          payload.commandId,
          JSON.stringify(response),
        );
        this.ctx.storage.sql.exec(
          "UPDATE turn_state SET started_at=? WHERE id=1",
          payload.now,
        );
      });
      return json(response);
    }
    if (path === "/restart-current-round") {
      if (
        !isOwner ||
        typeof payload.commandId !== "string" ||
        !Number.isInteger(payload.expectedEventSequence)
      )
        return json({ error: "forbidden" }, 403);
      const duplicate = [
        ...this.ctx.storage.sql.exec<{ response: string }>(
          "SELECT response FROM commands WHERE command_id=?",
          payload.commandId,
        ),
      ][0];
      if (duplicate) return json(JSON.parse(duplicate.response));
      let session: TableSession;
      try {
        session = await this.restore(meta);
      } catch {
        return this.unavailableState();
      }
      if (payload.expectedEventSequence !== session.stream.events.length - 1)
        return json(
          {
            error: "event_sequence_conflict",
            eventSequence: session.stream.events.length - 1,
          },
          409,
        );
      const finished = this.finishedError(session);
      if (finished) return finished;
      const roundSeed = parseSecureSeed(
        this.freshRoundSeed(session.stream.events.length),
      );
      const humanSeats = this.humanSeats();
      let restarted: TableSession;
      try {
        restarted = restartCurrentTableSession(
          session,
          roundSeed,
          humanSeats,
          strategy,
        );
      } catch {
        return json({ error: "round_restart_rejected" }, 422);
      }
      const gameId = opaqueId();
      return this.commit({
        meta,
        session: restarted,
        stored: {
          kind: "restart-current-round",
          encryptedSeed: await encryptSeed(roundSeed, this.env),
          humanSeats,
          strategy,
        },
        commandId: payload.commandId,
        response: {
          acknowledged: true,
          commandId: payload.commandId,
          gameId,
          eventSequence: restarted.stream.events.length - 1,
        },
        now: payload.now,
        newGameId: gameId,
      });
    }
    if (path === "/continue-round") {
      if (!subjectSeat) return json({ error: "forbidden" }, 403);
      let session: TableSession;
      try {
        session = await this.restore(meta);
      } catch {
        return this.unavailableState();
      }
      if (payload.expectedEventSequence !== session.stream.events.length - 1)
        return json({ error: "event_sequence_conflict" }, 409);
      if (matchWinner(session)) return json({ error: "match_over" }, 409);
      if (!session.game.state.completed)
        return json({ error: "round_not_over" }, 409);
      this.markContinued(meta.gameId, session, subjectSeat);
      return json({ ok: true });
    }
    if (path === "/view") {
      try {
        const session = await this.restore(meta);
        return json({
          ...view(session, subjectSeat ?? "south", meta.gameId, strategy),
          ...(session.game.state.completed
            ? { continuedSeats: this.continuedSeats(meta.gameId, session) }
            : {}),
          botStrategy: strategy,
        });
      } catch {
        return this.unavailableState();
      }
    }
    if (path === "/replay") {
      try {
        const session = await this.restore(meta);
        return json({
          gameId: meta.gameId,
          eventCount: session.stream.events.length,
          rulesVersion: session.stream.rulesVersion,
        });
      } catch {
        return this.unavailableState();
      }
    }
    if (path === "/next-round") {
      if (typeof payload.commandId !== "string")
        return json({ error: "invalid_payload" }, 400);
      const duplicate = [
        ...this.ctx.storage.sql.exec<{ response: string }>(
          "SELECT response FROM commands WHERE command_id=?",
          payload.commandId,
        ),
      ][0];
      if (duplicate) return json(JSON.parse(duplicate.response));
      let session: TableSession;
      try {
        session = await this.restore(meta);
      } catch {
        return this.unavailableState();
      }
      if (!session.game.state.completed)
        return json({ error: "round_not_complete" }, 422);
      if (matchWinner(session)) return json({ error: "match_over" }, 409);
      const nextSeed = parseSecureSeed(
        this.freshRoundSeed(session.stream.events.length),
      );
      if (nextSeed === session.match.roundSeed)
        return json({ error: "seed_regeneration_failed" }, 503);
      const humanSeats = this.humanSeats();
      let next: TableSession;
      try {
        next = prepareNextTableSessionWithSecureSeed(
          session,
          nextSeed,
          humanSeats,
          strategy,
        );
      } catch {
        return json({ error: "round_transition_rejected" }, 422);
      }
      return this.commit({
        meta,
        session: next,
        stored: {
          kind: "next-round",
          encryptedSeed: await encryptSeed(nextSeed, this.env),
          humanSeats,
          strategy,
        },
        commandId: payload.commandId,
        response: {
          acknowledged: true,
          commandId: payload.commandId,
          eventSequence: next.stream.events.length - 1,
          view: view(next, "south", meta.gameId),
        },
        now: payload.now,
      });
    }
    if (path === "/bot-command") {
      if (!isOwner || typeof payload.commandId !== "string")
        return json({ error: "forbidden" }, 403);
      const duplicate = [
        ...this.ctx.storage.sql.exec<{ response: string }>(
          "SELECT response FROM commands WHERE command_id=?",
          payload.commandId,
        ),
      ][0];
      if (duplicate) return json(JSON.parse(duplicate.response));
      let session: TableSession;
      try {
        session = await this.restore(meta);
      } catch {
        return this.unavailableState();
      }
      const pendingSeats = pendingTributeSeats(session);
      if (pendingSeats.length > 0) {
        const absentSeat = pendingSeats.find((item) =>
          this.botControlled(item),
        );
        const choice =
          absentSeat && automatedTributeChoice(session, absentSeat, strategy);
        if (!absentSeat || !choice)
          return json({ error: "bot_not_controlling" }, 409);
        return this.submitTributeCard({
          meta,
          session,
          seat: absentSeat,
          ...choice,
          strategy,
          commandId: payload.commandId,
          now: payload.now,
          byBot: true,
        });
      }
      const seat = session.game.state.current;
      if (!this.botControlled(seat))
        return json({ error: "bot_not_controlling" }, 409);
      const decisionStartedAt = Date.now();
      const action = chooseTableBotAction(session.game, strategy);
      const decisionDurationMs = Date.now() - decisionStartedAt;
      if (!action || action.actor !== seat)
        return json({ error: "bot_action_unavailable" }, 422);
      const result = applyTableSessionAction(session, action);
      if (!result.ok) return json({ error: result.code }, 422);
      return this.commit({
        meta,
        session: result.session,
        stored: { kind: "action", action },
        commandId: payload.commandId,
        response: {
          acknowledged: true,
          commandId: payload.commandId,
          decisionDurationMs,
          eventSequence: result.session.stream.events.length - 1,
        },
        now: payload.now,
      });
    }
    if (
      path !== "/command" ||
      typeof payload.commandId !== "string" ||
      typeof payload.kind !== "string"
    )
      return json({ error: "invalid_payload" }, 400);
    const duplicate = [
      ...this.ctx.storage.sql.exec<{ response: string }>(
        "SELECT response FROM commands WHERE command_id=?",
        payload.commandId,
      ),
    ][0];
    if (duplicate) {
      // 回执里有提交者的手牌，只能还给提交者本人。
      const original = JSON.parse(duplicate.response) as {
        readonly view?: { readonly seat?: Seat };
      };
      return subjectSeat && original.view?.seat === subjectSeat
        ? json(original)
        : json({ error: "command_id_conflict" }, 409);
    }
    let session: TableSession;
    try {
      session = await this.restore(meta);
    } catch {
      return this.unavailableState();
    }
    if (!subjectSeat) return json({ error: "forbidden" }, 403);
    if (this.botControlled(subjectSeat))
      return json({ error: "seat_under_bot_control" }, 409);
    if (payload.expectedEventSequence !== session.stream.events.length - 1)
      return json(
        {
          error: "event_sequence_conflict",
          eventSequence: session.stream.events.length - 1,
        },
        409,
      );
    const finished = this.finishedError(session);
    if (finished) return finished;
    if (
      (payload.kind === "tribute" || payload.kind === "return") &&
      Array.isArray(payload.cardIds) &&
      payload.cardIds.length === 1 &&
      typeof payload.cardIds[0] === "string"
    ) {
      return this.submitTributeCard({
        meta,
        session,
        seat: subjectSeat,
        kind: payload.kind,
        cardId: payload.cardIds[0],
        strategy,
        commandId: payload.commandId,
        now: payload.now,
      });
    }
    // 贡牌没完成就出牌，会在交换后被覆盖。
    if (session.match.tributePhase !== "ready")
      return json({ error: "tribute_pending" }, 409);
    if (session.game.state.current !== subjectSeat)
      return json({ error: "not_your_turn" }, 409);
    let action: TurnAction | undefined;
    if (payload.kind === "pass") action = { type: "pass", actor: subjectSeat };
    if (
      payload.kind === "play" &&
      Array.isArray(payload.cardIds) &&
      payload.cardIds.every((id) => typeof id === "string")
    )
      action = getSelectedPlayActions(session.game, payload.cardIds)[0];
    if (!action) return json({ error: "invalid_action" }, 422);
    const result = applyTableSessionAction(session, action);
    if (!result.ok) return json({ error: result.code }, 422);
    const eventSequence = result.session.stream.events.length - 1;
    return this.commit({
      meta,
      session: result.session,
      stored: { kind: "action", action },
      commandId: payload.commandId,
      response: {
        acknowledged: true,
        accepted: true,
        commandId: payload.commandId,
        eventSequence,
        appliedEventSequence: eventSequence,
        appliedCardIds: action.type === "play" ? action.cardIds : [],
        view: view(result.session, subjectSeat, meta.gameId),
      },
      now: payload.now,
    });
  }
}

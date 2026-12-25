import type { Card, Seat, TableStrategyId } from "@card-game/guandan-core";

export const MULTIPLAYER_PROTOCOL_VERSION = "p3-ws-v1";
const HEARTBEAT_INTERVAL_MS = 10_000;
const LOCAL_RECOVERY_RETRY_DELAY_MS = 400;

export interface RoomSeatProjection {
  readonly seat: Seat;
  readonly controller: "human" | "bot";
  readonly displayName?: string;
  readonly strategy?: TableStrategyId;
  readonly ready: boolean;
  readonly isHost?: boolean;
}

export interface RoomProjection {
  readonly roomId: string;
  readonly phase: "lobby" | "started";
  readonly seats: readonly RoomSeatProjection[];
  /** 整桌的机器人和“提示”共用的策略，由房主选择。 */
  readonly botStrategy: TableStrategyId;
  /** 本人坐哪，由服务端告知；大厅里不能靠“谁是房主”去猜。 */
  readonly viewerSeat?: Seat;
}

interface RoomResponse {
  readonly room: RoomProjection;
  readonly viewerSeat?: Seat;
}

export interface GameProjection {
  readonly gameId?: string;
  /** 房间当前的机器人策略；开局后只刷新牌局，房主换了策略要靠它告诉其他人。 */
  readonly botStrategy?: TableStrategyId;
  readonly seat: Seat;
  readonly eventSequence: number;
  readonly hand: readonly Card[];
  readonly current: Seat;
  readonly remainingCardCounts: Readonly<Record<Seat, number>>;
  readonly levelRank?: Card["rank"];
  /** Explicitly public match facts; never a TableSession or another seat's hand. */
  readonly match?: {
    readonly roundNumber: number;
    readonly levels: Readonly<{
      readonly northSouth: Card["rank"];
      readonly eastWest: Card["rank"];
    }>;
    readonly activeLevelTeam: "northSouth" | "eastWest";
    readonly previousFinish?: readonly Seat[];
    readonly tributeSummary: readonly string[];
    readonly tributeHint: string;
    /** 打过 A、赢得整场的一方；只在整场结束后出现。 */
    readonly winner?: "northSouth" | "eastWest";
  };
  /** 仅在本人需要完成进贡或还贡时出现的权威可选实体牌。 */
  readonly tributeAction?: {
    readonly kind: "tribute" | "return";
    readonly cardIds: readonly string[];
  };
  readonly positions?: Readonly<Record<"bottom" | "left" | "top" | "right", Seat>>;
  readonly leader?: Seat;
  readonly passes?: readonly Seat[];
  readonly finished?: readonly Seat[];
  readonly publicActions?: readonly {
    readonly actor: Seat;
    readonly type: "play" | "pass";
    readonly cards: readonly Card[];
    readonly wildcardAs: Readonly<Record<string, { readonly rank: Card["rank"] }>>;
  }[];
  /** Public actions from a just-cleared trick, shown briefly before the next lead. */
  readonly completedTrickActions?: readonly {
    readonly actor: Seat;
    readonly type: "play" | "pass";
    readonly cards: readonly Card[];
    readonly wildcardAs: Readonly<Record<string, { readonly rank: Card["rank"] }>>;
  }[];
  /** 本局结束后各家亮出的剩牌；手里没牌的不在其中，本局未结束时没有这一项。 */
  readonly revealedHands?: Readonly<Partial<Record<Seat, readonly Card[]>>>;
  /** 本局结束后已点“继续”的座位；在线真人都点过才发下一局。 */
  readonly continuedSeats?: readonly Seat[];
  /** The currently winning public play; never a private hand projection. */
  readonly highestPlay?: {
    readonly actor: Seat;
    readonly cards: readonly Card[];
    readonly wildcardAs: Readonly<Record<string, { readonly rank: Card["rank"] }>>;
    /** 由权威规则引擎确定的公开牌型名称，例如“单张”或“对子”。 */
    readonly patternLabel?: string;
  };
  /** 轮到本人且可以过牌。出的牌是否合法由服务端判定，不再下发全部合法出牌。 */
  readonly canPass?: boolean;
  /** 还没交贡牌或还贡牌的座位；存在时所有人都要等，不能出牌。 */
  readonly tributeWaitingSeats?: readonly Seat[];
  /** 服务端用机器人同款策略给本人的出牌建议；空数组表示建议过牌。 */
  readonly hintCardIds?: readonly string[];
}

export interface MultiplayerClient {
  createSession(): Promise<void>;
  createRoom(input: {
    readonly displayName: string;
    readonly seat: Seat;
    readonly botStrategy: TableStrategyId;
  }): Promise<{
    readonly room: RoomProjection;
    readonly inviteCode: string;
  }>;
  joinRoom(input: {
    readonly roomId: string;
    readonly inviteCode: string;
    readonly displayName: string;
    readonly seat: Seat;
  }): Promise<{ readonly room: RoomProjection }>;
  getRoom(roomId: string): Promise<RoomProjection>;
  ready(roomId: string): Promise<RoomProjection>;
  start(roomId: string): Promise<RoomProjection>;
  /** 仅房主可用；大厅里和对局中都可以换，从机器人的下一手起生效。 */
  setBotStrategy(roomId: string, botStrategy: TableStrategyId): Promise<RoomProjection>;
  /** 局末看完了，可以发下一局；重复提交无副作用。 */
  continueRound(input: {
    readonly roomId: string;
    readonly expectedEventSequence: number;
  }): Promise<void>;
  closeRoom(roomId: string): Promise<void>;
  leaveRoom(roomId: string): Promise<void>;
  restartMatch(input: {
    readonly roomId: string;
    readonly clientCommandId: string;
    readonly expectedEventSequence: number;
  }): Promise<RoomProjection>;
  restartRound(input: {
    readonly roomId: string;
    readonly clientCommandId: string;
    readonly expectedEventSequence: number;
  }): Promise<RoomProjection>;
  getGameView(roomId: string): Promise<GameProjection>;
  submitAction(input: {
    readonly roomId: string;
    readonly commandId: string;
    readonly expectedEventSequence: number;
    readonly kind: "pass" | "play" | "tribute" | "return";
    readonly cardIds?: readonly string[];
  }): Promise<{
    readonly accepted: true;
    readonly commandId: string;
    readonly eventSequence: number;
    readonly appliedEventSequence: number;
    readonly appliedCardIds: readonly string[];
    readonly view: GameProjection;
  }>;
  /** Local-only recovery for a missed Durable Object bot alarm. */
  nudgeRoom?(roomId: string): Promise<void>;
  connect(input: {
    readonly roomId: string;
    readonly lastEventSequence: number;
    readonly onEvent: (eventSequence?: number) => void;
    readonly onStatus: (status: "connected" | "disconnected" | "error") => void;
    readonly onRoomClosed?: () => void;
  }): () => void;
}

type FetchLike = typeof fetch;

function roomFrom(response: RoomResponse): RoomProjection {
  return response.viewerSeat
    ? { ...response.room, viewerSeat: response.viewerSeat }
    : response.room;
}

function apiOrigin(): string {
  return import.meta.env.VITE_MULTIPLAYER_API_ORIGIN?.replace(/\/$/u, "") ?? "";
}

function isLocalWorkerRestart(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith("http_503:") &&
    error.message.includes("worker restarted mid-request")
  );
}

async function responseJson<T>(response: Response): Promise<T> {
  const rawBody = await response.text();
  let body: T;
  try {
    body = rawBody ? (JSON.parse(rawBody) as T) : ({} as T);
  } catch {
    const detail = rawBody.replace(/\s+/gu, " ").trim().slice(0, 160);
    throw new Error(
      response.ok
        ? "invalid_server_response"
        : `http_${response.status}${detail ? `: ${detail}` : ""}`
    );
  }
  if (!response.ok) {
    const error = (body as T & { readonly error?: string }).error;
    throw new Error(error ?? `http_${response.status}`);
  }
  return body;
}

async function retryAfterLocalWorkerRestart<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isLocalWorkerRestart(error)) throw error;
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, LOCAL_RECOVERY_RETRY_DELAY_MS);
    });
    return operation();
  }
}

export function createHttpMultiplayerClient(fetchImpl: FetchLike = fetch): MultiplayerClient {
  const request = async <T>(path: string, init?: RequestInit): Promise<T> =>
    responseJson<T>(
      await fetchImpl(`${apiOrigin()}${path}`, {
        credentials: "include",
        ...init,
        headers: { "content-type": "application/json", ...init?.headers }
      })
    );
  const post = <T>(path: string, body: unknown) =>
    request<T>(path, { method: "POST", body: JSON.stringify(body) });
  return {
    async createSession() {
      await post("/v1/session", {});
    },
    async createRoom(input) {
      const result = await post<RoomResponse & { readonly inviteCode: string }>("/v1/rooms", input);
      return { room: roomFrom(result), inviteCode: result.inviteCode };
    },
    async joinRoom(input) {
      const { roomId, ...body } = input;
      return { room: roomFrom(await post<RoomResponse>(`/v1/rooms/${roomId}/join`, body)) };
    },
    async getRoom(roomId) {
      return roomFrom(await request<RoomResponse>(`/v1/rooms/${roomId}/view`));
    },
    async ready(roomId) {
      return roomFrom(await post<RoomResponse>(`/v1/rooms/${roomId}/ready`, {}));
    },
    async start(roomId) {
      return roomFrom(await post<RoomResponse>(`/v1/rooms/${roomId}/start`, {}));
    },
    async setBotStrategy(roomId, botStrategy) {
      return roomFrom(
        await post<RoomResponse>(`/v1/rooms/${roomId}/bot-strategy`, { botStrategy })
      );
    },
    async continueRound({ roomId, expectedEventSequence }) {
      await retryAfterLocalWorkerRestart(() =>
        post(`/v1/rooms/${roomId}/continue-round`, { expectedEventSequence })
      );
    },
    async closeRoom(roomId) {
      await post(`/v1/rooms/${roomId}/close`, {});
    },
    async leaveRoom(roomId) {
      await post(`/v1/rooms/${roomId}/leave`, {});
    },
    async restartMatch(input) {
      const { roomId, ...body } = input;
      return roomFrom(await post<RoomResponse>(`/v1/rooms/${roomId}/restart-match`, body));
    },
    async restartRound(input) {
      const { roomId, ...body } = input;
      return roomFrom(await post<RoomResponse>(`/v1/rooms/${roomId}/restart-round`, body));
    },
    async getGameView(roomId) {
      return request<GameProjection>(`/v1/rooms/${roomId}/game-view`);
    },
    submitAction(input) {
      const { roomId, ...body } = input;
      // Authority persists responses by commandId, so repeating this exact
      // request cannot apply a card action twice after a local Worker restart.
      return retryAfterLocalWorkerRestart(() =>
        post<{
          readonly accepted: true;
          readonly commandId: string;
          readonly eventSequence: number;
          readonly appliedEventSequence: number;
          readonly appliedCardIds: readonly string[];
          readonly view: GameProjection;
        }>(`/v1/rooms/${roomId}/actions`, body)
      );
    },
    async nudgeRoom(roomId) {
      if (!import.meta.env.DEV) return;
      // This explicitly asks Room to reconcile a bot task whose local alarm
      // may have been lost; ordinary websocket heartbeats only refresh liveness.
      await retryAfterLocalWorkerRestart(() =>
        post(`/v1/rooms/${roomId}/presence`, { connected: true, recover: true })
      );
    },
    connect(input) {
      const origin = apiOrigin() || window.location.origin;
      const url = new URL(`/v1/rooms/${input.roomId}/realtime`, origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      let heartbeat: number | undefined;
      // 主动断开后，旧连接晚到的事件不能再影响已经建立的新连接。
      let disposed = false;
      socket.addEventListener("open", () => {
        if (disposed) return;
        input.onStatus("connected");
        socket.send(
          JSON.stringify({
            type: "hello",
            protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
            roomId: input.roomId,
            payload: { lastEventSequence: input.lastEventSequence }
          })
        );
        heartbeat = window.setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          socket.send(
            JSON.stringify({
              type: "heartbeat",
              protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
              roomId: input.roomId,
              payload: {}
            })
          );
        }, HEARTBEAT_INTERVAL_MS);
      });
      socket.addEventListener("message", (event) => {
        if (disposed) return;
        try {
          const message = JSON.parse(String(event.data)) as {
            readonly type?: string;
            readonly payload?: { readonly eventSequence?: unknown };
          };
          // RealtimeRoom has its own relay sequence.  It is deliberately not
          // the Authority event sequence used to submit an action, so never
          // feed it into the caller's optimistic command revision.  A fresh
          // personal projection supplies that revision after the notification.
          if (message.type === "roomClosed") input.onRoomClosed?.();
          else if (message.type === "roomChanged" || message.type === "serverEvent")
            input.onEvent();
        } catch {
          input.onStatus("error");
        }
      });
      socket.addEventListener("close", (event) => {
        if (heartbeat !== undefined) window.clearInterval(heartbeat);
        if (disposed) return;
        if (event.code === 1000 && event.reason === "room closed") {
          input.onRoomClosed?.();
          return;
        }
        input.onStatus("disconnected");
      });
      socket.addEventListener("error", () => {
        if (!disposed) input.onStatus("error");
      });
      return () => {
        disposed = true;
        if (heartbeat !== undefined) window.clearInterval(heartbeat);
        socket.close(1000);
      };
    }
  };
}

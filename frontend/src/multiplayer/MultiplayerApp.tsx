import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_TABLE_STRATEGY,
  isRoundOver,
  type Seat,
  type TableStrategyId
} from "@card-game/guandan-core";
import {
  createHttpMultiplayerClient,
  type GameProjection,
  type MultiplayerClient,
  type RoomProjection
} from "./client";
import { finishSummary } from "../components/table/finish-summary";
import { RulesDialog } from "../components/table/RulesDialog";
import { StrategySelect } from "../components/table/StrategySelect";
import { useContinueOnInput } from "../components/table/useContinueOnInput";
import { MultiplayerTable } from "./MultiplayerTable";

const PRESET_NAMES = [
  "曹操",
  "刘备",
  "孙权",
  "周瑜",
  "诸葛亮",
  "关羽",
  "张飞",
  "赵云",
  "貂蝉",
  "小乔",
  "甄宓"
] as const;
const SEATS: readonly Seat[] = ["south", "east", "north", "west"];
const SEAT_LABEL: Record<Seat, string> = { south: "南", east: "东", north: "北", west: "西" };

function createClientCommandId(): string {
  try {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    // `randomUUID()` is restricted to secure contexts. LAN development uses
    // plain HTTP, where `getRandomValues()` remains available.
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

function botName(seat: Seat, seats: RoomProjection["seats"]): string {
  const index = seats
    .filter((item) => item.controller === "bot")
    .findIndex((item) => item.seat === seat);
  return `机器人${String.fromCharCode("A".charCodeAt(0) + Math.max(index, 0))}`;
}

function messageFor(error: unknown): string {
  const code = error instanceof Error ? error.message : "network_request_failed";
  const messages: Record<string, string> = {
    event_sequence_conflict: "动作未提交：牌局状态已更新，已同步最新牌桌，请重新选择。",
    invalid_action: "所选牌组不是当前可出的合法牌，请重新选择。",
    not_your_turn: "动作未提交：现在还没轮到你出牌。",
    seat_under_bot_control: "动作未提交：该座位正由机器人托管，本动作结束后会自动恢复。",
    tribute_pending: "还有玩家没完成进贡或还贡，请稍候。",
    match_over: "整场比赛已经结束，请由房主重新开赛。",
    round_over: "本局已经结束，请点击继续。",
    invalid_tribute_card: "这张牌不能用来进贡或还贡，请重新选择。",
    invalid_invite: "邀请码不正确。",
    room_not_found: "找不到这个房间，可能已经关闭。",
    room_closed: "房间已经关闭。",
    room_expired: "房间已经过期。",
    not_in_room: "你已不在这个房间，可以用邀请码重新加入。",
    room_already_started: "这个房间已经开局，不能再加入。",
    room_full: "房间已满。",
    seat_unavailable: "这个座位已经有人，请换一个座位。",
    display_name_in_use: "这个名称已被房间里的人使用，请换一个。",
    invalid_display_name: "名称需为 2–16 个文字或数字。",
    players_not_ready: "还有玩家没准备好。",
    network_request_failed: "提交失败：无法连接权威服务端。"
  };
  return messages[code] ?? `操作失败：${code}`;
}

/** 这些错误重试也不会好，自动重连应当停止。 */
const PERMANENT_ROOM_ERRORS = new Set([
  "not_in_room",
  "room_closed",
  "room_expired",
  "room_not_found",
  "unauthorized"
]);
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000] as const;
const RECONNECTING_NOTICE = "连接已断开，正在自动重连。";

/**
 * 同一时间只取一次数据；进行中又收到更新通知时，结束后再补取一次。
 * 直接丢弃后来的通知，界面会停在旧状态，直到下一次通知才恢复。
 */
function coalesce(load: (id: string) => Promise<void>): (id: string) => Promise<void> {
  let active: Promise<void> | undefined;
  let again = false;
  const run = async (id: string) => {
    do {
      again = false;
      try {
        await load(id);
      } catch (error) {
        if (!again) throw error;
      }
    } while (again);
  };
  return (id) => {
    if (active) again = true;
    else
      active = run(id).finally(() => {
        active = undefined;
      });
    return active;
  };
}

export function MultiplayerApp({
  client: suppliedClient,
  onExit,
  initialRoomId,
  onRoomChange
}: {
  readonly client?: MultiplayerClient;
  readonly onExit: () => void;
  readonly initialRoomId?: string;
  readonly onRoomChange?: (roomId: string | undefined) => void;
}) {
  const client = useMemo(() => suppliedClient ?? createHttpMultiplayerClient(), [suppliedClient]);
  const [displayName, setDisplayName] = useState<string>(PRESET_NAMES[0]);
  const [customName, setCustomName] = useState("");
  const [seat, setSeat] = useState<Seat>("south");
  /** 建房前先选好的策略；进入房间后以房间的为准。 */
  const [draftStrategy, setDraftStrategy] = useState<TableStrategyId>(DEFAULT_TABLE_STRATEGY);
  const [strategyPending, setStrategyPending] = useState(false);
  const [roomId, setRoomId] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [room, setRoom] = useState<RoomProjection>();
  const [game, setGame] = useState<GameProjection>();
  const [tableExited, setTableExited] = useState(false);
  const [connection, setConnection] = useState<"idle" | "connected" | "disconnected" | "error">(
    "idle"
  );
  const [connectionEpoch, setConnectionEpoch] = useState(0);
  const [lobbyPending, setLobbyPending] = useState(false);
  const [eventSequence, setEventSequence] = useState(0);
  const [actionPending, setActionPending] = useState(false);
  const [restartPending, setRestartPending] = useState(false);
  const eventSequenceRef = useRef(0);
  const roomPhaseRef = useRef<RoomProjection["phase"] | undefined>(undefined);
  const reconnectAttemptRef = useRef(0);
  const lobbyPendingRef = useRef(false);
  const latestGameProjectionRef = useRef<{
    readonly gameId?: string;
    readonly eventSequence: number;
  }>({
    eventSequence: -1
  });
  const tableExitedRef = useRef(false);
  const [notice, setNotice] = useState("请选择名称后创建或加入房间。");
  const [rulesOpen, setRulesOpen] = useState(false);
  const [handLayout, setHandLayout] = useState<"stacked" | "flat">("stacked");
  const name = displayName === "custom" ? customName.trim() : displayName;
  const viewerSeat = game?.seat ?? room?.viewerSeat ?? seat;
  const hasRoom = Boolean(room);
  const isHost = room?.seats.find((item) => item.seat === viewerSeat)?.isHost === true;
  const viewerReady = room?.seats.find((item) => item.seat === viewerSeat)?.ready === true;
  const allPlayersReady = room?.seats.every((item) => item.ready) === true;
  /** 一局刚打完：在线真人都点过“继续”，服务端才发下一局；整场结束则停在这里。 */
  const roundOver = isRoundOver(game?.finished ?? []);
  const hasContinued = game?.continuedSeats?.includes(viewerSeat) === true;
  const continuePendingRef = useRef(false);
  const displayedFinish = roundOver ? game?.finished : game?.match?.previousFinish;
  const matchSeatName = (logicalSeat: Seat) => {
    if (logicalSeat === viewerSeat) return `${SEAT_LABEL[logicalSeat]}（你）`;
    const seated = room?.seats.find((item) => item.seat === logicalSeat);
    return `${SEAT_LABEL[logicalSeat]}（${
      seated?.controller === "bot" ? "机器人" : (seated?.displayName ?? "玩家")
    }）`;
  };

  const applyGameProjection = useCallback((nextGame: GameProjection) => {
    if (tableExitedRef.current) return;
    const latest = latestGameProjectionRef.current;
    const sameGame = latest.gameId === nextGame.gameId;
    // A realtime notification can start a projection read just before an action
    // completes. Never let that older read overwrite the acknowledged action.
    if (sameGame && nextGame.eventSequence < latest.eventSequence) return;
    latestGameProjectionRef.current = {
      gameId: nextGame.gameId,
      eventSequence: nextGame.eventSequence
    };
    eventSequenceRef.current = nextGame.eventSequence;
    setGame(nextGame);
    setEventSequence(nextGame.eventSequence);
    const { botStrategy } = nextGame;
    if (botStrategy)
      setRoom((current) =>
        current && current.botStrategy !== botStrategy ? { ...current, botStrategy } : current
      );
  }, []);

  const refreshGameProjection = useMemo(
    () => coalesce((id) => client.getGameView(id).then(applyGameProjection)),
    [applyGameProjection, client]
  );

  const refreshRoom = useMemo(
    () =>
      coalesce(async (id) => {
        const next = await client.getRoom(id);
        // A delayed lobby projection from a selection refresh must not take an
        // already-started room back to the lobby screen.
        setRoom((current) =>
          current?.roomId === next.roomId && current.phase === "started" && next.phase === "lobby"
            ? current
            : next
        );
        if (next.phase === "started") {
          await refreshGameProjection(id);
          setNotice((current) =>
            current.includes("创建或加入房间") ? "已恢复房间连接。" : current
          );
        }
      }),
    [client, refreshGameProjection]
  );

  useEffect(() => {
    roomPhaseRef.current = room?.phase;
  }, [room?.phase]);

  useEffect(() => {
    if (!initialRoomId || room) return;
    setRoomId(initialRoomId);
    void refreshRoom(initialRoomId).catch((error) => setNotice(messageFor(error)));
  }, [initialRoomId, refreshRoom, room]);

  useEffect(() => {
    eventSequenceRef.current = eventSequence;
  }, [eventSequence]);

  useEffect(() => {
    if (!roomId || !hasRoom) return;
    const refresh = () => {
      const refreshed =
        roomPhaseRef.current === "started" && !tableExitedRef.current
          ? refreshGameProjection(roomId)
          : refreshRoom(roomId);
      void refreshed.catch((error) => setNotice(messageFor(error)));
    };
    return client.connect({
      roomId,
      lastEventSequence: eventSequenceRef.current,
      onStatus: (status) => {
        setConnection(status);
        if (status !== "connected") return;
        reconnectAttemptRef.current = 0;
        setNotice((current) => (current === RECONNECTING_NOTICE ? "已重新连接。" : current));
        // 断线期间的更新通知收不到，连上后主动取一次最新状态。
        refresh();
      },
      onRoomClosed: onExit,
      onEvent: (sequence) => {
        if (Number.isInteger(sequence)) setEventSequence(sequence as number);
        refresh();
      }
    });
  }, [client, connectionEpoch, hasRoom, onExit, refreshGameProjection, refreshRoom, roomId]);

  // 断线后自动重连：先确认房间还在、座位还在，再建立新连接。
  useEffect(() => {
    if (!roomId || !hasRoom || (connection !== "disconnected" && connection !== "error")) return;
    let timer: number | undefined;
    let cancelled = false;
    const schedule = () => {
      const attempt = reconnectAttemptRef.current++;
      timer = window.setTimeout(
        () => {
          refreshRoom(roomId)
            .then(() => {
              if (!cancelled) setConnectionEpoch((current) => current + 1);
            })
            .catch((error: unknown) => {
              if (cancelled) return;
              if (error instanceof Error && PERMANENT_ROOM_ERRORS.has(error.message))
                setNotice(messageFor(error));
              else schedule();
            });
        },
        RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]
      );
    };
    setNotice(RECONNECTING_NOTICE);
    schedule();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [connection, connectionEpoch, hasRoom, refreshRoom, roomId]);

  useEffect(() => {
    if (!import.meta.env.DEV || room?.phase !== "started" || !roomId || !game) return;
    // 等真人交贡牌或整场已结束时，机器人本来就不该行动。
    if (game.tributeWaitingSeats?.length || game.match?.winner) return;
    // 局末要等真人点“继续”；自己点过还没动静，可能是在等断线的人满十秒，那也靠闹钟。
    if (
      roundOver
        ? !hasContinued
        : room.seats.find((item) => item.seat === game.current)?.controller !== "bot"
    )
      return;

    const observedGameId = game.gameId;
    const observedSequence = game.eventSequence;
    // Wrangler/Miniflare may cancel a local DO alarm.  This is deliberately a
    // single delayed recovery per bot turn (or per finished round, where
    // the grace period of a disconnected player is also alarm-driven), not a websocket heartbeat poll:
    // it preserves the visible 0.8–1.34s bot think time and avoids flooding
    // Room with overlapping presence requests.
    const recover = () => {
      if (!client.nudgeRoom) return;
      void client
        .nudgeRoom(roomId)
        .then(() => client.getGameView(roomId))
        .then((nextGame) => {
          applyGameProjection(nextGame);
          if (
            !roundOver &&
            nextGame.gameId === observedGameId &&
            nextGame.eventSequence === observedSequence
          )
            setNotice("本地机器人仍在等待调度；将由下一次房间事件继续恢复。");
        })
        .catch(() => {
          // This is only the development-only alarm recovery path.  A failed
          // recovery nudge must not be presented as a player operation failure.
          setNotice("本地机器人调度正在恢复，请稍候。");
        });
    };
    const timer = window.setTimeout(recover, roundOver ? 11_000 : 1_600);
    return () => window.clearTimeout(timer);
  }, [applyGameProjection, client, game, hasContinued, room, roomId, roundOver]);

  const withSession = async (operation: () => Promise<void>) => {
    if (lobbyPendingRef.current) return;
    lobbyPendingRef.current = true;
    setLobbyPending(true);
    try {
      await client.createSession();
      await operation();
    } catch (error) {
      setNotice(messageFor(error));
    } finally {
      lobbyPendingRef.current = false;
      setLobbyPending(false);
    }
  };

  const create = () =>
    void withSession(async () => {
      const created = await client.createRoom({
        displayName: name,
        seat,
        botStrategy: draftStrategy
      });
      setRoomId(created.room.roomId);
      onRoomChange?.(created.room.roomId);
      setInviteCode(created.inviteCode);
      setRoom(created.room);
      setNotice("房间已创建，请把邀请码发给其他玩家。");
    });
  const join = () =>
    void withSession(async () => {
      const joined = await client.joinRoom({ roomId, inviteCode, displayName: name, seat });
      setRoom(joined.room);
      onRoomChange?.(roomId);
      setNotice("已加入房间，等待其他玩家准备。");
    });

  const run = (operation: () => Promise<RoomProjection>, success: string) => {
    if (lobbyPendingRef.current) return;
    lobbyPendingRef.current = true;
    setLobbyPending(true);
    void operation()
      .then(async (next) => {
        setRoom(next);
        if (next.phase === "started") {
          tableExitedRef.current = false;
          setTableExited(false);
          const nextGame = await client.getGameView(next.roomId);
          applyGameProjection(nextGame);
        }
        setNotice(success);
      })
      .catch((error) => setNotice(messageFor(error)))
      .finally(() => {
        lobbyPendingRef.current = false;
        setLobbyPending(false);
      });
  };

  const submit = (kind: "pass" | "play" | "tribute" | "return", cardIds?: readonly string[]) => {
    if (!roomId || !game || actionPending) return;
    const commandId = createClientCommandId();
    const submittedCardIds = kind === "pass" ? [] : [...(cardIds ?? [])];
    setActionPending(true);
    setNotice(
      kind === "pass"
        ? "正在提交过牌。"
        : kind === "tribute"
          ? "正在提交进贡牌。"
          : kind === "return"
            ? "正在提交还贡牌。"
            : "正在提交出牌。"
    );
    void client
      .submitAction({
        roomId,
        commandId,
        expectedEventSequence: game.eventSequence,
        kind,
        ...(kind !== "pass" ? { cardIds: submittedCardIds } : {})
      })
      .then((result) => {
        if (
          result.commandId !== commandId ||
          !result.accepted ||
          result.appliedEventSequence !== result.eventSequence ||
          result.appliedCardIds.length !== submittedCardIds.length ||
          !result.appliedCardIds.every((cardId) => submittedCardIds.includes(cardId))
        ) {
          setNotice("严重一致性错误：权威动作与本次提交不一致，已停止将其视为成功。");
          return;
        }
        applyGameProjection(result.view);
        setNotice(
          kind === "pass"
            ? "已过牌。"
            : kind === "tribute"
              ? "已完成进贡。"
              : kind === "return"
                ? "已完成还贡。"
                : "已出牌。"
        );
      })
      .catch((error) => {
        setNotice(messageFor(error));
        void refreshGameProjection(roomId).catch(() => undefined);
      })
      .finally(() => setActionPending(false));
  };
  // 局末面板上只显示这之后的新消息（断线、提交失败），不留上一手的“已出牌”。
  useEffect(() => {
    if (roundOver) setNotice("");
  }, [roundOver]);
  const continueRound = () => {
    if (!roomId || !game || continuePendingRef.current) return;
    continuePendingRef.current = true;
    void client
      .continueRound({ roomId, expectedEventSequence: game.eventSequence })
      .catch((error) => {
        // 牌局已经往前走了：不算失败，取到最新牌桌就好。
        if (error instanceof Error && error.message === "event_sequence_conflict") return;
        setNotice(messageFor(error));
      })
      .then(() => refreshGameProjection(roomId))
      .catch((error) => setNotice(messageFor(error)))
      .finally(() => {
        continuePendingRef.current = false;
      });
  };
  useContinueOnInput(
    roundOver && !game?.match?.winner && !hasContinued && !rulesOpen,
    continueRound
  );
  const restart = (kind: "match" | "round") => {
    if (!roomId || !game || !isHost || restartPending) return;
    setRestartPending(true);
    setNotice(kind === "match" ? "正在重新开赛。" : "正在重开本局。");
    const submitRestart = (expectedEventSequence: number) => {
      const input = {
        roomId,
        clientCommandId: createClientCommandId(),
        expectedEventSequence
      };
      return kind === "match" ? client.restartMatch(input) : client.restartRound(input);
    };
    // A bot event can advance the authority sequence in the short interval
    // between rendering the host control and clicking it.  Refresh the public
    // personal projection and retry that *host command* once with the current
    // revision; never silently reuse a stale revision.
    const restartWithFreshRevision = async () => {
      try {
        return await submitRestart(game.eventSequence);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "event_sequence_conflict") throw error;
        const current = await client.getGameView(roomId);
        applyGameProjection(current);
        return submitRestart(current.eventSequence);
      }
    };
    void restartWithFreshRevision()
      .then(async (next) => {
        setRoom(next);
        const nextGame = await client.getGameView(roomId);
        applyGameProjection(nextGame);
        setNotice(kind === "match" ? "已重新开赛。" : "已重开本局。");
      })
      .catch((error) => setNotice(messageFor(error)))
      .finally(() => {
        setActionPending(false);
        setRestartPending(false);
      });
  };
  const changeStrategy = (next: TableStrategyId) => {
    if (!room) return setDraftStrategy(next);
    if (!isHost || strategyPending) return;
    setStrategyPending(true);
    void client
      .setBotStrategy(room.roomId, next)
      .then(async (updated) => {
        setRoom(updated);
        // 提示由服务端按房间策略给出，换策略后要重新取。
        if (updated.phase === "started" && !tableExitedRef.current)
          await refreshGameProjection(updated.roomId);
        setNotice(`机器人和提示已改用 ${updated.botStrategy}，从下一手起生效。`);
      })
      .catch((error) => setNotice(messageFor(error)))
      .finally(() => setStrategyPending(false));
  };
  const exitTable = () => {
    tableExitedRef.current = true;
    setTableExited(true);
    setGame(undefined);
    setActionPending(false);
    setNotice("已退出牌桌，可在大厅继续管理房间。");
  };
  const continueGame = () => {
    if (!roomId || room?.phase !== "started" || !tableExited || lobbyPending) return;
    setLobbyPending(true);
    void client
      .getGameView(roomId)
      .then((nextGame) => {
        tableExitedRef.current = false;
        setTableExited(false);
        applyGameProjection(nextGame);
        setNotice("已返回牌桌，继续当前牌局。");
      })
      .catch((error) => setNotice(messageFor(error)))
      .finally(() => setLobbyPending(false));
  };
  const exitLobby = () => {
    if (!roomId || !room) return onExit();
    setLobbyPending(true);
    void (isHost ? client.closeRoom(roomId) : client.leaveRoom(roomId))
      .then(onExit)
      .catch((error) => setNotice(messageFor(error)))
      .finally(() => setLobbyPending(false));
  };

  return (
    <main className="multiplayer-app" aria-label="多人联网掼蛋">
      <header>
        <div className="game-title">
          <h1>多人联网掼蛋</h1>
          <StrategySelect
            value={room?.botStrategy ?? draftStrategy}
            onChange={changeStrategy}
            disabled={hasRoom && (!isHost || strategyPending)}
            title={hasRoom && !isHost ? "整桌共用一个策略，由房主选择" : undefined}
          />
        </div>
        <button type="button" onClick={() => setRulesOpen(true)} aria-haspopup="dialog">
          规则
        </button>
        <button
          type="button"
          onClick={() => restart("match")}
          disabled={!game || !isHost || restartPending}
        >
          重新开赛
        </button>
        <button
          type="button"
          onClick={() => restart("round")}
          disabled={!game || !isHost || restartPending || roundOver}
        >
          重开本局
        </button>
        <button
          type="button"
          aria-pressed={handLayout === "flat"}
          onClick={() => setHandLayout((layout) => (layout === "stacked" ? "flat" : "stacked"))}
        >
          {handLayout === "stacked" ? "横排" : "竖排"}
        </button>
        <button type="button" onClick={game ? exitTable : exitLobby}>
          退出
        </button>
      </header>
      {game?.match && displayedFinish ? (
        <section className="round-announcement" aria-label="本局结算与下一局提示">
          <span>{finishSummary(displayedFinish, matchSeatName)}</span>
          <strong>{game.match.tributeHint}</strong>
        </section>
      ) : null}
      {rulesOpen ? <RulesDialog onClose={() => setRulesOpen(false)} /> : null}
      {!game ? (
        <p role="status">
          {notice} 连接：{connection}
        </p>
      ) : null}
      {!room ? (
        <section aria-label="多人大厅" className="multiplayer-lobby">
          <label>
            玩家名称
            <select value={displayName} onChange={(event) => setDisplayName(event.target.value)}>
              {PRESET_NAMES.map((preset) => (
                <option key={preset} value={preset}>
                  {preset}
                </option>
              ))}
              <option value="custom">自定义</option>
            </select>
          </label>
          {displayName === "custom" ? (
            <label>
              自定义名称
              <input value={customName} onChange={(event) => setCustomName(event.target.value)} />
            </label>
          ) : null}
          <label>
            逻辑座位
            <select value={seat} onChange={(event) => setSeat(event.target.value as Seat)}>
              {SEATS.map((item) => (
                <option key={item} value={item}>
                  {SEAT_LABEL[item]}家（{item}）
                </option>
              ))}
            </select>
          </label>
          <button type="button" onClick={create} disabled={!name || lobbyPending}>
            创建房间
          </button>
          <label>
            房间 ID
            <input
              aria-label="房间 ID"
              value={roomId}
              onChange={(event) => setRoomId(event.target.value.trim())}
            />
          </label>
          <label>
            邀请码
            <input
              aria-label="邀请码"
              value={inviteCode}
              onChange={(event) => setInviteCode(event.target.value.trim())}
            />
          </label>
          <button
            type="button"
            onClick={join}
            disabled={!name || !roomId || !inviteCode || lobbyPending}
          >
            加入房间
          </button>
        </section>
      ) : room.phase === "lobby" || tableExited ? (
        <section aria-label="多人房间" className="multiplayer-room">
          <p>房间：{room.roomId}</p>
          {inviteCode ? (
            <p>
              邀请码：<code>{inviteCode}</code>
            </p>
          ) : null}
          {connection === "disconnected" || connection === "error" ? (
            <button type="button" onClick={() => setConnectionEpoch((current) => current + 1)}>
              重新连接
            </button>
          ) : null}
          <div className="multiplayer-seats" aria-label="逻辑座位">
            {room.seats.map((item) => (
              <article key={item.seat} data-seat={item.seat}>
                <strong>
                  {item.controller === "bot" ? botName(item.seat, room.seats) : item.displayName}
                </strong>
                <span>{item.ready ? " 已准备" : " 未准备"}</span>
              </article>
            ))}
          </div>
          {tableExited && room.phase === "started" ? (
            <button type="button" onClick={continueGame} disabled={lobbyPending}>
              继续游戏
            </button>
          ) : null}
          {room.phase === "lobby" ? (
            <button
              type="button"
              onClick={() =>
                viewerReady && isHost
                  ? run(() => client.start(roomId), "牌局已开始。")
                  : run(() => client.ready(roomId), "已准备。")
              }
              disabled={lobbyPending || (viewerReady && (!isHost || !allPlayersReady))}
            >
              {lobbyPending
                ? "正在提交…"
                : viewerReady
                  ? isHost
                    ? "开始游戏"
                    : "已准备，等待房主开始"
                  : "准备"}
            </button>
          ) : null}
        </section>
      ) : game ? (
        <MultiplayerTable
          game={game}
          seats={room.seats}
          onPass={() => submit("pass")}
          onPlay={(cardIds) => submit("play", cardIds)}
          onTribute={(kind, cardId) => submit(kind, [cardId])}
          onRestartMatch={isHost ? () => restart("match") : undefined}
          restartPending={restartPending}
          handLayout={handLayout}
          actionPending={actionPending}
          notice={notice}
        />
      ) : null}
    </main>
  );
}

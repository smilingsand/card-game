import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TABLE_RULES_VERSION } from "@card-game/guandan-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttpMultiplayerClient, type MultiplayerClient, type RoomProjection } from "./client";
import { MultiplayerApp } from "./MultiplayerApp";
import { projectSeatsForViewer } from "./seat-projection";

const room: RoomProjection = {
  roomId: "room-123",
  phase: "lobby",
  botStrategy: "tactical-v2",
  seats: [
    { seat: "south", controller: "human", displayName: "曹操", ready: false, isHost: true },
    { seat: "east", controller: "bot", strategy: "tactical-v2", ready: true },
    { seat: "north", controller: "bot", strategy: "tactical-v2", ready: true },
    { seat: "west", controller: "bot", strategy: "tactical-v2", ready: true }
  ]
};

const startedRoom: RoomProjection = { ...room, phase: "started" };
const readyRoom: RoomProjection = {
  ...room,
  seats: room.seats.map((item) => (item.seat === "south" ? { ...item, ready: true } : item))
};
const testCommandId = "00000000-0000-4000-8000-000000000001";
const startedGame = {
  seat: "south" as const,
  eventSequence: 0,
  hand: [
    { id: "card-1", deckIndex: 0, rank: "A" as const, suit: "spades" as const },
    { id: "card-2", deckIndex: 0, rank: "A" as const, suit: "hearts" as const }
  ],
  current: "south" as const,
  leader: "south" as const,
  remainingCardCounts: { south: 27, east: 27, north: 27, west: 27 }
};

function fakeClient(): MultiplayerClient {
  return {
    createSession: vi.fn().mockResolvedValue(undefined),
    createRoom: vi.fn().mockResolvedValue({ room, inviteCode: "invite-123" }),
    joinRoom: vi.fn(),
    getRoom: vi.fn().mockResolvedValue(room),
    ready: vi.fn().mockResolvedValue(readyRoom),
    start: vi.fn().mockResolvedValue(room),
    setBotStrategy: vi
      .fn()
      .mockImplementation((_id, botStrategy) => Promise.resolve({ ...room, botStrategy })),
    closeRoom: vi.fn().mockResolvedValue(undefined),
    leaveRoom: vi.fn().mockResolvedValue(undefined),
    restartMatch: vi.fn().mockResolvedValue(startedRoom),
    restartRound: vi.fn().mockResolvedValue(startedRoom),
    getGameView: vi.fn(),
    submitAction: vi.fn(),
    continueRound: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockReturnValue(() => undefined)
  };
}

async function readyAndStart() {
  fireEvent.click(screen.getByRole("button", { name: "准备" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "开始游戏" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "开始游戏" }));
}

beforeEach(() => {
  vi.spyOn(crypto, "randomUUID").mockReturnValue(testCommandId);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("多人前端", () => {
  it("“规则”按钮直接显示规则内容，关闭后回到大厅", () => {
    render(<MultiplayerApp client={fakeClient()} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "规则" }));
    const rules = screen.getByRole("dialog", { name: "规则" });
    for (const topic of ["牌型", "大小", "一局结束", "升级", "进贡、还贡", "下一局先出", "过 A"])
      expect(within(rules).getByText(topic, { selector: "dt" })).toBeInTheDocument();
    expect(rules).toHaveTextContent(TABLE_RULES_VERSION);
    expect(rules).not.toHaveTextContent("docs/");

    fireEvent.click(within(rules).getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByLabelText("多人大厅")).toBeInTheDocument();
  });

  it("建房前可先选策略，进房后房主可以改", async () => {
    const client = fakeClient();
    vi.mocked(client.createRoom).mockImplementation(({ botStrategy }) =>
      Promise.resolve({ room: { ...room, botStrategy }, inviteCode: "invite-123" })
    );
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    const select = screen.getByRole("combobox", { name: "机器人策略" });
    expect(select).toHaveValue("tactical-v2");
    fireEvent.change(select, { target: { value: "tactical-v1" } });
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("逻辑座位");
    expect(client.createRoom).toHaveBeenCalledWith({
      displayName: "曹操",
      seat: "south",
      botStrategy: "tactical-v1"
    });
    expect(select).toHaveValue("tactical-v1");

    fireEvent.change(select, { target: { value: "tactical-v2" } });
    await waitFor(() => expect(select).toHaveValue("tactical-v2"));
    expect(client.setBotStrategy).toHaveBeenCalledWith("room-123", "tactical-v2");
    expect(screen.getByText(/已改用 tactical-v2/)).toBeInTheDocument();
  });

  it("非房主只能看策略；对局中房主换策略后，随牌局刷新更新", async () => {
    const client = fakeClient();
    vi.mocked(client.getRoom).mockResolvedValue({
      ...startedRoom,
      seats: room.seats.map((item) => (item.seat === "south" ? { ...item, isHost: false } : item))
    });
    vi.mocked(client.getGameView).mockResolvedValue({ ...startedGame, botStrategy: "tactical-v2" });
    let onEvent: (() => void) | undefined;
    vi.mocked(client.connect).mockImplementation((input) => {
      onEvent = () => input.onEvent();
      return () => undefined;
    });
    render(<MultiplayerApp client={client} initialRoomId="room-123" onExit={() => undefined} />);
    const select = screen.getByRole("combobox", { name: "机器人策略" });
    await waitFor(() => expect(client.connect).toHaveBeenCalled());
    await waitFor(() => expect(select).toBeDisabled());
    expect(select).toHaveValue("tactical-v2");

    vi.mocked(client.getGameView).mockResolvedValue({ ...startedGame, botStrategy: "tactical-v1" });
    act(() => onEvent?.());
    await waitFor(() => expect(select).toHaveValue("tactical-v1"));
  });

  it("创建房间仅发送名称、逻辑座位和策略，并展示机器人空座", async () => {
    const client = fakeClient();
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await waitFor(() =>
      expect(client.createRoom).toHaveBeenCalledWith({
        displayName: "曹操",
        seat: "south",
        botStrategy: "tactical-v2"
      })
    );
    const seats = screen.getByLabelText("逻辑座位");
    expect(seats.querySelectorAll("[data-seat]")).toHaveLength(4);
    expect(seats.textContent).toContain("机器人A");
    expect(screen.getByText(/邀请码：/)).toBeInTheDocument();
    // 新建房间后 WebSocket effect 尚未完成时，连接状态为 idle；这不是断线，
    // 不应短暂展示“重新连接”按钮。
    expect(screen.queryByRole("button", { name: "重新连接" })).not.toBeInTheDocument();
    await waitFor(() => expect(client.connect).toHaveBeenCalled());
  });

  it("房主在大厅点击右上角退出会关闭房间并回到首页", async () => {
    const client = fakeClient();
    const onExit = vi.fn();
    render(<MultiplayerApp client={client} initialRoomId="room-123" onExit={onExit} />);

    fireEvent.click(await screen.findByRole("button", { name: "退出" }));

    await waitFor(() => expect(client.closeRoom).toHaveBeenCalledWith("room-123"));
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(client.leaveRoom).not.toHaveBeenCalled();
  });

  it("非房主在大厅点击右上角退出只释放自己的连接", async () => {
    const client = fakeClient();
    const onExit = vi.fn();
    vi.mocked(client.getRoom).mockResolvedValue({
      ...room,
      seats: room.seats.map((item) => (item.seat === "south" ? { ...item, isHost: false } : item))
    });
    render(<MultiplayerApp client={client} initialRoomId="room-123" onExit={onExit} />);

    fireEvent.click(await screen.findByRole("button", { name: "退出" }));

    await waitFor(() => expect(client.leaveRoom).toHaveBeenCalledWith("room-123"));
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(client.closeRoom).not.toHaveBeenCalled();
  });

  it("牌桌退出只回到大厅，不会被后续机器人事件重新拉回牌桌", async () => {
    const client = fakeClient();
    vi.mocked(client.createRoom).mockResolvedValue({ room, inviteCode: "invite-123" });
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue(startedGame);
    let onEvent: (() => void) | undefined;
    vi.mocked(client.connect).mockImplementation((input) => {
      onEvent = () => input.onEvent();
      return () => undefined;
    });
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    await screen.findByLabelText("多人牌桌");

    fireEvent.click(screen.getByRole("button", { name: "退出" }));

    expect(await screen.findByLabelText("多人房间")).toBeInTheDocument();
    expect(screen.queryByLabelText("多人牌桌")).not.toBeInTheDocument();
    await act(async () => onEvent?.());
    expect(screen.queryByLabelText("多人牌桌")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "继续游戏" }));

    expect(await screen.findByLabelText("多人牌桌")).toBeInTheDocument();
  });

  it("大厅操作进行中不会重复创建 session 或房间", async () => {
    const client = fakeClient();
    let resolveRoom:
      ((value: { readonly room: RoomProjection; readonly inviteCode: string }) => void) | undefined;
    vi.mocked(client.createRoom).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRoom = resolve;
        })
    );
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    const create = screen.getByRole("button", { name: "创建房间" });
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(client.createSession).toHaveBeenCalledTimes(1));
    expect(client.createRoom).toHaveBeenCalledTimes(1);
    resolveRoom?.({ room, inviteCode: "invite-123" });
    await screen.findByLabelText("多人房间");
  });

  it("支持预设与自定义名称，且联机页面不接收本地存档", () => {
    render(<MultiplayerApp client={fakeClient()} onExit={() => undefined} />);
    fireEvent.change(screen.getByLabelText("玩家名称"), { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("自定义名称"), { target: { value: "自定义玩家" } });
    expect(screen.getByDisplayValue("自定义玩家")).toBeInTheDocument();
    expect(screen.queryByText("继续上次未完成的对局")).not.toBeInTheDocument();
  });

  it("视觉位置始终将本人放在底部，而不改变逻辑行动顺序", () => {
    expect(projectSeatsForViewer("east")).toEqual({
      bottom: "east",
      left: "south",
      top: "west",
      right: "north"
    });
    expect(projectSeatsForViewer("south")).toEqual({
      bottom: "south",
      left: "west",
      top: "north",
      right: "east"
    });
  });

  it("出牌意图不发送可信 actor 或 seat", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ eventSequence: 4, view: {} }), { status: 200 })
      );
    const client = createHttpMultiplayerClient(fetchImpl);
    await client.submitAction({
      roomId: "room-123",
      commandId: "command-123",
      expectedEventSequence: 3,
      kind: "pass"
    });
    const [, request] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(request.body))).toEqual({
      commandId: "command-123",
      expectedEventSequence: 3,
      kind: "pass"
    });
  });

  it("本地 Worker 在出牌中重启时，会以同一 commandId 自动重试一次", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("Your worker restarted mid-request. Please try again.", {
          status: 503,
          headers: { "content-type": "text/plain" }
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            accepted: true,
            commandId: "command-123",
            eventSequence: 4,
            appliedEventSequence: 4,
            appliedCardIds: [],
            view: {}
          }),
          { status: 200 }
        )
      );
    const client = createHttpMultiplayerClient(fetchImpl);
    const action = client.submitAction({
      roomId: "room-123",
      commandId: "command-123",
      expectedEventSequence: 3,
      kind: "pass"
    });

    await vi.advanceTimersByTimeAsync(400);
    await expect(action).resolves.toMatchObject({ commandId: "command-123" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const [, request] of fetchImpl.mock.calls as [string, RequestInit][]) {
      expect(JSON.parse(String(request.body))).toMatchObject({ commandId: "command-123" });
    }
  });

  it("将非 JSON 的后端错误显示为可诊断 HTTP 错误", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response("Your worker encountered an internal error", {
        status: 503,
        headers: { "content-type": "text/plain" }
      })
    );
    const client = createHttpMultiplayerClient(fetchImpl);

    await expect(client.createSession()).rejects.toThrow(
      "http_503: Your worker encountered an internal error"
    );
  });

  it("本地机器人恢复请求遇到 worker 重启时会自动重试一次", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("Your worker restarted mid-request. Please try again.", {
          status: 503,
          headers: { "content-type": "text/plain" }
        })
      )
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const client = createHttpMultiplayerClient(fetchImpl);

    const recovery = client.nudgeRoom?.("room-123");
    await vi.advanceTimersByTimeAsync(400);
    await expect(recovery).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("房主开局后立即读取个人投影并渲染可玩的四方牌桌", async () => {
    const client = fakeClient();
    vi.mocked(client.createRoom).mockResolvedValue({ room, inviteCode: "invite-123" });
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue(startedGame);
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findAllByLabelText("多人房间");
    await readyAndStart();
    expect(await screen.findByLabelText("多人牌桌")).toBeInTheDocument();
    expect(client.getGameView).toHaveBeenCalledWith("room-123");
    expect(screen.getByLabelText("你的手牌").querySelectorAll(".card-face")).toHaveLength(2);
    expect(screen.queryByText("card-1")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("多人房间")).not.toBeInTheDocument();
  });

  it("正式牌桌使用可见名称，并显示权威公开的当前最高出牌", async () => {
    const client = fakeClient();
    vi.mocked(client.getRoom).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue({
      ...startedGame,
      current: "east",
      highestPlay: {
        actor: "west",
        cards: [{ id: "public-west-10", deckIndex: 1, rank: "10", suit: "hearts" }],
        wildcardAs: {}
      },
      publicActions: [
        {
          actor: "west",
          type: "play",
          cards: [{ id: "public-west-10", deckIndex: 1, rank: "10", suit: "hearts" }],
          wildcardAs: {}
        }
      ]
    });
    render(<MultiplayerApp client={client} initialRoomId="room-123" onExit={() => undefined} />);
    await screen.findByLabelText("多人牌桌");
    expect(screen.getByLabelText("你的手牌")).toHaveTextContent("曹操");
    expect(screen.getByText("机器人C")).toBeInTheDocument();
    expect(screen.getByText("10")).toBeInTheDocument();
    expect(screen.queryByText("西家")).not.toBeInTheDocument();
  });

  it("多人牌桌保留房主专属重开控制、规则和横竖排手牌整理", async () => {
    const client = fakeClient();
    vi.mocked(client.createRoom).mockResolvedValue({ room, inviteCode: "invite-123" });
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue(startedGame);
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    await screen.findByLabelText("你的手牌");
    expect(screen.queryByRole("button", { name: "明牌" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新开赛" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "重开本局" })).toBeEnabled();
    expect(screen.getByLabelText("你的手牌").querySelectorAll(".compact-card")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "横排" }));
    expect(screen.getByRole("button", { name: "竖排" })).toBeInTheDocument();
    expect(screen.getByLabelText("你的手牌").querySelector(".human-hand")).toHaveClass("flat");
    fireEvent.click(screen.getByRole("button", { name: "重新开赛" }));
    await waitFor(() => expect(client.restartMatch).toHaveBeenCalled());
    expect(vi.mocked(client.restartMatch).mock.calls[0]?.[0]).toMatchObject({
      roomId: "room-123",
      expectedEventSequence: 0
    });
  });

  it.each([
    [["south", "north"], /完成顺序：南[^、]*、北[^、]*。东.*西.*双下。/u],
    [["south", "east", "north", "west"], /完成顺序：南.*东.*北.*西[^双]*整场/u]
  ] as const)("整场以名次 %j 结束时，公告写明双下或四家名次", async (finished, expected) => {
    const client = fakeClient();
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue({
      ...startedGame,
      finished,
      match: {
        roundNumber: 6,
        levels: { northSouth: "A", eastWest: "9" },
        activeLevelTeam: "northSouth",
        previousFinish: ["north", "south"],
        tributeSummary: [],
        tributeHint: "整场比赛结束。",
        winner: "northSouth"
      }
    });
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    expect((await screen.findByLabelText("本局结算与下一局提示")).textContent).toMatch(expected);
  });

  it("一局结束：公布名次、亮出输家剩牌；点一下只提交一次，再等其他真人", async () => {
    const client = fakeClient();
    const guestSeats = room.seats.map((item) =>
      item.seat === "east"
        ? { seat: "east" as const, controller: "human" as const, displayName: "刘备", ready: true }
        : item
    );
    vi.mocked(client.getRoom).mockResolvedValue({
      ...startedRoom,
      seats: guestSeats,
      viewerSeat: "south"
    });
    const roundOver = {
      ...startedGame,
      eventSequence: 88,
      current: "east" as const,
      finished: ["east", "west"] as const,
      remainingCardCounts: { south: 2, east: 0, north: 1, west: 0 },
      revealedHands: {
        south: startedGame.hand,
        north: [
          { id: "north-9", deckIndex: 0 as const, rank: "9" as const, suit: "clubs" as const }
        ]
      },
      match: {
        roundNumber: 2,
        levels: { northSouth: "5" as const, eastWest: "2" as const },
        activeLevelTeam: "northSouth" as const,
        previousFinish: ["north", "south"] as const,
        tributeSummary: [],
        tributeHint: "本局结束。"
      }
    };
    vi.mocked(client.getGameView).mockResolvedValue(roundOver);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<MultiplayerApp client={client} initialRoomId="room-123" onExit={() => undefined} />);

    const result = await screen.findByLabelText("本局结果");
    await waitFor(() =>
      expect(result.textContent).toMatch(
        /^本局结束，对方胜出头家刘备二家机器人.双下曹操（你）、机器人.点击任意处或按任意键继续$/u
      )
    );
    expect(screen.getByLabelText("本局结算与下一局提示").textContent).toMatch(
      /^完成顺序：东[^、]*、西[^。]*。南.*北.*双下。本局结束。$/u
    );
    expect(within(screen.getByLabelText("top 座位")).getByText("9")).toBeInTheDocument();
    const hand = screen.getByLabelText("你的手牌");
    expect(within(hand).getAllByRole("button", { name: /^选择/u })).toHaveLength(2);
    for (const name of ["重开本局", "提示", "过牌", "出牌"])
      expect(screen.getByRole("button", { name })).toBeDisabled();

    await act(() => vi.advanceTimersByTimeAsync(600));
    vi.mocked(client.getGameView).mockResolvedValue({
      ...roundOver,
      continuedSeats: ["south"]
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText("多人牌桌"));
      fireEvent.click(screen.getByLabelText("多人牌桌"));
    });
    await waitFor(() => expect(result).toHaveTextContent("已确认，等待刘备继续"));
    fireEvent.keyDown(document.body, { key: "a" });
    expect(client.continueRound).toHaveBeenCalledOnce();
    expect(client.continueRound).toHaveBeenCalledWith({
      roomId: "room-123",
      expectedEventSequence: 88
    });
  });

  it("整场结束后显示最后一局名次，不能重开本局，房主可从结果处重新开赛", async () => {
    const client = fakeClient();
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue({
      ...startedGame,
      hand: [],
      finished: ["south", "east", "north", "west"],
      match: {
        roundNumber: 6,
        levels: { northSouth: "A", eastWest: "9" },
        activeLevelTeam: "northSouth",
        previousFinish: ["north", "south"],
        tributeSummary: [],
        tributeHint: "整场比赛结束。",
        winner: "northSouth"
      }
    });
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    const result = await screen.findByLabelText("整场结果");
    expect(screen.getByRole("button", { name: "重开本局" })).toBeDisabled();
    expect(screen.getByLabelText("本局结算与下一局提示").textContent).toMatch(
      /完成顺序：南.*东.*北.*西.*整场比赛结束/u
    );
    fireEvent.click(within(result).getByRole("button", { name: "重新开赛" }));
    await waitFor(() => expect(client.restartMatch).toHaveBeenCalledOnce());
  });

  it("重开遇到过期事件序号时刷新个人投影并仅重试一次", async () => {
    const client = fakeClient();
    const currentGame = { ...startedGame, eventSequence: 4 };
    vi.mocked(client.createRoom).mockResolvedValue({ room, inviteCode: "invite-123" });
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValueOnce(startedGame).mockResolvedValue(currentGame);
    vi.mocked(client.restartRound)
      .mockRejectedValueOnce(new Error("event_sequence_conflict"))
      .mockResolvedValueOnce(startedRoom);
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    await screen.findByLabelText("你的手牌");
    fireEvent.click(screen.getByRole("button", { name: "重开本局" }));
    await waitFor(() => expect(client.restartRound).toHaveBeenCalledTimes(2));
    expect(
      vi.mocked(client.restartRound).mock.calls.map(([input]) => input.expectedEventSequence)
    ).toEqual([0, 4]);
  });

  it("非房主的重开控制始终禁用", async () => {
    const client = fakeClient();
    const guestRoom: RoomProjection = {
      ...startedRoom,
      seats: startedRoom.seats.map((item) => ({ ...item, isHost: false }))
    };
    vi.mocked(client.getRoom).mockResolvedValue(guestRoom);
    vi.mocked(client.getGameView).mockResolvedValue(startedGame);
    render(<MultiplayerApp client={client} initialRoomId="room-123" onExit={() => undefined} />);
    await screen.findByLabelText("多人牌桌");
    expect(screen.getByRole("button", { name: "重新开赛" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "重开本局" })).toBeDisabled();
  });

  it("两名持续连接的玩家不轮询 /view，并在 roomChanged 后各自刷新个人投影", async () => {
    const client = fakeClient();
    vi.mocked(client.getRoom).mockImplementation(async () =>
      vi.mocked(client.getRoom).mock.calls.length <= 2 ? room : startedRoom
    );
    vi.mocked(client.getGameView).mockResolvedValue(startedGame);
    let firstRoomChanged: (() => void) | undefined;
    let secondRoomChanged: (() => void) | undefined;
    vi.mocked(client.connect)
      .mockImplementationOnce((input) => {
        firstRoomChanged = () => input.onEvent();
        return () => undefined;
      })
      .mockImplementationOnce((input) => {
        secondRoomChanged = () => input.onEvent();
        return () => undefined;
      });
    render(
      <>
        <MultiplayerApp client={client} initialRoomId="room-123" onExit={() => undefined} />
        <MultiplayerApp client={client} initialRoomId="room-123" onExit={() => undefined} />
      </>
    );
    await screen.findAllByLabelText("多人房间");
    await waitFor(() => expect(client.connect).toHaveBeenCalledTimes(2));
    const initialViewReads = vi.mocked(client.getRoom).mock.calls.length;
    await new Promise((resolve) => window.setTimeout(resolve, 1_100));
    expect(client.getRoom).toHaveBeenCalledTimes(initialViewReads);
    await act(async () => {
      firstRoomChanged?.();
      secondRoomChanged?.();
    });
    await waitFor(() => expect(client.getGameView).toHaveBeenCalledTimes(2));
  });

  it("原样提交选中的牌，由服务端判定后更新手牌和行动权", async () => {
    const client = fakeClient();
    vi.mocked(crypto.randomUUID).mockImplementationOnce(() => {
      throw new DOMException("randomUUID requires a secure context", "SecurityError");
    });
    vi.spyOn(crypto, "getRandomValues").mockImplementation((values) => {
      const bytes = values as Uint8Array;
      bytes.set(Uint8Array.from({ length: bytes.length }, (_value, index) => index));
      return values;
    });
    const pairGame = startedGame;
    const afterPairGame = {
      ...pairGame,
      eventSequence: 1,
      hand: [],
      current: "east" as const,
      remainingCardCounts: { south: 25, east: 27, north: 27, west: 27 }
    };
    vi.mocked(client.createRoom).mockResolvedValue({ room, inviteCode: "invite-123" });
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue(pairGame);
    vi.mocked(client.submitAction).mockImplementation(async (input) => ({
      accepted: true,
      commandId: input.commandId,
      eventSequence: 1,
      appliedEventSequence: 1,
      appliedCardIds: ["card-1", "card-2"],
      view: afterPairGame
    }));
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    await screen.findByLabelText("你的手牌");
    fireEvent.click(screen.getByRole("button", { name: "选择♠A" }));
    fireEvent.click(screen.getByRole("button", { name: "选择♥A" }));
    expect(screen.getByText("已选择 2 张牌，可以提交给服务端判定。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "出牌" }));
    await waitFor(() => expect(client.submitAction).toHaveBeenCalled());
    expect(vi.mocked(client.submitAction).mock.calls[0]?.[0]).toMatchObject({
      roomId: "room-123",
      kind: "play",
      cardIds: ["card-1", "card-2"]
    });
    await waitFor(() => expect(screen.getByLabelText("你的手牌")).toHaveTextContent("25"));
    expect(screen.getByLabelText("你的手牌").querySelectorAll(".card-face")).toHaveLength(0);
    expect(screen.getByText("轮到：机器人A")).toBeInTheDocument();
  });

  it("跟牌的合法响应也会在权威确认后立即移除手牌并轮转", async () => {
    const client = fakeClient();
    const responseGame = {
      ...startedGame,
      current: "south" as const,
      leader: "west" as const,
      highestPlay: {
        actor: "west" as const,
        cards: [{ id: "west-pair", deckIndex: 1, rank: "K" as const, suit: "clubs" as const }],
        wildcardAs: {}
      }
    };
    const afterResponseGame = {
      ...responseGame,
      eventSequence: 1,
      hand: [],
      current: "east" as const,
      remainingCardCounts: { south: 25, east: 27, north: 27, west: 27 }
    };
    vi.mocked(client.createRoom).mockResolvedValue({ room, inviteCode: "invite-123" });
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue(responseGame);
    vi.mocked(client.submitAction).mockResolvedValue({
      accepted: true,
      commandId: testCommandId,
      eventSequence: 1,
      appliedEventSequence: 1,
      appliedCardIds: ["card-1", "card-2"],
      view: afterResponseGame
    });
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    await screen.findByLabelText("你的手牌");
    fireEvent.click(screen.getByRole("button", { name: "选择♠A" }));
    fireEvent.click(screen.getByRole("button", { name: "选择♥A" }));
    expect(screen.getByRole("button", { name: "出牌" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "出牌" }));
    await waitFor(() => expect(client.submitAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText("轮到：机器人A")).toBeInTheDocument());
    expect(screen.getByLabelText("你的手牌").querySelectorAll(".card-face")).toHaveLength(0);
  });

  it("reports a readable action conflict instead of silently ignoring it", async () => {
    const client = fakeClient();
    vi.mocked(client.createRoom).mockResolvedValue({ room, inviteCode: "invite-123" });
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue(startedGame);
    vi.mocked(client.submitAction).mockRejectedValue(new Error("event_sequence_conflict"));
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    await screen.findByLabelText("你的手牌");
    fireEvent.click(screen.getByRole("button", { name: "选择♠A" }));
    fireEvent.click(screen.getByRole("button", { name: "出牌" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "动作未提交：牌局状态已更新，已同步最新牌桌，请重新选择。"
      )
    );
  });

  it("does not treat an ACK with different applied card IDs as a successful human play", async () => {
    const client = fakeClient();
    vi.mocked(client.createRoom).mockResolvedValue({ room, inviteCode: "invite-123" });
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue(startedGame);
    vi.mocked(client.submitAction).mockResolvedValue({
      accepted: true,
      commandId: testCommandId,
      eventSequence: 1,
      appliedEventSequence: 1,
      appliedCardIds: ["card-2"],
      view: { ...startedGame, eventSequence: 1, hand: [], current: "east" }
    });
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    await screen.findByLabelText("你的手牌");
    fireEvent.click(screen.getByRole("button", { name: "选择♠A" }));
    fireEvent.click(screen.getByRole("button", { name: "出牌" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "严重一致性错误：权威动作与本次提交不一致"
      )
    );
    expect(screen.getByLabelText("你的手牌").querySelectorAll(".card-face")).toHaveLength(2);
  });

  it("clears a prior selection and disables turn controls after Authority advances to another seat", async () => {
    const client = fakeClient();
    const notYourTurnGame = {
      ...startedGame,
      current: "east" as const,
      eventSequence: 3
    };
    vi.mocked(client.createRoom).mockResolvedValue({ room, inviteCode: "invite-123" });
    vi.mocked(client.start).mockResolvedValue(startedRoom);
    vi.mocked(client.getGameView).mockResolvedValue(notYourTurnGame);
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "创建房间" }));
    await screen.findByLabelText("多人房间");
    await readyAndStart();
    await screen.findByLabelText("你的手牌");
    const card = document.querySelector<HTMLButtonElement>(".hand-card");
    expect(card).not.toBeNull();
    fireEvent.click(card!);
    expect(card).toHaveAttribute("aria-pressed", "false");
    expect(card).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "出牌" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "过牌" })).toBeDisabled();
    expect(client.submitAction).not.toHaveBeenCalled();
  });

  const guestLobby = (hostReady: boolean, guestReady = false): RoomProjection => ({
    ...room,
    viewerSeat: "east",
    seats: [
      { ...room.seats[0], ready: hostReady },
      { seat: "east", controller: "human", displayName: "刘备", ready: guestReady },
      ...room.seats.slice(2)
    ]
  });

  it("大厅里的客人即使房主先准备，也能自己准备，并且只等房主开局", async () => {
    const client = fakeClient();
    vi.mocked(client.getRoom).mockResolvedValue(guestLobby(true));
    vi.mocked(client.ready).mockResolvedValue(guestLobby(true, true));
    render(<MultiplayerApp client={client} initialRoomId="room-123" onExit={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "准备" }));
    expect(await screen.findByRole("button", { name: "已准备，等待房主开始" })).toBeDisabled();
    expect(client.start).not.toHaveBeenCalled();
  });

  it("大厅里的客人退出是离开座位，而不是去关闭房主的房间", async () => {
    const client = fakeClient();
    const onExit = vi.fn();
    vi.mocked(client.getRoom).mockResolvedValue(guestLobby(true));
    render(<MultiplayerApp client={client} initialRoomId="room-123" onExit={onExit} />);
    await screen.findByLabelText("多人房间");
    fireEvent.click(screen.getByRole("button", { name: "退出" }));
    await waitFor(() => expect(client.leaveRoom).toHaveBeenCalledWith("room-123"));
    expect(client.closeRoom).not.toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("座位被占是业务提示而不是断线；换座位后正常加入，不误报重新连接", async () => {
    const client = fakeClient();
    vi.mocked(client.joinRoom)
      .mockRejectedValueOnce(new Error("seat_unavailable"))
      .mockResolvedValueOnce({ room: guestLobby(false) });
    render(<MultiplayerApp client={client} onExit={() => undefined} />);
    fireEvent.change(screen.getByLabelText("房间 ID"), { target: { value: "room-123" } });
    fireEvent.change(screen.getByLabelText("邀请码"), { target: { value: "invite-123" } });
    fireEvent.click(screen.getByRole("button", { name: "加入房间" }));
    expect(await screen.findByText(/这个座位已经有人/)).not.toHaveTextContent("error");
    fireEvent.click(screen.getByRole("button", { name: "加入房间" }));
    await screen.findByLabelText("多人房间");
    expect(screen.getByRole("status")).toHaveTextContent("已加入房间，等待其他玩家准备。");
  });

  /** 打开已开局的牌桌，并拿到连接回调，用来模拟通知和断线。 */
  async function openTable(client: MultiplayerClient) {
    vi.mocked(client.getRoom).mockResolvedValue({ ...startedRoom, viewerSeat: "south" });
    render(<MultiplayerApp client={client} initialRoomId="room-123" onExit={() => undefined} />);
    await screen.findByLabelText("多人牌桌");
    // 牌桌显示出来时，连接可能还差一步才建立；机器忙时要等一下。
    await waitFor(() => expect(client.connect).toHaveBeenCalled());
    return () => vi.mocked(client.connect).mock.lastCall![0];
  }

  it("取牌桌数据期间又收到更新通知时，会再取一次，不会停在旧画面", async () => {
    const client = fakeClient();
    vi.mocked(client.getGameView).mockResolvedValueOnce({ ...startedGame, current: "west" });
    const connection = await openTable(client);
    let answerFirst: (() => void) | undefined;
    vi.mocked(client.getGameView)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerFirst = () => resolve({ ...startedGame, current: "west" });
          })
      )
      .mockResolvedValueOnce({ ...startedGame, eventSequence: 1, current: "south" });
    await act(async () => {
      connection().onEvent();
      connection().onEvent();
      answerFirst?.();
    });
    expect(await screen.findByText("轮到：曹操")).toBeInTheDocument();
  });

  it("牌桌上断线会提示并自动重连，连上后取最新牌桌", async () => {
    const client = fakeClient();
    vi.mocked(client.getGameView).mockResolvedValue({ ...startedGame, current: "west" });
    const connection = await openTable(client);
    vi.useFakeTimers();
    await act(async () => connection().onStatus("disconnected"));
    expect(screen.getByText(/连接已断开，正在自动重连/)).toBeInTheDocument();
    expect(client.connect).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(client.connect).toHaveBeenCalledTimes(2);
    vi.mocked(client.getGameView).mockResolvedValue({ ...startedGame, eventSequence: 4 });
    await act(async () => connection().onStatus("connected"));
    expect(screen.getByText("轮到：曹操")).toBeInTheDocument();
    expect(screen.queryByText(/正在自动重连/)).not.toBeInTheDocument();
  });

  it("网络一直不通时继续重试；座位已被释放或房间已关闭时停止并说明原因", async () => {
    const client = fakeClient();
    vi.mocked(client.getGameView).mockResolvedValue(startedGame);
    const connection = await openTable(client);
    vi.useFakeTimers();
    vi.mocked(client.getRoom).mockRejectedValue(new TypeError("Failed to fetch"));
    await act(async () => connection().onStatus("disconnected"));
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    const attempts = vi.mocked(client.getRoom).mock.calls.length;
    expect(attempts).toBeGreaterThan(2);
    vi.mocked(client.getRoom).mockRejectedValue(new Error("room_closed"));
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.getByText(/房间已经关闭/)).toBeInTheDocument();
    const stopped = vi.mocked(client.getRoom).mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(client.getRoom).toHaveBeenCalledTimes(stopped);
  });

  it("等人进贡或还贡时，不会误以为机器人卡住而去催", async () => {
    const client = { ...fakeClient(), nudgeRoom: vi.fn().mockResolvedValue(undefined) };
    vi.mocked(client.getGameView).mockResolvedValue({
      ...startedGame,
      current: "east",
      tributeWaitingSeats: ["south"]
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openTable(client);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(client.nudgeRoom).not.toHaveBeenCalled();
  });

  it("动作因牌局已变化被拒时，会真的重取最新牌桌", async () => {
    const client = fakeClient();
    vi.mocked(client.getGameView).mockResolvedValueOnce(startedGame);
    await openTable(client);
    vi.mocked(client.getGameView).mockResolvedValue({
      ...startedGame,
      eventSequence: 2,
      current: "west"
    });
    vi.mocked(client.submitAction).mockRejectedValue(new Error("event_sequence_conflict"));
    fireEvent.click(screen.getByRole("button", { name: "选择♠A" }));
    fireEvent.click(screen.getByRole("button", { name: "出牌" }));
    await waitFor(() => expect(client.getGameView).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("轮到：机器人C")).toBeInTheDocument();
  });
});

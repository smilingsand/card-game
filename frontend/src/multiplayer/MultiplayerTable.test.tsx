import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GameProjection, RoomProjection } from "./client";
import { MultiplayerTable } from "./MultiplayerTable";
import { projectSeatsForViewer } from "./seat-projection";

const seats: RoomProjection["seats"] = [
  { seat: "south", controller: "human", displayName: "南", ready: true },
  { seat: "east", controller: "human", displayName: "东", ready: true },
  { seat: "north", controller: "bot", strategy: "tactical-v2", ready: true },
  { seat: "west", controller: "bot", strategy: "tactical-v2", ready: true }
];

const game: GameProjection = {
  gameId: "game-1",
  seat: "south",
  eventSequence: 3,
  hand: [
    { id: "nine-spade", deckIndex: 0, rank: "9", suit: "spades" },
    { id: "nine-heart", deckIndex: 0, rank: "9", suit: "hearts" },
    { id: "king-spade", deckIndex: 0, rank: "K", suit: "spades" },
    { id: "king-heart", deckIndex: 0, rank: "K", suit: "hearts" }
  ],
  current: "south",
  leader: "south",
  remainingCardCounts: { south: 4, east: 27, north: 27, west: 27 }
};

function renderTable(onPlay = vi.fn(), actionPending = false) {
  render(
    <MultiplayerTable
      game={game}
      seats={seats}
      handLayout="stacked"
      actionPending={actionPending}
      notice=""
      onPlay={onPlay}
      onPass={vi.fn()}
    />
  );
  return onPlay;
}

describe("共享多人牌桌适配器", () => {
  const renderHint = (hintCardIds?: readonly string[]) => {
    render(
      <MultiplayerTable
        game={{ ...game, hintCardIds }}
        seats={seats}
        handLayout="stacked"
        actionPending={false}
        notice=""
        onPlay={vi.fn()}
        onPass={vi.fn()}
      />
    );
    return screen.getByRole("button", { name: "提示" });
  };

  it("提示采用服务端的策略建议，而不是第一个合法出法", () => {
    fireEvent.click(renderHint(["king-spade", "king-heart"]));
    expect(screen.getByRole("button", { name: /♠K/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /♥K/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /♠9/ })).toHaveAttribute("aria-pressed", "false");
  });

  it("策略建议过牌时明确说明，不选中任何牌", () => {
    fireEvent.click(renderHint([]));
    expect(screen.getByText("提示：建议过牌。")).toBeInTheDocument();
  });

  it("服务端没有给出建议时不能点提示", () => {
    expect(renderHint(undefined)).toBeDisabled();
  });

  const matchOver = (viewer: "south" | "east"): GameProjection => ({
    ...game,
    seat: viewer,
    hand: [],
    current: viewer,
    finished: ["south", "east", "north", "west"],
    remainingCardCounts: { south: 0, east: 0, north: 0, west: 2 },
    revealedHands: {
      west: [
        { id: "five-spade", deckIndex: 0, rank: "5", suit: "spades" },
        { id: "six-club", deckIndex: 0, rank: "6", suit: "clubs" }
      ]
    },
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
  const renderMatchOver = (viewer: "south" | "east", onRestartMatch?: () => void) =>
    render(
      <MultiplayerTable
        game={matchOver(viewer)}
        seats={seats}
        handLayout="stacked"
        actionPending={false}
        notice=""
        onPlay={vi.fn()}
        onPass={vi.fn()}
        onRestartMatch={onRestartMatch}
      />
    );

  it("打过 A 后房主看到我方获胜，并能重新开赛", () => {
    const onRestartMatch = vi.fn();
    renderMatchOver("south", onRestartMatch);
    const result = screen.getByLabelText("整场结果");
    expect(result).toHaveTextContent("我方打过 A，赢得整场！");
    expect(result).toHaveTextContent("头家南（你）二家东三家机器人A末家机器人B");
    expect(
      within(screen.getByLabelText("left 座位")).getByLabelText("机器人B明牌").textContent
    ).toMatch(/5♠.*6♣|6♣.*5♠/u);
    fireEvent.click(within(result).getByRole("button", { name: "重新开赛" }));
    expect(onRestartMatch).toHaveBeenCalledOnce();
  });

  it("打过 A 后，另一方的非房主看到对方获胜，并等待房主重新开赛", () => {
    renderMatchOver("east");
    const result = screen.getByLabelText("整场结果");
    expect(result).toHaveTextContent("对方打过 A，赢得整场。");
    expect(result).toHaveTextContent("等待房主重新开赛。");
    expect(within(result).queryByRole("button")).not.toBeInTheDocument();
  });

  it("清墩前短暂显示最后三家不要，并在结束后恢复领出操作", () => {
    vi.useFakeTimers();
    try {
      const completedGame: GameProjection = {
        ...game,
        eventSequence: 7,
        completedTrickActions: [
          {
            actor: "south",
            type: "play",
            cards: [{ id: "nine-spade", deckIndex: 0, rank: "9", suit: "spades" }],
            wildcardAs: {}
          },
          { actor: "east", type: "pass", cards: [], wildcardAs: {} },
          { actor: "north", type: "pass", cards: [], wildcardAs: {} },
          { actor: "west", type: "pass", cards: [], wildcardAs: {} }
        ]
      };
      const { rerender } = render(
        <MultiplayerTable
          game={completedGame}
          seats={seats}
          handLayout="stacked"
          actionPending={false}
          notice=""
          onPlay={vi.fn()}
          onPass={vi.fn()}
        />
      );

      expect(screen.getAllByText("不要")).toHaveLength(3);
      expect(screen.getAllByText("本墩全员不要，正在结墩。")).toHaveLength(2);
      expect(screen.getByRole("button", { name: "出牌" })).toBeDisabled();

      rerender(
        <MultiplayerTable
          game={{
            ...completedGame,
            completedTrickActions: completedGame.completedTrickActions?.map((action) => ({
              ...action,
              cards: [...action.cards],
              wildcardAs: { ...action.wildcardAs }
            }))
          }}
          seats={seats}
          handLayout="stacked"
          actionPending={false}
          notice=""
          onPlay={vi.fn()}
          onPass={vi.fn()}
        />
      );

      act(() => vi.advanceTimersByTime(900));

      expect(screen.queryByText("不要")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "选择♠9" }));
      expect(screen.getByRole("button", { name: "出牌" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("四个观察者都将自己映射到底部，且视觉映射不改变逻辑顺序", () => {
    expect(projectSeatsForViewer("south")).toEqual({
      bottom: "south",
      left: "west",
      top: "north",
      right: "east"
    });
    expect(projectSeatsForViewer("east")).toEqual({
      bottom: "east",
      left: "south",
      top: "west",
      right: "north"
    });
    expect(projectSeatsForViewer("north")).toEqual({
      bottom: "north",
      left: "east",
      top: "south",
      right: "west"
    });
    expect(projectSeatsForViewer("west")).toEqual({
      bottom: "west",
      left: "north",
      top: "east",
      right: "south"
    });
  });

  it("真人出完牌后在自己的底部座位也显示完成名次", () => {
    render(
      <MultiplayerTable
        game={{
          ...game,
          hand: [],
          remainingCardCounts: { ...game.remainingCardCounts, south: 0 },
          finished: ["south"]
        }}
        seats={seats}
        handLayout="stacked"
        actionPending={false}
        notice=""
        onPlay={vi.fn()}
        onPass={vi.fn()}
      />
    );

    expect(within(screen.getByLabelText("你的手牌")).getByText("头家")).toBeInTheDocument();
    expect(within(screen.getByLabelText("你的手牌")).queryByText("0")).not.toBeInTheDocument();
  });

  it("99 的实体 ID 原样提交，绝不替换为另一组合法的 KK", () => {
    const onPlay = renderTable();
    fireEvent.click(screen.getByRole("button", { name: "选择♠9" }));
    fireEvent.click(screen.getByRole("button", { name: "选择♥9" }));
    fireEvent.click(screen.getByRole("button", { name: "出牌" }));
    expect(onPlay).toHaveBeenCalledWith(["nine-spade", "nine-heart"]);
    expect(onPlay).not.toHaveBeenCalledWith(["king-spade", "king-heart"]);
  });

  it("pending 时不允许重复提交", () => {
    const onPlay = renderTable(vi.fn(), true);
    expect(screen.getByRole("button", { name: "出牌" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "出牌" }));
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("选中的牌一律交给服务端判定，本地不裁决牌型", () => {
    const onPlay = vi.fn();
    render(
      <MultiplayerTable
        game={game}
        seats={seats}
        handLayout="stacked"
        actionPending={false}
        notice=""
        onPlay={onPlay}
        onPass={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "选择♠9" }));
    expect(screen.getByRole("button", { name: "出牌" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "出牌" }));
    expect(onPlay).toHaveBeenCalledWith(["nine-spade"]);
  });

  const renderWith = (changes: Partial<GameProjection>) => {
    render(
      <MultiplayerTable
        game={{ ...game, ...changes }}
        seats={seats}
        handLayout="stacked"
        actionPending={false}
        notice=""
        onPlay={vi.fn()}
        onPass={vi.fn()}
      />
    );
  };

  it("能不能过牌由服务端告知", () => {
    renderWith({ canPass: false });
    expect(screen.getByRole("button", { name: "过牌" })).toBeDisabled();
  });

  it("服务端允许过牌时可以过牌", () => {
    renderWith({ canPass: true });
    expect(screen.getByRole("button", { name: "过牌" })).toBeEnabled();
  });

  it("别人还没进贡或还贡时说明在等谁，并且不能出牌", () => {
    renderWith({ canPass: false, tributeWaitingSeats: ["east", "north"] });
    expect(screen.getAllByText(/等待东、机器人A进贡或还贡/).length).toBeGreaterThan(0);
    // 谁先出牌要等贡牌交完才定。
    expect(screen.queryByText(/领出。/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "选择♠9" }));
    expect(screen.getByRole("button", { name: "出牌" })).toBeDisabled();
  });

  it("renders every public action in the active trick and names only the highest play", () => {
    const botSeats: RoomProjection["seats"] = [
      { seat: "south", controller: "human", displayName: "曹操", ready: true },
      { seat: "east", controller: "bot", strategy: "tactical-v2", ready: true },
      { seat: "north", controller: "bot", strategy: "tactical-v2", ready: true },
      { seat: "west", controller: "bot", strategy: "tactical-v2", ready: true }
    ];
    render(
      <MultiplayerTable
        game={{
          ...game,
          current: "east",
          leader: "north",
          highestPlay: {
            actor: "west",
            cards: [{ id: "west-joker", deckIndex: 1, rank: "big-joker", suit: "joker" }],
            wildcardAs: {},
            patternLabel: "单张"
          },
          publicActions: [
            {
              actor: "north",
              type: "play",
              cards: [{ id: "north-nine", deckIndex: 0, rank: "9", suit: "clubs" }],
              wildcardAs: {}
            },
            {
              actor: "west",
              type: "play",
              cards: [{ id: "west-joker", deckIndex: 1, rank: "big-joker", suit: "joker" }],
              wildcardAs: {}
            }
          ]
        }}
        seats={botSeats}
        handLayout="stacked"
        actionPending={false}
        notice=""
        onPlay={vi.fn()}
        onPass={vi.fn()}
      />
    );
    expect(within(screen.getByLabelText("top 座位")).getByText("9")).toBeInTheDocument();
    expect(within(screen.getByLabelText("left 座位")).getByText("大王")).toBeInTheDocument();
    expect(screen.getByText(/当前牌由机器人C压住/)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("已出单张。");
    expect(screen.queryByText(/机器人C领出/)).not.toBeInTheDocument();
  });

  it("renders the explicit public match summary without requiring a session or hidden hands", () => {
    render(
      <MultiplayerTable
        game={{
          ...game,
          match: {
            roundNumber: 2,
            levels: { northSouth: "2", eastWest: "3" },
            activeLevelTeam: "eastWest",
            previousFinish: ["east", "south", "north", "west"],
            tributeSummary: ["西家贡小王"],
            tributeHint: "下一局已准备完成"
          }
        }}
        seats={seats}
        handLayout="stacked"
        actionPending={false}
        notice=""
        onPlay={vi.fn()}
        onPass={vi.fn()}
      />
    );
    const scoreboard = screen.getByLabelText("赛局记分与贡牌");
    expect(scoreboard).toHaveTextContent("我方2对方3西家贡小王");
    expect(scoreboard.querySelectorAll(".match-token")).toHaveLength(2);
  });

  it("在人类收到进贡时只允许从原手牌选牌，再确认还贡", () => {
    const onTribute = vi.fn();
    render(
      <MultiplayerTable
        game={{
          ...game,
          match: {
            roundNumber: 2,
            levels: { northSouth: "2", eastWest: "3" },
            activeLevelTeam: "eastWest",
            tributeSummary: ["东家贡A"],
            tributeHint: "请你（南家）还贡"
          },
          tributeAction: { kind: "return", cardIds: ["nine-spade"] }
        }}
        seats={seats}
        handLayout="stacked"
        actionPending={false}
        notice=""
        onPlay={vi.fn()}
        onPass={vi.fn()}
        onTribute={onTribute}
      />
    );
    expect(screen.queryByLabelText("选择还贡牌")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "选择♠9" }));
    fireEvent.click(screen.getByRole("button", { name: "确认还贡" }));
    expect(onTribute).toHaveBeenCalledWith("return", "nine-spade");
  });

  it("resets manual hand ordering when Authority starts a new round", async () => {
    const props = {
      seats,
      handLayout: "stacked" as const,
      actionPending: false,
      notice: "",
      onPlay: vi.fn(),
      onPass: vi.fn()
    };
    const { rerender } = render(<MultiplayerTable game={game} {...props} />);
    const nineSpade = screen.getByRole("button", { name: "选择♠9" });
    fireEvent.keyDown(nineSpade, { altKey: true, key: "ArrowLeft" });
    fireEvent.keyDown(nineSpade, { altKey: true, key: "ArrowLeft" });

    rerender(
      <MultiplayerTable
        game={{
          ...game,
          hand: [game.hand[0], game.hand[2]],
          match: {
            roundNumber: 2,
            levels: { northSouth: "2", eastWest: "2" },
            activeLevelTeam: "northSouth",
            tributeSummary: [],
            tributeHint: ""
          }
        }}
        {...props}
      />
    );

    await waitFor(() => {
      const cards = screen.getByLabelText("你的手牌").querySelectorAll(".hand-card");
      expect(cards[0]).toHaveAccessibleName("选择♠K");
    });
  });

  it("重开本局后显示新牌局的出牌，不残留上一副牌的选牌", async () => {
    const props = {
      seats,
      handLayout: "stacked" as const,
      actionPending: false,
      notice: "",
      onPlay: vi.fn(),
      onPass: vi.fn()
    };
    const { container, rerender } = render(<MultiplayerTable game={game} {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "选择♠9" }));
    rerender(
      <MultiplayerTable
        game={{
          ...game,
          gameId: "game-2",
          eventSequence: 4,
          hand: [...game.hand],
          publicActions: [
            {
              actor: "west",
              type: "play",
              cards: [{ id: "three-club", deckIndex: 0, rank: "3", suit: "clubs" }],
              wildcardAs: {}
            }
          ]
        }}
        {...props}
      />
    );
    expect(container.querySelector(".seat.west .seat-actions")).not.toBeEmptyDOMElement();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "选择♠9" })).toHaveAttribute(
        "aria-pressed",
        "false"
      )
    );
  });
});

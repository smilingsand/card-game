import { ActionControls } from "../components/table/ActionControls";
import { PlayerCardCount } from "../components/table/CardFace";
import { HandView } from "../components/table/HandView";
import { PublicActions } from "../components/table/PublicActions";
import { RevealedHand } from "../components/table/RevealedHand";
import { RoundResult } from "../components/table/RoundResult";
import { SeatView } from "../components/table/SeatView";
import { TableView } from "../components/table/TableView";
import { teammateOf } from "../components/table/table-contract";
import type { GameProjection, RoomProjection } from "./client";
import { useMultiplayerTableAdapter } from "./useMultiplayerTableAdapter";

export function MultiplayerTable({
  game,
  seats,
  handLayout,
  actionPending,
  notice,
  onPlay,
  onPass,
  onTribute = () => undefined,
  onRestartMatch,
  restartPending = false,
  onChangeLayout = () => undefined
}: {
  readonly game: GameProjection;
  readonly seats: RoomProjection["seats"];
  readonly handLayout: "stacked" | "flat";
  readonly actionPending: boolean;
  readonly notice: string;
  readonly onPlay: (cardIds: readonly string[]) => void;
  readonly onPass: () => void;
  /** 只有房主能重新开赛；其他人不传。 */
  readonly onRestartMatch?: () => void;
  readonly restartPending?: boolean;
  readonly onTribute?: (kind: "tribute" | "return", cardId: string) => void;
  readonly onChangeLayout?: (layout: "stacked" | "flat") => void;
}) {
  const adapter = useMultiplayerTableAdapter({
    game,
    seats,
    handLayout,
    isActionPending: actionPending,
    onSubmitPlay: onPlay,
    onSubmitPass: onPass,
    onChangeLayout
  });
  const { model, callbacks } = adapter;
  const positionClass = { top: "north", left: "west", right: "east" } as const;
  const viewerTeam =
    model.viewerLogicalSeat === "south" || model.viewerLogicalSeat === "north"
      ? "northSouth"
      : "eastWest";
  const winner = game.match?.winner;
  const roundOver = model.gamePhase === "completed";
  /** 还没点“继续”的真人；自己点过之后才需要告诉他在等谁。 */
  const awaitingContinue = seats.filter(
    (item) => item.controller === "human" && !game.continuedSeats?.includes(item.seat)
  );
  const topSeat = teammateOf(model.viewerLogicalSeat);
  const opponentTeam = viewerTeam === "northSouth" ? "eastWest" : "northSouth";
  return (
    <section aria-label="个人牌局视图" className="multiplayer-game multiplayer-table-game">
      <TableView
        showAllHands={adapter.revealedHands[topSeat] !== undefined}
        model={model}
        ariaLabel="多人牌桌"
      >
        {game.match ? (
          <section className="match-scoreboard" aria-label="赛局记分与贡牌">
            <span>我方</span>
            <span
              className={`match-token${game.match.activeLevelTeam === viewerTeam ? "" : " inactive"}`}
            >
              {game.match.levels[viewerTeam]}
            </span>
            <span>对方</span>
            <span
              className={`match-token${game.match.activeLevelTeam === opponentTeam ? "" : " inactive"}`}
            >
              {game.match.levels[opponentTeam]}
            </span>
            {game.match.tributeSummary.map((summary) => (
              <span className="tribute-token" key={summary}>
                {summary}
              </span>
            ))}
          </section>
        ) : null}
        {(["top", "left", "right"] as const).map((position) => {
          const logicalSeat = Object.entries(model.displayPositions).find(
            ([, display]) => display === position
          )?.[0] as keyof typeof model.displayPositions;
          const revealed = adapter.revealedHands[logicalSeat];
          return (
            <SeatView
              key={position}
              ariaLabel={`${position} 座位`}
              className={`seat ${positionClass[position]}`}
              zIndex={1}
              name={model.playerNames[logicalSeat]}
              handSize={model.remainingCardCounts[logicalSeat]}
              finishIndex={game.finished?.indexOf(logicalSeat) ?? -1}
            >
              {revealed ? (
                <RevealedHand
                  groups={revealed}
                  handLayout={model.handLayout}
                  levelRank={adapter.levelRank}
                  ariaLabel={`${model.playerNames[logicalSeat]}明牌`}
                />
              ) : null}
              <PublicActions
                actions={model.publicActions[logicalSeat]}
                className="seat-actions"
                levelRank={adapter.levelRank}
              />
            </SeatView>
          );
        })}
        {roundOver ? (
          <RoundResult
            finish={game.finished ?? []}
            viewerSeat={model.viewerLogicalSeat}
            nameOf={(seat) =>
              `${model.playerNames[seat]}${seat === model.viewerLogicalSeat ? "（你）" : ""}`
            }
            matchOver={winner !== undefined}
          >
            {!winner ? (
              <p>
                {awaitingContinue.some((item) => item.seat === model.viewerLogicalSeat)
                  ? "点击任意处或按任意键继续"
                  : `已确认，等待${awaitingContinue
                      .map((item) => model.playerNames[item.seat])
                      .join("、")}继续`}
              </p>
            ) : onRestartMatch ? (
              <button type="button" onClick={onRestartMatch} disabled={restartPending}>
                重新开赛
              </button>
            ) : (
              <p>等待房主重新开赛。</p>
            )}
            {notice ? <p className="round-result-notice">{notice}</p> : null}
          </RoundResult>
        ) : (
          <section className="table-info" aria-label="桌面信息">
            <p>
              {adapter.isTrickCompletionVisible
                ? "本墩全员不要，正在结墩。"
                : (adapter.tributeWaiting ?? `轮到：${model.playerNames[model.currentActorSeat]}`)}
            </p>
            <p>
              {model.highestPlay
                ? `当前牌由${model.playerNames[game.highestPlay!.actor]}压住。`
                : adapter.tributeWaiting
                  ? "贡牌完成后决定谁先出牌。"
                  : `${model.playerNames[game.leader ?? game.seat]}领出。`}
            </p>
            <p className="table-status" role="status">
              {game.highestPlay?.patternLabel ? `已出${game.highestPlay.patternLabel}。` : notice}
            </p>
          </section>
        )}
        <PublicActions
          actions={model.publicActions[model.viewerLogicalSeat]}
          className="seat-actions south-actions"
          levelRank={adapter.levelRank}
        />
        <section className="human-seat" aria-label="你的手牌">
          <ActionControls
            canPlay={model.canPlay}
            canPass={model.canPass}
            canHint={model.canHint}
            isActionPending={model.isActionPending}
            selectedCardIds={model.selectedCardIds}
            onPlay={(cardIds) => {
              if (game.tributeAction && cardIds.length === 1)
                onTribute(game.tributeAction.kind, cardIds[0]);
              else callbacks.onPlay(cardIds);
            }}
            onPass={callbacks.onPass}
            onHint={callbacks.onHint}
            playLabel={
              game.tributeAction
                ? game.tributeAction.kind === "return"
                  ? "确认还贡"
                  : "确认进贡"
                : undefined
            }
          />
          <p className="selected-play-status" aria-live="polite">
            {adapter.selectionStatus}
          </p>
          <HandView
            groups={model.ownHand}
            handLayout={model.handLayout}
            selectedCardIds={model.selectedCardIds}
            selectableCardIds={model.selectableCardIds}
            draggable
            levelRank={adapter.levelRank}
            onToggleCard={callbacks.onToggleCard}
            {...adapter.handDrag}
          />
          <p className="human-seat-identity">
            <strong className="human-seat-name">
              {model.playerNames[model.viewerLogicalSeat]}
            </strong>
            <PlayerCardCount
              handSize={model.remainingCardCounts[model.viewerLogicalSeat]}
              finishIndex={game.finished?.indexOf(model.viewerLogicalSeat) ?? -1}
            />
          </p>
        </section>
        <p id="hand-arrangement-help">
          已按牌面自动整理。可拖拽牌到另一张牌前方理牌，也可按 Alt 加左右方向键移动当前牌。
        </p>
      </TableView>
    </section>
  );
}

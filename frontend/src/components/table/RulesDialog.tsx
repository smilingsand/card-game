import { TABLE_RULES_VERSION } from "@card-game/guandan-core";
import { useEffect, useRef } from "react";

/** 与根目录 README 的规则表保持一致；规则改变时两处一起改。 */
const RULES: readonly (readonly [topic: string, text: string])[] = [
  ["座位", "南、北一队，东、西一队。按南 → 东 → 北 → 西的顺序出牌。"],
  [
    "牌型",
    "单张、对子、三张、三带二、顺子（5 张）、三连对（3 个连续对子）、钢板（2 组连续三张）、炸弹（4 张或更多同点数）、同花顺（5 张）、四王炸。"
  ],
  [
    "大小",
    "大王 > 小王 > 级牌 > A > K > … > 2。跟牌要牌型和张数都相同且更大，炸弹类可以压其他牌型。顺子、三连对和钢板里，级牌按原来的点数算，A 也可以当 1 用。"
  ],
  ["逢人配", "红桃级牌可代替大小王以外的任意牌。"],
  ["炸弹大小", "四王炸 > 六张及以上炸弹 > 同花顺 > 五张炸弹 > 四张炸弹。"],
  [
    "一局结束",
    "头游和二游是队友时，本局立即结束，另外两家不再比名次，叫“双下”。否则打到第三家出完，剩下的一家是末游。"
  ],
  ["升级", "头游方升级：队友二游升 3 级，三游升 2 级，末游升 1 级。"],
  [
    "进贡、还贡",
    "末游向头游进贡最大的牌（红桃级牌除外），头游还一张 2 到 10 的非级牌；队友之间也一样。双下时输方两人都进贡，大的给头游，小的给二游；一样大时，头游的下家贡给头游，另一家贡给二游。进贡的人合计握有两张大王时抗贡，不用进贡；小王不算，系统自动判定。"
  ],
  [
    "下一局先出",
    "进贡的人先出；双下时贡牌大的先出，一样大时头游的下家先出。抗贡时头游先出。下家是出牌顺序中的下一位，按逆时针方向数。"
  ],
  [
    "过 A",
    "打本方的 A 时，头游且队友不是末游，赢得整场。否则留在 A 继续打，次数不限，也不退回 2。"
  ],
  [
    "打谁的级",
    "由上一局的头游方决定。对方主打时，本方即使已到 A，拿头游也只是取回主打权，下一局才能冲过 A。"
  ]
];

/** 规则面板；单人和多人共用。 */
export function RulesDialog({ onClose }: { readonly onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  /** 浏览器的 close 事件要等下一帧，页面在后台时不会来，所以主动通知。 */
  const close = () => {
    dialogRef.current?.close();
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="rules-dialog"
      aria-labelledby="rules-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClose={onClose}
      onClick={(event) => {
        // 内容铺满面板，点到 dialog 本身就是点了外面的遮罩。
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="rules-content">
        <h2 id="rules-dialog-title">规则</h2>
        <dl>
          {RULES.map(([topic, text]) => (
            <div key={topic}>
              <dt>{topic}</dt>
              <dd>{text}</dd>
            </div>
          ))}
        </dl>
        <footer>
          <small>规则版本 {TABLE_RULES_VERSION}</small>
          <button type="button" autoFocus onClick={close}>
            关闭
          </button>
        </footer>
      </div>
    </dialog>
  );
}

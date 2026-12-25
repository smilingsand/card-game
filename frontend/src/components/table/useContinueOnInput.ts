import { useEffect, useRef } from "react";

/** 画面刚停住时，手可能还在连点；这段时间内的输入不算。 */
const SETTLE_MS = 500;
/** 截图、切换窗口和移动焦点用的键，不是“看完了”的意思。 */
const IGNORED_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "ContextMenu",
  "Control",
  "Meta",
  "PrintScreen",
  "Shift",
  "Tab"
]);

/** 按钮、下拉框和规则面板上的操作归它们自己。 */
function belongsToControl(event: MouseEvent | KeyboardEvent): boolean {
  if (!(event.target instanceof Element)) return false;
  if (event.target.closest("select, dialog")) return true;
  if (!event.target.closest("button:not(:disabled)")) return false;
  return !(event instanceof KeyboardEvent) || event.key === "Enter" || event.key === " ";
}

function isDeliberateKey(event: KeyboardEvent): boolean {
  return !(
    event.repeat ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    IGNORED_KEYS.has(event.key) ||
    /^F\d+$/u.test(event.key)
  );
}

/**
 * 局末停住后，点击页面任意处（含轻点和右键）或按任意键继续；单人和多人共用。
 * 用 click 而不是 pointerdown：手机上滑动看牌不会被当成点击。
 */
export function useContinueOnInput(active: boolean, onContinue: () => void): void {
  const latest = useRef(onContinue);
  latest.current = onContinue;
  useEffect(() => {
    if (!active) return;
    const handle = (event: MouseEvent | KeyboardEvent) => {
      if (belongsToControl(event)) return;
      if (event instanceof KeyboardEvent && !isDeliberateKey(event)) return;
      // 不弹出右键菜单，空格和方向键也不要滚动页面。
      event.preventDefault();
      latest.current();
    };
    const timer = window.setTimeout(() => {
      window.addEventListener("click", handle);
      window.addEventListener("contextmenu", handle);
      window.addEventListener("keydown", handle);
    }, SETTLE_MS);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("click", handle);
      window.removeEventListener("contextmenu", handle);
      window.removeEventListener("keydown", handle);
    };
  }, [active]);
}

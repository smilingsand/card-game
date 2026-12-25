import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useContinueOnInput } from "./useContinueOnInput";

function Probe({
  active,
  onContinue
}: {
  readonly active: boolean;
  readonly onContinue: () => void;
}) {
  useContinueOnInput(active, onContinue);
  return (
    <main>
      <button type="button">规则</button>
      <button type="button" disabled>
        出牌
      </button>
      <select aria-label="策略" />
      <dialog open aria-label="规则面板">
        <p>规则内容</p>
      </dialog>
      <p>牌桌空白处</p>
    </main>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function renderActive() {
  const onContinue = vi.fn();
  const view = render(<Probe active onContinue={onContinue} />);
  act(() => vi.advanceTimersByTime(600));
  return { onContinue, ...view };
}

it.each([
  ["左键或轻点", () => fireEvent.click(screen.getByText("牌桌空白处"))],
  ["右键", () => fireEvent.contextMenu(screen.getByText("牌桌空白处"))],
  ["字母键", () => fireEvent.keyDown(document.body, { key: "a" })],
  ["空格键", () => fireEvent.keyDown(document.body, { key: " " })],
  ["中文输入法下按键", () => fireEvent.keyDown(document.body, { key: "Process" })]
])("%s会继续", (_, input) => {
  const { onContinue } = renderActive();
  input();
  expect(onContinue).toHaveBeenCalledOnce();
});

it("刚出现的半秒内不算，免得打最后一手时的连点跳过结果", () => {
  const onContinue = vi.fn();
  render(<Probe active onContinue={onContinue} />);
  act(() => vi.advanceTimersByTime(300));
  fireEvent.click(screen.getByText("牌桌空白处"));
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(onContinue).not.toHaveBeenCalled();
});

it("点按钮、下拉框和规则面板只做它们自己的事", () => {
  const { onContinue } = renderActive();
  fireEvent.click(screen.getByRole("button", { name: "规则" }));
  fireEvent.keyDown(screen.getByRole("button", { name: "规则" }), { key: "Enter" });
  fireEvent.click(screen.getByLabelText("策略"));
  fireEvent.keyDown(screen.getByLabelText("策略"), { key: "ArrowDown" });
  fireEvent.click(screen.getByText("规则内容"));
  fireEvent.keyDown(screen.getByText("规则内容"), { key: "Escape" });
  expect(onContinue).not.toHaveBeenCalled();
});

it.each([
  [{ key: "Shift" }],
  [{ key: "Meta" }],
  [{ key: "PrintScreen" }],
  [{ key: "F5" }],
  [{ key: "Tab" }],
  [{ key: "c", ctrlKey: true }],
  [{ key: "s", metaKey: true, shiftKey: true }],
  [{ key: "Enter", repeat: true }]
])("截图、切换窗口和按住不放不算：%o", (key) => {
  const { onContinue } = renderActive();
  fireEvent.keyDown(document.body, key);
  expect(onContinue).not.toHaveBeenCalled();
});

it("不在局末时不响应，离开局末后也不再响应", () => {
  const { onContinue, rerender } = renderActive();
  rerender(<Probe active={false} onContinue={onContinue} />);
  act(() => vi.advanceTimersByTime(600));
  fireEvent.click(screen.getByText("牌桌空白处"));
  fireEvent.keyDown(document.body, { key: "a" });
  expect(onContinue).not.toHaveBeenCalled();
});

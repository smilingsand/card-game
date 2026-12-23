import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RulesDialog } from "./RulesDialog";

describe("规则面板", () => {
  it.each([
    ["点“关闭”", () => fireEvent.click(screen.getByRole("button", { name: "关闭" }))],
    [
      "按 Esc",
      () => {
        const dialog = screen.getByRole("dialog");
        fireEvent(dialog, createEvent("cancel", dialog, { cancelable: true }));
      }
    ],
    ["点面板外面", () => fireEvent.click(screen.getByRole("dialog"))]
  ])("%s会立即通知牌桌，不等浏览器的 close 事件", (_, close) => {
    const onClose = vi.fn();
    render(<RulesDialog onClose={onClose} />);
    close();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("点规则文字不会关闭", () => {
    const onClose = vi.fn();
    render(<RulesDialog onClose={onClose} />);
    fireEvent.click(screen.getByText("逢人配"));
    expect(onClose).not.toHaveBeenCalled();
  });
});

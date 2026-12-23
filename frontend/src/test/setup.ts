import "@testing-library/jest-dom/vitest";

// jsdom 还没有实现 <dialog> 的打开和关闭，这里只补上测试需要的部分。
// 真实浏览器要到下一帧才发出 close 事件，页面在后台时会一直不发，所以这里也不发。
if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
  };
}

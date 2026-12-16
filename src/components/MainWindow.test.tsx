// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { StateEffect } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { NoteMetadata } from "../features/notes/types";
import type { AppConfig } from "../features/settings/types";
import { ContextMenuProvider } from "./ContextMenu";
import { MainWindow } from "./MainWindow";
import * as ToastModule from "./Toast";

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));

// 「磁盘上的外部文件历史」「磁盘上的外部文件」「系统指定的启动文件」：
// 模拟重启时保留前两份即可，startupFile 按产品语义只被取走一次
let historyDisk: { files: { path: string; category?: string }[]; lastSelected: string | null };
let filesOnDisk: Record<string, string>;
let startupFile: string | null;
let failHistoryGet: boolean;
// external_file_times 的「磁盘时间」：未显式给出的文件按存在处理，返回一个固定值，
// 让默认排序下的并列确定（并列规则：笔记在前、id 升序）
let fileTimesDisk: Record<string, { modifiedAt: number; createdAt: number | null }>;
// config_save 的写入目标：config_get 从它读，用来模拟重启后读回排序等配置
let configDisk: AppConfig;
// categories_list 的返回值：改名 / 删除分类的用例要先改这里再触发操作，模拟后端的真实副作用
let categoryList: string[];
const eventHandlers = new Map<string, (event: { payload: unknown }) => void>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauri.invoke,
  convertFileSrc: (path: string) => path,
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(),
  listen: tauri.listen,
}));

vi.mock("@tauri-apps/api/window", () => ({
  currentMonitor: vi.fn(() => Promise.resolve(null)),
  getCurrentWindow: () => ({
    label: "main",
    isMaximized: () => Promise.resolve(false),
    onDragDropEvent: () => Promise.resolve(() => {}),
    onResized: () => Promise.resolve(() => {}),
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const config: AppConfig = {
  locale: "zh-CN",
  dataDir: "/home/user/.floral",
  globalShortcut: "Control+Alt+N",
  closeToTray: true,
  autostart: false,
  // 纯文本编辑视图：便于顺带验证 textarea 上的 Esc
  defaultViewMode: "edit",
  noteAutoSave: true,
  noteSurfaceAutoSave: true,
  tileColor: "#f6f3ec",
  tileColorMode: "system",
  theme: "system",
  fontSize: 14,
  surfaceFontSize: 14,
  tabIndentSize: 2,
  externalFileAutoSave: false,
  rememberSurfaceSize: true,
  tileCtrlClose: true,
  notepadEscClose: true,
  sidebarSort: "updatedAt",
  tileDoubleClickToEdit: true,
  tileSaveReturnsToPin: false,
  tileRenderMarkdown: true,
  renderHtmlMarkdown: false,
  splitScrollSync: true,
  codeBlockLineNumbers: false,
  editorLineNumbers: false,
  liveActiveHighlight: "off",
  codeWrap: true,
  toggleVisibilityShortcut: "Control+Alt+M",
  openAtCursor: true,
};

const stamp = (day: number) => `2026-11-${String(day).padStart(2, "0")}T10:00:00Z`;
const note = (id: string, title: string, category: string, day: number): NoteMetadata => ({
  id,
  title,
  fileName: `${id}.md`,
  category,
  createdAt: stamp(day),
  updatedAt: stamp(day),
  wordCount: 1,
  preview: `${title} 的预览`,
});

// 未分类两篇 + 「工作」两篇 + 「归档」一篇
const notes = [
  note("a1", "归档 1", "归档", 1),
  note("w2", "工作 2", "工作", 2),
  note("w1", "工作 1", "工作", 3),
  note("u2", "未分类 2", "", 4),
  note("u1", "未分类 1", "", 5),
];
const categories = ["工作", "归档"];

// 菜单打开 / 切换子面板后的自动聚焦走 requestAnimationFrame；改成手动刷帧
const frames: Array<FrameRequestCallback | null> = [];
vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
  frames.push(callback);
  return frames.length;
});
vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
  frames[handle - 1] = null;
});

let container: HTMLDivElement;
let root: Root;

async function flushFrames() {
  const pending = frames
    .splice(0)
    .filter((callback): callback is FrameRequestCallback => callback !== null);
  await act(async () => {
    pending.forEach((callback) => callback(0));
  });
}

/** 让挂起的事件循环任务（加载笔记、菜单退场动画等）跑完 */
const settle = (ms = 0) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

function key(target: EventTarget, name: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key: name,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => target.dispatchEvent(event));
  return event;
}

const noteItems = () =>
  Array.from(container.querySelectorAll<HTMLElement>('[data-note-item="true"]'));
const titleOf = (item: HTMLElement) => item.querySelector("span")?.textContent ?? "";
const noteItem = (title: string) => {
  const item = noteItems().find((element) => titleOf(element) === title);
  if (!item) throw new Error(`note item not rendered: ${title}`);
  return item;
};
const categoryHeader = (name: string) => {
  const header = Array.from(container.querySelectorAll<HTMLElement>('[class*="group/cat"]')).find(
    (element) => element.querySelector("span")?.textContent === name,
  );
  if (!header) throw new Error(`category header not rendered: ${name}`);
  return header;
};
/** 收起分类下的笔记项仍在 DOM 里，只是不可见 */
const isCollapsed = (item: HTMLElement) =>
  item.closest('[data-category-collapsed="true"]') !== null;
const visibleItems = () => noteItems().filter((item) => !isCollapsed(item));

const menus = () => Array.from(container.querySelectorAll<HTMLElement>('[role="menu"]'));
const menuItemsOf = (menu: HTMLElement) =>
  Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
const labelOf = (item: HTMLElement) => item.textContent ?? "";
const focusedLabel = () =>
  document.activeElement?.getAttribute("role") === "menuitem"
    ? labelOf(document.activeElement as HTMLElement)
    : null;

/* 外部文件记录 / 归类用例的公共辅助：重启、打开入口、落盘断言。两组用例共用 */

const editorValue = () => container.querySelector<HTMLTextAreaElement>("textarea")!.value;
const externalFileItems = () =>
  Array.from(container.querySelectorAll<HTMLElement>('[data-external-file="true"]'));
const externalFileItem = (path: string) => {
  const item = externalFileItems().find((el) => el.querySelector("p")?.textContent === path);
  if (!item) throw new Error(`external file item not rendered: ${path}`);
  return item;
};
const persistedPaths = () => historyDisk.files.map((entry) => entry.path);
const historySaves = () =>
  tauri.invoke.mock.calls.filter(([command]) => command === "external_file_history_save");
const invokeCalls = (command: string) =>
  tauri.invoke.mock.calls.filter(([name]) => name === command);

async function until(condition: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await settle(10);
  if (!condition()) throw new Error("condition not met in time");
}

/** 直接触发第二实例的 open-external-file 事件（四个打开入口的公共汇点） */
async function emitExternalFile(path: string) {
  const handler = eventHandlers.get("open-external-file");
  if (!handler) throw new Error("no open-external-file listener");
  await act(async () => {
    handler({ payload: path });
  });
  await settle();
}

/** 模拟重启：卸载组件后用同一份磁盘状态（historyDisk / filesOnDisk）重新渲染 */
async function restartApp() {
  await act(async () => root.unmount());
  container.remove();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <ContextMenuProvider>
        <MainWindow />
      </ContextMenuProvider>,
    );
  });
  await settle();
  await flushFrames();
}

async function openBothFiles() {
  filesOnDisk[A] = "AAA 的内容";
  filesOnDisk[B] = "BBB 的内容";
  await emitExternalFile(A);
  await emitExternalFile(B);
}

/* 指针事件拖拽：jsdom 没有 PointerEvent，按事件名派发 MouseEvent，React 按事件名监听 */

function firePointer(
  target: EventTarget,
  name: "pointerdown" | "pointermove" | "pointerup",
  x: number,
  y: number,
) {
  act(() => {
    target.dispatchEvent(
      new MouseEvent(name, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: x,
        clientY: y,
      }),
    );
  });
}

/** 给 document 挂一个按坐标返回固定元素的 elementFromPoint（jsdom 没有），返回恢复函数 */
function stubElementFromPoint(locate: (x: number, y: number) => Element | null) {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    writable: true,
    value: locate,
  });
  return () => {
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  };
}

/** 拖动条目到落点坐标：按下 → 越过阈值 → 移到落点 → 松手 */
async function dragTo(item: HTMLElement, x: number, y: number) {
  firePointer(item, "pointerdown", 10, 10);
  firePointer(item, "pointermove", 30, 30);
  firePointer(item, "pointermove", x, y);
  firePointer(item, "pointerup", x, y);
  await settle();
}

/** 打开条目的右键菜单（外部文件 / 笔记共用同一份菜单状态） */
async function openContextMenu(item: HTMLElement) {
  act(() =>
    item.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 20,
      }),
    ),
  );
  await flushFrames();
}

/** 受控输入框赋值：走原型 setter 绕过 React 的值追踪，再派发 input 事件 */
function typeInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
}

/** 某个分类的落点：分组外层的 div（一个属性同时覆盖分类头和分类体） */
const categoryZone = (name: string) => categoryHeader(name).parentElement as HTMLElement;

const A = "D:\\notes\\a.md";
const B = "D:\\notes\\b.txt";

beforeEach(async () => {
  historyDisk = { files: [], lastSelected: null };
  filesOnDisk = {};
  startupFile = null;
  failHistoryGet = false;
  fileTimesDisk = {};
  configDisk = { ...config };
  categoryList = [...categories];
  eventHandlers.clear();
  tauri.invoke.mockClear();
  tauri.listen.mockImplementation(
    async (name: string, handler: (event: { payload: unknown }) => void) => {
      eventHandlers.set(name, handler);
      return () => eventHandlers.delete(name);
    },
  );
  tauri.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case "config_get":
        return configDisk;
      case "config_save":
        configDisk = args?.config as AppConfig;
        return configDisk;
      case "global_shortcut_check":
        return { available: true, conflictType: "none", message: "" };
      case "notes_list":
        return notes;
      case "categories_list":
        return categoryList;
      case "notes_get": {
        const metadata = notes.find((entry) => entry.id === args?.id);
        if (!metadata) throw new Error(`unexpected notes_get for ${String(args?.id)}`);
        return { ...metadata, content: `${metadata.title} 的正文` };
      }
      case "take_startup_file": {
        const value = startupFile;
        startupFile = null;
        return value;
      }
      case "external_file_history_get":
        if (failHistoryGet) throw new Error("history read failed");
        return historyDisk;
      case "external_file_history_save":
        historyDisk = (args?.history ?? {
          files: [],
          lastSelected: null,
        }) as typeof historyDisk;
        return null;
      case "read_external_file": {
        const path = String(args?.path);
        if (!(path in filesOnDisk)) throw new Error(`file not found: ${path}`);
        return filesOnDisk[path];
      }
      case "get_file_modified_time": {
        const path = String(args?.path);
        if (!(path in filesOnDisk)) throw new Error(`file not found: ${path}`);
        return 1000;
      }
      case "external_file_times": {
        const paths = (args?.paths ?? []) as string[];
        return paths.map((path) => {
          if (!(path in filesOnDisk)) return null;
          return fileTimesDisk[path] ?? { modifiedAt: 1000, createdAt: 1000 };
        });
      }
      case "save_external_file":
        filesOnDisk[String(args?.path)] = String(args?.content);
        return null;
      case "update_status":
        return { status: "idle", latestVersion: null };
      case "images_get_base_dir":
        return null;
      case "images_save":
        return "images/a1/photo.png";
      default:
        return null;
    }
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <ContextMenuProvider>
        <MainWindow />
      </ContextMenuProvider>,
    );
  });
  // 引导流程：读配置 / 笔记列表 / 分类，再加载第一篇笔记
  await settle();
  await flushFrames();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("main window note list keyboard support", () => {
  test("every note item is focusable with a visible focus ring", () => {
    expect(noteItems()).toHaveLength(5);
    for (const item of noteItems()) {
      expect(item.tabIndex).toBe(0);
      expect(item.className).toContain("focus-visible:outline-none");
      expect(item.className).toContain("focus-visible:ring-2");
      expect(item.className).toContain("focus-visible:ring-bamboo/50");
      // 焦点环走 box-shadow：只过渡颜色，否则 600ms 的过渡会让焦点环跟着慢慢淡入
      expect(item.className).toContain("transition-colors");
      expect(item.className).not.toContain("transition-all");
    }
  });

  test("↑/↓ walk the visible items in display order, across category groups", async () => {
    // 分类默认收起：先展开两个分类，让列表横跨「工作 / 归档 / 未分类」三个分组
    act(() => categoryHeader("工作").click());
    act(() => categoryHeader("归档").click());

    const order = visibleItems().map(titleOf);
    // 分组顺序：分类（按名称）在前、未分类在后；组内按更新时间倒序
    expect(order).toEqual(["工作 1", "工作 2", "归档 1", "未分类 1", "未分类 2"]);

    noteItem(order[0]).focus();
    for (const title of order.slice(1)) {
      key(document.activeElement!, "ArrowDown");
      expect(document.activeElement).toBe(noteItem(title));
    }
    // 到底后不再移动
    key(document.activeElement!, "ArrowDown");
    expect(titleOf(document.activeElement as HTMLElement)).toBe(order[order.length - 1]);

    for (const title of [...order].reverse().slice(1)) {
      key(document.activeElement!, "ArrowUp");
      expect(document.activeElement).toBe(noteItem(title));
    }
    key(document.activeElement!, "ArrowUp");
    expect(titleOf(document.activeElement as HTMLElement)).toBe(order[0]);
  });

  test("↑/↓ never move focus into a collapsed category", async () => {
    act(() => categoryHeader("工作").click());
    expect(visibleItems().map(titleOf)).toEqual(["工作 1", "工作 2", "未分类 1", "未分类 2"]);
    // 「归档」仍收起：它的笔记项还在 DOM 里
    expect(noteItems().filter(isCollapsed).map(titleOf)).toEqual(["归档 1"]);

    // 焦点万一落在收起的笔记项上：上下都找不到相邻的可见项，保持不动、不报错
    noteItem("归档 1").focus();
    key(document.activeElement!, "ArrowDown");
    key(document.activeElement!, "ArrowUp");
    expect(titleOf(document.activeElement as HTMLElement)).toBe("归档 1");

    // 紧邻收起分组的可见项，直接越过它
    noteItem("工作 2").focus();
    key(document.activeElement!, "ArrowDown");
    expect(titleOf(document.activeElement as HTMLElement)).toBe("未分类 1");

    key(document.activeElement!, "ArrowUp");
    expect(titleOf(document.activeElement as HTMLElement)).toBe("工作 2");
  });

  test("collapsed categories are inert, so Tab never lands on their hidden note items", () => {
    const bodyOf = (item: HTMLElement) => item.closest(".category-body")!;

    // 分类默认全部收起
    expect(bodyOf(noteItem("工作 1")).hasAttribute("inert")).toBe(true);
    expect(bodyOf(noteItem("归档 1")).hasAttribute("inert")).toBe(true);

    act(() => categoryHeader("工作").click());

    expect(bodyOf(noteItem("工作 1")).hasAttribute("inert")).toBe(false);
    expect(bodyOf(noteItem("归档 1")).hasAttribute("inert")).toBe(true);
  });

  test("Enter opens the focused note", async () => {
    tauri.invoke.mockClear();
    noteItem("未分类 2").focus();

    key(document.activeElement!, "Enter");
    await settle();

    expect(tauri.invoke).toHaveBeenCalledWith("notes_get", { id: "u2" });
    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="无标题笔记"]')!.value,
    ).toBe("未分类 2");
    expect(container.querySelector("textarea")!.value).toBe("未分类 2 的正文");
  });

  test("Shift+F10 and the ContextMenu key open the note menu on the focused item", async () => {
    const item = noteItem("未分类 1");
    item.focus();

    // 单按 F10 不是唤出菜单的按键
    key(item, "F10");
    await flushFrames();
    expect(menus()).toHaveLength(0);

    expect(key(item, "F10", { shiftKey: true }).defaultPrevented).toBe(true);
    await flushFrames();

    expect(menus()).toHaveLength(1);
    const menu = menus()[0];
    expect(menu.tabIndex).toBe(-1);
    expect(menuItemsOf(menu).map(labelOf)).toEqual(["导出 Markdown", "移动到分类…", "删除笔记"]);
    expect(focusedLabel()).toBe("导出 Markdown");

    key(document.activeElement!, "Escape");
    await settle(200);
    expect(menus()).toHaveLength(0);

    key(item, "ContextMenu");
    await flushFrames();
    expect(menus()).toHaveLength(1);
    expect(focusedLabel()).toBe("导出 Markdown");
  });

  test("the note menu is fully operable from the keyboard", async () => {
    noteItem("未分类 1").focus();
    key(document.activeElement!, "F10", { shiftKey: true });
    await flushFrames();

    key(document.activeElement!, "ArrowDown");
    expect(focusedLabel()).toBe("移动到分类…");
    key(document.activeElement!, "ArrowDown");
    key(document.activeElement!, "ArrowDown");
    expect(focusedLabel()).toBe("删除笔记");
    key(document.activeElement!, "ArrowUp");
    expect(focusedLabel()).toBe("移动到分类…");

    // 进入「移动到分类」子面板：焦点落到首项「返回」
    act(() => document.activeElement!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flushFrames();
    expect(menuItemsOf(menus()[0]).map(labelOf)).toEqual(["返回", "未分类", "工作", "归档"]);
    expect(focusedLabel()).toBe("返回");

    key(document.activeElement!, "ArrowDown");
    key(document.activeElement!, "ArrowDown");
    expect(focusedLabel()).toBe("工作");

    // 回到主面板：焦点重新落到首项
    key(document.activeElement!, "ArrowUp");
    key(document.activeElement!, "ArrowUp");
    expect(focusedLabel()).toBe("返回");
    act(() => document.activeElement!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flushFrames();
    expect(focusedLabel()).toBe("导出 Markdown");
  });

  test("choosing a category with the keyboard moves the note", async () => {
    tauri.invoke.mockClear();
    noteItem("未分类 1").focus();
    key(document.activeElement!, "F10", { shiftKey: true });
    await flushFrames();
    act(() => menuItemsOf(menus()[0])[1].click()); // 移动到分类…
    await flushFrames();

    act(() => menuItemsOf(menus()[0])[2].click()); // 工作
    await settle(200);

    expect(tauri.invoke).toHaveBeenCalledWith("notes_move_category", {
      id: "u1",
      category: "工作",
    });
    expect(menus()).toHaveLength(0);
  });

  test("Esc on the note menu hands focus back to the note item that opened it", async () => {
    const item = noteItem("未分类 2");
    item.focus();
    key(item, "F10", { shiftKey: true });
    await flushFrames();
    expect(document.activeElement).not.toBe(item);

    key(document.activeElement!, "Escape");

    expect(document.activeElement).toBe(item);
    // 还焦后可以直接接着用方向键浏览列表
    key(item, "ArrowUp");
    expect(document.activeElement).toBe(noteItem("未分类 1"));
    await settle(200);
    expect(menus()).toHaveLength(0);
  });
});

describe("main window menus and editor Esc", () => {
  test("the category menu is fully operable from the keyboard", async () => {
    const header = categoryHeader("归档");
    act(() =>
      header.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 20,
        }),
      ),
    );
    await flushFrames();

    expect(menus()).toHaveLength(1);
    expect(menuItemsOf(menus()[0]).map(labelOf)).toEqual(["重命名", "删除分类"]);
    expect(focusedLabel()).toBe("重命名");

    key(document.activeElement!, "ArrowDown");
    expect(focusedLabel()).toBe("删除分类");

    // 切到删除确认面板：焦点落到「确认删除」
    act(() => document.activeElement!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flushFrames();
    expect(menuItemsOf(menus()[0]).map(labelOf)).toEqual(["确认删除", "取消"]);
    expect(focusedLabel()).toBe("确认删除");

    key(document.activeElement!, "ArrowDown");
    expect(focusedLabel()).toBe("取消");

    key(document.activeElement!, "Escape");
    await settle(200);
    expect(menus()).toHaveLength(0);
  });

  test("Esc in the plain editor releases focus and nothing else", async () => {
    const textarea = container.querySelector("textarea")!;
    act(() => textarea.focus());

    // 输入法组合中的 Esc 是取消候选：不退出编辑
    key(textarea, "Escape", { isComposing: true });
    expect(document.activeElement).toBe(textarea);

    key(textarea, "Escape");
    expect(document.activeElement).not.toBe(textarea);

    // 编辑器内容与窗口都原样保留
    expect(container.querySelector("textarea")!.value).toBe("归档 1 的正文");
    expect(noteItems()).toHaveLength(5);
  });
});

describe("font zoom and shortcut recording alongside the keyboard navigation", () => {
  const editorFontSize = () => container.querySelector("textarea")!.style.fontSize;
  const savedConfigs = () =>
    tauri.invoke.mock.calls
      .filter(([command]) => command === "config_save")
      .map(([, args]) => (args as { config: AppConfig }).config);

  /** 等某个条件成立（懒加载的设置面板、定时器触发的状态更新等） */
  async function until(condition: () => boolean, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) await settle(10);
    if (!condition()) throw new Error("condition not met in time");
  }

  async function openSettings() {
    act(() => container.querySelector<HTMLButtonElement>('button[title="设置"]')!.click());
    await until(() => container.querySelector("aside") !== null);
    await flushFrames(); // 面板内容滑入
    await settle(80); // 打开 60ms 后焦点自动移入面板
  }

  test("Ctrl/Cmd + = / - / 0 keep zooming wherever focus sits", async () => {
    tauri.invoke.mockClear();

    // 焦点在笔记项上
    noteItem("未分类 1").focus();
    key(document.activeElement!, "=", { ctrlKey: true });
    expect(editorFontSize()).toBe("15px");

    // 焦点在编辑器里
    const textarea = container.querySelector("textarea")!;
    act(() => textarea.focus());
    key(textarea, "=", { ctrlKey: true });
    expect(editorFontSize()).toBe("16px");
    key(textarea, "-", { metaKey: true });
    expect(editorFontSize()).toBe("15px");

    // 焦点在打开的笔记菜单里：菜单只接管 ↑/↓/Esc，缩放键照常冒泡到 document
    noteItem("未分类 1").focus();
    key(document.activeElement!, "F10", { shiftKey: true });
    await flushFrames();
    expect(menus()).toHaveLength(1);
    key(document.activeElement!, "=", { ctrlKey: true });
    expect(editorFontSize()).toBe("16px");
    expect(focusedLabel()).toBe("导出 Markdown");
    key(document.activeElement!, "0", { ctrlKey: true });
    expect(editorFontSize()).toBe("14px");

    // 保存是防抖的：停手后只落盘最后一次
    await settle(350);
    expect(savedConfigs().map((saved) => saved.fontSize)).toEqual([14]);
  });

  test("while recording a shortcut, Esc only cancels the recording and zoom stays out", async () => {
    await openSettings();
    const panel = () => container.querySelector<HTMLElement>("aside");
    // 面板打开后焦点自动落在首个控件（标题栏的关闭按钮）上
    expect(document.activeElement).toBe(panel()!.querySelector("button"));

    // Chromium 下点击 / 键盘触发都会让录制按钮持有焦点
    const record = Array.from(panel()!.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.includes("点击录制"),
    )!;
    act(() => record.focus());
    act(() => record.click());
    await until(() => panel()!.querySelector('[data-shortcut-recorder-recording="true"]') !== null);
    const isRecording = () =>
      panel()!.querySelector('[data-shortcut-recorder-recording="true"]') !== null;

    // 录制期按 Ctrl+= 是在录入快捷键：字号不变，组合键被录进去
    tauri.invoke.mockClear();
    key(record, "=", { ctrlKey: true });
    expect(editorFontSize()).toBe("14px");
    // 录制结束后还要等冲突检测返回，新快捷键才会写进配置
    await until(() => !isRecording());
    await until(() => Boolean(record.textContent?.includes("Ctrl+=")));
    await settle(350);
    expect(savedConfigs().map((saved) => saved.globalShortcut)).toEqual(["Ctrl+="]);

    // 录制期的 Esc：只取消录制，设置面板不关
    act(() => record.click());
    await until(() => isRecording());
    key(record, "Escape");
    await until(() => !isRecording());
    expect(panel()).not.toBeNull();
    expect(record.textContent).toContain("Ctrl+=");

    // 录制结束后，Esc 才关闭设置面板
    key(document.activeElement!, "Escape");
    await until(() => panel() === null, 1000);
  });
});

describe("toolbar insert local image", () => {
  const imageButton = () => container.querySelector<HTMLButtonElement>('button[title="插入图片"]');
  const fileInput = () => container.querySelector<HTMLInputElement>('input[type="file"]');
  const editor = () => container.querySelector<HTMLTextAreaElement>("textarea")!;
  const saveCalls = () => tauri.invoke.mock.calls.filter(([command]) => command === "images_save");

  /** 等某个条件成立（异步的 arrayBuffer / images_save 返回之后状态才会落地） */
  async function until(condition: () => boolean, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) await settle(10);
    if (!condition()) throw new Error("condition not met in time");
  }

  // jsdom 没有 document.execCommand：模拟 insertText 在选区处替换文本并把光标放到末尾
  function stubInsertText() {
    const original = Object.getOwnPropertyDescriptor(document, "execCommand");
    const execCommand = vi.fn((_command: string, _showUI: boolean, text?: string) => {
      const textarea = document.activeElement;
      if (!(textarea instanceof HTMLTextAreaElement) || text === undefined) return false;
      const { selectionStart, selectionEnd, value } = textarea;
      textarea.value = value.slice(0, selectionStart) + text + value.slice(selectionEnd);
      const cursor = selectionStart + text.length;
      textarea.setSelectionRange(cursor, cursor);
      return true;
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: execCommand,
    });
    return () => {
      if (original) Object.defineProperty(document, "execCommand", original);
      else delete (document as { execCommand?: unknown }).execCommand;
    };
  }

  // jsdom 的 File 没有 arrayBuffer()：按 handler 用到的字段造一个最简文件对象
  function pickFile(
    file: {
      name: string;
      type: string;
      size: number;
      arrayBuffer: () => Promise<ArrayBuffer>;
    } | null,
  ) {
    const input = fileInput()!;
    Object.defineProperty(input, "files", { configurable: true, value: file ? [file] : [] });
    act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
  }

  test("the button shares one hidden file input and does not steal focus", () => {
    const input = fileInput()!;
    expect(container.querySelectorAll('input[type="file"]')).toHaveLength(1);
    expect(input.accept).toBe("image/png,image/jpeg,image/gif,image/webp,image/bmp,image/svg+xml");
    expect(input.className).toContain("hidden");

    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => imageButton()!.dispatchEvent(mouseDown));
    expect(mouseDown.defaultPrevented).toBe(true);

    const click = vi.spyOn(input, "click");
    act(() => imageButton()!.click());
    expect(click).toHaveBeenCalledTimes(1);
  });

  test("picking an image saves its bytes into the note and inserts markdown at the cursor", async () => {
    const restore = stubInsertText();
    try {
      const textarea = editor();
      expect(textarea.value).toBe("归档 1 的正文");
      act(() => {
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      });
      const bytes = new Uint8Array([137, 80, 78, 71]);
      pickFile({
        name: "photo.png",
        type: "image/png",
        size: bytes.byteLength,
        arrayBuffer: async () => bytes.buffer,
      });
      await until(() => saveCalls().length === 1);
      await settle();

      // 直接传 Uint8Array（不是数字数组），元数据走 headers
      const [[command, payload, options]] = saveCalls();
      expect(command).toBe("images_save");
      expect(payload).toBeInstanceOf(Uint8Array);
      expect(Array.from(payload as Uint8Array)).toEqual([137, 80, 78, 71]);
      expect(options).toEqual({ headers: { "x-note-id": "a1", "x-image-ext": "png" } });

      expect(textarea.value).toBe("归档 1 的正文\n![](images/a1/photo.png)\n");
      expect(container.textContent).toContain("未保存");
      expect(fileInput()!.value).toBe("");
    } finally {
      restore();
    }
  });

  test("in the live view the markdown is written into the CodeMirror document", async () => {
    // 切到即时视图：CodeMirror 挂载、textarea 不再存在，工具栏仍是同一个按钮
    const liveTab = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "即时",
    )!;
    act(() => liveTab.click());
    await until(() => container.querySelector(".cm-content") !== null);
    await settle();
    expect(container.querySelector("textarea")).toBeNull();
    expect(imageButton()).not.toBeNull();

    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-content")!)!;
    expect(view.state.doc.toString()).toBe("归档 1 的正文");
    // 只看插入那一笔事务落下的光标：之后 CM 还会按 DOM 选区自行回写一笔 select，
    // 无布局的 jsdom 里那个位置不可靠（所有 Live 工具栏动作都走同一机制）
    let insertedHead = -1;
    view.dispatch({
      effects: StateEffect.appendConfig.of(
        EditorView.updateListener.of((update) => {
          if (update.docChanged) insertedHead = update.state.selection.main.head;
        }),
      ),
    });

    // 光标停在文档开头：不补前置换行，由 updateListener → onChange 标脏
    const bytes = new Uint8Array([137, 80, 78, 71]);
    pickFile({
      name: "photo.png",
      type: "image/png",
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.buffer,
    });
    await until(() => saveCalls().length === 1);
    await until(() => view.state.doc.toString().includes("![](images/a1/photo.png)"));
    expect(view.state.doc.toString()).toBe("![](images/a1/photo.png)\n归档 1 的正文");
    expect(insertedHead).toBe("![](images/a1/photo.png)\n".length);
    expect(container.textContent).toContain("未保存");
  });

  test("cancelling the picker or choosing a non-image inserts nothing", async () => {
    const restore = stubInsertText();
    const toast = vi.spyOn(ToastModule, "showToast");
    try {
      tauri.invoke.mockClear();
      const before = editor().value;

      pickFile(null);
      await settle();
      expect(saveCalls()).toHaveLength(0);
      expect(editor().value).toBe(before);
      expect(toast).not.toHaveBeenCalled();

      pickFile({
        name: "note.txt",
        type: "text/plain",
        size: 3,
        arrayBuffer: async () => new ArrayBuffer(3),
      });
      await until(() => toast.mock.calls.length > 0);
      await settle();
      expect(toast).toHaveBeenCalledWith("不支持的图片格式");
      expect(saveCalls()).toHaveLength(0);
      expect(editor().value).toBe(before);
      expect(fileInput()!.value).toBe("");
    } finally {
      toast.mockRestore();
      restore();
    }
  });
});

describe("external file open history across restarts", () => {
  test("restores the opened files and the last viewed one after a restart", async () => {
    await openBothFiles();

    expect(externalFileItems().map((el) => el.querySelector("p")?.textContent)).toEqual([A, B]);
    expect(editorValue()).toBe("BBB 的内容");
    expect(historyDisk).toEqual({ files: [{ path: A }, { path: B }], lastSelected: B });

    await restartApp();

    expect(externalFileItems().map((el) => el.querySelector("p")?.textContent)).toEqual([A, B]);
    // 上次正在看的是 B：重启后编辑区仍是它
    expect(editorValue()).toBe("BBB 的内容");
  });

  test("a file specified at startup wins over the last viewed one", async () => {
    const S = "D:\\notes\\s.md";
    filesOnDisk[A] = "AAA 的内容";
    await emitExternalFile(A);
    tauri.invoke.mockClear();

    filesOnDisk[S] = "SSS 的内容";
    startupFile = S;
    await restartApp();

    expect(editorValue()).toBe("SSS 的内容");
    expect(persistedPaths()).toEqual([A, S]);
    expect(historyDisk.lastSelected).toBe(S);
    expect(historySaves().length).toBeGreaterThan(0);
  });

  test("removing an entry only drops the record and keeps the file on disk", async () => {
    await openBothFiles();
    tauri.invoke.mockClear();

    act(() =>
      externalFileItem(A).querySelector<HTMLButtonElement>('button[title="从列表移除"]')!.click(),
    );
    await settle();

    expect(externalFileItems().map((el) => el.querySelector("p")?.textContent)).toEqual([B]);
    expect(persistedPaths()).toEqual([B]);
    expect(invokeCalls("save_external_file")).toHaveLength(0);
    expect(invokeCalls("notes_delete")).toHaveLength(0);

    await restartApp();

    expect(externalFileItems().map((el) => el.querySelector("p")?.textContent)).toEqual([B]);
    expect(editorValue()).toBe("BBB 的内容");
  });

  test("a missing file stays listed and flagged, and opens once restored", async () => {
    filesOnDisk[B] = "BBB 的内容";
    historyDisk = { files: [{ path: A }, { path: B }], lastSelected: A };
    await restartApp();

    // 启动探测把 A 标成「找不到」；当前安静地停在第一篇笔记
    await until(() => externalFileItem(A).getAttribute("data-external-file-missing") === "true");
    expect(externalFileItem(B).getAttribute("data-external-file-missing")).toBeNull();
    expect(editorValue()).toBe("归档 1 的正文");
    // 记录仍在，不会悄悄删掉
    expect(persistedPaths()).toContain(A);

    const toast = vi.spyOn(ToastModule, "showToast");
    try {
      act(() => externalFileItem(A).click());
      await settle(50);
      expect(toast).toHaveBeenCalledWith(`找不到文件：${A}`);
      expect(editorValue()).toBe("归档 1 的正文");
      expect(externalFileItems()).toHaveLength(2);
      expect(persistedPaths()).toContain(A);

      // 文件回来了：点开正常打开，标记消失
      filesOnDisk[A] = "AAA 的内容";
      act(() => externalFileItem(A).click());
      await settle(50);
      expect(editorValue()).toBe("AAA 的内容");
      expect(externalFileItem(A).getAttribute("data-external-file-missing")).toBeNull();
    } finally {
      toast.mockRestore();
    }
  });

  test("lastSelected is null while a note is being viewed", async () => {
    await openBothFiles();
    tauri.invoke.mockClear();

    act(() => noteItem("未分类 1").click());
    await settle();

    expect(editorValue()).toBe("未分类 1 的正文");
    expect(persistedPaths()).toEqual([A, B]);
    expect(historyDisk.lastSelected).toBeNull();
  });

  test("a failed history read neither blocks startup nor persists anything", async () => {
    failHistoryGet = true;
    filesOnDisk[A] = "AAA 的内容";
    await restartApp();

    expect(editorValue()).toBe("归档 1 的正文");

    await emitExternalFile(A);
    expect(externalFileItems()).toHaveLength(1);
    await settle(50);
    expect(historySaves()).toHaveLength(0);
    expect(historyDisk).toEqual({ files: [], lastSelected: null });
  });

  test("an untouched startup writes nothing", async () => {
    await settle(50);
    expect(historySaves()).toHaveLength(0);
    expect(historyDisk).toEqual({ files: [], lastSelected: null });
  });
});

describe("external file categories", () => {
  /** 把 A 拖到某个落点上；落点由 elementFromPoint 的桩决定 */
  async function dragAToZone(locate: () => Element | null) {
    const restore = stubElementFromPoint(locate);
    try {
      await dragTo(externalFileItem(A), 40, 40);
    } finally {
      restore();
    }
  }

  const zoneOf = (item: HTMLElement) => item.closest<HTMLElement>("[data-drop-zone]");
  const persistedEntry = (path: string) => historyDisk.files.find((entry) => entry.path === path);

  test("dropping A on a category files it there without touching the disk file", async () => {
    await openBothFiles();
    tauri.invoke.mockClear();
    await dragAToZone(() => categoryZone("工作"));

    // A 从「外部文件」区消失，出现在「工作」的分组里
    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-category")).toBe("工作");
    expect(externalFileItem(A).closest('[data-drop-zone="external-root"]')).toBeNull();
    // 只记对应关系并落盘；磁盘文件与笔记都不动
    expect(persistedEntry(A)).toEqual({ path: A, category: "工作" });
    expect(invokeCalls("notes_move_category")).toHaveLength(0);
    expect(invokeCalls("save_external_file")).toHaveLength(0);
    expect(historySaves()).toHaveLength(1);
  });

  test("a categorized file survives a restart and opens from its original path", async () => {
    await openBothFiles();
    await dragAToZone(() => categoryZone("工作"));
    await restartApp();

    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-category")).toBe("工作");
    expect(zoneOf(externalFileItem(B))?.getAttribute("data-drop-zone")).toBe("external-root");

    tauri.invoke.mockClear();
    act(() => externalFileItem(A).click());
    await settle(50);
    // 读取用的还是原路径，编辑区是它的内容
    expect(tauri.invoke).toHaveBeenCalledWith("read_external_file", { path: A });
    expect(editorValue()).toBe("AAA 的内容");
  });

  test("dragging back to the external files header uncategorizes it", async () => {
    await openBothFiles();
    await dragAToZone(() => categoryZone("工作"));
    await dragAToZone(() => zoneOf(externalFileItem(B)));

    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-zone")).toBe("external-root");
    // 取消归类后落盘条目不再带 category 键
    expect(persistedEntry(A)).toEqual({ path: A });

    await restartApp();
    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-zone")).toBe("external-root");
  });

  test("the context menu moves an external file to a category and back", async () => {
    await openBothFiles();
    await openContextMenu(externalFileItem(A));

    expect(menus()).toHaveLength(1);
    expect(menuItemsOf(menus()[0]).map(labelOf)).toEqual(["移动到分类…", "从列表移除"]);

    act(() => menuItemsOf(menus()[0])[0].click()); // 移动到分类…
    await flushFrames();
    expect(menuItemsOf(menus()[0]).map(labelOf)).toEqual(["返回", "未分类", "工作", "归档"]);

    act(() => menuItemsOf(menus()[0])[3].click()); // 归档
    await settle(200);
    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-category")).toBe("归档");
    expect(persistedEntry(A)).toEqual({ path: A, category: "归档" });

    await openContextMenu(externalFileItem(A));
    act(() => menuItemsOf(menus()[0])[0].click());
    await flushFrames();
    act(() => menuItemsOf(menus()[0])[1].click()); // 未分类 → 回到顶部「外部文件」区
    await settle(200);
    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-zone")).toBe("external-root");
    expect(persistedEntry(A)).toEqual({ path: A });
  });

  test("removing from the list via the menu drops the record and keeps the file", async () => {
    await openBothFiles();
    await openContextMenu(externalFileItem(A));

    act(() => menuItemsOf(menus()[0])[1].click()); // 从列表移除
    await settle(200);

    expect(externalFileItems().map((el) => el.querySelector("p")?.textContent)).toEqual([B]);
    expect(persistedPaths()).toEqual([B]);
    expect(filesOnDisk[A]).toBe("AAA 的内容");
    expect(invokeCalls("save_external_file")).toHaveLength(0);
  });

  test("renaming a category carries categorized external files along", async () => {
    await openBothFiles();
    await dragAToZone(() => categoryZone("工作"));

    const workZone = categoryZone("工作");
    await openContextMenu(categoryHeader("工作"));
    act(() => menuItemsOf(menus()[0])[0].click()); // 重命名
    await flushFrames();
    // 进入改名后分类头里的名字 span 换成了 input，先用事先拿到的分组元素定位
    const input = workZone.querySelector<HTMLInputElement>("input")!;
    typeInput(input, "项目");
    // 模拟后端改名后的分类列表，refreshNotes 会把它读回来
    categoryList = ["项目", "归档"];
    key(input, "Enter");
    await settle(200);

    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-category")).toBe("项目");
    expect(persistedEntry(A)).toEqual({ path: A, category: "项目" });
  });

  test("deleting a category sends categorized external files back to the top", async () => {
    await openBothFiles();
    await dragAToZone(() => categoryZone("工作"));

    await openContextMenu(categoryHeader("工作"));
    act(() => menuItemsOf(menus()[0])[1].click()); // 删除分类
    await flushFrames();
    categoryList = ["归档"];
    act(() => menuItemsOf(menus()[0])[0].click()); // 确认删除
    await settle(200);

    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-zone")).toBe("external-root");
    expect(persistedEntry(A)).toEqual({ path: A });
  });

  test("a category that no longer exists displays its files as uncategorized", async () => {
    filesOnDisk[A] = "AAA 的内容";
    historyDisk = { files: [{ path: A, category: "没了" }], lastSelected: A };
    await restartApp();

    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-zone")).toBe("external-root");
    // 指向不存在分类的归类不会被改写，分类重建后会自动回来
    expect(historyDisk.files).toEqual([{ path: A, category: "没了" }]);
  });

  test("a missing categorized file stays under its category and flagged", async () => {
    filesOnDisk[B] = "BBB 的内容";
    historyDisk = { files: [{ path: A, category: "工作" }, { path: B }], lastSelected: null };
    await restartApp();

    await until(() => externalFileItem(A).getAttribute("data-external-file-missing") === "true");
    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-category")).toBe("工作");
    expect(externalFileItem(B).getAttribute("data-external-file-missing")).toBeNull();
  });

  test("a category holding only external files counts them and is not empty", async () => {
    await openBothFiles();
    // 用「新建分类」建一个没有笔记的 ASCII 分类，避开 localeCompare 的中文排序差异
    act(() => container.querySelector<HTMLButtonElement>('button[title="新建分类"]')!.click());
    const input = container.querySelector<HTMLInputElement>('input[placeholder="输入分类名…"]')!;
    typeInput(input, "zbox");
    key(input, "Enter");
    await settle();

    await dragAToZone(() => categoryZone("zbox"));

    const header = categoryHeader("zbox");
    expect(header.textContent).toContain("1");
    const body = categoryZone("zbox").querySelector(".category-body")!;
    expect(body.textContent).not.toContain("空文件夹");
    expect(externalFileItem(A).closest(".category-body")).toBe(body);
  });

  test("a categorized history untouched since startup writes nothing", async () => {
    filesOnDisk[A] = "AAA 的内容";
    filesOnDisk[B] = "BBB 的内容";
    historyDisk = {
      files: [{ path: A, category: "工作" }, { path: B }],
      lastSelected: null,
    };
    tauri.invoke.mockClear();
    await restartApp();
    await settle(50);

    // 两处构造的键顺序一致：启动后什么都没做就不会写盘
    expect(historySaves()).toHaveLength(0);
  });

  test("moving a file while the history read failed still persists nothing", async () => {
    failHistoryGet = true;
    filesOnDisk[A] = "AAA 的内容";
    await restartApp();
    await emitExternalFile(A);

    tauri.invoke.mockClear();
    await openContextMenu(externalFileItem(A));
    act(() => menuItemsOf(menus()[0])[0].click());
    await flushFrames();
    act(() => menuItemsOf(menus()[0])[2].click()); // 工作
    await settle(200);

    expect(zoneOf(externalFileItem(A))?.getAttribute("data-drop-category")).toBe("工作");
    expect(historySaves()).toHaveLength(0);
    expect(historyDisk).toEqual({ files: [], lastSelected: null });
  });

  test("the synthesized click after a drag does not open the dragged file", async () => {
    await openBothFiles();
    tauri.invoke.mockClear();
    await dragAToZone(() => categoryZone("工作"));
    const readsAfterDrag = invokeCalls("read_external_file").length;

    // 浏览器在拖完松手后会补发一个 click；捕获阶段要把它拦掉
    act(() => externalFileItem(A).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await settle(50);

    expect(invokeCalls("read_external_file")).toHaveLength(readsAfterDrag);
    expect(editorValue()).toBe("BBB 的内容");
  });

  test("note drags keep moving notes and external files never reach note commands", async () => {
    await openBothFiles();
    tauri.invoke.mockClear();

    // 笔记拖到分类上：仍然走 notes_move_category
    const restore = stubElementFromPoint(() => categoryZone("工作"));
    try {
      await dragTo(noteItem("未分类 1"), 40, 40);
    } finally {
      restore();
    }
    expect(tauri.invoke).toHaveBeenCalledWith("notes_move_category", {
      id: "u1",
      category: "工作",
    });
    expect(invokeCalls("notes_move_category")).toHaveLength(1);
    expect(invokeCalls("external_file_history_save")).toHaveLength(0);

    // 笔记拖到「外部文件」区：没有任何调用
    tauri.invoke.mockClear();
    const restoreRoot = stubElementFromPoint(() => zoneOf(externalFileItem(B)));
    try {
      await dragTo(noteItem("未分类 1"), 40, 40);
    } finally {
      restoreRoot();
    }
    expect(invokeCalls("notes_move_category")).toHaveLength(0);
    expect(historySaves()).toHaveLength(0);
    // 外部文件的记录原样保留
    expect(historyDisk.files).toEqual([{ path: A }, { path: B }]);

    // 外部文件从头到尾不调用 notes_move_category
    await dragAToZone(() => categoryZone("归档"));
    expect(invokeCalls("notes_move_category")).toHaveLength(0);
    expect(persistedEntry(A)).toEqual({ path: A, category: "归档" });
  });
});

describe("sidebar sort", () => {
  /** 混排后某个落点内的条目顺序（笔记与外部文件按 DOM 顺序） */
  const itemsIn = (zone: HTMLElement) =>
    Array.from(
      zone.querySelectorAll<HTMLElement>('[data-note-item="true"], [data-external-file="true"]'),
    );
  const titleOfItem = (item: HTMLElement) => item.querySelector("span")?.textContent ?? "";
  const orderIn = (zone: HTMLElement) => itemsIn(zone).map(titleOfItem);
  const uncategorizedZone = () =>
    container.querySelector<HTMLElement>('[data-drop-zone="uncategorized"]')!;

  const sortButton = () =>
    container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  const sortMenu = () => menus().find((menu) => menu.getAttribute("aria-label") === "排序") ?? null;
  const sortMenuItems = () =>
    sortMenu()
      ? Array.from(sortMenu()!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
      : [];

  /** 给分类里放一个带磁盘时间的外部文件（categorized），累加进 historyDisk */
  function seedCategorizedFile(
    path: string,
    times: { modifiedAt: number; createdAt: number | null },
  ) {
    filesOnDisk[path] = `${path} 的内容`;
    fileTimesDisk[path] = times;
    historyDisk = {
      files: [
        ...historyDisk.files.filter((entry) => entry.path !== path),
        { path, category: "工作" },
      ],
      lastSelected: null,
    };
  }

  const at = (day: number, hour = 10) =>
    Date.parse(`2026-11-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`);

  async function openSortMenu() {
    act(() => sortButton().click());
    await flushFrames();
  }

  test("a file whose modified time sits between two notes interleaves with them by default", async () => {
    // 「工作」两篇笔记：工作 1（11-03）、工作 2（11-02）；文件修改时间夹在中间
    seedCategorizedFile("D:\\notes\\工作 1.5.md", { modifiedAt: at(2, 12), createdAt: at(2, 12) });
    await restartApp();

    act(() => categoryHeader("工作").click());
    expect(orderIn(categoryZone("工作"))).toEqual(["工作 1", "工作 1.5", "工作 2"]);
  });

  test("switching the mode from the menu re-sorts the category", async () => {
    // P（工作 3）：改得最晚、建得最早；Q（工作 0）：居中。
    // updatedAt: [3, 1, 0, 2]；createdAt: [1, 0, 2, 3]；标题: [0, 1, 2, 3]，三种模式互不相同
    seedCategorizedFile("D:\\notes\\工作 3.md", { modifiedAt: at(6), createdAt: at(1) });
    seedCategorizedFile("D:\\notes\\工作 0.md", { modifiedAt: at(2, 12), createdAt: at(2, 12) });
    await restartApp();
    act(() => categoryHeader("工作").click());
    const zone = categoryZone("工作");

    expect(orderIn(zone)).toEqual(["工作 3", "工作 1", "工作 0", "工作 2"]);

    await openSortMenu();
    act(() => sortMenuItems()[1].click()); // 创建时间
    await settle(200);
    expect(orderIn(zone)).toEqual(["工作 1", "工作 0", "工作 2", "工作 3"]);

    await openSortMenu();
    act(() => sortMenuItems()[2].click()); // 标题
    await settle(200);
    expect(orderIn(zone)).toEqual(["工作 0", "工作 1", "工作 2", "工作 3"]);
  });

  test("the chosen mode is persisted through config_save and survives a restart", async () => {
    seedCategorizedFile("D:\\notes\\工作 3.md", { modifiedAt: at(6), createdAt: at(1) });
    await restartApp();
    act(() => categoryHeader("工作").click());
    const zone = categoryZone("工作");

    tauri.invoke.mockClear();
    await openSortMenu();
    act(() => sortMenuItems()[2].click()); // 标题
    await settle(350); // 防抖落盘

    expect(configDisk.sidebarSort).toBe("title");
    expect(orderIn(zone)).toEqual(["工作 1", "工作 2", "工作 3"]);

    await restartApp();
    act(() => categoryHeader("工作").click());
    // 标题序 [1, 2, 3] 与默认 updatedAt 序 [3, 1, 2] 不同：重启后仍是标题序即持久化生效
    expect(orderIn(categoryZone("工作"))).toEqual(["工作 1", "工作 2", "工作 3"]);
  });

  test("the uncategorized notes region and the external files region follow the mode too", async () => {
    const extra: NoteMetadata = {
      ...note("u0", "未分类 0", "", 1),
    };
    notes.push(extra);
    try {
      // 顶层外部文件区：u-late 改得最晚、u-early 最早；标题序正好相反
      filesOnDisk["D:\\notes\\u-late.md"] = "late 的内容";
      filesOnDisk["D:\\notes\\u-early.md"] = "early 的内容";
      fileTimesDisk["D:\\notes\\u-late.md"] = { modifiedAt: at(9), createdAt: at(9) };
      fileTimesDisk["D:\\notes\\u-early.md"] = { modifiedAt: at(2), createdAt: at(2) };
      historyDisk = {
        files: [{ path: "D:\\notes\\u-late.md" }, { path: "D:\\notes\\u-early.md" }],
        lastSelected: null,
      };
      await restartApp();

      // 默认「最近修改」：未分类笔记 [1(d5), 2(d4), 0(d1)]，外部文件 [late, early]
      expect(orderIn(uncategorizedZone())).toEqual(["未分类 1", "未分类 2", "未分类 0"]);
      expect(externalFileItems().map((el) => el.querySelector("p")?.textContent)).toEqual([
        "D:\\notes\\u-late.md",
        "D:\\notes\\u-early.md",
      ]);

      await openSortMenu();
      act(() => sortMenuItems()[2].click()); // 标题
      await settle(200);

      // 标题序：未分类 [0, 1, 2]，外部文件 [early, late]
      expect(orderIn(uncategorizedZone())).toEqual(["未分类 0", "未分类 1", "未分类 2"]);
      expect(externalFileItems().map((el) => el.querySelector("p")?.textContent)).toEqual([
        "D:\\notes\\u-early.md",
        "D:\\notes\\u-late.md",
      ]);
    } finally {
      notes.pop();
    }
  });

  test("a missing categorized file sinks to the end of its category in time sorts", async () => {
    // 文件不在磁盘上：启动批量探测把它标成「找不到」，时间排序下沉到区内末尾
    historyDisk = {
      files: [{ path: "D:\\notes\\zz-missing.md", category: "工作" }],
      lastSelected: null,
    };
    await restartApp();
    await until(
      () =>
        externalFileItem("D:\\notes\\zz-missing.md").getAttribute("data-external-file-missing") ===
        "true",
    );

    act(() => categoryHeader("工作").click());
    const zone = categoryZone("工作");
    const items = itemsIn(zone);
    expect(items).toHaveLength(3);
    // 缺失条目的 span 里还带着「找不到」徽标
    expect(titleOfItem(items[items.length - 1])).toContain("zz-missing");
    expect(items[items.length - 1].getAttribute("data-external-file-missing")).toBe("true");
    // 仍在该分类的落点内（而不是跑回顶层「外部文件」区）
    expect(items[items.length - 1].closest('[data-drop-category="工作"]')).toBe(zone);
  });

  test("the sort button exposes a keyboard-operable radio menu and keeps focus after Esc", async () => {
    expect(sortButton().getAttribute("aria-haspopup")).toBe("menu");
    expect(sortButton().getAttribute("aria-expanded")).toBe("false");

    await openSortMenu();
    expect(sortButton().getAttribute("aria-expanded")).toBe("true");
    const menu = sortMenu();
    expect(menu).not.toBeNull();
    const items = sortMenuItems();
    expect(items.map((item) => item.getAttribute("role"))).toEqual([
      "menuitemradio",
      "menuitemradio",
      "menuitemradio",
    ]);
    expect(items.map((item) => labelOf(item))).toEqual(["最近修改", "创建时间", "标题"]);
    expect(items.map((item) => item.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
    ]);
    // 菜单打开后焦点在首项，↑/↓ 可移动
    expect(document.activeElement).toBe(items[0]);
    key(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(items[1]);

    // 选中聚焦项「创建时间」（jsdom 不做按钮的 Enter 激活，浏览器里 Enter 即 click）：配置写入，菜单关闭
    act(() => (document.activeElement as HTMLElement).click());
    await settle(350);
    expect(configDisk.sidebarSort).toBe("createdAt");
    await settle(200);
    expect(sortMenu()).toBeNull();
    expect(sortButton().getAttribute("aria-expanded")).toBe("false");

    // 再开菜单：勾选态落在「创建时间」上；Esc 关闭后焦点回到排序按钮
    await openSortMenu();
    const reopened = sortMenuItems();
    expect(reopened.map((item) => item.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    key(document.activeElement!, "Escape");
    expect(document.activeElement).toBe(sortButton());
    await settle(200);
    expect(sortMenu()).toBeNull();
    expect(sortButton().getAttribute("aria-expanded")).toBe("false");
  });

  test.each(["", "zh_CN", "auto"])(
    "an invalid config.locale (%j) falls back like i18n instead of breaking the list",
    async (locale) => {
      // 手改过的 config.json：locale 不是合法 BCP 47 标签。Intl.Collator 对这种值抛 RangeError，
      // 而 i18n（resolveAppLocale）会回退到浏览器语言——标题排序必须走同一套回退，主窗不能因此白屏
      notes.push(note("u0", "未分类 0", "", 1));
      try {
        configDisk = { ...config, locale, sidebarSort: "title" };
        await restartApp();

        // 未分类笔记的标题序是 [0, 1, 2]，默认 updatedAt 序是 [1, 2, 0]
        expect(orderIn(uncategorizedZone())).toEqual(["未分类 0", "未分类 1", "未分类 2"]);
      } finally {
        notes.pop();
      }
    },
  );
});

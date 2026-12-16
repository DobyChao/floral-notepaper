import { i18n } from "../../locales";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { getErrorMessage, loadExternalFileHistory, saveExternalFileHistory } from "./api";

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauri.invoke,
}));

describe("notes api error localization", () => {
  test("localizes structured backend errors with interpolation details", () => {
    expect(
      getErrorMessage({
        code: "categoryAlreadyExists",
        message: "分类「工作」已存在",
        details: { category: "工作" },
      }),
    ).toBe("分类「工作」已存在");
  });

  test("localizes shortcut configuration errors with settings labels", () => {
    expect(
      getErrorMessage({
        code: "unsupportedShortcut",
        message: "unsupported globalShortcut shortcut config: Ctrl+",
        details: { field: "globalShortcut" },
      }),
    ).toBe("快捷记录快捷键 配置无效");
  });

  test("parses serialized backend error strings when a structured payload is unavailable", () => {
    expect(getErrorMessage("noteNotFound: Note note-1 was not found")).toBe("找不到该笔记");
  });

  test("localizes serialized category errors when interpolation details can be recovered", () => {
    const translate = i18n.getFixedT("en-US");

    expect(getErrorMessage("categoryNotFound: 分类「工作」不存在", translate)).toBe(
      'Category "工作" not found',
    );
    expect(getErrorMessage("categoryAlreadyExists: 分类「工作」已存在", translate)).toBe(
      'Category "工作" already exists',
    );
  });

  test("falls back to the backend message for unknown error codes", () => {
    expect(
      getErrorMessage({
        code: "mysteryError",
        message: "something went wrong",
      }),
    ).toBe("something went wrong");
  });
});

describe("external file history api", () => {
  beforeEach(() => {
    tauri.invoke.mockReset();
  });

  test("loadExternalFileHistory reads the history command without arguments", async () => {
    const history = { files: [{ path: "D:\\a.md" }], lastSelected: null };
    tauri.invoke.mockResolvedValueOnce(history);

    await expect(loadExternalFileHistory()).resolves.toEqual(history);
    expect(tauri.invoke).toHaveBeenCalledWith("external_file_history_get");
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
  });

  test("saveExternalFileHistory passes the history payload through", async () => {
    tauri.invoke.mockResolvedValueOnce(undefined);
    const history = { files: [{ path: "D:\\a.md" }], lastSelected: "D:\\a.md" };

    await expect(saveExternalFileHistory(history)).resolves.toBeUndefined();
    expect(tauri.invoke).toHaveBeenCalledWith("external_file_history_save", { history });
  });
});

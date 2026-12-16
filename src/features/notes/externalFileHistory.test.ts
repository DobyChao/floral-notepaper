import { describe, expect, test } from "vitest";
import {
  externalFileTitle,
  externalFilesToHistory,
  groupExternalFilesByCategory,
  historyToExternalFiles,
  normalizeExternalFileHistory,
} from "./externalFileHistory";
import type { ExternalFile } from "./types";

const emptyHistory = { files: [], lastSelected: null };

describe("externalFileTitle", () => {
  test("strips .md / .txt suffixes on both path styles", () => {
    expect(externalFileTitle("D:\\Notes\\a.md")).toBe("a");
    expect(externalFileTitle("D:\\Notes\\我的笔记.txt")).toBe("我的笔记");
    expect(externalFileTitle("/home/user/b.txt")).toBe("b");
  });

  test("keeps other extensions and extension-less names as-is", () => {
    expect(externalFileTitle("D:\\Notes\\c.markdown")).toBe("c.markdown");
    expect(externalFileTitle("/home/user/d")).toBe("d");
    expect(externalFileTitle("D:\\Notes\\e.md.txt")).toBe("e.md");
  });
});

describe("normalizeExternalFileHistory", () => {
  test("falls back to an empty history for null / undefined / malformed payloads", () => {
    expect(normalizeExternalFileHistory(null)).toEqual(emptyHistory);
    expect(normalizeExternalFileHistory(undefined)).toEqual(emptyHistory);
    expect(normalizeExternalFileHistory({})).toEqual(emptyHistory);
    expect(normalizeExternalFileHistory({ files: "nope" })).toEqual(emptyHistory);
    expect(normalizeExternalFileHistory({ files: [{ path: "a.md" }, "junk"] })).toEqual({
      files: [{ path: "a.md" }],
      lastSelected: null,
    });
  });

  test("drops entries without a usable path", () => {
    expect(
      normalizeExternalFileHistory({
        files: [{ path: "" }, { path: "a.md" }, {}, { path: 42 }, { path: "b.txt" }],
        lastSelected: "b.txt",
      }),
    ).toEqual({
      files: [{ path: "a.md" }, { path: "b.txt" }],
      lastSelected: "b.txt",
    });
  });

  test("keeps only the first entry for duplicate paths", () => {
    expect(
      normalizeExternalFileHistory({
        files: [{ path: "a.md" }, { path: "a.md" }, { path: "b.txt" }, { path: "a.md" }],
        lastSelected: null,
      }),
    ).toEqual({ files: [{ path: "a.md" }, { path: "b.txt" }], lastSelected: null });
  });

  test("resets lastSelected when it is not among the files", () => {
    expect(
      normalizeExternalFileHistory({ files: [{ path: "a.md" }], lastSelected: "missing.md" }),
    ).toEqual({ files: [{ path: "a.md" }], lastSelected: null });
    expect(normalizeExternalFileHistory({ files: [{ path: "a.md" }], lastSelected: 12 })).toEqual({
      files: [{ path: "a.md" }],
      lastSelected: null,
    });
  });

  test("keeps a usable category and treats missing / empty / non-string as uncategorized", () => {
    expect(
      normalizeExternalFileHistory({
        files: [
          { path: "a.md", category: "工作" },
          { path: "b.txt", category: "" },
          { path: "c.md", category: 42 },
          { path: "d.txt" },
        ],
        lastSelected: null,
      }),
    ).toEqual({
      files: [
        { path: "a.md", category: "工作" },
        { path: "b.txt" },
        { path: "c.md" },
        { path: "d.txt" },
      ],
      lastSelected: null,
    });
    // 键顺序固定为先 path 后 category，和 externalFilesToHistory 的输出一致
    expect(
      JSON.stringify(
        normalizeExternalFileHistory({ files: [{ path: "a.md", category: "工作" }] }).files[0],
      ),
    ).toBe(JSON.stringify({ path: "a.md", category: "工作" }));
  });
});

describe("history <-> externalFiles conversion", () => {
  const diskHistory = {
    files: [{ path: "D:\\Notes\\a.md" }, { path: "/home/u/b.txt" }],
    lastSelected: "/home/u/b.txt",
  };
  const categorizedDiskHistory = {
    files: [{ path: "D:\\Notes\\a.md", category: "工作" }, { path: "/home/u/b.txt" }],
    lastSelected: "/home/u/b.txt",
  };

  test("round-trips without changing content", () => {
    const normalized = normalizeExternalFileHistory(diskHistory);
    const files = historyToExternalFiles(normalized);
    const back = externalFilesToHistory(files, "/home/u/b.txt");
    expect(back).toEqual(normalized);
    // 落盘 effect 靠序列化字符串判断「磁盘上是什么」：两处构造的键顺序必须一致，
    // 否则启动后什么都不做也会触发一次多余写入
    expect(JSON.stringify(back)).toBe(JSON.stringify(normalized));
  });

  test("round-trips a categorized entry down to the exact serialized disk form", () => {
    const normalized = normalizeExternalFileHistory(categorizedDiskHistory);
    const files = historyToExternalFiles(normalized);
    expect(files[0]).toEqual({
      id: "D:\\Notes\\a.md",
      title: "a",
      filePath: "D:\\Notes\\a.md",
      category: "工作",
    });
    expect(files[1].category).toBe("");
    const back = externalFilesToHistory(files, "/home/u/b.txt");
    expect(back).toEqual(normalized);
    expect(JSON.stringify(back)).toBe(JSON.stringify(normalized));
    expect(JSON.parse(JSON.stringify(back.files[0]))).toStrictEqual({
      path: "D:\\Notes\\a.md",
      category: "工作",
    });
    expect(JSON.parse(JSON.stringify(back.files[1]))).toStrictEqual({ path: "/home/u/b.txt" });
  });

  test("computes titles and never carries the runtime missing flag into history", () => {
    const files: ExternalFile[] = [
      {
        id: "D:\\Notes\\a.md",
        title: "a",
        filePath: "D:\\Notes\\a.md",
        category: "",
        missing: true,
      },
      { id: "/home/u/b.txt", title: "b", filePath: "/home/u/b.txt", category: "归档" },
    ];
    const history = externalFilesToHistory(files, "D:\\Notes\\a.md");
    expect(history.files).toEqual([
      { path: "D:\\Notes\\a.md" },
      { path: "/home/u/b.txt", category: "归档" },
    ]);
    expect(history.lastSelected).toBe("D:\\Notes\\a.md");
    expect(JSON.parse(JSON.stringify(history.files[0]))).toStrictEqual({ path: "D:\\Notes\\a.md" });
  });

  test("never carries the runtime times probe into history either", () => {
    const files: ExternalFile[] = [
      {
        id: "D:\\Notes\\a.md",
        title: "a",
        filePath: "D:\\Notes\\a.md",
        category: "",
        times: { modifiedAt: 1700000000000, createdAt: 1690000000000 },
      },
    ];
    const history = externalFilesToHistory(files, null);
    expect(JSON.parse(JSON.stringify(history))).toStrictEqual({
      files: [{ path: "D:\\Notes\\a.md" }],
      lastSelected: null,
    });
  });

  test("yields null lastSelected when the selection is not an external file", () => {
    const files = historyToExternalFiles(normalizeExternalFileHistory(diskHistory));
    expect(externalFilesToHistory(files, "note-1").lastSelected).toBeNull();
    expect(externalFilesToHistory(files, null).lastSelected).toBeNull();
    // 已被移除的条目
    expect(externalFilesToHistory(files, "D:\\Notes\\gone.md").lastSelected).toBeNull();
  });
});

describe("groupExternalFilesByCategory", () => {
  const file = (path: string, category: string): ExternalFile => ({
    id: path,
    title: path,
    filePath: path,
    category,
  });

  test('groups by category, keeps the original order, uncategorized under ""', () => {
    const files = [
      file("a.md", ""),
      file("b.txt", "工作"),
      file("c.md", "工作"),
      file("d.txt", ""),
    ];
    const groups = groupExternalFilesByCategory(files, ["工作", "归档"]);
    expect(groups.get("")).toEqual([files[0], files[3]]);
    expect(groups.get("工作")).toEqual([files[1], files[2]]);
    expect(groups.get("归档")).toEqual([]);
  });

  test("a category that no longer exists falls back to the uncategorized group", () => {
    const files = [file("a.md", "没了")];
    const groups = groupExternalFilesByCategory(files, ["工作"]);
    expect(groups.get("")).toEqual(files);
    expect(groups.get("工作")).toEqual([]);
  });
});

import { describe, expect, test } from "vitest";
import type { ExternalFile, NoteMetadata } from "./types";
import {
  createSidebarComparator,
  createTitleCollator,
  isoToEpochMs,
  sortSidebarItems,
  type SidebarListItem,
} from "./sidebarSort";

const collator = createTitleCollator("en-US");

const stampMs = (day: number, hour = 10) =>
  Date.parse(`2026-11-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`);

const note = (
  id: string,
  title: string,
  day: number,
  overrides: Partial<NoteMetadata> = {},
): NoteMetadata => ({
  id,
  title,
  fileName: `${id}.md`,
  category: "",
  createdAt: new Date(stampMs(day, 9)).toISOString(),
  updatedAt: new Date(stampMs(day)).toISOString(),
  wordCount: 1,
  preview: `${title} 的预览`,
  ...overrides,
});

const file = (
  path: string,
  title: string,
  times: { modifiedAt: number; createdAt: number | null } | null,
  overrides: Partial<ExternalFile> = {},
): ExternalFile => ({
  id: path,
  title,
  filePath: path,
  category: "",
  ...(times ? { times } : { missing: true }),
  ...overrides,
});

const noteItem = (note: NoteMetadata): SidebarListItem => ({ kind: "note", note });
const fileItem = (file: ExternalFile): SidebarListItem => ({ kind: "external", file });

const ids = (items: SidebarListItem[]) =>
  items.map((item) => (item.kind === "note" ? `note:${item.note.id}` : `file:${item.file.id}`));

const sort = (items: SidebarListItem[], mode: "updatedAt" | "createdAt" | "title" = "updatedAt") =>
  sortSidebarItems(items, mode, collator);

describe("isoToEpochMs", () => {
  test("parses Z-suffixed, fractional-second and offset timestamps to the same instant", () => {
    expect(isoToEpochMs("2026-11-05T10:00:00Z")).toBe(stampMs(5));
    expect(isoToEpochMs("2026-11-05T10:00:00.123Z")).toBe(stampMs(5) + 123);
    expect(isoToEpochMs("2026-11-05T10:00:00.123456Z")).toBe(stampMs(5) + 123);
    expect(isoToEpochMs("2026-11-05T10:00:00.123456789Z")).toBe(stampMs(5) + 123);
    expect(isoToEpochMs("2026-11-05T18:00:00+08:00")).toBe(stampMs(5));
    expect(isoToEpochMs("2026-11-05T05:00:00-05:00")).toBe(stampMs(5));
  });

  test("returns null for invalid input", () => {
    expect(isoToEpochMs("not a date")).toBeNull();
    expect(isoToEpochMs("")).toBeNull();
  });
});

describe("updatedAt sort", () => {
  test("orders newest first and interleaves notes with external files", () => {
    const items = [
      noteItem(note("n1", "旧笔记", 1)),
      fileItem(file("D:\\f.md", "中间的文件", { modifiedAt: stampMs(3), createdAt: stampMs(3) })),
      noteItem(note("n2", "中间的笔记", 3)),
      fileItem(file("D:\\g.md", "最新的文件", { modifiedAt: stampMs(5), createdAt: stampMs(2) })),
    ];

    expect(ids(sort(items, "updatedAt"))).toEqual([
      "file:D:\\g.md",
      // f.md 与 n2 修改时间并列：并列规则是笔记在外部文件前面
      "note:n2",
      "file:D:\\f.md",
      "note:n1",
    ]);
  });

  test("ranks by createdAt without falling back to modified time", () => {
    const oldButRecentlyEdited = fileItem(
      file("D:\\old.md", "老文件", { modifiedAt: stampMs(9), createdAt: stampMs(1) }),
    );
    const newerNote = noteItem(note("n1", "新笔记", 5));

    expect(ids(sort([newerNote, oldButRecentlyEdited], "createdAt"))).toEqual([
      "note:n1",
      "file:D:\\old.md",
    ]);
  });

  test("a file without a platform createdAt sorts by modifiedAt instead of sinking", () => {
    const noCreatedAt = fileItem(
      file("D:\\x.md", "无创建时间", { modifiedAt: stampMs(5), createdAt: null }),
    );
    const noteAt3 = noteItem(note("n1", "三天前", 3));
    const noteAt7 = noteItem(note("n2", "七天前", 7));

    expect(ids(sort([noteAt3, noCreatedAt, noteAt7], "createdAt"))).toEqual([
      "note:n2",
      "file:D:\\x.md",
      "note:n1",
    ]);
  });
});

describe("missing files and unknown times", () => {
  test("missing files sink to the end in time sorts, ordered by path among themselves", () => {
    const missingB = fileItem(file("D:\\b.md", "找不到 B", null));
    const missingA = fileItem(file("D:\\a.md", "找不到 A", null));
    const note1 = noteItem(note("n1", "笔记", 2));

    expect(ids(sort([missingB, note1, missingA], "updatedAt"))).toEqual([
      "note:n1",
      "file:D:\\a.md",
      "file:D:\\b.md",
    ]);
    expect(ids(sort([missingB, missingA], "createdAt"))).toEqual([
      "file:D:\\a.md",
      "file:D:\\b.md",
    ]);
  });

  test("missing files sort by title in title mode like everything else", () => {
    const missingZ = fileItem(file("D:\\z.md", "zeta", null));
    const noteA = noteItem(note("n1", "alpha", 2));

    expect(ids(sort([missingZ, noteA], "title"))).toEqual(["note:n1", "file:D:\\z.md"]);
  });
});

describe("title sort", () => {
  test("sorts A to Z with natural numbers, case-insensitively, on display titles", () => {
    const items = [
      noteItem(note("n1", "笔记 10", 1)),
      noteItem(note("n2", "笔记 2", 2)),
      noteItem(note("n3", "", 3, { preview: "Alpha 预览" })),
      fileItem(file("D:\\r.md", "readme", { modifiedAt: stampMs(1), createdAt: stampMs(1) })),
      noteItem(note("n4", "README", 4)),
    ];

    expect(ids(sort(items, "title"))).toEqual([
      "note:n3", // 显示标题取预览 "Alpha 预览"
      "note:n4", // README 与 readme 并列，按次级规则
      "file:D:\\r.md",
      "note:n2",
      "note:n1",
    ]);
  });
});

describe("tie-breaking", () => {
  test("same title falls back to modified desc, then notes before files, then id", () => {
    const items = [
      fileItem(file("D:\\same.md", "同名", { modifiedAt: stampMs(3), createdAt: stampMs(3) })),
      noteItem(note("n2", "同名", 2)),
      noteItem(note("n1", "同名", 5)),
      fileItem(file("C:\\same.md", "同名", { modifiedAt: stampMs(3), createdAt: stampMs(3) })),
    ];

    expect(ids(sort(items, "updatedAt"))).toEqual([
      "note:n1", // 修改时间最新
      "file:C:\\same.md", // 两个文件并列（day 3）：按 id（路径）升序，C 在 D 前
      "file:D:\\same.md",
      "note:n2", // 修改时间更早
    ]);
  });

  test("shuffling the input does not change the output", () => {
    const items = [
      noteItem(note("b", "B", 2)),
      fileItem(file("D:\\a.md", "a", { modifiedAt: stampMs(4), createdAt: stampMs(1) })),
      noteItem(note("a", "A", 3)),
      fileItem(file("D:\\c.md", "C", null)),
    ];
    const expected = ids(sort(items, "updatedAt"));

    expect(ids(sort([...items].reverse(), "updatedAt"))).toEqual(expected);
  });
});

describe("comparator purity", () => {
  test("sorting does not modify the input array", () => {
    const items = [
      noteItem(note("n1", "旧", 1)),
      fileItem(file("D:\\f.md", "新", { modifiedAt: stampMs(6), createdAt: stampMs(6) })),
    ];
    const snapshot = [...items];

    sort(items, "updatedAt");
    expect(items).toEqual(snapshot);
    expect(createSidebarComparator("updatedAt", collator)(items[0], items[1])).toBeGreaterThan(0);
  });
});

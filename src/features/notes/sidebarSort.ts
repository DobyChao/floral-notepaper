import { getDisplayTitle } from "./noteUtils";
import type { ExternalFile, NoteMetadata } from "./types";

/** 侧栏条目：分类内 / 未分类区的笔记与外部文件合并后的混排单元 */
export type SidebarListItem =
  | { kind: "note"; note: NoteMetadata }
  | { kind: "external"; file: ExternalFile };

/**
 * chrono 序列化的小数秒位数不固定（SecondsFormat::AutoSi，3/6/9 位），
 * 比较前统一解析成 epoch 毫秒；解析失败按「时间未知」处理
 */
export function isoToEpochMs(value: string): number | null {
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return time;
}

/** 标题排序的 Collator：自然数（「笔记 2」在「笔记 10」前）、忽略大小写和重音 */
export function createTitleCollator(locale: string): Intl.Collator {
  return new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
}

interface SortKeys {
  updatedAtMs: number | null;
  createdAtMs: number | null;
  title: string;
}

function noteKeys(note: NoteMetadata): SortKeys {
  return {
    updatedAtMs: isoToEpochMs(note.updatedAt),
    createdAtMs: isoToEpochMs(note.createdAt),
    title: getDisplayTitle(note),
  };
}

function externalFileKeys(file: ExternalFile): SortKeys {
  const times = file.times;
  // 文件在但平台没有创建时间：用修改时间顶替，不沉底
  return {
    updatedAtMs: times ? times.modifiedAt : null,
    createdAtMs: times ? (times.createdAt ?? times.modifiedAt) : null,
    title: file.title,
  };
}

/**
 * 侧栏比较器：纯函数，输入顺序无关，结果只取决于内容。
 *
 * 1. 主键：updatedAt / createdAt 从新到旧（未知时间排最后），title 从 A 到 Z；
 * 2. 并列时按修改时间从新到旧；
 * 3. 再并列：笔记在外部文件前面；
 * 4. 最后按 id 字符串升序（笔记是 UUID、外部文件是路径）。
 * 不依赖 Array.prototype.sort 的稳定性，并列规则显式写全。
 */
export function createSidebarComparator(
  mode: "updatedAt" | "createdAt" | "title",
  collator: Intl.Collator,
): (a: SidebarListItem, b: SidebarListItem) => number {
  const keysOf = (item: SidebarListItem): SortKeys =>
    item.kind === "note" ? noteKeys(item.note) : externalFileKeys(item.file);

  const byModifiedDesc = (a: SortKeys, b: SortKeys): number => {
    // 时间未知的排最后；互相之间按时间从新到旧
    if (a.updatedAtMs === null && b.updatedAtMs === null) return 0;
    if (a.updatedAtMs === null) return 1;
    if (b.updatedAtMs === null) return -1;
    return b.updatedAtMs - a.updatedAtMs;
  };

  return (left, right) => {
    const a = keysOf(left);
    const b = keysOf(right);

    if (mode === "title") {
      const byTitle = collator.compare(a.title, b.title);
      if (byTitle !== 0) return byTitle;
    } else {
      const key = mode === "updatedAt" ? "updatedAtMs" : "createdAtMs";
      const aTime = a[key];
      const bTime = b[key];
      if (aTime === null && bTime === null) {
        // 都未知：并列，交给下面的次级规则
      } else if (aTime === null) {
        return 1;
      } else if (bTime === null) {
        return -1;
      } else if (aTime !== bTime) {
        // 从新到旧
        return bTime - aTime;
      }
    }

    const byModified = byModifiedDesc(a, b);
    if (byModified !== 0) return byModified;

    if (left.kind !== right.kind) return left.kind === "note" ? -1 : 1;

    const leftId = left.kind === "note" ? left.note.id : left.file.id;
    const rightId = right.kind === "note" ? right.note.id : right.file.id;
    if (leftId < rightId) return -1;
    if (leftId > rightId) return 1;
    return 0;
  };
}

export function sortSidebarItems(
  items: SidebarListItem[],
  mode: "updatedAt" | "createdAt" | "title",
  collator: Intl.Collator,
): SidebarListItem[] {
  return [...items].sort(createSidebarComparator(mode, collator));
}

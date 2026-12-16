import { getFileModifiedTime } from "./api";
import type { ExternalFile, ExternalFileHistory, ExternalFileHistoryEntry } from "./types";

// 标题与 { files, lastSelected } 两处构造的键顺序必须一致：
// 落盘 effect 靠 JSON.stringify 后的字符串比较判断「磁盘上是什么」，键序失配会造成多余写入
export function externalFileTitle(path: string): string {
  const fileName = path.split(/[\\/]/).pop() ?? path;
  return fileName.replace(/\.(md|txt)$/i, "");
}

/** 把命令返回值整理成可信的历史：格式不对的条目丢掉，重复路径只留第一条 */
export function normalizeExternalFileHistory(raw: unknown): ExternalFileHistory {
  const empty: ExternalFileHistory = { files: [], lastSelected: null };
  if (!raw || typeof raw !== "object") return empty;
  const rawFiles = (raw as { files?: unknown }).files;
  if (!Array.isArray(rawFiles)) return empty;

  const files: ExternalFileHistoryEntry[] = [];
  const seen = new Set<string>();
  for (const entry of rawFiles) {
    const record =
      entry && typeof entry === "object"
        ? (entry as { path?: unknown; category?: unknown })
        : undefined;
    const path = record?.path;
    if (typeof path !== "string" || path.length === 0 || seen.has(path)) continue;
    seen.add(path);
    // 缺失、空串、非字符串的 category 都按未归类处理，不写这个键；键顺序固定为先 path 后 category
    const category =
      typeof record?.category === "string" && record.category.length > 0
        ? record.category
        : undefined;
    files.push(category ? { path, category } : { path });
  }

  const rawLastSelected = (raw as { lastSelected?: unknown }).lastSelected;
  const lastSelected =
    typeof rawLastSelected === "string" && seen.has(rawLastSelected) ? rawLastSelected : null;

  return { files, lastSelected };
}

export function historyToExternalFiles(history: ExternalFileHistory): ExternalFile[] {
  return history.files.map((entry) => ({
    id: entry.path,
    title: externalFileTitle(entry.path),
    filePath: entry.path,
    category: entry.category ?? "",
  }));
}

export function externalFilesToHistory(
  files: ExternalFile[],
  selectedId: string | null,
): ExternalFileHistory {
  const selected = files.find((file) => file.id === selectedId) ?? null;
  return {
    files: files.map((file) =>
      file.category ? { path: file.filePath, category: file.category } : { path: file.filePath },
    ),
    lastSelected: selected ? selected.filePath : null,
  };
}

/** 按归类分组外部文件：键是分类名（"" 为未归类），归类指向的分类已不存在时也按未归类显示 */
export function groupExternalFilesByCategory(
  files: ExternalFile[],
  categories: readonly string[],
): Map<string, ExternalFile[]> {
  const groups = new Map<string, ExternalFile[]>();
  groups.set("", []);
  for (const category of categories) groups.set(category, []);
  for (const file of files) {
    const key = file.category && groups.has(file.category) ? file.category : "";
    groups.get(key)?.push(file);
  }
  return groups;
}

/** 用 getFileModifiedTime 探测文件在不在，和 openLinkedTextFile 现有的探测方式一致 */
export async function isExternalFilePresent(path: string): Promise<boolean> {
  try {
    await getFileModifiedTime(path);
    return true;
  } catch {
    return false;
  }
}

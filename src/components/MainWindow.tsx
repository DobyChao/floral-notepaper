import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  Suspense,
  lazy,
} from "react";
import type { ChangeEvent, MouseEvent } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { convertFileSrc } from "@tauri-apps/api/core";
import { exportMarkdownNote, importMarkdownNotes } from "../features/importExport/api";
import { MarkdownPreviewLazy as MarkdownPreview } from "../features/markdown/MarkdownPreviewLazy";
import { LiveEditor, type LiveEditorHandle } from "../features/markdown/LiveEditor";
import { toggleHighlightSelection } from "../features/markdown/highlightSelection";
import type { EditorView } from "@codemirror/view";
import { showToast } from "./Toast";
import {
  createScrollSyncMap,
  interpolateScrollOffset,
  measureBlockOffsets,
  measurePreviewBlockOffsets,
  tagPreviewBlocks,
  type ScrollSyncMap,
} from "../features/markdown/scrollSync";
import {
  findNoteByLinkTitle,
  isAbsolutePath,
  isSamePath,
  isTextFilePath,
  joinLinkPath,
  parentDirectory,
  type FileLinkTarget,
} from "../features/markdown/linkTarget";
import { resolveMarkdownImageSrc } from "../features/markdown/imageSrc";
import {
  chooseDataDirectory,
  getConfig,
  isSameConfig,
  migrateDataDir,
  normalizeSidebarSort,
  normalizeViewMode,
  saveConfig,
} from "../features/settings/api";
import type { AppConfig, SidebarSortMode, ViewMode } from "../features/settings/types";
import {
  FONT_ZOOM_DEFAULT,
  getFontZoomDirection,
  isFontZoomEventTargetBlocked,
  nextFontSize,
} from "../features/settings/fontZoom";
import { normalizeTileColor } from "../features/settings/tileColor";
import { getUpdateStatus, reportInstallPreparation } from "../features/update/api";
import {
  ABOUT_UPDATE_LABEL_DURATION_MS,
  applyAboutUpdateStatus,
  createAboutUpdateReminderState,
  dismissAboutUpdateReminderText,
  type AboutUpdateReminderState,
} from "../features/update/presentation";
import type {
  UpdateErrorPayload,
  UpdateInstallPrepareRequest,
  UpdateState,
} from "../features/update/types";
import { BackgroundLayer } from "./BackgroundLayer";
import { focusFirstMenuItem, handleMenuKeyDown } from "./menuKeyboard";
import { POPUP_VIEWPORT_MARGIN, useViewportPopupPosition } from "./popupPosition";
import { SlidingButtonGroup } from "./SlidingButtonGroup";
import {
  createNote,
  createCategory,
  deleteCategory,
  deleteNote,
  getErrorMessage,
  getExternalFileTimes,
  getFileModifiedTime,
  getNote,
  listCategories,
  listNotes,
  loadExternalFileHistory,
  moveNoteCategory,
  readExternalFile,
  renameCategory,
  saveExternalFile,
  saveExternalFileHistory,
  updateNote,
} from "../features/notes/api";
import {
  externalFileTitle,
  externalFilesToHistory,
  groupExternalFilesByCategory,
  historyToExternalFiles,
  isExternalFilePresent,
  normalizeExternalFileHistory,
} from "../features/notes/externalFileHistory";
import { cleanUnusedImages, saveImage, saveImageFromPath } from "../features/images/api";
import {
  imageExtensionFromFile,
  insertMarkdownAtSelection,
  markdownImageText,
} from "../features/images/insertImage";
import {
  MAX_IMAGE_SIZE,
  insertTextAtCursor,
  useImagePaste,
} from "../features/images/useImagePaste";
import { useImageBaseDir } from "../features/images/useImageBaseDir";
import type {
  ExternalFile,
  ExternalFileHistory,
  ExternalFileTimes,
  Note,
  NoteMetadata,
} from "../features/notes/types";
import {
  createTitleCollator,
  sortSidebarItems,
  type SidebarListItem,
} from "../features/notes/sidebarSort";
import {
  countNoteChars,
  filterNotes,
  formatShortDate,
  formatTime,
  getDisplayTitle,
  groupNotesByCategory,
  metadataFromNote,
} from "../features/notes/noteUtils";
import type { CategoryGroup } from "../features/notes/noteUtils";
import { getNoteMenuAnchor, handleNoteItemKey } from "../features/notes/noteListKeyboard";
import {
  getExternalFileContextMenuItems,
  getNoteContextMenuItems,
  type ExternalFileContextMenuAction,
  type NoteContextMenuAction,
} from "../features/notes/noteContextMenu";
import { dropZoneCategory, type ListDropZone, type ListItemRef } from "../features/notes/listDrag";
import { useListDrag } from "../features/notes/useListDrag";
import { resolveAppLocale } from "../locales/locale-whitelist";
import { openNotepadWindow, takeStartupFile, toggleTileWindow } from "../features/windows/api";
import {
  closeCurrentWindow,
  minimizeCurrentWindow,
  toggleMaximizeCurrentWindow,
  isCurrentWindowMaximized,
  startCurrentWindowDrag,
} from "../features/windows/controls";
import {
  TILE_WINDOW_CLOSED_EVENT,
  TILE_WINDOW_UNPINNED_EVENT,
  syncPinnedTileIds,
} from "../features/windows/tileWindowEvents";

type SaveState = "idle" | "dirty" | "saving" | "saved" | "error";
type SidePanelMode = "about" | "settings";

// 侧面板只在用户主动打开时挂载，懒加载可把关于面板（贡献者数据、更新设置）
// 和设置面板从首屏 bundle 中拆出
const AboutPanel = lazy(() =>
  import("./AboutPanel").then((module) => ({ default: module.AboutPanel })),
);
const SettingsPanel = lazy(() =>
  import("./SettingsPanel").then((module) => ({ default: module.SettingsPanel })),
);

interface NoteMenuState {
  x: number;
  y: number;
  // 右键菜单的目标：笔记或外部文件（菜单结构和「移动到分类」子面板两者共用）
  target: ListItemRef;
}

interface CategoryMenuState {
  x: number;
  y: number;
  category: string;
}

interface SortMenuState {
  x: number;
  y: number;
}

type FormatAction =
  | "bold"
  | "italic"
  | "highlight"
  | "heading"
  | "hr"
  | "ul"
  | "ol"
  | "code"
  | "quote"
  | "inlineMath"
  | "blockMath";

interface FormatEdit {
  result: string;
  cursorStart: number;
  cursorEnd: number;
}

// 工具栏格式动作的纯文本改写：输入全文与选区，输出改写后的全文与光标范围。
// textarea（编辑/分栏）与 CodeMirror（即时）两种宿主共用这套规则。
function computeFormat(
  action: FormatAction,
  value: string,
  start: number,
  end: number,
  translate: TFunction,
): FormatEdit {
  const selected = value.slice(start, end);
  const before = value.slice(0, start);
  const after = value.slice(end);

  const lineStart = before.lastIndexOf("\n") + 1;
  const currentLine = before.slice(lineStart);

  let result: string;
  let cursorStart: number;
  let cursorEnd: number;

  switch (action) {
    case "bold": {
      const fallback = translate("main.formatSample.boldText", { defaultValue: "粗体文本" });
      const wrapped = `**${selected || fallback}**`;
      result = before + wrapped + after;
      cursorStart = start + 2;
      cursorEnd = cursorStart + (selected || fallback).length;
      break;
    }
    case "italic": {
      const fallback = translate("main.formatSample.italicText", { defaultValue: "斜体文本" });
      const wrapped = `*${selected || fallback}*`;
      result = before + wrapped + after;
      cursorStart = start + 1;
      cursorEnd = cursorStart + (selected || fallback).length;
      break;
    }
    case "highlight": {
      const fallback = translate("main.formatSample.highlightText", { defaultValue: "高亮文本" });
      const edit = toggleHighlightSelection(value, start, end, fallback);
      result = edit.result;
      cursorStart = edit.cursorStart;
      cursorEnd = edit.cursorEnd;
      break;
    }
    case "heading": {
      const prefix = currentLine.match(/^(#{1,5})\s/);
      if (prefix) {
        const newLevel = prefix[1].length < 5 ? "#".repeat(prefix[1].length + 1) : "#";
        const beforeLine = value.slice(0, lineStart);
        const afterPrefix = value.slice(lineStart + prefix[0].length);
        result = beforeLine + newLevel + " " + afterPrefix;
        const offset = newLevel.length + 1 - prefix[0].length;
        cursorStart = start + offset;
        cursorEnd = end + offset;
      } else if (currentLine.length > 0 && start === end) {
        result = value.slice(0, lineStart) + "## " + value.slice(lineStart);
        cursorStart = start + 3;
        cursorEnd = cursorStart;
      } else if (selected) {
        result = before + `## ${selected}` + after;
        cursorStart = start + 3;
        cursorEnd = cursorStart + selected.length;
      } else {
        result =
          before +
          `## ${translate("main.formatSample.headingText", { defaultValue: "标题" })}` +
          after;
        cursorStart = start + 3;
        cursorEnd = cursorStart + 2;
      }
      break;
    }
    case "hr": {
      const newlineBefore = before.endsWith("\n") || before === "" ? "" : "\n";
      const newlineAfter = after.startsWith("\n") || after === "" ? "" : "\n";
      result = before + `${newlineBefore}---${newlineAfter}` + after;
      cursorStart = cursorEnd = before.length + newlineBefore.length + 3;
      break;
    }
    case "ul": {
      if (selected.includes("\n")) {
        const lines = selected
          .split("\n")
          .map((l) => `- ${l}`)
          .join("\n");
        result = before + lines + after;
        cursorStart = start;
        cursorEnd = start + lines.length;
      } else {
        const fallback = translate("main.formatSample.listItem", { defaultValue: "列表项" });
        const item = `- ${selected || fallback}`;
        result = before + item + after;
        cursorStart = start + 2;
        cursorEnd = cursorStart + (selected || fallback).length;
      }
      break;
    }
    case "ol": {
      if (selected.includes("\n")) {
        const lines = selected
          .split("\n")
          .map((l, i) => `${i + 1}. ${l}`)
          .join("\n");
        result = before + lines + after;
        cursorStart = start;
        cursorEnd = start + lines.length;
      } else {
        const fallback = translate("main.formatSample.listItem", { defaultValue: "列表项" });
        const item = `1. ${selected || fallback}`;
        result = before + item + after;
        cursorStart = start + 3;
        cursorEnd = cursorStart + (selected || fallback).length;
      }
      break;
    }
    case "code": {
      if (selected.includes("\n")) {
        const wrapped = "```\n" + selected + "\n```";
        result = before + wrapped + after;
        cursorStart = start + 4;
        cursorEnd = cursorStart + selected.length;
      } else {
        const fallback = translate("main.formatSample.codeText", { defaultValue: "代码" });
        const wrapped = `\`${selected || fallback}\``;
        result = before + wrapped + after;
        cursorStart = start + 1;
        cursorEnd = cursorStart + (selected || fallback).length;
      }
      break;
    }
    case "quote": {
      if (selected.includes("\n")) {
        const lines = selected
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n");
        result = before + lines + after;
        cursorStart = start;
        cursorEnd = start + lines.length;
      } else {
        const fallback = translate("main.formatSample.quoteText", { defaultValue: "引用文本" });
        const item = `> ${selected || fallback}`;
        result = before + item + after;
        cursorStart = start + 2;
        cursorEnd = cursorStart + (selected || fallback).length;
      }
      break;
    }
    case "inlineMath": {
      const wrapped = `$${selected || "E=mc^2"}$`;
      result = before + wrapped + after;
      cursorStart = start + 1;
      cursorEnd = cursorStart + (selected || "E=mc^2").length;
      break;
    }
    case "blockMath": {
      const wrapped = `\n$$\n${selected || "x^2 + y^2 = r^2"}\n$$\n`;
      result = before + wrapped + after;
      cursorStart = start + 4;
      cursorEnd = cursorStart + (selected || "x^2 + y^2 = r^2").length;
      break;
    }
  }

  return { result, cursorStart, cursorEnd };
}

function applyFormat(
  textarea: HTMLTextAreaElement,
  action: FormatAction,
  translate: TFunction,
  setContent: (v: string) => void,
  markDirty: () => void,
) {
  const { selectionStart: start, selectionEnd: end, value } = textarea;
  const { result, cursorStart, cursorEnd } = computeFormat(action, value, start, end, translate);

  // Selecting the whole value scrolls the textarea to the top; capture the
  // scroll offset so we can restore the viewport after replacing the content.
  const previousScrollTop = textarea.scrollTop;
  textarea.focus();
  textarea.setSelectionRange(0, value.length);
  document.execCommand("insertText", false, result);
  setContent(result);
  markDirty();
  requestAnimationFrame(() => {
    textarea.setSelectionRange(cursorStart, cursorEnd);
    textarea.scrollTop = previousScrollTop;
  });
}

// 即时（Live）视图没有 textarea，工具栏动作改写到 CodeMirror：整篇替换为
// computeFormat 的结果并把光标落在内容上，updateListener 会照常上报
// onChange（setContent + markDirty），撤销/重做由 CM history 统一管理。
function applyFormatToView(view: EditorView, action: FormatAction, translate: TFunction) {
  const { from, to } = view.state.selection.main;
  const edit = computeFormat(action, view.state.doc.toString(), from, to, translate);
  view.focus();
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: edit.result },
    selection: { anchor: edit.cursorStart, head: edit.cursorEnd },
    scrollIntoView: true,
  });
}

function runEditorCommand(textarea: HTMLTextAreaElement | null, command: "undo" | "redo"): boolean {
  if (!textarea || textarea.disabled) return false;
  textarea.focus();
  return document.execCommand(command);
}

export function pinTileButtonTitle(isPinned: boolean): string {
  return isPinned ? "取消钉屏" : "钉到屏幕";
}

interface LoadEpoch {
  // 开始一次新的异步加载，返回本次 epoch token；之后用 isCurrent 校验是否仍然有效
  bump: () => number;
  // 只读取当前 epoch 而不自增：用于"记录事件到达瞬间的代次，期间若发生切换则过期"
  peek: () => number;
  // 异步完成后调用：仅当期间未发生新的 bump（用户未切换/重载）时为 true
  isCurrent: (token: number) => boolean;
}

// 统一封装"加载竞态守卫"：每次切换/加载笔记自增 epoch，异步结果回来后用
// isCurrent 判断是否过期。集中此处后，新增异步加载路径只需 bump/isCurrent 两步，
// 避免裸 ref 在多处内联导致的"忘记连线 → stale 结果覆盖新选中"竞态回归
function useLoadEpoch(): LoadEpoch {
  const ref = useRef(0);
  return useMemo<LoadEpoch>(
    () => ({
      bump: () => (ref.current += 1),
      peek: () => ref.current,
      isCurrent: (token: number) => ref.current === token,
    }),
    [],
  );
}

interface MainWindowProps {
  initialSettingsOpen?: boolean;
  initialConfig?: AppConfig;
}

export function MainWindow({
  initialSettingsOpen = false,
  initialConfig = undefined,
}: MainWindowProps = {}) {
  const { t } = useTranslation();
  const [notes, setNotes] = useState<NoteMetadata[]>([]);
  const [externalFiles, setExternalFiles] = useState<ExternalFile[]>([]);
  // 外部文件打开记录：恢复完成（引导读盘成功）后才允许落盘，避免空历史覆盖磁盘
  const [historyReady, setHistoryReady] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<ViewMode>(
    normalizeViewMode(initialConfig?.defaultViewMode ?? "split"),
  );
  // 配置里的「默认视图」只在相对上次已应用的值确实变化时才切换当前视图：
  // 字号缩放等不经过设置面板的配置变更同样会广播 config-changed / 回传保存结果，
  // 不能因此把用户手动切到的即时/预览视图误切回默认视图
  const appliedDefaultViewModeRef = useRef<ViewMode>(viewMode);
  const syncDefaultViewMode = useCallback((config: Pick<AppConfig, "defaultViewMode">) => {
    const nextViewMode = normalizeViewMode(config.defaultViewMode);
    if (nextViewMode === appliedDefaultViewModeRef.current) return;
    appliedDefaultViewModeRef.current = nextViewMode;
    setViewMode(nextViewMode);
  }, []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [content, setContent] = useState("");
  const [title, setTitle] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [noteMenu, setNoteMenu] = useState<NoteMenuState | null>(null);
  const [noteMenuClosing, setNoteMenuClosing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [mountedSidePanel, setMountedSidePanel] = useState<SidePanelMode | null>(
    initialSettingsOpen && initialConfig ? "settings" : null,
  );
  const [sidePanelContentVisible, setSidePanelContentVisible] = useState(
    Boolean(initialSettingsOpen && initialConfig),
  );
  const [aboutUpdateReminder, setAboutUpdateReminder] = useState<AboutUpdateReminderState>(() =>
    createAboutUpdateReminderState(null),
  );
  const [settingsConfig, setSettingsConfig] = useState<AppConfig | null>(initialConfig ?? null);
  const [savedDataDir, setSavedDataDir] = useState<string | null>(initialConfig?.dataDir ?? null);
  const [noteTransitionKey, setNoteTransitionKey] = useState(0);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleteExiting, setDeleteExiting] = useState(false);
  const [pinnedTileIds, setPinnedTileIds] = useState<Set<string>>(new Set());
  const [categories, setCategories] = useState<string[]>([]);
  const [collapsedCategories, setCollapsedCategories] = useState<Set<string>>(new Set());
  const [activeCategory, setActiveCategory] = useState<string>("");
  const [showCategoryInput, setShowCategoryInput] = useState(false);
  const [categoryInputValue, setCategoryInputValue] = useState("");
  const [noteMenuMode, setNoteMenuMode] = useState<"main" | "move">("main");
  const [renamingCategory, setRenamingCategory] = useState<string | null>(null);
  const [renameCategoryValue, setRenameCategoryValue] = useState("");
  const [settingsOverlay, setSettingsOverlay] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 1080 : true,
  );
  const [sidebarWidth, setSidebarWidth] = useState(280);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const [categoryMenu, setCategoryMenu] = useState<CategoryMenuState | null>(null);
  const [categoryMenuClosing, setCategoryMenuClosing] = useState(false);
  const [categoryMenuConfirmDelete, setCategoryMenuConfirmDelete] = useState(false);
  const [categoryMenuHoverSuppressed, setCategoryMenuHoverSuppressed] = useState(false);
  const [sortMenu, setSortMenu] = useState<SortMenuState | null>(null);
  const [sortMenuClosing, setSortMenuClosing] = useState(false);
  const { popupRef: noteMenuRef, popupPosition: noteMenuPosition } = useViewportPopupPosition(
    noteMenu,
    `${noteMenuMode}:${categories.length}`,
  );
  const { popupRef: categoryMenuRef, popupPosition: categoryMenuPosition } =
    useViewportPopupPosition(categoryMenu, categoryMenuConfirmDelete);
  const { popupRef: sortMenuRef, popupPosition: sortMenuPosition } = useViewportPopupPosition(
    sortMenu,
    categories.length,
  );
  const contentRef = useRef<HTMLTextAreaElement>(null);
  // 工具栏「插入图片」用的隐藏文件选择器：组件里只放一份，编辑/分栏与即时视图共用
  const localImageInputRef = useRef<HTMLInputElement>(null);
  // 即时视图的 CodeMirror 实例句柄：工具栏格式动作改写到 CM 而非 textarea
  const liveEditorRef = useRef<LiveEditorHandle>(null);
  const windowLabelRef = useRef("main");
  const previewScrollRef = useRef<HTMLDivElement>(null);
  const scrollMaps = useRef<{
    editorToPreview: ScrollSyncMap;
    previewToEditor: ScrollSyncMap;
  } | null>(null);
  const scrollSource = useRef<"editor" | "preview" | null>(null);
  const scrollSyncRafRef = useRef<number>(0);
  const scrollReleaseRafRef = useRef<number>(0);
  const measureDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const measureRafRef = useRef<number>(0);
  const measureControllerRef = useRef<AbortController | null>(null);
  const prevSelectedIdRef = useRef(selectedId);
  // 「磁盘上的历史现在是什么」的 JSON 基准：与落盘 effect 的输出做字符串比较，相同就跳过写入。
  // null 表示基准未知（读盘失败/保存失败），下次状态变化时强制重写
  const persistedHistoryRef = useRef<string | null>(null);
  const externalFileMtimeRef = useRef<number>(0);
  const lastExternalSaveRef = useRef<number>(0);
  const imageBaseDir = useImageBaseDir();
  // 即时模式图片解析：与预览共用 resolveMarkdownImageSrc，保证两个视图渲染同一 URL
  const resolveLiveImageSrc = useCallback(
    (src: string) => resolveMarkdownImageSrc(src, imageBaseDir ?? undefined, convertFileSrc),
    [imageBaseDir],
  );
  const saveStateRef = useRef(saveState);
  const isMacOS = useMemo(() => {
    return (
      typeof navigator !== "undefined" &&
      (/Mac|iPhone|iPad/.test(navigator.platform) || navigator.userAgent.includes("Mac"))
    );
  }, []);
  saveStateRef.current = saveState;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const contentValueRef = useRef(content);
  contentValueRef.current = content;
  const titleValueRef = useRef(title);
  titleValueRef.current = title;
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const externalFilesRef = useRef(externalFiles);
  externalFilesRef.current = externalFiles;
  // 每次"应用/切换当前笔记"都会自增；异步加载完成后若 epoch 已变化，说明用户
  // 已切换到别处，该次结果直接丢弃，避免旧的加载结果覆盖新选中的笔记
  const loadEpoch = useLoadEpoch();
  // 串行化所有保存请求，避免自动保存与切换触发的保存并发写同一篇笔记
  const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve());

  const selectedNote = useMemo(
    () => notes.find((note) => note.id === selectedId) ?? null,
    [notes, selectedId],
  );
  const selectedNoteRef = useRef(selectedNote);
  selectedNoteRef.current = selectedNote;

  const selectedExternalFile = useMemo(
    () => externalFiles.find((f) => f.id === selectedId) ?? null,
    [externalFiles, selectedId],
  );
  // 集中更新单条外部文件的 missing 标记与排序时间：值没变时返回原数组，
  // 1 秒一次的 mtime 轮询每轮都会探测，不能每次都触发重渲染。
  // times 与 missing 互斥（times 有值 = 文件在）：标 missing 时一并清掉时间
  const setExternalFileStatus = useCallback(
    (id: string, status: { missing?: boolean; times?: ExternalFileTimes | null }) => {
      setExternalFiles((current) => {
        const index = current.findIndex((f) => f.id === id);
        if (index < 0) return current;
        const file = current[index];
        const hasTimes = status.times !== undefined && status.times !== null;
        const missing = hasTimes ? false : (status.missing ?? Boolean(file.missing));
        const times = hasTimes ? status.times : missing ? undefined : file.times;
        const sameTimes =
          (file.times === undefined) === (times === undefined) &&
          file.times?.modifiedAt === times?.modifiedAt &&
          file.times?.createdAt === times?.createdAt;
        if (Boolean(file.missing) === missing && sameTimes) return current;
        const next = { ...file };
        if (missing) next.missing = true;
        else delete next.missing;
        if (times) next.times = times;
        else delete next.times;
        return current.map((f, i) => (i === index ? next : f));
      });
    },
    [],
  );

  // 批量探测结果落到对应条目：null（文件不在/读不到）视为 missing，并清掉时间
  const applyExternalFileTimes = useCallback(
    (timesByPath: Map<string, ExternalFileTimes | null>) => {
      setExternalFiles((current) => {
        let changed = false;
        const next = current.map((file) => {
          if (!timesByPath.has(file.id)) return file;
          const times = timesByPath.get(file.id) ?? undefined;
          const nextMissing = times === undefined;
          const sameTimes =
            (file.times === undefined) === (times === undefined) &&
            file.times?.modifiedAt === times?.modifiedAt &&
            file.times?.createdAt === times?.createdAt;
          if (Boolean(file.missing) === nextMissing && sameTimes) return file;
          changed = true;
          if (times) return { ...file, times, missing: undefined };
          return { ...file, times: undefined, missing: true };
        });
        return changed ? next : current;
      });
    },
    [],
  );

  // 批量刷新外部文件时间（默认全部）：存在性 + 排序时间一次拿到。
  // 失败只影响排序精度（按未知时间排在末尾），不打断调用方的其他操作
  const refreshExternalFileTimes = useCallback(
    async (paths?: string[]) => {
      const targets = paths ?? externalFilesRef.current.map((f) => f.filePath);
      if (targets.length === 0) return;
      try {
        const results = await getExternalFileTimes(targets);
        const timesByPath = new Map<string, ExternalFileTimes | null>();
        targets.forEach((path, i) => timesByPath.set(path, results[i] ?? null));
        applyExternalFileTimes(timesByPath);
      } catch {
        // 探测失败：条目保持现状，不打扰用户
      }
    },
    [applyExternalFileTimes],
  );
  const focusRefreshInFlightRef = useRef(false);
  const updateStatusHydratedRef = useRef(false);

  const isExternal = selectedExternalFile !== null;
  const isExternalRef = useRef(isExternal);
  isExternalRef.current = isExternal;

  const noteMenuTarget = noteMenu?.target ?? null;
  const noteMenuNote = useMemo(
    () =>
      noteMenuTarget?.kind === "note"
        ? (notes.find((note) => note.id === noteMenuTarget.id) ?? null)
        : null,
    [noteMenuTarget, notes],
  );
  const noteMenuExternalFile = useMemo(
    () =>
      noteMenuTarget?.kind === "external"
        ? (externalFiles.find((file) => file.id === noteMenuTarget.id) ?? null)
        : null,
    [noteMenuTarget, externalFiles],
  );
  const noteContextMenuItems = useMemo(() => getNoteContextMenuItems(t), [t]);
  const externalFileContextMenuItems = useMemo(() => getExternalFileContextMenuItems(t), [t]);
  const saveStateLabel = useMemo<Record<SaveState, string>>(
    () => ({
      idle: t("main.statusBar.saveState.idle", { defaultValue: "未选择" }),
      dirty: t("main.statusBar.saveState.dirty", { defaultValue: "未保存" }),
      saving: t("main.statusBar.saveState.saving", { defaultValue: "保存中" }),
      saved: t("main.statusBar.saveState.saved", { defaultValue: "已保存" }),
      error: t("main.statusBar.saveState.error", { defaultValue: "保存失败" }),
    }),
    [t],
  );
  const toolbarButtons = useMemo<
    { label: string; title: string; style: string; action: FormatAction }[]
  >(
    () => [
      {
        label: "B",
        title: t("main.toolbar.bold", { defaultValue: "粗体" }),
        style: "font-bold",
        action: "bold",
      },
      {
        label: "I",
        title: t("main.toolbar.italic", { defaultValue: "斜体" }),
        style: "italic",
        action: "italic",
      },
      {
        label: "==",
        title: t("main.toolbar.highlight", { defaultValue: "高亮" }),
        style: "font-mono text-[9px]",
        action: "highlight",
      },
      {
        label: "H",
        title: t("main.toolbar.heading", { defaultValue: "标题" }),
        style: "font-bold",
        action: "heading",
      },
      {
        label: "—",
        title: t("main.toolbar.hr", { defaultValue: "分割线" }),
        style: "",
        action: "hr",
      },
      {
        label: "•",
        title: t("main.toolbar.ul", { defaultValue: "无序列表" }),
        style: "",
        action: "ul",
      },
      {
        label: "1.",
        title: t("main.toolbar.ol", { defaultValue: "有序列表" }),
        style: "font-mono text-[9px]",
        action: "ol",
      },
      {
        label: "<>",
        title: t("main.toolbar.code", { defaultValue: "代码" }),
        style: "font-mono text-[9px]",
        action: "code",
      },
      {
        label: "❝",
        title: t("main.toolbar.quote", { defaultValue: "引用" }),
        style: "",
        action: "quote",
      },
      {
        label: "∑",
        title: t("main.toolbar.inlineMath", { defaultValue: "行内公式" }),
        style: "font-mono text-[11px]",
        action: "inlineMath",
      },
      {
        label: "∫",
        title: t("main.toolbar.blockMath", { defaultValue: "块级公式" }),
        style: "font-mono text-[11px]",
        action: "blockMath",
      },
    ],
    [t],
  );
  // 编辑/分栏（textarea）与即时（CodeMirror）共用同一排工具栏按钮，
  // 只由 runAction 决定动作落到哪种编辑器上；「插入图片」则由 handler 自行判断
  const renderToolbar = (runAction: (action: FormatAction) => void) => (
    <div className="flex items-center gap-0.5 shrink-0">
      {toolbarButtons.map((button) => (
        <button
          key={button.label}
          title={button.title}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => runAction(button.action)}
          className={`w-6 h-6 flex items-center justify-center rounded text-[11px] text-ink-ghost hover:text-ink-faint hover:bg-paper-warm transition-all cursor-pointer ${button.style}`}
        >
          {button.label}
        </button>
      ))}
      <button
        type="button"
        title={t("main.toolbar.image", { defaultValue: "插入图片" })}
        disabled={!selectedId || isExternal}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => localImageInputRef.current?.click()}
        className="w-6 h-6 flex items-center justify-center rounded text-[11px] text-ink-ghost hover:text-ink-faint hover:bg-paper-warm disabled:opacity-40 disabled:hover:bg-transparent transition-all cursor-pointer disabled:cursor-not-allowed"
      >
        🖼
      </button>
    </div>
  );
  const viewModeOptions = useMemo(
    () => [
      {
        value: "edit" as ViewMode,
        label: t("settings.defaultView.edit", { defaultValue: "编辑" }),
      },
      {
        value: "split" as ViewMode,
        label: t("settings.defaultView.split", { defaultValue: "分栏" }),
      },
      {
        value: "live" as ViewMode,
        label: t("settings.defaultView.live", { defaultValue: "即时" }),
      },
      {
        value: "preview" as ViewMode,
        label: t("settings.defaultView.preview", { defaultValue: "预览" }),
      },
    ],
    [t],
  );
  const syncUpdateStatus = useCallback((nextStatus: UpdateState) => {
    const shouldHydrate = !updateStatusHydratedRef.current;
    if (shouldHydrate) {
      updateStatusHydratedRef.current = true;
    }

    setAboutUpdateReminder((current) =>
      shouldHydrate
        ? createAboutUpdateReminderState(nextStatus)
        : applyAboutUpdateStatus(current, nextStatus),
    );
  }, []);
  const visibleSidePanel: SidePanelMode | null = aboutOpen
    ? "about"
    : settingsOpen && settingsConfig
      ? "settings"
      : null;
  const sidePanelExpanded = visibleSidePanel !== null;
  const openAboutPanel = useCallback(() => {
    setSettingsOpen(false);
    setAboutOpen(true);
    setAboutUpdateReminder((current) => dismissAboutUpdateReminderText(current));
  }, []);

  const filteredNotes = useMemo(() => filterNotes(notes, searchQuery), [notes, searchQuery]);

  // 外部文件按归类分组："" 是未归类（顶层「外部文件」区），归类指向不存在的分类时也按未归类显示
  const externalByCategory = useMemo(
    () => groupExternalFilesByCategory(externalFiles, categories),
    [externalFiles, categories],
  );

  const categoryGroups = useMemo(() => {
    const extraCounts = new Map<string, number>();
    for (const [category, files] of externalByCategory) {
      if (category) extraCounts.set(category, files.length);
    }
    return groupNotesByCategory(filteredNotes, categories, extraCounts);
  }, [filteredNotes, categories, externalByCategory]);

  // 侧栏排序方式：config 里出现未知值时回落到默认「最近修改」
  const sidebarSort = normalizeSidebarSort(settingsConfig?.sidebarSort);
  // 标题排序用应用自己的界面语言，不用系统语言：和 i18n（syncLanguage）走同一个 resolveAppLocale。
  // config.locale 保存时前后端都不校验，被手改成非法语言标签时 Intl.Collator 会在 render 里抛 RangeError，
  // 主窗没有 ErrorBoundary，会直接白屏
  const titleCollator = useMemo(
    () => createTitleCollator(resolveAppLocale(settingsConfig?.locale, navigator.language)),
    [settingsConfig?.locale],
  );

  // 三个区的排序结果（分类内混排、未分类笔记、顶层外部文件），各自在区内排。
  // 只发生在派生数据里，不改 notes / externalFiles 的顺序，打开记录的落盘顺序不受影响
  const sidebarLists = useMemo(() => {
    const noteItem = (note: NoteMetadata): SidebarListItem => ({ kind: "note", note });
    const fileItem = (file: ExternalFile): SidebarListItem => ({ kind: "external", file });
    const sort = (items: SidebarListItem[]) => sortSidebarItems(items, sidebarSort, titleCollator);

    const byCategory = new Map<string, SidebarListItem[]>();
    let uncategorized: SidebarListItem[] = [];
    for (const group of categoryGroups) {
      // 混排只发生在分类体内；未分类笔记区仍然只放笔记（未归类外部文件有单独的顶层区）
      const files = group.category
        ? (externalByCategory.get(group.category) ?? []).map(fileItem)
        : [];
      const items = sort([...group.notes.map(noteItem), ...files]);
      if (group.category) byCategory.set(group.category, items);
      else uncategorized = sort(group.notes.map(noteItem));
    }

    return {
      externalRoot: sort((externalByCategory.get("") ?? []).map(fileItem)),
      uncategorized,
      byCategory,
    };
  }, [categoryGroups, externalByCategory, sidebarSort, titleCollator]);

  // 打字时输入框优先响应：预览渲染与字数/字节统计使用延迟值，
  // 连续输入期间 React 会自动合并这些重计算，停顿时再追上
  const deferredContent = useDeferredValue(content);

  const lineCount = useMemo(() => deferredContent.split("\n").length, [deferredContent]);
  const byteSize = useMemo(
    () => (new TextEncoder().encode(deferredContent).length / 1024).toFixed(1),
    [deferredContent],
  );
  const charCount = useMemo(() => countNoteChars(deferredContent), [deferredContent]);

  const applyNote = useCallback(
    (note: Note) => {
      // 立刻同步各 ref，保证保存快照与守卫在下一次渲染前就能读到最新值
      loadEpoch.bump();
      selectedIdRef.current = note.id;
      titleValueRef.current = note.title;
      contentValueRef.current = note.content;
      saveStateRef.current = "saved";
      setSelectedId(note.id);
      setTitle(note.title);
      setContent(note.content);
      setSaveState("saved");
      setNoteTransitionKey((k) => k + 1);
    },
    [loadEpoch],
  );

  const replaceNoteMetadata = useCallback((note: Note) => {
    const metadata = metadataFromNote(note);
    setNotes((current) => {
      const exists = current.some((item) => item.id === metadata.id);
      const next = exists
        ? current.map((item) => (item.id === metadata.id ? metadata : item))
        : [metadata, ...current];
      return [...next].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    });
  }, []);

  const loadNote = useCallback(
    async (id: string) => {
      const epoch = loadEpoch.bump();
      const note = await getNote(id);
      // 加载期间用户又切换/加载了别的笔记，丢弃本次结果
      if (!loadEpoch.isCurrent(epoch)) return;
      applyNote(note);
      replaceNoteMetadata(note);
    },
    [applyNote, replaceNoteMetadata, loadEpoch],
  );

  const refreshNotes = useCallback(async () => {
    const [loadedNotes, loadedCategories] = await Promise.all([listNotes(), listCategories()]);
    setNotes(loadedNotes);
    setCategories(loadedCategories);
    return loadedNotes;
  }, []);

  const clearCurrentNote = useCallback(() => {
    loadEpoch.bump();
    selectedIdRef.current = null;
    titleValueRef.current = "";
    contentValueRef.current = "";
    saveStateRef.current = "idle";
    setSelectedId(null);
    setTitle("");
    setContent("");
    setSaveState("idle");
  }, [loadEpoch]);

  const loadExternalFile = useCallback(
    async (filePath: string, options: { quiet?: boolean } = {}) => {
      const epoch = loadEpoch.bump();
      try {
        // 时间探测与读内容并行：新条目带着时间进列表，避免先沉底再跳上去
        const [fileContent, mtime, timeResults] = await Promise.all([
          readExternalFile(filePath),
          getFileModifiedTime(filePath),
          getExternalFileTimes([filePath]).catch(() => [null]),
        ]);
        const displayTitle = externalFileTitle(filePath);
        const times = timeResults[0] ?? undefined;

        setExternalFiles((current) => {
          const existing = current.find((f) => f.id === filePath);
          if (existing) {
            // 文件回来了就自愈：读成功即清除 missing 标记；时间没变时保持原对象不触发重渲染
            if (
              !existing.missing &&
              existing.times?.modifiedAt === times?.modifiedAt &&
              existing.times?.createdAt === times?.createdAt &&
              (existing.times === undefined) === (times === undefined)
            ) {
              return current;
            }
            return current.map((f) =>
              f.id === filePath
                ? times
                  ? { ...f, times, missing: undefined }
                  : { ...f, times: undefined, missing: undefined }
                : f,
            );
          }
          return [
            ...current,
            {
              id: filePath,
              title: displayTitle,
              filePath,
              category: "",
              ...(times ? { times } : {}),
            },
          ];
        });

        if (!loadEpoch.isCurrent(epoch)) return;
        selectedIdRef.current = filePath;
        titleValueRef.current = displayTitle;
        contentValueRef.current = fileContent;
        saveStateRef.current = "saved";
        setSelectedId(filePath);
        setTitle(displayTitle);
        setContent(fileContent);
        setSaveState("saved");
        setNoteTransitionKey((k) => k + 1);
        externalFileMtimeRef.current = mtime;
      } catch (error) {
        // quiet（启动恢复上次查看的文件）：找不到只标记不弹提示——它每次启动都会出现，
        // 列表上的标记已经说明了情况；文件在但读不了仍提示原始错误
        if (options.quiet && !(await isExternalFilePresent(filePath))) {
          setExternalFileStatus(filePath, { missing: true });
          return;
        }
        showToast(getErrorMessage(error));
      }
    },
    [loadEpoch, setExternalFileStatus],
  );

  useEffect(() => {
    try {
      windowLabelRef.current = getCurrentWindow().label;
    } catch {
      windowLabelRef.current = "main";
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      setIsLoading(true);
      // 历史读失败不能拖垮启动，也不能落盘（会用空历史覆盖读不出来的文件），
      // 本次运行 historyReady 保持 false
      let normalizedHistory: ExternalFileHistory | null = null;
      try {
        const [loadedConfig, loadedNotes, loadedCategories, loadedHistory] = await Promise.all([
          getConfig(),
          listNotes(),
          listCategories(),
          loadExternalFileHistory().catch((error) => {
            console.error("failed to load external file history", error);
            return undefined;
          }),
        ]);
        if (cancelled) return;
        setSettingsConfig(loadedConfig);
        setSavedDataDir(loadedConfig.dataDir);
        syncDefaultViewMode(loadedConfig);
        setNotes(loadedNotes);
        setCategories(loadedCategories);
        setCollapsedCategories(new Set(loadedCategories));
        if (loadedHistory !== undefined) {
          const normalized = normalizeExternalFileHistory(loadedHistory);
          normalizedHistory = normalized;
          // 基准先记下「磁盘上现在是什么」；列表用函数式并入，
          // 引导期间第二实例的 open-external-file 事件可能已经加进来一条
          persistedHistoryRef.current = JSON.stringify(normalized);
          setExternalFiles((current) => {
            const known = new Set(current.map((f) => f.id));
            const restored = historyToExternalFiles(normalized).filter((f) => !known.has(f.id));
            return restored.length > 0 ? [...current, ...restored] : current;
          });
        }
        if (loadedNotes[0]) {
          const note = await getNote(loadedNotes[0].id);
          if (!cancelled) applyNote(note);
        } else {
          clearCurrentNote();
        }

        if (!cancelled) {
          const startupFile = await takeStartupFile();
          if (!cancelled && startupFile) {
            await loadExternalFile(startupFile);
          } else if (!cancelled && normalizedHistory?.lastSelected) {
            // 恢复上次查看的外部文件：读失败时由 loadExternalFile 的 quiet 分支探测标记
            await loadExternalFile(normalizedHistory.lastSelected, { quiet: true });
          }
        }

        // 从这一步起才允许落盘：落盘 effect 从「当前选中的外部文件」推出 lastSelected，
        // 上面两步（选中第一篇笔记 / 恢复上次的外部文件）必须先完成
        if (!cancelled && normalizedHistory) {
          setHistoryReady(true);
          // 不等待地启动批量探测：一次调用同时拿到存在性和排序时间，
          // 不阻塞加载态，断开的网络路径可能要等很久
          void refreshExternalFileTimes(normalizedHistory.files.map((entry) => entry.path));
        }
      } catch (error) {
        if (!cancelled) showToast(getErrorMessage(error));
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [
    applyNote,
    clearCurrentNote,
    syncDefaultViewMode,
    loadExternalFile,
    refreshExternalFileTimes,
  ]);

  // 外部文件打开记录落盘：从状态反推要存的内容，与磁盘基准一致就跳过写入
  // （启动后什么都没变时不会有任何写入，missing 标记变化也不会，因为它不持久化）
  useEffect(() => {
    if (!historyReady) return;
    const next = externalFilesToHistory(externalFiles, selectedExternalFile?.id ?? null);
    const serialized = JSON.stringify(next);
    if (serialized === persistedHistoryRef.current) return;
    persistedHistoryRef.current = serialized;
    saveExternalFileHistory(next).catch((error: unknown) => {
      // 写盘失败意味着「移除后不再出现」会在重启后悄悄失效，用户应该知道；
      // 清空基准让下次状态变化时重试
      persistedHistoryRef.current = null;
      showToast(getErrorMessage(error));
    });
  }, [historyReady, externalFiles, selectedExternalFile]);

  // 其它窗口（便签/磁贴的字号缩放）与后端（托盘开关、保存回传）广播的配置变更同步到设置状态。
  // 本窗口自己 emit 的回声与当前状态内容一致，保留原对象以跳过无谓的重渲染
  useEffect(() => {
    const unlisten = listen<AppConfig>("config-changed", (event) => {
      const nextConfig = event.payload;
      setSettingsConfig((current) => (isSameConfig(current, nextConfig) ? current : nextConfig));
      setSavedDataDir(nextConfig.dataDir);
      syncDefaultViewMode(nextConfig);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [syncDefaultViewMode]);

  useEffect(() => {
    let active = true;

    void getUpdateStatus()
      .then((status) => {
        if (!active) return;
        syncUpdateStatus(status);
      })
      .catch((error) => {
        console.error("failed to load update status", error);
      });

    const bindEvents = async () => {
      const unlistenFns: UnlistenFn[] = [];
      const disposeAll = () => {
        for (const unlisten of unlistenFns.splice(0)) {
          unlisten();
        }
      };

      try {
        unlistenFns.push(
          await listen<UpdateState>("update://checking", (event) => {
            if (!active) return;
            syncUpdateStatus(event.payload);
          }),
        );

        unlistenFns.push(
          await listen<UpdateState>("update://checked", (event) => {
            if (!active) return;
            syncUpdateStatus(event.payload);
          }),
        );

        unlistenFns.push(
          await listen<UpdateState>("update://download-finished", (event) => {
            if (!active) return;
            syncUpdateStatus(event.payload);
          }),
        );

        unlistenFns.push(
          await listen<UpdateState>("update://install-finished", (event) => {
            if (!active) return;
            syncUpdateStatus(event.payload);
          }),
        );

        unlistenFns.push(
          await listen("update://error", () => {
            if (!active) return;
            void getUpdateStatus()
              .then((status) => {
                if (!active) return;
                syncUpdateStatus(status);
              })
              .catch((error) => {
                console.error("failed to refresh update status after error event", error);
              });
          }),
        );

        unlistenFns.push(
          await listen<UpdateErrorPayload>("update://auto-check-error", (event) => {
            if (!active) return;
            console.error("automatic update check failed", event.payload);
            void getUpdateStatus()
              .then((status) => {
                if (!active) return;
                syncUpdateStatus(status);
              })
              .catch((error) => {
                console.error("failed to refresh update status after automatic check error", error);
              });
          }),
        );

        return disposeAll;
      } catch (error) {
        disposeAll();
        console.error("failed to bind update event listeners", error);
        return () => undefined;
      }
    };

    const promise = bindEvents();

    return () => {
      active = false;
      void promise
        .then((dispose) => dispose())
        .catch((error) => {
          console.error("failed to dispose update event listeners", error);
        });
    };
  }, [syncUpdateStatus]);

  useEffect(() => {
    if (!aboutUpdateReminder.showText) return;
    const timer = window.setTimeout(() => {
      setAboutUpdateReminder((current) => dismissAboutUpdateReminderText(current));
    }, ABOUT_UPDATE_LABEL_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [aboutUpdateReminder.showText]);
  useEffect(() => {
    if (visibleSidePanel) {
      setMountedSidePanel(visibleSidePanel);
      setSidePanelContentVisible(false);

      const frame = window.requestAnimationFrame(() => {
        setSidePanelContentVisible(true);
      });

      return () => window.cancelAnimationFrame(frame);
    }

    setSidePanelContentVisible(false);
    if (!mountedSidePanel) return;

    const timer = window.setTimeout(() => {
      setMountedSidePanel((current) => (current === mountedSidePanel ? null : current));
    }, 320);

    return () => window.clearTimeout(timer);
  }, [mountedSidePanel, visibleSidePanel]);

  useEffect(() => {
    const unlisten = listen("notes-changed", () => {
      // 记录事件到达时的 epoch；其间用户一旦切换/加载了笔记，本次同步即过期，
      // 不再用过期的列表快照去改选中或回填内容，避免把选中"拉回"刚保存的旧笔记
      const epochAtEvent = loadEpoch.peek();
      const isStale = () => !loadEpoch.isCurrent(epochAtEvent);
      void refreshNotes()
        .then((loaded) => {
          if (isStale()) return;
          const currentId = selectedIdRef.current;
          if (!currentId) return;
          const stillExists = loaded.some((n) => n.id === currentId);
          if (stillExists) {
            if (saveStateRef.current !== "dirty" && saveStateRef.current !== "saving") {
              void getNote(currentId)
                .then((note) => {
                  if (isStale()) return;
                  if (selectedIdRef.current !== currentId) return;
                  if (saveStateRef.current === "dirty" || saveStateRef.current === "saving") {
                    return;
                  }
                  titleValueRef.current = note.title;
                  contentValueRef.current = note.content;
                  saveStateRef.current = "saved";
                  setTitle(note.title);
                  setContent(note.content);
                  setSaveState("saved");
                })
                .catch(() => undefined);
            }
          } else if (selectedNoteRef.current) {
            if (loaded[0]) {
              void loadNote(loaded[0].id);
            } else {
              clearCurrentNote();
            }
          }
        })
        .catch(() => undefined);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [refreshNotes, loadNote, clearCurrentNote, loadEpoch]);

  useEffect(() => {
    function handleFocus() {
      void refreshNotes();
      // 回窗口时批量刷新外部文件时间：断开的网络路径上 stat 很慢，
      // 带进行中标记，上一次没回来不发下一次，避免快速切换窗口时堆积
      if (focusRefreshInFlightRef.current) return;
      focusRefreshInFlightRef.current = true;
      void refreshExternalFileTimes().then(() => {
        focusRefreshInFlightRef.current = false;
      });
    }
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [refreshNotes, refreshExternalFileTimes]);

  useEffect(() => {
    const onResize = () => setSettingsOverlay(window.innerWidth < 1080);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const unlisten = listen<string>("open-external-file", (event) => {
      void loadExternalFile(event.payload);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [loadExternalFile]);

  useEffect(() => {
    const TEXT_RE = /\.(md|markdown|txt)$/i;
    const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

    const unlisten = getCurrentWindow().onDragDropEvent((event) => {
      if (event.payload.type !== "drop") return;
      const textPaths: string[] = [];
      const imagePaths: string[] = [];

      for (const p of event.payload.paths) {
        if (TEXT_RE.test(p)) textPaths.push(p);
        else if (IMAGE_RE.test(p)) imagePaths.push(p);
      }

      for (const p of textPaths) {
        void loadExternalFile(p);
      }

      if (imagePaths.length > 0 && selectedIdRef.current && !isExternalRef.current) {
        const noteId = selectedIdRef.current;
        void (async () => {
          const textarea = contentRef.current;
          if (!textarea) return;
          try {
            const rels = await Promise.all(imagePaths.map((p) => saveImageFromPath(noteId, p)));
            const markdown = rels.map((rel) => `![](${rel})`).join("\n");
            insertTextAtCursor(textarea, setContent, markdown);
            saveStateRef.current = "dirty";
            setSaveState("dirty");
          } catch (error) {
            showToast(getErrorMessage(error));
          }
        })();
      }
    });

    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [loadExternalFile, setContent]);

  useEffect(() => {
    const unlisten = listen<string>("open-note", (event) => {
      void loadNote(event.payload);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [loadNote]);

  useEffect(() => {
    const unlisten = listen("open-about-panel", () => {
      openAboutPanel();
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [openAboutPanel]);

  useEffect(() => {
    const unlisten = listen<string>("shortcut-register-failed", (event) => {
      showToast(event.payload, "warning");
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    const unlisten = listen<string>(TILE_WINDOW_CLOSED_EVENT, (event) => {
      setPinnedTileIds((previous) => syncPinnedTileIds(previous, event.payload, false));
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    const unlisten = listen<string>(TILE_WINDOW_UNPINNED_EVENT, (event) => {
      setPinnedTileIds((previous) => syncPinnedTileIds(previous, event.payload, false));
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (!selectedExternalFile) return;

    const interval = window.setInterval(async () => {
      // 窗口隐藏（托盘/最小化）时跳过探测，恢复可见后 1s 内自动追上
      if (document.visibilityState === "hidden") return;
      if (Date.now() - lastExternalSaveRef.current < 2000) return;
      try {
        const mtime = await getFileModifiedTime(selectedExternalFile.filePath);
        if (selectedIdRef.current !== selectedExternalFile.id) return;
        // 探测成功：之前标过「找不到」的条目自愈。
        // 注意：这里的 mtime 只喂 externalFileMtimeRef（外部改动检测），
        // 列表排序时间走 refreshExternalFileTimes，两条命令的毫秒格式不同不能混用
        setExternalFileStatus(selectedExternalFile.id, { missing: false });
        if (mtime !== externalFileMtimeRef.current) {
          externalFileMtimeRef.current = mtime;
          // 发现外部改动：时间也变了，立即刷新让「最近修改」下移到前面
          void refreshExternalFileTimes([selectedExternalFile.filePath]);
          const fileContent = await readExternalFile(selectedExternalFile.filePath);
          if (selectedIdRef.current !== selectedExternalFile.id) return;
          contentValueRef.current = fileContent;
          saveStateRef.current = "saved";
          setContent(fileContent);
          setSaveState("saved");
        } else if (!selectedExternalFile.times) {
          // 条目还没有时间（刚自愈 / 启动批量探测没覆盖到）：补一次
          void refreshExternalFileTimes([selectedExternalFile.filePath]);
        }
      } catch {
        // 运行中文件消失（删除/不可访问）：标记找不到，内容仍留在编辑器里。
        // 落盘历史里没有 missing，任何路径都不删记录
        setExternalFileStatus(selectedExternalFile.id, { missing: true });
      }
    }, 1000);

    return () => window.clearInterval(interval);
  }, [selectedExternalFile, setExternalFileStatus, refreshExternalFileTimes]);

  useEffect(() => {
    function closeMenus() {
      setNoteMenuClosing(true);
      setCategoryMenuClosing(true);
      setSortMenuClosing(true);
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") closeMenus();
    }

    document.addEventListener("mousedown", closeMenus);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", closeMenus);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!noteMenuClosing || !noteMenu) return;
    const timer = window.setTimeout(() => {
      setNoteMenu(null);
      setNoteMenuClosing(false);
      setNoteMenuMode("main");
    }, 150);
    return () => window.clearTimeout(timer);
  }, [noteMenuClosing, noteMenu]);

  useEffect(() => {
    if (!categoryMenuClosing || !categoryMenu) return;
    const timer = window.setTimeout(() => {
      setCategoryMenu(null);
      setCategoryMenuClosing(false);
      setCategoryMenuConfirmDelete(false);
      setCategoryMenuHoverSuppressed(false);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [categoryMenuClosing, categoryMenu]);

  useEffect(() => {
    if (!sortMenuClosing || !sortMenu) return;
    const timer = window.setTimeout(() => {
      setSortMenu(null);
      setSortMenuClosing(false);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [sortMenuClosing, sortMenu]);

  useEffect(() => {
    if (!categoryMenuHoverSuppressed || !categoryMenu) return;
    const releaseHover = () => setCategoryMenuHoverSuppressed(false);
    window.addEventListener("mousemove", releaseHover, { once: true });
    window.addEventListener("mousedown", releaseHover, { once: true });
    return () => {
      window.removeEventListener("mousemove", releaseHover);
      window.removeEventListener("mousedown", releaseHover);
    };
  }, [categoryMenuHoverSuppressed, categoryMenu]);

  const switchCategoryMenuPanel = useCallback((confirmDelete: boolean) => {
    setCategoryMenuHoverSuppressed(true);
    setCategoryMenuConfirmDelete(confirmDelete);
    (document.activeElement as HTMLElement | null)?.blur();
  }, []);

  // 菜单打开 / 切换子面板（主菜单 ↔ 移动到分类、删除确认）时聚焦首个菜单项，纯键盘即可操作
  useEffect(() => {
    if (!noteMenu || noteMenuClosing) return;
    const frame = requestAnimationFrame(() => focusFirstMenuItem(noteMenuRef.current));
    return () => cancelAnimationFrame(frame);
  }, [noteMenu, noteMenuClosing, noteMenuMode]);

  useEffect(() => {
    if (!categoryMenu || categoryMenuClosing) return;
    const frame = requestAnimationFrame(() => focusFirstMenuItem(categoryMenuRef.current));
    return () => cancelAnimationFrame(frame);
  }, [categoryMenu, categoryMenuClosing, categoryMenuConfirmDelete]);

  useEffect(() => {
    if (!sortMenu || sortMenuClosing) return;
    const frame = requestAnimationFrame(() => focusFirstMenuItem(sortMenuRef.current));
    return () => cancelAnimationFrame(frame);
  }, [sortMenu, sortMenuClosing]);

  const performSave = useCallback(
    async (force: boolean): Promise<boolean> => {
      // 非强制保存（自动保存、切换前保存）在没有未保存修改时直接视为成功
      if (!force && saveStateRef.current !== "dirty") return true;
      const id = selectedIdRef.current;
      if (!id) return false;

      // 在保存瞬间对当前笔记做快照；之后用户切换笔记不影响本次写入的内容，
      // 保存完成后也只在"仍停留在这篇笔记"时才更新保存状态
      const titleSnapshot = titleValueRef.current;
      const contentSnapshot = contentValueRef.current;
      const stillCurrent = () => selectedIdRef.current === id;
      const settleSaveState = (state: SaveState) => {
        if (!stillCurrent()) return;
        saveStateRef.current = state;
        setSaveState(state);
      };

      const externalFile = externalFilesRef.current.find((file) => file.id === id) ?? null;

      settleSaveState("saving");
      try {
        if (externalFile) {
          // 必须在写盘“之前”就打上时间戳：saveExternalFile 一旦落盘，磁盘 mtime 立刻变化，
          // 而 mtime 轮询（外部改动检测）是独立的宏任务——若它在“已落盘但下面这行尚未执行”的
          // 窗口里读到新 mtime，会把我们自己的写入误判成外部改动 → 回读整篇 → 即时模式光标被
          // 重置（“切换外部文件后拖拽复制时光标乱跳”的根因）。写盘耗时后再刷新一次覆盖全程。
          lastExternalSaveRef.current = Date.now();
          await saveExternalFile(externalFile.filePath, contentSnapshot);
          const mtime = await getFileModifiedTime(externalFile.filePath);
          if (stillCurrent()) {
            externalFileMtimeRef.current = mtime;
          }
          // 保存会重建被删掉的文件（save_external_file 里有 create_dir_all），
          // 而轮询在保存后 2 秒内是跳过的，这里主动清掉「找不到」标记；
          // 刷新时间让它在「最近修改」下像笔记一样移到前面
          setExternalFileStatus(externalFile.id, { missing: false });
          void refreshExternalFileTimes([externalFile.filePath]);
          lastExternalSaveRef.current = Date.now();
          settleSaveState(contentValueRef.current === contentSnapshot ? "saved" : "dirty");
        } else {
          const category = notesRef.current.find((note) => note.id === id)?.category ?? "";
          const note = await updateNote(id, {
            title: titleSnapshot,
            content: contentSnapshot,
            category,
          });
          replaceNoteMetadata(note);
          const contentChanged =
            contentValueRef.current !== contentSnapshot || titleValueRef.current !== titleSnapshot;
          settleSaveState(contentChanged ? "dirty" : "saved");
        }
        return true;
      } catch (error) {
        settleSaveState("error");
        showToast(getErrorMessage(error));
        return false;
      }
    },
    [replaceNoteMetadata, setExternalFileStatus, refreshExternalFileTimes],
  );

  const saveCurrentNote = useCallback(
    (force = false): Promise<boolean> => {
      const run = saveQueueRef.current.then(() => performSave(force));
      saveQueueRef.current = run.catch(() => undefined);
      return run;
    },
    [performSave],
  );

  useEffect(() => {
    const unlisten = listen<UpdateInstallPrepareRequest>("update://prepare-install", (event) => {
      const respond = async () => {
        const windowLabel = windowLabelRef.current;
        // 无未保存修改时直接上报就绪：避免排进 saveQueueRef，被正在执行的
        // 防抖自动保存拖住、不必要地延迟安装准备响应
        if (saveStateRef.current !== "dirty") {
          await reportInstallPreparation(event.payload.requestId, windowLabel, "ready");
          return;
        }
        const saved = await saveCurrentNote();
        await reportInstallPreparation(
          event.payload.requestId,
          windowLabel,
          saved ? "ready" : "failed",
          saved
            ? undefined
            : t("settings.update.error.installSaveFailed", {
                defaultValue: "安装前自动保存失败，请先处理当前笔记后重试",
              }),
        );
      };

      void respond().catch(async (error) => {
        await reportInstallPreparation(
          event.payload.requestId,
          windowLabelRef.current,
          "failed",
          error instanceof Error
            ? error.message
            : t("settings.update.error.installSaveFailed", {
                defaultValue: "安装前自动保存失败，请先处理当前笔记后重试",
              }),
        ).catch(() => undefined);
      });
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [saveCurrentNote, t]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key === "s") {
        event.preventDefault();
        void saveCurrentNote(true);
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [saveCurrentNote]);

  useEffect(() => {
    if (!selectedId || saveState !== "dirty") return undefined;
    if (isExternal) {
      if (!settingsConfig?.externalFileAutoSave) return undefined;
    } else {
      if (!settingsConfig?.noteAutoSave) return undefined;
    }

    const timer = window.setTimeout(() => {
      void saveCurrentNote();
    }, 900);

    return () => window.clearTimeout(timer);
  }, [
    // content 与 title 用于在持续输入时不断重置防抖计时器
    content,
    title,
    isExternal,
    saveCurrentNote,
    saveState,
    selectedId,
    settingsConfig?.noteAutoSave,
    settingsConfig?.externalFileAutoSave,
  ]);

  const handleNewNote = async () => {
    setIsLoading(true);
    await saveCurrentNote();
    try {
      const note = await createNote({ title: "", content: "", category: activeCategory });
      replaceNoteMetadata(note);
      applyNote(note);
      // 切换到新笔记时重置预览区滚动位置
      if (previewScrollRef.current) {
        previewScrollRef.current.scrollTop = 0;
      }
    } catch (error) {
      showToast(getErrorMessage(error));
    } finally {
      setIsLoading(false);
    }
  };

  const handleOpenSettings = async () => {
    if (settingsOpen) {
      setSettingsOpen(false);
      return;
    }
    setSettingsOpen(true);
    setAboutOpen(false);
    if (settingsConfig) return;
    try {
      const config = await getConfig();
      setSettingsConfig(config);
      setSavedDataDir(config.dataDir);
      syncDefaultViewMode(config);
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handleMigrateDataDir = async () => {
    if (!settingsConfig) return;
    try {
      const dir = await chooseDataDirectory();
      if (!dir) return;
      // 后端会在所选目录下创建 floral 子目录存放数据；先告知用户，
      // 避免其在文件管理器打开所选目录看到"空文件夹"而误判数据丢失
      const confirmed = window.confirm(
        t("settings.dataDir.confirmSubdir", {
          dir,
          defaultValue: "数据将存放在「{{dir}}」下的 floral 子文件夹中，是否继续？",
        }),
      );
      if (!confirmed) return;
      const savedConfig = await migrateDataDir(dir);
      setSettingsConfig(savedConfig);
      setSavedDataDir(savedConfig.dataDir);
      const loadedNotes = await refreshNotes();
      if (loadedNotes[0]) {
        await loadNote(loadedNotes[0].id);
      } else {
        clearCurrentNote();
      }
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const settingsSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const persistSettings = useCallback(
    (nextConfig: AppConfig) => {
      if (settingsSaveTimer.current) {
        clearTimeout(settingsSaveTimer.current);
      }
      settingsSaveTimer.current = setTimeout(async () => {
        const previousDataDir = savedDataDir ?? nextConfig.dataDir;
        const normalizedConfig = {
          ...nextConfig,
          defaultViewMode: normalizeViewMode(nextConfig.defaultViewMode),
          tileColor: normalizeTileColor(nextConfig.tileColor),
        };
        try {
          const savedConfig = await saveConfig(normalizedConfig);
          setSettingsConfig(savedConfig);
          setSavedDataDir(savedConfig.dataDir);
          syncDefaultViewMode(savedConfig);

          if (savedConfig.dataDir !== previousDataDir) {
            const loadedNotes = await refreshNotes();
            if (loadedNotes[0]) {
              await loadNote(loadedNotes[0].id);
            } else {
              clearCurrentNote();
            }
          }
        } catch (error) {
          showToast(getErrorMessage(error));
        }
      }, 300);
    },
    [savedDataDir, refreshNotes, loadNote, clearCurrentNote, syncDefaultViewMode],
  );

  const handleSettingsChange = useCallback(
    (nextConfig: AppConfig) => {
      setSettingsConfig(nextConfig);
      void emit("config-changed", nextConfig);
      persistSettings(nextConfig);
    },
    [persistSettings],
  );

  // 字号缩放快捷键（Ctrl/Cmd 与 + / - / 0）：与设置面板滑块共用 handleSettingsChange，
  // 即同步配置、广播 config-changed 并防抖保存；编辑/预览/即时三处视图随 fontSize 联动
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const direction = getFontZoomDirection(event);
      // 录制全局快捷键时按下的组合键是在「录入快捷键」，不触发缩放
      if (!direction || isFontZoomEventTargetBlocked(event.target)) return;

      event.preventDefault();
      if (!settingsConfig) return;

      const currentSize = settingsConfig.fontSize ?? FONT_ZOOM_DEFAULT;
      const fontSize = nextFontSize(currentSize, direction);
      if (fontSize === currentSize) return;

      handleSettingsChange({ ...settingsConfig, fontSize });
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [handleSettingsChange, settingsConfig]);

  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  const handleOpenAbout = useCallback(() => {
    setAboutOpen((open) => {
      const nextOpen = !open;
      if (nextOpen) {
        setSettingsOpen(false);
        setAboutUpdateReminder((current) => dismissAboutUpdateReminderText(current));
      }
      return nextOpen;
    });
  }, []);

  const handleCloseAbout = useCallback(() => {
    setAboutOpen(false);
  }, []);

  const handleImportNote = async () => {
    try {
      const saved = await saveCurrentNote();
      if (!saved) return;

      const importedNotes = await importMarkdownNotes(activeCategory);
      if (importedNotes.length === 0) return;

      for (const note of importedNotes) {
        replaceNoteMetadata(note);
      }
      applyNote(importedNotes[importedNotes.length - 1]);
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handleSelectNote = async (id: string) => {
    if (id === selectedId) return;
    setDeleteConfirm(false);
    // 排队保存：等待可能在途的自动保存，并把尚未落盘的修改一并存掉
    await saveCurrentNote();

    setIsLoading(true);
    try {
      await loadNote(id);
    } catch (error) {
      showToast(getErrorMessage(error));
    } finally {
      setIsLoading(false);
    }
  };

  const handleSelectExternalFile = async (id: string) => {
    if (id === selectedId) return;
    setDeleteConfirm(false);
    await saveCurrentNote();

    const file = externalFiles.find((f) => f.id === id);
    if (!file) return;

    setIsLoading(true);
    const epoch = loadEpoch.bump();
    try {
      const [fileContent, mtime, timeResults] = await Promise.all([
        readExternalFile(file.filePath),
        getFileModifiedTime(file.filePath),
        getExternalFileTimes([file.filePath]).catch(() => [null]),
      ]);
      if (!loadEpoch.isCurrent(epoch)) return;
      // 读成功即清除「找不到」标记：文件回来了就自愈，并带上最新的排序时间
      setExternalFileStatus(id, { missing: false, times: timeResults[0] ?? null });
      selectedIdRef.current = id;
      titleValueRef.current = file.title;
      contentValueRef.current = fileContent;
      saveStateRef.current = "saved";
      setSelectedId(id);
      setTitle(file.title);
      setContent(fileContent);
      setSaveState("saved");
      setNoteTransitionKey((k) => k + 1);
      externalFileMtimeRef.current = mtime;
    } catch (error) {
      // 再探测一次区分原因：文件不在了标记并提示，文件在但读不了（编码、权限）提示原始错误。
      // 不跳过已标记的条目，否则文件恢复后点不开
      if (await isExternalFilePresent(file.filePath)) {
        showToast(getErrorMessage(error));
      } else {
        setExternalFileStatus(id, { missing: true });
        showToast(
          t("errors.externalFileNotFound", {
            path: file.filePath,
            defaultValue: "找不到文件：{{path}}",
          }),
        );
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleRemoveExternalFile = async (id: string) => {
    if (selectedId === id && saveState === "dirty") {
      const shouldSave = window.confirm(
        t("main.confirm.unsavedExternalFile", {
          title: title || t("common.untitledFile", { defaultValue: "未命名文件" }),
          defaultValue: "「{{title}}」有未保存的更改，是否保存到原文件？",
        }),
      );
      if (shouldSave) {
        const saved = await saveCurrentNote();
        if (!saved) return;
      }
    }
    setExternalFiles((current) => current.filter((f) => f.id !== id));
    if (selectedId === id) {
      clearCurrentNote();
    }
  };

  // 跳转到链接目标文件中的锚点：新笔记经 useDeferredValue 延迟渲染，
  // 用 rAF 轮询等待元素出现（上限约 1 秒），找不到锚点则静默放弃
  const scrollPreviewToAnchor = useCallback((anchor: string) => {
    let attempts = 0;
    const locate = () => {
      const element = document.getElementById(anchor);
      if (element) {
        element.scrollIntoView({ behavior: "smooth" });
        return;
      }
      if (attempts++ < 60) requestAnimationFrame(locate);
    };
    requestAnimationFrame(locate);
  }, []);

  // 打开链接指向的本地文本文件：非文本类型提示不支持；已打开过的复用原记录，
  // 避免因分隔符差异在列表里产生重复条目
  const openLinkedTextFile = useCallback(
    async (path: string, anchor: string | undefined) => {
      if (!isTextFilePath(path)) {
        showToast(
          t("errors.linkUnsupportedType", { defaultValue: "仅支持打开 Markdown 或文本文件" }),
        );
        return;
      }
      const existing = externalFilesRef.current.find((file) => isSamePath(file.filePath, path));
      const targetPath = existing?.filePath ?? path;
      if (isSamePath(targetPath, selectedIdRef.current ?? "")) {
        if (anchor) scrollPreviewToAnchor(anchor);
        return;
      }
      try {
        // 先探测存在性：文件不存在时给出本地化提示，而不是 readExternalFile 的裸 io 错误
        await getFileModifiedTime(targetPath);
      } catch {
        showToast(
          t("errors.linkTargetNotFound", {
            path: targetPath,
            defaultValue: "找不到链接的文件：{{path}}",
          }),
        );
        return;
      }
      await saveCurrentNote();
      await loadExternalFile(targetPath);
      if (anchor) scrollPreviewToAnchor(anchor);
    },
    [loadExternalFile, saveCurrentNote, scrollPreviewToAnchor, t],
  );

  // 预览里点击指向本地文件/笔记的链接：外部文件按所在目录解析相对路径；
  // 内部笔记存储文件名带 uuid 无法按路径互链，改按标题匹配目标笔记
  const handleOpenFileLink = useCallback(
    async (target: FileLinkTarget) => {
      if (!target.path) return;
      try {
        const currentExternal = externalFilesRef.current.find(
          (file) => file.id === selectedIdRef.current,
        );

        if (currentExternal) {
          const path = isAbsolutePath(target.path)
            ? target.path
            : joinLinkPath(parentDirectory(currentExternal.filePath), target.path);
          await openLinkedTextFile(path, target.anchor);
          return;
        }

        const matched = findNoteByLinkTitle(
          notesRef.current,
          target.path,
          selectedNoteRef.current?.category ?? "",
        );
        if (matched) {
          if (matched.id !== selectedIdRef.current) {
            await saveCurrentNote();
            await loadNote(matched.id);
          }
          if (target.anchor) scrollPreviewToAnchor(target.anchor);
          return;
        }

        // 内部笔记里写的绝对路径按外部文件打开
        if (isAbsolutePath(target.path)) {
          await openLinkedTextFile(target.path, target.anchor);
          return;
        }

        showToast(
          t("errors.linkNoteNotFound", {
            title: target.path,
            defaultValue: "找不到链接的笔记：{{title}}",
          }),
        );
      } catch (error) {
        showToast(getErrorMessage(error));
      }
    },
    [loadNote, openLinkedTextFile, saveCurrentNote, scrollPreviewToAnchor, t],
  );

  const handleDeleteNote = async (noteId = selectedId) => {
    if (!noteId) return;

    setDeleteConfirm(false);
    try {
      await deleteNote(noteId);
      const remaining = await refreshNotes();
      if (noteId === selectedId && remaining[0]) {
        await loadNote(remaining[0].id);
      } else if (noteId === selectedId) {
        clearCurrentNote();
      }
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  // 键盘唤出（Shift+F10 / ContextMenu 键）右键菜单时记下唤出它的条目，
  // Esc 关闭菜单后把焦点还回去，键盘操作不至于掉回页面顶部
  const noteMenuOpenerRef = useRef<HTMLElement | null>(null);

  const openNoteMenuAt = (
    x: number,
    y: number,
    target: ListItemRef,
    opener: HTMLElement | null,
  ) => {
    noteMenuOpenerRef.current = opener;
    setNoteMenuClosing(false);
    setHoveredId(target.id);
    setNoteMenu({
      x,
      y,
      target,
    });
  };

  const handleOpenNoteMenu = (event: MouseEvent<HTMLElement>, target: ListItemRef) => {
    event.preventDefault();
    event.stopPropagation();

    openNoteMenuAt(event.clientX, event.clientY, target, null);
  };

  // Esc 关闭笔记菜单：焦点回到唤出它的笔记项（该项已被删除 / 移走时不处理）
  const closeNoteMenuFromKeyboard = () => {
    const opener = noteMenuOpenerRef.current;
    noteMenuOpenerRef.current = null;
    if (opener?.isConnected) opener.focus();
    setNoteMenuClosing(true);
  };

  /* 侧栏排序菜单：按钮锚定弹出、三选一（menuitemradio）、Esc 关闭后焦点回按钮 */

  const sortMenuOpenerRef = useRef<HTMLElement | null>(null);

  const toggleSortMenu = (event: MouseEvent<HTMLElement>) => {
    if (sortMenu) {
      setSortMenuClosing(true);
      return;
    }
    sortMenuOpenerRef.current = event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    setSortMenuClosing(false);
    setSortMenu({ x: rect.left, y: rect.bottom + 4 });
  };

  const closeSortMenuFromKeyboard = () => {
    const opener = sortMenuOpenerRef.current;
    sortMenuOpenerRef.current = null;
    if (opener?.isConnected) opener.focus();
    setSortMenuClosing(true);
  };

  const sidebarSortOptions = useMemo(
    () =>
      [
        {
          mode: "updatedAt" as SidebarSortMode,
          label: t("main.sidebar.sortUpdatedAt", { defaultValue: "最近修改" }),
        },
        {
          mode: "createdAt" as SidebarSortMode,
          label: t("main.sidebar.sortCreatedAt", { defaultValue: "创建时间" }),
        },
        {
          mode: "title" as SidebarSortMode,
          label: t("main.sidebar.sortTitle", { defaultValue: "标题" }),
        },
      ] satisfies { mode: SidebarSortMode; label: string }[],
    [t],
  );

  // settingsConfig 还没就绪时先拉一次（做法同 handleOpenSettings），再写回 config
  const handleSidebarSortChange = async (mode: SidebarSortMode) => {
    setSortMenuClosing(true);
    let config = settingsConfig;
    if (!config) {
      try {
        config = await getConfig();
        setSettingsConfig(config);
        setSavedDataDir(config.dataDir);
        syncDefaultViewMode(config);
      } catch (error) {
        showToast(getErrorMessage(error));
        return;
      }
    }
    if (normalizeSidebarSort(config.sidebarSort) === mode) return;
    handleSettingsChange({ ...config, sidebarSort: mode });
  };

  // ↑/↓ 在可见笔记项间移动焦点（跨分类分组），Enter 打开笔记，Shift+F10 / ContextMenu 键唤出右键菜单
  const handleNoteKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, noteId: string) => {
    handleNoteItemKey(e, {
      openNote: () => void handleSelectNote(noteId),
      openNoteMenu: (anchor) => {
        const anchorPoint = getNoteMenuAnchor(anchor);
        openNoteMenuAt(anchorPoint.x, anchorPoint.y, { kind: "note", id: noteId }, anchor);
      },
    });
  };

  const handleExportNote = async (note: NoteMetadata) => {
    try {
      if (note.id === selectedId) {
        const saved = await saveCurrentNote();
        if (!saved) return;
      }

      await exportMarkdownNote({
        id: note.id,
        title: note.id === selectedId ? title : note.title,
      });
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handleNoteMenuAction = (action: NoteContextMenuAction | ExternalFileContextMenuAction) => {
    const target = noteMenuTarget;
    if (!target) return;

    // 外部文件的菜单：move 进「移动到分类」子面板，remove 关菜单并移除打开记录
    if (target.kind === "external") {
      if (action === "move") {
        setNoteMenuMode("move");
        return;
      }
      if (action === "remove") {
        setNoteMenuClosing(true);
        void handleRemoveExternalFile(target.id);
      }
      return;
    }

    const note = noteMenuNote;
    if (!note) return;

    if (action === "export") {
      setNoteMenuClosing(true);
      void handleExportNote(note);
      return;
    }

    if (action === "move") {
      setNoteMenuMode("move");
      return;
    }

    setNoteMenuClosing(true);
    void handleDeleteNote(note.id);
  };

  const handleMoveNote = async (noteId: string, targetCategory: string) => {
    setNoteMenuClosing(true);
    try {
      await moveNoteCategory(noteId, targetCategory);
      await refreshNotes();
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  // 归类外部文件：只改对应关系，不调后端，落盘交给现有的打开记录 effect
  const moveExternalFile = useCallback((id: string, category: string) => {
    setExternalFiles((current) => {
      const file = current.find((f) => f.id === id);
      if (!file || file.category === category) return current;
      return current.map((f) => (f.id === id ? { ...f, category } : f));
    });
  }, []);

  // 「移动到分类」子面板的选择：按目标类型分给外部文件或笔记。
  // 对外部文件来说，「未分类」就是回到顶层「外部文件」区
  const handleMenuMove = (category: string) => {
    const target = noteMenuTarget;
    if (!target) return;
    if (target.kind === "external") {
      moveExternalFile(target.id, category);
      setNoteMenuClosing(true);
      return;
    }
    void handleMoveNote(target.id, category);
  };

  const getDragLabel = (item: ListItemRef): string => {
    if (item.kind === "external") {
      const file = externalFilesRef.current.find((f) => f.id === item.id);
      return file?.title ?? item.id;
    }
    const note = notesRef.current.find((n) => n.id === item.id);
    return note ? getDisplayTitle(note, t) : item.id;
  };

  const handleListDrop = useCallback(
    (item: ListItemRef, zone: ListDropZone) => {
      // 「外部文件」区只接外部文件（拖回来就是取消归类），笔记拖上去不做任何事
      if (zone.kind === "externalRoot") {
        if (item.kind === "external") moveExternalFile(item.id, "");
        return;
      }
      const category = dropZoneCategory(zone);
      if (item.kind === "external") {
        moveExternalFile(item.id, category);
        return;
      }
      void handleMoveNote(item.id, category);
    },
    [moveExternalFile, handleMoveNote],
  );

  const { listHandlers, dragItem, dragLabel, overZone, ghostRef } = useListDrag({
    onDrop: handleListDrop,
    getLabel: getDragLabel,
  });

  // 三处现有的高亮条件读的 dragOverCategory：分类落点给分类名，未分类区给 ""，其余为 null
  const dragOverCategory = !overZone
    ? null
    : overZone.kind === "category"
      ? overZone.category
      : overZone.kind === "uncategorized"
        ? ""
        : null;
  // 「外部文件」区只在拖的是外部文件时高亮，和 dragOverCategory 不同时成立
  const dragOverExternalRoot = dragItem?.kind === "external" && overZone?.kind === "externalRoot";

  // 外部文件条目在两处复用：顶层「外部文件」区与分类体内。
  // variant 区分两种尺寸：顶层 rounded-xl，分类内和分类里的笔记对齐。
  // key 带类型前缀：混排后与笔记的 UUID id 同一个列表，避免路径撞 key
  const renderExternalFileItem = (file: ExternalFile, variant: "root" | "category") => {
    const isSelected = file.id === selectedId;
    const isHovered = file.id === hoveredId;
    const isMissing = Boolean(file.missing);
    const inCategory = variant === "category";

    return (
      <button
        key={`file:${file.id}`}
        data-external-file="true"
        data-external-file-missing={isMissing ? "true" : undefined}
        data-drag-kind="external"
        data-drag-id={file.id}
        onClick={() => void handleSelectExternalFile(file.id)}
        onContextMenu={(event) => handleOpenNoteMenu(event, { kind: "external", id: file.id })}
        onMouseEnter={() => setHoveredId(file.id)}
        onMouseLeave={() => setHoveredId(null)}
        className={`w-full text-left transition-all duration-[600ms] cursor-pointer group relative select-none ${
          inCategory ? "rounded-lg mx-1 px-2.5 py-2" : "rounded-xl px-3 py-2.5"
        } ${isSelected ? "bg-bamboo-mist/70" : isHovered ? "bg-paper-warm/70" : "bg-transparent"}`}
        style={inCategory ? { width: "calc(100% - 8px)" } : undefined}
      >
        <div
          className={`absolute left-0 top-1/2 -translate-y-1/2 w-[3px] rounded-r-full bg-bamboo/60 transition-all duration-[600ms] ${
            isSelected ? "h-5 opacity-100" : "h-0 opacity-0"
          }`}
        />

        <div className="flex items-baseline justify-between mb-0.5">
          <span
            className={`text-[13px] font-display font-medium truncate pr-2 transition-colors flex items-center gap-1.5 ${
              isSelected ? "text-bamboo" : "text-ink-soft"
            } ${isMissing ? "opacity-50" : ""}`}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="shrink-0 opacity-60"
            >
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
            </svg>
            {file.title}
            {isMissing && (
              <span className="shrink-0 text-[10px] leading-none px-1.5 py-0.5 rounded-full border border-paper-deep/60 text-ink-ghost font-body">
                {t("main.externalFiles.missing", { defaultValue: "找不到" })}
              </span>
            )}
          </span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleRemoveExternalFile(file.id);
            }}
            className="opacity-0 group-hover:opacity-100 text-ink-ghost hover:text-red-400 transition-all p-0.5"
            title={t("main.externalFiles.remove", {
              defaultValue: "从列表移除",
            })}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <p className="text-[11px] text-ink-ghost leading-relaxed line-clamp-2 group-hover:text-ink-faint transition-colors pl-[18px]">
          {file.filePath}
        </p>
      </button>
    );
  };

  // 笔记条目在两处复用（未分类区与分类体内），与 renderExternalFileItem 同一套 variant 尺寸规则：
  // 顶层 rounded-xl，分类内 rounded-lg mx-1
  const renderNoteItem = (note: NoteMetadata, variant: "root" | "category") => {
    const isSelected = note.id === selectedId;
    const isHovered = note.id === hoveredId;
    const inCategory = variant === "category";

    return (
      <div
        key={`note:${note.id}`}
        tabIndex={0}
        data-note-item="true"
        data-drag-kind="note"
        data-drag-id={note.id}
        onClick={() => void handleSelectNote(note.id)}
        onKeyDown={(e) => handleNoteKeyDown(e, note.id)}
        onContextMenu={(event) => handleOpenNoteMenu(event, { kind: "note", id: note.id })}
        onMouseEnter={() => setHoveredId(note.id)}
        onMouseLeave={() => setHoveredId(null)}
        className={`w-full text-left transition-colors duration-[600ms] cursor-pointer group relative select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bamboo/50 ${
          inCategory ? "rounded-lg mx-1 px-2.5 py-2" : "rounded-xl px-3 py-2.5"
        } ${isSelected ? "bg-bamboo-mist/70" : isHovered ? "bg-paper-warm/70" : "bg-transparent"}`}
        style={inCategory ? { width: "calc(100% - 8px)" } : undefined}
      >
        <div
          className={`absolute left-0 top-1/2 -translate-y-1/2 w-[3px] rounded-r-full bg-bamboo/60 transition-all duration-[600ms] ${
            isSelected ? "h-5 opacity-100" : "h-0 opacity-0"
          }`}
        />
        <div className="flex items-baseline justify-between mb-0.5">
          <span
            className={`text-[13px] font-display font-medium truncate pr-2 transition-colors ${
              isSelected ? "text-bamboo" : "text-ink-soft"
            }`}
          >
            {getDisplayTitle(note, t)}
          </span>
          <span className="text-[10px] text-ink-ghost font-mono tabular-nums shrink-0">
            {formatShortDate(note.updatedAt)}
          </span>
        </div>
        <p className="text-[11px] text-ink-ghost leading-relaxed line-clamp-2 group-hover:text-ink-faint transition-colors">
          {note.preview || t("common.blankNote", { defaultValue: "空白笔记" })}
        </p>
        <div className="flex items-center gap-2 mt-1">
          <span className="text-[10px] text-ink-ghost/60 font-mono tabular-nums">
            {formatTime(note.updatedAt)}
          </span>
          <span className="text-[10px] text-ink-ghost/40">·</span>
          <span className="text-[10px] text-ink-ghost/60 font-mono tabular-nums">
            {t("common.wordCount", {
              count: note.wordCount,
              defaultValue: "{{count}} 字",
            })}
          </span>
        </div>
      </div>
    );
  };

  // 混排列表的条目分发：按 kind 落到两个 render 函数
  const renderSidebarItem = (item: SidebarListItem, variant: "root" | "category") =>
    item.kind === "note"
      ? renderNoteItem(item.note, variant)
      : renderExternalFileItem(item.file, variant);

  const handleCreateCategory = async () => {
    const name = categoryInputValue.trim();
    if (!name) {
      setShowCategoryInput(false);
      return;
    }
    try {
      await createCategory(name);
      setCategories((prev) => [...prev, name].sort());
      setShowCategoryInput(false);
      setCategoryInputValue("");
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handleRenameCategory = async (oldName: string) => {
    const newName = renameCategoryValue.trim();
    if (!newName || newName === oldName) {
      setRenamingCategory(null);
      return;
    }

    try {
      await renameCategory(oldName, newName);
      // 后端改名只管笔记：外部文件的归类跟着改成新名字，落盘交给打开记录 effect
      setExternalFiles((current) =>
        current.some((f) => f.category === oldName)
          ? current.map((f) => (f.category === oldName ? { ...f, category: newName } : f))
          : current,
      );
      await refreshNotes();
      setRenamingCategory(null);
      setRenameCategoryValue("");
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handleDeleteCategory = async (name: string) => {
    try {
      await deleteCategory(name);
      // 后端删除分类时把笔记移回未分类：外部文件的归类同样清空，回到「外部文件」区
      setExternalFiles((current) =>
        current.some((f) => f.category === name)
          ? current.map((f) => (f.category === name ? { ...f, category: "" } : f))
          : current,
      );
      await refreshNotes();
      if (activeCategory === name) {
        setActiveCategory("");
      }
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const toggleCategoryCollapse = (category: string) => {
    setCollapsedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  };

  const markDirty = () => {
    if (!selectedId) return;
    saveStateRef.current = "dirty";
    setSaveState("dirty");
  };

  const ensureNoteSaved = useCallback(async (): Promise<string | null> => {
    if (selectedId) return selectedId;
    try {
      const note = await createNote({ title, content, category: activeCategory });
      replaceNoteMetadata(note);
      applyNote(note);
      return note.id;
    } catch {
      return null;
    }
  }, [selectedId, title, content, activeCategory, replaceNoteMetadata, applyNote]);

  const {
    handlePaste: imagePasteHandler,
    handleDrop: imageDropHandler,
    handleDragOver: imageDragOverHandler,
  } = useImagePaste({
    noteId: selectedId,
    textareaRef: contentRef,
    setContent,
    markDirty,
    onEnsureNoteSaved: ensureNoteSaved,
    disabled: isExternal,
    onError: showToast,
    t,
  });

  // 工具栏「插入图片」：把选中的文件存进当前笔记的图片目录，再在光标处插入 ![](...)。
  // 即时视图（CodeMirror 已挂载）整篇替换写入 CM，onChange 负责 setContent + markDirty；
  // 编辑/分栏走 textarea 的 insertTextAtCursor，保留浏览器的撤销栈
  const handleInsertLocalImage = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // 先清空 value：取消选择时不会留下任何内容，重选同一文件也能再次触发 change
    event.target.value = "";
    if (!file || isExternal) return;

    try {
      const ext = imageExtensionFromFile(file);
      if (!ext) {
        showToast(t("errors.unsupportedImageFormat", { defaultValue: "不支持的图片格式" }));
        return;
      }
      if (file.size > MAX_IMAGE_SIZE) {
        showToast(t("errors.imageTooLarge", { defaultValue: "图片文件过大（上限 20 MB）" }));
        return;
      }

      const resolvedId = selectedId ?? (await ensureNoteSaved());
      if (!resolvedId) return;

      const buffer = await file.arrayBuffer();
      const relativePath = await saveImage(resolvedId, new Uint8Array(buffer), ext);
      const markdown = markdownImageText(relativePath);

      const view = liveEditorRef.current?.view;
      if (view) {
        const { from, to } = view.state.selection.main;
        const next = insertMarkdownAtSelection(view.state.doc.toString(), from, to, markdown);
        view.focus();
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: next.value },
          selection: { anchor: next.cursor },
          scrollIntoView: true,
        });
        return;
      }

      const textarea = contentRef.current;
      if (!textarea) return;
      insertTextAtCursor(textarea, setContent, markdown);
      markDirty();
      // 文件对话框关掉后焦点未必已经回到编辑器，下一帧再聚焦一次
      requestAnimationFrame(() => textarea.focus());
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handleCleanUnusedImages = async () => {
    if (!selectedId || isExternal) return;
    try {
      const removed = await cleanUnusedImages(selectedId, content);
      if (removed.length > 0) {
        showToast(
          t("main.images.cleaned", {
            count: removed.length,
            defaultValue: "已清理 {{count}} 张图片",
          }),
          "info",
        );
      } else {
        showToast(t("main.images.cleanedNone", { defaultValue: "没有需要清理的图片" }), "info");
      }
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handleUndo = () => {
    if (!selectedId) return;
    const textarea = contentRef.current;
    if (runEditorCommand(textarea, "undo")) {
      setContent(textarea?.value ?? content);
      markDirty();
    }
  };

  const handleRedo = () => {
    if (!selectedId) return;
    const textarea = contentRef.current;
    if (runEditorCommand(textarea, "redo")) {
      setContent(textarea?.value ?? content);
      markDirty();
    }
  };

  const handleOpenNotepad = async () => {
    try {
      await openNotepadWindow();
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    void isCurrentWindowMaximized().then(setIsMaximized);
    const unlisten = getCurrentWindow().onResized(() => {
      void isCurrentWindowMaximized().then(setIsMaximized);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (!isResizingSidebar) return;

    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    const onMouseMove = (e: globalThis.MouseEvent) => {
      const newWidth = Math.min(Math.max(e.clientX, 180), 500);
      setSidebarWidth(newWidth);
    };
    const onMouseUp = () => setIsResizingSidebar(false);

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [isResizingSidebar]);

  useEffect(() => {
    if (!isResizingSplit) return;

    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    const onMouseMove = (e: globalThis.MouseEvent) => {
      const container = splitContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const ratio = (e.clientX - rect.left) / rect.width;
      setSplitRatio(Math.min(Math.max(ratio, 0.2), 0.8));
    };
    const onMouseUp = () => setIsResizingSplit(false);

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [isResizingSplit]);

  const cancelScrollMeasurement = useCallback(() => {
    if (measureDebounceRef.current) clearTimeout(measureDebounceRef.current);
    cancelAnimationFrame(measureRafRef.current);
    measureControllerRef.current?.abort();
  }, []);

  const cancelScheduledScrollSync = useCallback(() => {
    cancelAnimationFrame(scrollSyncRafRef.current);
    cancelAnimationFrame(scrollReleaseRafRef.current);
    scrollSyncRafRef.current = 0;
    scrollReleaseRafRef.current = 0;
    scrollSource.current = null;
  }, []);

  const scrollSyncEnabled = settingsConfig?.splitScrollSync ?? true;

  const scheduleScrollMeasurement = useCallback(
    (delayMs: number) => {
      if (viewMode !== "split" || !scrollSyncEnabled) return;
      if (!contentRef.current || !previewScrollRef.current) return;

      // 布局和测量稳定前先清空旧偏移量
      scrollMaps.current = null;
      cancelScrollMeasurement();

      const controller = new AbortController();
      measureControllerRef.current = controller;

      const measure = async () => {
        const textarea = contentRef.current;
        const preview = previewScrollRef.current;
        if (!textarea || !preview) return;

        const editorOffsets = await measureBlockOffsets(content, textarea, controller.signal);
        if (controller.signal.aborted) return;

        tagPreviewBlocks(preview);
        const previewOffsets = measurePreviewBlockOffsets(preview);
        const editorMaxScroll = Math.max(0, textarea.scrollHeight - textarea.clientHeight);
        const previewMaxScroll = Math.max(0, preview.scrollHeight - preview.clientHeight);
        scrollMaps.current = {
          editorToPreview: createScrollSyncMap(
            editorOffsets,
            previewOffsets,
            editorMaxScroll,
            previewMaxScroll,
          ),
          previewToEditor: createScrollSyncMap(
            previewOffsets,
            editorOffsets,
            previewMaxScroll,
            editorMaxScroll,
          ),
        };
      };

      const runAfterLayout = () => {
        measureRafRef.current = requestAnimationFrame(() => {
          void measure();
        });
      };

      if (delayMs > 0) {
        measureDebounceRef.current = setTimeout(runAfterLayout, delayMs);
      } else {
        runAfterLayout();
      }
    },
    [cancelScrollMeasurement, content, scrollSyncEnabled, viewMode],
  );

  // 切换笔记时通过 rAF 测量（不阻塞首帧渲染），编辑时 debounce 避免频繁重排
  useEffect(() => {
    if (viewMode !== "split" || !scrollSyncEnabled) {
      scrollMaps.current = null;
      cancelScrollMeasurement();
      cancelScheduledScrollSync();
      return;
    }

    const isNoteSwitch = prevSelectedIdRef.current !== selectedId;
    prevSelectedIdRef.current = selectedId;
    scheduleScrollMeasurement(isNoteSwitch ? 0 : 250);

    return () => {
      cancelScrollMeasurement();
    };
  }, [
    cancelScrollMeasurement,
    cancelScheduledScrollSync,
    content,
    scrollSyncEnabled,
    scheduleScrollMeasurement,
    selectedId,
    settingsConfig?.fontSize,
    settingsConfig?.renderHtmlMarkdown,
    splitRatio,
    viewMode,
  ]);

  useEffect(() => {
    if (viewMode !== "split") return;

    const observedElements: Element[] = [];
    if (splitContainerRef.current) observedElements.push(splitContainerRef.current);
    if (contentRef.current) observedElements.push(contentRef.current);
    if (previewScrollRef.current) observedElements.push(previewScrollRef.current);
    const previewContent = previewScrollRef.current?.querySelector<HTMLElement>(".font-body");
    if (previewContent) observedElements.push(previewContent);

    if (typeof ResizeObserver === "undefined") {
      const handleResize = () => scheduleScrollMeasurement(120);
      window.addEventListener("resize", handleResize);
      return () => window.removeEventListener("resize", handleResize);
    }

    if (observedElements.length === 0) return;

    const observer = new ResizeObserver(() => {
      scheduleScrollMeasurement(120);
    });
    observedElements.forEach((element) => observer.observe(element));

    return () => observer.disconnect();
  }, [scheduleScrollMeasurement, viewMode]);

  // Reset preview scroll on note switch
  useEffect(() => {
    if (previewScrollRef.current) {
      previewScrollRef.current.scrollTop = 0;
    }
  }, [selectedId]);

  const releaseScrollSourceAfterPaint = useCallback((source: "editor" | "preview") => {
    cancelAnimationFrame(scrollReleaseRafRef.current);
    scrollReleaseRafRef.current = requestAnimationFrame(() => {
      scrollReleaseRafRef.current = requestAnimationFrame(() => {
        if (scrollSource.current === source) scrollSource.current = null;
        scrollReleaseRafRef.current = 0;
      });
    });
  }, []);

  const scheduleSyncedScroll = useCallback(
    (source: "editor" | "preview") => {
      if (scrollSyncRafRef.current) return;
      scrollSyncRafRef.current = requestAnimationFrame(() => {
        scrollSyncRafRef.current = 0;
        const textarea = contentRef.current;
        const preview = previewScrollRef.current;
        const maps = scrollMaps.current;
        if (!textarea || !preview || !maps || scrollSource.current !== source) return;

        if (source === "editor") {
          preview.scrollTop = interpolateScrollOffset(maps.editorToPreview, textarea.scrollTop);
        } else {
          textarea.scrollTop = interpolateScrollOffset(maps.previewToEditor, preview.scrollTop);
        }
        releaseScrollSourceAfterPaint(source);
      });
    },
    [releaseScrollSourceAfterPaint],
  );

  const handleEditorScroll = useCallback(() => {
    if (viewMode !== "split" || !scrollSyncEnabled || !scrollMaps.current) return;
    if (scrollSource.current === "preview") return;

    scrollSource.current = "editor";
    cancelAnimationFrame(scrollReleaseRafRef.current);
    scrollReleaseRafRef.current = 0;
    scheduleSyncedScroll("editor");
  }, [scheduleSyncedScroll, scrollSyncEnabled, viewMode]);

  const handlePreviewScroll = useCallback(() => {
    if (viewMode !== "split" || !scrollSyncEnabled || !scrollMaps.current) return;
    if (scrollSource.current === "editor") return;

    scrollSource.current = "preview";
    cancelAnimationFrame(scrollReleaseRafRef.current);
    scrollReleaseRafRef.current = 0;
    scheduleSyncedScroll("preview");
  }, [scheduleSyncedScroll, scrollSyncEnabled, viewMode]);

  useEffect(() => cancelScheduledScrollSync, [cancelScheduledScrollSync]);

  const handlePinEntry = async () => {
    if (!selectedId) return;
    const isPinned = pinnedTileIds.has(selectedId);
    if (!isPinned) {
      await saveCurrentNote();
    }
    try {
      const pinned = await toggleTileWindow(selectedId);
      setPinnedTileIds((previous) => {
        return syncPinnedTileIds(previous, selectedId, pinned);
      });
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const selectedTilePinned = selectedId ? pinnedTileIds.has(selectedId) : false;

  const toggleMaximize = () => {
    void toggleMaximizeCurrentWindow().then(() => isCurrentWindowMaximized().then(setIsMaximized));
  };

  const handleTitleBarMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    if (event.button !== 0) return;
    if (event.detail === 2) {
      toggleMaximize();
      return;
    }
    void startCurrentWindowDrag().catch(() => undefined);
  };

  const handleMinimize = () => {
    void minimizeCurrentWindow();
  };

  const handleMaximize = () => {
    toggleMaximize();
  };

  const handleClose = () => {
    void closeCurrentWindow();
  };
  const aboutButtonLabel = t("settings.update.title", { defaultValue: "更新" });
  const aboutButtonExpanded = aboutUpdateReminder.showText;
  const aboutButtonTitle = aboutUpdateReminder.hasPendingUpdate
    ? aboutButtonLabel
    : t("main.window.about", { defaultValue: "关于" });

  return (
    <div className="w-full h-screen flex flex-col">
      <div className="relative noise-bg bg-cloud overflow-hidden flex flex-col flex-1">
        <BackgroundLayer config={settingsConfig} />
        <div
          className={`relative z-10 flex items-center justify-between h-11 bg-paper/55 backdrop-blur-[1px] border-b border-paper-deep/30 shrink-0 select-none cursor-default ${
            isMacOS ? "pl-20 pr-5" : "pl-5 pr-0"
          }`}
          onMouseDown={handleTitleBarMouseDown}
        >
          <div className="flex items-center gap-3 min-w-0">
            <span className="text-[15px] font-serif font-medium text-ink-soft tracking-wide leading-none">
              花笺
            </span>
            <span className="text-[11px] text-ink-ghost font-body leading-none translate-y-px">
              —
            </span>
            <span className="text-[11px] text-ink-faint font-body truncate max-w-[240px] leading-none translate-y-px">
              {title ||
                selectedNote?.preview ||
                t("common.untitledNote", { defaultValue: "无标题笔记" })}
            </span>
          </div>
          <div className="flex items-center">
            <button
              onClick={() => void handleOpenNotepad()}
              className="w-10 h-11 flex items-center justify-center text-ink-ghost hover:text-bamboo hover:bg-bamboo-mist/50 transition-all cursor-pointer"
              title={t("main.window.quickNotepad", { defaultValue: "快捷便签" })}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M4 4h16v14H7l-3 3V4z" />
                <path d="M8 9h8M8 13h5" />
              </svg>
            </button>
            <button
              onClick={() => void handleOpenSettings()}
              className="w-10 h-11 flex items-center justify-center text-ink-ghost hover:text-ink-faint hover:bg-paper-warm transition-all cursor-pointer"
              title={t("main.window.settings", { defaultValue: "设置" })}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
            <button
              onClick={handleOpenAbout}
              className={`h-11 flex items-center justify-center overflow-hidden text-ink-ghost hover:text-ink-faint hover:bg-paper-warm transition-[width,padding,gap,background-color,color] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
                aboutButtonExpanded ? "w-[72px] gap-1.5 px-3" : "w-10 gap-0 px-0"
              }`}
              title={aboutButtonTitle}
              aria-label={aboutButtonTitle}
            >
              {aboutUpdateReminder.hasPendingUpdate ? (
                <svg
                  data-testid="main-about-update-icon"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 16V8" />
                  <path d="m8.5 11.5 3.5-3.5 3.5 3.5" />
                </svg>
              ) : (
                <svg
                  data-testid="main-about-info-icon"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="10" />
                  <path d="M12 16v-4" />
                  <path d="M12 8h.01" />
                </svg>
              )}
              {aboutUpdateReminder.hasPendingUpdate ? (
                <span
                  data-testid="main-about-update-label"
                  className={`overflow-hidden whitespace-nowrap text-[11px] font-body leading-none transition-[max-width,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                    aboutButtonExpanded
                      ? "max-w-[24px] translate-x-0 opacity-100"
                      : "max-w-0 translate-x-1 opacity-0"
                  }`}
                >
                  {aboutButtonLabel}
                </span>
              ) : null}
            </button>

            {!isMacOS && (
              <>
                <div className="w-px h-4 bg-paper-deep/30 mx-0.5" />

                <button
                  onClick={handleMinimize}
                  className="w-11 h-11 flex items-center justify-center text-ink-ghost hover:text-ink-soft hover:bg-paper-warm transition-all cursor-pointer"
                  title={t("main.window.minimize", { defaultValue: "最小化" })}
                >
                  <svg width="12" height="12" viewBox="0 0 12 12">
                    <rect x="1" y="5.5" width="10" height="1" fill="currentColor" rx="0.5" />
                  </svg>
                </button>
                <button
                  onClick={handleMaximize}
                  className="w-11 h-11 flex items-center justify-center text-ink-ghost hover:text-ink-soft hover:bg-paper-warm transition-all cursor-pointer"
                  title={
                    isMaximized
                      ? t("main.window.restore", { defaultValue: "还原" })
                      : t("main.window.maximize", { defaultValue: "最大化" })
                  }
                >
                  {isMaximized ? (
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.2"
                    >
                      <rect x="3" y="3" width="7" height="7" rx="1" />
                      <path d="M3 5H2V2a1 1 0 0 1 1-1h5v1" />
                    </svg>
                  ) : (
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.2"
                    >
                      <rect x="1.5" y="1.5" width="9" height="9" rx="1.5" />
                    </svg>
                  )}
                </button>
                <button
                  onClick={handleClose}
                  className="w-11 h-11 flex items-center justify-center text-ink-ghost hover:text-red-500 hover:bg-danger-bg transition-all cursor-pointer"
                  title={t("main.window.close", { defaultValue: "关闭" })}
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  >
                    <path d="M2 2l8 8M10 2l-8 8" />
                  </svg>
                </button>
              </>
            )}
          </div>
        </div>

        <div className="relative z-10 flex flex-1 min-h-0">
          <div
            className="border-r border-paper-deep/30 bg-paper/40 shrink-0 overflow-hidden transition-[width] duration-[600ms]"
            style={{ width: sidebarCollapsed ? 0 : sidebarWidth }}
          >
            <div className="flex flex-col h-full" style={{ width: `${sidebarWidth}px` }}>
              <div className="px-3 pt-3 pb-2 shrink-0">
                <div className="flex items-center gap-2 px-2.5 h-8 rounded-lg bg-paper-warm/80 border border-paper-deep/40 focus-within:border-bamboo/30 focus-within:bg-cloud transition-all">
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    className="text-ink-ghost shrink-0"
                  >
                    <circle cx="11" cy="11" r="8" />
                    <path d="m21 21-4.35-4.35" />
                  </svg>
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    placeholder={t("main.sidebar.searchPlaceholder", { defaultValue: "搜索笔记…" })}
                    className="flex-1 text-[12px] font-body text-ink placeholder:text-ink-ghost/60 bg-transparent"
                  />
                  {searchQuery && (
                    <button
                      onClick={() => setSearchQuery("")}
                      className="text-ink-ghost hover:text-ink-faint transition-colors cursor-pointer"
                      title={t("main.sidebar.clearSearch", { defaultValue: "清空搜索" })}
                    >
                      <svg
                        width="10"
                        height="10"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                      >
                        <path d="M18 6L6 18M6 6l12 12" />
                      </svg>
                    </button>
                  )}
                </div>
              </div>

              <div className="px-3 pb-2 shrink-0 space-y-1">
                <button
                  onClick={handleNewNote}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12px] font-body text-bamboo hover:bg-bamboo-mist/60 transition-all cursor-pointer group"
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    className="group-hover:rotate-90 transition-transform duration-200"
                  >
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                  <span>{t("main.sidebar.newNote", { defaultValue: "新建笔记" })}</span>
                </button>
                <button
                  onClick={() => void handleImportNote()}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12px] font-body text-ink-faint hover:text-bamboo hover:bg-bamboo-mist/50 transition-all cursor-pointer group"
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 3v12" />
                    <path d="m7 10 5 5 5-5" />
                    <path d="M5 21h14" />
                  </svg>
                  <span>{t("main.sidebar.importMarkdown", { defaultValue: "导入 Markdown" })}</span>
                </button>
              </div>

              <div className="flex items-center justify-between px-5 pb-1.5 shrink-0">
                <span className="text-[10px] text-ink-ghost font-mono tracking-wider uppercase">
                  {t("common.noteCount", {
                    count: filteredNotes.length,
                    defaultValue: "{{count}} 篇笔记",
                  })}
                  {externalFiles.length > 0
                    ? ` · ${t("common.externalFileCount", {
                        count: externalFiles.length,
                        defaultValue: "{{count}} 个外部文件",
                      })}`
                    : ""}
                </span>
                <span className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      // 按钮自身不冒泡给 document mousedown：点按钮时菜单不先被关掉
                      e.stopPropagation();
                    }}
                    onClick={toggleSortMenu}
                    aria-haspopup="menu"
                    aria-expanded={sortMenu !== null && !sortMenuClosing}
                    title={t("main.sidebar.sort", { defaultValue: "排序" })}
                    className="text-[10px] text-ink-ghost hover:text-bamboo transition-colors cursor-pointer"
                  >
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="m21 16-4 4-4-4" />
                      <path d="M17 20V4" />
                      <path d="m3 8 4-4 4 4" />
                      <path d="M7 4v16" />
                    </svg>
                  </button>
                  <button
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      if (showCategoryInput && categoryInputValue.trim()) {
                        void handleCreateCategory();
                        return;
                      }
                      setShowCategoryInput(true);
                    }}
                    className="text-[10px] text-ink-ghost hover:text-bamboo transition-colors cursor-pointer"
                    title={t("main.category.new", { defaultValue: "新建分类" })}
                  >
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                    >
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                  </button>
                </span>
              </div>

              {showCategoryInput && (
                <div className="px-3 pb-2 shrink-0">
                  <input
                    type="text"
                    autoFocus
                    value={categoryInputValue}
                    onChange={(e) => setCategoryInputValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleCreateCategory();
                      if (e.key === "Escape") {
                        setShowCategoryInput(false);
                        setCategoryInputValue("");
                      }
                    }}
                    onBlur={() => void handleCreateCategory()}
                    placeholder={t("main.category.placeholder", { defaultValue: "输入分类名…" })}
                    className="w-full px-2.5 h-7 rounded-lg text-[12px] font-body text-ink bg-paper-warm/80 border border-paper-deep/40 focus:border-bamboo/30 placeholder:text-ink-ghost/60"
                  />
                </div>
              )}

              <div
                className="flex-1 overflow-y-auto px-2 pb-2"
                data-note-list="true"
                {...listHandlers}
              >
                <div className="space-y-0.5">
                  {externalFiles.length > 0 && (
                    // 表头和条目都算落点：拖回这里就是取消归类。全部归类之后只剩表头，留着当落点
                    <div className="space-y-0.5" data-drop-zone="external-root">
                      <div
                        className={`px-3 py-1.5 text-[10px] text-ink-ghost/50 font-mono tracking-wider uppercase transition-all duration-200 ${
                          dragOverExternalRoot
                            ? "bg-bamboo/15 border border-bamboo/40 ring-1 ring-bamboo/20"
                            : ""
                        }`}
                      >
                        {t("main.externalFiles.title", { defaultValue: "外部文件" })}
                      </div>
                      {sidebarLists.externalRoot.map((item) => renderSidebarItem(item, "root"))}
                    </div>
                  )}

                  {categoryGroups.map((group: CategoryGroup) => {
                    if (!group.category) {
                      return (
                        <div
                          key="__uncategorized__"
                          data-drop-zone="uncategorized"
                          className={`rounded-lg transition-all duration-200 ${
                            dragOverCategory === "" ? "bg-bamboo/10 ring-1 ring-bamboo/20" : ""
                          }`}
                        >
                          {sidebarLists.uncategorized.map((item) =>
                            renderSidebarItem(item, "root"),
                          )}
                        </div>
                      );
                    }

                    const isCollapsed = collapsedCategories.has(group.category);
                    // 混排后的分类内容（笔记 + 外部文件按同一比较器排序）；
                    // 头部数量与「空文件夹」占位都把外部文件算进去
                    const groupItems = sidebarLists.byCategory.get(group.category) ?? [];

                    return (
                      // 落点标记放在分组外层：一个属性同时覆盖分类头和分类体（含收起时的头部）
                      <div
                        key={group.category}
                        className="px-2 mb-0.5"
                        data-drop-zone="category"
                        data-drop-category={group.category}
                      >
                        <div
                          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg group/cat cursor-pointer select-none transition-all duration-200 ${
                            dragOverCategory === group.category
                              ? "bg-bamboo/15 border border-bamboo/40 ring-1 ring-bamboo/20"
                              : isCollapsed
                                ? "bg-transparent border border-bamboo/15"
                                : "bg-bamboo/8 border border-bamboo/15 rounded-b-none"
                          }`}
                          onClick={() => toggleCategoryCollapse(group.category)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setCategoryMenu({
                              x: e.clientX,
                              y: e.clientY,
                              category: group.category,
                            });
                            setCategoryMenuClosing(false);
                            setCategoryMenuConfirmDelete(false);
                          }}
                        >
                          <svg
                            width="10"
                            height="10"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className={`text-bamboo/50 shrink-0 transition-transform duration-200 ${isCollapsed ? "" : "rotate-90"}`}
                          >
                            <polyline points="9 18 15 12 9 6" />
                          </svg>
                          <svg
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="text-bamboo/50 shrink-0"
                          >
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                          </svg>
                          {renamingCategory === group.category ? (
                            <input
                              type="text"
                              autoFocus
                              value={renameCategoryValue}
                              onChange={(e) => setRenameCategoryValue(e.target.value)}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === "Enter") void handleRenameCategory(group.category);
                                if (e.key === "Escape") setRenamingCategory(null);
                              }}
                              onBlur={() => void handleRenameCategory(group.category)}
                              onClick={(e) => e.stopPropagation()}
                              className="flex-1 min-w-0 px-1 text-[10px] font-mono text-ink bg-paper-warm/80 border border-bamboo/30 rounded"
                            />
                          ) : (
                            <span className="text-[11px] text-bamboo/70 font-medium truncate">
                              {group.category}
                            </span>
                          )}
                          <span className="text-[9px] text-bamboo/40 font-mono ml-auto shrink-0">
                            {groupItems.length}
                          </span>
                        </div>

                        <div
                          className={`category-body ${isCollapsed ? "" : "expanded"}`}
                          // 收起时笔记项仍在 DOM 里：inert 让它们退出 Tab 顺序与无障碍树，
                          // data 属性供 ↑/↓ 导航跳过
                          inert={isCollapsed}
                          data-category-collapsed={isCollapsed ? "true" : undefined}
                        >
                          <div className="category-body-inner bg-bamboo/[0.03] border border-t-0 border-bamboo/10 rounded-b-lg pb-1 pt-1">
                            {groupItems.map((item) => renderSidebarItem(item, "category"))}
                            {groupItems.length === 0 && (
                              <div className="px-3 py-3 text-center text-[11px] text-ink-ghost/50">
                                {t("main.category.emptyFolder", { defaultValue: "空文件夹" })}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}

                  {!isLoading && filteredNotes.length === 0 && externalFiles.length === 0 && (
                    <div className="px-3 py-8 text-center text-[12px] text-ink-ghost leading-relaxed">
                      {searchQuery
                        ? t("main.search.noResults", { defaultValue: "没有匹配的笔记" })
                        : t("main.search.empty", { defaultValue: "还没有笔记" })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {!sidebarCollapsed && (
            <div
              className={`w-1 shrink-0 cursor-col-resize group relative ${isResizingSidebar ? "bg-bamboo/30" : "hover:bg-bamboo/20"} transition-colors`}
              onMouseDown={(e) => {
                e.preventDefault();
                setIsResizingSidebar(true);
              }}
            >
              <div
                className={`absolute inset-y-0 -left-1 -right-1 ${isResizingSidebar ? "" : "group-hover:bg-bamboo/5"}`}
              />
            </div>
          )}

          <div className="flex-1 flex flex-col min-w-0">
            <div className="flex items-center justify-between px-4 h-10 border-b border-paper-deep/20 shrink-0 bg-paper/20">
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
                  className="w-7 h-7 flex items-center justify-center rounded-lg text-ink-ghost hover:text-ink-faint hover:bg-paper-warm transition-all cursor-pointer"
                  title={
                    sidebarCollapsed
                      ? t("main.window.expandSidebar", { defaultValue: "展开侧栏" })
                      : t("main.window.collapseSidebar", { defaultValue: "收起侧栏" })
                  }
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                    <line x1="9" y1="3" x2="9" y2="21" />
                  </svg>
                </button>

                <div className="h-4 w-px bg-paper-deep/30 mx-1" />

                <button
                  onClick={() => void handlePinEntry()}
                  disabled={!selectedId}
                  aria-label={pinTileButtonTitle(selectedTilePinned)}
                  className={`w-7 h-7 flex items-center justify-center rounded-lg transition-all cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed ${
                    selectedTilePinned
                      ? "text-bamboo bg-bamboo-mist/40 hover:text-red-400 hover:bg-danger-bg"
                      : "text-ink-ghost hover:text-bamboo hover:bg-bamboo-mist/50"
                  }`}
                  title={pinTileButtonTitle(selectedTilePinned)}
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 17v5" />
                    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1z" />
                  </svg>
                </button>

                <button
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={handleUndo}
                  disabled={!selectedId}
                  className="w-7 h-7 flex items-center justify-center rounded-lg text-ink-ghost hover:text-ink-faint hover:bg-paper-warm transition-all cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                  title={t("main.editor.undo", { defaultValue: "撤销（Ctrl+Z）" })}
                  aria-label={t("main.editor.undoLabel", { defaultValue: "撤销" })}
                >
                  <svg
                    data-testid="main-editor-undo-icon"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M9 14 4 9l5-5" />
                    <path d="M4 9h10a6 6 0 0 1 0 12h-1" />
                  </svg>
                </button>

                <button
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={handleRedo}
                  disabled={!selectedId}
                  className="w-7 h-7 flex items-center justify-center rounded-lg text-ink-ghost hover:text-ink-faint hover:bg-paper-warm transition-all cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                  title={t("main.editor.redo", { defaultValue: "重做（Ctrl+Y）" })}
                  aria-label={t("main.editor.redoLabel", { defaultValue: "重做" })}
                >
                  <svg
                    data-testid="main-editor-redo-icon"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    style={{ transform: "scaleX(-1)" }}
                  >
                    <path d="M9 14 4 9l5-5" />
                    <path d="M4 9h10a6 6 0 0 1 0 12h-1" />
                  </svg>
                </button>

                <button
                  onClick={() => void saveCurrentNote(true)}
                  disabled={!selectedId || saveState === "saving"}
                  className="px-2.5 h-7 flex items-center justify-center rounded-lg text-[11px] text-ink-ghost hover:text-ink-faint hover:bg-paper-warm transition-all cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                  title={t("common.save", { defaultValue: "保存" })}
                >
                  {t("common.save", { defaultValue: "保存" })}
                </button>

                {deleteConfirm ? (
                  <div
                    className={`flex items-center gap-1 ml-1 ${deleteExiting ? "animate-delete-confirm-exit" : "animate-delete-confirm"}`}
                  >
                    <span className="text-[11px] text-red-400 whitespace-nowrap">
                      {t("main.editor.confirmDelete", { defaultValue: "确认删除？" })}
                    </span>
                    <button
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setDeleteExiting(true);
                        setTimeout(() => {
                          setDeleteExiting(false);
                          setDeleteConfirm(false);
                          void handleDeleteNote();
                        }, 150);
                      }}
                      className="px-2 h-6 rounded-md text-[11px] text-cloud bg-red-400 hover:bg-red-500 transition-colors cursor-pointer whitespace-nowrap outline-none"
                    >
                      {t("common.delete", { defaultValue: "删除" })}
                    </button>
                    <button
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setDeleteExiting(true);
                        setTimeout(() => {
                          setDeleteExiting(false);
                          setDeleteConfirm(false);
                        }, 150);
                      }}
                      className="px-2 h-6 rounded-md text-[11px] text-ink-faint hover:text-ink-soft hover:bg-paper-warm transition-colors cursor-pointer outline-none"
                    >
                      {t("common.cancel", { defaultValue: "取消" })}
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setDeleteConfirm(true)}
                    disabled={!selectedId}
                    className="w-7 h-7 flex items-center justify-center rounded-lg text-ink-ghost hover:text-red-400 hover:bg-danger-bg transition-all cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                    title={t("noteMenu.delete", { defaultValue: "删除笔记" })}
                  >
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <polyline points="3,6 5,6 21,6" />
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    </svg>
                  </button>
                )}
              </div>

              <SlidingButtonGroup
                options={viewModeOptions}
                value={viewMode}
                onChange={setViewMode}
                buttonClassName="px-3 py-1"
              />
            </div>

            <div
              key={noteTransitionKey}
              className="animate-note-enter px-6 pt-4 pb-2 shrink-0 border-b border-paper-deep/15"
            >
              <input
                type="text"
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  markDirty();
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    contentRef.current?.focus();
                  }
                }}
                placeholder={t("common.untitledNote", { defaultValue: "无标题笔记" })}
                disabled={!selectedId}
                className="w-full text-[20px] font-display font-bold text-ink placeholder:text-ink-ghost/50 tracking-wide disabled:opacity-60"
              />
              <div className="flex items-center gap-3 mt-1.5">
                <span className="text-[10px] text-ink-ghost font-mono tabular-nums truncate max-w-[200px]">
                  {selectedExternalFile
                    ? t("main.externalFile.label", {
                        path: selectedExternalFile.filePath,
                        defaultValue: "外部文件 · {{path}}",
                      })
                    : selectedNote
                      ? `${formatShortDate(selectedNote.updatedAt)} ${formatTime(selectedNote.updatedAt)}`
                      : "--"}
                </span>
                <span className="text-[10px] text-ink-ghost/40">·</span>
                <span className="text-[10px] text-ink-ghost font-mono tabular-nums">
                  {t("common.wordCount", { count: charCount, defaultValue: "{{count}} 字" })}
                </span>
                <span className="text-[10px] text-ink-ghost/40">·</span>
                <span
                  key={saveState}
                  className={`text-[10px] font-mono tabular-nums animate-status-fade ${
                    saveState === "error"
                      ? "text-red-400"
                      : saveState === "dirty"
                        ? "text-amber-500/70"
                        : "text-bamboo/60"
                  }`}
                >
                  {saveStateLabel[saveState]}
                </span>
              </div>
            </div>

            <div
              key={`${viewMode}-${selectedId ?? "none"}`}
              ref={splitContainerRef}
              className="flex-1 flex min-h-0 animate-view-fade"
            >
              {!selectedId && !isLoading ? (
                <div className="flex-1 flex items-center justify-center text-[13px] text-ink-ghost">
                  {t("main.editor.emptyHint", { defaultValue: "选择或新建一篇笔记" })}
                </div>
              ) : (
                <>
                  {/* 只放一份隐藏的文件选择器，编辑/分栏与即时视图的工具栏按钮共用 */}
                  <input
                    ref={localImageInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/gif,image/webp,image/bmp,image/svg+xml"
                    className="hidden"
                    onChange={(event) => void handleInsertLocalImage(event)}
                  />
                  {(viewMode === "edit" || viewMode === "split") && (
                    <div
                      className="flex flex-col min-h-0 shrink-0"
                      style={{ width: viewMode === "split" ? `${splitRatio * 100}%` : "100%" }}
                    >
                      <div className="px-4 pt-2 pb-1 shrink-0">
                        {renderToolbar((action) => {
                          if (contentRef.current) {
                            applyFormat(contentRef.current, action, t, setContent, markDirty);
                          }
                        })}
                      </div>

                      <div className="flex-1 overflow-hidden px-5 pb-4">
                        <textarea
                          ref={contentRef}
                          data-tab-indent="true"
                          value={content}
                          onChange={(event) => {
                            setContent(event.target.value);
                            markDirty();
                          }}
                          onPaste={imagePasteHandler}
                          onDrop={imageDropHandler}
                          onDragOver={imageDragOverHandler}
                          onScroll={handleEditorScroll}
                          onKeyDown={(e) => {
                            // Esc 释放焦点（焦点交给后续的 Tab 导航），不关窗；
                            // 输入法组合中的 Esc 是在取消候选，不处理
                            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                              e.currentTarget.blur();
                            }
                          }}
                          className="w-full h-full leading-[1.9] text-ink-soft font-body placeholder:text-ink-ghost/40"
                          style={{
                            fontSize: `${settingsConfig?.fontSize ?? 14}px`,
                            tabSize: `var(--tab-indent-size, 2)`,
                          }}
                          placeholder={t("main.editor.contentPlaceholder", {
                            defaultValue: "开始写作……",
                          })}
                          spellCheck={false}
                          disabled={!selectedId}
                        />
                      </div>
                    </div>
                  )}

                  {viewMode === "split" && (
                    <div
                      className={`w-1.5 shrink-0 cursor-col-resize group relative flex items-center justify-center ${isResizingSplit ? "bg-bamboo/30" : "hover:bg-bamboo/20"} transition-colors`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setIsResizingSplit(true);
                      }}
                    >
                      <div
                        className={`absolute inset-y-0 -left-1.5 -right-1.5 ${isResizingSplit ? "" : "group-hover:bg-bamboo/5"}`}
                      />
                      {/* 拖拽手柄指示器 */}
                      <div className="relative z-10 flex flex-col gap-[3px] opacity-0 group-hover:opacity-100 transition-opacity">
                        <div className="w-[3px] h-[3px] rounded-full bg-ink-ghost/60" />
                        <div className="w-[3px] h-[3px] rounded-full bg-ink-ghost/60" />
                        <div className="w-[3px] h-[3px] rounded-full bg-ink-ghost/60" />
                      </div>
                    </div>
                  )}

                  {(viewMode === "preview" || viewMode === "split") && (
                    <div className="flex flex-col min-h-0 min-w-0 flex-1">
                      {viewMode === "split" && (
                        <div className="px-4 pt-2.5 pb-1 shrink-0">
                          <span className="text-[10px] text-ink-ghost/60 font-mono tracking-widest uppercase">
                            {t("main.editor.previewLabel", { defaultValue: "Preview" })}
                          </span>
                        </div>
                      )}
                      <div
                        ref={previewScrollRef}
                        onScroll={handlePreviewScroll}
                        className={`flex-1 overflow-y-auto px-6 pb-6 ${
                          viewMode === "preview" ? "pt-3" : "pt-1"
                        }`}
                      >
                        <MarkdownPreview
                          content={deferredContent}
                          onContentChange={
                            selectedId
                              ? (nextContent) => {
                                  // 仅拦截过期预览的写入，不切换整组复选框的 disabled 状态，
                                  // 避免延迟预览追上正文之前出现闪烁和键盘焦点丢失。
                                  if (contentValueRef.current !== deferredContent) return;
                                  contentValueRef.current = nextContent;
                                  setContent(nextContent);
                                  markDirty();
                                }
                              : undefined
                          }
                          fontSize={settingsConfig?.fontSize ?? 14}
                          renderHtml={settingsConfig?.renderHtmlMarkdown ?? false}
                          codeWrap={settingsConfig?.codeWrap ?? true}
                          imageBaseDir={imageBaseDir ?? undefined}
                          onOpenFileLink={handleOpenFileLink}
                        />
                      </div>
                    </div>
                  )}

                  {viewMode === "live" && (
                    <div className="flex flex-col min-h-0 min-w-0 flex-1">
                      <div className="px-4 pt-2 pb-1 shrink-0">
                        {renderToolbar((action) => {
                          const view = liveEditorRef.current?.view;
                          if (view) applyFormatToView(view, action, t);
                        })}
                      </div>
                      <div className="flex-1 min-h-0 px-6 pb-2">
                        <LiveEditor
                          ref={liveEditorRef}
                          value={content}
                          docKey={selectedId ?? undefined}
                          onChange={(next) => {
                            setContent(next);
                            markDirty();
                          }}
                          fontSize={settingsConfig?.fontSize ?? 14}
                          resolveImageSrc={resolveLiveImageSrc}
                          showCodeLineNumbers={settingsConfig?.codeBlockLineNumbers ?? false}
                          showEditorLineNumbers={settingsConfig?.editorLineNumbers ?? false}
                          activeHighlight={settingsConfig?.liveActiveHighlight ?? "off"}
                          codeWrap={settingsConfig?.codeWrap ?? true}
                          placeholder={t("main.editor.contentPlaceholder", {
                            defaultValue: "开始写作……",
                          })}
                        />
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="flex items-center justify-between px-4 h-7 border-t border-paper-deep/20 bg-paper/30 shrink-0">
              <div className="flex items-center gap-3">
                <span className="text-[10px] text-ink-ghost font-mono tabular-nums">
                  {t("main.statusBar.lineNumber", {
                    count: lineCount,
                    defaultValue: "Ln {{count}}",
                  })}
                </span>
                <span className="text-[10px] text-ink-ghost/40">|</span>
                <span className="text-[10px] text-ink-ghost font-mono">
                  {t("main.statusBar.format", { defaultValue: "Markdown + LaTeX" })}
                </span>
              </div>
              <div className="flex items-center gap-3">
                {selectedId && !isExternal && content.includes("images/") && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCleanUnusedImages()}
                      className="text-[10px] text-ink-ghost hover:text-bamboo font-mono cursor-pointer transition-colors"
                    >
                      {t("main.images.cleanUnused", { defaultValue: "清理未使用图片" })}
                    </button>
                    <span className="text-[10px] text-ink-ghost/40">|</span>
                  </>
                )}
                <span className="text-[10px] text-ink-ghost font-mono">
                  {t("main.statusBar.encoding", { defaultValue: "UTF-8" })}
                </span>
                <span className="text-[10px] text-ink-ghost/40">|</span>
                <span className="text-[10px] text-ink-ghost font-mono tabular-nums">
                  {t("main.statusBar.byteSize", { size: byteSize, defaultValue: "{{size}} KB" })}
                </span>
              </div>
            </div>
          </div>
          {settingsConfig && settingsOpen && settingsOverlay && (
            <div className="absolute inset-0 z-20" onClick={handleCloseSettings} />
          )}
          <div
            className={`relative shrink-0 overflow-hidden h-full transition-[width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              sidePanelExpanded || mountedSidePanel ? "border-l border-paper-deep/20" : "border-l-0"
            } ${
              settingsOverlay
                ? `absolute right-0 top-0 bottom-0 z-30 ${visibleSidePanel ? "w-[360px] shadow-xl" : "w-0"}`
                : `${sidePanelExpanded ? "w-[360px]" : "w-0"}`
            }`}
          >
            <div
              className={`absolute inset-0 w-[360px] h-full transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                mountedSidePanel === "about"
                  ? sidePanelContentVisible && visibleSidePanel === "about"
                    ? "translate-x-0 opacity-100"
                    : "pointer-events-none translate-x-4 opacity-0"
                  : "pointer-events-none translate-x-4 opacity-0"
              }`}
            >
              {mountedSidePanel === "about" ? (
                <Suspense fallback={null}>
                  <AboutPanel onClose={handleCloseAbout} />
                </Suspense>
              ) : null}
            </div>
            <div
              className={`absolute inset-0 w-[360px] h-full transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                mountedSidePanel === "settings"
                  ? sidePanelContentVisible && visibleSidePanel === "settings"
                    ? "translate-x-0 opacity-100"
                    : "pointer-events-none translate-x-4 opacity-0"
                  : "pointer-events-none translate-x-4 opacity-0"
              }`}
            >
              {mountedSidePanel === "settings" && settingsConfig ? (
                <Suspense fallback={null}>
                  <SettingsPanel
                    config={settingsConfig}
                    onChange={handleSettingsChange}
                    onMigrateDataDir={() => void handleMigrateDataDir()}
                    onClose={handleCloseSettings}
                  />
                </Suspense>
              ) : null}
            </div>
          </div>
        </div>
      </div>
      {noteMenu && (noteMenuNote || noteMenuExternalFile) && (
        <div
          ref={noteMenuRef}
          role="menu"
          tabIndex={-1}
          className={`popup-menu fixed z-[9999] min-w-[168px] py-1.5 bg-cloud/95 backdrop-blur-sm border border-paper-deep/50 rounded-lg overflow-x-hidden overflow-y-auto select-none ${noteMenuClosing ? "animate-menu-exit" : "animate-menu-enter"}`}
          style={{
            left: noteMenuPosition?.x ?? noteMenu.x,
            top: noteMenuPosition?.y ?? noteMenu.y,
            maxWidth: `calc(100vw - ${POPUP_VIEWPORT_MARGIN * 2}px)`,
            maxHeight: `calc(100vh - ${POPUP_VIEWPORT_MARGIN * 2}px)`,
          }}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={(e) => {
            if (handleMenuKeyDown(e.currentTarget, e.key, closeNoteMenuFromKeyboard)) {
              e.preventDefault();
            }
          }}
        >
          {noteMenuMode === "main" ? (
            <div key="main" className="animate-menu-slide-right">
              {(noteMenuExternalFile ? externalFileContextMenuItems : noteContextMenuItems).map(
                (item, index) => (
                  <button
                    key={item.action}
                    role="menuitem"
                    onClick={() => handleNoteMenuAction(item.action)}
                    className={`w-full flex items-center justify-between px-3 py-1.5 text-[12px] font-body transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bamboo/50 ${
                      item.tone === "danger"
                        ? "text-red-400 hover:bg-danger-bg hover:text-red-500"
                        : "text-ink-soft hover:bg-bamboo-mist/60 hover:text-bamboo"
                    } ${index > 0 ? "border-t border-paper-deep/20" : ""}`}
                  >
                    <span>{item.label}</span>
                  </button>
                ),
              )}
            </div>
          ) : (
            <div key="move" className="animate-menu-slide-left">
              <button
                role="menuitem"
                onClick={() => setNoteMenuMode("main")}
                className="w-full flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-body text-ink-ghost hover:bg-paper-warm transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bamboo/50 border-b border-paper-deep/20"
              >
                <svg
                  width="10"
                  height="10"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="15 18 9 12 15 6" />
                </svg>
                <span>{t("common.back", { defaultValue: "返回" })}</span>
              </button>
              <button
                role="menuitem"
                onClick={() => handleMenuMove("")}
                className="w-full text-left px-3 py-1.5 text-[12px] font-body text-ink-soft hover:bg-bamboo-mist/60 hover:text-bamboo transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bamboo/50"
              >
                {t("main.category.uncategorized", { defaultValue: "未分类" })}
              </button>
              {categories.map((cat) => (
                <button
                  key={cat}
                  role="menuitem"
                  onClick={() => handleMenuMove(cat)}
                  className="w-full text-left px-3 py-1.5 text-[12px] font-body text-ink-soft hover:bg-bamboo-mist/60 hover:text-bamboo transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bamboo/50"
                >
                  {cat}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {categoryMenu && (
        <div
          ref={categoryMenuRef}
          role="menu"
          tabIndex={-1}
          className={`popup-menu fixed z-[9999] min-w-[140px] py-1.5 bg-cloud/95 backdrop-blur-sm border border-paper-deep/50 rounded-lg overflow-x-hidden overflow-y-auto select-none ${categoryMenuClosing ? "animate-menu-exit" : "animate-menu-enter"}`}
          data-hover-suppressed={categoryMenuHoverSuppressed ? "" : undefined}
          style={{
            left: categoryMenuPosition?.x ?? categoryMenu.x,
            top: categoryMenuPosition?.y ?? categoryMenu.y,
            maxWidth: `calc(100vw - ${POPUP_VIEWPORT_MARGIN * 2}px)`,
            maxHeight: `calc(100vh - ${POPUP_VIEWPORT_MARGIN * 2}px)`,
          }}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={(e) => {
            if (handleMenuKeyDown(e.currentTarget, e.key, () => setCategoryMenuClosing(true))) {
              e.preventDefault();
            }
          }}
        >
          {categoryMenuConfirmDelete ? (
            <div key="category-confirm" className="animate-menu-slide-left">
              <div className="px-3 py-1.5 text-[11px] font-body text-ink-faint border-b border-paper-deep/20">
                {t("main.category.confirmDelete", {
                  category: categoryMenu.category,
                  defaultValue: "确认删除「{{category}}」？",
                })}
              </div>
              <button
                role="menuitem"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  void handleDeleteCategory(categoryMenu.category);
                  setCategoryMenuClosing(true);
                }}
                className="w-full text-left px-3 py-1.5 text-[12px] font-body text-red-400 hover:bg-danger-bg hover:text-red-500 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bamboo/50"
              >
                {t("main.category.confirmDeleteAction", { defaultValue: "确认删除" })}
              </button>
              <button
                role="menuitem"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => switchCategoryMenuPanel(false)}
                className="w-full text-left px-3 py-1.5 text-[12px] font-body text-ink-soft hover:bg-bamboo-mist/60 hover:text-bamboo transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bamboo/50"
              >
                {t("common.cancel", { defaultValue: "取消" })}
              </button>
            </div>
          ) : (
            <div key="category-main" className="animate-menu-slide-right">
              <button
                role="menuitem"
                onClick={() => {
                  setCategoryMenuClosing(true);
                  setRenamingCategory(categoryMenu.category);
                  setRenameCategoryValue(categoryMenu.category);
                }}
                className="w-full text-left px-3 py-1.5 text-[12px] font-body text-ink-soft hover:bg-bamboo-mist/60 hover:text-bamboo transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bamboo/50"
              >
                {t("main.category.rename", { defaultValue: "重命名" })}
              </button>
              <button
                role="menuitem"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => switchCategoryMenuPanel(true)}
                className="w-full text-left px-3 py-1.5 text-[12px] font-body text-red-400 hover:bg-danger-bg hover:text-red-500 transition-colors cursor-pointer border-t border-paper-deep/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bamboo/50"
              >
                {t("main.category.delete", { defaultValue: "删除分类" })}
              </button>
            </div>
          )}
        </div>
      )}

      {sortMenu && (
        <div
          ref={sortMenuRef}
          role="menu"
          tabIndex={-1}
          aria-label={t("main.sidebar.sort", { defaultValue: "排序" })}
          className={`popup-menu fixed z-[9999] min-w-[140px] py-1.5 bg-cloud/95 backdrop-blur-sm border border-paper-deep/50 rounded-lg overflow-x-hidden overflow-y-auto select-none ${sortMenuClosing ? "animate-menu-exit" : "animate-menu-enter"}`}
          style={{
            left: sortMenuPosition?.x ?? sortMenu.x,
            top: sortMenuPosition?.y ?? sortMenu.y,
            maxWidth: `calc(100vw - ${POPUP_VIEWPORT_MARGIN * 2}px)`,
            maxHeight: `calc(100vh - ${POPUP_VIEWPORT_MARGIN * 2}px)`,
          }}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={(e) => {
            if (handleMenuKeyDown(e.currentTarget, e.key, closeSortMenuFromKeyboard)) {
              e.preventDefault();
            }
          }}
        >
          {sidebarSortOptions.map((option, index) => (
            <button
              key={option.mode}
              role="menuitemradio"
              aria-checked={sidebarSort === option.mode}
              onClick={() => void handleSidebarSortChange(option.mode)}
              className={`w-full flex items-center justify-between px-3 py-1.5 text-[12px] font-body transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bamboo/50 text-ink-soft hover:bg-bamboo-mist/60 hover:text-bamboo ${
                index > 0 ? "border-t border-paper-deep/20" : ""
              }`}
            >
              <span>{option.label}</span>
              {sidebarSort === option.mode && (
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="text-bamboo shrink-0"
                >
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
      {dragItem && (
        <div
          ref={ghostRef}
          className="pointer-events-none fixed left-0 top-0 z-[10000] max-w-[260px] truncate rounded-lg border border-bamboo/30 bg-cloud/95 px-3 py-1.5 text-[12px] font-body text-ink-soft shadow-lg"
          style={{ transform: "translate(-9999px, -9999px)" }}
        >
          {dragLabel}
        </div>
      )}
    </div>
  );
}

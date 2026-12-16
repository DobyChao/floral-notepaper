import { t, type TFunction } from "i18next";

export type NoteContextMenuAction = "export" | "move" | "delete";

export type ExternalFileContextMenuAction = "move" | "remove";

export interface NoteContextMenuItem {
  action: NoteContextMenuAction;
  label: string;
  tone?: "danger";
}

export interface ExternalFileContextMenuItem {
  action: ExternalFileContextMenuAction;
  label: string;
  tone?: "danger";
}

export function getNoteContextMenuItems(translate: TFunction = t): NoteContextMenuItem[] {
  return [
    {
      action: "export",
      label: translate("noteMenu.export", { defaultValue: "导出 Markdown" }),
    },
    {
      action: "move",
      label: translate("noteMenu.moveToCategory", { defaultValue: "移动到分类…" }),
    },
    {
      action: "delete",
      label: translate("noteMenu.delete", { defaultValue: "删除笔记" }),
      tone: "danger",
    },
  ];
}

/** 外部文件的右键菜单：文案键复用笔记菜单和外部文件列表的现有条目 */
export function getExternalFileContextMenuItems(
  translate: TFunction = t,
): ExternalFileContextMenuItem[] {
  return [
    {
      action: "move",
      label: translate("noteMenu.moveToCategory", { defaultValue: "移动到分类…" }),
    },
    {
      action: "remove",
      label: translate("main.externalFiles.remove", { defaultValue: "从列表移除" }),
      tone: "danger",
    },
  ];
}

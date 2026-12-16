// 侧栏列表条目拖拽的纯函数部分。主窗口开着 dragDropEnabled 时，Windows 上
// HTML5 拖放的 drop 到不了页面（wry 用自己的拖放目标接管了 WebView 子窗口，
// 页内拖拽不属于「带文件的数据对象」，DragOver 得到 DROPEFFECT_NONE），
// 所以笔记和外部文件的拖拽走指针事件实现，条目与落点都用 data 属性标记。

export interface ListItemRef {
  kind: "note" | "external";
  id: string;
}

export type ListDropZone =
  | { kind: "category"; category: string }
  | { kind: "uncategorized" }
  | { kind: "externalRoot" };

/** 从按下的元素向上找到列表条目；不在任何条目上时返回 null */
export function listItemRefFromElement(element: Element | null): ListItemRef | null {
  const item = element?.closest<HTMLElement>("[data-drag-kind]");
  if (!item) return null;
  const kind = item.dataset.dragKind;
  const id = item.dataset.dragId;
  if ((kind !== "note" && kind !== "external") || !id) return null;
  return { kind, id };
}

/** 位移超过这个距离才算开始拖，让普通的点击、聚焦不受影响 */
const LIST_DRAG_THRESHOLD_PX = 5;

export function exceedsListDragThreshold(
  startX: number,
  startY: number,
  x: number,
  y: number,
): boolean {
  return Math.hypot(x - startX, y - startY) > LIST_DRAG_THRESHOLD_PX;
}

/** 从元素向上找到落点；不在任何落点上时返回 null */
export function listDropZoneFromElement(element: Element | null): ListDropZone | null {
  const zone = element?.closest<HTMLElement>("[data-drop-zone]");
  if (!zone) return null;
  switch (zone.dataset.dropZone) {
    case "category": {
      const category = zone.dataset.dropCategory;
      if (category === undefined) return null;
      return { kind: "category", category };
    }
    case "uncategorized":
      return { kind: "uncategorized" };
    case "external-root":
      return { kind: "externalRoot" };
    default:
      return null;
  }
}

// jsdom 没有 elementFromPoint：默认实现查不到就返回 null，不能抛错
function defaultElementFromPoint(x: number, y: number): Element | null {
  return typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null;
}

/** 坐标处的落点：默认用 document.elementFromPoint 取元素再调上一个函数 */
export function listDropZoneAtPoint(
  x: number,
  y: number,
  elementFromPoint: (x: number, y: number) => Element | null = defaultElementFromPoint,
): ListDropZone | null {
  const element = elementFromPoint(x, y);
  if (!element) return null;
  return listDropZoneFromElement(element);
}

/** 落点对应的分类名：两个未归类区都是 "" */
export function dropZoneCategory(zone: ListDropZone): string {
  if (zone.kind === "category") return zone.category;
  return "";
}

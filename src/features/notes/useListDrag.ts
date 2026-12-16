import { useCallback, useRef, useState } from "react";
import {
  exceedsListDragThreshold,
  listDropZoneAtPoint,
  listItemRefFromElement,
  type ListDropZone,
  type ListItemRef,
} from "./listDrag";

export interface UseListDragOptions {
  /** 松手落在某个落点上时调用；没有落点（拖到列表外）就不调用 */
  onDrop: (item: ListItemRef, zone: ListDropZone) => void;
  /** 拖动浮层上显示的文本 */
  getLabel: (item: ListItemRef) => string;
}

function isSameZone(a: ListDropZone | null, b: ListDropZone | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === "category" && b.kind === "category") return a.category === b.category;
  return true;
}

/**
 * 侧栏列表条目的指针事件拖拽：笔记和外部文件共用。在列表容器上展开
 * listHandlers，条目带 data-drag-kind / data-drag-id，落点带 data-drop-zone。
 *
 * - 按下时只记录起点，不 preventDefault，点击和聚焦照常；
 * - 位移超过阈值才算开始拖：清掉已有选区，浮层位置直接改 ghostRef 的 style，
 *   不进 React 状态（pointermove 高频触发）；
 * - 松手落在落点上时调 onDrop；pointercancel 和窗口失焦只清理；
 * - 拖完松手浏览器会补发一个 click（会把条目打开），在捕获阶段拦掉；
 *   拦截标记在下一次 pointerdown 时清除——松手在窗口外时不会有 click，
 *   不清的话下一次真正的点击会被吞。
 *
 * jsdom 里 pointerType / isPrimary 可能是 undefined：判断一律写成
 * `=== "touch"`、`=== false`，不要写成 `!== "mouse"`、`!isPrimary`。
 * 暂不支持触摸，拖到列表边缘也不会自动滚动。
 */
export function useListDrag({ onDrop, getLabel }: UseListDragOptions) {
  const [dragItem, setDragItem] = useState<ListItemRef | null>(null);
  const [dragLabel, setDragLabel] = useState<string | null>(null);
  const [overZone, setOverZone] = useState<ListDropZone | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);

  // window 监听器只在拖拽期间挂载，回调走 ref，拖拽中的重渲染不换监听器
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;
  const getLabelRef = useRef(getLabel);
  getLabelRef.current = getLabel;

  const pressRef = useRef<{ item: ListItemRef; startX: number; startY: number } | null>(null);
  const draggingRef = useRef(false);
  const suppressClickRef = useRef(false);

  const onPointerDown = useCallback((event: React.PointerEvent) => {
    // 上一次拖拽残留的 click 拦截标记：新的按下动作重新开始
    suppressClickRef.current = false;
    if (event.button !== 0) return;
    if (event.pointerType === "touch") return;
    if (event.isPrimary === false) return;
    const target = event.target instanceof Element ? event.target : null;
    const item = listItemRefFromElement(target);
    if (!item) return;

    pressRef.current = { item, startX: event.clientX, startY: event.clientY };

    const positionGhost = (x: number, y: number) => {
      const ghost = ghostRef.current;
      if (ghost) {
        ghost.style.transform = `translate(${x + 12}px, ${y + 12}px)`;
      }
    };

    function cleanup() {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      window.removeEventListener("blur", handleBlur);
      pressRef.current = null;
      draggingRef.current = false;
      setDragItem(null);
      setDragLabel(null);
      setOverZone(null);
    }

    function handleMove(moveEvent: PointerEvent) {
      const press = pressRef.current;
      if (!press) return;
      if (!draggingRef.current) {
        if (
          !exceedsListDragThreshold(
            press.startX,
            press.startY,
            moveEvent.clientX,
            moveEvent.clientY,
          )
        ) {
          return;
        }
        draggingRef.current = true;
        setDragItem(press.item);
        setDragLabel(getLabelRef.current(press.item));
        // 按住拖动时不能顺便选中旁边的文本
        window.getSelection()?.removeAllRanges();
      }
      positionGhost(moveEvent.clientX, moveEvent.clientY);
      const zone = listDropZoneAtPoint(moveEvent.clientX, moveEvent.clientY);
      setOverZone((current) => (isSameZone(current, zone) ? current : zone));
    }

    function handleUp(upEvent: PointerEvent) {
      const press = pressRef.current;
      if (!press) return;
      const wasDragging = draggingRef.current;
      const zone = wasDragging ? listDropZoneAtPoint(upEvent.clientX, upEvent.clientY) : null;
      if (wasDragging) suppressClickRef.current = true;
      cleanup();
      if (wasDragging && zone) onDropRef.current(press.item, zone);
    }

    function handleCancel() {
      cleanup();
    }

    function handleBlur() {
      cleanup();
    }

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
    window.addEventListener("blur", handleBlur);
  }, []);

  const onClickCapture = useCallback((event: React.MouseEvent) => {
    if (!suppressClickRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppressClickRef.current = false;
  }, []);

  return {
    listHandlers: { onPointerDown, onClickCapture },
    dragItem,
    dragLabel,
    overZone,
    ghostRef,
  };
}

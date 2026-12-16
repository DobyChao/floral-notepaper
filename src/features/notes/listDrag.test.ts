// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  dropZoneCategory,
  exceedsListDragThreshold,
  listDropZoneAtPoint,
  listDropZoneFromElement,
  listItemRefFromElement,
} from "./listDrag";

let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  container.remove();
});

function item(kind: "note" | "external", id: string): HTMLElement {
  const element = document.createElement("div");
  element.dataset.dragKind = kind;
  element.dataset.dragId = id;
  container.append(element);
  return element;
}

function zone(
  kind: "category" | "uncategorized" | "external-root",
  category?: string,
): HTMLElement {
  const element = document.createElement("div");
  element.dataset.dropZone = kind;
  if (category !== undefined) element.dataset.dropCategory = category;
  container.append(element);
  return element;
}

describe("listItemRefFromElement", () => {
  test("reads kind and id from the closest item, nested elements included", () => {
    const parent = item("external", "D:\\a.md");
    const child = document.createElement("span");
    parent.append(child);

    expect(listItemRefFromElement(child)).toEqual({ kind: "external", id: "D:\\a.md" });
    expect(listItemRefFromElement(parent)).toEqual({ kind: "external", id: "D:\\a.md" });
  });

  test("returns null outside items and for unusable attributes", () => {
    expect(listItemRefFromElement(null)).toBeNull();
    expect(listItemRefFromElement(container)).toBeNull();

    const broken = document.createElement("div");
    broken.dataset.dragKind = "category"; // 不是合法的 kind
    broken.dataset.dragId = "x";
    container.append(broken);
    expect(listItemRefFromElement(broken)).toBeNull();

    const noId = document.createElement("div");
    noId.dataset.dragKind = "note";
    container.append(noId);
    expect(listItemRefFromElement(noId)).toBeNull();
  });
});

describe("exceedsListDragThreshold", () => {
  test("starts only past 5px, axis-aligned and diagonal", () => {
    expect(exceedsListDragThreshold(10, 10, 10, 10)).toBe(false);
    expect(exceedsListDragThreshold(10, 10, 15, 10)).toBe(false); // 恰好 5px 不算
    expect(exceedsListDragThreshold(10, 10, 16, 10)).toBe(true);
    expect(exceedsListDragThreshold(10, 10, 13, 15)).toBe(true); // 直角边 3/5，斜边 ~5.83 > 5
    expect(exceedsListDragThreshold(10, 10, 13, 14)).toBe(false); // 直角边 3/4，斜边恰好 5 不算
  });
});

describe("listDropZoneFromElement", () => {
  test("reads all three zone kinds, nested elements included", () => {
    const category = zone("category", "工作");
    const child = document.createElement("span");
    category.append(child);

    expect(listDropZoneFromElement(child)).toEqual({ kind: "category", category: "工作" });
    expect(listDropZoneFromElement(zone("uncategorized"))).toEqual({ kind: "uncategorized" });
    expect(listDropZoneFromElement(zone("external-root"))).toEqual({ kind: "externalRoot" });
  });

  test("returns null outside zones and for a category zone without a name", () => {
    expect(listDropZoneFromElement(null)).toBeNull();
    expect(listDropZoneFromElement(container)).toBeNull();
    expect(listDropZoneFromElement(zone("category"))).toBeNull();
  });
});

describe("listDropZoneAtPoint", () => {
  test("resolves the zone under the coordinates via the provided lookup", () => {
    const category = zone("category", "归档");
    const result = listDropZoneAtPoint(20, 30, () => category);
    expect(result).toEqual({ kind: "category", category: "归档" });
  });

  test("returns null when no element sits at the coordinates", () => {
    expect(listDropZoneAtPoint(20, 30, () => null)).toBeNull();
    expect(listDropZoneAtPoint(20, 30, () => container)).toBeNull();
  });
});

describe("dropZoneCategory", () => {
  test('maps the zone to its category, both uncategorized zones to ""', () => {
    expect(dropZoneCategory({ kind: "category", category: "工作" })).toBe("工作");
    expect(dropZoneCategory({ kind: "uncategorized" })).toBe("");
    expect(dropZoneCategory({ kind: "externalRoot" })).toBe("");
  });
});

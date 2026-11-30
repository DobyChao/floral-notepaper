// @vitest-environment jsdom
import { act, createElement } from "react";
import type { DragEvent as ReactDragEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getImageFiles, imageExtensionFromFile, useImagePaste } from "./useImagePaste";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface FakeTransferItem {
  kind: string;
  type: string;
  getAsFile: () => File | null;
}

function createFile(name: string, type = "") {
  return new File(["image-data"], name, { type });
}

function fileItem(file: File, type = file.type): FakeTransferItem {
  return { kind: "file", type, getAsFile: () => file };
}

function createDataTransfer(items: FakeTransferItem[], files: File[] = []): DataTransfer {
  return { items, files, dropEffect: "none" } as unknown as DataTransfer;
}

describe("imageExtensionFromFile", () => {
  test("maps a known mime type to its extension", () => {
    expect(imageExtensionFromFile({ name: "clipboard", type: "image/png" })).toBe("png");
    expect(imageExtensionFromFile({ name: "clipboard", type: "image/jpeg" })).toBe("jpg");
    expect(imageExtensionFromFile({ name: "photo.jpeg", type: "image/jpeg" })).toBe("jpg");
  });

  test("falls back to the file name extension when the mime type is missing", () => {
    expect(imageExtensionFromFile({ name: "screenshot.PNG", type: "" })).toBe("png");
    expect(imageExtensionFromFile({ name: "photo.jpg", type: "" })).toBe("jpg");
    expect(imageExtensionFromFile({ name: "photo.jpeg", type: "" })).toBe("jpeg");
  });

  test("falls back to the file name extension when the mime type is not an image type", () => {
    expect(imageExtensionFromFile({ name: "photo.png", type: "application/octet-stream" })).toBe(
      "png",
    );
  });

  test("rejects files that are not images", () => {
    expect(imageExtensionFromFile({ name: "note.txt", type: "text/plain" })).toBeNull();
    expect(imageExtensionFromFile({ name: "note.txt", type: "" })).toBeNull();
    expect(imageExtensionFromFile({ name: "photo.png.exe", type: "" })).toBeNull();
  });
});

describe("getImageFiles", () => {
  test("keeps image files whose item exposes an empty type", () => {
    // 部分 Windows 剪贴板/拖拽不带 MIME，只能靠文件名后缀识别
    const png = createFile("screenshot.png");
    const jpg = createFile("photo.JPG");
    const dataTransfer = createDataTransfer([fileItem(png), fileItem(jpg)]);

    expect(getImageFiles(dataTransfer)).toEqual([png, jpg]);
  });

  test("ignores string items and non-image files", () => {
    const text = createFile("note.txt", "text/plain");
    const image = createFile("screenshot.png");
    const textItem: FakeTransferItem = {
      kind: "string",
      type: "text/plain",
      getAsFile: () => null,
    };
    const dataTransfer = createDataTransfer([textItem, fileItem(text), fileItem(image)]);

    expect(getImageFiles(dataTransfer)).toEqual([image]);
  });

  test("reads image files from dataTransfer.files when items do not expose files", () => {
    const image = createFile("screenshot.png");
    const text = createFile("note.txt", "text/plain");
    const dataTransfer = createDataTransfer([], [image, text]);

    expect(getImageFiles(dataTransfer)).toEqual([image]);
  });

  test("does not add the same file twice when items and files both expose it", () => {
    const image = createFile("screenshot.png");
    const other = createFile("photo.jpg");
    const dataTransfer = createDataTransfer([fileItem(image)], [image, other]);

    expect(getImageFiles(dataTransfer)).toEqual([image, other]);
  });
});

describe("handleDragOver", () => {
  const roots: Root[] = [];

  afterEach(() => {
    act(() => roots.splice(0).forEach((root) => root.unmount()));
  });

  function renderHandler() {
    let handleDragOver: ReturnType<typeof useImagePaste>["handleDragOver"] = () => {};
    function Probe() {
      handleDragOver = useImagePaste({
        noteId: "note-1",
        textareaRef: { current: null },
        setContent: () => {},
        markDirty: () => {},
        onEnsureNoteSaved: async () => "note-1",
      }).handleDragOver;
      return null;
    }

    const root = createRoot(document.createElement("div"));
    roots.push(root);
    act(() => root.render(createElement(Probe)));
    return handleDragOver;
  }

  function dragOver(handleDragOver: ReturnType<typeof renderHandler>, dataTransfer: DataTransfer) {
    const preventDefault = vi.fn();
    const event = {
      dataTransfer,
      preventDefault,
    } as unknown as ReactDragEvent<HTMLTextAreaElement>;
    act(() => handleDragOver(event));
    return { preventDefault, dropEffect: dataTransfer.dropEffect };
  }

  test("accepts an image whose item type is empty", () => {
    const dataTransfer = createDataTransfer([fileItem(createFile("screenshot.png"))]);

    const { preventDefault, dropEffect } = dragOver(renderHandler(), dataTransfer);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(dropEffect).toBe("copy");
  });

  test("falls back to the item type while the dragged file is not readable", () => {
    // 拖拽经过时部分来源的 getAsFile() 返回 null，只能先看 item.type
    const dataTransfer = createDataTransfer([
      { kind: "file", type: "image/png", getAsFile: () => null },
    ]);

    const { preventDefault, dropEffect } = dragOver(renderHandler(), dataTransfer);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(dropEffect).toBe("copy");
  });

  test("accepts an image that is only exposed through dataTransfer.files", () => {
    const dataTransfer = createDataTransfer([], [createFile("screenshot.png")]);

    const { preventDefault, dropEffect } = dragOver(renderHandler(), dataTransfer);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(dropEffect).toBe("copy");
  });

  test("leaves non-image drags untouched", () => {
    const dataTransfer = createDataTransfer(
      [fileItem(createFile("note.txt", "text/plain"))],
      [createFile("notes.zip")],
    );

    const { preventDefault, dropEffect } = dragOver(renderHandler(), dataTransfer);

    expect(preventDefault).not.toHaveBeenCalled();
    expect(dropEffect).toBe("none");
  });
});

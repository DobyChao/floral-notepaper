import { describe, expect, test } from "vitest";
import { imageExtensionFromFile as reexportedExtension } from "./useImagePaste";
import {
  imageExtensionFromFile,
  insertMarkdownAtSelection,
  isImageMimeType,
  markdownImageText,
} from "./insertImage";

describe("markdownImageText", () => {
  test("builds markdown image text with an empty alt by default", () => {
    expect(markdownImageText("images/note/photo.png")).toBe("![](images/note/photo.png)");
  });

  test("keeps a custom alt", () => {
    expect(markdownImageText("images/note/photo.png", "photo")).toBe(
      "![photo](images/note/photo.png)",
    );
  });
});

describe("insertMarkdownAtSelection", () => {
  test("pads the insertion with line breaks and puts the cursor at its end", () => {
    expect(insertMarkdownAtSelection("hello world", 6, 11, "![](images/photo.png)")).toEqual({
      value: "hello \n![](images/photo.png)\n",
      cursor: 29,
    });
  });

  test("needs no leading break at the start of the document", () => {
    expect(insertMarkdownAtSelection("", 0, 0, "![](a.png)")).toEqual({
      value: "![](a.png)\n",
      cursor: 11,
    });
  });

  test("does not double the break when the line already ended", () => {
    expect(insertMarkdownAtSelection("# title\nbody", 8, 8, "![](a.png)")).toEqual({
      value: "# title\n![](a.png)\nbody",
      cursor: 19,
    });
  });

  test("keeps the text after the selection", () => {
    expect(insertMarkdownAtSelection("ab cd ef", 3, 5, "![](a.png)")).toEqual({
      value: "ab \n![](a.png)\n ef",
      cursor: 15,
    });
  });
});

describe("shared image extension detection", () => {
  // 扩展名识别的主用例在 useImagePaste.test.ts；这里只确认工具栏插入路径与
  // 粘贴/拖拽路径拿到的是同一份实现，而不是各抄一份
  test("useImagePaste re-exports the very same imageExtensionFromFile", () => {
    expect(reexportedExtension).toBe(imageExtensionFromFile);
  });

  test("smoke-checks the shared helpers", () => {
    expect(imageExtensionFromFile({ name: "clipboard", type: "image/jpeg" })).toBe("jpg");
    expect(imageExtensionFromFile({ name: "photo.PNG", type: "" })).toBe("png");
    expect(isImageMimeType("image/png")).toBe(true);
    expect(isImageMimeType("text/plain")).toBe(false);
  });
});

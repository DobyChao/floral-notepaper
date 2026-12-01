// 图片相关纯 helper：扩展名识别（粘贴/拖拽与工具栏插入共用同一份实现）
// 以及 Markdown 图片语法的拼装与光标位置计算。不依赖 React。

const IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]);

// MIME 优先；MIME 为空或不在表里时按文件名后缀（小写）判断
export function imageExtensionFromFile(file: Pick<File, "name" | "type">): string | null {
  const mimeExt = IMAGE_MIME_TO_EXT[file.type];
  if (mimeExt) return mimeExt;

  const extension = file.name.split(".").pop()?.toLowerCase();
  return extension && IMAGE_EXTENSIONS.has(extension) ? extension : null;
}

// 拖拽经过时部分来源的 getAsFile() 返回 null，只能先按 item.type 判断是不是图片
export function isImageMimeType(type: string): boolean {
  return type in IMAGE_MIME_TO_EXT;
}

export function markdownImageText(relativePath: string, alt = ""): string {
  return `![${alt}](${relativePath})`;
}

// 把 markdown 插到选区位置：选区前有内容且不是换行时先补 "\n"，插入后再补 "\n"，
// cursor 落在插入文本末尾（含结尾换行），选区之后的原文保留
export function insertMarkdownAtSelection(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  markdown: string,
): { value: string; cursor: number } {
  const before = value.slice(0, selectionStart);
  const after = value.slice(selectionEnd);
  const needsLeadingNewline = before.length > 0 && !before.endsWith("\n");
  const insertion = (needsLeadingNewline ? "\n" : "") + markdown + "\n";

  return {
    value: before + insertion + after,
    cursor: before.length + insertion.length,
  };
}

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { MarkdownPreview } from "./MarkdownPreview";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

describe("MarkdownPreview", () => {
  test("marks rendered Markdown content as selectable", () => {
    const markup = renderToStaticMarkup(<MarkdownPreview content="# 花笺\n\n正文" />);

    expect(markup).toContain("markdown-selectable");
    expect(markup).toContain("<h1");
    expect(markup).toContain("花笺");
    expect(markup).toContain("正文");
  });

  test("renders ==highlight== as a themed mark element", () => {
    const markup = renderToStaticMarkup(<MarkdownPreview content="前 ==重点== 后" />);

    expect(markup).toContain('<mark class="markdown-highlight">重点</mark>');
  });

  test("renders ==highlight== alongside raw <mark> in the HTML pipeline", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview content={"==重点== 与 <mark>原生</mark>"} renderHtml />,
    );

    expect(markup).toContain('<mark class="markdown-highlight">重点</mark>');
    expect(markup).toContain("<mark>原生</mark>");
  });

  test("keeps ==highlight== markers literal inside code blocks", () => {
    const markup = renderToStaticMarkup(<MarkdownPreview content={"```text\n==x==\n```"} />);

    expect(markup).not.toContain("markdown-highlight");
    expect(markup).toContain("==x==");
  });

  test("keeps ==highlight== markers literal inside inline math", () => {
    const markup = renderToStaticMarkup(<MarkdownPreview content="$==x==$" />);

    expect(markup).not.toContain("markdown-highlight");
  });

  test("keeps comparison and empty markers as plain text", () => {
    const markup = renderToStaticMarkup(<MarkdownPreview content={"a == b\n\n===="} />);

    expect(markup).not.toContain("markdown-highlight");
    expect(markup).toContain("a == b");
    expect(markup).toContain("====");
  });

  test("keeps bold inside a highlight", () => {
    const markup = renderToStaticMarkup(<MarkdownPreview content="==重点 **加粗**==" />);

    // strong 组件自带字体样式类，只断言嵌套顺序与 mark 类名
    expect(markup).toContain('<mark class="markdown-highlight">重点 <strong');
    expect(markup).toContain("加粗</strong></mark>");
  });

  // 单个 ~ 不是删除线（remarkGfm singleTilde: false）：同一段里两个单个 ~ 也不会配对
  test.each(["0.2~3 μm / 微藻 3~20 μm", "a~b", "a~b c~d"])(
    "does not strike through a lone tilde: %s",
    (content) => {
      for (const renderHtml of [false, true]) {
        const markup = renderToStaticMarkup(
          <MarkdownPreview content={content} renderHtml={renderHtml} />,
        );

        expect(markup).not.toContain("<del");
        expect(markup).toContain(content);
      }
    },
  );

  test.each([
    ["~~x~~", "<del>x</del>"],
    ["~~已完成~~", "<del>已完成</del>"],
  ])("still renders double-tilde strikethrough: %s", (content, expected) => {
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview content={content} renderHtml={renderHtml} />,
      );

      expect(markup).toContain(expected);
    }
  });

  test("keeps code block controls outside the horizontally scrollable pre", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview content={"```text\nvery long code line\n```"} />,
    );

    const preCloseIndex = markup.indexOf("</pre>");
    const buttonIndex = markup.indexOf("<button");

    expect(markup).toContain("markdown-code-block");
    expect(markup).toContain("markdown-code-scroll");
    expect(preCloseIndex).toBeGreaterThan(-1);
    expect(buttonIndex).toBeGreaterThan(preCloseIndex);
  });

  test("renders the unified code toolbar with wrap on by default", () => {
    const markup = renderToStaticMarkup(<MarkdownPreview content={"```js\nconst a = 1;\n```"} />);

    // 与即时模式同款工具栏（语言 · 复制 · 折叠）
    expect(markup).toContain("cm-md-code-toolbar");
    expect(markup).toContain("cm-md-code-lang");
    expect(markup).toContain("js");
    // 默认开启自动换行
    expect(markup).toContain("whitespace-pre-wrap");
    expect(markup).not.toContain("overflow-x-auto");
  });

  test("makes code blocks scroll horizontally when codeWrap is off", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview content={"```js\nconst a = 1;\n```"} codeWrap={false} />,
    );

    expect(markup).toContain("overflow-x-auto");
    expect(markup).not.toContain("whitespace-pre-wrap");
  });

  test.each([false, true])("recognizes Mermaid fences with renderHtml=%s", (renderHtml) => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview content={"```mermaid\ngraph TD\nA --> B\n```"} renderHtml={renderHtml} />,
    );
    expect(markup).toContain("markdown-mermaid");
    expect(markup).toContain("A --&gt; B");
    expect(markup).toContain("复制");
  });

  test.each(["```js\ngraph TD\n```", "```\ngraph TD\n```", "`mermaid`"])(
    "keeps ordinary and inline code unchanged: %s",
    (content) => {
      const markup = renderToStaticMarkup(<MarkdownPreview content={content} />);
      expect(markup).not.toContain("markdown-mermaid");
      expect(markup).toContain("<code");
    },
  );

  test("renders file links with their href preserved for navigation", () => {
    // react-markdown 会把 href 中的非 ASCII 字符百分号编码，
    // 预览点击侧再由 classifyMarkdownLink 解码
    const markup = renderToStaticMarkup(
      <MarkdownPreview content="[周报](./周报.md#概述)\n\n[官网](https://example.com)" />,
    );

    expect(markup).toContain('href="./%E5%91%A8%E6%8A%A5.md#%E6%A6%82%E8%BF%B0"');
    expect(markup).toContain('href="https://example.com"');
  });

  test("keeps file url hrefs that react-markdown would blank out by default", () => {
    const content = "[笔记](file:///D:/docs/笔记.md)";
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview content={content} renderHtml={renderHtml} />,
      );
      expect(markup).toContain('href="file:///D:/docs/%E7%AC%94%E8%AE%B0.md"');
    }
  });

  // remark-breaks：单个换行渲染为可见的 <br>（默认与 HTML 两条管线都要覆盖）
  test("renders a single newline as a line break", () => {
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview content={"first line\nsecond line"} renderHtml={renderHtml} />,
      );

      expect(markup).toMatch(/first line<br\/>\s*second line/);
      expect(markup.match(/<br/g)).toHaveLength(1);
    }
  });

  test("renders single newlines inside list items and blockquotes as line breaks", () => {
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview
          content={"- 列表第一行\n  列表第二行\n\n> 引用第一行\n> 引用第二行"}
          renderHtml={renderHtml}
        />,
      );

      expect(markup).toMatch(/列表第一行<br\/>\s*列表第二行/);
      expect(markup).toMatch(/引用第一行<br\/>\s*引用第二行/);
      // 列表与引用块之间的那个空行保留为一个空行段落
      expect(markup.match(/<br/g)).toHaveLength(3);
    }
  });

  // remarkBlankLines：按源码行距插入只含 <br> 的段落。first 与 second 之间 2 个空行 → 2，
  // second 与引用块之间 1 个空行 → 1，引用块内两段之间 1 个空行 → 1，合计 4。
  test("preserves blank lines between paragraphs and inside blockquotes", () => {
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview
          content={"first\n\n\nsecond\n\n> 引用第一行\n>\n> 引用第二行"}
          renderHtml={renderHtml}
        />,
      );

      expect(markup.match(/<br/g)).toHaveLength(4);
      expect(markup).toMatch(/first<\/p>\s*<p[^>]*>\s*<br\/>\s*<br\/>\s*<\/p>\s*<p[^>]*>second/);
      expect(markup).toMatch(/second<\/p>\s*<p[^>]*>\s*<br\/>\s*<\/p>\s*<blockquote/);
      expect(markup).toMatch(/引用第一行<\/p>\s*<p[^>]*>\s*<br\/>\s*<\/p>\s*<p[^>]*>引用第二行/);
    }
  });

  test("preserves blank lines inside loose list items without splitting the list", () => {
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview content={"- 第一段\n\n  第二段\n\n- 另一项"} renderHtml={renderHtml} />,
      );

      expect(markup).toMatch(
        /<li[^>]*>\s*<p[^>]*>第一段<\/p>\s*<p[^>]*>\s*<br\/>\s*<\/p>\s*<p[^>]*>第二段/,
      );
      // 列表项之间的空行只是列表的分隔，不插入空行段落
      expect(markup).toMatch(/<\/li>\s*<li[^>]*>\s*<p[^>]*>另一项/);
    }
  });

  // remarkAlerts 会吃掉 [!TYPE] 后的换行，并在标记独占一段时移除该段：
  // 紧跟标记的空行不应留下多余的空行段落，而标题与正文之间的空行仍需保留。
  test("keeps blank-line preservation consistent inside alert blockquotes", () => {
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview
          content={"> [!NOTE]\n> 标题\n>\n> 正文\n\n> [!TIP]\n>\n> 只有正文"}
          renderHtml={renderHtml}
        />,
      );

      expect(markup).toMatch(
        /markdown-alert-title">.*?<\/p>\s*<p[^>]*>标题<\/p>\s*<p[^>]*>\s*<br\/>\s*<\/p>\s*<p[^>]*>正文/,
      );
      expect(markup).toMatch(/markdown-alert-title">.*?<\/p>\s*<p[^>]*>只有正文/);
      // 两个引用块之间的空行照常保留
      expect(markup).toMatch(/<\/div>\s*<p[^>]*>\s*<br\/>\s*<\/p>\s*<div class="markdown-alert/);
      expect(markup.match(/<br/g)).toHaveLength(2);
    }
  });

  // 围栏代码是一个整体节点：内部空行属于代码内容，不会被当成段落空行拆开
  test("keeps blank lines inside a code block as code", () => {
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview
          content={"```text\nline 1\n\nline 2\n\n\nline 3\n```"}
          renderHtml={renderHtml}
        />,
      );

      expect(markup).toMatch(/<pre[^>]*><code[^>]*>line 1\n\nline 2\n\n\nline 3\n*<\/code><\/pre>/);
      expect(markup).not.toContain("<br");
    }
  });

  test("keeps the code block intact when blank lines surround the fence", () => {
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview
          content={"before\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\nafter"}
          renderHtml={renderHtml}
        />,
      );

      // 围栏前后的空行各生成一个空行段落，且都在代码块容器之外
      expect(markup).toMatch(
        /before<\/p>\s*<p[^>]*>\s*<br\/>\s*<\/p>\s*<div class="markdown-code-block/,
      );
      expect(markup).toMatch(/<\/div>\s*<p[^>]*>\s*<br\/>\s*<\/p>\s*<p[^>]*>after<\/p>/);
      expect(markup.match(/<br/g)).toHaveLength(2);

      // 代码内容（含空行）原样留在 pre/code 里，工具栏仍在 pre 之后
      const preStart = markup.indexOf("<pre");
      const preEnd = markup.indexOf("</pre>");
      expect(markup.slice(preStart, preEnd)).toContain("const a = 1;\n\nconst b = 2;");
      expect(markup.slice(preStart, preEnd)).not.toContain("<br");
      const toolbarIndex = markup.indexOf("cm-md-code-toolbar");
      expect(toolbarIndex).toBeGreaterThan(preEnd);
      expect(toolbarIndex).toBeLessThan(markup.indexOf("</div>"));
    }
  });
});

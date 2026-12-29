// ===============================================================================================
// YAML Frontmatter 无损拆分与回拼 (editor/frontmatter)
// ===============================================================================================
// 职责：识别文档最开头的 `--- ... ---` YAML 元数据头，并在排版视图编辑正文时一字不差地保留或回拼。
// 边界：只做纯文本头部边界切分，不解析或校验 YAML 内部键值结构。

export interface FrontmatterParts {
  hasFrontmatter: boolean;
  rawPrefix: string; // 原始完整头部文本（含首尾 `---` 与紧随换行），未编辑时按字节原样回拼
  yamlBody: string; // 首尾 `---` 之间的 YAML 正文内容
  eol: string; // 原始换行符（`\n` 或 `\r\n`）
  trailingBreak: string; // 闭合 `---` 后紧跟的原始换行符（若文档紧接结束则为空字符串）
  body: string; // 剥离元数据头后交给排版编辑器的 Markdown 正文
}

export interface FrontmatterJoinState {
  hasFrontmatter: boolean;
  originalRawPrefix: string;
  yamlBody: string;
  eol: string;
  trailingBreak: string;
  edited: boolean;
}

// 兼容常规多行 Frontmatter（含 `\r\n`）以及空元数据块 `---\n---`
const FRONTMATTER_NON_EMPTY_PATTERN =
  /^---[ \t]*(\r?\n)([\s\S]*?)(\r?\n)---[ \t]*(\r?\n|$)/;
const FRONTMATTER_EMPTY_PATTERN = /^---[ \t]*(\r?\n)---[ \t]*(\r?\n|$)/;

/**
 * 从 Markdown 原文开头拆分出可选的 YAML Frontmatter 元数据头。
 *
 * 未检测到合法头部时，`hasFrontmatter` 为 `false` 且 `body` 等于原始全文。
 */
export function splitFrontmatter(markdown: string): FrontmatterParts {
  const emptyMatch = markdown.match(FRONTMATTER_EMPTY_PATTERN);
  if (emptyMatch) {
    const rawPrefix = emptyMatch[0];
    return {
      hasFrontmatter: true,
      rawPrefix,
      yamlBody: "",
      eol: emptyMatch[1],
      trailingBreak: emptyMatch[2],
      body: markdown.slice(rawPrefix.length),
    };
  }

  const match = markdown.match(FRONTMATTER_NON_EMPTY_PATTERN);
  if (!match) {
    return {
      hasFrontmatter: false,
      rawPrefix: "",
      yamlBody: "",
      eol: "\n",
      trailingBreak: "",
      body: markdown,
    };
  }

  const rawPrefix = match[0];
  return {
    hasFrontmatter: true,
    rawPrefix,
    yamlBody: match[2],
    eol: match[1],
    trailingBreak: match[4],
    body: markdown.slice(rawPrefix.length),
  };
}

/**
 * 将排版编辑器产出的 Markdown 正文与 YAML Frontmatter 回拼为完整文档。
 *
 * 若用户未编辑元数据区，直接沿用 `originalRawPrefix`，确保原始缩进、空格与换行符零损耗。
 */
export function joinFrontmatter(state: FrontmatterJoinState, body: string): string {
  if (!state.hasFrontmatter) {
    return body;
  }
  if (!state.edited) {
    return `${state.originalRawPrefix}${body}`;
  }
  const eol = state.eol || "\n";
  const closingBreak = state.trailingBreak || (body.length > 0 ? eol : "");
  if (state.yamlBody.length === 0) {
    return `---${eol}---${closingBreak}${body}`;
  }
  return `---${eol}${state.yamlBody}${eol}---${closingBreak}${body}`;
}

/** 返回大纲扫描应跳过的 Frontmatter 行数（无 Frontmatter 时返回 0）。 */
export function countFrontmatterLines(lines: readonly string[]): number {
  if (lines.length < 2 || !/^---[ \t]*$/.test(lines[0])) {
    return 0;
  }
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/.test(lines[i])) {
      return i + 1;
    }
  }
  return 0;
}

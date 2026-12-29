// ===============================================================================================
// Markdown 字数统计 (editor/wordCount)
// ===============================================================================================
// 职责：统计当前文档的可读字词数（汉字按字计数，英文、数字、版本号与路径按完整词计数）。
// 边界：剔除行首列表序号、图片、链接 URL 与 Markdown 标记符号，不额外触发外部解析器。

export interface WordCountStats {
  total: number;
  cjk: number;
  latin: number;
}

const ORDERED_LIST_PREFIX_PATTERN = /^[\t ]*\d+[.)]\s+/gm;
const FENCE_MARKER_PATTERN = /^[\t ]*(?:```|~~~)[^\n]*$/gm;
const IMAGE_SYNTAX_PATTERN = /!\[[^\]]*\]\([^)]*\)/g;
const LINK_SYNTAX_PATTERN = /\[([^\]]+)\]\([^)]*\)/g;
const HTML_TAG_PATTERN = /<[^>]+>/g;
const STANDALONE_UNDERSCORE_PATTERN = /(^|[^A-Za-z0-9])_+|_+([^A-Za-z0-9]|$)/g;
const INLINE_MARKUP_PATTERN = /`([^`]*)`|[>#*~|\[\]()]/g;

/** 仅匹配中日韩统一表意文字及扩展区间，不把中文全角标点误算为汉字。 */
const CJK_CHAR_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
/** 把版本号 (2.6.0)、小数 (1.75)、文件名 (README.md) 与路径视为单个完整词。 */
const LATIN_WORD_PATTERN = /[A-Za-z0-9]+(?:[.'’_/-][A-Za-z0-9]+)*/g;

/** 统计 Markdown 文档中的中文字符数、英文/数字词数及总计。 */
export function analyzeWordCount(markdown: string): WordCountStats {
  if (!markdown.trim()) {
    return { total: 0, cjk: 0, latin: 0 };
  }

  // 先清除围栏行、列表序号、图片和链接目标，再保留文件名与路径内部的连接符
  const cleaned = markdown
    .replace(FENCE_MARKER_PATTERN, " ")
    .replace(ORDERED_LIST_PREFIX_PATTERN, "")
    .replace(IMAGE_SYNTAX_PATTERN, " ")
    .replace(LINK_SYNTAX_PATTERN, "$1")
    .replace(HTML_TAG_PATTERN, " ")
    .replace(INLINE_MARKUP_PATTERN, (_match, codeContent?: string) =>
      codeContent !== undefined ? ` ${codeContent} ` : " "
    )
    .replace(STANDALONE_UNDERSCORE_PATTERN, "$1 $2");

  const cjkMatches = cleaned.match(CJK_CHAR_PATTERN);
  const cjk = cjkMatches ? cjkMatches.length : 0;

  const withoutCjk = cleaned.replace(CJK_CHAR_PATTERN, " ");
  const latinMatches = withoutCjk.match(LATIN_WORD_PATTERN);
  const latin = latinMatches ? latinMatches.length : 0;

  return {
    total: cjk + latin,
    cjk,
    latin,
  };
}

// ===============================================================================================
// Markdown 大纲提取器 (editor/outline)
// ===============================================================================================
// 职责：从 Markdown 原文提取 ATX 标题层级，供大纲浮层展示与跳转定位使用。
// 边界：跳过代码块围栏内的伪标题；不构造持久索引，随内容即时计算。

import { countFrontmatterLines } from "./frontmatter";

export interface OutlineItem {
  level: number;
  text: string;
  /** 在文档所有标题中的序号（用于排版视图按标题 DOM 顺序定位） */
  headingIndex: number;
  /** 源码中的 1-based 行号（用于源码视图滚动定位） */
  lineNumber: number;
}

const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_PATTERN = /^(\s*)(`{3,}|~{3,})/;

/** 提取文档大纲列表。 */
export function extractOutline(markdown: string): OutlineItem[] {
  const lines = markdown.split(/\r?\n/);
  const items: OutlineItem[] = [];
  const startIndex = countFrontmatterLines(lines);
  let inFence = false;
  let fenceChar = "";
  let fenceLength = 0;

  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(FENCE_PATTERN);

    if (fenceMatch) {
      const marker = fenceMatch[2];
      const ch = marker[0];
      const len = marker.length;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLength = len;
      } else if (ch === fenceChar && len >= fenceLength) {
        inFence = false;
      }
      continue;
    }

    if (inFence) {
      continue;
    }

    const headingMatch = line.match(HEADING_PATTERN);
    if (!headingMatch) {
      continue;
    }

    // 清理常见的行内装饰符号，让大纲文字更清爽
    const cleanText = headingMatch[2]
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .trim();

    if (!cleanText) {
      continue;
    }

    items.push({
      level: headingMatch[1].length,
      text: cleanText,
      headingIndex: items.length,
      lineNumber: i + 1,
    });
  }

  return items;
}

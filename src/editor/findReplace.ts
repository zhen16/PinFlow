// ===============================================================================================
// 跨模式查找与替换共享契约 (editor/findReplace)
// ===============================================================================================
// 职责：统一排版视图（ProseMirror）与源码视图（CodeMirror）的查找状态、匹配计数与操作接口。
// 边界：只提供纯文本子串定位与类型声明，具体高亮与替换由两个编辑器各自接入撤销栈完成。

export interface FindQueryState {
  query: string;
  caseSensitive: boolean;
}

export interface FindMatchSummary {
  total: number;
  activeIndex: number; // 0-based；无匹配时为 -1
}

export interface EditorFindHandle {
  findNext: () => void;
  findPrev: () => void;
  replaceCurrent: (replacement: string) => void;
  replaceAll: (replacement: string) => void;
  getSelectedText: () => string;
  focusEditor: () => void;
}

export interface TextMatchRange {
  from: number;
  to: number;
}

/** 在纯文本中查找全部不重叠的匹配区间（支持区分/忽略大小写）。 */
export function findStringRanges(
  source: string,
  query: string,
  caseSensitive: boolean
): TextMatchRange[] {
  if (!query) {
    return [];
  }
  const haystack = caseSensitive ? source : source.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const needleLen = needle.length;
  if (needleLen === 0) {
    return [];
  }

  const ranges: TextMatchRange[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needleLen) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx === -1) {
      break;
    }
    ranges.push({ from: idx, to: idx + needleLen });
    cursor = idx + needleLen;
  }
  return ranges;
}

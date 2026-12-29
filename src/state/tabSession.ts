// ===============================================================================================
// 标签会话数据结构与纯工具 (state/tabSession)
// ===============================================================================================
// 职责：定义标签页文档结构（TabDocument）、新建未落盘/欢迎标签、文件签名比对与最近打开列表清洗。
// 边界：目前仅承载数据结构与纯函数工具，不管理运行时多标签集合或发起 IPC 调用（切换、关闭等操作仍由 `App.tsx` 调度，后续随多窗口重构逐步下沉）。

import type { FileSignature } from "../bridge/files";

export interface TabDocument {
  id: string;
  path: string | null;
  fileName: string;
  pathSegments: string[];
  content: string;
  savedContent: string;
  isWelcome?: boolean;
  isWelcomeEdited?: boolean;
  diskSignature?: FileSignature | null;
  externalStatus?: "conflict" | "deleted" | null;
  externalDiskContent?: string | null;
  externalDiskSignature?: FileSignature | null;
  externalDeletedDismissed?: boolean;
  contentRevision?: number;
  keptModes?: { typeset?: boolean; source?: boolean }; // 内存中保活且内容未过期的编辑模式，不写入磁盘
}

export const MAX_RECENT_FILES = 10; // 最近打开文件上限 (条)

/** 比较两次磁盘文件元数据签名是否完全一致。 */
export function signaturesEqual(a: FileSignature | null | undefined, b: FileSignature): boolean {
  if (!a) {
    return false;
  }
  return a.exists === b.exists && a.modifiedMs === b.modifiedMs && a.len === b.len;
}

/** 构建一个新的未落盘草稿标签或欢迎引导标签。 */
export function buildUntitledTab(fileName: string, content = "", isWelcome = false): TabDocument {
  return {
    id: crypto.randomUUID(),
    path: null,
    fileName,
    pathSegments: [],
    content,
    savedContent: content,
    isWelcome,
    isWelcomeEdited: false,
  };
}

/** 对最近打开的文件路径去重、剔除空白并按上限裁剪。 */
export function normalizeRecentList(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_RECENT_FILES) {
      break;
    }
  }
  return result;
}

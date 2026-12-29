// ===============================================================================================
// 跨模式查找与替换状态管理 (state/useFindReplace)
// ===============================================================================================
// 职责：托管右上角悬浮查找与替换条的开关、输入、大小写、匹配计数与聚焦请求，并转发至当前激活编辑器句柄。
// 边界：不参与文档内容存储或全文匹配算法，只与编辑器暴露的 `EditorFindHandle` 通信。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EditorFindHandle, FindMatchSummary } from "../editor/findReplace";

const MAX_AUTO_SEED_SELECTION_LEN = 120; // 打开查找时自动带入选中文本的长度上限 (字符)

export function useFindReplace(activeTabId: string) {
  const [findOpen, setFindOpen] = useState(false);
  const [replaceExpanded, setReplaceExpanded] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findSummary, setFindSummary] = useState<FindMatchSummary>({ total: 0, activeIndex: -1 });
  const [findFocusSeq, setFindFocusSeq] = useState(0);
  const [findFocusTarget, setFindFocusTarget] = useState<"find" | "replace">("find");
  const editorFindHandleRef = useRef<EditorFindHandle | null>(null);
  const findOpenRef = useRef(findOpen);
  findOpenRef.current = findOpen;
  const findQueryRef = useRef(findQuery);
  findQueryRef.current = findQuery;

  useEffect(() => {
    if (!findOpen || !findQuery) {
      setFindSummary((prev) =>
        prev.total === 0 && prev.activeIndex === -1 ? prev : { total: 0, activeIndex: -1 }
      );
    }
  }, [activeTabId, findOpen, findQuery]);

  const activeFindQuery = useMemo(
    () => ({
      query: findOpen ? findQuery : "",
      caseSensitive: findCaseSensitive,
    }),
    [findCaseSensitive, findOpen, findQuery]
  );

  /** 若当前编辑器选中了单行短文本，打开查找时自动带入；否则保持上次状态（关前清空即为空）。 */
  const resolveSeedQuery = useCallback((): string | null => {
    const selected = editorFindHandleRef.current?.getSelectedText() ?? "";
    if (
      selected.length > 0 &&
      selected.length <= MAX_AUTO_SEED_SELECTION_LEN &&
      !/[\r\n]/.test(selected)
    ) {
      return selected;
    }
    return null;
  }, []);

  const openFind = useCallback(() => {
    const seeded = resolveSeedQuery();
    if (seeded !== null) {
      setFindQuery(seeded);
    }
    setFindOpen(true);
    setFindFocusTarget("find");
    setFindFocusSeq((seq) => seq + 1);
  }, [resolveSeedQuery]);

  const openFindReplace = useCallback(() => {
    const seeded = resolveSeedQuery();
    const effectiveQuery = seeded ?? findQueryRef.current;
    if (seeded !== null) {
      setFindQuery(seeded);
    }
    setFindOpen(true);
    setReplaceExpanded(true);
    setFindFocusTarget(effectiveQuery ? "replace" : "find");
    setFindFocusSeq((seq) => seq + 1);
  }, [resolveSeedQuery]);

  const closeFind = useCallback((options?: { restoreFocus?: boolean }) => {
    const wasOpen = findOpenRef.current;
    setFindOpen(false);
    if (wasOpen && options?.restoreFocus !== false) {
      window.requestAnimationFrame(() => {
        editorFindHandleRef.current?.focusEditor();
      });
    }
  }, []);

  const toggleCaseSensitive = useCallback(() => {
    setFindCaseSensitive((prev) => !prev);
  }, []);

  const toggleReplace = useCallback(() => {
    setReplaceExpanded((prev) => !prev);
  }, []);

  const findPrev = useCallback(() => {
    if (!findQueryRef.current) {
      return;
    }
    if (!findOpenRef.current) {
      setFindOpen(true);
      window.requestAnimationFrame(() => {
        editorFindHandleRef.current?.findPrev();
      });
      return;
    }
    editorFindHandleRef.current?.findPrev();
  }, []);

  const findNext = useCallback(() => {
    if (!findQueryRef.current) {
      return;
    }
    if (!findOpenRef.current) {
      setFindOpen(true);
      window.requestAnimationFrame(() => {
        editorFindHandleRef.current?.findNext();
      });
      return;
    }
    editorFindHandleRef.current?.findNext();
  }, []);

  const replaceCurrent = useCallback(() => {
    editorFindHandleRef.current?.replaceCurrent(replaceText);
  }, [replaceText]);

  const replaceAll = useCallback(() => {
    editorFindHandleRef.current?.replaceAll(replaceText);
  }, [replaceText]);

  return {
    findOpen,
    replaceExpanded,
    findQuery,
    replaceText,
    findCaseSensitive,
    findSummary,
    findFocusSeq,
    findFocusTarget,
    editorFindHandleRef,
    activeFindQuery,
    setFindQuery,
    setReplaceText,
    setFindSummary,
    openFind,
    openFindReplace,
    closeFind,
    toggleCaseSensitive,
    toggleReplace,
    findPrev,
    findNext,
    replaceCurrent,
    replaceAll,
  };
}

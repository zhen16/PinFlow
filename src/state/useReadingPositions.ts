// ===============================================================================================
// 阅读滚动进度记录 (state/useReadingPositions)
// ===============================================================================================
// 职责：管理会话内标签滚动比例与待随 `state.json` 统一落盘的最近 50 篇阅读进度（MRU 顺序）。
// 边界：不直接发起 IPC 写入；变更时通知外层统一调度 `state.json` 保存，避免与窗口/会话写入互相覆盖。

import { useCallback, useRef } from "react";
import type { ReadingPositionEntry } from "../bridge/settings";
import type { TabDocument } from "./tabSession";

const MAX_READING_POSITIONS = 50; // 持久化阅读进度上限 (篇)

export function useReadingPositions(
  rememberReadingPosition: boolean,
  onPersistedPositionsChange: () => void
) {
  const onChangeRef = useRef(onPersistedPositionsChange);
  onChangeRef.current = onPersistedPositionsChange;
  const sessionScrollRatiosRef = useRef<Map<string, number>>(new Map());
  // 持久化阅读进度按 MRU 顺序存放：最旧在前、最新在后，序列化时反转写入 `state.json`
  const persistedScrollRatiosRef = useRef<Map<string, number>>(new Map());

  const hydrateReadingPositions = useCallback((entries: ReadingPositionEntry[] | undefined) => {
    if (!entries) {
      return;
    }
    const restoredMap = new Map<string, number>();
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry.path && Number.isFinite(entry.ratio)) {
        restoredMap.delete(entry.path);
        restoredMap.set(entry.path, Math.max(0, Math.min(1, entry.ratio)));
      }
    }
    persistedScrollRatiosRef.current = restoredMap;
  }, []);

  const getReadingPositions = useCallback((): ReadingPositionEntry[] => {
    return Array.from(persistedScrollRatiosRef.current.entries())
      .reverse()
      .slice(0, MAX_READING_POSITIONS)
      .map(([path, ratio]) => ({ path, ratio }));
  }, []);

  const setPersistedReadingRatio = useCallback((filePath: string, ratio: number) => {
    const normalized = Math.round(Math.max(0, Math.min(1, ratio)) * 10_000) / 10_000;
    const map = persistedScrollRatiosRef.current;
    map.delete(filePath);
    map.set(filePath, normalized);
    while (map.size > MAX_READING_POSITIONS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      map.delete(oldestKey);
    }
    onChangeRef.current();
  }, []);

  const handleScrollRatioChange = useCallback(
    (tabId: string, filePath: string | null, ratio: number) => {
      sessionScrollRatiosRef.current.set(tabId, ratio);
      if (filePath && rememberReadingPosition) {
        setPersistedReadingRatio(filePath, ratio);
      }
    },
    [rememberReadingPosition, setPersistedReadingRatio]
  );

  const getInitialScrollRatio = useCallback(
    (tab: TabDocument): number => {
      const sessionRatio = sessionScrollRatiosRef.current.get(tab.id);
      if (sessionRatio !== undefined) {
        return sessionRatio;
      }
      if (tab.path && rememberReadingPosition) {
        return persistedScrollRatiosRef.current.get(tab.path) ?? 0;
      }
      return 0;
    },
    [rememberReadingPosition]
  );

  const getSessionScrollRatio = useCallback(
    (tabId: string) => sessionScrollRatiosRef.current.get(tabId),
    []
  );

  const deleteSessionScrollRatio = useCallback((tabId: string) => {
    sessionScrollRatiosRef.current.delete(tabId);
  }, []);

  const clearSessionScrollRatios = useCallback(() => {
    sessionScrollRatiosRef.current.clear();
  }, []);

  return {
    hydrateReadingPositions,
    getReadingPositions,
    setPersistedReadingRatio,
    handleScrollRatioChange,
    getInitialScrollRatio,
    getSessionScrollRatio,
    deleteSessionScrollRatio,
    clearSessionScrollRatios,
  };
}

// ===============================================================================================
// 外部改动冲突差异预览弹窗 (shell/ConflictDiffDialog)
// ===============================================================================================
// 职责：展示当前未保存内容与原文件最新版本的差异区块（双向进出场动效），提供「另存当前内容为新文件 / 重新载入原文件 / 忽略提醒」决策出口。
// 边界：只负责差异展示与触发回调，不直接读写磁盘。

import { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { computeConflictDiff, type DiffHunk } from "../editor/conflictDiff";
import type { Messages } from "../localization/composer";
import { getMotionDurationMs, useAnimatedPresence, type ResolvedMotion } from "../visual/motion";

export interface ConflictDiffDialogProps {
  open: boolean;
  fileName: string;
  currentContent: string;
  diskContent: string;
  resolvedMotion: ResolvedMotion;
  messages: Messages;
  onSaveCopy: () => void;
  onDismiss: () => void;
  onLoadDisk: () => void;
  onClose: () => void;
}

interface RenderedHunk {
  key: string;
  hunk: DiffHunk;
  closing: boolean;
}

/** 生成稳定且能区分区块内容变化的键，让未变区块保持原位，增删或变化区块各自触发进出场动效。 */
function getHunkKey(hunk: DiffHunk): string {
  const fingerprint = hunk.lines.map((line) => `${line.kind}:${line.text}`).join("\n");
  return `${hunk.currentStart}:${hunk.diskStart}:${fingerprint}`;
}

export function ConflictDiffDialog({
  open,
  fileName,
  currentContent,
  diskContent,
  resolvedMotion,
  messages,
  onSaveCopy,
  onDismiss,
  onLoadDisk,
  onClose,
}: ConflictDiffDialogProps) {
  const panelDurationMs = getMotionDurationMs(resolvedMotion, "panel");
  const { mounted, closing } = useAnimatedPresence(open, panelDurationMs);
  const [renderedHunks, setRenderedHunks] = useState<RenderedHunk[]>([]);
  const cleanupTimerRef = useRef<number | null>(null);

  const diff = useMemo(
    () => (mounted ? computeConflictDiff(currentContent, diskContent, 2) : null),
    [mounted, currentContent, diskContent]
  );

  useEffect(() => {
    return () => {
      if (cleanupTimerRef.current !== null) {
        window.clearTimeout(cleanupTimerRef.current);
      }
    };
  }, []);

  // 弹窗开启期间外部继续增删改动时，保留退场旧区块直至大面板动画播完，确保列表双向平滑过渡
  useEffect(() => {
    if (!mounted) {
      if (cleanupTimerRef.current !== null) {
        window.clearTimeout(cleanupTimerRef.current);
        cleanupTimerRef.current = null;
      }
      setRenderedHunks([]);
      return;
    }
    if (!open || !diff) {
      return;
    }

    const nextEntries = diff.hunks.map((hunk) => ({
      key: getHunkKey(hunk),
      hunk,
    }));

    if (panelDurationMs <= 0) {
      if (cleanupTimerRef.current !== null) {
        window.clearTimeout(cleanupTimerRef.current);
        cleanupTimerRef.current = null;
      }
      setRenderedHunks(nextEntries.map((entry) => ({ ...entry, closing: false })));
      return;
    }

    setRenderedHunks((prev) => {
      if (prev.length === 0) {
        return nextEntries.map((entry) => ({ ...entry, closing: false }));
      }
      const nextKeys = new Set(nextEntries.map((entry) => entry.key));
      const merged: RenderedHunk[] = [];
      let hasClosing = false;

      for (const existing of prev) {
        if (!nextKeys.has(existing.key)) {
          merged.push({ ...existing, closing: true });
          hasClosing = true;
        }
      }
      for (const entry of nextEntries) {
        merged.push({ key: entry.key, hunk: entry.hunk, closing: false });
      }
      // 按原文件/当前行号排序，确保退场旧块就地收起而不突然跳到底部或顶部
      merged.sort((a, b) => {
        if (a.hunk.currentStart !== b.hunk.currentStart) {
          return a.hunk.currentStart - b.hunk.currentStart;
        }
        return a.hunk.diskStart - b.hunk.diskStart;
      });

      if (hasClosing) {
        if (cleanupTimerRef.current !== null) {
          window.clearTimeout(cleanupTimerRef.current);
        }
        cleanupTimerRef.current = window.setTimeout(() => {
          cleanupTimerRef.current = null;
          setRenderedHunks((current) => current.filter((item) => !item.closing));
        }, panelDurationMs);
      }

      return merged;
    });
  }, [diff, mounted, open, panelDurationMs]);

  if (!mounted || !diff) {
    return null;
  }

  const handleClose = () => {
    if (!closing) {
      onClose();
    }
  };

  return (
    <div
      className="arolia-modal-backdrop"
      data-closing={closing || undefined}
      onClick={handleClose}
    >
      <div
        className="arolia-diff-modal"
        role="dialog"
        aria-modal="true"
        aria-label={messages.conflictDiffTitle(fileName)}
        data-closing={closing || undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="arolia-diff-header">
          <div className="arolia-diff-title-group">
            <h2 className="arolia-diff-title">{messages.conflictDiffTitle(fileName)}</h2>
            <div className="arolia-diff-legend">
              <span className="arolia-diff-legend-item" data-kind="removed">
                − {messages.conflictLegendCurrent}
              </span>
              <span className="arolia-diff-legend-item" data-kind="added">
                + {messages.conflictLegendDisk}
              </span>
              <span className="arolia-diff-stats">
                {messages.conflictStatsLabel(diff.removedCount, diff.addedCount)}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="arolia-icon-btn"
            aria-label={messages.closeLabel}
            onClick={handleClose}
          >
            <X size={15} strokeWidth={2} />
          </button>
        </div>

        <div className="arolia-diff-body">
          {renderedHunks.length === 0 ? (
            <div className="arolia-diff-empty">{messages.conflictNoVisibleDiff}</div>
          ) : (
            renderedHunks.map((item) => (
              <div
                key={item.key}
                className="arolia-diff-hunk-wrap"
                data-closing={item.closing || undefined}
                aria-hidden={item.closing || undefined}
              >
                <div className="arolia-diff-hunk-inner">
                  <div className="arolia-diff-hunk">
                    <div className="arolia-diff-hunk-head">
                      @@ L{item.hunk.currentStart} → L{item.hunk.diskStart} @@
                    </div>
                    {item.hunk.lines.map((line, lineIdx) => (
                      <div
                        key={`${item.key}-${lineIdx}`}
                        className="arolia-diff-line"
                        data-kind={line.kind}
                      >
                        <span className="arolia-diff-gutter">
                          {line.kind === "removed" ? "−" : line.kind === "added" ? "+" : " "}
                        </span>
                        <span className="arolia-diff-text">{line.text || " "}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="arolia-diff-actions">
          <button type="button" className="arolia-btn" onClick={onSaveCopy}>
            {messages.conflictSaveCopyBtn}
          </button>
          <div className="arolia-diff-actions-right">
            <button
              type="button"
              className="arolia-btn arolia-btn-primary"
              onClick={onLoadDisk}
            >
              {messages.conflictLoadDiskBtn}
            </button>
            <button type="button" className="arolia-btn" onClick={onDismiss}>
              {messages.externalDismissBtn}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

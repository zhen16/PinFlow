// ===============================================================================================
// 跨模式悬浮查找与替换条 (shell/FindReplaceBar)
// ===============================================================================================
// 职责：为排版视图与源码视图提供统一的右上角轻量查找/替换交互界面，切换视图不丢失搜索状态。
// 边界：只托管输入框与指令按钮，实际全文匹配高亮、滚动跳转与替换写入由当前激活编辑器执行。

import { useEffect, useRef } from "react";
import { ChevronDown, ChevronRight, ChevronUp, X } from "lucide-react";
import type { FindMatchSummary } from "../editor/findReplace";
import type { Messages } from "../localization/composer";
import { getMotionDurationMs, useAnimatedPresence, type ResolvedMotion } from "../visual/motion";
import { Tooltip } from "./Tooltip";

export interface FindReplaceBarProps {
  open: boolean;
  showReplace: boolean;
  query: string;
  replaceText: string;
  caseSensitive: boolean;
  summary: FindMatchSummary;
  focusRequestSeq: number;
  focusTarget: "find" | "replace";
  resolvedMotion: ResolvedMotion;
  messages: Messages;
  onQueryChange: (nextQuery: string) => void;
  onReplaceTextChange: (nextText: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleReplace: () => void;
  onFindPrev: () => void;
  onFindNext: () => void;
  onReplaceCurrent: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}

export function FindReplaceBar({
  open,
  showReplace,
  query,
  replaceText,
  caseSensitive,
  summary,
  focusRequestSeq,
  focusTarget,
  resolvedMotion,
  messages,
  onQueryChange,
  onReplaceTextChange,
  onToggleCaseSensitive,
  onToggleReplace,
  onFindPrev,
  onFindNext,
  onReplaceCurrent,
  onReplaceAll,
  onClose,
}: FindReplaceBarProps) {
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);
  const microDurationMs = getMotionDurationMs(resolvedMotion, "micro");
  const { mounted, closing } = useAnimatedPresence(open, microDurationMs);

  useEffect(() => {
    if (!open || focusRequestSeq === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      const target =
        focusTarget === "replace" && showReplace ? replaceInputRef.current : findInputRef.current;
      target?.focus();
      target?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [focusRequestSeq, focusTarget, open, showReplace]);

  if (!mounted) {
    return null;
  }

  const hasMatches = summary.total > 0;
  const countLabel =
    query.length === 0
      ? ""
      : hasMatches
        ? `${summary.activeIndex + 1} / ${summary.total}`
        : messages.findNoMatches;

  return (
    <div
      className="arolia-findbar"
      role="search"
      aria-label={messages.findPlaceholder}
      data-closing={closing || undefined}
    >
      <div className="arolia-findbar-row">
        <Tooltip content={messages.findToggleReplaceTooltip} side="bottom">
          <button
            type="button"
            className="arolia-findbar-icon-btn"
            aria-label={messages.findToggleReplaceTooltip}
            aria-expanded={showReplace}
            onClick={onToggleReplace}
          >
            <ChevronRight
              size={13}
              strokeWidth={2}
              className="arolia-findbar-chevron"
              data-expanded={showReplace}
            />
          </button>
        </Tooltip>

        <div className="arolia-findbar-input-wrap">
          <input
            ref={findInputRef}
            type="text"
            className="arolia-findbar-input arolia-findbar-find-input"
            value={query}
            placeholder={messages.findPlaceholder}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (event.shiftKey) {
                  onFindPrev();
                } else {
                  onFindNext();
                }
              }
            }}
          />
          <span
            className="arolia-findbar-count"
            data-visible={query.length > 0 || undefined}
            data-empty={!hasMatches || undefined}
            aria-live="polite"
          >
            {countLabel}
          </span>
        </div>

        <Tooltip content={messages.findCaseSensitiveTooltip} side="bottom">
          <button
            type="button"
            className="arolia-findbar-case-btn"
            data-active={caseSensitive}
            aria-pressed={caseSensitive}
            aria-label={messages.findCaseSensitiveTooltip}
            onClick={onToggleCaseSensitive}
          >
            Aa
          </button>
        </Tooltip>

        <Tooltip content={messages.findPreviousTooltip} side="bottom">
          <button
            type="button"
            className="arolia-findbar-icon-btn"
            aria-label={messages.findPreviousTooltip}
            disabled={!hasMatches}
            onClick={onFindPrev}
          >
            <ChevronUp size={14} strokeWidth={2} />
          </button>
        </Tooltip>

        <Tooltip content={messages.findNextTooltip} side="bottom">
          <button
            type="button"
            className="arolia-findbar-icon-btn"
            aria-label={messages.findNextTooltip}
            disabled={!hasMatches}
            onClick={onFindNext}
          >
            <ChevronDown size={14} strokeWidth={2} />
          </button>
        </Tooltip>

        <Tooltip content={messages.closeLabel} side="bottom">
          <button
            type="button"
            className="arolia-findbar-icon-btn"
            aria-label={messages.closeLabel}
            onClick={onClose}
          >
            <X size={13} strokeWidth={2} />
          </button>
        </Tooltip>
      </div>

      <div
        className="arolia-findbar-replace-wrap"
        data-open={showReplace}
        aria-hidden={!showReplace}
      >
        <div className="arolia-findbar-replace-inner">
          <div className="arolia-findbar-row arolia-findbar-replace-row">
            <span className="arolia-findbar-spacer" aria-hidden="true" />
            <input
              ref={replaceInputRef}
              type="text"
              className="arolia-findbar-input"
              value={replaceText}
              placeholder={messages.replacePlaceholder}
              spellCheck={false}
              autoComplete="off"
              tabIndex={showReplace ? undefined : -1}
              onChange={(event) => onReplaceTextChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  onClose();
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  if (event.metaKey || event.ctrlKey) {
                    onReplaceAll();
                  } else {
                    onReplaceCurrent();
                  }
                }
              }}
            />
            <div className="arolia-findbar-replace-actions">
              <Tooltip content={messages.replaceOneTooltip} side="bottom">
                <button
                  type="button"
                  className="arolia-findbar-action-btn"
                  disabled={!hasMatches}
                  tabIndex={showReplace ? undefined : -1}
                  onClick={onReplaceCurrent}
                >
                  {messages.replaceOneBtn}
                </button>
              </Tooltip>
              <Tooltip content={messages.replaceAllTooltip} side="bottom">
                <button
                  type="button"
                  className="arolia-findbar-action-btn"
                  disabled={!hasMatches}
                  tabIndex={showReplace ? undefined : -1}
                  onClick={onReplaceAll}
                >
                  {messages.replaceAllBtn}
                </button>
              </Tooltip>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

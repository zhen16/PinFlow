// ===============================================================================================
// 底部静默路径与状态栏 (shell/PathBar)
// ===============================================================================================
// 职责：左侧只读展示当前文档磁盘路径；右侧按设置开关提供复制路径、文件管理器定位与字数统计。
// 边界：左侧路径纯展示不导航，所有小工具均为可选且在草稿文档上自动隐藏路径操作。

import { Fragment } from "react";
import type { WordCountStats } from "../editor/wordCount";
import type { Messages } from "../localization/composer";
import { Tooltip } from "./Tooltip";

export interface PathBarProps {
  showPath: boolean;
  showCopyPath: boolean;
  showRevealInFileManager: boolean;
  showWordCount: boolean;
  filePath: string | null;
  segments: string[];
  fallbackLabel: string;
  wordStats: WordCountStats;
  messages: Messages;
  onCopyPath: (path: string) => void;
  onRevealInFileManager: (path: string) => void;
}

/** 贴近 macOS SF Symbols `doc.on.doc` 比例的圆润双页复制图标。 */
function CopyPathIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.25" y="4.75" width="7.5" height="9.25" rx="2" />
      <path d="M10.75 4.75V3.75a1.75 1.75 0 0 0-1.75-1.75H4.75A1.75 1.75 0 0 0 3 3.75v7a1.75 1.75 0 0 0 1.75 1.75h.5" />
    </svg>
  );
}

/** 贴近 macOS SF Symbols `folder` 比例的圆润文件夹图标。 */
function RevealFolderIcon() {
  return (
    <svg
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 5.25V11.5A1.75 1.75 0 0 0 3.75 13.25h8.5A1.75 1.75 0 0 0 14 11.5V6.25a1.75 1.75 0 0 0-1.75-1.75H7.9a1.4 1.4 0 0 1-1.06-.48l-.52-.6A1.4 1.4 0 0 0 5.26 3H3.75A1.75 1.75 0 0 0 2 4.75v.5Z" />
      <path d="M2 6.25h12" />
    </svg>
  );
}

export function PathBar({
  showPath,
  showCopyPath,
  showRevealInFileManager,
  showWordCount,
  filePath,
  segments,
  fallbackLabel,
  wordStats,
  messages,
  onCopyPath,
  onRevealInFileManager,
}: PathBarProps) {
  const hasRightTools =
    (showCopyPath && Boolean(filePath)) ||
    (showRevealInFileManager && Boolean(filePath)) ||
    showWordCount;
  const visible = showPath || hasRightTools;

  return (
    <footer
      className="arolia-pathbar"
      data-visible={visible}
      aria-hidden={!visible}
      aria-label={messages.statusBarAriaLabel}
    >
      <div className="arolia-pathbar-left">
        {showPath &&
          (segments.length === 0 ? (
            fallbackLabel ? <span>{fallbackLabel}</span> : null
          ) : (
            segments.map((segment, index) => {
              const isLast = index === segments.length - 1;
              return (
                <Fragment key={`${segment}-${index}`}>
                  {index > 0 && (
                    <span className="arolia-pathbar-sep" aria-hidden="true">
                      ›
                    </span>
                  )}
                  <span className={isLast ? "arolia-pathbar-current" : undefined}>
                    {segment}
                  </span>
                </Fragment>
              );
            })
          ))}
      </div>

      {hasRightTools && (
        <div className="arolia-pathbar-right">
          {showCopyPath && filePath && (
            <Tooltip content={messages.copyPathTooltip} side="top">
              <button
                type="button"
                className="arolia-pathbar-action"
                aria-label={messages.copyPathTooltip}
                onClick={() => onCopyPath(filePath)}
              >
                <CopyPathIcon />
              </button>
            </Tooltip>
          )}

          {showRevealInFileManager && filePath && (
            <Tooltip content={messages.revealInFileManagerTooltip} side="top">
              <button
                type="button"
                className="arolia-pathbar-action"
                aria-label={messages.revealInFileManagerTooltip}
                onClick={() => onRevealInFileManager(filePath)}
              >
                <RevealFolderIcon />
              </button>
            </Tooltip>
          )}

          {showWordCount && (
            <Tooltip
              content={messages.wordCountDetailTooltip(wordStats.cjk, wordStats.latin)}
              side="top"
            >
              <span className="arolia-pathbar-stat">
                {messages.wordCountLabel(wordStats.total)}
              </span>
            </Tooltip>
          )}
        </div>
      )}
    </footer>
  );
}

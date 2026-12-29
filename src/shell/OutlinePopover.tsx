// ===============================================================================================
// 按需大纲浮层 (shell/OutlinePopover)
// ===============================================================================================
// 职责：在右上角浮动呈现当前文档的标题目录，跟随阅读位置高亮并在点击时跳转。
// 边界：常驻挂载并通过 `data-open` 做双向滑入/滑出，不占据正文布局空间。

import { X } from "lucide-react";
import type { OutlineItem } from "../editor/outline";
import type { Messages } from "../localization/composer";

export interface OutlinePopoverProps {
  open: boolean;
  items: OutlineItem[];
  activeIndex: number | null;
  messages: Messages;
  onSelectHeading: (item: OutlineItem) => void;
  onClose: () => void;
}

export function OutlinePopover({
  open,
  items,
  activeIndex,
  messages,
  onSelectHeading,
  onClose,
}: OutlinePopoverProps) {
  return (
    <aside
      className="arolia-outline-popover"
      aria-label={messages.outlineTitle}
      data-open={open}
      aria-hidden={!open}
    >
      <div className="arolia-outline-header">
        <span>{messages.outlineTitle}</span>
        <button
          type="button"
          className="arolia-icon-btn"
          aria-label={messages.closeLabel}
          tabIndex={open ? 0 : -1}
          onClick={onClose}
        >
          <X size={13} strokeWidth={2} />
        </button>
      </div>

      {items.length === 0 ? (
        <div className="arolia-outline-empty">{messages.outlineEmpty}</div>
      ) : (
        <div className="arolia-outline-list">
          {items.map((item) => (
            <button
              key={`${item.lineNumber}-${item.headingIndex}`}
              type="button"
              className="arolia-outline-item"
              data-level={item.level}
              data-current={item.headingIndex === activeIndex}
              tabIndex={open ? 0 : -1}
              onClick={() => onSelectHeading(item)}
            >
              {item.text}
            </button>
          ))}
        </div>
      )}
    </aside>
  );
}

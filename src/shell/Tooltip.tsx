// ===============================================================================================
// 全局统一悬停提示 (shell/Tooltip)
// ===============================================================================================
// 职责：用一致的延迟时间、圆润圆角与窗口边缘防裁切逻辑，替代原生浏览器 `title` 提示。
// 边界：只在悬停超过阈值后通过 Portal 挂载提示浮层，不干扰子元素的键盘或指针事件。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/** 全应用统一的悬停提示显示延迟 (ms)，避免鼠标快速掠过时闪烁。 */
export const TOOLTIP_SHOW_DELAY_MS = 500;
const EDGE_PADDING_PX = 10;
const TRIGGER_GAP_PX = 7;

export type TooltipSide = "top" | "bottom";

export interface TooltipProps {
  content: string;
  side?: TooltipSide;
  children: ReactNode;
}

interface PositionedTooltip {
  text: string;
  left: number;
  top: number;
  place: TooltipSide;
}

/** 根据触发区域或鼠标选框计算不越界的气泡初始锚点。 */
export function computeTooltipAnchor(
  anchorRect: DOMRect,
  preferredSide: TooltipSide
): { centerX: number; topY: number; bottomY: number; place: TooltipSide } {
  const spaceAbove = anchorRect.top;
  const spaceBelow = window.innerHeight - anchorRect.bottom;
  let place: TooltipSide = preferredSide;
  if (preferredSide === "top" && spaceAbove < 38 && spaceBelow > spaceAbove) {
    place = "bottom";
  } else if (preferredSide === "bottom" && spaceBelow < 38 && spaceAbove > spaceBelow) {
    place = "top";
  }

  return {
    centerX: anchorRect.left + anchorRect.width / 2,
    topY: anchorRect.top - TRIGGER_GAP_PX,
    bottomY: anchorRect.bottom + TRIGGER_GAP_PX,
    place,
  };
}

/** 供 Portal 浮层共用：自动按视口左右宽度钳制横坐标，防止靠近边缘时被裁切。 */
export function TooltipBubble({
  text,
  centerX,
  topY,
  bottomY,
  place,
}: {
  text: string;
  centerX: number;
  topY: number;
  bottomY: number;
  place: TooltipSide;
}) {
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: centerX,
    top: place === "top" ? topY : bottomY,
  });

  useLayoutEffect(() => {
    const el = bubbleRef.current;
    if (!el) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const minLeft = EDGE_PADDING_PX;
    const maxLeft = Math.max(EDGE_PADDING_PX, window.innerWidth - rect.width - EDGE_PADDING_PX);
    const clampedLeft = Math.min(maxLeft, Math.max(minLeft, centerX - rect.width / 2));
    const top =
      place === "top"
        ? Math.max(EDGE_PADDING_PX, topY - rect.height)
        : Math.min(window.innerHeight - rect.height - EDGE_PADDING_PX, bottomY);

    setCoords({ left: clampedLeft, top });
  }, [text, centerX, topY, bottomY, place]);

  return createPortal(
    <div
      ref={bubbleRef}
      className="arolia-tooltip"
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      role="tooltip"
    >
      {text}
    </div>,
    document.body
  );
}

export function Tooltip({ content, side = "top", children }: TooltipProps) {
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const [visible, setVisible] = useState<PositionedTooltip | null>(null);

  const clearPending = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setVisible(null);
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!visible) {
      return;
    }
    window.addEventListener("blur", clearPending);
    window.addEventListener("scroll", clearPending, true);
    return () => {
      window.removeEventListener("blur", clearPending);
      window.removeEventListener("scroll", clearPending, true);
    };
  }, [clearPending, visible]);

  const handleMouseEnter = () => {
    if (!content.trim()) {
      return;
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      const el = triggerRef.current;
      if (!el) {
        return;
      }
      const anchor = computeTooltipAnchor(el.getBoundingClientRect(), side);
      setVisible({
        text: content,
        left: anchor.centerX,
        top: anchor.place === "top" ? anchor.topY : anchor.bottomY,
        place: anchor.place,
      });
    }, TOOLTIP_SHOW_DELAY_MS);
  };

  return (
    <span
      ref={triggerRef}
      className="arolia-tooltip-trigger"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={clearPending}
      onMouseDown={clearPending}
    >
      {children}
      {visible &&
        triggerRef.current &&
        (() => {
          const anchor = computeTooltipAnchor(triggerRef.current.getBoundingClientRect(), side);
          return (
            <TooltipBubble
              text={visible.text}
              centerX={anchor.centerX}
              topY={anchor.topY}
              bottomY={anchor.bottomY}
              place={anchor.place}
            />
          );
        })()}
    </span>
  );
}

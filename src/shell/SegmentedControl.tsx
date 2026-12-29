// ===============================================================================================
// 带实体滑块的分段切换控件 (shell/SegmentedControl)
// ===============================================================================================
// 职责：为顶栏「排版 / 源码」与设置弹窗各分段选项提供统一的实体滑动白块动效。
// 边界：仅计算选中项位置与宽度，不含业务逻辑；首次渲染无飞入闪烁，语言变更自动重测尺寸。

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface SegmentedOption<T extends string | number> {
  value: T;
  label: string;
}

export interface SegmentedControlProps<T extends string | number> {
  options: SegmentedOption<T>[];
  value: T;
  ariaLabel?: string;
  compact?: boolean;
  className?: string;
  onChange: (value: T) => void;
}

interface IndicatorMetrics {
  left: number;
  width: number;
  visible: boolean;
}

export function SegmentedControl<T extends string | number>({
  options,
  value,
  ariaLabel,
  compact = false,
  className,
  onChange,
}: SegmentedControlProps<T>) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [ready, setReady] = useState(false);
  const [metrics, setMetrics] = useState<IndicatorMetrics>({
    left: 0,
    width: 0,
    visible: false,
  });

  const measure = useCallback(() => {
    const activeIndex = options.findIndex((item) => item.value === value);
    const activeEl = activeIndex >= 0 ? itemRefs.current[activeIndex] : null;
    if (!activeEl) {
      setMetrics((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const nextLeft = activeEl.offsetLeft;
    const nextWidth = activeEl.offsetWidth;
    setMetrics((prev) => {
      if (prev.visible && prev.left === nextLeft && prev.width === nextWidth) {
        return prev;
      }
      return { left: nextLeft, width: nextWidth, visible: true };
    });
  }, [options, value]);

  useLayoutEffect(() => {
    measure();
  }, [measure]);

  // 首次测量后下一帧再开启动效，避免初次出现时滑块从最左端滑入
  useEffect(() => {
    const rafId = window.requestAnimationFrame(() => {
      setReady(true);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) {
      return;
    }
    const observer = new ResizeObserver(() => measure());
    observer.observe(track);
    return () => observer.disconnect();
  }, [measure]);

  const rootClassName = [
    "arolia-segmented",
    compact ? "arolia-segmented-compact" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={trackRef}
      className={rootClassName}
      role="group"
      aria-label={ariaLabel}
      data-ready={ready}
    >
      {metrics.visible && (
        <span
          className="arolia-segmented-indicator"
          style={{
            width: `${metrics.width}px`,
            transform: `translateX(${metrics.left}px)`,
          }}
          aria-hidden="true"
        />
      )}

      {options.map((item, index) => (
        <button
          key={String(item.value)}
          ref={(el) => {
            itemRefs.current[index] = el;
          }}
          type="button"
          className="arolia-segmented-item"
          data-active={value === item.value}
          onClick={() => onChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

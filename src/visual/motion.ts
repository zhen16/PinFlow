// ===============================================================================================
// 三档动效节拍与退场驻留工具 (visual/motion)
// ===============================================================================================
// 职责：为全应用提供与 `tokens.css` 完全对齐的动画时长表，以及弹窗/下拉框退场期间的挂载控制。
// 边界：只管理动效时长数值与动画生命周期状态，不直接操作具体 DOM 样式或业务逻辑。

import { useEffect, useState } from "react";

export type ResolvedMotion = "reduced" | "standard" | "lively";
export type MotionTier = "micro" | "panel";

/** 与 `src/visual/tokens.css` 中两级动效节拍保持一比一同步的毫秒时长表。 */
export const MOTION_DURATIONS_MS: Record<ResolvedMotion, Record<MotionTier, number>> = {
  reduced: { micro: 0, panel: 0 },
  standard: { micro: 120, panel: 180 },
  lively: { micro: 170, panel: 300 },
};

/** 获取指定解析档位和节拍等级对应的动效毫秒数。 */
export function getMotionDurationMs(motion: ResolvedMotion, tier: MotionTier): number {
  return MOTION_DURATIONS_MS[motion][tier];
}

/** 控制弹层或菜单的显隐挂载周期：关闭时在动效时长内维持挂载并标记 `closing`，在减弱档（0ms）立刻卸载。 */
export function useAnimatedPresence(
  open: boolean,
  durationMs: number
): { mounted: boolean; closing: boolean } {
  const [stayingMounted, setStayingMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setStayingMounted(true);
      return;
    }
    if (!stayingMounted) {
      return;
    }
    if (durationMs <= 0) {
      setStayingMounted(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setStayingMounted(false);
    }, durationMs);
    return () => window.clearTimeout(timer);
  }, [open, durationMs, stayingMounted]);

  const activeClosing = !open && stayingMounted && durationMs > 0;
  return {
    mounted: open || activeClosing,
    closing: activeClosing,
  };
}

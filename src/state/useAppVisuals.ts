// ===============================================================================================
// 全局外观、动效、语言与首帧显窗同步 (state/useAppVisuals)
// ===============================================================================================
// 职责：监听系统深浅色与减弱动效偏好，派生产物（locale/messages/welcome），同步 CSS 变量令牌、系统菜单语言与首帧显窗。
// 边界：不持有文档标签或磁盘读写逻辑，仅依据传入的应用设置与就绪态驱动表现层。

import { useEffect, useMemo, useRef, useState } from "react";
import {
  detectDesktopPlatform,
  isTauriRuntime,
  showMainWindow,
  syncAppMenu,
} from "../bridge/platform";
import { getMessages, getWelcomeMarkdown, resolveLocale } from "../localization/composer";
import { getMotionDurationMs } from "../visual/motion";
import {
  applyRootVisuals,
  resolveMotion,
  resolveTheme,
  type AppSettings,
  type ThemePreference,
} from "./appSettings";

export function useAppVisuals(settings: AppSettings, configReady: boolean) {
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false
  );
  const [systemReducedMotion, setSystemReducedMotion] = useState<boolean>(() =>
    typeof window !== "undefined"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false
  );

  const themeSwitchTimerRef = useRef<number | null>(null);
  const prevThemeStateRef = useRef<{
    pref: ThemePreference;
    resolved: "light" | "dark";
  } | null>(null);

  const locale = useMemo(() => resolveLocale(settings.language), [settings.language]);
  const messages = useMemo(() => getMessages(locale), [locale]);
  const welcomeMarkdown = useMemo(() => getWelcomeMarkdown(locale), [locale]);
  const resolvedTheme = resolveTheme(settings.theme, systemDark);
  const resolvedMotion = resolveMotion(settings.motionPreset, systemReducedMotion);

  // 同步当前运行平台标记至根节点，供样式表按平台适配顶栏留白与滚动条
  useEffect(() => {
    document.documentElement.dataset.platform = detectDesktopPlatform();
  }, []);

  // 选择“跟随系统”时，系统切换深浅外观或减弱动态效果后同步更新页面
  useEffect(() => {
    const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const darkListener = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    const motionListener = (event: MediaQueryListEvent) => setSystemReducedMotion(event.matches);
    darkQuery.addEventListener("change", darkListener);
    motionQuery.addEventListener("change", motionListener);
    return () => {
      darkQuery.removeEventListener("change", darkListener);
      motionQuery.removeEventListener("change", motionListener);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (themeSwitchTimerRef.current !== null) {
        window.clearTimeout(themeSwitchTimerRef.current);
      }
    };
  }, []);

  // 把外观、动态效果与排版令牌实时同步到页面根节点；手动切明暗外观时叠加受控颜色淡变
  useEffect(() => {
    const root = document.documentElement;
    const prevTheme = prevThemeStateRef.current;
    const shouldCrossFade =
      configReady &&
      prevTheme !== null &&
      prevTheme.pref !== settings.theme &&
      prevTheme.resolved !== resolvedTheme &&
      resolvedMotion !== "reduced";

    if (shouldCrossFade) {
      if (themeSwitchTimerRef.current !== null) {
        window.clearTimeout(themeSwitchTimerRef.current);
      }
      root.dataset.themeSwitching = "true";
      // 先提交过渡属性再翻写主题变量，确保 WebKit 在单帧内触发颜色交叉淡变
      void root.offsetHeight;
      applyRootVisuals(resolvedTheme, resolvedMotion, settings);
      themeSwitchTimerRef.current = window.setTimeout(() => {
        delete document.documentElement.dataset.themeSwitching;
        themeSwitchTimerRef.current = null;
      }, getMotionDurationMs(resolvedMotion, "panel") + 40);
    } else {
      applyRootVisuals(resolvedTheme, resolvedMotion, settings);
    }

    if (configReady) {
      prevThemeStateRef.current = {
        pref: settings.theme,
        resolved: resolvedTheme,
      };
    }
  }, [configReady, resolvedMotion, resolvedTheme, settings]);

  // 首帧配置应用并完成首次布局绘制后，再安全显示主窗口，消除启动字号闪跳
  useEffect(() => {
    if (!configReady || !isTauriRuntime()) {
      return;
    }
    let cancelled = false;
    let rafInner = 0;
    const rafOuter = window.requestAnimationFrame(() => {
      rafInner = window.requestAnimationFrame(() => {
        if (!cancelled) {
          void showMainWindow().catch(() => {});
        }
      });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafOuter);
      if (rafInner !== 0) {
        window.cancelAnimationFrame(rafInner);
      }
    };
  }, [configReady]);

  // 界面语言变化时实时同步 macOS / 系统原生菜单栏
  useEffect(() => {
    if (!configReady) {
      return;
    }
    void syncAppMenu(locale).catch(() => {});
  }, [configReady, locale]);

  return {
    locale,
    messages,
    welcomeMarkdown,
    resolvedTheme,
    resolvedMotion,
  };
}

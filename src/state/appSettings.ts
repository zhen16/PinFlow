// ===============================================================================================
// 应用设置模型与视觉令牌同步 (state/appSettings)
// ===============================================================================================
// 职责：集中定义应用设置类型（AppSettings）、默认值、排版参数上下界，以及将设置写入文档根节点的纯函数。
// 边界：只承载前端展示与交互所需的设置定义，不直接读写磁盘；`config.json` 的权威校验与落盘由 Rust 后端负责。

import type { AppConfig, AutoSaveDelay, LinkOpenMode, MotionPreset } from "../bridge/settings";
import type { LanguagePreference } from "../localization/composer";
import type { ResolvedMotion } from "../visual/motion";

export type ThemePreference = "follow_system" | "light" | "dark";
export type FontFamilyPreference = "sans" | "serif" | "mono";
export type LetterSpacingPreference = "normal" | "relaxed" | "wide";
export type LineWidthOption = 680 | 760 | 860;

export interface AppSettings {
  theme: ThemePreference;
  language: LanguagePreference;
  linkOpenMode: LinkOpenMode;
  motionPreset: MotionPreset;
  quitWhenLastTabCloses: boolean;
  restoreSession: boolean;
  rememberReadingPosition: boolean;
  autoSave: boolean;
  autoSaveDelay: AutoSaveDelay;
  autoSaveOnBlur: boolean;
  showLineNumbers: boolean;
  fontFamily: FontFamilyPreference;
  fontSize: number;
  lineHeight: number;
  letterSpacing: LetterSpacingPreference;
  lineWidth: LineWidthOption;
  showPathBar: boolean;
  showCopyPath: boolean;
  showRevealInFileManager: boolean;
  showWordCount: boolean;
}

// -----------------------------------------------------------------------------------------------
// 排版参数范围与默认设置
// -----------------------------------------------------------------------------------------------

export const MIN_FONT_SIZE = 12; // 正文字号下限 (px)
export const MAX_FONT_SIZE = 22; // 正文字号上限 (px)
export const MIN_LINE_HEIGHT = 1.45; // 正文行高倍数下限
export const MAX_LINE_HEIGHT = 2.1; // 正文行高倍数上限
export const LINE_HEIGHT_STEP = 0.05; // 正文行高调节步长

export const DEFAULT_TYPOGRAPHY = {
  fontFamily: "sans" as FontFamilyPreference,
  fontSize: 16,
  lineHeight: 1.75,
  letterSpacing: "normal" as LetterSpacingPreference,
  lineWidth: 760 as LineWidthOption,
};

export const DEFAULT_APP_SETTINGS: AppSettings = {
  theme: "follow_system",
  language: "follow_system",
  linkOpenMode: "cmd_click",
  motionPreset: "follow_system",
  quitWhenLastTabCloses: false,
  restoreSession: true,
  rememberReadingPosition: true,
  autoSave: false,
  autoSaveDelay: "3s",
  autoSaveOnBlur: true,
  showLineNumbers: true,
  ...DEFAULT_TYPOGRAPHY,
  showPathBar: true,
  showCopyPath: true,
  showRevealInFileManager: false,
  showWordCount: true,
};

export const AUTO_SAVE_DELAY_MS: Record<AutoSaveDelay, number | null> = {
  off: null,
  "1s": 1000,
  "3s": 3000,
  "5s": 5000,
};

export const FONT_FAMILY_VARS: Record<FontFamilyPreference, string> = {
  sans: "var(--font-reading-sans)",
  serif: "var(--font-reading-serif)",
  mono: "var(--font-reading-mono)",
};

export const LETTER_SPACING_VALUES: Record<LetterSpacingPreference, string> = {
  normal: "0em",
  relaxed: "0.025em",
  wide: "0.055em",
};

// -----------------------------------------------------------------------------------------------
// 外观解析与根节点样式同步
// -----------------------------------------------------------------------------------------------

/** 根据外观偏好与系统深色模式解析实际主题。 */
export function resolveTheme(pref: ThemePreference, systemDark: boolean): "light" | "dark" {
  if (pref === "light" || pref === "dark") {
    return pref;
  }
  return systemDark ? "dark" : "light";
}

/** 根据动态效果偏好与系统减弱动态效果设置解析实际动效档位。 */
export function resolveMotion(preset: MotionPreset, systemReduced: boolean): ResolvedMotion {
  if (preset === "follow_system") {
    return systemReduced ? "reduced" : "standard";
  }
  return preset;
}

/** 把外观、动态效果与排版令牌一次性写入文档根节点，确保首帧显示前样式已落定。 */
export function applyRootVisuals(
  resolvedTheme: "light" | "dark",
  resolvedMotion: ResolvedMotion,
  settings: AppSettings
) {
  const root = document.documentElement;
  root.dataset.theme = resolvedTheme;
  root.dataset.motion = resolvedMotion;
  root.style.setProperty("--reading-font-family", FONT_FAMILY_VARS[settings.fontFamily]);
  root.style.setProperty("--reading-font-size", `${settings.fontSize}px`);
  root.style.setProperty("--reading-line-height", String(settings.lineHeight));
  root.style.setProperty(
    "--reading-letter-spacing",
    LETTER_SPACING_VALUES[settings.letterSpacing]
  );
  root.style.setProperty("--reading-max-width", `${settings.lineWidth}px`);
}

// -----------------------------------------------------------------------------------------------
// 后端配置对象转换
// -----------------------------------------------------------------------------------------------

/**
 * 将后端返回的分组 `AppConfig` 展平为前端 `AppSettings`。
 *
 * 枚举白名单由 Rust 后端 `normalize_config` 权威校验，这里仅保留缺省值兜底与字号/行高上下界钳制。
 */
export function settingsFromConfig(cfg: AppConfig): AppSettings {
  const { general, typography, bottomBar } = cfg;

  const rawFontSize = Number.isFinite(typography.fontSize)
    ? typography.fontSize
    : DEFAULT_APP_SETTINGS.fontSize;
  const fontSize = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(rawFontSize)));

  const rawLineHeight = Number.isFinite(typography.lineHeight)
    ? typography.lineHeight
    : DEFAULT_APP_SETTINGS.lineHeight;
  const lineHeight =
    Math.round(Math.min(MAX_LINE_HEIGHT, Math.max(MIN_LINE_HEIGHT, rawLineHeight)) * 100) / 100;

  return {
    theme: general.theme ?? DEFAULT_APP_SETTINGS.theme,
    language: general.language ?? DEFAULT_APP_SETTINGS.language,
    linkOpenMode: general.linkOpenMode ?? DEFAULT_APP_SETTINGS.linkOpenMode,
    motionPreset: general.motionPreset ?? DEFAULT_APP_SETTINGS.motionPreset,
    quitWhenLastTabCloses:
      general.quitWhenLastTabCloses ?? DEFAULT_APP_SETTINGS.quitWhenLastTabCloses,
    restoreSession: general.restoreSession ?? DEFAULT_APP_SETTINGS.restoreSession,
    rememberReadingPosition:
      general.rememberReadingPosition ?? DEFAULT_APP_SETTINGS.rememberReadingPosition,
    autoSave: general.autoSave ?? DEFAULT_APP_SETTINGS.autoSave,
    autoSaveDelay: general.autoSaveDelay ?? DEFAULT_APP_SETTINGS.autoSaveDelay,
    autoSaveOnBlur: general.autoSaveOnBlur ?? DEFAULT_APP_SETTINGS.autoSaveOnBlur,
    showLineNumbers: general.showLineNumbers ?? DEFAULT_APP_SETTINGS.showLineNumbers,
    fontFamily: typography.fontFamily ?? DEFAULT_APP_SETTINGS.fontFamily,
    fontSize,
    lineHeight,
    letterSpacing: typography.letterSpacing ?? DEFAULT_APP_SETTINGS.letterSpacing,
    lineWidth: typography.lineWidth ?? DEFAULT_APP_SETTINGS.lineWidth,
    showPathBar: bottomBar.showPathBar ?? DEFAULT_APP_SETTINGS.showPathBar,
    showCopyPath: bottomBar.showCopyPath ?? DEFAULT_APP_SETTINGS.showCopyPath,
    showRevealInFileManager:
      bottomBar.showRevealInFileManager ?? DEFAULT_APP_SETTINGS.showRevealInFileManager,
    showWordCount: bottomBar.showWordCount ?? DEFAULT_APP_SETTINGS.showWordCount,
  };
}

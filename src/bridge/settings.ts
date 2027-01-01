// ===============================================================================================
// 应用偏好与运行状态桥接 (bridge/settings)
// ===============================================================================================
// 职责：声明用户偏好 `config.json` 与运行状态 `state.json` 的分组类型，并负责前后端之间的读写调用。
// 边界：只承载偏好设置、排版指标、窗口几何、会话路径与阅读进度，不存储未保存草稿正文。

import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./platform";

export interface WindowBounds {
  width: number;
  height: number;
  x: number | null;
  y: number | null;
}

export type LinkOpenMode = "cmd_click" | "click";
export type MotionPreset = "follow_system" | "reduced" | "standard" | "lively";
export type AutoSaveDelay = "off" | "1s" | "3s" | "5s";

export interface GeneralSettings {
  theme: "follow_system" | "light" | "dark";
  language: "follow_system" | "zh_CN" | "en";
  linkOpenMode: LinkOpenMode;
  motionPreset: MotionPreset;
  quitWhenLastTabCloses: boolean;
  restoreSession: boolean;
  rememberReadingPosition: boolean;
  autoSave: boolean;
  autoSaveDelay: AutoSaveDelay;
  autoSaveOnBlur: boolean;
  showLineNumbers: boolean;
}

export interface TypographySettings {
  fontFamily: "sans" | "serif" | "mono";
  fontSize: number;
  lineHeight: number;
  letterSpacing: "normal" | "relaxed" | "wide";
  lineWidth: 680 | 760 | 860;
}

export interface BottomBarSettings {
  showPathBar: boolean;
  showCopyPath: boolean;
  showRevealInFileManager: boolean;
  showWordCount: boolean;
}

export type OutlinePanelTab = "outline" | "files";

export interface SessionState {
  editMode: "typeset" | "source";
  outlineOpen: boolean;
  outlineTab?: OutlinePanelTab;
  fileTreeRoot?: string | null;
  lastOpenFiles: string[];
  lastActiveFile: string | null;
  recentFiles: string[];
}

export interface AppConfig {
  general: GeneralSettings;
  typography: TypographySettings;
  bottomBar: BottomBarSettings;
}

export interface ReadingPositionEntry {
  path: string;
  ratio: number;
}

export interface AppState {
  window: WindowBounds;
  session: SessionState;
  readingPositions: ReadingPositionEntry[];
}

/** 读取本地 `config.json` 用户偏好配置（浏览器预览返回 null）。 */
export async function loadAppConfig(): Promise<AppConfig | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<AppConfig>("load_app_config");
}

/** 将用户偏好配置持久化到本地 `config.json`。 */
export async function saveAppConfig(config: AppConfig): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("save_app_config", { config });
}

/** 读取独立存放于 `state.json` 的运行期状态（浏览器预览返回 null）。 */
export async function loadAppState(): Promise<AppState | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<AppState>("load_app_state");
}

/** 将运行期状态持久化到 `state.json`。 */
export async function saveAppState(state: AppState): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("save_app_state", { state });
}

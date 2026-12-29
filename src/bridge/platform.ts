// ===============================================================================================
// 系统菜单、窗口与桌面集成桥接 (bridge/platform)
// ===============================================================================================
// 职责：封装与窗口显隐、原生菜单同步、系统事件监听、外链唤起与文件管理器定位相关的桌面能力。
// 边界：不处理 Markdown 文档读写或 `config.json` 配置数据结构；浏览器预览下安全跳过桌面专用调用。

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type DesktopPlatform = "macos" | "windows" | "linux";

/** 检测当前运行平台，供样式留白、快捷键符号、文件管理器文案与窗口控制按钮按平台适配。 */
export function detectDesktopPlatform(): DesktopPlatform {
  if (typeof navigator === "undefined") {
    return "macos";
  }
  const source = `${navigator.userAgent} ${navigator.platform}`.toLowerCase();
  if (source.includes("mac")) {
    return "macos";
  }
  if (source.includes("win")) {
    return "windows";
  }
  return "linux";
}

/** 判断当前是否运行在 macOS 平台。 */
export function isMacOSPlatform(): boolean {
  return detectDesktopPlatform() === "macos";
}

export type MenuAction =
  | "new"
  | "open"
  | "save"
  | "save_as"
  | "close_tab"
  | "find"
  | "find_replace"
  | "find_next"
  | "find_prev"
  | "toggle_mode"
  | "toggle_outline"
  | "toggle_pathbar"
  | "settings"
  | "show_welcome"
  | "quit";

/** 判断页面是否运行在 Arolia 桌面窗口中，以便浏览器预览时跳过桌面专用功能。 */
export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** 订阅系统菜单栏与原生快捷键转发的操作事件。 */
export async function listenMenuActions(
  handler: (action: MenuAction) => void
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<MenuAction>("arolia://menu-action", (event) => {
    handler(event.payload);
  });
}

/** 订阅 macOS 点击程序坞图标重新唤出主窗口的事件，供前端同步隐藏态标记。 */
export async function listenWindowReopened(handler: () => void): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen("arolia://window-reopened", () => {
    handler();
  });
}

/** 订阅运行期间从文件管理器双击或程序坞拖入打开 Markdown 文件的事件。 */
export async function listenOpenFiles(
  handler: (paths: string[]) => void
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<string[]>("arolia://open-files", (event) => {
    handler(event.payload);
  });
}

/** 在前端监听就绪后领走冷启动阶段暂存的待打开文件列表，并通知 Rust 切换为实时推送。 */
export async function takePendingOpenFiles(): Promise<string[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<string[]>("take_pending_open_files");
}

/** 在用户确认退出后通知 Rust 结束桌面应用。 */
export async function confirmAppExit(): Promise<void> {
  return invoke<void>("confirm_app_exit");
}

/** 调用系统默认浏览器或应用打开安全的外链。 */
export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauriRuntime()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  await invoke<void>("open_external_url", { url });
}

/** 在系统文件管理器中定位并选中指定文件（macOS 访达 / Windows 资源管理器 / Linux 文件管理器）。 */
export async function revealInFileManager(path: string): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("reveal_in_file_manager", { path });
}

/** 按当前界面语言实时重建并同步原生系统菜单栏。 */
export async function syncAppMenu(locale: "zh_CN" | "en"): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("sync_app_menu", { locale });
}

/** 在前端首帧配置就绪或从程序坞唤回需要显窗时通知 Rust 展示主窗口。 */
export async function showMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("show_main_window");
}

/** 关闭全部标签或点击关闭按钮时隐藏主窗口，保留应用在程序坞后台待命。 */
export async function hideMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("hide_main_window");
}

/** 最小化主窗口（Windows / Linux 自绘窗口控制按钮使用）。 */
export async function minimizeMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().minimize();
}

/** 切换主窗口最大化 / 还原状态（Windows / Linux 自绘窗口控制按钮与顶栏双击使用）。 */
export async function toggleMaximizeMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().toggleMaximize();
}

/** 查询主窗口当前是否处于最大化状态。 */
export async function isMainWindowMaximized(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  return getCurrentWindow().isMaximized();
}

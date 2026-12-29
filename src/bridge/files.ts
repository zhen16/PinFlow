// ===============================================================================================
// Markdown 文件与本地资源桥接 (bridge/files)
// ===============================================================================================
// 职责：封装 Markdown 文件读写、系统打开/保存文件对话框，以及相对资源路径解析。
// 边界：不管理多标签状态、系统菜单或 `config.json` 配置读写。

import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./platform";

export const MARKDOWN_EXTENSIONS = ["md", "markdown", "mdown", "mkd", "mkdn"] as const;
export const MARKDOWN_FILE_PATTERN = new RegExp(`\\.(${MARKDOWN_EXTENSIONS.join("|")})$`, "i");

export interface FileSignature {
  exists: boolean;
  modifiedMs: number | null;
  len: number | null;
}

export interface FilePayload {
  path: string;
  fileName: string;
  pathSegments: string[];
  content: string;
  modifiedMs: number | null;
  len: number | null;
}

/** 从路径推导文件名，供保存新文件后即时刷新标签标题。 */
export function extractFileName(filePath: string): string {
  const parts = filePath.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? "Untitled.md";
}

/** 唤起系统原生「打开文件」对话框，支持多选受支持的 Markdown 文件。 */
export async function openMarkdownDialog(): Promise<string[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<string[]>("open_markdown_dialog");
}

/** 唤起系统原生「另存为」对话框（由 Rust 侧打开并登记保存路径），返回用户选择的保存路径。 */
export async function saveMarkdownDialog(defaultName: string): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<string | null>("save_markdown_dialog", { defaultName });
}

/** 调用 Rust 读取指定路径的 Markdown 文件。 */
export async function readMarkdownFile(path: string): Promise<FilePayload> {
  return invoke<FilePayload>("read_markdown_file", { path });
}

/** 调用 Rust 将正文内容写入指定磁盘路径，并返回落盘后的文件签名；同步通知桌面小窗热刷新。 */
export async function writeMarkdownFile(path: string, content: string): Promise<FileSignature> {
  const sig = await invoke<FileSignature>("write_markdown_file", { path, content });
  void invoke("pinflow_notify_studio_saved", { path }).catch(() => {});
  return sig;
}

/** 轻量查询磁盘文件的存在状态、修改时间戳与字节大小，用于外部修改检测。 */
export async function inspectMarkdownFile(path: string): Promise<FileSignature> {
  if (!isTauriRuntime()) {
    return { exists: true, modifiedMs: null, len: null };
  }
  return invoke<FileSignature>("inspect_markdown_file", { path });
}

/** 将相对当前文档的路径解析为真实存在的磁盘绝对路径（Markdown 仅入读写白名单，图片仅入显示白名单）。 */
export async function resolveRelativePath(
  baseFile: string,
  relative: string
): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<string | null>("resolve_relative_path", { baseFile, relative });
}

/** 在系统文件管理器中定位当前文档里的相对本地文件链接（如 `./LICENSE`），不赋予读写或图片显示权限。 */
export async function revealRelativeFile(
  baseFile: string,
  relative: string
): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  return invoke<boolean>("reveal_relative_file", { baseFile, relative });
}

/** 将本地绝对路径转换为 WebView 可安全加载的资源 URL。 */
export function toLocalAssetUrl(absolutePath: string): string {
  if (!isTauriRuntime()) {
    return absolutePath;
  }
  return convertFileSrc(absolutePath);
}

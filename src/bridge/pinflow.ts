// ===============================================================================================
// PinFlow 桌面小窗与工作区 IPC 桥接 (bridge/pinflow)
// ===============================================================================================

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriRuntime } from "./platform";
import type { AppConfig } from "./settings";

export interface TodoItem {
  id: string;
  title: string;
  time_range: string;
  goal: string;
  done: boolean;
}

export interface WidgetGeometry {
  x: number | null;
  y: number | null;
  w: number;
  h: number;
}

export type WidgetLayerMode = "top" | "desktop";

export interface WidgetState {
  title: string;
  note: string;
  updated_at?: number;
  mode: WidgetLayerMode;
  opacity: number;
  collapsed: boolean;
  geometry: WidgetGeometry;
  todos: TodoItem[];
}

export interface DailyNotePayload {
  day: string;
  path: string;
  content: string;
}

export interface NoteUpdateEvent {
  day: string;
  path: string;
  source: "widget" | "studio" | string;
}

const TIME_RANGE_RE = /^\s*(\d{1,2})[:：](\d{2})\s*[~\-～—–至到]+\s*(\d{1,2})[:：](\d{2})\s*$/;
const LEADING_TIME_RE = /^\s*(\d{1,2}[:：]\d{2}\s*[~\-～—–至到]+\s*\d{1,2}[:：]\d{2})\s+(.+)$/;

export function todayDayStr(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function shiftDayStr(day: string, deltaDays: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  dt.setDate(dt.getDate() + deltaDays);
  const ny = dt.getFullYear();
  const nm = String(dt.getMonth() + 1).padStart(2, "0");
  const nd = String(dt.getDate()).padStart(2, "0");
  return `${ny}-${nm}-${nd}`;
}

export function normalizeTimeRange(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  const m = TIME_RANGE_RE.exec(text);
  if (!m) return text;
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  if (sh <= 23 && sm <= 59 && eh <= 23 && em <= 59) {
    return `${String(sh).padStart(2, "0")}:${String(sm).padStart(2, "0")}~${String(eh).padStart(
      2,
      "0"
    )}:${String(em).padStart(2, "0")}`;
  }
  return text;
}

export function isTimeRangeActive(timeRange: string, now: Date = new Date()): boolean {
  if (!timeRange) return false;
  const m = TIME_RANGE_RE.exec(timeRange.trim());
  if (!m) return false;
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  if (sh > 23 || sm > 59 || eh > 23 || em > 59) return false;

  const curMin = now.getHours() * 60 + now.getMinutes();
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin <= endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  return curMin >= startMin || curMin < endMin;
}

export function parseQuickTodoInput(raw: string): {
  time_range: string;
  title: string;
  goal: string;
} {
  const text = raw.trim();
  if (!text) return { time_range: "", title: "", goal: "" };

  if (text.includes("|") || text.includes("｜")) {
    const parts = text
      .split(/[|｜]/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= 3) {
      if (TIME_RANGE_RE.test(parts[0])) {
        return {
          time_range: normalizeTimeRange(parts[0]),
          title: parts[1],
          goal: parts.slice(2).join(" "),
        };
      }
      return { time_range: "", title: parts[0], goal: parts.slice(1).join(" ") };
    }
    if (parts.length === 2) {
      if (TIME_RANGE_RE.test(parts[0])) {
        return { time_range: normalizeTimeRange(parts[0]), title: parts[1], goal: "" };
      }
      return { time_range: "", title: parts[0], goal: parts[1] };
    }
    return { time_range: "", title: parts[0] ?? "", goal: "" };
  }

  const leading = LEADING_TIME_RE.exec(text);
  if (leading) {
    return {
      time_range: normalizeTimeRange(leading[1]),
      title: leading[2].trim(),
      goal: "",
    };
  }
  return { time_range: "", title: text, goal: "" };
}

export async function loadWidgetState(day?: string): Promise<WidgetState> {
  if (!isTauriRuntime()) {
    return {
      title: "今日计划",
      note: "",
      mode: "top",
      opacity: 0.94,
      collapsed: false,
      geometry: { x: null, y: null, w: 424, h: 482 },
      todos: [],
    };
  }
  return invoke<WidgetState>("pinflow_load_state", { day: day ?? null });
}

export async function saveWidgetState(state: WidgetState, day?: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("pinflow_save_state", { state, day: day ?? null });
}

export interface PlanHistorySummary {
  day: string;
  total: number;
  done: number;
}

export async function getPlanWindowDays(): Promise<string[]> {
  if (!isTauriRuntime()) {
    const today = todayDayStr();
    return [shiftDayStr(today, -2), shiftDayStr(today, -1), today, shiftDayStr(today, 1)];
  }
  return invoke<string[]>("pinflow_get_plan_window_days");
}

export async function listPlanHistory(): Promise<PlanHistorySummary[]> {
  if (!isTauriRuntime()) return [];
  return invoke<PlanHistorySummary[]>("pinflow_list_plan_history");
}

export async function parseBulkTodos(raw: string): Promise<TodoItem[]> {
  if (!isTauriRuntime()) return [];
  return invoke<TodoItem[]>("pinflow_parse_bulk_todos", { raw });
}

export async function loadDailyNote(day: string): Promise<DailyNotePayload> {
  if (!isTauriRuntime()) {
    return { day, path: "", content: "" };
  }
  return invoke<DailyNotePayload>("pinflow_load_daily_note", { day });
}

export async function saveDailyNote(day: string, content: string): Promise<string> {
  if (!isTauriRuntime()) return "";
  return invoke<string>("pinflow_save_daily_note", { day, content });
}

export async function appendQuickNote(
  day: string,
  text: string,
  activeTask: string
): Promise<DailyNotePayload> {
  if (!isTauriRuntime()) {
    return { day, path: "", content: text };
  }
  return invoke<DailyNotePayload>("pinflow_append_quick_note", {
    day,
    text,
    activeTask,
  });
}

export async function listNoteDays(): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  return invoke<string[]>("pinflow_list_note_days");
}

export async function openNotesDir(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("pinflow_open_notes_dir");
}

export async function setWidgetMode(mode: WidgetLayerMode): Promise<WidgetLayerMode> {
  if (!isTauriRuntime()) return mode;
  return invoke<WidgetLayerMode>("pinflow_set_widget_mode", { mode });
}

export async function setWidgetOpacity(opacity: number): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("pinflow_set_widget_opacity", { opacity });
}

export async function setWidgetCollapsed(collapsed: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("pinflow_set_widget_collapsed", { collapsed });
}

export async function resetWidgetBounds(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("pinflow_reset_widget_bounds");
}

export async function openNoteInStudio(day: string): Promise<string> {
  if (!isTauriRuntime()) return "";
  return invoke<string>("pinflow_open_note_in_studio", { day });
}

export async function isStudioVisible(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>("pinflow_is_studio_visible");
}

export async function listenStudioVisibility(
  handler: (visible: boolean) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<boolean>("pinflow://studio-visibility", (ev) => handler(Boolean(ev.payload)));
}

export async function showWidgetWindow(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("pinflow_show_widget");
}

export async function notifyStudioSaved(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("pinflow_notify_studio_saved", { path });
}

export async function quitPinFlowApp(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("pinflow_quit_app");
}

export async function listenNoteUpdated(
  handler: (payload: NoteUpdateEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<NoteUpdateEvent>("pinflow://note-updated", (ev) => handler(ev.payload));
}

export async function listenModeChanged(
  handler: (mode: WidgetLayerMode) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<WidgetLayerMode>("pinflow://mode-changed", (ev) => handler(ev.payload));
}

export interface WebDavConfig {
  enabled: boolean;
  serverUrl: string;
  remoteDir: string;
  username: string;
  password: string;
}

export interface WebDavSyncStatus {
  kind: "idle" | "syncing" | "success" | "rate_limited" | "error" | string;
  message: string;
  lastSyncMs: number;
}

export async function loadWebDavConfig(): Promise<WebDavConfig> {
  if (!isTauriRuntime()) {
    return {
      enabled: false,
      serverUrl: "https://dav.jianguoyun.com/dav/",
      remoteDir: "PinFlow",
      username: "",
      password: "",
    };
  }
  return invoke<WebDavConfig>("pinflow_load_webdav_config");
}

export async function saveWebDavConfig(config: WebDavConfig): Promise<WebDavConfig> {
  if (!isTauriRuntime()) return config;
  return invoke<WebDavConfig>("pinflow_save_webdav_config", { config });
}

export async function testWebDavConnection(config: WebDavConfig): Promise<string> {
  if (!isTauriRuntime()) return "OK";
  return invoke<string>("pinflow_test_webdav", { config });
}

export async function syncWebDavNow(): Promise<string> {
  if (!isTauriRuntime()) return "已是最新";
  return invoke<string>("pinflow_sync_webdav_now");
}

export async function getWebDavStatus(): Promise<WebDavSyncStatus> {
  if (!isTauriRuntime()) {
    return { kind: "idle", message: "未开启云同步", lastSyncMs: 0 };
  }
  return invoke<WebDavSyncStatus>("pinflow_get_webdav_status");
}

export async function listenWebDavStatus(
  handler: (status: WebDavSyncStatus) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<WebDavSyncStatus>("pinflow://webdav-status", (ev) => handler(ev.payload));
}

export async function listenPlanDaysSynced(
  handler: (days: string[]) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<string[]>("pinflow://plan-days-synced", (ev) =>
    handler(Array.isArray(ev.payload) ? ev.payload : [])
  );
}

export async function listenConfigUpdated(
  handler: (config: AppConfig) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<AppConfig>("pinflow://config-updated", (ev) => handler(ev.payload));
}

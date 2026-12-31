// ===============================================================================================
// PinFlow 桌面小窗主组件 — 低噪极简、进行中自动滚顶、按任务唯一章节随记 (widget/WidgetApp)
// ===============================================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleHelp,
  Cloud,
  CloudOff,
  Copy,
  FileText,
  FolderOpen,
  GripVertical,
  History,
  Maximize2,
  Monitor,
  Moon,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Sun,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  getWebDavStatus,
  isStudioVisible,
  isTimeRangeActive,
  listenConfigUpdated,
  listenModeChanged,
  listenNoteUpdated,
  listenPlanDaysSynced,
  listenStudioVisibility,
  listenWebDavStatus,
  loadDailyNote,
  loadWebDavConfig,
  loadWidgetState,
  listPlanHistory,
  normalizeTimeRange,
  openNoteInStudio,
  openNotesDir,
  parseBulkTodos,
  quitPinFlowApp,
  saveDailyNote,
  saveWebDavConfig,
  saveWidgetState,
  setWidgetCollapsed,
  setWidgetMode,
  shiftDayStr,
  syncWebDavNow,
  testWebDavConnection,
  todayDayStr,
  type PlanHistorySummary,
  type TodoItem,
  type WebDavConfig,
  type WebDavSyncStatus,
  type WidgetLayerMode,
  type WidgetState,
} from "../bridge/pinflow";
import { loadAppConfig, saveAppConfig, type AppConfig } from "../bridge/settings";
import { extractOutline } from "../editor/outline";
import { TypesetEditor } from "../editor/TypesetEditor";
import { SourceEditor } from "../editor/SourceEditor";
import { analyzeWordCount } from "../editor/wordCount";
import { GuideDialog } from "../shell/GuideDialog";
import { getMessages } from "../localization/composer";
import {
  applyRootVisuals,
  DEFAULT_APP_SETTINGS,
  resolveMotion,
  resolveTheme,
  settingsFromConfig,
  type AppSettings,
} from "../state/appSettings";
import "./widget.css";

type ResizeDir =
  | "North"
  | "South"
  | "East"
  | "West"
  | "NorthWest"
  | "NorthEast"
  | "SouthWest"
  | "SouthEast";

const NOOP = () => {};
const PLAN_AUTO_RETURN_IDLE_MS = 15_000; // 计划页手动滚动后静置 15 秒自动平滑滑回「进行中」任务顶部

function buildDailyNoteHeader(day: string): string {
  return `# ${day} 学习随记\n\n`;
}

function isBlankOrDefaultDailyNote(day: string, content: string): boolean {
  const trimmed = content.trim();
  return !trimmed || trimmed === `# ${day} 学习随记`;
}

function formatClock(now: Date): string {
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${hh}:${mm} · ${now.getMonth() + 1}月${now.getDate()}日`;
}

function formatHistoryDayLabel(day: string, today: string): string {
  if (day === shiftDayStr(today, -1)) return `${day.slice(5)} 昨天`;
  return day.slice(5);
}

function splitTimeRange(raw: string): [string, string] | null {
  const normalized = normalizeTimeRange(raw);
  const m = /^(\d{2}:\d{2})~(\d{2}:\d{2})$/.exec(normalized);
  return m ? [m[1], m[2]] : null;
}

function addMinutesToHHMM(hhmm: string, deltaMinutes: number): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return "10:00";
  const total = ((Number(m[1]) * 60 + Number(m[2]) + deltaMinutes) % 1440 + 1440) % 1440;
  const hh = String(Math.floor(total / 60)).padStart(2, "0");
  const mm = String(total % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function suggestNextTimeRange(todos: TodoItem[]): [string, string] {
  for (let i = todos.length - 1; i >= 0; i -= 1) {
    const pair = splitTimeRange(todos[i].time_range);
    if (pair) {
      return [pair[1], addMinutesToHHMM(pair[1], 60)];
    }
  }
  const now = new Date();
  const baseMin = Math.ceil((now.getHours() * 60 + now.getMinutes()) / 30) * 30;
  const start = addMinutesToHHMM("00:00", baseMin);
  return [start, addMinutesToHHMM(start, 60)];
}

/** 在当前 Markdown 大纲中查找同名任务章节（忽略大小写与首尾空格）。 */
function findTaskHeadingMatch(
  markdown: string,
  taskTitle: string
): { headingIndex: number; line: number } | null {
  const target = taskTitle.trim().toLowerCase();
  if (!target) return null;
  const items = extractOutline(markdown);
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].text.trim().toLowerCase() === target) {
      return { headingIndex: items[i].headingIndex, line: items[i].lineNumber };
    }
  }
  return null;
}

export function WidgetApp() {
  const [state, setState] = useState<WidgetState | null>(null);
  const [appConfig, setAppConfig] = useState<AppConfig | null>(null);
  const [appSettings, setAppSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
  const [systemReduced, setSystemReduced] = useState<boolean>(() =>
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );

  const [activeTab, setActiveTab] = useState<"plan" | "notes">("plan");
  const [studioOpen, setStudioOpen] = useState<boolean>(false);
  const [now, setNow] = useState<Date>(() => new Date());
  const [todayStr, setTodayStr] = useState<string>(() => todayDayStr());
  const [planDay, setPlanDay] = useState<string>(() => todayDayStr());
  const [planHistory, setPlanHistory] = useState<PlanHistorySummary[]>([]);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);

  // 新建 / 编辑 / 删除单条计划弹窗状态（结构化时间选择 + 快捷时长 + 删除二次确认）
  const [todoModalMode, setTodoModalMode] = useState<"create" | "edit" | null>(null);
  const [editingTodo, setEditingTodo] = useState<TodoItem | null>(null);
  const [deletingTodo, setDeletingTodo] = useState<TodoItem | null>(null);
  const [modalHasTime, setModalHasTime] = useState(true);
  const [modalStartTime, setModalStartTime] = useState("09:00");
  const [modalEndTime, setModalEndTime] = useState("10:00");
  const [editTitle, setEditTitle] = useState("");
  const [editGoal, setEditGoal] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importPreviewCount, setImportPreviewCount] = useState(0);
  const [importReplace, setImportReplace] = useState(true);

  // 时段块拖拽排序状态（Pointer 驱动，彻底规避 WebView2 原生 drag-drop 冲突）
  const [draggingTodoId, setDraggingTodoId] = useState<string | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const dragSessionRef = useRef<{
    id: string;
    lastPointerY: number;
    moved: boolean;
    latestTodos: TodoItem[];
  } | null>(null);

  // 随时记状态
  const [noteDay, setNoteDay] = useState<string>(() => todayDayStr());
  const [notePath, setNotePath] = useState<string>("");
  const [noteContent, setNoteContent] = useState<string>("");
  const [noteEditorMode, setNoteEditorMode] = useState<"typeset" | "source">("typeset");
  const [noteReloadKey, setNoteReloadKey] = useState(0);
  const [noteStatus, setNoteStatus] = useState("已就绪");
  const [copiedFlag, setCopiedFlag] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [davOpen, setDavOpen] = useState(false);
  const [davConfig, setDavConfig] = useState<WebDavConfig>({
    enabled: false,
    serverUrl: "https://dav.jianguoyun.com/dav/",
    remoteDir: "PinFlow",
    username: "",
    password: "",
  });
  const [davStatus, setDavStatus] = useState<WebDavSyncStatus>({
    kind: "idle",
    message: "未开启云同步",
    lastSyncMs: 0,
  });
  const [davBusy, setDavBusy] = useState(false);
  const [davFeedback, setDavFeedback] = useState<{ text: string; isError: boolean } | null>(null);
  const [scrollToHeading, setScrollToHeading] = useState<{
    headingIndex: number;
    seq: number;
  } | null>(null);
  const [scrollToLine, setScrollToLine] = useState<{ line: number; seq: number } | null>(null);

  const noteSaveTimerRef = useRef<number | null>(null);
  const latestNoteContentRef = useRef<string>("");
  const diskNoteExistsRef = useRef<boolean>(false);
  const loadedNoteDayRef = useRef<string>("");
  const noteScrollRatioRef = useRef<number>(0);
  const latestNoteDayRef = useRef<string>(noteDay);
  latestNoteDayRef.current = noteDay;
  const latestPlanDayRef = useRef<string>(planDay);
  latestPlanDayRef.current = planDay;
  const latestTodayRef = useRef<string>(todayStr);
  latestTodayRef.current = todayStr;
  const scrollSeqRef = useRef(0);
  const todoCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const lastScrolledActiveKeyRef = useRef<string>("");
  const planReturnTimerRef = useRef<number | null>(null);
  const editingOpenRef = useRef(false);
  editingOpenRef.current = Boolean(todoModalMode || importOpen || deletingTodo);

  const messages = useMemo(() => getMessages("zh_CN"), []);
  const resolvedTheme = resolveTheme(appSettings.theme, systemDark);
  const resolvedMotion = resolveMotion(appSettings.motionPreset, systemReduced);

  // 监听系统浅/深色与动效偏好
  useEffect(() => {
    const darkMq = window.matchMedia("(prefers-color-scheme: dark)");
    const motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onDark = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    const onMotion = (e: MediaQueryListEvent) => setSystemReduced(e.matches);
    darkMq.addEventListener("change", onDark);
    motionMq.addEventListener("change", onMotion);
    return () => {
      darkMq.removeEventListener("change", onDark);
      motionMq.removeEventListener("change", onMotion);
    };
  }, []);

  // 读取共享 config.json，并实时同步大屏设置变更
  useEffect(() => {
    void loadAppConfig()
      .then((cfg) => {
        if (!cfg) return;
        setAppConfig(cfg);
        setAppSettings(settingsFromConfig(cfg));
      })
      .catch(() => {});

    let unlisten: (() => void) | undefined;
    void listenConfigUpdated((cfg) => {
      setAppConfig(cfg);
      setAppSettings(settingsFromConfig(cfg));
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  // 应用 Arolia 视觉语义令牌
  useEffect(() => {
    document.documentElement.dataset.window = "widget";
    applyRootVisuals(resolvedTheme, resolvedMotion, appSettings);
  }, [resolvedTheme, resolvedMotion, appSettings]);

  // 监听大屏主窗的真实打开/关闭状态
  useEffect(() => {
    void isStudioVisible().then((v) => setStudioOpen(v));
    let unlisten: (() => void) | undefined;
    void listenStudioVisibility((visible) => {
      setStudioOpen(visible);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  // 按选定日期加载计划状态与最近 2 天非空历史摘要
  const reloadPlanForDay = useCallback(async (targetDay: string) => {
    const [loaded, history] = await Promise.all([
      loadWidgetState(targetDay),
      listPlanHistory(),
    ]);
    setState(loaded);
    setPlanHistory(history);
  }, []);

  useEffect(() => {
    void reloadPlanForDay(planDay);
  }, [planDay, reloadPlanForDay]);

  // 点击外部自动关闭历史下拉菜单
  useEffect(() => {
    if (!historyMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (!(ev.target as HTMLElement)?.closest(".pf-history-wrap")) {
        setHistoryMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [historyMenuOpen]);

  // 监听托盘切换置顶/贴桌面事件
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listenModeChanged((nextMode: WidgetLayerMode) => {
      setState((prev) => (prev ? { ...prev, mode: nextMode } : prev));
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  // 加载指定日期的每日随记（空白日默认预置 `# YYYY-MM-DD 学习随记`，仅在写入正文后落盘）
  const fetchDayNote = useCallback(async (day: string, bumpEditor: boolean) => {
    try {
      const payload = await loadDailyNote(day);
      const hasDiskContent = payload.content.trim().length > 0;
      const effectiveContent = hasDiskContent ? payload.content : buildDailyNoteHeader(day);
      const sameDay = loadedNoteDayRef.current === day;
      const unchanged = sameDay && effectiveContent === latestNoteContentRef.current;
      if (!sameDay) {
        noteScrollRatioRef.current = 0;
      }
      loadedNoteDayRef.current = day;
      diskNoteExistsRef.current = hasDiskContent;
      latestNoteContentRef.current = effectiveContent;
      setNotePath(payload.path);
      setNoteContent(effectiveContent);
      setNoteStatus(hasDiskContent ? "已保存" : "空白");
      if (bumpEditor && !unchanged) {
        setNoteReloadKey((k) => k + 1);
      }
      return effectiveContent;
    } catch {
      setNoteStatus("读取失败");
      return "";
    }
  }, []);

  useEffect(() => {
    void fetchDayNote(noteDay, true);
  }, [noteDay, fetchDayNote]);

  // 监听大屏保存或 WebDAV 云同步事件，实现双向热刷新（若本地有未落盘输入则不打断）
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listenNoteUpdated((ev) => {
      if ((ev.source === "studio" || ev.source === "webdav") && ev.day === latestNoteDayRef.current) {
        if (ev.source === "webdav" && noteSaveTimerRef.current !== null) {
          return;
        }
        void fetchDayNote(ev.day, true);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, [fetchDayNote]);

  // 监听坚果云 WebDAV 配置、同步状态与远端按天计划更新
  useEffect(() => {
    void loadWebDavConfig().then(setDavConfig).catch(() => {});
    void getWebDavStatus().then(setDavStatus).catch(() => {});
    let unlistenStatus: (() => void) | undefined;
    let unlistenPlan: (() => void) | undefined;
    void listenWebDavStatus((st) => setDavStatus(st)).then((fn) => {
      unlistenStatus = fn;
    });
    void listenPlanDaysSynced((days) => {
      if (days.includes(latestPlanDayRef.current)) {
        void reloadPlanForDay(latestPlanDayRef.current);
      } else {
        void listPlanHistory().then(setPlanHistory).catch(() => {});
      }
    }).then((fn) => {
      unlistenPlan = fn;
    });
    return () => {
      unlistenStatus?.();
      unlistenPlan?.();
    };
  }, [reloadPlanForDay]);

  // Ctrl+/ 切换排版/源码；Ctrl+Tab 辅助多级列表缩回
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (activeTab === "notes" && (ev.ctrlKey || ev.metaKey) && ev.key === "/") {
        ev.preventDefault();
        setNoteEditorMode((m) => (m === "typeset" ? "source" : "typeset"));
      }
      if (activeTab === "notes" && ev.ctrlKey && ev.key === "Tab") {
        const target = document.activeElement as HTMLElement | null;
        if (target && target.closest(".pf-editor-host")) {
          ev.preventDefault();
          target.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Tab",
              code: "Tab",
              shiftKey: true,
              bubbles: true,
              cancelable: true,
            })
          );
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activeTab]);

  // 批量导入实时识别计数
  useEffect(() => {
    if (!importOpen) return;
    const timer = window.setTimeout(() => {
      void parseBulkTodos(importText).then((items) => setImportPreviewCount(items.length));
    }, 120);
    return () => window.clearTimeout(timer);
  }, [importOpen, importText]);

  const flushPendingNoteSave = useCallback(async () => {
    if (noteSaveTimerRef.current !== null) {
      window.clearTimeout(noteSaveTimerRef.current);
      noteSaveTimerRef.current = null;
      const saveDay = latestNoteDayRef.current;
      const saveContent = latestNoteContentRef.current;
      await saveDailyNote(saveDay, saveContent);
      if (!isBlankOrDefaultDailyNote(saveDay, saveContent)) {
        diskNoteExistsRef.current = true;
      }
      setNoteStatus(diskNoteExistsRef.current ? "已保存" : "空白");
    }
  }, []);

  // 每 15 秒及窗口获焦/休眠唤醒时检测跨零点：同步切换今日计划与今日随时记（不打断历史回看）
  useEffect(() => {
    const checkDayRollover = () => {
      setNow(new Date());
      const nextToday = todayDayStr();
      if (nextToday === latestTodayRef.current) {
        return;
      }
      const prevToday = latestTodayRef.current;
      latestTodayRef.current = nextToday;
      setTodayStr(nextToday);

      if (latestPlanDayRef.current === prevToday) {
        setPlanDay(nextToday);
      } else {
        void listPlanHistory().then(setPlanHistory).catch(() => {});
      }

      if (latestNoteDayRef.current === prevToday) {
        void flushPendingNoteSave().finally(() => {
          if (latestNoteDayRef.current === prevToday) {
            setNoteDay(nextToday);
          }
        });
      }
    };

    const onVisibility = () => {
      if (!document.hidden) {
        checkDayRollover();
      }
    };

    const timer = window.setInterval(checkDayRollover, 15_000);
    window.addEventListener("focus", checkDayRollover);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", checkDayRollover);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [flushPendingNoteSave]);

  const persistState = useCallback((updater: (prev: WidgetState) => WidgetState) => {
    setState((prev) => {
      if (!prev) return prev;
      const next = updater(prev);
      const day = latestPlanDayRef.current;
      void saveWidgetState(next, day).then(() => {
        void listPlanHistory().then(setPlanHistory).catch(() => {});
      });
      return next;
    });
  }, []);

  const handleToggleTheme = async () => {
    const nextTheme = resolvedTheme === "dark" ? "light" : "dark";
    setAppSettings((prev) => ({ ...prev, theme: nextTheme }));
    if (appConfig) {
      const updated: AppConfig = {
        ...appConfig,
        general: { ...appConfig.general, theme: nextTheme },
      };
      setAppConfig(updated);
      await saveAppConfig(updated).catch(() => {});
    }
  };

  // 仅当查看「今天」计划时计算进行中任务（切到昨天/明天不误亮进行中）
  const isPlanToday = planDay === todayStr;
  const activeTodo = useMemo(() => {
    if (!state || !isPlanToday) return null;
    let fallback: TodoItem | null = null;
    for (const t of state.todos) {
      if (isTimeRangeActive(t.time_range, now)) {
        if (!t.done) return t;
        if (!fallback) fallback = t;
      }
    }
    return fallback;
  }, [state, now, isPlanToday]);

  const activeTodoId = activeTodo?.id ?? "";
  const activeTaskTitle = activeTodo?.title ?? "";

  const scrollActiveTodoToTop = useCallback((todoId: string) => {
    if (!todoId) return;
    const el = todoCardRefs.current.get(todoId);
    if (!el) return;
    el.scrollIntoView({ block: "start", behavior: "smooth" });
  }, []);

  const clearPlanReturnTimer = useCallback(() => {
    if (planReturnTimerRef.current !== null) {
      window.clearTimeout(planReturnTimerRef.current);
      planReturnTimerRef.current = null;
    }
  }, []);

  const schedulePlanAutoReturn = useCallback(() => {
    clearPlanReturnTimer();
    if (activeTab !== "plan" || state?.collapsed || !activeTodoId) {
      return;
    }
    planReturnTimerRef.current = window.setTimeout(() => {
      planReturnTimerRef.current = null;
      if (editingOpenRef.current) return;
      const focused = document.activeElement;
      if (focused && (focused.tagName === "INPUT" || focused.tagName === "TEXTAREA")) {
        // 用户正在输入备注或新增待办时顺延一次，不打断输入
        schedulePlanAutoReturn();
        return;
      }
      scrollActiveTodoToTop(activeTodoId);
    }, PLAN_AUTO_RETURN_IDLE_MS);
  }, [activeTab, activeTodoId, clearPlanReturnTimer, scrollActiveTodoToTop, state?.collapsed]);

  // 当计划页显示、或系统时间跨入新的「进行中」任务时，自动将该卡片平滑滚动对齐到列表最顶部
  useEffect(() => {
    if (activeTab !== "plan" || state?.collapsed || !activeTodoId) {
      clearPlanReturnTimer();
      return;
    }
    const scrollKey = `${activeTab}:${activeTodoId}`;
    if (lastScrolledActiveKeyRef.current === scrollKey) {
      return;
    }
    const el = todoCardRefs.current.get(activeTodoId);
    if (!el) return;
    lastScrolledActiveKeyRef.current = scrollKey;
    clearPlanReturnTimer();
    const raf = window.requestAnimationFrame(() => {
      scrollActiveTodoToTop(activeTodoId);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [
    activeTab,
    activeTodoId,
    clearPlanReturnTimer,
    scrollActiveTodoToTop,
    state?.collapsed,
    state?.todos.length,
  ]);

  // 离开计划页或卸载时清理回弹定时器
  useEffect(() => {
    if (activeTab !== "plan") {
      lastScrolledActiveKeyRef.current = "";
      clearPlanReturnTimer();
    }
    return () => clearPlanReturnTimer();
  }, [activeTab, clearPlanReturnTimer]);

  const startDrag = (ev: React.MouseEvent) => {
    if (ev.button !== 0) return;
    if ((ev.target as HTMLElement).closest("button, input")) return;
    void getCurrentWindow().startDragging();
  };

  const startResize = (dir: ResizeDir) => (ev: React.MouseEvent) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    void getCurrentWindow().startResizeDragging(dir);
  };

  const handleToggleMode = async () => {
    if (!state) return;
    const next: WidgetLayerMode = state.mode === "top" ? "desktop" : "top";
    const applied = await setWidgetMode(next);
    setState((prev) => (prev ? { ...prev, mode: applied } : prev));
  };

  const ensureExpanded = useCallback(async () => {
    if (!state?.collapsed) return;
    await setWidgetCollapsed(false);
    setState((prev) => (prev ? { ...prev, collapsed: false } : prev));
  }, [state?.collapsed]);

  const handleToggleCollapse = async () => {
    if (!state) return;
    const next = !state.collapsed;
    if (next) {
      setImportOpen(false);
      setDavOpen(false);
      setTodoModalMode(null);
      setDeletingTodo(null);
      setGuideOpen(false);
    }
    await setWidgetCollapsed(next);
    setState((prev) => (prev ? { ...prev, collapsed: next } : prev));
  };

  const handleSwitchTab = async (tab: "plan" | "notes") => {
    if (activeTab === "notes" && tab === "plan") {
      await flushPendingNoteSave();
    }
    await ensureExpanded();
    setActiveTab(tab);
  };

  const handleOpenImportModal = async () => {
    await ensureExpanded();
    setImportOpen(true);
  };

  const handleOpenDavModal = async () => {
    await ensureExpanded();
    setDavFeedback(null);
    void loadWebDavConfig().then(setDavConfig).catch(() => {});
    setDavOpen(true);
  };

  const openCreateModal = () => {
    const [start, end] = suggestNextTimeRange(state?.todos ?? []);
    setEditingTodo(null);
    setModalHasTime(true);
    setModalStartTime(start);
    setModalEndTime(end);
    setEditTitle("");
    setEditGoal("");
    setTodoModalMode("create");
  };

  const handleToggleTodo = (id: string) => {
    persistState((prev) => ({
      ...prev,
      todos: prev.todos.map((t) => (t.id === id ? { ...t, done: !t.done } : t)),
    }));
  };

  const handleDeleteTodo = (id: string) => {
    persistState((prev) => ({
      ...prev,
      todos: prev.todos.filter((t) => t.id !== id),
    }));
  };

  /** 按住时段块左侧抓手上下拖拽实时换位，松手后一次性落盘同步 */
  const startTodoDrag = (item: TodoItem) => (ev: React.PointerEvent) => {
    if (ev.button !== 0 || !state) return;
    ev.preventDefault();
    ev.stopPropagation();

    dragSessionRef.current = {
      id: item.id,
      lastPointerY: ev.clientY,
      moved: false,
      latestTodos: [...state.todos],
    };
    setDraggingTodoId(item.id);
    setDragOffsetY(0);

    const onPointerMove = (moveEv: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session) return;
      const list = session.latestTodos;
      const curIdx = list.findIndex((t) => t.id === session.id);
      if (curIdx < 0) return;

      const deltaY = moveEv.clientY - session.lastPointerY;
      setDragOffsetY((prev) => prev + deltaY);
      session.lastPointerY = moveEv.clientY;

      // 实时检测指针是否越过相邻卡片中线，立即视觉换位
      let targetIdx = curIdx;
      for (let i = 0; i < list.length; i += 1) {
        if (i === curIdx) continue;
        const el = todoCardRefs.current.get(list[i].id);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (i < curIdx && moveEv.clientY < midY) {
          targetIdx = i;
          break;
        }
        if (i > curIdx && moveEv.clientY > midY) {
          targetIdx = i;
        }
      }

      if (targetIdx !== curIdx) {
        const nextList = [...list];
        const [picked] = nextList.splice(curIdx, 1);
        nextList.splice(targetIdx, 0, picked);
        session.latestTodos = nextList;
        session.moved = true;
        setDragOffsetY(0);
        setState((prev) => (prev ? { ...prev, todos: nextList } : prev));
      }
    };

    const finishDrag = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", finishDrag);
      const session = dragSessionRef.current;
      dragSessionRef.current = null;
      setDraggingTodoId(null);
      setDragOffsetY(0);
      if (session?.moved) {
        const finalTodos = session.latestTodos;
        persistState((prev) => ({ ...prev, todos: finalTodos }));
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);
  };

  const openEditModal = (item: TodoItem) => {
    setEditingTodo(item);
    const pair = splitTimeRange(item.time_range);
    if (pair) {
      setModalHasTime(true);
      setModalStartTime(pair[0]);
      setModalEndTime(pair[1]);
    } else {
      const [start, end] = suggestNextTimeRange(state?.todos ?? []);
      setModalHasTime(false);
      setModalStartTime(start);
      setModalEndTime(end);
    }
    setEditTitle(item.title);
    setEditGoal(item.goal);
    setTodoModalMode("edit");
  };

  const closeTodoModal = () => {
    setTodoModalMode(null);
    setEditingTodo(null);
  };

  const saveTodoModal = () => {
    const cleanTitle = editTitle.trim();
    if (!cleanTitle) return;
    const timeRange =
      modalHasTime && modalStartTime && modalEndTime
        ? normalizeTimeRange(`${modalStartTime}~${modalEndTime}`)
        : "";

    if (todoModalMode === "edit" && editingTodo) {
      persistState((prev) => ({
        ...prev,
        todos: prev.todos.map((t) =>
          t.id === editingTodo.id
            ? {
                ...t,
                time_range: timeRange,
                title: cleanTitle,
                goal: editGoal.trim(),
              }
            : t
        ),
      }));
    } else {
      const newItem: TodoItem = {
        id: `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 6)}`,
        title: cleanTitle,
        time_range: timeRange,
        goal: editGoal.trim(),
        done: false,
      };
      persistState((prev) => ({ ...prev, todos: [...prev.todos, newItem] }));
    }
    closeTodoModal();
  };

  const handleConfirmImport = async () => {
    const items = await parseBulkTodos(importText);
    if (items.length === 0) return;
    persistState((prev) => ({
      ...prev,
      todos: importReplace ? items : [...prev.todos, ...items],
    }));
    setImportOpen(false);
    setImportText("");
  };

  const handleNoteChange = useCallback((nextMd: string) => {
    const day = latestNoteDayRef.current;
    latestNoteContentRef.current = nextMd;
    setNoteContent(nextMd);
    if (!diskNoteExistsRef.current && isBlankOrDefaultDailyNote(day, nextMd)) {
      if (noteSaveTimerRef.current !== null) {
        window.clearTimeout(noteSaveTimerRef.current);
        noteSaveTimerRef.current = null;
      }
      setNoteStatus("空白");
      return;
    }
    setNoteStatus("保存中...");
    if (noteSaveTimerRef.current !== null) {
      window.clearTimeout(noteSaveTimerRef.current);
    }
    noteSaveTimerRef.current = window.setTimeout(() => {
      noteSaveTimerRef.current = null;
      const saveDay = latestNoteDayRef.current;
      const saveContent = latestNoteContentRef.current;
      void saveDailyNote(saveDay, saveContent).then(() => {
        if (!isBlankOrDefaultDailyNote(saveDay, saveContent)) {
          diskNoteExistsRef.current = true;
        }
        setNoteStatus(diskNoteExistsRef.current ? "已保存" : "空白");
      });
    }, 450);
  }, []);

  const handleOpenStudio = async () => {
    await flushPendingNoteSave();
    await openNoteInStudio(noteDay);
    setStudioOpen(true);
  };

  /**
   * 核心随记联动：每个任务在当天 .md 中只建唯一一个 `## 任务名` 章节（绝不按分钟刷屏）；
   * 若章节已存在则直接滚动定位到该章节，若不存在则在末尾创建并自动定位。
   */
  const focusOrCreateTaskSection = useCallback(
    async (taskTitle: string, targetDay?: string) => {
      const cleanTitle = taskTitle.trim();
      if (!cleanTitle) return;

      await flushPendingNoteSave();
      const day = targetDay ?? latestNoteDayRef.current;
      let content = latestNoteContentRef.current;

      if (day !== latestNoteDayRef.current) {
        setNoteDay(day);
        content = await fetchDayNote(day, false);
      }

      if (activeTab !== "notes") {
        await ensureExpanded();
        setActiveTab("notes");
      }

      const existing = findTaskHeadingMatch(content, cleanTitle);
      if (existing) {
        const seq = ++scrollSeqRef.current;
        setScrollToHeading({ headingIndex: existing.headingIndex, seq });
        setScrollToLine({ line: existing.line, seq });
        setNoteStatus("已定位章节");
        return;
      }

      const base = content.trimEnd();
      const prefix = base ? `${base}\n\n` : `# ${day} 学习随记\n\n`;
      const nextContent = `${prefix}## ${cleanTitle}\n\n`;
      await saveDailyNote(day, nextContent);
      diskNoteExistsRef.current = true;
      latestNoteContentRef.current = nextContent;
      setNoteContent(nextContent);
      setNoteReloadKey((k) => k + 1);
      setNoteStatus("已建章节");

      const created = findTaskHeadingMatch(nextContent, cleanTitle);
      if (created) {
        window.setTimeout(() => {
          const seq = ++scrollSeqRef.current;
          setScrollToHeading({ headingIndex: created.headingIndex, seq });
          setScrollToLine({ line: created.line, seq });
        }, 120);
      }
    },
    [activeTab, ensureExpanded, fetchDayNote, flushPendingNoteSave]
  );

  const handleCopyMd = async () => {
    await flushPendingNoteSave();
    if (!latestNoteContentRef.current.trim()) return;
    await navigator.clipboard.writeText(latestNoteContentRef.current);
    setCopiedFlag(true);
    window.setTimeout(() => setCopiedFlag(false), 1500);
  };

  const noteOutline = useMemo(() => extractOutline(noteContent), [noteContent]);
  const activeTaskHeadingExists = useMemo(
    () => Boolean(activeTaskTitle && findTaskHeadingMatch(noteContent, activeTaskTitle)),
    [noteContent, activeTaskTitle]
  );
  const noteWordCount = useMemo(() => analyzeWordCount(noteContent).total, [noteContent]);

  if (!state) return null;

  const doneCount = state.todos.filter((t) => t.done).length;
  const totalCount = state.todos.length;
  const isToday = noteDay === todayStr;

  return (
    <div className="pf-shell">
      {/* 四边与四角自由缩放热区 */}
      {!state.collapsed && (
        <>
          <div className="pf-resize pf-resize-n" onMouseDown={startResize("North")} />
          <div className="pf-resize pf-resize-s" onMouseDown={startResize("South")} />
          <div className="pf-resize pf-resize-w" onMouseDown={startResize("West")} />
          <div className="pf-resize pf-resize-e" onMouseDown={startResize("East")} />
          <div className="pf-resize pf-resize-nw" onMouseDown={startResize("NorthWest")} />
          <div className="pf-resize pf-resize-ne" onMouseDown={startResize("NorthEast")} />
          <div className="pf-resize pf-resize-sw" onMouseDown={startResize("SouthWest")} />
          <div className="pf-resize pf-resize-se" onMouseDown={startResize("SouthEast")} />
        </>
      )}

      <div className="pf-card">
        {/* 顶部极简单行栏 */}
        <header
          className="pf-header"
          onMouseDown={startDrag}
          onDoubleClick={(ev) => {
            if (!(ev.target as HTMLElement).closest("button")) {
              void handleToggleCollapse();
            }
          }}
        >
          <div className="pf-tabs">
            <button
              className={`pf-tab-btn ${activeTab === "plan" ? "active" : ""}`}
              onClick={() => void handleSwitchTab("plan")}
            >
              计划
            </button>
            <button
              className={`pf-tab-btn ${activeTab === "notes" ? "active" : ""}`}
              onClick={() => void handleSwitchTab("notes")}
            >
              随时记
            </button>
          </div>

          {activeTab === "plan" && (
            <span className="pf-progress">
              {doneCount}/{totalCount}
            </span>
          )}

          <div className="pf-spacer" />

          <button
            className={`pf-ghost-btn ${state.mode === "top" ? "is-active" : ""}`}
            onClick={() => void handleToggleMode()}
            title={
              state.mode === "top"
                ? "当前：置顶悬浮（点击切换为贴在桌面底层）"
                : "当前：贴在桌面底层（点击切换为置顶悬浮）"
            }
          >
            {state.mode === "top" ? <Pin size={12} /> : <Monitor size={12} />}
            <span>{state.mode === "top" ? "置顶" : "贴桌面"}</span>
          </button>

          {activeTab === "plan" ? (
            <button
              className="pf-icon-btn"
              title="批量粘贴表格导入日程"
              onClick={() => void handleOpenImportModal()}
            >
              <Upload size={13} />
            </button>
          ) : (
            <button
              className={`pf-ghost-btn ${studioOpen ? "is-active" : ""}`}
              title={studioOpen ? "大屏整理窗口已打开（点击聚焦）" : "按需弹出大屏整理当天随记"}
              onClick={() => void handleOpenStudio()}
            >
              {studioOpen && <span className="pf-live-dot" />}
              <Maximize2 size={12} />
              <span>大屏</span>
            </button>
          )}

          <button
            className={`pf-icon-btn pf-sync-btn is-${davStatus.kind}`}
            title={`坚果云同步：${davStatus.message}`}
            onClick={() => void handleOpenDavModal()}
          >
            {davStatus.kind === "syncing" ? (
              <RefreshCw size={13} className="pf-spin" />
            ) : davStatus.kind === "error" || davStatus.kind === "rate_limited" ? (
              <CloudOff size={13} />
            ) : (
              <Cloud size={13} />
            )}
          </button>

          <button
            className="pf-icon-btn"
            title={resolvedTheme === "dark" ? "切换为浅色主题（同步大屏）" : "切换为夜间主题（同步大屏）"}
            onClick={() => void handleToggleTheme()}
          >
            {resolvedTheme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
          </button>

          <button
            className="pf-icon-btn"
            title={state.collapsed ? "展开面板" : "折叠为标题栏"}
            onClick={() => void handleToggleCollapse()}
          >
            {state.collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </button>

          <button
            className="pf-icon-btn close"
            title="退出 PinFlow"
            onClick={() => void quitPinFlowApp()}
          >
            <X size={14} />
          </button>
        </header>

        {/* 主体区域 */}
        {!state.collapsed && (
          <main className={`pf-body ${activeTab === "notes" ? "is-notes" : ""}`}>
            {activeTab === "plan" ? (
              <>
                {/* 今天 | 明天 双段滑块 + 右侧历史时钟下拉 */}
                <div className="pf-plan-bar">
                  {planDay < todayStr ? (
                    <div className="pf-plan-history-banner">
                      <span className="pf-plan-history-label">
                        历史计划 · {formatHistoryDayLabel(planDay, todayStr)}
                      </span>
                      <button
                        className="pf-plan-back-today"
                        onClick={() => setPlanDay(todayStr)}
                      >
                        回今天
                      </button>
                    </div>
                  ) : (
                    <div className="pf-plan-seg">
                      <button
                        className={`pf-plan-day-btn ${planDay === todayStr ? "active" : ""}`}
                        title={todayStr}
                        onClick={() => setPlanDay(todayStr)}
                      >
                        今天
                      </button>
                      <button
                        className={`pf-plan-day-btn ${
                          planDay === shiftDayStr(todayStr, 1) ? "active" : ""
                        }`}
                        title={shiftDayStr(todayStr, 1)}
                        onClick={() => setPlanDay(shiftDayStr(todayStr, 1))}
                      >
                        明天
                      </button>
                    </div>
                  )}

                  <div className="pf-history-wrap">
                    <button
                      className={`pf-history-btn ${
                        historyMenuOpen || planDay < todayStr ? "active" : ""
                      }`}
                      title={
                        planHistory.length > 0
                          ? `查看最近 ${planHistory.length} 天历史计划`
                          : "暂无历史计划"
                      }
                      onClick={() => {
                        void listPlanHistory().then(setPlanHistory).catch(() => {});
                        setHistoryMenuOpen((v) => !v);
                      }}
                    >
                      <History size={13} />
                    </button>

                    {historyMenuOpen && (
                      <div className="pf-history-menu">
                        <div className="pf-history-menu-title">最近历史计划（最多保留 2 天）</div>
                        {planHistory.length === 0 ? (
                          <div className="pf-history-empty">暂无历史记录</div>
                        ) : (
                          planHistory.map((h) => (
                            <button
                              key={h.day}
                              className={`pf-history-item ${h.day === planDay ? "active" : ""}`}
                              onClick={() => {
                                setPlanDay(h.day);
                                setHistoryMenuOpen(false);
                              }}
                            >
                              <span>{formatHistoryDayLabel(h.day, todayStr)}</span>
                              <span className="pf-history-meta">
                                {h.done}/{h.total}
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <input
                  className="pf-note-input"
                  value={state.note}
                  placeholder={
                    isPlanToday
                      ? "添加今日焦点备注..."
                      : planDay > todayStr
                      ? "提前写下明天的焦点目标..."
                      : `${planDay} 备注...`
                  }
                  onChange={(e) =>
                    persistState((prev) => ({ ...prev, note: e.target.value }))
                  }
                />

                <div className="pf-todo-list" onScroll={schedulePlanAutoReturn}>
                  {state.todos.length === 0 ? (
                    <div className="pf-empty">
                      {isPlanToday
                        ? "今天还没有计划，可在下方回车添加或点击右上角批量导入"
                        : planDay > todayStr
                        ? "明天还是空的，现在就可以提前排好明天的计划"
                        : `${planDay} 未记录计划（空文件不会占用历史名额）`}
                    </div>
                  ) : (
                    state.todos.map((item) => {
                      const active =
                        isPlanToday && !item.done && isTimeRangeActive(item.time_range, now);
                      const isDragging = draggingTodoId === item.id;
                      return (
                        <div
                          key={item.id}
                          ref={(node) => {
                            if (node) todoCardRefs.current.set(item.id, node);
                            else todoCardRefs.current.delete(item.id);
                          }}
                          className={`pf-todo-card ${active ? "active" : ""} ${
                            item.done ? "done" : ""
                          } ${isDragging ? "is-dragging" : ""}`}
                          style={
                            isDragging
                              ? { transform: `translateY(${Math.max(-44, Math.min(44, dragOffsetY))}px)` }
                              : undefined
                          }
                          onDoubleClick={() => openEditModal(item)}
                        >
                          <span className="pf-accent" />
                          <button
                            type="button"
                            className="pf-drag-handle"
                            title="按住上下拖动调整顺序"
                            onPointerDown={startTodoDrag(item)}
                          >
                            <GripVertical size={13} />
                          </button>
                          <button
                            className={`pf-check ${item.done ? "checked" : ""}`}
                            onClick={() => handleToggleTodo(item.id)}
                          >
                            {item.done && <Check size={11} strokeWidth={3} />}
                          </button>

                          <div className="pf-todo-main">
                            <div className="pf-todo-meta">
                              {item.time_range ? (
                                <span className="pf-time-badge">{item.time_range}</span>
                              ) : (
                                <span className="pf-time-badge is-free">自由时段</span>
                              )}
                              {active && <span className="pf-now-badge">进行中</span>}
                              <div className="pf-todo-actions">
                                <button
                                  className="pf-act-btn"
                                  title="切到随时记，直达此任务章节写笔记"
                                  onClick={() =>
                                    void focusOrCreateTaskSection(item.title, planDay)
                                  }
                                >
                                  <FileText size={11} />
                                </button>
                                <button
                                  className="pf-act-btn"
                                  title="编辑"
                                  onClick={() => openEditModal(item)}
                                >
                                  <Pencil size={11} />
                                </button>
                                <button
                                  className="pf-act-btn danger"
                                  title="删除"
                                  onClick={() => setDeletingTodo(item)}
                                >
                                  <Trash2 size={11} />
                                </button>
                              </div>
                            </div>
                            <div className="pf-todo-title">{item.title}</div>
                            {item.goal && <div className="pf-todo-goal">{item.goal}</div>}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                <div className="pf-add-bar">
                  <button
                    className="pf-add-trigger"
                    onClick={openCreateModal}
                    title="添加一条新的时段计划"
                  >
                    <Plus size={14} strokeWidth={2.2} />
                    <span>添加时段计划</span>
                  </button>
                </div>

                <footer className="pf-footer">
                  <span>{formatClock(now)}</span>
                  {doneCount > 0 ? (
                    <button
                      className="pf-footer-clear-btn"
                      title="批量删除所有已勾选完成的待办"
                      onClick={() =>
                        persistState((prev) => ({
                          ...prev,
                          todos: prev.todos.filter((t) => !t.done),
                        }))
                      }
                    >
                      <Trash2 size={10} />
                      <span>清除已完成 ({doneCount})</span>
                    </button>
                  ) : (
                    <span>共 {totalCount} 项</span>
                  )}
                </footer>
              </>
            ) : (
              <div className="pf-notes-wrap">
                <div className="pf-notes-bar">
                  <div className="pf-date-nav">
                    <button
                      className="pf-icon-btn"
                      title="前一天"
                      onClick={async () => {
                        await flushPendingNoteSave();
                        setNoteDay((d) => shiftDayStr(d, -1));
                      }}
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      className="pf-date-label"
                      title="点击回到今天"
                      onClick={async () => {
                        await flushPendingNoteSave();
                        setNoteDay(todayDayStr());
                      }}
                    >
                      {noteDay}
                      {isToday ? " · 今天" : ""}
                    </button>
                    <button
                      className="pf-icon-btn"
                      title="后一天"
                      onClick={async () => {
                        await flushPendingNoteSave();
                        setNoteDay((d) => shiftDayStr(d, 1));
                      }}
                    >
                      <ChevronRight size={14} />
                    </button>
                  </div>

                  <div className="pf-spacer" />

                  <div className="pf-mini-seg" title="切换排版 / 源码视图（Ctrl+/）">
                    <button
                      className={`pf-mini-seg-btn ${noteEditorMode === "typeset" ? "active" : ""}`}
                      onClick={() => setNoteEditorMode("typeset")}
                    >
                      排版
                    </button>
                    <button
                      className={`pf-mini-seg-btn ${noteEditorMode === "source" ? "active" : ""}`}
                      onClick={() => setNoteEditorMode("source")}
                    >
                      源码
                    </button>
                  </div>

                  <button
                    className="pf-icon-btn"
                    title={copiedFlag ? "已复制到剪贴板" : "复制当天 Markdown 全文"}
                    onClick={() => void handleCopyMd()}
                  >
                    {copiedFlag ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                  <button
                    className="pf-icon-btn"
                    title="打开随记文件夹"
                    onClick={() => void openNotesDir()}
                  >
                    <FolderOpen size={13} />
                  </button>
                </div>

                {/* 当前时段任务快捷章节条：每个任务只建唯一一个 ## 任务名 章节，绝不按分钟刷屏 */}
                {activeTaskTitle && isToday && (
                  <div className="pf-notes-ctx">
                    <button
                      className="pf-notes-ctx-task"
                      title={
                        activeTaskHeadingExists
                          ? "点击直接滚动定位到该任务章节"
                          : "点击在随记末尾创建「## 任务名」唯一章节"
                      }
                      onClick={() => void focusOrCreateTaskSection(activeTaskTitle)}
                    >
                      <span className="pf-ctx-dot" />
                      <span className="pf-notes-ctx-name">{activeTaskTitle}</span>
                      <span className="pf-notes-ctx-pill">
                        {activeTaskHeadingExists ? "定位章节" : "+ 建章节"}
                      </span>
                    </button>
                    <span className="pf-notes-ctx-status">{noteStatus}</span>
                  </div>
                )}

                <div className="pf-editor-host">
                  {noteEditorMode === "typeset" ? (
                    <TypesetEditor
                      key={`ts-${noteDay}-${noteReloadKey}`}
                      initialContent={noteContent}
                      initialScrollRatio={noteScrollRatioRef.current}
                      scrollToHeading={scrollToHeading}
                      linkOpenMode="cmd_click"
                      documentPath={notePath || null}
                      messages={messages}
                      onActiveHeadingChange={NOOP}
                      onOpenLocalPath={NOOP}
                      onScrollChange={NOOP}
                      onScrollRatioChange={(ratio) => {
                        noteScrollRatioRef.current = ratio;
                      }}
                      onChange={handleNoteChange}
                    />
                  ) : (
                    <SourceEditor
                      key={`src-${noteDay}-${noteReloadKey}`}
                      initialContent={noteContent}
                      initialScrollRatio={noteScrollRatioRef.current}
                      showLineNumbers={false}
                      scrollToLine={scrollToLine}
                      outlineItems={noteOutline}
                      onActiveHeadingChange={NOOP}
                      onScrollChange={NOOP}
                      onScrollRatioChange={(ratio) => {
                        noteScrollRatioRef.current = ratio;
                      }}
                      onChange={handleNoteChange}
                    />
                  )}
                </div>

                <footer className="pf-footer">
                  <span>{formatClock(now)}</span>
                  <div className="pf-footer-right">
                    <span>
                      {!activeTaskTitle || !isToday ? `${noteStatus} · ` : ""}
                      {noteWordCount > 0 ? `${noteWordCount} 字` : "Ctrl+/ 切源码"}
                    </span>
                    <button
                      type="button"
                      className="pf-footer-help-btn"
                      title="语法与快捷键指南"
                      aria-label="语法与快捷键指南"
                      onClick={() => setGuideOpen(true)}
                    >
                      <CircleHelp size={13} strokeWidth={1.75} />
                    </button>
                  </div>
                </footer>
              </div>
            )}
          </main>
        )}

        {/* 新建 / 编辑单条计划弹窗（可视化时间选择 + 快捷时长） */}
        {todoModalMode && (
          <div className="pf-modal-mask" onClick={closeTodoModal}>
            <div className="pf-modal" onClick={(e) => e.stopPropagation()}>
              <h4>{todoModalMode === "edit" ? "编辑时段计划" : "添加时段计划"}</h4>

              <div className="pf-time-section">
                <div className="pf-time-header">
                  <span>时间段</span>
                  <label className="pf-time-toggle">
                    <input
                      type="checkbox"
                      checked={!modalHasTime}
                      onChange={(e) => setModalHasTime(!e.target.checked)}
                    />
                    <span>不限时段</span>
                  </label>
                </div>
                {modalHasTime && (
                  <>
                    <div className="pf-time-inputs">
                      <input
                        type="time"
                        value={modalStartTime}
                        onChange={(e) => setModalStartTime(e.target.value)}
                      />
                      <span className="pf-time-sep">~</span>
                      <input
                        type="time"
                        value={modalEndTime}
                        onChange={(e) => setModalEndTime(e.target.value)}
                      />
                    </div>
                    <div className="pf-duration-chips">
                      {[
                        ["+30m", 30],
                        ["+1h", 60],
                        ["+1.5h", 90],
                        ["+2h", 120],
                      ].map(([label, mins]) => (
                        <button
                          key={label as string}
                          type="button"
                          className="pf-dur-chip"
                          onClick={() =>
                            setModalEndTime(addMinutesToHHMM(modalStartTime, mins as number))
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <label className="pf-field">
                任务名
                <input
                  autoFocus
                  value={editTitle}
                  placeholder="例如：源码阅读 / 完成接口联调"
                  onChange={(e) => setEditTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") saveTodoModal();
                  }}
                />
              </label>
              <label className="pf-field">
                目标 / 备注（可选）
                <input
                  value={editGoal}
                  placeholder="写下这一时段要达成的具体产出"
                  onChange={(e) => setEditGoal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") saveTodoModal();
                  }}
                />
              </label>
              <div className="pf-modal-actions">
                <button className="pf-btn-secondary" onClick={closeTodoModal}>
                  取消
                </button>
                <button
                  className="pf-btn-primary"
                  disabled={!editTitle.trim()}
                  onClick={saveTodoModal}
                >
                  {todoModalMode === "edit" ? "保存" : "添加"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 删除单条计划二次确认弹窗（与移动端保持一致） */}
        {deletingTodo && (
          <div className="pf-modal-mask" onClick={() => setDeletingTodo(null)}>
            <div className="pf-modal" onClick={(e) => e.stopPropagation()}>
              <h4>删除计划</h4>
              <p className="pf-dav-hint">
                确定删除「<b>{deletingTodo.title}</b>」吗？
              </p>
              <div className="pf-modal-actions">
                <button className="pf-btn-secondary" onClick={() => setDeletingTodo(null)}>
                  取消
                </button>
                <button
                  className="pf-btn-danger"
                  autoFocus
                  onClick={() => {
                    handleDeleteTodo(deletingTodo.id);
                    setDeletingTodo(null);
                  }}
                >
                  删除
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 批量导入日程表格弹窗 */}
        {importOpen && (
          <div className="pf-modal-mask" onClick={() => setImportOpen(false)}>
            <div className="pf-modal" onClick={(e) => e.stopPropagation()}>
              <h4>批量导入日程</h4>
              <textarea
                autoFocus
                value={importText}
                placeholder={
                  "粘贴 Markdown 表格、网页复制的日程表，或每行一条「时间 | 任务 | 目标」..."
                }
                onChange={(e) => setImportText(e.target.value)}
              />
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: "11.5px",
                  color: "var(--text-secondary)",
                }}
              >
                <span>已识别 {importPreviewCount} 条任务</span>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={importReplace}
                    onChange={(e) => setImportReplace(e.target.checked)}
                  />
                  替换当前全部待办
                </label>
              </div>
              <div className="pf-modal-actions">
                <button className="pf-btn-secondary" onClick={() => setImportOpen(false)}>
                  取消
                </button>
                <button
                  className="pf-btn-primary"
                  disabled={importPreviewCount === 0}
                  onClick={() => void handleConfirmImport()}
                >
                  导入
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 坚果云 WebDAV 云同步设置弹窗 */}
        {davOpen && (
          <div className="pf-modal-mask" onClick={() => !davBusy && setDavOpen(false)}>
            <div className="pf-modal" onClick={(e) => e.stopPropagation()}>
              <h4>坚果云 WebDAV 云同步</h4>
              <p className="pf-dav-hint">
                在坚果云网页端「账户信息 → 安全选项 → 第三方应用管理」添加应用，填入生成的<b>应用密码</b>（非登录密码）。
              </p>
              <label className="pf-dav-toggle">
                <input
                  type="checkbox"
                  checked={davConfig.enabled}
                  onChange={(e) =>
                    setDavConfig((prev) => ({ ...prev, enabled: e.target.checked }))
                  }
                />
                <span>启用自动双向同步（关闭则为纯手动，仅点「立即同步」时上传下载）</span>
              </label>
              <label className="pf-field">
                WebDAV 服务器地址
                <input
                  value={davConfig.serverUrl}
                  placeholder="https://dav.jianguoyun.com/dav/"
                  onChange={(e) =>
                    setDavConfig((prev) => ({ ...prev, serverUrl: e.target.value }))
                  }
                />
              </label>
              <label className="pf-field">
                远端同步目录
                <input
                  value={davConfig.remoteDir}
                  placeholder="PinFlow"
                  onChange={(e) =>
                    setDavConfig((prev) => ({ ...prev, remoteDir: e.target.value }))
                  }
                />
              </label>
              <label className="pf-field">
                坚果云账号邮箱
                <input
                  value={davConfig.username}
                  placeholder="name@example.com"
                  onChange={(e) =>
                    setDavConfig((prev) => ({ ...prev, username: e.target.value }))
                  }
                />
              </label>
              <label className="pf-field">
                应用密码
                <input
                  type="password"
                  value={davConfig.password}
                  placeholder="坚果云第三方应用密码"
                  onChange={(e) =>
                    setDavConfig((prev) => ({ ...prev, password: e.target.value }))
                  }
                />
              </label>
              <div className="pf-dav-status-line">
                {davFeedback ? (
                  <span className={davFeedback.isError ? "is-error" : "is-ok"}>
                    {davFeedback.text}
                  </span>
                ) : (
                  <span>当前状态：{davStatus.message}</span>
                )}
              </div>
              <div className="pf-modal-actions">
                <button
                  className="pf-btn-secondary"
                  disabled={davBusy}
                  onClick={async () => {
                    setDavBusy(true);
                    setDavFeedback(null);
                    try {
                      const msg = await testWebDavConnection(davConfig);
                      setDavFeedback({ text: msg, isError: false });
                    } catch (err) {
                      setDavFeedback({ text: String(err), isError: true });
                    } finally {
                      setDavBusy(false);
                    }
                  }}
                >
                  测试连接
                </button>
                <button
                  className="pf-btn-secondary"
                  disabled={davBusy}
                  onClick={async () => {
                    setDavBusy(true);
                    setDavFeedback(null);
                    try {
                      // 保留用户当前的自动同步开关设置，绝不擅自改回开启
                      const saved = await saveWebDavConfig(davConfig);
                      setDavConfig(saved);
                      const msg = await syncWebDavNow();
                      setDavFeedback({ text: msg, isError: false });
                    } catch (err) {
                      setDavFeedback({ text: String(err), isError: true });
                    } finally {
                      setDavBusy(false);
                    }
                  }}
                >
                  立即同步
                </button>
                <button
                  className="pf-btn-primary"
                  disabled={davBusy}
                  onClick={async () => {
                    setDavBusy(true);
                    try {
                      const saved = await saveWebDavConfig(davConfig);
                      setDavConfig(saved);
                      setDavOpen(false);
                    } catch (err) {
                      setDavFeedback({ text: String(err), isError: true });
                    } finally {
                      setDavBusy(false);
                    }
                  }}
                >
                  保存
                </button>
              </div>
            </div>
          </div>
        )}

        <GuideDialog
          open={guideOpen}
          resolvedMotion={resolvedMotion}
          compact
          onClose={() => setGuideOpen(false)}
        />
      </div>
    </div>
  );
}

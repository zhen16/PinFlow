// ===============================================================================================
// PinFlow 桌面小窗主组件 — 低噪极简、进行中自动滚顶、按任务唯一章节随记 (widget/WidgetApp)
// ===============================================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleHelp,
  Copy,
  FileText,
  FolderOpen,
  Maximize2,
  Monitor,
  Moon,
  Pencil,
  Pin,
  Plus,
  Sun,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  isStudioVisible,
  isTimeRangeActive,
  listenConfigUpdated,
  listenModeChanged,
  listenNoteUpdated,
  listenStudioVisibility,
  loadDailyNote,
  loadWidgetState,
  normalizeTimeRange,
  openNoteInStudio,
  openNotesDir,
  parseBulkTodos,
  parseQuickTodoInput,
  quitPinFlowApp,
  saveDailyNote,
  saveWidgetState,
  setWidgetCollapsed,
  setWidgetMode,
  shiftDayStr,
  todayDayStr,
  type TodoItem,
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

function formatClock(now: Date): string {
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${hh}:${mm} · ${now.getMonth() + 1}月${now.getDate()}日`;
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
  const [quickTodo, setQuickTodo] = useState("");

  // 编辑 / 批量导入弹窗状态
  const [editingTodo, setEditingTodo] = useState<TodoItem | null>(null);
  const [editTime, setEditTime] = useState("");
  const [editTitle, setEditTitle] = useState("");
  const [editGoal, setEditGoal] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importPreviewCount, setImportPreviewCount] = useState(0);
  const [importReplace, setImportReplace] = useState(true);

  // 随时记状态
  const [noteDay, setNoteDay] = useState<string>(() => todayDayStr());
  const [notePath, setNotePath] = useState<string>("");
  const [noteContent, setNoteContent] = useState<string>("");
  const [noteEditorMode, setNoteEditorMode] = useState<"typeset" | "source">("typeset");
  const [noteReloadKey, setNoteReloadKey] = useState(0);
  const [noteStatus, setNoteStatus] = useState("已就绪");
  const [copiedFlag, setCopiedFlag] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [scrollToHeading, setScrollToHeading] = useState<{
    headingIndex: number;
    seq: number;
  } | null>(null);
  const [scrollToLine, setScrollToLine] = useState<{ line: number; seq: number } | null>(null);

  const noteSaveTimerRef = useRef<number | null>(null);
  const latestNoteContentRef = useRef<string>("");
  const latestNoteDayRef = useRef<string>(noteDay);
  latestNoteDayRef.current = noteDay;
  const scrollSeqRef = useRef(0);
  const todoCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const lastScrolledActiveKeyRef = useRef<string>("");
  const planReturnTimerRef = useRef<number | null>(null);
  const editingOpenRef = useRef(false);
  editingOpenRef.current = Boolean(editingTodo || importOpen);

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

  // 初始加载待办状态
  useEffect(() => {
    void loadWidgetState().then((loaded) => setState(loaded));
  }, []);

  // 每 15 秒刷新当前时间与活跃任务高亮
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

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

  // 加载指定日期的每日随记
  const fetchDayNote = useCallback(async (day: string, bumpEditor: boolean) => {
    try {
      const payload = await loadDailyNote(day);
      latestNoteContentRef.current = payload.content;
      setNotePath(payload.path);
      setNoteContent(payload.content);
      setNoteStatus(payload.content.trim() ? "已保存" : "空白");
      if (bumpEditor) {
        setNoteReloadKey((k) => k + 1);
      }
      return payload.content;
    } catch {
      setNoteStatus("读取失败");
      return "";
    }
  }, []);

  useEffect(() => {
    void fetchDayNote(noteDay, true);
  }, [noteDay, fetchDayNote]);

  // 监听大屏保存事件，实现双向热刷新
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listenNoteUpdated((ev) => {
      if (ev.source === "studio" && ev.day === latestNoteDayRef.current) {
        void fetchDayNote(ev.day, true);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, [fetchDayNote]);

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
      await saveDailyNote(latestNoteDayRef.current, latestNoteContentRef.current);
      setNoteStatus("已保存");
    }
  }, []);

  const persistState = useCallback((updater: (prev: WidgetState) => WidgetState) => {
    setState((prev) => {
      if (!prev) return prev;
      const next = updater(prev);
      void saveWidgetState(next);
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

  // 计算当前正在进行的计划任务（优先取未完成项，用于自动滚顶与随记章节联动）
  const activeTodo = useMemo(() => {
    if (!state) return null;
    let fallback: TodoItem | null = null;
    for (const t of state.todos) {
      if (isTimeRangeActive(t.time_range, now)) {
        if (!t.done) return t;
        if (!fallback) fallback = t;
      }
    }
    return fallback;
  }, [state, now]);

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

  const handleToggleCollapse = async () => {
    if (!state) return;
    const next = !state.collapsed;
    await setWidgetCollapsed(next);
    setState((prev) => (prev ? { ...prev, collapsed: next } : prev));
  };

  const handleSwitchTab = async (tab: "plan" | "notes") => {
    if (activeTab === "notes" && tab === "plan") {
      await flushPendingNoteSave();
    }
    if (state?.collapsed) {
      await setWidgetCollapsed(false);
      setState((prev) => (prev ? { ...prev, collapsed: false } : prev));
    }
    setActiveTab(tab);
  };

  const handleAddQuickTodo = () => {
    const parsed = parseQuickTodoInput(quickTodo);
    if (!parsed.title) return;
    const item: TodoItem = {
      id: `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 6)}`,
      title: parsed.title,
      time_range: parsed.time_range,
      goal: parsed.goal,
      done: false,
    };
    persistState((prev) => ({ ...prev, todos: [...prev.todos, item] }));
    setQuickTodo("");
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

  const handleMoveTodo = (index: number, delta: number) => {
    persistState((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.todos.length) return prev;
      const arr = [...prev.todos];
      [arr[index], arr[target]] = [arr[target], arr[index]];
      return { ...prev, todos: arr };
    });
  };

  const openEditModal = (item: TodoItem) => {
    setEditingTodo(item);
    setEditTime(item.time_range);
    setEditTitle(item.title);
    setEditGoal(item.goal);
  };

  const saveEditModal = () => {
    if (!editingTodo || !editTitle.trim()) return;
    persistState((prev) => ({
      ...prev,
      todos: prev.todos.map((t) =>
        t.id === editingTodo.id
          ? {
              ...t,
              time_range: normalizeTimeRange(editTime),
              title: editTitle.trim(),
              goal: editGoal.trim(),
            }
          : t
      ),
    }));
    setEditingTodo(null);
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
    latestNoteContentRef.current = nextMd;
    setNoteContent(nextMd);
    setNoteStatus("保存中...");
    if (noteSaveTimerRef.current !== null) {
      window.clearTimeout(noteSaveTimerRef.current);
    }
    noteSaveTimerRef.current = window.setTimeout(() => {
      noteSaveTimerRef.current = null;
      void saveDailyNote(latestNoteDayRef.current, latestNoteContentRef.current).then(() => {
        setNoteStatus("已保存");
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
        if (state?.collapsed) {
          await setWidgetCollapsed(false);
          setState((prev) => (prev ? { ...prev, collapsed: false } : prev));
        }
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
    [activeTab, fetchDayNote, flushPendingNoteSave, state?.collapsed]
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
  const isToday = noteDay === todayDayStr();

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
              onClick={() => setImportOpen(true)}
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
                <input
                  className="pf-note-input"
                  value={state.note}
                  placeholder="添加今日焦点备注..."
                  onChange={(e) =>
                    persistState((prev) => ({ ...prev, note: e.target.value }))
                  }
                />

                <div className="pf-todo-list" onScroll={schedulePlanAutoReturn}>
                  {state.todos.length === 0 ? (
                    <div className="pf-empty">
                      还没有任务，可在下方回车添加或点击右上角上传图标批量导入日程表
                    </div>
                  ) : (
                    state.todos.map((item, idx) => {
                      const active = !item.done && isTimeRangeActive(item.time_range, now);
                      return (
                        <div
                          key={item.id}
                          ref={(node) => {
                            if (node) todoCardRefs.current.set(item.id, node);
                            else todoCardRefs.current.delete(item.id);
                          }}
                          className={`pf-todo-card ${active ? "active" : ""} ${
                            item.done ? "done" : ""
                          }`}
                          onDoubleClick={() => openEditModal(item)}
                        >
                          <span className="pf-accent" />
                          <button
                            className={`pf-check ${item.done ? "checked" : ""}`}
                            onClick={() => handleToggleTodo(item.id)}
                          >
                            {item.done && <Check size={11} strokeWidth={3} />}
                          </button>

                          <div className="pf-todo-main">
                            <div className="pf-todo-meta">
                              {item.time_range && (
                                <span className="pf-time-badge">{item.time_range}</span>
                              )}
                              {active && <span className="pf-now-badge">进行中</span>}
                              <div className="pf-todo-actions">
                                <button
                                  className="pf-act-btn"
                                  title="切到随时记，直达此任务章节写笔记"
                                  onClick={() =>
                                    void focusOrCreateTaskSection(item.title, todayDayStr())
                                  }
                                >
                                  <FileText size={11} />
                                </button>
                                <button
                                  className="pf-act-btn"
                                  title="上移"
                                  onClick={() => handleMoveTodo(idx, -1)}
                                >
                                  <ArrowUp size={11} />
                                </button>
                                <button
                                  className="pf-act-btn"
                                  title="下移"
                                  onClick={() => handleMoveTodo(idx, 1)}
                                >
                                  <ArrowDown size={11} />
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
                                  onClick={() => handleDeleteTodo(item.id)}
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

                <div className="pf-quick-row">
                  <input
                    className="pf-quick-input"
                    value={quickTodo}
                    placeholder="回车添加，如 19:00~19:30 | 任务 | 目标"
                    onChange={(e) => setQuickTodo(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleAddQuickTodo();
                    }}
                  />
                  <button className="pf-add-btn" onClick={handleAddQuickTodo} title="添加待办">
                    <Plus size={15} />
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
                      scrollToHeading={scrollToHeading}
                      linkOpenMode="cmd_click"
                      documentPath={notePath || null}
                      messages={messages}
                      onActiveHeadingChange={NOOP}
                      onOpenLocalPath={NOOP}
                      onScrollChange={NOOP}
                      onChange={handleNoteChange}
                    />
                  ) : (
                    <SourceEditor
                      key={`src-${noteDay}-${noteReloadKey}`}
                      initialContent={noteContent}
                      showLineNumbers={false}
                      scrollToLine={scrollToLine}
                      outlineItems={noteOutline}
                      onActiveHeadingChange={NOOP}
                      onScrollChange={NOOP}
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

        {/* 编辑单条待办弹窗 */}
        {editingTodo && (
          <div className="pf-modal-mask" onClick={() => setEditingTodo(null)}>
            <div className="pf-modal" onClick={(e) => e.stopPropagation()}>
              <h4>编辑待办</h4>
              <label className="pf-field">
                时间段（可选）
                <input
                  value={editTime}
                  placeholder="例如 17:00~17:40"
                  onChange={(e) => setEditTime(e.target.value)}
                />
              </label>
              <label className="pf-field">
                任务名
                <input
                  autoFocus
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") saveEditModal();
                  }}
                />
              </label>
              <label className="pf-field">
                目标 / 备注（可选）
                <input
                  value={editGoal}
                  onChange={(e) => setEditGoal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") saveEditModal();
                  }}
                />
              </label>
              <div className="pf-modal-actions">
                <button className="pf-btn-secondary" onClick={() => setEditingTodo(null)}>
                  取消
                </button>
                <button
                  className="pf-btn-primary"
                  disabled={!editTitle.trim()}
                  onClick={saveEditModal}
                >
                  保存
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

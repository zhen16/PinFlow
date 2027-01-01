// ===============================================================================================
// Arolia 页面与文档标签管理 (App)
// ===============================================================================================
// 职责：管理打开的文档标签、编辑模式、文件读写、拖放打开、菜单快捷键与本地配置持久化。
// 边界：颜色和尺寸来自样式文件，界面文字来自词典，欢迎短文来自独立模块。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  MARKDOWN_FILE_PATTERN,
  createMarkdownInFolder,
  extractFileName,
  getPinFlowNotesDir,
  inspectMarkdownFile,
  listMarkdownTree,
  openFolderDialog,
  openMarkdownDialog,
  openMarkdownFromTree,
  readMarkdownFile,
  saveMarkdownDialog,
  writeMarkdownFile,
  type FilePayload,
  type FileSignature,
  type FileTreePayload,
} from "./bridge/files";
import {
  loadAppConfig,
  loadAppState,
  saveAppConfig,
  saveAppState,
  type AppConfig,
  type AppState,
  type OutlinePanelTab,
} from "./bridge/settings";
import {
  confirmAppExit,
  hideMainWindow,
  isMacOSPlatform,
  isMainWindowMaximized,
  isTauriRuntime,
  listenMenuActions,
  listenOpenFiles,
  listenWindowReopened,
  minimizeMainWindow,
  revealInFileManager,
  showMainWindow,
  takePendingOpenFiles,
  toggleMaximizeMainWindow,
  type MenuAction,
} from "./bridge/platform";
import { extractOutline, type OutlineItem } from "./editor/outline";
import { TypesetEditor } from "./editor/TypesetEditor";
import { SourceEditor } from "./editor/SourceEditor";
import { analyzeWordCount } from "./editor/wordCount";
import { formatErrorDetail, getMessages, resolveLocale } from "./localization/composer";
import {
  AUTO_SAVE_DELAY_MS,
  DEFAULT_APP_SETTINGS,
  applyRootVisuals,
  resolveMotion,
  resolveTheme,
  settingsFromConfig,
  type AppSettings,
} from "./state/appSettings";
import {
  buildUntitledTab,
  normalizeRecentList,
  signaturesEqual,
  type TabDocument,
} from "./state/tabSession";
import { useAppVisuals } from "./state/useAppVisuals";
import { useFindReplace } from "./state/useFindReplace";
import { useReadingPositions } from "./state/useReadingPositions";
import { AboutDialog } from "./shell/AboutDialog";
import { GuideDialog } from "./shell/GuideDialog";
import { OutlinePopover } from "./shell/OutlinePopover";
import { PathBar } from "./shell/PathBar";
import { SettingsDialog } from "./shell/SettingsDialog";
import { TabBar, type EditMode } from "./shell/TabBar";
import { ConflictDiffDialog } from "./shell/ConflictDiffDialog";
import { FindReplaceBar } from "./shell/FindReplaceBar";
import { UnsavedDialog } from "./shell/UnsavedDialog";
import { getMotionDurationMs, useAnimatedPresence } from "./visual/motion";

const SHORTCUT_DEDUP_MS = 80; // 系统菜单与网页按键兜底的防重窗口 (ms)
const CONFIG_SAVE_DEBOUNCE_MS = 220; // config.json 防抖写盘延迟 (ms)
const APP_STATE_SAVE_DEBOUNCE_MS = 450; // state.json 防抖写盘延迟 (ms)
const EXTERNAL_POLL_INTERVAL_MS = 2000; // 外部文件变动轻量轮询间隔 (ms)
const TOAST_DURATION_MS = 2200; // 底部轻提示自动消失时长 (ms)
const BANNER_PULSE_DURATION_MS = 4100; // 外部提醒横幅 3 次呼吸动画时长（对齐 overlays.css 1350ms × 3 + 50ms 缓冲）
const EMPTY_FIND_QUERY = { query: "", caseSensitive: false } as const;
const NOOP_CALLBACK = () => {};

interface ActiveUnsavedPrompt {
  fileName: string;
  multiple: boolean;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
}

export function App() {
  // ---------------------------------------------------------------------------------------------
  // 全局偏好、外观语言与标签会话状态
  // ---------------------------------------------------------------------------------------------
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [configReady, setConfigReady] = useState<boolean>(() => !isTauriRuntime());
  const { locale, messages, welcomeMarkdown, resolvedMotion } = useAppVisuals(
    settings,
    configReady
  );

  const [tabs, setTabs] = useState<TabDocument[]>(() => [
    buildUntitledTab(messages.welcomeTabTitle, "", true),
  ]);
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0].id);
  const [editMode, setEditMode] = useState<EditMode>("typeset");
  const [isScrolled, setIsScrolled] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineTab, setOutlineTab] = useState<OutlinePanelTab>("outline");
  const [notesDirRoot, setNotesDirRoot] = useState<string | null>(null);
  const [fileTreeRoot, setFileTreeRoot] = useState<string | null>(null);
  const [fileTree, setFileTree] = useState<FileTreePayload | null>(null);
  const [fileTreeLoading, setFileTreeLoading] = useState(false);
  const [fileTreeError, setFileTreeError] = useState<string | null>(null);
  const [activeHeadingIndex, setActiveHeadingIndex] = useState<number | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [conflictDiffTabId, setConflictDiffTabId] = useState<string | null>(null);
  const [pendingCloseTabId, setPendingCloseTabId] = useState<string | null>(null);
  const [pendingExitMode, setPendingExitMode] = useState<
    "quit" | "close_window" | "close_window_quit" | null
  >(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);
  const isMacOS = isMacOSPlatform();
  const shouldQuitOnLastTabOrClose = !isMacOS || settings.quitWhenLastTabCloses;
  const [closingTabIds, setClosingTabIds] = useState<string[]>([]);
  const [recentFiles, setRecentFiles] = useState<string[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [bannerPulsing, setBannerPulsing] = useState(false);
  const [externalBannerVisualOpen, setExternalBannerVisualOpen] = useState(false);
  const [scrollToHeading, setScrollToHeading] = useState<{
    headingIndex: number;
    seq: number;
  } | null>(null);
  const [scrollToLine, setScrollToLine] = useState<{ line: number; seq: number } | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const configSaveTimerRef = useRef<number | null>(null);
  const stateSaveTimerRef = useRef<number | null>(null);
  const buildStateSnapshotRef = useRef<(() => AppState) | null>(null);
  const bannerPulseTimerRef = useRef<number | null>(null);
  const bannerPulseRafRef = useRef(0);
  const bannerLastAlertKeyRef = useRef<string | null>(null);
  const bannerUserInteractedRef = useRef(false);
  const bannerPendingReAlertRef = useRef(false);
  const closingTabIdsRef = useRef<string[]>([]);
  closingTabIdsRef.current = closingTabIds;
  const closingTimersRef = useRef<Map<string, number>>(new Map());
  const lastUnsavedPromptRef = useRef<ActiveUnsavedPrompt | null>(null);
  const windowHiddenRef = useRef(false);
  const scrollSeqRef = useRef(0);
  const configHydratedRef = useRef(!isTauriRuntime());
  const lastMenuDispatchRef = useRef<{ action: MenuAction; at: number } | null>(null);
  const savingTabIdsRef = useRef<Set<string>>(new Set());
  const checkingExternalRef = useRef(false);
  const tabsRef = useRef<TabDocument[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const lastExternalBannerRef = useRef<{
    tab: TabDocument;
    status: "conflict" | "deleted";
  } | null>(null);
  const prevEditModeRef = useRef<EditMode>(editMode);

  const clearPendingStateSave = useCallback(() => {
    if (stateSaveTimerRef.current !== null) {
      window.clearTimeout(stateSaveTimerRef.current);
      stateSaveTimerRef.current = null;
    }
  }, []);

  const scheduleStateSave = useCallback(() => {
    if (!isTauriRuntime() || !configHydratedRef.current) {
      return;
    }
    clearPendingStateSave();
    stateSaveTimerRef.current = window.setTimeout(() => {
      stateSaveTimerRef.current = null;
      const snapshot = buildStateSnapshotRef.current?.();
      if (!snapshot) {
        return;
      }
      void saveAppState(snapshot).catch(() => {});
    }, APP_STATE_SAVE_DEBOUNCE_MS);
  }, [clearPendingStateSave]);

  const readingPositions = useReadingPositions(
    settings.rememberReadingPosition,
    scheduleStateSave
  );
  const {
    hydrateReadingPositions,
    getReadingPositions,
    setPersistedReadingRatio,
    handleScrollRatioChange,
    getInitialScrollRatio,
    getSessionScrollRatio,
    deleteSessionScrollRatio,
    clearSessionScrollRatios,
  } = readingPositions;

  const findReplace = useFindReplace(activeTabId);

  const showToast = useCallback((text: string) => {
    setToast(text);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, TOAST_DURATION_MS);
  }, []);

  // 卸载时清理尚未结束的提示、配置防抖与标签关闭计时器
  useEffect(() => {
    const timers = closingTimersRef.current;
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (configSaveTimerRef.current !== null) {
        window.clearTimeout(configSaveTimerRef.current);
      }
      if (stateSaveTimerRef.current !== null) {
        window.clearTimeout(stateSaveTimerRef.current);
      }
      if (bannerPulseTimerRef.current !== null) {
        window.clearTimeout(bannerPulseTimerRef.current);
      }
      if (bannerPulseRafRef.current !== 0) {
        window.cancelAnimationFrame(bannerPulseRafRef.current);
      }
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  // 启动时注册外部打开监听并读取 `config.json`，合并恢复标签与冷启动文件关联传入的文档
  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }
    let active = true;
    let hydratingStartup = true;
    const lateLiveOpenPaths: string[] = [];
    let unlistenOpenFiles: (() => void) | undefined;

    void (async () => {
      try {
        // 先挂载实时推送监听，再领走冷启动暂存队列；若首屏标签尚未组装完则先暂存，避免与 setTabs 相互覆盖
        const stopOpenListener = await listenOpenFiles((paths) => {
          windowHiddenRef.current = false;
          const uniquePaths = Array.from(new Set(paths));
          if (hydratingStartup) {
            for (const filePath of uniquePaths) {
              if (!lateLiveOpenPaths.includes(filePath)) {
                lateLiveOpenPaths.push(filePath);
              }
            }
            return;
          }
          void (async () => {
            for (const filePath of uniquePaths) {
              await openDocumentByPathRef.current(filePath);
            }
          })();
        });
        if (!active) {
          stopOpenListener();
          return;
        }
        unlistenOpenFiles = stopOpenListener;

        const [cfg, appState] = await Promise.all([
          loadAppConfig(),
          loadAppState().catch(() => null),
        ]);
        if (!active) {
          return;
        }
        hydrateReadingPositions(appState?.readingPositions);

        const loadedSettings = cfg ? settingsFromConfig(cfg) : DEFAULT_APP_SETTINGS;
        const startupMessages = getMessages(resolveLocale(loadedSettings.language));
        if (cfg) {
          const sysDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
          const sysReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          applyRootVisuals(
            resolveTheme(loadedSettings.theme, sysDark),
            resolveMotion(loadedSettings.motionPreset, sysReduced),
            loadedSettings
          );
          setSettings(loadedSettings);
        }
        if (appState) {
          setEditMode(appState.session.editMode === "source" ? "source" : "typeset");
          setOutlineOpen(Boolean(appState.session.outlineOpen));
          setOutlineTab(appState.session.outlineTab === "files" ? "files" : "outline");
          setFileTreeRoot(appState.session.fileTreeRoot ?? null);
        }
        const defaultNotesDir = await getPinFlowNotesDir().catch(() => null);
        if (active && defaultNotesDir) {
          setNotesDirRoot(defaultNotesDir);
        }

        const initialTabs: TabDocument[] = [];
        let restoredActiveId: string | null = null;
        if (appState && loadedSettings.restoreSession && appState.session.lastOpenFiles.length > 0) {
          for (const filePath of appState.session.lastOpenFiles) {
            try {
              const doc = await readMarkdownFile(filePath);
              const restoredTab: TabDocument = {
                id: crypto.randomUUID(),
                path: doc.path,
                fileName: doc.fileName,
                pathSegments: doc.pathSegments,
                content: doc.content,
                savedContent: doc.content,
                diskSignature: { exists: true, modifiedMs: doc.modifiedMs, len: doc.len },
              };
              initialTabs.push(restoredTab);
              if (doc.path === appState.session.lastActiveFile) {
                restoredActiveId = restoredTab.id;
              }
            } catch {
              // 已被移动或删除的文件安静跳过，不阻断启动
            }
          }
        }

        let externalActiveId: string | null = null;
        const openedRecentPaths: string[] = [];
        const appendExternalPaths = async (paths: string[]) => {
          for (const filePath of paths) {
            try {
              const doc = await readMarkdownFile(filePath);
              const existing = initialTabs.find((tab) => tab.path === doc.path);
              if (existing) {
                externalActiveId = existing.id;
                continue;
              }
              const nextTab: TabDocument = {
                id: crypto.randomUUID(),
                path: doc.path,
                fileName: doc.fileName,
                pathSegments: doc.pathSegments,
                content: doc.content,
                savedContent: doc.content,
                diskSignature: { exists: true, modifiedMs: doc.modifiedMs, len: doc.len },
              };
              initialTabs.push(nextTab);
              externalActiveId = nextTab.id;
              openedRecentPaths.push(doc.path);
            } catch (err) {
              if (active) {
                showToast(
                  `${startupMessages.readErrorPrefix}${formatErrorDetail(err, startupMessages)}`
                );
              }
            }
          }
        };

        const pendingPaths = await takePendingOpenFiles();
        await appendExternalPaths(pendingPaths);
        // 在无 await 的同步提交前彻底排干首屏装配期间到达的实时打开事件，避免与已恢复标签重复
        while (lateLiveOpenPaths.length > 0) {
          const drained = Array.from(new Set(lateLiveOpenPaths.splice(0, lateLiveOpenPaths.length)));
          await appendExternalPaths(drained);
        }

        if (!active) {
          return;
        }
        hydratingStartup = false;
        setRecentFiles(
          normalizeRecentList([
            ...openedRecentPaths.reverse(),
            ...(appState?.session.recentFiles ?? []),
          ])
        );
        if (initialTabs.length > 0) {
          setTabs(initialTabs);
          setActiveTabId(externalActiveId ?? restoredActiveId ?? initialTabs[0].id);
        }
      } catch {
        // 配置读取异常时仍领走冷启动待打开路径与期间到达的实时事件，确保外部传入文档不丢失
        const fallbackPending = await takePendingOpenFiles().catch(() => []);
        const fallbackAll = Array.from(
          new Set([
            ...fallbackPending,
            ...lateLiveOpenPaths.splice(0, lateLiveOpenPaths.length),
          ])
        );
        hydratingStartup = false;
        if (active && fallbackAll.length > 0) {
          windowHiddenRef.current = false;
          for (const filePath of fallbackAll) {
            if (!active) {
              break;
            }
            await openDocumentByPathRef.current(filePath);
          }
        }
      } finally {
        if (active) {
          configHydratedRef.current = true;
          setConfigReady(true);
        }
      }
    })();

    return () => {
      active = false;
      unlistenOpenFiles?.();
    };
  }, [hydrateReadingPositions, showToast]);

  const activeTab = useMemo(
    () =>
      tabs.find((tab) => tab.id === activeTabId && !closingTabIds.includes(tab.id)) ??
      tabs.find((tab) => !closingTabIds.includes(tab.id)) ??
      tabs[0],
    [tabs, activeTabId, closingTabIds]
  );

  // 未试写过的欢迎页内容在渲染期同步由当前语言派生，避免切换语言时内容滞后一拍
  const activeContent =
    activeTab.isWelcome && !activeTab.isWelcomeEdited ? welcomeMarkdown : activeTab.content;

  // 构建待落盘的用户偏好 AppConfig 快照（仅存用户设置，不混入运行状态）
  const buildConfigSnapshot = useCallback((): AppConfig => {
    return {
      general: {
        theme: settings.theme,
        language: settings.language,
        linkOpenMode: settings.linkOpenMode,
        motionPreset: settings.motionPreset,
        quitWhenLastTabCloses: settings.quitWhenLastTabCloses,
        restoreSession: settings.restoreSession,
        rememberReadingPosition: settings.rememberReadingPosition,
        autoSave: settings.autoSave,
        autoSaveDelay: settings.autoSaveDelay,
        autoSaveOnBlur: settings.autoSaveOnBlur,
        showLineNumbers: settings.showLineNumbers,
      },
      typography: {
        fontFamily: settings.fontFamily,
        fontSize: settings.fontSize,
        lineHeight: settings.lineHeight,
        letterSpacing: settings.letterSpacing,
        lineWidth: settings.lineWidth,
      },
      bottomBar: {
        showPathBar: settings.showPathBar,
        showCopyPath: settings.showCopyPath,
        showRevealInFileManager: settings.showRevealInFileManager,
        showWordCount: settings.showWordCount,
      },
    };
  }, [settings]);

  const effectiveTreeRoot = fileTreeRoot ?? notesDirRoot;
  const isNotesDirRoot = Boolean(
    effectiveTreeRoot &&
      notesDirRoot &&
      effectiveTreeRoot.replace(/\\/g, "/").toLowerCase() ===
        notesDirRoot.replace(/\\/g, "/").toLowerCase()
  );

  // 构建待落盘的运行期 AppState 快照（窗口几何在 Rust 侧自动合并，阅读进度统一在此合并避免互相覆盖）
  const buildStateSnapshot = useCallback((): AppState => {
    return {
      window: { width: 1360, height: 880, x: null, y: null },
      session: {
        editMode,
        outlineOpen,
        outlineTab,
        fileTreeRoot: isNotesDirRoot ? null : fileTreeRoot,
        lastOpenFiles: tabs
          .filter((tab) => tab.path !== null && !closingTabIds.includes(tab.id))
          .map((tab) => tab.path as string),
        lastActiveFile: activeTab?.path ?? null,
        recentFiles: normalizeRecentList(recentFiles),
      },
      readingPositions: getReadingPositions(),
    };
  }, [
    activeTab?.path,
    closingTabIds,
    editMode,
    fileTreeRoot,
    getReadingPositions,
    isNotesDirRoot,
    outlineOpen,
    outlineTab,
    recentFiles,
    tabs,
  ]);
  buildStateSnapshotRef.current = buildStateSnapshot;

  const clearPendingConfigSave = useCallback(() => {
    if (configSaveTimerRef.current !== null) {
      window.clearTimeout(configSaveTimerRef.current);
      configSaveTimerRef.current = null;
    }
  }, []);

  const handleReorderTabs = useCallback((fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex) {
      return;
    }
    setTabs((prev) => {
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prev.length ||
        toIndex >= prev.length
      ) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  }, []);

  // 防抖写入本地 `config.json`（仅在偏好变化时触发）
  useEffect(() => {
    if (!isTauriRuntime() || !configHydratedRef.current) {
      return;
    }
    clearPendingConfigSave();
    configSaveTimerRef.current = window.setTimeout(() => {
      configSaveTimerRef.current = null;
      void saveAppConfig(buildConfigSnapshot()).catch(() => {});
    }, CONFIG_SAVE_DEBOUNCE_MS);
    return clearPendingConfigSave;
  }, [buildConfigSnapshot, clearPendingConfigSave]);

  // 防抖写入本地 `state.json`（会话、视图与阅读进度统一落盘）
  useEffect(() => {
    scheduleStateSave();
    return clearPendingStateSave;
  }, [buildStateSnapshot, clearPendingStateSave, scheduleStateSave]);

  // 当前标签切换到某种模式时记入按需保活集合，切去另一模式仅查看未改动时可无损保留原撤销栈
  useEffect(() => {
    setTabs((prev) => {
      const target = prev.find((tab) => tab.id === activeTab.id);
      if (!target || target.keptModes?.[editMode]) {
        return prev;
      }
      return prev.map((tab) =>
        tab.id === activeTab.id
          ? { ...tab, keptModes: { ...tab.keptModes, [editMode]: true } }
          : tab
      );
    });
  }, [activeTab.id, editMode]);

  // 切换排版/源码视图时，将焦点平滑移至新可见的编辑器，避免隐藏视图继续拦截 ⌘Z 等键盘操作
  useEffect(() => {
    if (prevEditModeRef.current === editMode) {
      return;
    }
    prevEditModeRef.current = editMode;
    if (
      findReplace.findOpen ||
      settingsOpen ||
      aboutOpen ||
      conflictDiffTabId ||
      pendingCloseTabId ||
      pendingExitMode
    ) {
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      findReplace.editorFindHandleRef.current?.focusEditor();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [
    aboutOpen,
    conflictDiffTabId,
    editMode,
    findReplace.editorFindHandleRef,
    findReplace.findOpen,
    pendingCloseTabId,
    pendingExitMode,
    settingsOpen,
  ]);

  const outlineItems = useMemo(() => extractOutline(activeContent), [activeContent]);

  const activeWordStats = useMemo(() => analyzeWordCount(activeContent), [activeContent]);

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const updateTabContent = useCallback(
    (tabId: string, nextContent: string, editedMode: EditMode) => {
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? {
                ...tab,
                content: nextContent,
                isWelcomeEdited: tab.isWelcome ? true : tab.isWelcomeEdited,
                // 在当前模式实际编辑后，立刻释放另一模式的保活实例，避免持有过期内容
                keptModes: { [editedMode]: true },
              }
            : tab
        )
      );
    },
    []
  );

  const recordRecentFile = useCallback((filePath: string) => {
    setRecentFiles((prev) => normalizeRecentList([filePath, ...prev]));
  }, []);

  const revealWindowIfHidden = useCallback(() => {
    if (!windowHiddenRef.current) {
      return;
    }
    windowHiddenRef.current = false;
    // 隐藏窗口下 rAF 可能被 WebKit 节流，直接走异步显窗命令避免死锁
    void showMainWindow().catch(() => {});
  }, []);

  const handleNewTab = useCallback(() => {
    const wasHidden = windowHiddenRef.current;
    const fresh = buildUntitledTab(messages.untitledTab, "");
    setTabs((prev) => (wasHidden ? [fresh] : [...prev, fresh]));
    setActiveTabId(fresh.id);
    revealWindowIfHidden();
  }, [messages.untitledTab, revealWindowIfHidden]);

  /** 打开或切换到欢迎页（已有欢迎标签时直接激活，不重复堆叠多个欢迎页）。 */
  const handleShowWelcome = useCallback(() => {
    const existingWelcome = tabs.find(
      (tab) => tab.isWelcome && !closingTabIdsRef.current.includes(tab.id)
    );
    if (existingWelcome) {
      setActiveTabId(existingWelcome.id);
      revealWindowIfHidden();
      return;
    }
    const wasHidden = windowHiddenRef.current;
    const welcome = buildUntitledTab(messages.welcomeTabTitle, "", true);
    setTabs((prev) => {
      if (
        wasHidden ||
        (prev.length === 1 && !prev[0].isWelcome && prev[0].path === null && prev[0].content === "")
      ) {
        return [welcome];
      }
      return [...prev, welcome];
    });
    setActiveTabId(welcome.id);
    revealWindowIfHidden();
  }, [messages.welcomeTabTitle, revealWindowIfHidden, tabs]);

  /** 将已读取的文档载入标签页：已在标签中则直接切换过去，否则替换空白/欢迎页或新增标签。 */
  const openLoadedDocument = useCallback(
    (loaded: FilePayload) => {
      const sameLoaded = tabs.find(
        (tab) => tab.path === loaded.path && !closingTabIdsRef.current.includes(tab.id)
      );
      if (sameLoaded) {
        setActiveTabId(sameLoaded.id);
        return;
      }
      const nextTab: TabDocument = {
        id: crypto.randomUUID(),
        path: loaded.path,
        fileName: loaded.fileName,
        pathSegments: loaded.pathSegments,
        content: loaded.content,
        savedContent: loaded.content,
        diskSignature: { exists: true, modifiedMs: loaded.modifiedMs, len: loaded.len },
      };
      setTabs((prev) => {
        // 若当前仅有一个未试写过的欢迎页或未输入过内容的空白页，打开首个真实文档时自动让位替换
        if (
          prev.length === 1 &&
          ((prev[0].isWelcome && !prev[0].isWelcomeEdited) ||
            (!prev[0].isWelcome && prev[0].path === null && prev[0].content === ""))
        ) {
          return [nextTab];
        }
        return [...prev, nextTab];
      });
      setActiveTabId(nextTab.id);
      recordRecentFile(loaded.path);
    },
    [recordRecentFile, tabs]
  );

  /** 按路径打开一个 Markdown 文档：已在标签中则直接切换过去，否则读取并新建标签。 */
  const openDocumentByPath = useCallback(
    async (filePath: string) => {
      try {
        const existing = tabs.find(
          (tab) => tab.path === filePath && !closingTabIdsRef.current.includes(tab.id)
        );
        if (existing) {
          setActiveTabId(existing.id);
          return;
        }
        const loaded = await readMarkdownFile(filePath);
        openLoadedDocument(loaded);
      } catch (err) {
        showToast(`${messages.readErrorPrefix}${formatErrorDetail(err, messages)}`);
      }
    },
    [messages, openLoadedDocument, showToast, tabs]
  );

  const loadFileTree = useCallback(
    async (targetRoot: string | null) => {
      if (!targetRoot) {
        setFileTree(null);
        setFileTreeError(null);
        return;
      }
      setFileTreeLoading(true);
      setFileTreeError(null);
      try {
        const payload = await listMarkdownTree(targetRoot);
        setFileTree(payload);
      } catch (err) {
        // 若历史记住的目录已失效，自动回退到 PinFlow 默认随记目录
        if (notesDirRoot && targetRoot !== notesDirRoot) {
          setFileTreeRoot(null);
          try {
            const fallback = await listMarkdownTree(notesDirRoot);
            setFileTree(fallback);
            setFileTreeError(null);
            return;
          } catch {
            // 回退也失败时落入统一错误提示
          }
        }
        setFileTree(null);
        setFileTreeError(formatErrorDetail(err, messages));
      } finally {
        setFileTreeLoading(false);
      }
    },
    [messages, notesDirRoot]
  );

  // 打开文件树页签或切换根目录时自动拉取目录树
  useEffect(() => {
    if (!configReady || !outlineOpen || outlineTab !== "files") {
      return;
    }
    void loadFileTree(effectiveTreeRoot);
  }, [configReady, effectiveTreeRoot, loadFileTree, outlineOpen, outlineTab]);

  const handleOpenFolderForTree = useCallback(async () => {
    try {
      const selected = await openFolderDialog();
      if (!selected) {
        return;
      }
      setFileTreeRoot(selected);
      setOutlineTab("files");
      setOutlineOpen(true);
      await loadFileTree(selected);
    } catch (err) {
      showToast(`${messages.readErrorPrefix}${formatErrorDetail(err, messages)}`);
    }
  }, [loadFileTree, messages, showToast]);

  const handleSwitchToNotesDir = useCallback(async () => {
    const dir = notesDirRoot ?? (await getPinFlowNotesDir().catch(() => null));
    if (!dir) {
      return;
    }
    setNotesDirRoot(dir);
    setFileTreeRoot(null);
    await loadFileTree(dir);
  }, [loadFileTree, notesDirRoot]);

  const handleSelectFileFromTree = useCallback(
    async (filePath: string) => {
      if (!effectiveTreeRoot) {
        return;
      }
      const existing = tabs.find(
        (tab) =>
          tab.path &&
          tab.path.replace(/\\/g, "/").toLowerCase() ===
            filePath.replace(/\\/g, "/").toLowerCase() &&
          !closingTabIdsRef.current.includes(tab.id)
      );
      if (existing) {
        setActiveTabId(existing.id);
        return;
      }
      try {
        const loaded = await openMarkdownFromTree(effectiveTreeRoot, filePath);
        openLoadedDocument(loaded);
      } catch (err) {
        showToast(`${messages.readErrorPrefix}${formatErrorDetail(err, messages)}`);
      }
    },
    [effectiveTreeRoot, messages, openLoadedDocument, showToast, tabs]
  );

  const handleCreateFileInTree = useCallback(
    async (parentDir: string, fileName: string): Promise<boolean> => {
      if (!effectiveTreeRoot) {
        return false;
      }
      try {
        const created = await createMarkdownInFolder(effectiveTreeRoot, parentDir, fileName);
        openLoadedDocument(created);
        await loadFileTree(effectiveTreeRoot);
        return true;
      } catch (err) {
        showToast(formatErrorDetail(err, messages));
        return false;
      }
    },
    [effectiveTreeRoot, loadFileTree, messages, openLoadedDocument, showToast]
  );

  const openDocumentByPathRef = useRef(openDocumentByPath);
  openDocumentByPathRef.current = openDocumentByPath;

  const handleOpenFiles = useCallback(async () => {
    try {
      const selectedPaths = await openMarkdownDialog();
      if (selectedPaths.length === 0) {
        return;
      }
      for (const filePath of selectedPaths) {
        await openDocumentByPath(filePath);
      }
      revealWindowIfHidden();
    } catch (err) {
      showToast(`${messages.readErrorPrefix}${formatErrorDetail(err, messages)}`);
    }
  }, [messages, openDocumentByPath, revealWindowIfHidden, showToast]);

  const saveTab = useCallback(
    async (
      tab: TabDocument,
      forceSaveAs = false,
      options?: { silent?: boolean }
    ): Promise<boolean> => {
      const silent = Boolean(options?.silent);
      const contentToSave =
        tab.isWelcome && !tab.isWelcomeEdited ? welcomeMarkdown : tab.content;
      savingTabIdsRef.current.add(tab.id);
      try {
        let targetPath = forceSaveAs ? null : tab.path;
        if (!targetPath) {
          targetPath = await saveMarkdownDialog(
            tab.isWelcome ? messages.untitledTab : tab.fileName
          );
          if (!targetPath) {
            return false;
          }
        }

        const writtenSig = await writeMarkdownFile(targetPath, contentToSave);
        const needsMetadataReload = forceSaveAs || tab.path === null;
        const reloaded = needsMetadataReload
          ? await readMarkdownFile(targetPath).catch(() => null)
          : null;
        const resolvedPath = reloaded?.path ?? targetPath;
        const nextName = reloaded?.fileName ?? extractFileName(targetPath);
        const nextSegments = reloaded?.pathSegments ?? tab.pathSegments;
        const nextSig: FileSignature = reloaded
          ? { exists: true, modifiedMs: reloaded.modifiedMs, len: reloaded.len }
          : writtenSig;

        setTabs((prev) =>
          prev.map((item) =>
            item.id === tab.id
              ? {
                  ...item,
                  path: resolvedPath,
                  fileName: nextName,
                  pathSegments: nextSegments,
                  // 写盘期间如果用户继续输入，保留实时正文，仅推进 savedContent 快照
                  content:
                    item.isWelcome && !item.isWelcomeEdited ? contentToSave : item.content,
                  savedContent: contentToSave,
                  isWelcome: false,
                  isWelcomeEdited: false,
                  diskSignature: nextSig,
                  externalStatus: null,
                  externalDiskContent: null,
                  externalDiskSignature: null,
                  externalDeletedDismissed: false,
                }
              : item
          )
        );
        if (conflictDiffTabId === tab.id) {
          setConflictDiffTabId(null);
        }
        recordRecentFile(resolvedPath);
        const sessionRatio = getSessionScrollRatio(tab.id);
        if (sessionRatio !== undefined && settings.rememberReadingPosition) {
          setPersistedReadingRatio(resolvedPath, sessionRatio);
        }
        if (!silent) {
          showToast(messages.savedToast);
        }
        return true;
      } catch (err) {
        showToast(`${messages.saveErrorPrefix}${formatErrorDetail(err, messages)}`);
        return false;
      } finally {
        savingTabIdsRef.current.delete(tab.id);
      }
    },
    [
      conflictDiffTabId,
      getSessionScrollRatio,
      messages,
      settings.rememberReadingPosition,
      recordRecentFile,
      setPersistedReadingRatio,
      showToast,
      welcomeMarkdown,
    ]
  );

  const saveTabRef = useRef(saveTab);
  saveTabRef.current = saveTab;

  // ---------------------------------------------------------------------------------------------
  // 外部文件变动监听、冲突决策与自动保存
  // ---------------------------------------------------------------------------------------------
  /** 对满足条件的已落盘脏标签执行静默自动保存（存在外部冲突或删除状态时绝不自动覆写）。 */
  const triggerAutoSaveForTab = useCallback((tab: TabDocument | undefined) => {
    if (
      !tab ||
      !tab.path ||
      tab.isWelcome ||
      tab.externalStatus ||
      tab.externalDeletedDismissed ||
      tab.content === tab.savedContent ||
      savingTabIdsRef.current.has(tab.id) ||
      closingTabIdsRef.current.includes(tab.id)
    ) {
      return;
    }
    void saveTabRef.current(tab, false, { silent: true });
  }, []);

  const handleSelectTab = useCallback(
    (nextTabId: string) => {
      if (nextTabId === activeTabIdRef.current) {
        return;
      }
      if (settings.autoSave && settings.autoSaveOnBlur) {
        const current = tabsRef.current.find((tab) => tab.id === activeTabIdRef.current);
        triggerAutoSaveForTab(current);
      }
      setActiveTabId(nextTabId);
    },
    [settings.autoSave, settings.autoSaveOnBlur, triggerAutoSaveForTab]
  );

  /** 停笔后自动保存：仅在开启自动保存且停笔档位非「关闭」时为当前真实文档启动防抖写盘。 */
  useEffect(() => {
    if (!isTauriRuntime() || !configHydratedRef.current || !settings.autoSave) {
      return;
    }
    const delayMs = AUTO_SAVE_DELAY_MS[settings.autoSaveDelay];
    if (delayMs === null) {
      return;
    }
    if (
      !activeTab.path ||
      activeTab.isWelcome ||
      activeTab.externalStatus ||
      activeTab.externalDeletedDismissed ||
      activeTab.content === activeTab.savedContent
    ) {
      return;
    }
    const targetTabId = activeTab.id;
    const timer = window.setTimeout(() => {
      const latest = tabsRef.current.find((item) => item.id === targetTabId);
      triggerAutoSaveForTab(latest);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [
    activeTab.content,
    activeTab.externalDeletedDismissed,
    activeTab.externalStatus,
    activeTab.id,
    activeTab.isWelcome,
    activeTab.path,
    activeTab.savedContent,
    settings.autoSave,
    settings.autoSaveDelay,
    triggerAutoSaveForTab,
  ]);

  /** 窗口失焦时若开启「切换标签或失焦时保存」，静默落盘全部符合条件的脏文档。 */
  useEffect(() => {
    if (!isTauriRuntime() || !settings.autoSave || !settings.autoSaveOnBlur) {
      return;
    }
    const handleWindowBlur = () => {
      for (const tab of tabsRef.current) {
        triggerAutoSaveForTab(tab);
      }
    };
    window.addEventListener("blur", handleWindowBlur);
    return () => window.removeEventListener("blur", handleWindowBlur);
  }, [settings.autoSave, settings.autoSaveOnBlur, triggerAutoSaveForTab]);

  /** 检查指定真实文档在磁盘上是否被外部修改或删除。 */
  const checkTabExternalChange = useCallback(async (tabId: string) => {
    if (!isTauriRuntime() || windowHiddenRef.current || checkingExternalRef.current) {
      return;
    }
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab || !tab.path || tab.isWelcome || savingTabIdsRef.current.has(tab.id)) {
      return;
    }
    checkingExternalRef.current = true;
    try {
      const sig = await inspectMarkdownFile(tab.path);
      const latest = tabsRef.current.find((item) => item.id === tabId);
      if (!latest || !latest.path || savingTabIdsRef.current.has(tabId)) {
        return;
      }
      if (!sig.exists) {
        if (latest.externalDeletedDismissed) {
          return;
        }
        if (latest.externalStatus !== "deleted") {
          setTabs((prev) =>
            prev.map((item) =>
              item.id === tabId
                ? {
                    ...item,
                    diskSignature: sig,
                    externalStatus: "deleted",
                    externalDiskContent: null,
                    externalDiskSignature: null,
                  }
                : item
            )
          );
        }
        return;
      }

      if (
        signaturesEqual(latest.diskSignature, sig) &&
        latest.externalStatus !== "deleted" &&
        !latest.externalDeletedDismissed
      ) {
        return;
      }

      const diskDoc = await readMarkdownFile(latest.path).catch(() => null);
      if (!diskDoc) {
        return;
      }
      const freshSig: FileSignature = {
        exists: true,
        modifiedMs: diskDoc.modifiedMs,
        len: diskDoc.len,
      };
      const current = tabsRef.current.find((item) => item.id === tabId);
      if (!current || savingTabIdsRef.current.has(tabId)) {
        return;
      }

      if (diskDoc.content === current.content) {
        setTabs((prev) =>
          prev.map((item) =>
            item.id === tabId
              ? {
                  ...item,
                  savedContent: diskDoc.content,
                  diskSignature: freshSig,
                  externalStatus: null,
                  externalDiskContent: null,
                  externalDiskSignature: null,
                  externalDeletedDismissed: false,
                }
              : item
          )
        );
        return;
      }

      // 本地无未保存修改时静默热刷新，并沿用会话滚动比例保住阅读位置
      if (current.content === current.savedContent) {
        setTabs((prev) =>
          prev.map((item) =>
            item.id === tabId
              ? {
                  ...item,
                  content: diskDoc.content,
                  savedContent: diskDoc.content,
                  diskSignature: freshSig,
                  externalStatus: null,
                  externalDiskContent: null,
                  externalDiskSignature: null,
                  externalDeletedDismissed: false,
                  contentRevision: (item.contentRevision ?? 0) + 1,
                  keptModes: undefined,
                }
              : item
          )
        );
        return;
      }

      // 两端均有改动：绝不静默覆盖，标记冲突供用户查看差异后抉择
      setTabs((prev) =>
        prev.map((item) =>
          item.id === tabId
            ? {
                ...item,
                diskSignature: freshSig,
                externalStatus: "conflict",
                externalDiskContent: diskDoc.content,
                externalDiskSignature: freshSig,
                externalDeletedDismissed: false,
              }
            : item
        )
      );
    } finally {
      checkingExternalRef.current = false;
    }
  }, []);

  // 切标签、窗口回焦与 2 秒轻量轮询共同驱动外部改动检测
  useEffect(() => {
    if (!isTauriRuntime() || !configReady) {
      return;
    }
    void checkTabExternalChange(activeTab.id);

    const handleFocus = () => {
      void checkTabExternalChange(activeTabIdRef.current);
    };
    window.addEventListener("focus", handleFocus);
    const interval = window.setInterval(() => {
      void checkTabExternalChange(activeTabIdRef.current);
    }, EXTERNAL_POLL_INTERVAL_MS);

    return () => {
      window.removeEventListener("focus", handleFocus);
      window.clearInterval(interval);
    };
  }, [activeTab.id, checkTabExternalChange, configReady]);

  const handleReloadFromDisk = useCallback(
    async (tab: TabDocument) => {
      if (!tab.path) {
        return;
      }
      try {
        const diskDoc =
          tab.externalDiskContent !== null && tab.externalDiskContent !== undefined
            ? {
                content: tab.externalDiskContent,
                sig: tab.externalDiskSignature ?? tab.diskSignature ?? null,
              }
            : await readMarkdownFile(tab.path).then((doc) => ({
                content: doc.content,
                sig: { exists: true, modifiedMs: doc.modifiedMs, len: doc.len } as FileSignature,
              }));
        setTabs((prev) =>
          prev.map((item) =>
            item.id === tab.id
              ? {
                  ...item,
                  content: diskDoc.content,
                  savedContent: diskDoc.content,
                  diskSignature: diskDoc.sig,
                  externalStatus: null,
                  externalDiskContent: null,
                  externalDiskSignature: null,
                  externalDeletedDismissed: false,
                  contentRevision: (item.contentRevision ?? 0) + 1,
                  keptModes: undefined,
                }
              : item
          )
        );
        setConflictDiffTabId(null);
      } catch (err) {
        showToast(`${messages.readErrorPrefix}${formatErrorDetail(err, messages)}`);
      }
    },
    [messages, showToast]
  );

  const handleDismissExternalConflict = useCallback((tabId: string) => {
    setTabs((prev) =>
      prev.map((item) =>
        item.id === tabId
          ? {
              ...item,
              externalStatus: null,
              externalDiskContent: null,
              externalDiskSignature: null,
            }
          : item
      )
    );
    setConflictDiffTabId(null);
  }, []);

  /** 外部文件被删除时点「忽略」，在文件重新出现或重新保存前不再重复弹出提醒。 */
  const handleDismissExternalDeleted = useCallback((tabId: string) => {
    setTabs((prev) =>
      prev.map((item) =>
        item.id === tabId
          ? {
              ...item,
              externalStatus: null,
              externalDiskContent: null,
              externalDiskSignature: null,
              externalDeletedDismissed: true,
            }
          : item
      )
    );
  }, []);

  // ---------------------------------------------------------------------------------------------
  // 窗口隐藏、关闭标签与退出确认保护
  // ---------------------------------------------------------------------------------------------
  const finishAppExit = useCallback(
    (clearSession = false) => {
      const hadPendingConfigSave = configSaveTimerRef.current !== null;
      clearPendingConfigSave();
      clearPendingStateSave();
      setPendingExitMode(null);
      const stateSnapshot = buildStateSnapshot();
      if (clearSession) {
        stateSnapshot.session.lastOpenFiles = [];
        stateSnapshot.session.lastActiveFile = null;
      }
      const configSnapshot = hadPendingConfigSave ? buildConfigSnapshot() : null;
      void (async () => {
        if (configHydratedRef.current) {
          if (configSnapshot) {
            await saveAppConfig(configSnapshot).catch(() => {});
          }
          await saveAppState(stateSnapshot).catch(() => {});
        }
        await confirmAppExit();
      })();
    },
    [buildConfigSnapshot, buildStateSnapshot, clearPendingConfigSave, clearPendingStateSave]
  );

  const clearAllClosingTabs = useCallback(() => {
    for (const timer of closingTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    closingTimersRef.current.clear();
    closingTabIdsRef.current = [];
    setClosingTabIds([]);
  }, []);

  /** 关闭最后一个标签或点击红叉（且未开启自动退出）时，隐藏窗口留在程序坞待命并预置干净空白页（不再自动回到欢迎页）。 */
  const hideWindowToDock = useCallback(() => {
    const hadPendingConfigSave = configSaveTimerRef.current !== null;
    clearPendingConfigSave();
    clearPendingStateSave();
    clearAllClosingTabs();
    setPendingExitMode(null);
    setSettingsOpen(false);
    setOutlineOpen(false);
    findReplace.closeFind();
    const blank = buildUntitledTab(messages.untitledTab, "", false);
    clearSessionScrollRatios();
    setTabs([blank]);
    setActiveTabId(blank.id);
    windowHiddenRef.current = true;

    if (!isTauriRuntime()) {
      return;
    }
    const stateSnapshot = buildStateSnapshot();
    stateSnapshot.session.outlineOpen = false;
    stateSnapshot.session.lastOpenFiles = [];
    stateSnapshot.session.lastActiveFile = null;
    const configSnapshot = hadPendingConfigSave ? buildConfigSnapshot() : null;
    void (async () => {
      if (configHydratedRef.current) {
        if (configSnapshot) {
          await saveAppConfig(configSnapshot).catch(() => {});
        }
        await saveAppState(stateSnapshot).catch(() => {});
      }
      await hideMainWindow().catch(() => {});
    })();
  }, [
    buildConfigSnapshot,
    buildStateSnapshot,
    clearAllClosingTabs,
    clearPendingConfigSave,
    clearPendingStateSave,
    clearSessionScrollRatios,
    findReplace,
    messages.untitledTab,
  ]);

  const requestAppExit = useCallback(() => {
    if (!isTauriRuntime()) {
      return;
    }
    const hasUnsaved = tabs.some(
      (tab) => !tab.isWelcome && !closingTabIdsRef.current.includes(tab.id) && tab.content !== tab.savedContent
    );
    if (hasUnsaved) {
      setPendingCloseTabId(null);
      setPendingExitMode("quit");
      return;
    }
    finishAppExit(false);
  }, [finishAppExit, tabs]);

  const requestCloseWindow = useCallback(() => {
    const hasUnsaved = tabs.some(
      (tab) => !tab.isWelcome && !closingTabIdsRef.current.includes(tab.id) && tab.content !== tab.savedContent
    );
    if (!isMacOS) {
      // Windows / Linux 点右上角 × 就是退出应用的主路径，应保留当前标签页供下次启动恢复
      if (hasUnsaved) {
        setPendingCloseTabId(null);
        setPendingExitMode("quit");
        return;
      }
      if (isTauriRuntime()) {
        finishAppExit(false);
        return;
      }
      hideWindowToDock();
      return;
    }
    if (hasUnsaved) {
      setPendingCloseTabId(null);
      setPendingExitMode(settings.quitWhenLastTabCloses ? "close_window_quit" : "close_window");
      return;
    }
    if (settings.quitWhenLastTabCloses && isTauriRuntime()) {
      finishAppExit(true);
      return;
    }
    hideWindowToDock();
  }, [finishAppExit, hideWindowToDock, isMacOS, settings.quitWhenLastTabCloses, tabs]);

  const requestCloseWindowRef = useRef(requestCloseWindow);
  requestCloseWindowRef.current = requestCloseWindow;

  const removeTabNow = useCallback(
    (tabId: string) => {
      if (closingTabIdsRef.current.includes(tabId)) {
        return;
      }
      const openTabs = tabs.filter((tab) => !closingTabIdsRef.current.includes(tab.id));
      const remaining = openTabs.filter((tab) => tab.id !== tabId);
      if (remaining.length === 0) {
        clearAllClosingTabs();
        if (shouldQuitOnLastTabOrClose && isTauriRuntime()) {
          // 主动关掉最后一个标签导致的退出，应清空恢复列表，不再于下次启动恢复刚关掉的标签
          finishAppExit(true);
          return;
        }
        hideWindowToDock();
        return;
      }
      if (activeTabId === tabId) {
        const closedIndex = openTabs.findIndex((tab) => tab.id === tabId);
        const fallback = remaining[Math.max(0, closedIndex - 1)];
        setActiveTabId(fallback.id);
      }
      const microMs = getMotionDurationMs(resolvedMotion, "micro");
      if (microMs <= 0) {
        deleteSessionScrollRatio(tabId);
        setTabs((prev) => prev.filter((tab) => tab.id !== tabId));
        return;
      }
      closingTabIdsRef.current = [...closingTabIdsRef.current, tabId];
      setClosingTabIds(closingTabIdsRef.current);
      const timer = window.setTimeout(() => {
        closingTimersRef.current.delete(tabId);
        closingTabIdsRef.current = closingTabIdsRef.current.filter((id) => id !== tabId);
        deleteSessionScrollRatio(tabId);
        setClosingTabIds((prev) => prev.filter((id) => id !== tabId));
        setTabs((prev) => prev.filter((tab) => tab.id !== tabId));
      }, microMs);
      closingTimersRef.current.set(tabId, timer);
    },
    [
      activeTabId,
      clearAllClosingTabs,
      deleteSessionScrollRatio,
      finishAppExit,
      hideWindowToDock,
      resolvedMotion,
      shouldQuitOnLastTabOrClose,
      tabs,
    ]
  );

  const requestCloseTab = useCallback(
    (tabId: string) => {
      const target = tabs.find((tab) => tab.id === tabId);
      if (!target) {
        return;
      }
      if (!target.isWelcome && target.content !== target.savedContent) {
        setPendingCloseTabId(tabId);
        return;
      }
      removeTabNow(tabId);
    },
    [removeTabNow, tabs]
  );

  const handleSelectOutline = useCallback(
    (item: OutlineItem) => {
      setActiveHeadingIndex(item.headingIndex);
      scrollSeqRef.current += 1;
      const seq = scrollSeqRef.current;
      if (editMode === "typeset") {
        setScrollToHeading({ headingIndex: item.headingIndex, seq });
      } else {
        setScrollToLine({ line: item.lineNumber, seq });
      }
    },
    [editMode]
  );

  const handleCopyPath = useCallback(
    (path: string) => {
      void navigator.clipboard
        .writeText(path)
        .then(() => showToast(messages.copiedPathToast))
        .catch(() => {});
    },
    [messages.copiedPathToast, showToast]
  );

  const handleRevealInFileManager = useCallback(
    (path: string) => {
      void revealInFileManager(path).catch((err) => showToast(formatErrorDetail(err, messages)));
    },
    [messages, showToast]
  );

  // ---------------------------------------------------------------------------------------------
  // 系统菜单分派、窗口事件与键盘快捷键兜底
  // ---------------------------------------------------------------------------------------------
  // 菜单命令与快捷键分派（带短时间防重，避免系统菜单与网页兜底重复触发）
  const dispatchAction = useCallback((action: MenuAction, source: "menu" | "keydown") => {
    const now = performance.now();
    const last = lastMenuDispatchRef.current;
    if (source === "keydown" && last && last.action === action && now - last.at < SHORTCUT_DEDUP_MS) {
      return;
    }
    if (source === "menu") {
      lastMenuDispatchRef.current = { action, at: now };
    }
    menuHandlersRef.current(action);
  }, []);

  const menuHandlersRef = useRef<(action: MenuAction) => void>(() => {});
  menuHandlersRef.current = (action: MenuAction) => {
    if (
      windowHiddenRef.current &&
      action !== "new" &&
      action !== "open" &&
      action !== "settings" &&
      action !== "show_welcome" &&
      action !== "quit"
    ) {
      return;
    }
    switch (action) {
      case "new":
        handleNewTab();
        break;
      case "open":
        void handleOpenFiles();
        break;
      case "save":
        if (activeTab.externalStatus === "conflict") {
          setConflictDiffTabId(activeTab.id);
        } else {
          void saveTab(activeTab, false);
        }
        break;
      case "save_as":
        void saveTab(activeTab, true);
        break;
      case "close_tab":
        requestCloseTab(activeTab.id);
        break;
      case "find":
        findReplace.openFind();
        break;
      case "find_replace":
        findReplace.openFindReplace();
        break;
      case "find_next":
        findReplace.findNext();
        break;
      case "find_prev":
        findReplace.findPrev();
        break;
      case "toggle_mode":
        setEditMode((prev) => (prev === "typeset" ? "source" : "typeset"));
        break;
      case "toggle_outline":
        setOutlineOpen((prev) => !prev);
        break;
      case "settings":
        if (windowHiddenRef.current) {
          setSettingsOpen(true);
          revealWindowIfHidden();
        } else {
          setSettingsOpen((prev) => !prev);
        }
        break;
      case "show_welcome":
        handleShowWelcome();
        break;
      case "quit":
        requestAppExit();
        break;
    }
  };

  useEffect(() => {
    let unlistenMenu: (() => void) | undefined;
    let unlistenReopen: (() => void) | undefined;
    void listenMenuActions((action) => dispatchAction(action, "menu")).then((fn) => {
      unlistenMenu = fn;
    });
    void listenWindowReopened(() => {
      windowHiddenRef.current = false;
    }).then((fn) => {
      unlistenReopen = fn;
    });
    return () => {
      unlistenMenu?.();
      unlistenReopen?.();
    };
  }, [dispatchAction]);

  // 监听关闭请求（红叉关闭）与文件拖入窗口事件
  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }
    let active = true;
    let unlistenClose: (() => void) | undefined;
    let unlistenDrop: (() => void) | undefined;
    const win = getCurrentWindow();

    void win
      .onCloseRequested((event) => {
        event.preventDefault();
        requestCloseWindowRef.current();
      })
      .then((stopListening) => {
        if (active) {
          unlistenClose = stopListening;
        } else {
          stopListening();
        }
      })
      .catch((err) => showToast(String(err)));

    void win
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setIsDraggingOver(true);
        } else if (payload.type === "leave") {
          setIsDraggingOver(false);
        } else if (payload.type === "drop") {
          setIsDraggingOver(false);
          const mdPaths = payload.paths.filter((p) => MARKDOWN_FILE_PATTERN.test(p));
          void (async () => {
            for (const path of mdPaths) {
              await openDocumentByPathRef.current(path);
            }
          })();
        }
      })
      .then((stopListening) => {
        if (active) {
          unlistenDrop = stopListening;
        } else {
          stopListening();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      unlistenClose?.();
      unlistenDrop?.();
    };
  }, []);

  // Windows / Linux 无边框融合顶栏需要同步窗口最大化状态，以切换最大化 / 还原图标
  useEffect(() => {
    if (!isTauriRuntime() || isMacOS) {
      return;
    }
    let active = true;
    let unlistenResize: (() => void) | undefined;
    const syncMaximized = () => {
      void isMainWindowMaximized()
        .then((maximized) => {
          if (active) {
            setIsWindowMaximized(maximized);
          }
        })
        .catch(() => {});
    };
    syncMaximized();
    void getCurrentWindow()
      .onResized(syncMaximized)
      .then((stopListening) => {
        if (active) {
          unlistenResize = stopListening;
        } else {
          stopListening();
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      unlistenResize?.();
    };
  }, [isMacOS]);

  // 键盘快捷键兜底：Tauri 下对 `⌘\` 同时留网页兜底（80ms 防重），其余快捷键在浏览器预览时生效
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // 按层级一次只关闭最顶层弹窗或查找条；右侧大纲与顶部提醒横幅不响应 Esc
        if (pendingCloseTabId !== null || pendingExitMode !== null) {
          setPendingCloseTabId(null);
          setPendingExitMode(null);
          return;
        }
        if (conflictDiffTabId !== null) {
          setConflictDiffTabId(null);
          return;
        }
        if (aboutOpen) {
          setAboutOpen(false);
          return;
        }
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (findReplace.findOpen) {
          findReplace.closeFind();
        }
        return;
      }

      const mod = event.metaKey || event.ctrlKey;
      if (!mod) {
        return;
      }

      if (event.key === "\\" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        dispatchAction("toggle_outline", "keydown");
        return;
      }

      // macOS 上 Option+⌘+F 的 event.key 常变为 `ƒ`，同时匹配 event.code 保证双快捷键稳定拦截
      if ((event.code === "KeyF" || event.key.toLowerCase() === "f") && !event.shiftKey) {
        event.preventDefault();
        dispatchAction(event.altKey ? "find_replace" : "find", "keydown");
        return;
      }

      if (
        (event.code === "KeyG" || event.key.toLowerCase() === "g") &&
        !event.altKey
      ) {
        event.preventDefault();
        dispatchAction(event.shiftKey ? "find_prev" : "find_next", "keydown");
        return;
      }

      if (isTauriRuntime() && isMacOS) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === "o") {
        event.preventDefault();
        dispatchAction("open", "keydown");
      } else if (key === "s") {
        event.preventDefault();
        dispatchAction(event.shiftKey ? "save_as" : "save", "keydown");
      } else if (key === "n") {
        event.preventDefault();
        dispatchAction("new", "keydown");
      } else if (key === "w") {
        event.preventDefault();
        dispatchAction("close_tab", "keydown");
      } else if (key === "h" && !isMacOS && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        dispatchAction("find_replace", "keydown");
      } else if (key === "q" && !isMacOS && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        dispatchAction("quit", "keydown");
      } else if (key === "/") {
        event.preventDefault();
        dispatchAction("toggle_mode", "keydown");
      } else if (key === ",") {
        event.preventDefault();
        dispatchAction("settings", "keydown");
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    aboutOpen,
    conflictDiffTabId,
    dispatchAction,
    findReplace,
    isMacOS,
    pendingCloseTabId,
    pendingExitMode,
    settingsOpen,
  ]);

  // ---------------------------------------------------------------------------------------------
  // 根布局派生数据与界面装配
  // ---------------------------------------------------------------------------------------------

  const tabSummaries = useMemo(
    () =>
      tabs.map((tab) => ({
        id: tab.id,
        fileName: tab.isWelcome ? messages.welcomeTabTitle : tab.fileName,
        isDirty: tab.isWelcome ? false : tab.content !== tab.savedContent,
        hasExternalAlert: tab.externalStatus === "conflict" || tab.externalStatus === "deleted",
        isClosing: closingTabIds.includes(tab.id),
      })),
    [closingTabIds, messages.welcomeTabTitle, tabs]
  );

  const openEditorTabs = useMemo(
    () => tabs.filter((tab) => !closingTabIds.includes(tab.id)),
    [closingTabIds, tabs]
  );

  if (activeTab.externalStatus === "conflict" || activeTab.externalStatus === "deleted") {
    lastExternalBannerRef.current = {
      tab: activeTab,
      status: activeTab.externalStatus,
    };
  }
  const externalBannerOpen =
    activeTab.externalStatus === "conflict" || activeTab.externalStatus === "deleted";
  const externalBannerState = externalBannerOpen
    ? {
        tab: activeTab,
        status: activeTab.externalStatus as "conflict" | "deleted",
      }
    : lastExternalBannerRef.current;

  // 首帧保持 `data-open="false"` 再切为 `true`，确保启动后首次弹出横幅也能触发平滑展开动效
  useEffect(() => {
    if (!externalBannerOpen) {
      setExternalBannerVisualOpen(false);
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      setExternalBannerVisualOpen(true);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [externalBannerOpen]);

  // 提醒横幅出现时播 3 次淡冰川蓝微光呼吸；若播完时用户还没做过任何操作，则在下次回到窗口或点击/按键时补播 3 次
  useEffect(() => {
    const clearPulse = () => {
      if (bannerPulseTimerRef.current !== null) {
        window.clearTimeout(bannerPulseTimerRef.current);
        bannerPulseTimerRef.current = null;
      }
      if (bannerPulseRafRef.current !== 0) {
        window.cancelAnimationFrame(bannerPulseRafRef.current);
        bannerPulseRafRef.current = 0;
      }
    };

    const startPulse = () => {
      clearPulse();
      setBannerPulsing(false);
      bannerPulseRafRef.current = window.requestAnimationFrame(() => {
        bannerPulseRafRef.current = 0;
        setBannerPulsing(true);
        // 与 CSS `arolia-banner-pulse 1350ms ease-in-out 3` 对齐（4050ms + 50ms 缓冲）
        bannerPulseTimerRef.current = window.setTimeout(() => {
          bannerPulseTimerRef.current = null;
          setBannerPulsing(false);
          if (!bannerUserInteractedRef.current) {
            bannerPendingReAlertRef.current = true;
          }
        }, BANNER_PULSE_DURATION_MS);
      });
    };

    if (!externalBannerOpen || !activeTab.externalStatus) {
      bannerLastAlertKeyRef.current = null;
      bannerPendingReAlertRef.current = false;
      bannerUserInteractedRef.current = false;
      clearPulse();
      setBannerPulsing(false);
      return;
    }

    const alertKey = `${activeTab.id}:${activeTab.externalStatus}`;
    if (bannerLastAlertKeyRef.current !== alertKey) {
      bannerLastAlertKeyRef.current = alertKey;
      bannerUserInteractedRef.current = false;
      bannerPendingReAlertRef.current = false;
      startPulse();
    }

    const handleUserInteract = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".arolia-external-banner")) {
        bannerUserInteractedRef.current = true;
        bannerPendingReAlertRef.current = false;
        return;
      }
      if (bannerPendingReAlertRef.current) {
        bannerPendingReAlertRef.current = false;
        bannerUserInteractedRef.current = true;
        startPulse();
      } else {
        bannerUserInteractedRef.current = true;
      }
    };

    const handleWindowFocus = () => {
      if (bannerPendingReAlertRef.current) {
        bannerPendingReAlertRef.current = false;
        bannerUserInteractedRef.current = true;
        startPulse();
      }
    };

    window.addEventListener("pointerdown", handleUserInteract, true);
    window.addEventListener("keydown", handleUserInteract, true);
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      window.removeEventListener("pointerdown", handleUserInteract, true);
      window.removeEventListener("keydown", handleUserInteract, true);
      window.removeEventListener("focus", handleWindowFocus);
    };
  }, [activeTab.externalStatus, activeTab.id, externalBannerOpen]);

  const pendingCloseTab = useMemo(
    () => tabs.find((tab) => tab.id === pendingCloseTabId) ?? null,
    [pendingCloseTabId, tabs]
  );

  let activeUnsavedPrompt: ActiveUnsavedPrompt | null = null;
  if (pendingExitMode) {
    const unsavedTabs = tabs.filter(
      (tab) =>
        !tab.isWelcome && !closingTabIds.includes(tab.id) && tab.content !== tab.savedContent
    );
    const completeAction =
      pendingExitMode === "quit"
        ? () => finishAppExit(false)
        : pendingExitMode === "close_window_quit"
          ? () => finishAppExit(true)
          : hideWindowToDock;
    activeUnsavedPrompt = {
      fileName: unsavedTabs.map((tab) => tab.fileName).join(messages.fileListSeparator),
      multiple: unsavedTabs.length > 1,
      onSave: () => {
        void (async () => {
          for (const tab of unsavedTabs) {
            const saved = await saveTab(tab);
            if (!saved) {
              return;
            }
          }
          completeAction();
        })();
      },
      onDiscard: completeAction,
      onCancel: () => setPendingExitMode(null),
    };
  } else if (pendingCloseTab) {
    activeUnsavedPrompt = {
      fileName: pendingCloseTab.fileName,
      multiple: false,
      onSave: () => {
        void saveTab(pendingCloseTab).then((ok) => {
          if (ok) {
            setPendingCloseTabId(null);
            removeTabNow(pendingCloseTab.id);
          }
        });
      },
      onDiscard: () => {
        setPendingCloseTabId(null);
        removeTabNow(pendingCloseTab.id);
      },
      onCancel: () => setPendingCloseTabId(null),
    };
  }

  if (activeUnsavedPrompt) {
    lastUnsavedPromptRef.current = activeUnsavedPrompt;
  }
  const unsavedPresence = useAnimatedPresence(
    activeUnsavedPrompt !== null,
    getMotionDurationMs(resolvedMotion, "panel")
  );
  const unsavedPromptToRender = activeUnsavedPrompt ?? lastUnsavedPromptRef.current;

  if (!configReady) {
    return <div className="arolia-app" />;
  }

  return (
    <div className="arolia-app">
      <TabBar
        tabs={tabSummaries}
        activeTabId={activeTab.id}
        editMode={editMode}
        outlineOpen={outlineOpen}
        isScrolled={isScrolled}
        showWindowControls={!isMacOS}
        isWindowMaximized={isWindowMaximized}
        resolvedMotion={resolvedMotion}
        messages={messages}
        onSelectTab={handleSelectTab}
        onCloseTab={requestCloseTab}
        onReorderTabs={handleReorderTabs}
        onNewTab={handleNewTab}
        onChangeMode={setEditMode}
        onToggleOutline={() => setOutlineOpen((prev) => !prev)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenFile={() => dispatchAction("open", "menu")}
        onSave={() => dispatchAction("save", "menu")}
        onSaveAs={() => dispatchAction("save_as", "menu")}
        onFind={() => dispatchAction("find", "menu")}
        onFindReplace={() => dispatchAction("find_replace", "menu")}
        onShowWelcome={() => dispatchAction("show_welcome", "menu")}
        onShowAbout={() => setAboutOpen(true)}
        onMinimizeWindow={() => void minimizeMainWindow().catch(() => {})}
        onToggleMaximizeWindow={() =>
          void toggleMaximizeMainWindow()
            .then(() => isMainWindowMaximized().then(setIsWindowMaximized))
            .catch(() => {})
        }
        onCloseWindow={requestCloseWindow}
      />

      <div
        className="arolia-external-banner-wrap"
        data-open={externalBannerVisualOpen}
        aria-hidden={!externalBannerVisualOpen}
      >
        <div className="arolia-external-banner-inner">
          {externalBannerState &&
            (externalBannerState.status === "conflict" ? (
              <div
                className="arolia-external-banner"
                role="status"
                data-pulsing={bannerPulsing || undefined}
              >
                <span className="arolia-external-banner-text">
                  {messages.externalModifiedNotice}
                </span>
                <div className="arolia-external-banner-actions">
                  <button
                    type="button"
                    className="arolia-external-banner-btn arolia-external-banner-btn-primary"
                    tabIndex={externalBannerVisualOpen ? undefined : -1}
                    onClick={() => setConflictDiffTabId(externalBannerState.tab.id)}
                  >
                    {messages.externalViewDiffBtn}
                  </button>
                  <button
                    type="button"
                    className="arolia-external-banner-btn"
                    tabIndex={externalBannerVisualOpen ? undefined : -1}
                    onClick={() => void handleReloadFromDisk(externalBannerState.tab)}
                  >
                    {messages.externalReloadBtn}
                  </button>
                  <button
                    type="button"
                    className="arolia-external-banner-btn"
                    tabIndex={externalBannerVisualOpen ? undefined : -1}
                    onClick={() => handleDismissExternalConflict(externalBannerState.tab.id)}
                  >
                    {messages.externalDismissBtn}
                  </button>
                </div>
              </div>
            ) : (
              <div
                className="arolia-external-banner"
                role="status"
                data-pulsing={bannerPulsing || undefined}
              >
                <span className="arolia-external-banner-text">
                  {messages.externalDeletedNotice}
                </span>
                <div className="arolia-external-banner-actions">
                  <button
                    type="button"
                    className="arolia-external-banner-btn arolia-external-banner-btn-primary"
                    tabIndex={externalBannerVisualOpen ? undefined : -1}
                    onClick={() => void saveTab(externalBannerState.tab)}
                  >
                    {messages.externalSaveRestoreBtn}
                  </button>
                  <button
                    type="button"
                    className="arolia-external-banner-btn"
                    tabIndex={externalBannerVisualOpen ? undefined : -1}
                    onClick={() => handleDismissExternalDeleted(externalBannerState.tab.id)}
                  >
                    {messages.externalDismissBtn}
                  </button>
                </div>
              </div>
            ))}
        </div>
      </div>

      <main className="arolia-workspace" data-outline-open={outlineOpen}>

        <div className="arolia-editor-stage">
          {openEditorTabs.map((tab) => {
            const isTabActive = tab.id === activeTab.id;
            const tabContent =
              tab.isWelcome && !tab.isWelcomeEdited ? welcomeMarkdown : tab.content;
            const tabOutlineItems = isTabActive ? outlineItems : [];
            const isTypesetActive = isTabActive && editMode === "typeset";
            const isSourceActive = isTabActive && editMode === "source";
            const mountTypeset = isTypesetActive || Boolean(tab.keptModes?.typeset);
            const mountSource = isSourceActive || Boolean(tab.keptModes?.source);
            return (
              <div
                key={tab.id}
                className="arolia-tab-pane"
                data-active={isTabActive}
                inert={!isTabActive || undefined}
              >
                {mountTypeset && (
                  <div
                    className="arolia-mode-pane"
                    data-active={isTypesetActive}
                    inert={!isTypesetActive || undefined}
                  >
                    <TypesetEditor
                      key={
                        tab.isWelcome && !tab.isWelcomeEdited
                          ? `${tab.id}-typeset-${locale}`
                          : `${tab.id}-typeset-${tab.contentRevision ?? 0}`
                      }
                      initialContent={tabContent}
                      initialScrollRatio={getInitialScrollRatio(tab)}
                      isActive={isTypesetActive}
                      scrollToHeading={isTypesetActive ? scrollToHeading : null}
                      autoFocus={!tab.isWelcome && tab.path === null && tab.content === ""}
                      isWelcomeLayout={Boolean(tab.isWelcome)}
                      linkOpenMode={settings.linkOpenMode}
                      documentPath={tab.path}
                      messages={messages}
                      findQuery={
                        isTypesetActive ? findReplace.activeFindQuery : EMPTY_FIND_QUERY
                      }
                      findHandleRef={
                        isTypesetActive ? findReplace.editorFindHandleRef : undefined
                      }
                      onFindSummaryChange={
                        isTypesetActive ? findReplace.setFindSummary : NOOP_CALLBACK
                      }
                      onActiveHeadingChange={isTypesetActive ? setActiveHeadingIndex : NOOP_CALLBACK}
                      onOpenLocalPath={(absolutePath) => void openDocumentByPath(absolutePath)}
                      onScrollChange={isTypesetActive ? setIsScrolled : NOOP_CALLBACK}
                      onScrollRatioChange={(ratio) =>
                        handleScrollRatioChange(tab.id, tab.path, ratio)
                      }
                      onChange={(next) => updateTabContent(tab.id, next, "typeset")}
                    />
                  </div>
                )}
                {mountSource && (
                  <div
                    className="arolia-mode-pane"
                    data-active={isSourceActive}
                    inert={!isSourceActive || undefined}
                  >
                    <SourceEditor
                      key={
                        tab.isWelcome && !tab.isWelcomeEdited
                          ? `${tab.id}-source-${locale}`
                          : `${tab.id}-source-${tab.contentRevision ?? 0}`
                      }
                      initialContent={tabContent}
                      initialScrollRatio={getInitialScrollRatio(tab)}
                      isActive={isSourceActive}
                      showLineNumbers={settings.showLineNumbers}
                      scrollToLine={isSourceActive ? scrollToLine : null}
                      outlineItems={tabOutlineItems}
                      autoFocus={!tab.isWelcome && tab.path === null && tab.content === ""}
                      findQuery={
                        isSourceActive ? findReplace.activeFindQuery : EMPTY_FIND_QUERY
                      }
                      findHandleRef={
                        isSourceActive ? findReplace.editorFindHandleRef : undefined
                      }
                      onFindSummaryChange={
                        isSourceActive ? findReplace.setFindSummary : NOOP_CALLBACK
                      }
                      onActiveHeadingChange={isSourceActive ? setActiveHeadingIndex : NOOP_CALLBACK}
                      onScrollChange={isSourceActive ? setIsScrolled : NOOP_CALLBACK}
                      onScrollRatioChange={(ratio) =>
                        handleScrollRatioChange(tab.id, tab.path, ratio)
                      }
                      onChange={(next) => updateTabContent(tab.id, next, "source")}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <FindReplaceBar
          open={findReplace.findOpen}
          showReplace={findReplace.replaceExpanded}
          query={findReplace.findQuery}
          replaceText={findReplace.replaceText}
          caseSensitive={findReplace.findCaseSensitive}
          summary={findReplace.findSummary}
          focusRequestSeq={findReplace.findFocusSeq}
          focusTarget={findReplace.findFocusTarget}
          resolvedMotion={resolvedMotion}
          messages={messages}
          onQueryChange={findReplace.setFindQuery}
          onReplaceTextChange={findReplace.setReplaceText}
          onToggleCaseSensitive={findReplace.toggleCaseSensitive}
          onToggleReplace={findReplace.toggleReplace}
          onFindPrev={findReplace.findPrev}
          onFindNext={findReplace.findNext}
          onReplaceCurrent={findReplace.replaceCurrent}
          onReplaceAll={findReplace.replaceAll}
          onClose={findReplace.closeFind}
        />

        <OutlinePopover
          open={outlineOpen}
          activeTab={outlineTab}
          items={outlineItems}
          activeIndex={activeHeadingIndex}
          fileTree={fileTree}
          fileTreeLoading={fileTreeLoading}
          fileTreeError={fileTreeError}
          isNotesDirRoot={isNotesDirRoot}
          activeFilePath={activeTab?.path ?? null}
          messages={messages}
          onChangeTab={setOutlineTab}
          onSelectHeading={handleSelectOutline}
          onSelectFile={(path) => void handleSelectFileFromTree(path)}
          onOpenFolder={() => void handleOpenFolderForTree()}
          onSwitchToNotesDir={() => void handleSwitchToNotesDir()}
          onRefreshTree={() => void loadFileTree(effectiveTreeRoot)}
          onCreateFile={handleCreateFileInTree}
          onClose={() => setOutlineOpen(false)}
        />

        {isDraggingOver && (
          <div className="arolia-drop-overlay">{messages.dropOverlayHint}</div>
        )}
      </main>

      <PathBar
        showPath={settings.showPathBar}
        showCopyPath={settings.showCopyPath}
        showRevealInFileManager={settings.showRevealInFileManager}
        showWordCount={settings.showWordCount}
        filePath={activeTab.path}
        segments={activeTab.pathSegments}
        fallbackLabel={activeTab.isWelcome ? messages.welcomePathLabel : messages.unsavedDraftPath}
        wordStats={activeWordStats}
        messages={messages}
        onCopyPath={handleCopyPath}
        onRevealInFileManager={handleRevealInFileManager}
        onOpenGuide={() => setGuideOpen(true)}
      />

      <SettingsDialog
        open={settingsOpen}
        resolvedMotion={resolvedMotion}
        settings={settings}
        messages={messages}
        onUpdate={updateSettings}
        onClose={() => setSettingsOpen(false)}
      />

      {(() => {
        const diffTab = conflictDiffTabId
          ? tabs.find((item) => item.id === conflictDiffTabId) ?? null
          : null;
        return (
          <ConflictDiffDialog
            open={Boolean(diffTab && diffTab.externalStatus === "conflict")}
            fileName={diffTab?.fileName ?? ""}
            currentContent={diffTab?.content ?? ""}
            diskContent={diffTab?.externalDiskContent ?? ""}
            resolvedMotion={resolvedMotion}
            messages={messages}
            onSaveCopy={() => {
              if (diffTab) {
                void saveTab(diffTab, true);
              }
            }}
            onDismiss={() => {
              if (diffTab) {
                handleDismissExternalConflict(diffTab.id);
              }
            }}
            onLoadDisk={() => {
              if (diffTab) {
                void handleReloadFromDisk(diffTab);
              }
            }}
            onClose={() => setConflictDiffTabId(null)}
          />
        );
      })()}

      {unsavedPresence.mounted && unsavedPromptToRender && (
        <UnsavedDialog
          fileName={unsavedPromptToRender.fileName}
          multiple={unsavedPromptToRender.multiple}
          closing={unsavedPresence.closing}
          messages={messages}
          onSave={unsavedPromptToRender.onSave}
          onDiscard={unsavedPromptToRender.onDiscard}
          onCancel={unsavedPromptToRender.onCancel}
        />
      )}

      <AboutDialog
        open={aboutOpen}
        resolvedMotion={resolvedMotion}
        messages={messages}
        onClose={() => setAboutOpen(false)}
      />

      <GuideDialog
        open={guideOpen}
        resolvedMotion={resolvedMotion}
        onClose={() => setGuideOpen(false)}
      />

      {toast && <div className="arolia-toast">{toast}</div>}
    </div>
  );
}

// ===============================================================================================
// 顶部单行原生集成标签栏 (shell/TabBar)
// ===============================================================================================
// 职责：渲染集成 macOS 交通灯的胶囊标签栏、「排版 / 源码」切换、大纲开关与设置入口。
// 边界：只负责展示标签列表与触发回调，不直接读写磁盘或管理标签数据结构。

import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { List, Menu, Plus, Settings, X } from "lucide-react";
import type { Messages } from "../localization/composer";
import { getMotionDurationMs, useAnimatedPresence, type ResolvedMotion } from "../visual/motion";
import { SegmentedControl } from "./SegmentedControl";
import { Tooltip } from "./Tooltip";

export type EditMode = "typeset" | "source";

export interface TabSummary {
  id: string;
  fileName: string;
  isDirty: boolean;
  hasExternalAlert?: boolean;
  isClosing?: boolean;
}

export interface TabBarProps {
  tabs: TabSummary[];
  activeTabId: string;
  editMode: EditMode;
  outlineOpen: boolean;
  isScrolled: boolean;
  showWindowControls?: boolean;
  isWindowMaximized?: boolean;
  resolvedMotion: ResolvedMotion;
  messages: Messages;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onReorderTabs: (fromIndex: number, toIndex: number) => void;
  onNewTab: () => void;
  onChangeMode: (mode: EditMode) => void;
  onToggleOutline: () => void;
  onOpenSettings: () => void;
  onOpenFile?: () => void;
  onSave?: () => void;
  onSaveAs?: () => void;
  onFind?: () => void;
  onFindReplace?: () => void;
  onShowWelcome?: () => void;
  onShowAbout?: () => void;
  onMinimizeWindow?: () => void;
  onToggleMaximizeWindow?: () => void;
  onCloseWindow?: () => void;
}

interface TabDragState {
  draggingId: string;
  fromIndex: number;
  targetIndex: number;
  deltaX: number;
  draggedWidth: number;
}

const TAB_DRAG_THRESHOLD_PX = 5; // 超过该水平位移后再激活拖拽排序，避免轻点切换误触发
const TAB_GAP_PX = 4; // 与 `.arolia-tabs-scroll` 的横向间距保持一致 (px)

export function TabBar({
  tabs,
  activeTabId,
  editMode,
  outlineOpen,
  isScrolled,
  showWindowControls = false,
  isWindowMaximized = false,
  resolvedMotion,
  messages,
  onSelectTab,
  onCloseTab,
  onReorderTabs,
  onNewTab,
  onChangeMode,
  onToggleOutline,
  onOpenSettings,
  onOpenFile,
  onSave,
  onSaveAs,
  onFind,
  onFindReplace,
  onShowWelcome,
  onShowAbout,
  onMinimizeWindow,
  onToggleMaximizeWindow,
  onCloseWindow,
}: TabBarProps) {
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const appMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressAnimRafRef = useRef(0);
  const [dragState, setDragState] = useState<TabDragState | null>(null);
  const [suppressEnterAnim, setSuppressEnterAnim] = useState(false);
  const [overflowEdges, setOverflowEdges] = useState({ left: false, right: false });
  const [appMenuOpen, setAppMenuOpen] = useState(false);
  const appMenuPresence = useAnimatedPresence(
    appMenuOpen,
    getMotionDurationMs(resolvedMotion, "panel")
  );

  useEffect(() => {
    if (!appMenuOpen) {
      return;
    }
    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (!appMenuWrapRef.current?.contains(event.target as Node)) {
        setAppMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setAppMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [appMenuOpen]);

  const runMenuItem = (action?: () => void) => {
    setAppMenuOpen(false);
    action?.();
  };

  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
      if (suppressAnimRafRef.current !== 0) {
        window.cancelAnimationFrame(suppressAnimRafRef.current);
      }
    };
  }, []);

  const syncOverflow = useCallback(() => {
    const scrollEl = tabsScrollRef.current;
    if (!scrollEl) {
      return;
    }
    const left = scrollEl.scrollLeft > 1;
    const right = scrollEl.scrollLeft + scrollEl.clientWidth < scrollEl.scrollWidth - 1;
    setOverflowEdges((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right }
    );
  }, []);

  // 标签数量或标题/状态变化时立即刷新左右溢出渐隐（覆盖另存长文件名等数量不变的情况）
  const tabLayoutKey = tabs
    .map(
      (tab) =>
        `${tab.id}:${tab.fileName}:${tab.isDirty ? 1 : 0}:${tab.hasExternalAlert ? 1 : 0}:${tab.isClosing ? 1 : 0}`
    )
    .join("|");

  // 同步标签栏左右溢出渐隐标记，并支持直接用鼠标纵向滚轮横向滑动标签
  useEffect(() => {
    const scrollEl = tabsScrollRef.current;
    if (!scrollEl) {
      return;
    }
    const handleWheel = (event: WheelEvent) => {
      if (scrollEl.scrollWidth <= scrollEl.clientWidth + 1) {
        return;
      }
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        event.preventDefault();
        scrollEl.scrollLeft += event.deltaY;
      }
    };
    syncOverflow();
    scrollEl.addEventListener("scroll", syncOverflow, { passive: true });
    scrollEl.addEventListener("wheel", handleWheel, { passive: false });
    const observer = new ResizeObserver(syncOverflow);
    observer.observe(scrollEl);
    return () => {
      scrollEl.removeEventListener("scroll", syncOverflow);
      scrollEl.removeEventListener("wheel", handleWheel);
      observer.disconnect();
    };
  }, [syncOverflow]);

  useEffect(() => {
    syncOverflow();
  }, [syncOverflow, tabLayoutKey]);

  // 切换或新建标签时自动滚入可视区，避免新标签落在右侧裁切区域外
  useEffect(() => {
    const activeEl = tabRefs.current.get(activeTabId);
    if (!activeEl) {
      return;
    }
    activeEl.scrollIntoView({
      behavior: resolvedMotion === "reduced" ? "auto" : "smooth",
      block: "nearest",
      inline: "nearest",
    });
  }, [activeTabId, tabs.length, resolvedMotion]);

  const handleMouseUpTab = (event: MouseEvent<HTMLDivElement>, id: string, isClosing?: boolean) => {
    // 鼠标中键快捷关闭标签（正在退场收拢的标签不重复触发）
    if (!isClosing && event.button === 1) {
      event.preventDefault();
      onCloseTab(id);
    }
  };

  const handlePointerDownTab = (
    event: PointerEvent<HTMLDivElement>,
    tabId: string,
    index: number,
    isClosing?: boolean
  ) => {
    if (event.button !== 0 || isClosing || tabs.length <= 1) {
      return;
    }
    const targetEl = event.target as HTMLElement | null;
    if (targetEl?.closest(".arolia-tab-close")) {
      return;
    }
    // 阻止向上冒泡触发窗口拖动，确保标签可稳定抓起
    event.stopPropagation();
    activeDragCleanupRef.current?.();

    const startX = event.clientX;
    const pointerId = event.pointerId;
    let dragActive = false;
    let latestFromIndex = index;
    let latestTargetIndex = index;
    let snapshotRects: Array<{ left: number; right: number; width: number; centerX: number }> = [];

    const clearSuppressionNextFrame = () => {
      if (suppressAnimRafRef.current !== 0) {
        window.cancelAnimationFrame(suppressAnimRafRef.current);
      }
      suppressAnimRafRef.current = window.requestAnimationFrame(() => {
        suppressAnimRafRef.current = 0;
        setSuppressEnterAnim(false);
      });
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      activeDragCleanupRef.current = null;
    };

    const handlePointerMove = (moveEvent: globalThis.PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) {
        return;
      }
      const rawDeltaX = moveEvent.clientX - startX;
      if (!dragActive) {
        if (Math.abs(rawDeltaX) < TAB_DRAG_THRESHOLD_PX) {
          return;
        }
        const rects = tabs.map((item) => {
          const rect = tabRefs.current.get(item.id)?.getBoundingClientRect();
          if (!rect) {
            return { left: 0, right: 0, width: 0, centerX: 0 };
          }
          return {
            left: rect.left,
            right: rect.right,
            width: rect.width,
            centerX: rect.left + rect.width / 2,
          };
        });
        const dragged = rects[index];
        if (!dragged || dragged.width <= 0) {
          cleanup();
          return;
        }
        snapshotRects = rects;
        latestFromIndex = index;
        latestTargetIndex = index;
        dragActive = true;
        suppressNextClickRef.current = true;
        setSuppressEnterAnim(true);
        onSelectTab(tabId);
      }

      const dragged = snapshotRects[latestFromIndex];
      const firstRect = snapshotRects[0];
      const lastRect = snapshotRects[snapshotRects.length - 1];
      const scrollRect = tabsScrollRef.current?.getBoundingClientRect();
      const minLeft = scrollRect ? Math.max(firstRect.left, scrollRect.left) : firstRect.left;
      const maxRight = scrollRect ? Math.min(lastRect.right, scrollRect.right) : lastRect.right;
      const minDelta = minLeft - dragged.left;
      const maxDelta = maxRight - dragged.right;
      const clampedDelta = Math.max(minDelta, Math.min(maxDelta, rawDeltaX));
      // 用前进侧边缘而非中心点越过目标中线：避免窄标签拖到较宽的首/尾边缘标签上时无法触发换位
      const draggedLeading = dragged.left + clampedDelta;
      const draggedTrailing = dragged.right + clampedDelta;

      let nextTarget = latestFromIndex;
      if (clampedDelta < 0) {
        for (let i = 0; i < latestFromIndex; i += 1) {
          if (draggedLeading < snapshotRects[i].centerX) {
            nextTarget = i;
            break;
          }
        }
      } else if (clampedDelta > 0) {
        for (let i = snapshotRects.length - 1; i > latestFromIndex; i -= 1) {
          if (draggedTrailing > snapshotRects[i].centerX) {
            nextTarget = i;
            break;
          }
        }
      }
      latestTargetIndex = nextTarget;
      setDragState({
        draggingId: tabId,
        fromIndex: latestFromIndex,
        targetIndex: nextTarget,
        deltaX: clampedDelta,
        draggedWidth: dragged.width,
      });
    };

    const finishDrag = (commit: boolean) => {
      cleanup();
      if (!dragActive) {
        return;
      }
      setDragState(null);
      if (commit && latestFromIndex !== latestTargetIndex) {
        onReorderTabs(latestFromIndex, latestTargetIndex);
      }
      clearSuppressionNextFrame();
      // 若浏览器没有派发后续 click，一帧后复位防误点标记
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 0);
    };

    const handlePointerUp = (upEvent: globalThis.PointerEvent) => {
      if (upEvent.pointerId !== pointerId) {
        return;
      }
      finishDrag(true);
    };

    const handlePointerCancel = (cancelEvent: globalThis.PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) {
        return;
      }
      finishDrag(false);
    };

    activeDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
  };

  return (
    <header className="arolia-tabbar" data-scrolled={isScrolled} data-tauri-drag-region>
      {showWindowControls && (
        <div ref={appMenuWrapRef} className="arolia-app-menu-wrap">
          <Tooltip content={messages.appMenuTooltip} side="bottom">
            <button
              type="button"
              className="arolia-icon-btn"
              data-active={appMenuOpen}
              aria-label={messages.appMenuTooltip}
              aria-haspopup="menu"
              aria-expanded={appMenuOpen}
              onClick={() => setAppMenuOpen((prev) => !prev)}
            >
              <Menu size={15} strokeWidth={1.8} />
            </button>
          </Tooltip>
          {appMenuPresence.mounted && (
            <div
              className="arolia-app-menu"
              role="menu"
              data-closing={appMenuPresence.closing || undefined}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                className="arolia-app-menu-item"
                role="menuitem"
                onClick={() => runMenuItem(onNewTab)}
              >
                <span>{messages.menuNewTab}</span>
                <span className="arolia-app-menu-shortcut">Ctrl+N</span>
              </button>
              <button
                type="button"
                className="arolia-app-menu-item"
                role="menuitem"
                onClick={() => runMenuItem(onOpenFile)}
              >
                <span>{messages.menuOpenFile}</span>
                <span className="arolia-app-menu-shortcut">Ctrl+O</span>
              </button>
              <button
                type="button"
                className="arolia-app-menu-item"
                role="menuitem"
                onClick={() => runMenuItem(onSave)}
              >
                <span>{messages.menuSave}</span>
                <span className="arolia-app-menu-shortcut">Ctrl+S</span>
              </button>
              <button
                type="button"
                className="arolia-app-menu-item"
                role="menuitem"
                onClick={() => runMenuItem(onSaveAs)}
              >
                <span>{messages.menuSaveAs}</span>
                <span className="arolia-app-menu-shortcut">Ctrl+Shift+S</span>
              </button>
              <div className="arolia-app-menu-sep" role="separator" />
              <button
                type="button"
                className="arolia-app-menu-item"
                role="menuitem"
                onClick={() => runMenuItem(onFind)}
              >
                <span>{messages.menuFind}</span>
                <span className="arolia-app-menu-shortcut">Ctrl+F</span>
              </button>
              <button
                type="button"
                className="arolia-app-menu-item"
                role="menuitem"
                onClick={() => runMenuItem(onFindReplace)}
              >
                <span>{messages.menuFindReplace}</span>
                <span className="arolia-app-menu-shortcut">Ctrl+H</span>
              </button>
              <div className="arolia-app-menu-sep" role="separator" />
              <button
                type="button"
                className="arolia-app-menu-item"
                role="menuitem"
                onClick={() => runMenuItem(onShowWelcome)}
              >
                <span>{messages.menuShowWelcome}</span>
              </button>
              <button
                type="button"
                className="arolia-app-menu-item"
                role="menuitem"
                onClick={() => runMenuItem(onShowAbout)}
              >
                <span>{messages.menuAbout}</span>
              </button>
            </div>
          )}
        </div>
      )}

      <div className="arolia-tabs-area">
        <div
          ref={tabsScrollRef}
          className="arolia-tabs-scroll"
          role="tablist"
          data-overflow-left={overflowEdges.left || undefined}
          data-overflow-right={overflowEdges.right || undefined}
          data-reordering={dragState !== null || suppressEnterAnim ? "true" : undefined}
        >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeTabId;
          const isDragging = dragState?.draggingId === tab.id;
          let dragOffsetX = 0;
          if (dragState) {
            if (isDragging) {
              dragOffsetX = dragState.deltaX;
            } else if (
              dragState.fromIndex < dragState.targetIndex &&
              index > dragState.fromIndex &&
              index <= dragState.targetIndex
            ) {
              dragOffsetX = -(dragState.draggedWidth + TAB_GAP_PX);
            } else if (
              dragState.fromIndex > dragState.targetIndex &&
              index >= dragState.targetIndex &&
              index < dragState.fromIndex
            ) {
              dragOffsetX = dragState.draggedWidth + TAB_GAP_PX;
            }
          }

          return (
            <div
              key={tab.id}
              ref={(el) => {
                if (el) {
                  tabRefs.current.set(tab.id, el);
                } else {
                  tabRefs.current.delete(tab.id);
                }
              }}
              role="tab"
              aria-selected={isActive}
              data-active={isActive}
              data-closing={tab.isClosing || undefined}
              data-dragging={isDragging || undefined}
              className="arolia-tab-pill"
              style={
                dragOffsetX !== 0
                  ? { transform: `translate3d(${dragOffsetX}px, 0, 0)` }
                  : undefined
              }
              onPointerDown={(event) => handlePointerDownTab(event, tab.id, index, tab.isClosing)}
              onClick={() => {
                if (suppressNextClickRef.current) {
                  suppressNextClickRef.current = false;
                  return;
                }
                if (!tab.isClosing) {
                  onSelectTab(tab.id);
                }
              }}
              onMouseUp={(event) => handleMouseUpTab(event, tab.id, tab.isClosing)}
            >
              {(tab.isDirty || tab.hasExternalAlert) && (
                <span
                  className="arolia-tab-dirty-dot"
                  data-alert={tab.hasExternalAlert || undefined}
                  aria-hidden="true"
                />
              )}
              <span className="arolia-tab-title">{tab.fileName}</span>
              <Tooltip content={messages.closeTabTooltip} side="bottom">
                <button
                  type="button"
                  className="arolia-tab-close"
                  aria-label={messages.closeTabTooltip}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!tab.isClosing) {
                      onCloseTab(tab.id);
                    }
                  }}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </Tooltip>
            </div>
          );
        })}
        </div>

        <Tooltip content={messages.newTabTooltip} side="bottom">
          <button
            type="button"
            className="arolia-icon-btn"
            aria-label={messages.newTabTooltip}
            onClick={onNewTab}
          >
            <Plus size={15} strokeWidth={1.8} />
          </button>
        </Tooltip>

        <div
          className="arolia-drag-spacer"
          data-tauri-drag-region
          onDoubleClick={showWindowControls ? onToggleMaximizeWindow : undefined}
        />
      </div>

      <div className="arolia-tabbar-actions">
        <SegmentedControl
          compact
          value={editMode}
          options={[
            { value: "typeset", label: messages.modeTypeset },
            { value: "source", label: messages.modeSource },
          ]}
          onChange={onChangeMode}
        />

        <Tooltip content={messages.outlineToggleTooltip} side="bottom">
          <button
            type="button"
            className="arolia-icon-btn"
            data-active={outlineOpen}
            aria-label={messages.outlineToggleTooltip}
            onClick={onToggleOutline}
          >
            <List size={15} strokeWidth={1.8} />
          </button>
        </Tooltip>

        <Tooltip content={messages.settingsToggleTooltip} side="bottom">
          <button
            type="button"
            className="arolia-icon-btn"
            aria-label={messages.settingsToggleTooltip}
            onClick={onOpenSettings}
          >
            <Settings size={15} strokeWidth={1.75} />
          </button>
        </Tooltip>
      </div>

      {showWindowControls && (
        <div className="arolia-window-controls" aria-label={messages.windowControlsAriaLabel}>
          <Tooltip content={messages.windowMinimizeTooltip} side="bottom">
            <button
              type="button"
              className="arolia-window-btn"
              aria-label={messages.windowMinimizeTooltip}
              onClick={onMinimizeWindow}
            >
              <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true">
                <path d="M1.5 5.5H9.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
              </svg>
            </button>
          </Tooltip>
          <Tooltip
            content={
              isWindowMaximized
                ? messages.windowRestoreTooltip
                : messages.windowMaximizeTooltip
            }
            side="bottom"
          >
            <button
              type="button"
              className="arolia-window-btn"
              aria-label={
                isWindowMaximized
                  ? messages.windowRestoreTooltip
                  : messages.windowMaximizeTooltip
              }
              onClick={onToggleMaximizeWindow}
            >
              {isWindowMaximized ? (
                <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
                  <rect x="1.5" y="3.5" width="6" height="6" rx="1" stroke="currentColor" strokeWidth="1.1" />
                  <path d="M3.5 3.5V2.3C3.5 1.85 3.85 1.5 4.3 1.5H8.7C9.15 1.5 9.5 1.85 9.5 2.3V6.7C9.5 7.15 9.15 7.5 8.7 7.5H7.5" stroke="currentColor" strokeWidth="1.1" />
                </svg>
              ) : (
                <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
                  <rect x="1.5" y="1.5" width="8" height="8" rx="1.2" stroke="currentColor" strokeWidth="1.1" />
                </svg>
              )}
            </button>
          </Tooltip>
          <Tooltip content={messages.windowCloseTooltip} side="bottom">
            <button
              type="button"
              className="arolia-window-btn arolia-window-btn-close"
              aria-label={messages.windowCloseTooltip}
              onClick={onCloseWindow}
            >
              <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true">
                <path
                  d="M2 2L9 9M9 2L2 9"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </Tooltip>
        </div>
      )}
    </header>
  );
}

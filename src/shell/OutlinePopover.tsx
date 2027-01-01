// ===============================================================================================
// 大纲与文件树双切浮层 (shell/OutlinePopover)
// ===============================================================================================
// 职责：在右上角浮动提供「大纲 / 文件」双视图切换——大纲跟随阅读位置高亮跳转，文件树支持浏览
//       PinFlow 默认随记目录或任意本地文件夹、按文件名筛选与快捷新建 Markdown 文档。
// 边界：常驻挂载并通过 `data-open` 做双向滑入/滑出，文件读写与打开动作全部委托给上层回调。

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  NotebookPen,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { FileTreeNode, FileTreePayload } from "../bridge/files";
import type { OutlinePanelTab } from "../bridge/settings";
import type { OutlineItem } from "../editor/outline";
import type { Messages } from "../localization/composer";
import { SegmentedControl, type SegmentedOption } from "./SegmentedControl";

export interface OutlinePopoverProps {
  open: boolean;
  activeTab: OutlinePanelTab;
  items: OutlineItem[];
  activeIndex: number | null;
  fileTree: FileTreePayload | null;
  fileTreeLoading: boolean;
  fileTreeError: string | null;
  isNotesDirRoot: boolean;
  activeFilePath: string | null;
  messages: Messages;
  onChangeTab: (tab: OutlinePanelTab) => void;
  onSelectHeading: (item: OutlineItem) => void;
  onSelectFile: (filePath: string) => void;
  onOpenFolder: () => void;
  onSwitchToNotesDir: () => void;
  onRefreshTree: () => void;
  onCreateFile: (parentDir: string, fileName: string) => Promise<boolean>;
  onClose: () => void;
}

function normalizePathKey(path: string | null | undefined): string {
  if (!path) {
    return "";
  }
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function filterTreeNodes(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  const lowered = query.trim().toLowerCase();
  if (!lowered) {
    return nodes;
  }
  const result: FileTreeNode[] = [];
  for (const node of nodes) {
    if (node.isDir) {
      const matchedChildren = filterTreeNodes(node.children, lowered);
      if (node.name.toLowerCase().includes(lowered)) {
        result.push({
          ...node,
          children: matchedChildren.length > 0 ? matchedChildren : node.children,
        });
      } else if (matchedChildren.length > 0) {
        result.push({
          ...node,
          children: matchedChildren,
        });
      }
    } else if (node.name.toLowerCase().includes(lowered)) {
      result.push(node);
    }
  }
  return result;
}

export function OutlinePopover({
  open,
  activeTab,
  items,
  activeIndex,
  fileTree,
  fileTreeLoading,
  fileTreeError,
  isNotesDirRoot,
  activeFilePath,
  messages,
  onChangeTab,
  onSelectHeading,
  onSelectFile,
  onOpenFolder,
  onSwitchToNotesDir,
  onRefreshTree,
  onCreateFile,
  onClose,
}: OutlinePopoverProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [creatingFile, setCreatingFile] = useState(false);
  const [newFileName, setNewFileName] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const newFileInputRef = useRef<HTMLInputElement | null>(null);

  const tabOptions = useMemo<SegmentedOption<OutlinePanelTab>[]>(
    () => [
      { value: "outline", label: messages.outlineTitle },
      { value: "files", label: messages.filesTitle },
    ],
    [messages.filesTitle, messages.outlineTitle]
  );

  // 切换根目录时重置折叠记录与搜索词，避免残留旧目录状态
  useEffect(() => {
    setCollapsedDirs(new Set());
    setSearchQuery("");
    setCreatingFile(false);
    setNewFileName("");
  }, [fileTree?.rootPath]);

  useEffect(() => {
    if (creatingFile) {
      window.requestAnimationFrame(() => newFileInputRef.current?.focus());
    }
  }, [creatingFile]);

  const activeFileKey = useMemo(() => normalizePathKey(activeFilePath), [activeFilePath]);
  const filteredNodes = useMemo(
    () => filterTreeNodes(fileTree?.nodes ?? [], searchQuery),
    [fileTree?.nodes, searchQuery]
  );

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
      }
      return next;
    });
  };

  const handleSubmitNewFile = async () => {
    if (!fileTree?.rootPath || creatingBusy) {
      return;
    }
    const trimmed = newFileName.trim();
    if (!trimmed) {
      setCreatingFile(false);
      return;
    }
    setCreatingBusy(true);
    try {
      const ok = await onCreateFile(fileTree.rootPath, trimmed);
      if (ok) {
        setCreatingFile(false);
        setNewFileName("");
      }
    } finally {
      setCreatingBusy(false);
    }
  };

  const renderNodes = (nodes: FileTreeNode[], depth: number) => {
    const forceExpand = searchQuery.trim().length > 0;
    return nodes.map((node) => {
      if (node.isDir) {
        const isExpanded = forceExpand || !collapsedDirs.has(node.path);
        return (
          <div key={node.path} className="arolia-filetree-group">
            <button
              type="button"
              className="arolia-filetree-item is-dir"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              title={node.path}
              tabIndex={open ? 0 : -1}
              onClick={() => toggleDir(node.path)}
            >
              <ChevronRight
                size={12}
                strokeWidth={2}
                className="arolia-filetree-chevron"
                data-expanded={isExpanded || undefined}
              />
              {isExpanded ? (
                <FolderOpen size={13} strokeWidth={1.75} className="arolia-filetree-icon" />
              ) : (
                <Folder size={13} strokeWidth={1.75} className="arolia-filetree-icon" />
              )}
              <span className="arolia-filetree-name">{node.name}</span>
            </button>
            {isExpanded && node.children.length > 0 && renderNodes(node.children, depth + 1)}
          </div>
        );
      }

      const isCurrent = activeFileKey !== "" && normalizePathKey(node.path) === activeFileKey;
      return (
        <button
          key={node.path}
          type="button"
          className="arolia-filetree-item is-file"
          data-current={isCurrent}
          style={{ paddingLeft: `${22 + depth * 14}px` }}
          title={node.path}
          tabIndex={open ? 0 : -1}
          onClick={() => onSelectFile(node.path)}
        >
          <FileText size={13} strokeWidth={1.7} className="arolia-filetree-icon" />
          <span className="arolia-filetree-name">{node.name}</span>
        </button>
      );
    });
  };

  return (
    <aside
      className="arolia-outline-popover"
      aria-label={activeTab === "outline" ? messages.outlineTitle : messages.filesTitle}
      data-open={open}
      aria-hidden={!open}
    >
      <div className="arolia-outline-header">
        <SegmentedControl
          options={tabOptions}
          value={activeTab}
          compact
          ariaLabel={messages.outlineToggleTooltip}
          onChange={onChangeTab}
        />
        <button
          type="button"
          className="arolia-icon-btn"
          aria-label={messages.closeLabel}
          tabIndex={open ? 0 : -1}
          onClick={onClose}
        >
          <X size={13} strokeWidth={2} />
        </button>
      </div>

      {activeTab === "outline" ? (
        items.length === 0 ? (
          <div className="arolia-outline-empty">{messages.outlineEmpty}</div>
        ) : (
          <div className="arolia-outline-list">
            {items.map((item) => (
              <button
                key={`${item.lineNumber}-${item.headingIndex}`}
                type="button"
                className="arolia-outline-item"
                data-level={item.level}
                data-current={item.headingIndex === activeIndex}
                tabIndex={open ? 0 : -1}
                onClick={() => onSelectHeading(item)}
              >
                {item.text}
              </button>
            ))}
          </div>
        )
      ) : (
        <div className="arolia-filetree-pane">
          <div className="arolia-filetree-toolbar">
            <span
              className="arolia-filetree-root-label"
              title={fileTree?.rootPath ?? ""}
            >
              {isNotesDirRoot
                ? messages.fileTreeNotesDirLabel
                : (fileTree?.rootName ?? messages.filesTitle)}
            </span>
            <div className="arolia-filetree-actions">
              {!isNotesDirRoot && (
                <button
                  type="button"
                  className="arolia-filetree-action-btn"
                  title={messages.fileTreeNotesDirTooltip}
                  aria-label={messages.fileTreeNotesDirTooltip}
                  tabIndex={open ? 0 : -1}
                  onClick={onSwitchToNotesDir}
                >
                  <NotebookPen size={13} strokeWidth={1.8} />
                </button>
              )}
              <button
                type="button"
                className="arolia-filetree-action-btn"
                title={messages.fileTreeOpenFolderTooltip}
                aria-label={messages.fileTreeOpenFolderTooltip}
                tabIndex={open ? 0 : -1}
                onClick={onOpenFolder}
              >
                <FolderOpen size={13} strokeWidth={1.8} />
              </button>
              <button
                type="button"
                className="arolia-filetree-action-btn"
                title={messages.fileTreeNewFileTooltip}
                aria-label={messages.fileTreeNewFileTooltip}
                data-active={creatingFile || undefined}
                disabled={!fileTree?.rootPath}
                tabIndex={open ? 0 : -1}
                onClick={() => {
                  setCreatingFile((prev) => !prev);
                  setNewFileName("");
                }}
              >
                <FilePlus2 size={13} strokeWidth={1.8} />
              </button>
              <button
                type="button"
                className="arolia-filetree-action-btn"
                title={messages.fileTreeRefreshTooltip}
                aria-label={messages.fileTreeRefreshTooltip}
                disabled={fileTreeLoading || !fileTree?.rootPath}
                tabIndex={open ? 0 : -1}
                onClick={onRefreshTree}
              >
                <RefreshCw
                  size={13}
                  strokeWidth={1.8}
                  className={fileTreeLoading ? "arolia-spin" : undefined}
                />
              </button>
            </div>
          </div>

          <div className="arolia-filetree-search">
            <Search size={12} strokeWidth={1.9} className="arolia-filetree-search-icon" />
            <input
              type="text"
              value={searchQuery}
              placeholder={messages.fileTreeSearchPlaceholder}
              tabIndex={open ? 0 : -1}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && searchQuery) {
                  event.stopPropagation();
                  setSearchQuery("");
                }
              }}
            />
            {searchQuery && (
              <button
                type="button"
                className="arolia-filetree-search-clear"
                aria-label={messages.closeLabel}
                tabIndex={open ? 0 : -1}
                onClick={() => setSearchQuery("")}
              >
                <X size={11} strokeWidth={2} />
              </button>
            )}
          </div>

          {creatingFile && (
            <div className="arolia-filetree-create">
              <input
                ref={newFileInputRef}
                type="text"
                value={newFileName}
                disabled={creatingBusy}
                placeholder={messages.fileTreeNewFilePlaceholder}
                onChange={(event) => setNewFileName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleSubmitNewFile();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setCreatingFile(false);
                    setNewFileName("");
                  }
                }}
                onBlur={() => {
                  if (!newFileName.trim() && !creatingBusy) {
                    setCreatingFile(false);
                  }
                }}
              />
            </div>
          )}

          {fileTreeError ? (
            <div className="arolia-outline-empty">{fileTreeError}</div>
          ) : !fileTree || fileTree.nodes.length === 0 ? (
            <div className="arolia-outline-empty">{messages.fileTreeEmpty}</div>
          ) : filteredNodes.length === 0 ? (
            <div className="arolia-outline-empty">{messages.fileTreeNoMatches}</div>
          ) : (
            <div className="arolia-outline-list arolia-filetree-list">
              {renderNodes(filteredNodes, 0)}
              {fileTree.truncated && (
                <div className="arolia-filetree-truncated">{messages.fileTreeTruncatedNotice}</div>
              )}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}

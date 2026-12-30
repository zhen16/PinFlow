// ===============================================================================================
// CodeMirror 6 源码编辑器 (editor/SourceEditor)
// ===============================================================================================
// 职责：提供纯文本 Markdown 源码编辑体验，支持语法高亮、可选行号、查找替换与大纲定位。
// 边界：颜色与字体完全绑定 CSS 变量令牌，自身不持有文档保存状态。

import { useEffect, useRef, type MutableRefObject } from "react";
import { Compartment, EditorState, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { tags } from "@lezer/highlight";
import { resolveCodeLanguage } from "./codeHighlight";
import type { OutlineItem } from "./outline";
import {
  findStringRanges,
  type EditorFindHandle,
  type FindMatchSummary,
  type FindQueryState,
  type TextMatchRange,
} from "./findReplace";

export interface SourceEditorProps {
  initialContent: string;
  initialScrollRatio?: number;
  isActive?: boolean;
  showLineNumbers: boolean;
  readOnly?: boolean;
  scrollToLine: { line: number; seq: number } | null;
  outlineItems: OutlineItem[];
  autoFocus?: boolean;
  findQuery?: FindQueryState;
  findHandleRef?: MutableRefObject<EditorFindHandle | null>;
  onFindSummaryChange?: (summary: FindMatchSummary) => void;
  onActiveHeadingChange: (headingIndex: number | null) => void;
  onScrollChange: (scrolled: boolean) => void;
  onScrollRatioChange?: (ratio: number) => void;
  onChange: (nextMarkdown: string) => void;
}

const SOURCE_CHANGE_DEBOUNCE_MS = 80; // 与排版视图保持一致的输入同步防抖延迟 (ms)

const setFindDecorationsEffect = StateEffect.define<DecorationSet>();

const findDecorationsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, tr) => {
    for (const effect of tr.effects) {
      if (effect.is(setFindDecorationsEffect)) {
        return effect.value;
      }
    }
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const aroliaTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--surface-canvas)",
    color: "var(--text-primary)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--cm-font-size, calc(var(--reading-font-size) * 0.9))",
  },
  ".cm-scroller": {
    paddingTop: "var(--cm-pad-top, 28px)",
    paddingRight: "var(--cm-pad-right, 36px)",
    paddingBottom: "var(--cm-pad-bottom, 72px)",
    paddingLeft: "var(--cm-pad-left, 36px)",
    lineHeight: "1.68",
    fontFamily: "var(--font-mono)",
  },
  ".cm-content": {
    maxWidth: "var(--cm-max-width, var(--reading-max-width))",
    margin: "var(--cm-margin, 0 auto)",
    padding: "0",
    caretColor: "var(--text-accent)",
  },
  ".cm-line": {
    padding: "0",
  },
  ".cm-gutters": {
    width: "48px",
    minWidth: "48px",
    boxSizing: "border-box",
    backgroundColor: "transparent",
    color: "var(--text-muted)",
    borderRight: "none",
    paddingLeft: "0",
    paddingRight: "10px",
    justifyContent: "flex-end",
    userSelect: "none",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--text-secondary)",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--surface-hover)",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "var(--surface-selection) !important",
  },
  ".cm-panels": {
    backgroundColor: "var(--surface-chrome-translucent)",
    color: "var(--text-primary)",
    borderTop: "1px solid var(--border-hairline)",
    borderBottom: "1px solid var(--border-hairline)",
  },
  ".cm-textfield": {
    backgroundColor: "var(--surface-canvas)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-subtle)",
    borderRadius: "var(--radius-sm)",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--surface-segment-track)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-hairline)",
    borderRadius: "var(--radius-sm)",
  },
});

const aroliaHighlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: "600", color: "var(--text-primary)" },
  { tag: tags.strong, fontWeight: "600" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.link, color: "var(--text-accent)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--text-accent)" },
  { tag: tags.quote, color: "var(--text-secondary)" },
  { tag: [tags.monospace, tags.processingInstruction], color: "var(--text-secondary)" },
  { tag: tags.meta, color: "var(--text-muted)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--syntax-comment)", fontStyle: "italic" },
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
      tags.modifier,
      tags.self,
    ],
    color: "var(--syntax-keyword)",
    fontWeight: "500",
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace, tags.standard(tags.typeName)],
    color: "var(--syntax-type)",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.function(tags.definition(tags.variableName)),
      tags.function(tags.definition(tags.propertyName)),
    ],
    color: "var(--syntax-function)",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.character, tags.attributeValue],
    color: "var(--syntax-string)",
  },
  {
    tag: [
      tags.number,
      tags.integer,
      tags.float,
      tags.bool,
      tags.null,
      tags.atom,
      tags.constant(tags.variableName),
      tags.constant(tags.propertyName),
    ],
    color: "var(--syntax-number)",
  },
  { tag: [tags.annotation, tags.macroName], color: "var(--syntax-annotation)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--syntax-property)" },
  { tag: tags.tagName, color: "var(--syntax-tag)" },
  { tag: [tags.regexp, tags.escape], color: "var(--syntax-regexp)" },
  {
    tag: [
      tags.operator,
      tags.arithmeticOperator,
      tags.logicOperator,
      tags.bitwiseOperator,
      tags.compareOperator,
      tags.updateOperator,
      tags.definitionOperator,
      tags.typeOperator,
      tags.controlOperator,
    ],
    color: "var(--syntax-operator)",
  },
]);

export function SourceEditor({
  initialContent,
  initialScrollRatio = 0,
  isActive = true,
  showLineNumbers,
  readOnly = false,
  scrollToLine,
  outlineItems,
  autoFocus = false,
  findQuery,
  findHandleRef,
  onFindSummaryChange,
  onActiveHeadingChange,
  onScrollChange,
  onScrollRatioChange,
  onChange,
}: SourceEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lineNumberCompartmentRef = useRef(new Compartment());
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const restoredInitialScrollRef = useRef(!(initialScrollRatio > 0));
  const lastKnownScrollTopRef = useRef(0);
  const handleScrollRef = useRef<(() => void) | null>(null);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onScrollChangeRef = useRef(onScrollChange);
  onScrollChangeRef.current = onScrollChange;
  const onScrollRatioChangeRef = useRef(onScrollRatioChange);
  onScrollRatioChangeRef.current = onScrollRatioChange;
  const outlineItemsRef = useRef(outlineItems);
  outlineItemsRef.current = outlineItems;
  const onActiveHeadingChangeRef = useRef(onActiveHeadingChange);
  onActiveHeadingChangeRef.current = onActiveHeadingChange;
  const onFindSummaryChangeRef = useRef(onFindSummaryChange);
  onFindSummaryChangeRef.current = onFindSummaryChange;
  const findQueryRef = useRef<FindQueryState>(
    findQuery ?? { query: "", caseSensitive: false }
  );
  findQueryRef.current = findQuery ?? { query: "", caseSensitive: false };
  const findMatchesRef = useRef<TextMatchRange[]>([]);
  const findActiveIndexRef = useRef<number>(-1);

  const syncFindMatches = (
    view: EditorView,
    options: { preferCursor?: boolean; nextActiveIndex?: number; scrollIntoView?: boolean } = {}
  ) => {
    const { query, caseSensitive } = findQueryRef.current;
    const matches = findStringRanges(view.state.doc.toString(), query, caseSensitive);
    findMatchesRef.current = matches;

    let activeIndex = -1;
    if (matches.length > 0) {
      if (options.nextActiveIndex !== undefined) {
        activeIndex = ((options.nextActiveIndex % matches.length) + matches.length) % matches.length;
      } else if (options.preferCursor) {
        const cursor = view.state.selection.main.from;
        const forward = matches.findIndex((item) => item.from >= cursor);
        activeIndex = forward >= 0 ? forward : 0;
      } else {
        const prev = findActiveIndexRef.current >= 0 ? findActiveIndexRef.current : 0;
        activeIndex = Math.min(prev, matches.length - 1);
      }
    }
    findActiveIndexRef.current = activeIndex;
    onFindSummaryChangeRef.current?.({ total: matches.length, activeIndex });

    const decos =
      matches.length === 0
        ? Decoration.none
        : Decoration.set(
            matches.map((match, idx) =>
              Decoration.mark({
                class:
                  idx === activeIndex
                    ? "arolia-find-match arolia-find-match-active"
                    : "arolia-find-match",
              }).range(match.from, match.to)
            )
          );

    const activeMatch = activeIndex >= 0 ? matches[activeIndex] : undefined;
    view.dispatch({
      effects: [
        setFindDecorationsEffect.of(decos),
        ...(options.scrollIntoView && activeMatch
          ? [EditorView.scrollIntoView(activeMatch.from, { y: "center" })]
          : []),
      ],
    });
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    let pendingChangeTimer: number | null = null;
    let hasPendingChange = false;
    let restoreRafId = 0;

    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        lineNumberCompartmentRef.current.of(showLineNumbers ? lineNumbers() : []),
        ...(readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
        history(),
        drawSelection(),
        highlightActiveLine(),
        EditorView.lineWrapping,
        findDecorationsField,
        markdown({ base: markdownLanguage, codeLanguages: resolveCodeLanguage }),
        syntaxHighlighting(aroliaHighlight),
        aroliaTheme,
        keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && findQueryRef.current.query) {
            window.queueMicrotask(() => {
              if (viewRef.current === update.view) {
                syncFindMatches(update.view);
              }
            });
          }
          if (!readOnlyRef.current && update.docChanged) {
            hasPendingChange = true;
            if (pendingChangeTimer !== null) {
              window.clearTimeout(pendingChangeTimer);
            }
            const nextDoc = update.state.doc;
            pendingChangeTimer = window.setTimeout(() => {
              pendingChangeTimer = null;
              hasPendingChange = false;
              onChangeRef.current(nextDoc.toString());
            }, SOURCE_CHANGE_DEBOUNCE_MS);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    if (autoFocus && !readOnly) {
      view.focus();
    }
    syncFindMatches(view, { preferCursor: true, scrollIntoView: false });

    const handleScroll = () => {
      if (!isActiveRef.current) {
        return;
      }
      lastKnownScrollTopRef.current = view.scrollDOM.scrollTop;
      onScrollChangeRef.current(view.scrollDOM.scrollTop > 4);
      if (restoredInitialScrollRef.current) {
        const maxScroll = view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight;
        const ratio =
          maxScroll > 1 ? Math.max(0, Math.min(1, view.scrollDOM.scrollTop / maxScroll)) : 0;
        onScrollRatioChangeRef.current?.(ratio);
      }
      const items = outlineItemsRef.current;
      if (items.length === 0) {
        onActiveHeadingChangeRef.current(null);
        return;
      }
      const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 48);
      const currentLine = view.state.doc.lineAt(block.from).number;
      let activeIndex = items[0].headingIndex;
      for (const item of items) {
        if (item.lineNumber <= currentLine) {
          activeIndex = item.headingIndex;
        } else {
          break;
        }
      }
      onActiveHeadingChangeRef.current(activeIndex);
    };
    handleScrollRef.current = handleScroll;
    handleScroll();
    view.scrollDOM.addEventListener("scroll", handleScroll, { passive: true });
    if (initialScrollRatio > 0 && isActiveRef.current) {
      restoreRafId = window.requestAnimationFrame(() => {
        restoreRafId = 0;
        const maxScroll = view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight;
        if (maxScroll > 1) {
          const targetTop = Math.round(maxScroll * Math.min(1, initialScrollRatio));
          view.scrollDOM.scrollTop = targetTop;
          lastKnownScrollTopRef.current = targetTop;
        }
        restoredInitialScrollRef.current = true;
        handleScroll();
      });
    }

    return () => {
      handleScrollRef.current = null;
      if (restoreRafId !== 0) {
        window.cancelAnimationFrame(restoreRafId);
      }
      if (pendingChangeTimer !== null) {
        window.clearTimeout(pendingChangeTimer);
        pendingChangeTimer = null;
      }
      if (hasPendingChange && !readOnlyRef.current) {
        hasPendingChange = false;
        onChangeRef.current(view.state.doc.toString());
      }
      view.scrollDOM.removeEventListener("scroll", handleScroll);
      if (findHandleRef) {
        findHandleRef.current = null;
      }
      view.destroy();
      viewRef.current = null;
    };
    // initialContent 仅在组件按标签 key 挂载时消费一次，避免输入回环重建编辑器
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 动态响应设置里的行号开关，不丢失当前光标和撤销栈
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: lineNumberCompartmentRef.current.reconfigure(showLineNumbers ? lineNumbers() : []),
    });
  }, [showLineNumbers]);

  // 多标签保活切换：恢复展示后刷新 CodeMirror 行测量与滚动定位
  useEffect(() => {
    if (!isActive) {
      // 保活隐藏时主动失焦，避免隐藏的编辑器继续接收 ⌘Z 等键盘命令
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && hostRef.current?.contains(activeEl)) {
        activeEl.blur();
      }
      return;
    }
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.requestMeasure();
    const rafId = window.requestAnimationFrame(() => {
      if (!restoredInitialScrollRef.current && initialScrollRatio > 0) {
        const maxScroll = view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight;
        if (maxScroll > 1) {
          const targetTop = Math.round(maxScroll * Math.min(1, initialScrollRatio));
          view.scrollDOM.scrollTop = targetTop;
          lastKnownScrollTopRef.current = targetTop;
        }
        restoredInitialScrollRef.current = true;
      } else if (
        lastKnownScrollTopRef.current > 0 &&
        view.scrollDOM.scrollTop !== lastKnownScrollTopRef.current
      ) {
        view.scrollDOM.scrollTop = lastKnownScrollTopRef.current;
      }
      handleScrollRef.current?.();
    });
    return () => window.cancelAnimationFrame(rafId);
    // initialScrollRatio 仅作为未完成首次恢复的标签切入时的兜底初值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);

  // 同步外部传入的查找关键词与大小写开关
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    syncFindMatches(view, { preferCursor: true, scrollIntoView: true });
    // syncFindMatches 通过 ref 读取最新状态，仅在查询条件变化时触发跳转
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findQuery?.query, findQuery?.caseSensitive]);

  // 暴露上一个 / 下一个 / 单处替换 / 全部替换句柄
  useEffect(() => {
    if (!findHandleRef) {
      return;
    }
    const stepMatch = (delta: number) => {
      const view = viewRef.current;
      if (!view || findMatchesRef.current.length === 0) {
        return;
      }
      const base = findActiveIndexRef.current >= 0 ? findActiveIndexRef.current : 0;
      syncFindMatches(view, { nextActiveIndex: base + delta, scrollIntoView: true });
    };

    const handle: EditorFindHandle = {
      findNext: () => stepMatch(1),
      findPrev: () => stepMatch(-1),
      replaceCurrent: (replacement: string) => {
        const view = viewRef.current;
        const matches = findMatchesRef.current;
        const activeIdx = findActiveIndexRef.current;
        if (!view || readOnlyRef.current || matches.length === 0 || activeIdx < 0) {
          return;
        }
        const match = matches[activeIdx];
        if (!match) {
          return;
        }
        view.dispatch({
          changes: { from: match.from, to: match.to, insert: replacement },
        });
        syncFindMatches(view, { nextActiveIndex: activeIdx, scrollIntoView: true });
      },
      replaceAll: (replacement: string) => {
        const view = viewRef.current;
        const matches = findMatchesRef.current;
        if (!view || readOnlyRef.current || matches.length === 0) {
          return;
        }
        view.dispatch({
          changes: matches.map((match) => ({
            from: match.from,
            to: match.to,
            insert: replacement,
          })),
        });
        syncFindMatches(view);
      },
      getSelectedText: () => {
        const view = viewRef.current;
        if (!view) {
          return "";
        }
        const { from, to, empty } = view.state.selection.main;
        return empty ? "" : view.state.sliceDoc(from, to);
      },
      focusEditor: () => {
        viewRef.current?.focus();
      },
    };
    findHandleRef.current = handle;
    return () => {
      if (findHandleRef.current === handle) {
        findHandleRef.current = null;
      }
    };
  }, [findHandleRef]);

  // 响应大纲点击跳转
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !scrollToLine) {
      return;
    }
    const clampedLine = Math.max(1, Math.min(scrollToLine.line, view.state.doc.lines));
    const lineInfo = view.state.doc.line(clampedLine);
    view.dispatch({
      selection: { anchor: lineInfo.from },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: "start", yMargin: 28 }),
    });
    view.focus();
  }, [scrollToLine]);

  return <div ref={hostRef} className="arolia-source-host" />;
}

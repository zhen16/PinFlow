// ===============================================================================================
// Milkdown 所见即所得编辑器 (editor/TypesetEditor)
// ===============================================================================================
// 职责：挂载基于 ProseMirror 的 GFM 排版编辑器，支持阅读同时直接修改、同步源码与常驻代码块顶栏。
// 边界：不持有文件保存或标签状态，通过 `onChange` 向上回传最新 Markdown 字符串。

import { useEffect, useRef, useState, type MouseEvent, type MutableRefObject } from "react";
import {
  Editor,
  defaultValueCtx,
  editorViewCtx,
  nodeViewCtx,
  prosePluginsCtx,
  remarkStringifyOptionsCtx,
  rootCtx,
} from "@milkdown/core";
import { commonmark, remarkPreserveEmptyLinePlugin } from "@milkdown/preset-commonmark";
import { gfm, taskCheckboxPlugin } from "@milkdown/preset-gfm";
import { history } from "@milkdown/plugin-history";
import { listener, listenerConfigCtx, listenerCtx } from "@milkdown/plugin-listener";
import { clipboard } from "@milkdown/plugin-clipboard";
import { indent } from "@milkdown/plugin-indent";
import { trailing } from "@milkdown/plugin-trailing";
import type { Node as ProseMirrorNode } from "@milkdown/prose/model";
import { Plugin, PluginKey } from "@milkdown/prose/state";
import { Decoration, DecorationSet } from "@milkdown/prose/view";
import type { EditorView, NodeViewConstructor } from "@milkdown/prose/view";
import DOMPurify from "dompurify";
import {
  MARKDOWN_FILE_PATTERN,
  resolveRelativePath,
  revealRelativeFile,
  toLocalAssetUrl,
} from "../bridge/files";
import type { LinkOpenMode } from "../bridge/settings";
import { openExternalUrl } from "../bridge/platform";
import type { Messages } from "../localization/composer";
import {
  TOOLTIP_SHOW_DELAY_MS,
  TooltipBubble,
  computeTooltipAnchor,
  type TooltipSide,
} from "../shell/Tooltip";
import {
  findStringRanges,
  type EditorFindHandle,
  type FindMatchSummary,
  type FindQueryState,
  type TextMatchRange,
} from "./findReplace";
import {
  joinFrontmatter,
  splitFrontmatter,
  type FrontmatterJoinState,
} from "./frontmatter";
import { LANGUAGE_DISPLAY_NAMES, createCodeHighlightPlugin } from "./codeHighlight";

export interface TypesetEditorProps {
  initialContent: string;
  initialScrollRatio?: number;
  isActive?: boolean;
  scrollToHeading: { headingIndex: number; seq: number } | null;
  autoFocus?: boolean;
  readOnly?: boolean;
  isWelcomeLayout?: boolean;
  linkOpenMode: LinkOpenMode;
  /** 当前文档的磁盘路径；草稿为 null，用于解析相对图片与相对链接 */
  documentPath: string | null;
  messages: Messages;
  findQuery?: FindQueryState;
  findHandleRef?: MutableRefObject<EditorFindHandle | null>;
  onFindSummaryChange?: (summary: FindMatchSummary) => void;
  onActiveHeadingChange: (headingIndex: number | null) => void;
  onOpenLocalPath: (absolutePath: string) => void;
  onScrollChange: (scrolled: boolean) => void;
  onScrollRatioChange?: (ratio: number) => void;
  onChange: (nextMarkdown: string) => void;
}

/** 链接与相对资源解析所需的运行时上下文（通过 ref 读取，始终指向最新值）。 */
interface LinkContext {
  documentPath: string | null;
  linkOpenMode: LinkOpenMode;
  readOnly: boolean;
  onOpenLocalPath: (absolutePath: string) => void;
}

interface EditorTooltipState {
  text: string;
  centerX: number;
  topY: number;
  bottomY: number;
  place: TooltipSide;
}

const LISTENER_DEBOUNCE_MS = 80; // 控制编辑到字数统计/大纲同步的节流延迟 (ms)

// 从标准 preset 中剔除空行占位插件，使 `preservesEmptyLine(ctx)` 返回 false，
// 从而让排版视图下的空段落按纯 Markdown 空行导出，不再向源码写入 `<br />` HTML 标签。
const cleanCommonmark = commonmark.filter(
  (plugin) =>
    plugin !== remarkPreserveEmptyLinePlugin.plugin &&
    plugin !== remarkPreserveEmptyLinePlugin.options
);

function isConstructMatch(
  stack: readonly string[],
  list: string | readonly string[] | null | undefined,
  whenEmpty: boolean
): boolean {
  const items = typeof list === "string" ? [list] : list;
  if (!items || items.length === 0) {
    return whenEmpty;
  }
  return items.some((item) => stack.includes(item));
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createSvgIcon(paths: string[], size = 12): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

function hasExplicitLanguage(raw: unknown): boolean {
  if (typeof raw !== "string") {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return Boolean(
    normalized && normalized !== "text" && normalized !== "txt" && normalized !== "plaintext"
  );
}

function formatCodeLanguage(raw: unknown, fallback: string): string {
  if (!hasExplicitLanguage(raw)) {
    return fallback;
  }
  const trimmed = String(raw).trim();
  const primaryToken = trimmed.split(/\s+/)[0] ?? trimmed;
  return LANGUAGE_DISPLAY_NAMES[primaryToken.toLowerCase()] ?? trimmed;
}

/**
 * 为 ProseMirror 的 `code_block` 节点构建带常驻顶栏的自定义视图。
 *
 * 顶栏设为 `contentEditable="false"`，并通过 `stopEvent` 与 `ignoreMutation` 与编辑区隔离，
 * 保证点击换行或复制按钮时既能稳定响应，又不会触发文档脏状态或破坏光标选区。
 */
function createCodeBlockNodeView(getMessages: () => Messages): NodeViewConstructor {
  return (initialNode) => {
    let currentNode = initialNode;
    let wrapped = false;
    let copyResetTimer: number | null = null;
    const initialMessages = getMessages();

    const dom = document.createElement("div");
    dom.className = "arolia-codeblock";
    dom.dataset.wrap = "false";

    const header = document.createElement("div");
    header.className = "arolia-codeblock-header";
    header.contentEditable = "false";

    const langBadge = document.createElement("span");
    langBadge.className = "arolia-codeblock-lang";
    langBadge.dataset.plain = hasExplicitLanguage(currentNode.attrs.language) ? "false" : "true";
    langBadge.appendChild(createSvgIcon(["M16 18l6-6-6-6", "M8 6l-6 6 6 6"]));
    const langText = document.createElement("span");
    langText.className = "arolia-codeblock-lang-text";
    langText.textContent = formatCodeLanguage(
      currentNode.attrs.language,
      initialMessages.plainTextLanguage
    );
    langBadge.appendChild(langText);

    const actions = document.createElement("div");
    actions.className = "arolia-codeblock-actions";

    const wrapBtn = document.createElement("button");
    wrapBtn.type = "button";
    wrapBtn.className = "arolia-codeblock-btn";
    wrapBtn.dataset.role = "wrap";
    wrapBtn.dataset.tooltip = initialMessages.toggleWrapTooltip;
    wrapBtn.setAttribute("aria-label", initialMessages.toggleWrapTooltip);
    wrapBtn.dataset.active = "false";
    wrapBtn.appendChild(
      createSvgIcon([
        "M3 6h18",
        "M3 12h15a3 3 0 1 1 0 6h-4",
        "M16 16l-2 2 2 2",
        "M3 18h7",
      ])
    );
    wrapBtn.addEventListener("click", () => {
      wrapped = !wrapped;
      dom.dataset.wrap = wrapped ? "true" : "false";
      wrapBtn.dataset.active = wrapped ? "true" : "false";
    });

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "arolia-codeblock-btn";
    copyBtn.dataset.role = "copy";
    copyBtn.dataset.copied = "false";

    const renderCopyContent = (isCopied: boolean) => {
      const currentMessages = getMessages();
      copyBtn.replaceChildren(
        createSvgIcon(
          isCopied
            ? ["M20 6L9 17l-5-5"]
            : [
                "M9 9h11a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z",
                "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1",
              ]
        ),
        (() => {
          const label = document.createElement("span");
          label.textContent = isCopied ? currentMessages.copiedCode : currentMessages.copyCode;
          return label;
        })()
      );
      copyBtn.dataset.copied = isCopied ? "true" : "false";
    };
    renderCopyContent(false);

    copyBtn.addEventListener("click", () => {
      void navigator.clipboard
        .writeText(currentNode.textContent)
        .then(() => {
          renderCopyContent(true);
          if (copyResetTimer !== null) {
            window.clearTimeout(copyResetTimer);
          }
          copyResetTimer = window.setTimeout(() => {
            renderCopyContent(false);
          }, 1500);
        })
        .catch(() => {
          // 剪贴板受限时静默忽略，不打断阅读
        });
    });

    actions.append(wrapBtn, copyBtn);
    header.append(langBadge, actions);

    const pre = document.createElement("pre");
    pre.className = "arolia-codeblock-pre";
    const code = document.createElement("code");
    code.className = "arolia-codeblock-code";
    pre.appendChild(code);

    const handlePreWheel = (event: WheelEvent) => {
      if (!event.shiftKey || wrapped) {
        return;
      }
      const maxScrollLeft = pre.scrollWidth - pre.clientWidth;
      if (maxScrollLeft <= 1) {
        return;
      }
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (delta === 0) {
        return;
      }
      const nextLeft = Math.max(0, Math.min(maxScrollLeft, pre.scrollLeft + delta));
      if (nextLeft !== pre.scrollLeft) {
        pre.scrollLeft = nextLeft;
        event.preventDefault();
      }
    };
    pre.addEventListener("wheel", handlePreWheel, { passive: false });

    dom.append(header, pre);

    return {
      dom,
      contentDOM: code,
      update(updatedNode) {
        if (updatedNode.type !== currentNode.type) {
          return false;
        }
        currentNode = updatedNode;
        langBadge.dataset.plain = hasExplicitLanguage(currentNode.attrs.language) ? "false" : "true";
        langText.textContent = formatCodeLanguage(
          currentNode.attrs.language,
          getMessages().plainTextLanguage
        );
        return true;
      },
      stopEvent(event) {
        return event.target instanceof Node && header.contains(event.target);
      },
      ignoreMutation(mutation) {
        if (mutation.target === dom && mutation.type === "attributes") {
          return true;
        }
        return !code.contains(mutation.target);
      },
      destroy() {
        pre.removeEventListener("wheel", handlePreWheel);
        if (copyResetTimer !== null) {
          window.clearTimeout(copyResetTimer);
        }
      },
    };
  };
}

// ---------------------------------------------------------------------------------------------
// 链接与相对资源
// ---------------------------------------------------------------------------------------------

const EXTERNAL_URL_PATTERN = /^(https?:|mailto:)/i;
const INLINE_OR_REMOTE_SRC_PATTERN = /^(https?:|data:|blob:)/i;
const BLOCKED_LOCAL_PROTOCOL_PATTERN = /^(asset:|tauri:|file:|http:\/\/asset\.localhost)/i;
const SAFE_IMAGE_EXT_PATTERN = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i;

/** 提取 Markdown 自身标题 DOM，跳过内嵌 HTML 片段中的标题，保证与源码大纲序号严格一一对应。 */
function queryMarkdownHeadings(host: HTMLElement): HTMLElement[] {
  return Array.from(host.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")).filter(
    (heading) => !heading.closest(".arolia-html-node")
  );
}

/** 按链接类型分派：外链交给系统浏览器，相对 Markdown 文档在新标签打开，其他相对本地文件在文件管理器中定位。 */
async function openLink(href: string, context: LinkContext): Promise<void> {
  const target = href.trim();
  if (!target || target.startsWith("#")) {
    return;
  }
  try {
    if (EXTERNAL_URL_PATTERN.test(target)) {
      await openExternalUrl(target);
      return;
    }
    if (!context.documentPath) {
      return;
    }
    const cleanTarget = target.split("#")[0].split("?")[0].trim();
    if (MARKDOWN_FILE_PATTERN.test(cleanTarget)) {
      const absolute = await resolveRelativePath(context.documentPath, target);
      if (absolute && MARKDOWN_FILE_PATTERN.test(absolute)) {
        context.onOpenLocalPath(absolute);
      }
      return;
    }
    // 非 Markdown 相对链接（如 ./LICENSE）仅在系统文件管理器中高亮选中，不赋予读写或图片显示权限
    await revealRelativeFile(context.documentPath, target);
  } catch (err) {
    console.error("Failed to open link:", err);
  }
}

/** 把相对路径图片解析成本地资源 URL；远程图片与安全内嵌数据原样使用，禁止绕过解析直接读取任意本地路径。 */
async function applyImageSource(
  img: HTMLImageElement,
  src: string,
  documentPath: string | null
): Promise<void> {
  if (!src) {
    return;
  }
  img.dataset.pendingSrc = src;
  if (BLOCKED_LOCAL_PROTOCOL_PATTERN.test(src)) {
    img.removeAttribute("src");
    return;
  }
  if (INLINE_OR_REMOTE_SRC_PATTERN.test(src)) {
    img.src = src;
    return;
  }
  if (!documentPath) {
    img.removeAttribute("src");
    return;
  }
  try {
    const absolute = await resolveRelativePath(documentPath, src);
    // 节点在解析期间被改写时丢弃过期结果
    if (img.dataset.pendingSrc !== src) {
      return;
    }
    if (absolute && SAFE_IMAGE_EXT_PATTERN.test(absolute)) {
      img.src = toLocalAssetUrl(absolute);
    } else {
      img.removeAttribute("src");
    }
  } catch {
    img.removeAttribute("src");
  }
}

/**
 * 内嵌 HTML 的 NodeView：经 DOMPurify 过滤后渲染（居中 Logo、徽章、折叠块等），
 * 禁用脚本、表单与全局样式注入；内部链接与正文统一遵守「打开链接」偏好并拦截中键防止跳走。
 */
function createHtmlNodeView(getContext: () => LinkContext): NodeViewConstructor {
  const BLOCK_TAG_PATTERN = /<(p|div|h[1-6]|table|details|ul|ol|blockquote|hr|center|figure)\b/i;

  return (initialNode) => {
    let currentNode = initialNode;
    const dom = document.createElement("span");
    dom.className = "arolia-html-node";
    dom.contentEditable = "false";

    const render = () => {
      const raw = String(currentNode.attrs.value ?? "");
      const clean = DOMPurify.sanitize(raw, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: [
          "style",
          "form",
          "input",
          "button",
          "textarea",
          "select",
          "option",
          "iframe",
          "object",
          "embed",
          "base",
          "meta",
          "link",
        ],
        FORBID_ATTR: ["formaction", "action"],
        ADD_ATTR: ["align", "width", "height", "target", "rel", "open"],
      });
      dom.innerHTML = clean;
      dom.dataset.block = BLOCK_TAG_PATTERN.test(clean) ? "true" : "false";

      dom.querySelectorAll("img").forEach((img) => {
        const src = img.getAttribute("src") ?? "";
        void applyImageSource(img, src, getContext().documentPath);
      });
    };
    render();

    const handleHtmlLinkActivate = (event: globalThis.MouseEvent) => {
      const anchor = (event.target as HTMLElement | null)?.closest("a[href]");
      if (!anchor) {
        return;
      }
      // 始终阻止 WebView 原生跳转，避免左键或中键直接把编辑器界面跳走
      event.preventDefault();
      event.stopPropagation();
      const ctx = getContext();
      const shouldOpen =
        ctx.readOnly || ctx.linkOpenMode === "click" || event.metaKey || event.ctrlKey;
      if (shouldOpen) {
        void openLink(anchor.getAttribute("href") ?? "", ctx);
      }
    };

    dom.addEventListener("click", handleHtmlLinkActivate);
    dom.addEventListener("auxclick", (event) => {
      if (event.button === 1) {
        handleHtmlLinkActivate(event);
      }
    });

    return {
      dom,
      update(updatedNode) {
        if (updatedNode.type !== currentNode.type) {
          return false;
        }
        currentNode = updatedNode;
        render();
        return true;
      },
      stopEvent(event) {
        return event.target instanceof Element && event.target.closest("a[href]") !== null;
      },
      ignoreMutation() {
        return true;
      },
    };
  };
}

/** Markdown 图片语法 `![alt](src)` 的 NodeView：相对路径以当前文档所在目录为基准显示本地图片。 */
function createImageNodeView(getContext: () => LinkContext): NodeViewConstructor {
  return (initialNode) => {
    let currentNode = initialNode;
    const img = document.createElement("img");
    img.className = "arolia-md-image";

    const apply = () => {
      img.alt = String(currentNode.attrs.alt ?? "");
      const title = String(currentNode.attrs.title ?? "");
      if (title) {
        img.title = title;
      } else {
        img.removeAttribute("title");
      }
      void applyImageSource(img, String(currentNode.attrs.src ?? ""), getContext().documentPath);
    };
    apply();

    return {
      dom: img,
      update(updatedNode) {
        if (updatedNode.type !== currentNode.type) {
          return false;
        }
        currentNode = updatedNode;
        apply();
        return true;
      },
      ignoreMutation() {
        return true;
      },
    };
  };
}

// ---------------------------------------------------------------------------------------------
// 表格短列装饰
// ---------------------------------------------------------------------------------------------

const SHORT_COLUMN_MAX_WEIGHT = 13; // 列内最长单元格不超过此“汉字当量”即视为短列
const LONG_COLUMN_MIN_WEIGHT = 14; // 至少有一列超过此值，才需要保护短列不折行
const ASCII_CHAR_WEIGHT = 0.58; // 非汉字字符相对一个汉字的宽度比例
const MULTI_LINE_WEIGHT = 999; // 单元格内有多段或换行时视为长内容

function cellWeight(textContent: string, childCount: number): number {
  if (childCount > 1) {
    return MULTI_LINE_WEIGHT;
  }
  let weight = 0;
  for (const ch of textContent) {
    weight += /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 1 : ASCII_CHAR_WEIGHT;
  }
  return weight;
}

/** 为“短内容列”打上 `arolia-col-short` 类，让它们一行排完；长文案列照常自适应折行。 */
function createShortColumnPlugin(): Plugin {
  return new Plugin({
    props: {
      decorations(state) {
        const decorations: Decoration[] = [];

        state.doc.descendants((node, tablePos) => {
          if (node.type.name !== "table") {
            return true;
          }

          const columnWeights: number[] = [];
          node.forEach((row) => {
            row.forEach((cell, _offset, columnIndex) => {
              const weight = cellWeight(cell.textContent, cell.childCount);
              columnWeights[columnIndex] = Math.max(columnWeights[columnIndex] ?? 0, weight);
            });
          });

          const hasLongColumn = columnWeights.some((w) => w >= LONG_COLUMN_MIN_WEIGHT);
          if (hasLongColumn) {
            node.forEach((row, rowOffset) => {
              row.forEach((cell, cellOffset, columnIndex) => {
                if ((columnWeights[columnIndex] ?? 0) <= SHORT_COLUMN_MAX_WEIGHT) {
                  const cellPos = tablePos + 1 + rowOffset + 1 + cellOffset;
                  decorations.push(
                    Decoration.node(cellPos, cellPos + cell.nodeSize, {
                      class: "arolia-col-short",
                    })
                  );
                }
              });
            });
          }
          return false;
        });

        return DecorationSet.create(state.doc, decorations);
      },
    },
  });
}

// ---------------------------------------------------------------------------------------------
// 自绘柔和光标
// ---------------------------------------------------------------------------------------------

const CARET_HEIGHT_RATIO = 1.24; // 光标高度相对当前字号的倍率，恒定不随行盒跳动

interface CaretRefs {
  caret: () => HTMLDivElement | null;
  stage: () => HTMLDivElement | null;
  isComposing: () => boolean;
  setComposing: (value: boolean) => void;
}

/** 隐藏系统光标，按选区坐标绘制一条细、恒高、稍离字的光标；输入法拼字期间交还系统处理。 */
function createCaretPlugin(refs: CaretRefs): Plugin {
  let lastKey = "";

  const sync = (view: EditorView, revealInCodeBlock = false) => {
    const caret = refs.caret();
    const stage = refs.stage();
    if (!caret || !stage) {
      return;
    }

    const { selection } = view.state;
    const shouldShow = view.hasFocus() && !refs.isComposing() && selection.empty && view.editable;
    if (!shouldShow) {
      caret.dataset.visible = "false";
      lastKey = "";
      return;
    }

    let coords: { left: number; top: number; bottom: number };
    try {
      coords = view.coordsAtPos(selection.from);
    } catch {
      caret.dataset.visible = "false";
      return;
    }

    const { node } = view.domAtPos(selection.from);
    const element = node instanceof Element ? node : node.parentElement;

    // 代码块存在横向溢出时：选区/键盘移动自动把光标滚入可见区域，手动滚出视野则隐藏自绘光标防飘出卡片
    const codePre = element?.closest<HTMLElement>(".arolia-codeblock-pre") ?? null;
    if (codePre && codePre.scrollWidth > codePre.clientWidth) {
      const preRect = codePre.getBoundingClientRect();
      if (revealInCodeBlock) {
        const pad = 20;
        if (coords.left > preRect.right - pad) {
          codePre.scrollLeft += coords.left - (preRect.right - pad);
          try {
            coords = view.coordsAtPos(selection.from);
          } catch {
            caret.dataset.visible = "false";
            return;
          }
        } else if (coords.left < preRect.left + pad) {
          codePre.scrollLeft = Math.max(
            0,
            codePre.scrollLeft - (preRect.left + pad - coords.left)
          );
          try {
            coords = view.coordsAtPos(selection.from);
          } catch {
            caret.dataset.visible = "false";
            return;
          }
        }
      }
      if (coords.left < preRect.left - 1 || coords.left > preRect.right + 1) {
        caret.dataset.visible = "false";
        lastKey = "";
        return;
      }
    }

    const fontSize = element ? parseFloat(getComputedStyle(element).fontSize) || 16 : 16;
    const height = Math.round(fontSize * CARET_HEIGHT_RATIO);

    const stageRect = stage.getBoundingClientRect();
    const x = coords.left - stageRect.left;
    const y = (coords.top + coords.bottom) / 2 - stageRect.top - height / 2;

    caret.style.height = `${height}px`;
    caret.style.transform = `translate(${x}px, ${y}px)`;
    caret.dataset.visible = "true";

    // 光标移动时重新开始闪烁周期，输入期间保持常亮
    const key = `${x.toFixed(1)}:${y.toFixed(1)}`;
    if (key !== lastKey) {
      lastKey = key;
      caret.style.animation = "none";
      void caret.offsetWidth;
      caret.style.animation = "";
    }
  };

  return new Plugin({
    props: {
      handleDOMEvents: {
        focus: (view) => {
          requestAnimationFrame(() => sync(view, true));
          return false;
        },
        blur: (view) => {
          requestAnimationFrame(() => sync(view, false));
          return false;
        },
        compositionstart: (view) => {
          refs.setComposing(true);
          sync(view, false);
          return false;
        },
        compositionend: (view) => {
          refs.setComposing(false);
          requestAnimationFrame(() => sync(view, true));
          return false;
        },
      },
    },
    view(editorView) {
      const stage = refs.stage();
      const resizeObserver = stage ? new ResizeObserver(() => sync(editorView, false)) : null;
      if (stage && resizeObserver) {
        resizeObserver.observe(stage);
      }
      const handleNestedScroll = () => sync(editorView, false);
      editorView.dom.addEventListener("scroll", handleNestedScroll, true);
      return {
        update: (view, prevState) => {
          const selectionOrDocChanged =
            !prevState ||
            !view.state.selection.eq(prevState.selection) ||
            view.state.doc !== prevState.doc;
          sync(view, selectionOrDocChanged);
        },
        destroy: () => {
          editorView.dom.removeEventListener("scroll", handleNestedScroll, true);
          resizeObserver?.disconnect();
          const caret = refs.caret();
          if (caret) {
            caret.dataset.visible = "false";
          }
        },
      };
    },
  });
}

function scrollProseMatchIntoView(view: EditorView, match: TextMatchRange) {
  try {
    const safePos = Math.max(0, Math.min(match.from, view.state.doc.content.size));
    const domInfo = view.domAtPos(safePos);
    const targetEl =
      domInfo.node instanceof Element ? domInfo.node : domInfo.node.parentElement;
    if (targetEl) {
      const reduced = document.documentElement.dataset.motion === "reduced";
      targetEl.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    }
  } catch {
    // 编辑器刚销毁或选区映射异常时安静忽略
  }
}

interface TypesetFindPluginState {
  query: string;
  caseSensitive: boolean;
  matches: TextMatchRange[];
  activeIndex: number;
}

type TypesetFindMeta =
  | { type: "setQuery"; query: string; caseSensitive: boolean; cursorPos: number }
  | { type: "setActiveIndex"; activeIndex: number };

const findHighlightPluginKey = new PluginKey<TypesetFindPluginState>("arolia-find-highlight");

function collectDocMatches(
  doc: ProseMirrorNode,
  query: string,
  caseSensitive: boolean
): TextMatchRange[] {
  if (!query) {
    return [];
  }
  const results: TextMatchRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) {
      return true;
    }
    const chars: string[] = [];
    const posMap: number[] = [];
    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        for (let k = 0; k < child.text.length; k += 1) {
          chars.push(child.text[k]);
          posMap.push(pos + 1 + offset + k);
        }
      } else {
        // 用占位符隔开内联原子节点（如图片、硬换行），避免跨节点误拼匹配
        chars.push("\ufffc");
        posMap.push(-1);
      }
    });
    if (chars.length === 0) {
      return false;
    }
    const localRanges = findStringRanges(chars.join(""), query, caseSensitive);
    for (const range of localRanges) {
      let valid = true;
      for (let idx = range.from; idx < range.to; idx += 1) {
        if (posMap[idx] < 0) {
          valid = false;
          break;
        }
      }
      if (valid && range.to > range.from) {
        results.push({
          from: posMap[range.from],
          to: posMap[range.to - 1] + 1,
        });
      }
    }
    return false;
  });
  return results;
}

function createFindHighlightPlugin(
  onSummaryChangeRef: MutableRefObject<((summary: FindMatchSummary) => void) | undefined>
) {
  let prevTotal = -1;
  let prevActive = -2;
  const emitSummary = (state: TypesetFindPluginState) => {
    if (state.matches.length !== prevTotal || state.activeIndex !== prevActive) {
      prevTotal = state.matches.length;
      prevActive = state.activeIndex;
      onSummaryChangeRef.current?.({
        total: state.matches.length,
        activeIndex: state.activeIndex,
      });
    }
  };

  return new Plugin<TypesetFindPluginState>({
    key: findHighlightPluginKey,
    state: {
      init: () => ({
        query: "",
        caseSensitive: false,
        matches: [],
        activeIndex: -1,
      }),
      apply: (tr, prev, _oldState, newState) => {
        const meta = tr.getMeta(findHighlightPluginKey) as TypesetFindMeta | undefined;
        let nextState = prev;

        if (meta?.type === "setQuery") {
          const matches = collectDocMatches(newState.doc, meta.query, meta.caseSensitive);
          let activeIndex = -1;
          if (matches.length > 0) {
            const forwardIdx = matches.findIndex((item) => item.from >= meta.cursorPos);
            activeIndex = forwardIdx >= 0 ? forwardIdx : 0;
          }
          nextState = {
            query: meta.query,
            caseSensitive: meta.caseSensitive,
            matches,
            activeIndex,
          };
        } else if (meta?.type === "setActiveIndex") {
          const clamped =
            prev.matches.length === 0
              ? -1
              : ((meta.activeIndex % prev.matches.length) + prev.matches.length) %
                prev.matches.length;
          nextState = {
            ...prev,
            activeIndex: clamped,
          };
        } else if (tr.docChanged && prev.query) {
          const matches = collectDocMatches(newState.doc, prev.query, prev.caseSensitive);
          let activeIndex = -1;
          if (matches.length > 0) {
            const base = prev.activeIndex >= 0 ? prev.activeIndex : 0;
            activeIndex = Math.min(base, matches.length - 1);
          }
          nextState = {
            ...prev,
            matches,
            activeIndex,
          };
        }

        emitSummary(nextState);
        return nextState;
      },
    },
    props: {
      decorations: (state) => {
        const pluginState = findHighlightPluginKey.getState(state);
        if (!pluginState || pluginState.matches.length === 0) {
          return DecorationSet.empty;
        }
        const decorations = pluginState.matches.map((match, idx) =>
          Decoration.inline(match.from, match.to, {
            class:
              idx === pluginState.activeIndex
                ? "arolia-find-match arolia-find-match-active"
                : "arolia-find-match",
          })
        );
        return DecorationSet.create(state.doc, decorations);
      },
    },
  });
}

export function TypesetEditor({
  initialContent,
  initialScrollRatio = 0,
  isActive = true,
  scrollToHeading,
  autoFocus = false,
  readOnly = false,
  isWelcomeLayout = false,
  linkOpenMode,
  documentPath,
  messages,
  findQuery,
  findHandleRef,
  onFindSummaryChange,
  onActiveHeadingChange,
  onOpenLocalPath,
  onScrollChange,
  onScrollRatioChange,
  onChange,
}: TypesetEditorProps) {
  // ---------------------------------------------------------------------------------------------
  // 引用、Frontmatter 状态与回调同步
  // ---------------------------------------------------------------------------------------------
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const frontmatterBoxRef = useRef<HTMLDivElement | null>(null);
  const frontmatterInputRef = useRef<HTMLTextAreaElement | null>(null);
  const caretRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);
  const editorRef = useRef<Editor | null>(null);
  const lastCmdOpenAtRef = useRef(0);
  const tooltipTimerRef = useRef<number | null>(null);
  const tooltipTargetRef = useRef<HTMLElement | null>(null);
  const restoredInitialScrollRef = useRef(!(initialScrollRatio > 0));
  const lastKnownScrollTopRef = useRef(0);
  const syncScrollRef = useRef<(() => void) | null>(null);
  const initialPartsRef = useRef<ReturnType<typeof splitFrontmatter> | null>(null);
  if (initialPartsRef.current === null) {
    initialPartsRef.current = splitFrontmatter(initialContent);
  }
  const frontmatterRef = useRef<FrontmatterJoinState>({
    hasFrontmatter: initialPartsRef.current.hasFrontmatter,
    originalRawPrefix: initialPartsRef.current.rawPrefix,
    yamlBody: initialPartsRef.current.yamlBody,
    eol: initialPartsRef.current.eol,
    trailingBreak: initialPartsRef.current.trailingBreak,
    edited: false,
  });
  const latestBodyRef = useRef(initialPartsRef.current.body);
  const [frontmatterText, setFrontmatterText] = useState(
    () => initialPartsRef.current?.yamlBody ?? ""
  );
  const [isEmpty, setIsEmpty] = useState(
    () => (initialPartsRef.current?.body ?? initialContent).trim().length === 0
  );
  const [editorTooltip, setEditorTooltip] = useState<EditorTooltipState | null>(null);

  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onScrollChangeRef = useRef(onScrollChange);
  onScrollChangeRef.current = onScrollChange;
  const onScrollRatioChangeRef = useRef(onScrollRatioChange);
  onScrollRatioChangeRef.current = onScrollRatioChange;
  const onActiveHeadingChangeRef = useRef(onActiveHeadingChange);
  onActiveHeadingChangeRef.current = onActiveHeadingChange;
  const onFindSummaryChangeRef = useRef(onFindSummaryChange);
  onFindSummaryChangeRef.current = onFindSummaryChange;
  const findQueryRef = useRef<FindQueryState>(
    findQuery ?? { query: "", caseSensitive: false }
  );
  findQueryRef.current = findQuery ?? { query: "", caseSensitive: false };
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const linkContextRef = useRef<LinkContext>({
    documentPath,
    linkOpenMode,
    readOnly,
    onOpenLocalPath,
  });
  linkContextRef.current = { documentPath, linkOpenMode, readOnly, onOpenLocalPath };

  // ---------------------------------------------------------------------------------------------
  // Milkdown 编辑器实例初始化与销毁
  // ---------------------------------------------------------------------------------------------
  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    let cancelled = false;
    let restoreRafId = 0;
    let editorInstance: Editor | undefined;

    Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, host);
        ctx.set(defaultValueCtx, latestBodyRef.current);
        ctx.set(listenerConfigCtx, { debounce: LISTENER_DEBOUNCE_MS });
        ctx.update(remarkStringifyOptionsCtx, (prev) => ({
          ...prev,
          handlers: {
            ...prev.handlers,
            // Shift+Enter 硬换行走标准 Markdown 行尾两空格，保持源码干净且通用；
            // 若处于表格或 Setext 标题等单行受限结构内，则保留单空格回退守卫。
            break: (_node, _parent, state, info) => {
              for (const pattern of state.unsafe) {
                if (
                  pattern.character === "\n" &&
                  !pattern.before &&
                  !pattern.after &&
                  isConstructMatch(state.stack, pattern.inConstruct, true) &&
                  !isConstructMatch(state.stack, pattern.notInConstruct, false)
                ) {
                  return /[\t ]/.test(info.before) ? "" : " ";
                }
              }
              return "  \n";
            },
          },
        }));
        const codeBlockEntry: [string, NodeViewConstructor] = [
          "code_block",
          createCodeBlockNodeView(() => messagesRef.current),
        ];
        const htmlEntry: [string, NodeViewConstructor] = [
          "html",
          createHtmlNodeView(() => linkContextRef.current),
        ];
        const imageEntry: [string, NodeViewConstructor] = [
          "image",
          createImageNodeView(() => linkContextRef.current),
        ];
        ctx.update(nodeViewCtx, (views) => [...views, codeBlockEntry, htmlEntry, imageEntry]);
        ctx.update(prosePluginsCtx, (plugins) => [
          ...plugins,
          new Plugin({
            props: {
              editable: () => !readOnlyRef.current,
            },
          }),
          createShortColumnPlugin(),
          createCodeHighlightPlugin(),
          createFindHighlightPlugin(onFindSummaryChangeRef),
          createCaretPlugin({
            caret: () => caretRef.current,
            stage: () => stageRef.current,
            isComposing: () => composingRef.current,
            setComposing: (value) => {
              composingRef.current = value;
              if (hostRef.current) {
                hostRef.current.dataset.composing = value ? "true" : "false";
              }
            },
          }),
        ]);
        ctx.get(listenerCtx).markdownUpdated((_, markdown, prevMarkdown) => {
          if (readOnlyRef.current) {
            return;
          }
          if (markdown !== prevMarkdown) {
            latestBodyRef.current = markdown;
            setIsEmpty(markdown.trim().length === 0);
            onChangeRef.current(joinFrontmatter(frontmatterRef.current, markdown));
          }
        });
      })
      .use(cleanCommonmark)
      .use(gfm)
      .use(taskCheckboxPlugin)
      .use(history)
      .use(listener)
      .use(clipboard)
      .use(indent)
      .use(trailing)
      .create()
      .then((editor) => {
        if (cancelled) {
          void editor.destroy();
          return;
        }
        editorInstance = editor;
        editorRef.current = editor;
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          if (autoFocus && !readOnlyRef.current) {
            view.focus();
          }
          const initialFind = findQueryRef.current;
          if (initialFind.query) {
            const tr = view.state.tr.setMeta(findHighlightPluginKey, {
              type: "setQuery",
              query: initialFind.query,
              caseSensitive: initialFind.caseSensitive,
              cursorPos: view.state.selection.from,
            } satisfies TypesetFindMeta);
            view.dispatch(tr);
          } else {
            onFindSummaryChangeRef.current?.({ total: 0, activeIndex: -1 });
          }
        });
        if (initialScrollRatio > 0 && isActiveRef.current) {
          restoreRafId = window.requestAnimationFrame(() => {
            restoreRafId = 0;
            const viewport = viewportRef.current;
            if (!viewport) {
              restoredInitialScrollRef.current = true;
              return;
            }
            const maxScroll = viewport.scrollHeight - viewport.clientHeight;
            if (maxScroll > 1) {
              const targetTop = Math.round(maxScroll * Math.min(1, initialScrollRatio));
              viewport.scrollTop = targetTop;
              lastKnownScrollTopRef.current = targetTop;
            }
            restoredInitialScrollRef.current = true;
            viewport.dispatchEvent(new Event("scroll"));
          });
        }
      })
      .catch((err) => {
        console.error("Failed to initialize Milkdown editor:", err);
      });

    return () => {
      cancelled = true;
      if (restoreRafId !== 0) {
        window.cancelAnimationFrame(restoreRafId);
      }
      if (findHandleRef) {
        findHandleRef.current = null;
      }
      editorRef.current = null;
      if (tooltipTimerRef.current !== null) {
        window.clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = null;
      }
      if (editorInstance) {
        if (!readOnlyRef.current) {
          try {
            editorInstance.action((ctx) => ctx.get(listenerCtx).flush());
          } catch {
            // 编辑器尚未就绪时安全跳过 flush
          }
        }
        void editorInstance.destroy();
      }
    };
    // initialContent 仅在组件按标签与语言 key 挂载时传入，避免输入时重造编辑器丢失光标
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------------------------------------------------------------------------------------------
  // 滚动位置、大纲高亮与多标签保活切换
  // ---------------------------------------------------------------------------------------------
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }

    let rafId = 0;
    const syncScroll = () => {
      rafId = 0;
      if (!isActiveRef.current) {
        return;
      }
      lastKnownScrollTopRef.current = viewport.scrollTop;
      onScrollChangeRef.current(viewport.scrollTop > 4);
      if (restoredInitialScrollRef.current) {
        const maxScroll = viewport.scrollHeight - viewport.clientHeight;
        const ratio = maxScroll > 1 ? Math.max(0, Math.min(1, viewport.scrollTop / maxScroll)) : 0;
        onScrollRatioChangeRef.current?.(ratio);
      }

      const host = hostRef.current;
      if (!host) {
        return;
      }
      const headings = queryMarkdownHeadings(host);
      if (headings.length === 0) {
        onActiveHeadingChangeRef.current(null);
        return;
      }
      const threshold = viewport.getBoundingClientRect().top + 56;
      let activeIndex = 0;
      for (let i = 0; i < headings.length; i += 1) {
        if (headings[i].getBoundingClientRect().top <= threshold) {
          activeIndex = i;
        } else {
          break;
        }
      }
      onActiveHeadingChangeRef.current(activeIndex);
    };
    syncScrollRef.current = syncScroll;

    const handleScroll = () => {
      if (tooltipTimerRef.current !== null) {
        window.clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = null;
      }
      tooltipTargetRef.current = null;
      setEditorTooltip(null);
      if (rafId === 0) {
        rafId = window.requestAnimationFrame(syncScroll);
      }
    };

    syncScroll();
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      syncScrollRef.current = null;
      viewport.removeEventListener("scroll", handleScroll);
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

  // 多标签保活切换：失焦隐藏 tooltip/光标，回切时恢复滚动定位并同步大纲高亮与匹配计数
  useEffect(() => {
    if (!isActive) {
      if (tooltipTimerRef.current !== null) {
        window.clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = null;
      }
      tooltipTargetRef.current = null;
      setEditorTooltip(null);
      if (caretRef.current) {
        caretRef.current.dataset.visible = "false";
      }
      // 保活隐藏时主动失焦，避免隐藏的编辑器继续接收 ⌘Z 等键盘命令
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLElement &&
        (hostRef.current?.contains(activeEl) || frontmatterBoxRef.current?.contains(activeEl))
      ) {
        activeEl.blur();
      }
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      const viewport = viewportRef.current;
      if (viewport) {
        if (!restoredInitialScrollRef.current && initialScrollRatio > 0) {
          const maxScroll = viewport.scrollHeight - viewport.clientHeight;
          if (maxScroll > 1) {
            const targetTop = Math.round(maxScroll * Math.min(1, initialScrollRatio));
            viewport.scrollTop = targetTop;
            lastKnownScrollTopRef.current = targetTop;
          }
          restoredInitialScrollRef.current = true;
        } else if (
          lastKnownScrollTopRef.current > 0 &&
          viewport.scrollTop !== lastKnownScrollTopRef.current
        ) {
          viewport.scrollTop = lastKnownScrollTopRef.current;
        }
      }
      syncScrollRef.current?.();
      const editor = editorRef.current;
      const query = findQueryRef.current.query;
      if (editor && query) {
        try {
          editor.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            const pluginState = findHighlightPluginKey.getState(view.state);
            if (pluginState) {
              onFindSummaryChangeRef.current?.({
                total: pluginState.matches.length,
                activeIndex: pluginState.activeIndex,
              });
            }
          });
        } catch {
          // 编辑器尚未就绪时跳过
        }
      }
    });
    return () => window.cancelAnimationFrame(rafId);
    // initialScrollRatio 仅作为未完成首次恢复的标签切入时的兜底初值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);

  // 响应大纲点击跳转
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !scrollToHeading) {
      return;
    }
    const headings = queryMarkdownHeadings(host);
    const target = headings[scrollToHeading.headingIndex];
    if (target) {
      const reduced = document.documentElement.dataset.motion === "reduced";
      target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
    }
  }, [scrollToHeading]);

  // ---------------------------------------------------------------------------------------------
  // 跨模式查找高亮与外部操作句柄
  // ---------------------------------------------------------------------------------------------
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) {
      return;
    }
    const query = findQuery?.query ?? "";
    const caseSensitive = Boolean(findQuery?.caseSensitive);
    try {
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const tr = view.state.tr.setMeta(findHighlightPluginKey, {
          type: "setQuery",
          query,
          caseSensitive,
          cursorPos: view.state.selection.from,
        } satisfies TypesetFindMeta);
        view.dispatch(tr);
        const pluginState = findHighlightPluginKey.getState(view.state);
        if (pluginState && pluginState.activeIndex >= 0) {
          const activeMatch = pluginState.matches[pluginState.activeIndex];
          if (activeMatch) {
            scrollProseMatchIntoView(view, activeMatch);
          }
        }
      });
    } catch {
      // 编辑器尚在挂载或已卸载时跳过
    }
  }, [findQuery?.query, findQuery?.caseSensitive]);

  useEffect(() => {
    if (!findHandleRef) {
      return;
    }
    const stepMatch = (delta: number) => {
      const editor = editorRef.current;
      if (!editor) {
        return;
      }
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const current = findHighlightPluginKey.getState(view.state);
        if (!current || current.matches.length === 0) {
          return;
        }
        const total = current.matches.length;
        const base = current.activeIndex >= 0 ? current.activeIndex : 0;
        const nextIndex = (((base + delta) % total) + total) % total;
        view.dispatch(
          view.state.tr.setMeta(findHighlightPluginKey, {
            type: "setActiveIndex",
            activeIndex: nextIndex,
          } satisfies TypesetFindMeta)
        );
        const match = current.matches[nextIndex];
        if (match) {
          scrollProseMatchIntoView(view, match);
        }
      });
    };

    const handle: EditorFindHandle = {
      findNext: () => stepMatch(1),
      findPrev: () => stepMatch(-1),
      replaceCurrent: (replacement: string) => {
        const editor = editorRef.current;
        if (!editor || readOnlyRef.current) {
          return;
        }
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          const current = findHighlightPluginKey.getState(view.state);
          if (!current || current.matches.length === 0 || current.activeIndex < 0) {
            return;
          }
          const match = current.matches[current.activeIndex];
          if (!match) {
            return;
          }
          const tr = view.state.tr.insertText(replacement, match.from, match.to);
          view.dispatch(tr);
          const updated = findHighlightPluginKey.getState(view.state);
          if (updated && updated.activeIndex >= 0) {
            const nextMatch = updated.matches[updated.activeIndex];
            if (nextMatch) {
              scrollProseMatchIntoView(view, nextMatch);
            }
          }
        });
      },
      replaceAll: (replacement: string) => {
        const editor = editorRef.current;
        if (!editor || readOnlyRef.current) {
          return;
        }
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          const current = findHighlightPluginKey.getState(view.state);
          if (!current || current.matches.length === 0) {
            return;
          }
          const tr = view.state.tr;
          // 从后往前批量写入同一事务，保证偏移不漂移且一次 ⌘Z 即可整体撤销
          for (let i = current.matches.length - 1; i >= 0; i -= 1) {
            const match = current.matches[i];
            tr.insertText(replacement, match.from, match.to);
          }
          view.dispatch(tr);
        });
      },
      getSelectedText: () => {
        const editor = editorRef.current;
        if (!editor) {
          return "";
        }
        let selected = "";
        try {
          editor.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            const { from, to, empty } = view.state.selection;
            if (!empty) {
              selected = view.state.doc.textBetween(from, to, "\n");
            }
          });
        } catch {
          return "";
        }
        return selected;
      },
      focusEditor: () => {
        const editor = editorRef.current;
        if (!editor) {
          return;
        }
        try {
          editor.action((ctx) => {
            ctx.get(editorViewCtx).focus();
          });
        } catch {
          // 编辑器尚未就绪时跳过聚焦
        }
      },
    };
    findHandleRef.current = handle;
    return () => {
      if (findHandleRef.current === handle) {
        findHandleRef.current = null;
      }
    };
  }, [findHandleRef]);

  // 切换界面语言时不销毁重建编辑器，原位刷新代码块顶栏的多语言标签与提示文字
  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }
    host
      .querySelectorAll<HTMLElement>(
        '.arolia-codeblock-lang[data-plain="true"] .arolia-codeblock-lang-text'
      )
      .forEach((el) => {
        el.textContent = messages.plainTextLanguage;
      });
    host.querySelectorAll<HTMLButtonElement>('.arolia-codeblock-btn[data-role="wrap"]').forEach((btn) => {
      btn.dataset.tooltip = messages.toggleWrapTooltip;
      btn.setAttribute("aria-label", messages.toggleWrapTooltip);
    });
    host.querySelectorAll<HTMLButtonElement>('.arolia-codeblock-btn[data-role="copy"]').forEach((btn) => {
      const label = btn.querySelector("span");
      if (label) {
        label.textContent = btn.dataset.copied === "true" ? messages.copiedCode : messages.copyCode;
      }
    });
  }, [messages]);

  // ---------------------------------------------------------------------------------------------
  // 交互事件：画布聚焦、链接捕获、悬停提示与 Frontmatter
  // ---------------------------------------------------------------------------------------------
  const handleViewportMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (readOnly) {
      return;
    }
    const viewport = viewportRef.current;
    const host = hostRef.current;
    if (!viewport || !host) {
      return;
    }
    // 点击画布空白区域（排除滚动条与 ProseMirror 自身）时直接聚焦编辑区
    const inScrollbar = event.clientX >= viewport.getBoundingClientRect().left + viewport.clientWidth;
    if (inScrollbar) {
      return;
    }
    if (
      event.target instanceof Node &&
      (host.contains(event.target) || frontmatterBoxRef.current?.contains(event.target))
    ) {
      return;
    }
    event.preventDefault();
    editorRef.current?.action((ctx) => ctx.get(editorViewCtx).focus());
  };

  const clearEditorTooltip = () => {
    if (tooltipTimerRef.current !== null) {
      window.clearTimeout(tooltipTimerRef.current);
      tooltipTimerRef.current = null;
    }
    tooltipTargetRef.current = null;
    setEditorTooltip(null);
  };

  /**
   * 在 macOS 上，ProseMirror 会把 `⌘ + mousedown` 视为选中整段节点，
   * 因此必须在 `mousedown` 捕获阶段先一步拦截 `⌘ / Ctrl + 点击` 链接并打开。
   */
  const handleHostMouseDownCapture = (event: MouseEvent<HTMLDivElement>) => {
    clearEditorTooltip();
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey)) {
      return;
    }
    const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]");
    if (!anchor || anchor.closest(".arolia-html-node")) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    lastCmdOpenAtRef.current = performance.now();
    void openLink(anchor.getAttribute("href") ?? "", linkContextRef.current);
  };

  const handleHostClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]");
    if (!anchor || anchor.closest(".arolia-html-node")) {
      return;
    }
    const ctx = linkContextRef.current;
    // 若刚才已在 `mousedown` 触发 `⌘ + 点击` 打开，拦截后续 click 避免重复打开或选段
    if (event.metaKey || event.ctrlKey || performance.now() - lastCmdOpenAtRef.current < 300) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!ctx.readOnly && ctx.linkOpenMode !== "click") {
      return;
    }
    // 直接点击模式下，拖拽框选文字时不触发跳转
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void openLink(anchor.getAttribute("href") ?? "", ctx);
  };

  /**
   * 只读检测链接与工具按钮悬停，经全应用统一的 500ms 延迟后用共享 Portal 气泡展示，
   * 绝不向 `.ProseMirror` 内部节点写回属性。
   */
  const handleHostMouseMove = (event: MouseEvent<HTMLDivElement>) => {
    const rawTarget = event.target as HTMLElement | null;
    const tooltipTarget = rawTarget?.closest?.("[data-tooltip]") as HTMLElement | null;
    const anchor = rawTarget?.closest?.("a[href]") as HTMLElement | null;

    let targetEl: HTMLElement | null = null;
    let text = "";
    let preferredSide: TooltipSide = "top";

    if (tooltipTarget) {
      targetEl = tooltipTarget;
      text = tooltipTarget.dataset.tooltip ?? "";
      preferredSide = "top";
    } else if (anchor) {
      targetEl = anchor;
      text =
        readOnly || linkOpenMode === "click"
          ? messages.linkHintClick
          : messages.linkHintCmdClick;
      preferredSide = "top";
    }

    if (!targetEl || !text) {
      if (tooltipTargetRef.current !== null || editorTooltip !== null) {
        clearEditorTooltip();
      }
      return;
    }

    if (tooltipTargetRef.current === targetEl) {
      return;
    }

    clearEditorTooltip();
    tooltipTargetRef.current = targetEl;
    const capturedEl = targetEl;
    const capturedText = text;
    tooltipTimerRef.current = window.setTimeout(() => {
      tooltipTimerRef.current = null;
      if (tooltipTargetRef.current !== capturedEl || !capturedEl.isConnected) {
        return;
      }
      const anchorBox = computeTooltipAnchor(capturedEl.getBoundingClientRect(), preferredSide);
      setEditorTooltip({
        text: capturedText,
        centerX: anchorBox.centerX,
        topY: anchorBox.topY,
        bottomY: anchorBox.bottomY,
        place: anchorBox.place,
      });
    }, TOOLTIP_SHOW_DELAY_MS);
  };

  // 自动撑开 YAML Frontmatter 编辑框高度，确保元数据头始终完整显示不被裁切
  useEffect(() => {
    const el = frontmatterInputRef.current;
    if (!el) {
      return;
    }
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [frontmatterText, isActive]);

  const handleFrontmatterChange = (nextYaml: string) => {
    frontmatterRef.current = {
      ...frontmatterRef.current,
      yamlBody: nextYaml,
      edited: true,
    };
    setFrontmatterText(nextYaml);
    onChangeRef.current(joinFrontmatter(frontmatterRef.current, latestBodyRef.current));
  };

  return (
    <div
      ref={viewportRef}
      className="arolia-scroll-viewport"
      onMouseDown={handleViewportMouseDown}
    >
      <div ref={stageRef} className="arolia-typeset-stage" data-welcome={isWelcomeLayout}>
        {frontmatterRef.current.hasFrontmatter && (
          <div ref={frontmatterBoxRef} className="arolia-frontmatter">
            <div className="arolia-frontmatter-label">YAML</div>
            <textarea
              ref={frontmatterInputRef}
              className="arolia-frontmatter-input"
              value={frontmatterText}
              readOnly={readOnly}
              spellCheck={false}
              rows={1}
              aria-label="YAML Frontmatter"
              onChange={(event) => handleFrontmatterChange(event.target.value)}
            />
          </div>
        )}
        <div
          ref={hostRef}
          className="arolia-typeset-host"
          data-empty={!readOnly && isEmpty}
          data-readonly={readOnly}
          data-placeholder={messages.editorPlaceholder}
          onMouseDownCapture={handleHostMouseDownCapture}
          onClickCapture={handleHostClickCapture}
          onMouseMove={handleHostMouseMove}
          onMouseLeave={clearEditorTooltip}
        />
        {editorTooltip && (
          <TooltipBubble
            text={editorTooltip.text}
            centerX={editorTooltip.centerX}
            topY={editorTooltip.topY}
            bottomY={editorTooltip.bottomY}
            place={editorTooltip.place}
          />
        )}
        <div ref={caretRef} className="arolia-custom-caret" aria-hidden="true" />
      </div>
    </div>
  );
}

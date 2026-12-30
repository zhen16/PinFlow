// ===============================================================================================
// 代码块语法高亮引擎 (editor/codeHighlight)
// ===============================================================================================
// 职责：基于已内置的 `@codemirror/language-data` 与 `@lezer/highlight`，为排版模式（ProseMirror）
//       和源码模式（CodeMirror 6）提供统一的语言识别、按需异步加载与高亮词法映射。
// 边界：不持有主题色值，仅输出语义 CSS 类名（`.hl-*`），具体颜色由 `tokens.css` / `prose.css` 控制。

import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import type { Node as ProseMirrorNode } from "@milkdown/prose/model";
import { Plugin, PluginKey } from "@milkdown/prose/state";
import { Decoration, DecorationSet } from "@milkdown/prose/view";
import type { EditorView } from "@milkdown/prose/view";

/** 代码块顶栏语言徽章的规范化显示名（未列出的语言回退到用户输入原文）。 */
export const LANGUAGE_DISPLAY_NAMES: Record<string, string> = {
  java: "Java",
  kt: "Kotlin",
  kotlin: "Kotlin",
  kts: "Kotlin",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  rs: "Rust",
  rust: "Rust",
  go: "Go",
  golang: "Go",
  py: "Python",
  python: "Python",
  c: "C",
  h: "C",
  cpp: "C++",
  "c++": "C++",
  cc: "C++",
  cxx: "C++",
  hpp: "C++",
  cs: "C#",
  csharp: "C#",
  "c#": "C#",
  php: "PHP",
  rb: "Ruby",
  ruby: "Ruby",
  swift: "Swift",
  dart: "Dart",
  groovy: "Groovy",
  scala: "Scala",
  md: "Markdown",
  markdown: "Markdown",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  shell: "Shell",
  powershell: "PowerShell",
  ps1: "PowerShell",
  json: "JSON",
  jsonc: "JSON",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  xml: "XML",
  svg: "XML",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  vue: "Vue",
  sql: "SQL",
  mysql: "SQL",
  postgresql: "SQL",
  pgsql: "SQL",
  sqlite: "SQL",
  dockerfile: "Dockerfile",
  docker: "Dockerfile",
  properties: "Properties",
  ini: "INI",
  nginx: "Nginx",
  lua: "Lua",
  r: "R",
};

/** 常见 Markdown fenced-code 短别名到 CodeMirror language-data 标准名称的映射。 */
const LANGUAGE_ALIASES: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  py3: "python",
  python3: "python",
  rs: "rust",
  kt: "kotlin",
  kts: "kotlin",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  shellscript: "shell",
  yml: "yaml",
  cs: "csharp",
  "c#": "csharp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  h: "c",
  hpp: "cpp",
  golang: "go",
  md: "markdown",
  rb: "ruby",
  ps1: "powershell",
  pwsh: "powershell",
  docker: "dockerfile",
  conf: "properties",
  ini: "properties",
  env: "properties",
  mysql: "sql",
  pgsql: "sql",
  postgresql: "sql",
  sqlite: "sql",
  plsql: "sql",
  svg: "xml",
  htm: "html",
  jsonc: "json",
  objc: "objective-c",
};

const PLAIN_LANGUAGES = new Set(["", "text", "txt", "plaintext", "plain"]);

const descriptionCache = new Map<string, LanguageDescription | null>();
const loadingLanguages = new Set<string>();
const failedLanguages = new Set<string>();
const languageLoadedListeners = new Map<string, Set<() => void>>();

interface TokenSpan {
  from: number;
  to: number;
  className: string;
}

const MAX_TOKEN_CACHE_ENTRIES = 240;
const tokenSpanCache = new Map<string, TokenSpan[]>();

/** Lezer 词法标签到语义 CSS 类名的统一映射（排版模式消费）。 */
const proseCodeHighlighter = tagHighlighter([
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
    class: "hl-keyword",
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace, tags.standard(tags.typeName)],
    class: "hl-type",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.function(tags.definition(tags.variableName)),
      tags.function(tags.definition(tags.propertyName)),
    ],
    class: "hl-function",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.character, tags.attributeValue],
    class: "hl-string",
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
    class: "hl-number",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    class: "hl-comment",
  },
  {
    tag: [tags.annotation, tags.meta, tags.processingInstruction, tags.macroName],
    class: "hl-annotation",
  },
  {
    tag: [tags.propertyName, tags.attributeName],
    class: "hl-property",
  },
  {
    tag: [tags.tagName],
    class: "hl-tag",
  },
  {
    tag: [tags.regexp, tags.escape],
    class: "hl-regexp",
  },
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
    class: "hl-operator",
  },
]);

/** 从代码块 info string 中提取归一化后的主语言标识（例如 `java title="Demo"` -> `java`）。 */
function normalizeLanguageToken(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  const firstToken = raw.trim().split(/\s+/)[0] ?? "";
  return firstToken.toLowerCase();
}

/**
 * 将 Markdown 代码块语言标识解析为 `@codemirror/language-data` 的 `LanguageDescription`。
 * 同时复用于排版模式（ProseMirror）与源码模式（CodeMirror 6 `markdown({ codeLanguages })`）。
 */
export function resolveCodeLanguage(raw: unknown): LanguageDescription | null {
  const token = normalizeLanguageToken(raw);
  if (PLAIN_LANGUAGES.has(token)) {
    return null;
  }
  if (descriptionCache.has(token)) {
    return descriptionCache.get(token) ?? null;
  }

  const mapped = LANGUAGE_ALIASES[token] ?? token;
  const resolved =
    LanguageDescription.matchLanguageName(languages, mapped, true) ??
    (mapped !== token ? LanguageDescription.matchLanguageName(languages, token, true) : null) ??
    LanguageDescription.matchFilename(languages, `file.${token}`) ??
    null;

  descriptionCache.set(token, resolved);
  return resolved;
}

function getTokenSpans(desc: LanguageDescription, code: string): TokenSpan[] {
  if (!code || !desc.support) {
    return [];
  }
  const cacheKey = `${desc.name}\0${code}`;
  const cached = tokenSpanCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const spans: TokenSpan[] = [];
  try {
    const tree = desc.support.language.parser.parse(code);
    highlightTree(tree, proseCodeHighlighter, (from, to, classes) => {
      if (to > from && classes) {
        spans.push({ from, to, className: classes });
      }
    });
  } catch {
    return [];
  }

  if (tokenSpanCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    const oldestKey = tokenSpanCache.keys().next().value;
    if (oldestKey !== undefined) {
      tokenSpanCache.delete(oldestKey);
    }
  }
  tokenSpanCache.set(cacheKey, spans);
  return spans;
}

interface BuildResult {
  decorations: DecorationSet;
  missing: LanguageDescription[];
}

function buildCodeDecorations(doc: ProseMirrorNode): BuildResult {
  const decorations: Decoration[] = [];
  const missingMap = new Map<string, LanguageDescription>();

  doc.descendants((node, pos) => {
    if (node.type.name !== "code_block") {
      return;
    }
    const text = node.textContent;
    if (!text) {
      return false;
    }
    const desc = resolveCodeLanguage(node.attrs.language);
    if (!desc) {
      return false;
    }
    if (!desc.support) {
      if (!failedLanguages.has(desc.name)) {
        missingMap.set(desc.name, desc);
      }
      return false;
    }

    const basePos = pos + 1;
    const spans = getTokenSpans(desc, text);
    for (const span of spans) {
      decorations.push(
        Decoration.inline(basePos + span.from, basePos + span.to, {
          class: span.className,
        })
      );
    }
    return false;
  });

  return {
    decorations:
      decorations.length > 0 ? DecorationSet.create(doc, decorations) : DecorationSet.empty,
    missing: Array.from(missingMap.values()),
  };
}

const codeHighlightPluginKey = new PluginKey<BuildResult>("arolia-code-highlight");

/**
 * ProseMirror 代码块语法高亮插件：
 * 1. 已加载语言同步产出 `Decoration.inline`；
 * 2. 尚未加载的语言按需异步 `desc.load()`，加载完成后无痕触发当前视图重绘，不产生文档脏状态。
 */
export function createCodeHighlightPlugin(): Plugin<BuildResult> {
  let activeView: EditorView | null = null;
  const subscribedLanguages = new Set<string>();

  const notifyLoaded = () => {
    const view = activeView;
    if (!view || view.isDestroyed) {
      return;
    }
    view.dispatch(view.state.tr.setMeta(codeHighlightPluginKey, { type: "langLoaded" }));
  };

  const ensureLoaded = (missing: readonly LanguageDescription[]) => {
    for (const desc of missing) {
      if (desc.support || failedLanguages.has(desc.name)) {
        continue;
      }
      let listeners = languageLoadedListeners.get(desc.name);
      if (!listeners) {
        listeners = new Set();
        languageLoadedListeners.set(desc.name, listeners);
      }
      listeners.add(notifyLoaded);
      subscribedLanguages.add(desc.name);

      if (loadingLanguages.has(desc.name)) {
        continue;
      }
      loadingLanguages.add(desc.name);
      void desc
        .load()
        .then(() => {
          loadingLanguages.delete(desc.name);
          const pending = languageLoadedListeners.get(desc.name);
          languageLoadedListeners.delete(desc.name);
          if (pending) {
            for (const fn of pending) {
              fn();
            }
          }
        })
        .catch(() => {
          loadingLanguages.delete(desc.name);
          failedLanguages.add(desc.name);
          languageLoadedListeners.delete(desc.name);
        });
    }
  };

  return new Plugin<BuildResult>({
    key: codeHighlightPluginKey,
    state: {
      init(_config, instance) {
        return buildCodeDecorations(instance.doc);
      },
      apply(tr, prev, _oldState, newState) {
        const meta = tr.getMeta(codeHighlightPluginKey) as { type?: string } | undefined;
        if (!tr.docChanged && meta?.type !== "langLoaded") {
          return prev;
        }
        const next = buildCodeDecorations(newState.doc);
        if (next.missing.length > 0 && activeView) {
          ensureLoaded(next.missing);
        }
        return next;
      },
    },
    view(editorView) {
      activeView = editorView;
      const initial = codeHighlightPluginKey.getState(editorView.state);
      if (initial && initial.missing.length > 0) {
        ensureLoaded(initial.missing);
      }
      return {
        destroy() {
          for (const name of subscribedLanguages) {
            languageLoadedListeners.get(name)?.delete(notifyLoaded);
          }
          subscribedLanguages.clear();
          if (activeView === editorView) {
            activeView = null;
          }
        },
      };
    },
    props: {
      decorations(state) {
        return codeHighlightPluginKey.getState(state)?.decorations ?? DecorationSet.empty;
      },
    },
  });
}

// ===============================================================================================
// Markdown 语法与快捷键指南弹窗 (shell/GuideDialog)
// ===============================================================================================
// 职责：为大屏 Studio 与桌面小窗提供统一的 Markdown 常用语法与快捷键速查，支持点击代码片段一键复制。
// 边界：纯静态引导内容与本地复制反馈，不持有编辑器或文档状态；浅色/深色主题与动效完全继承 tokens.css。

import { useEffect, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { isMacOSPlatform } from "../bridge/platform";
import { getMotionDurationMs, useAnimatedPresence, type ResolvedMotion } from "../visual/motion";
import { SegmentedControl, type SegmentedOption } from "./SegmentedControl";

export interface GuideDialogProps {
  open: boolean;
  resolvedMotion: ResolvedMotion;
  compact?: boolean;
  onClose: () => void;
}

type GuideTab = "syntax" | "shortcuts";

interface SyntaxEntry {
  id: string;
  label: string;
  syntax: string;
  copyText?: string;
  note: string;
}

interface SyntaxGroup {
  title: string;
  items: SyntaxEntry[];
}

interface ShortcutEntry {
  label: string;
  combos: string[][];
  note?: string;
}

interface ShortcutGroup {
  title: string;
  items: ShortcutEntry[];
}

const GUIDE_TAB_OPTIONS: SegmentedOption<GuideTab>[] = [
  { value: "syntax", label: "Markdown 语法" },
  { value: "shortcuts", label: "快捷键" },
];

const SYNTAX_GROUPS: SyntaxGroup[] = [
  {
    title: "标题与文字样式",
    items: [
      {
        id: "heading",
        label: "标题（1~6 级）",
        syntax: "# 一级 / ## 二级 / ### 三级",
        copyText: "## 章节标题\n",
        note: "行首输入 # 加空格即时渲染",
      },
      {
        id: "bold",
        label: "加粗",
        syntax: "**加粗文字**",
        note: "两端双星号或按 Ctrl+B",
      },
      {
        id: "italic",
        label: "斜体",
        syntax: "*斜体文字*",
        note: "两端单星号或按 Ctrl+I",
      },
      {
        id: "strike",
        label: "删除线",
        syntax: "~~删除内容~~",
        note: "GFM 删除线语法",
      },
      {
        id: "inline-code",
        label: "行内代码",
        syntax: "`const x = 1`",
        note: "反引号包裹短代码或命令",
      },
    ],
  },
  {
    title: "代码块与纯文本流程图卡片",
    items: [
      {
        id: "codeblock-trigger",
        label: "排版模式快捷生成",
        syntax: "``` + 回车",
        copyText: "```text\n在此粘贴流程图或纯文本\n```",
        note: "新起一行敲三个反引号按回车，先生成卡片再粘贴",
      },
      {
        id: "codeblock-plain",
        label: "纯文本 / 流程图卡片",
        syntax: "```text\\n内容\\n```",
        copyText: "```text\n开始\n  │\n  ▼\n结束\n```",
        note: "等宽保留缩进与框线，带自动换行与复制按钮",
      },
      {
        id: "codeblock-lang",
        label: "带语言标识代码块",
        syntax: "```ts / ```java / ```sql",
        copyText: "```ts\nconsole.log('PinFlow');\n```",
        note: "顶栏显示规范语言徽章，支持多语言语法高亮与一键复制",
      },
    ],
  },
  {
    title: "列表与任务清单",
    items: [
      {
        id: "ul",
        label: "无序列表",
        syntax: "- 列表项",
        copyText: "- ",
        note: "减号加空格触发；列表内 Tab 缩进成子级",
      },
      {
        id: "ol",
        label: "有序列表",
        syntax: "1. 第一项",
        copyText: "1. ",
        note: "数字加点与空格自动编号",
      },
      {
        id: "task",
        label: "任务复选框",
        syntax: "- [ ] 待办 / - [x] 完成",
        copyText: "- [ ] ",
        note: "排版模式下可直接点击勾选切换状态",
      },
    ],
  },
  {
    title: "引用、表格、链接与文档头",
    items: [
      {
        id: "quote",
        label: "引用块",
        syntax: "> 引用内容",
        copyText: "> ",
        note: "大于号加空格触发左侧强调竖线",
      },
      {
        id: "hr",
        label: "分割线",
        syntax: "---",
        copyText: "---\n",
        note: "独立一行三个短横线后回车",
      },
      {
        id: "link",
        label: "链接 / 图片",
        syntax: "[标题](URL) / ![描述](路径)",
        copyText: "[链接文字](https://)",
        note: "排版模式默认按住 Ctrl 点击打开链接",
      },
      {
        id: "table",
        label: "GFM 表格",
        syntax: "| 列1 | 列2 |",
        copyText: "| 项目 | 说明 |\n| --- | --- |\n| 示例 | 内容 |\n",
        note: "标准竖线分隔表格，建议复制模板后编辑",
      },
      {
        id: "frontmatter",
        label: "YAML 文档头",
        syntax: "---\\ntitle: 笔记\\n---",
        copyText: "---\ntitle: 今日随记\ntags: []\n---\n",
        note: "置于文档首行，排版模式无损独立展示与编辑",
      },
    ],
  },
];

function buildShortcutGroups(isMac: boolean): ShortcutGroup[] {
  const mod = isMac ? "⌘" : "Ctrl";
  return [
    {
      title: "双窗通用编辑",
      items: [
        { label: "切换排版 / 源码视图", combos: [[mod, "/"]] },
        { label: "加粗 / 斜体", combos: [[mod, "B"], [mod, "I"]], note: "排版视图" },
        { label: "撤销 / 重做", combos: [[mod, "Z"], [mod, "Shift", "Z"]] },
        {
          label: "多级列表缩进 / 缩回",
          combos: [["Tab"], ["Shift", "Tab"]],
          note: "小窗另支持 Ctrl+Tab 缩回",
        },
        {
          label: "代码块横向滚动",
          combos: [["Shift", "滚轮"]],
          note: "排版视图超长代码；亦支持方向键跟随",
        },
        { label: "关闭当前弹窗或浮层", combos: [["Esc"]] },
      ],
    },
    {
      title: "大屏 Studio 文档与视图",
      items: [
        { label: "新建文档", combos: [[mod, "N"]] },
        { label: "打开本地文件", combos: [[mod, "O"]] },
        { label: "保存 / 另存为", combos: [[mod, "S"], [mod, "Shift", "S"]] },
        { label: "关闭当前标签页", combos: [[mod, "W"]] },
        { label: "展开 / 收起大纲", combos: [[mod, "\\"]] },
        { label: "打开设置", combos: [[mod, ","]] },
        { label: "退出应用", combos: [[mod, "Q"]] },
      ],
    },
    {
      title: "大屏查找与替换",
      items: [
        { label: "页内查找", combos: [[mod, "F"]] },
        { label: "查找并替换", combos: [isMac ? ["⌥", "⌘", "F"] : ["Ctrl", "H"]] },
        { label: "下一个 / 上一个匹配", combos: [[mod, "G"], [mod, "Shift", "G"]] },
      ],
    },
  ];
}

export function GuideDialog({
  open,
  resolvedMotion,
  compact = false,
  onClose,
}: GuideDialogProps) {
  const [activeTab, setActiveTab] = useState<GuideTab>("syntax");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const isMac = isMacOSPlatform();
  const shortcutGroups = buildShortcutGroups(isMac);

  const { mounted, closing } = useAnimatedPresence(
    open,
    getMotionDurationMs(resolvedMotion, "panel")
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open || closing) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [closing, onClose, open]);

  if (!mounted) {
    return null;
  }

  const handleCopySnippet = (id: string, text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedId(id);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedId(null);
          copyTimerRef.current = null;
        }, 1400);
      })
      .catch(() => {});
  };

  return (
    <div
      className="arolia-modal-backdrop"
      data-closing={closing || undefined}
      onClick={() => {
        if (!closing) {
          onClose();
        }
      }}
    >
      <div
        className={`arolia-modal arolia-guide-dialog${compact ? " is-compact" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="语法与快捷键指南"
        data-closing={closing || undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="arolia-guide-header">
          <div className="arolia-guide-header-left">
            <span className="arolia-guide-title">速查指南</span>
            <SegmentedControl
              options={GUIDE_TAB_OPTIONS}
              value={activeTab}
              compact
              ariaLabel="指南分区"
              onChange={setActiveTab}
            />
          </div>
          <button
            type="button"
            className="arolia-icon-btn"
            aria-label="关闭"
            onClick={() => {
              if (!closing) {
                onClose();
              }
            }}
          >
            <X size={14} strokeWidth={1.8} />
          </button>
        </div>

        <div className="arolia-modal-body arolia-guide-body">
          {activeTab === "syntax" ? (
            <>
              <div className="arolia-guide-tip">
                <strong>小贴士：</strong>
                从网页或 AI 复制代码块/流程图时，点复制通常不带首尾 <code>```</code>。在排版模式下新起一行敲{" "}
                <code>```</code> 再按回车生成卡片，直接粘贴即可完整保留排版；点击下方任意代码片段可一键复制模板。
              </div>

              {SYNTAX_GROUPS.map((group) => (
                <section key={group.title} className="arolia-guide-section">
                  <h3 className="arolia-guide-section-title">{group.title}</h3>
                  <div className="arolia-guide-list">
                    {group.items.map((item) => {
                      const isCopied = copiedId === item.id;
                      const snippet = item.copyText ?? item.syntax;
                      return (
                        <div key={item.id} className="arolia-guide-row">
                          <div className="arolia-guide-row-main">
                            <span className="arolia-guide-label">{item.label}</span>
                            <span className="arolia-guide-note">{item.note}</span>
                          </div>
                          <button
                            type="button"
                            className="arolia-guide-code-btn"
                            data-copied={isCopied || undefined}
                            title="点击复制语法模板"
                            onClick={() => handleCopySnippet(item.id, snippet)}
                          >
                            <code>{item.syntax}</code>
                            {isCopied ? (
                              <Check size={12} strokeWidth={2} />
                            ) : (
                              <Copy size={12} strokeWidth={1.7} />
                            )}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </>
          ) : (
            shortcutGroups.map((group) => (
              <section key={group.title} className="arolia-guide-section">
                <h3 className="arolia-guide-section-title">{group.title}</h3>
                <div className="arolia-guide-list">
                  {group.items.map((item) => (
                    <div key={item.label} className="arolia-guide-row">
                      <div className="arolia-guide-row-main">
                        <span className="arolia-guide-label">{item.label}</span>
                        {item.note && <span className="arolia-guide-note">{item.note}</span>}
                      </div>
                      <div className="arolia-guide-keys">
                        {item.combos.map((combo, cIdx) => (
                          <span key={cIdx} className="arolia-guide-combo">
                            {cIdx > 0 && <span className="arolia-guide-key-sep">/</span>}
                            {combo.map((key, kIdx) => (
                              <kbd key={`${key}-${kIdx}`} className="arolia-guide-kbd">
                                {key}
                              </kbd>
                            ))}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

# 变更日志

本文件记录 PinFlow 的重要变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [0.1.0] - 2026-12-29

基于 **Tauri 2 + Rust + React 19** 与开源项目 [Arolia](https://github.com/Ori-Vale/Arolia)（Apache-2.0）重构为同进程双窗口融合架构（早期 Python + PySide6 版本归档于标签 `v1-python`）。

### 新增
- **同进程双窗口架构**：默认常驻桌面小窗（`widget`），按需弹出 Arolia 大屏主窗（`main`）；关闭大屏仅隐藏不退出小窗，支持系统托盘菜单与跨窗实时状态/主题/文件同步。
- **Windows 原生层级与异 DPI 适配**：实现置顶悬浮与贴桌面底层双模式切换（`SetWindowSubclass` + `WS_EX_TOOLWINDOW`）、跨不同缩放比显示器几何钳制、四边四角自由缩放与 500ms 防抖持久化。
- **时段计划页**：支持 `HH:MM~HH:MM` 时段解析、Markdown/Tab 表格批量导入、进行中任务自动置顶与手动滚动静置 15 秒自动回归、按需显示「清除已完成」及卡片直达随记章节。
- **随时记双模编辑**：在小窗内嵌 Milkdown 7 排版与 CodeMirror 6 源码双模编辑，支持 `Ctrl+/` 切换、`Tab`/`Ctrl+Tab` 多级列表缩进、按任务建立唯一 `## 任务名` 章节与底部字数统计。
- **纯本地工作区**：统一管理 `workspace/plans/todos.json` 与 `workspace/notes/YYYY-MM-DD.md`（个人运行数据默认忽略不入库）。

### 优化与修复
- 统一小窗与大屏的视觉语义令牌与字体体系，重设计纯润中性深炭夜间配色与极细无箭头滚动条。
- 消除大屏「排版 ↔ 源码」在开/关行号与开/关大纲 4 种组合下的水平跳动与大纲让位覆盖问题，并清零自定义样式中的 `!important`。
- 解决无边框透明窗拖动/缩放频闪与大屏状态按钮未随隐藏状态同步的问题。

---

## 上游底座变更参考

本项目大屏编辑底座继承自 Arolia `1.0.0`（Apache-2.0），包含多标签页、Milkdown 所见即所得排版、CodeMirror 6 源码编辑、查找替换、浮动大纲、自动保存、外部修改差异对比、YAML Frontmatter 无损编辑等完整能力。

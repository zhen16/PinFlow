<h1 align="center">PinFlow</h1>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-838da8?style=flat-square" alt="Apache-2.0"></a>
  <img src="https://img.shields.io/badge/platform-Windows-5c9e82?style=flat-square" alt="Windows">
  <a href="https://tauri.app"><img src="https://img.shields.io/badge/built%20with-Tauri%202-24C8DB?style=flat-square" alt="Tauri 2"></a>
  <a href="https://www.rust-lang.org"><img src="https://img.shields.io/badge/built%20with-Rust-CE422B?style=flat-square" alt="Rust"></a>
</p>

<p align="center">
  简体中文 · <a href="./README.en.md">English</a>
</p>

**PinFlow** 是一款面向桌面端高密度学习与开发节奏的 **双窗口效率工具**：白天以极简无干扰的「置顶悬浮 / 贴桌面底层」小窗管理时段待办与实时 Markdown 随时记，晚上按需一键唤出大屏 Studio 深度整理文档；所有数据以纯本地 JSON 与标准 Markdown 落盘，天然兼容第三方同步与移动端阅读器。

![PinFlow 双窗口总览：大屏 Studio 排版视图与桌面悬浮计划小窗](assets/screenshots/hero-dual-window.png)

> **架构演进说明**：早期 Python + PySide6 原型版已归档至 Git 标签 `v1-python`。当前主干为 **Tauri 2 + Rust + React 19** 同进程双窗口融合版，大屏 Markdown 编辑器底座基于开源项目 [Ori-Vale/Arolia](https://github.com/Ori-Vale/Arolia)（Apache-2.0）构建。

***

## 核心特性

| 桌面小窗 · 时段计划（浅色纸白） | 桌面小窗 · 随时记（深炭夜间） |
| :---: | :---: |
| ![桌面小窗时段计划浅色视图](assets/screenshots/widget-plan-light.png) | ![桌面小窗随时记夜间视图](assets/screenshots/widget-notes-dark.png) |

### 1. 桌面双层小窗（置顶悬浮 / 贴桌面底层）
- **Win32 原生层级切换**：支持「置顶悬浮」与「贴桌面底层（不抢占焦点、随桌面驻留）」一键切换；集成系统托盘菜单与折叠收起。
- **多屏异 DPI 稳定体验**：跨不同缩放倍率显示器拖动自动钳制窗口尺寸，四边与四角自由缩放，窗口几何位置与大小后台防抖持久化。
- **低噪视觉与昼夜主题联动**：浅色纸白与纯润中性深炭夜间主题，顶栏一键切换并与大屏主窗实时双向同步。

### 2. 时段待办（计划页）
- **进行中自动聚焦**：解析 `HH:MM~HH:MM` 时间段并自动高亮当前任务；列表自动平滑滚顶定位进行中任务，手动浏览后静置 15 秒自动滑回。
- **批量导入**：支持直接粘贴 Markdown 表格或 Tab 分隔计划表，一键解析为当日时段任务。
- **任务直达随记章节**：悬停任意任务卡片即可一键在当天随记中创建或定位同名 `## 任务名` 章节，不再产生按分钟碎裂的重复标题。
- **轻量清理**：存在已完成条目时自动显示「清除已完成 (N)」。

### 3. Typora 风格实时 Markdown 随时记 + 按需大屏整理
- **双模无缝切换**：小窗内嵌 Milkdown 7（所见即所得排版）与 CodeMirror 6（源码编辑），支持 `Ctrl+/` 快捷切源码、`Tab` / `Ctrl+Tab`（或 `Shift+Tab`）多级列表缩进与缩回。
- **按需大屏 Studio**：默认常驻桌面小窗；点击顶栏「大屏」按钮（带在线状态绿点）或双击关联 `.md` 文件时按需弹出完整 Arolia 大屏编辑器，关闭大屏仅隐藏而不退出小窗。
- **双窗实时联动**：大屏保存后自动通知小窗热刷新，排版与源码切换在大屏（开/关行号 × 开/关大纲）与小窗下均保持 `0px` 对齐无跳动；大小屏右下角均内置 `?` **语法与快捷键速查指南**（支持点击代码胶囊一键复制模板）。

### 4. 纯本地文件工作区（零私有锁库）
工作区默认位于运行目录下的 `workspace/`（已在 `.gitignore` 中忽略，不会误提交个人数据）：

```text
workspace/
├── plans/
│   └── todos.json          # 当日时段待办、置顶模式与小窗几何状态
└── notes/
    └── YYYY-MM-DD.md       # 按天归档的标准 GFM Markdown 随记
```

纯文本目录结构便于配合 Syncthing、网盘或原生移动端 Markdown 阅读器直接读写同一份笔记。

***

## 常用快捷键

![大屏 Studio 源码视图与 Markdown 语法速查指南弹窗](assets/screenshots/studio-source-guide.png)

| 场景 | 快捷键 | 功能 |
| --- | --- | --- |
| 小窗 / 大屏编辑区 | `Ctrl+/` | 切换排版视图与源码视图 |
| 小窗随时记 | `Tab` / `Ctrl+Tab` | 多级列表缩进 / 缩回 |
| 大屏 Studio | `Ctrl+S` / `Ctrl+Shift+S` | 保存 / 另存为 |
| 大屏 Studio | `Ctrl+F` / `Ctrl+H` | 查找 / 替换 |
| 大屏 Studio | `Ctrl+\` | 展开或收起右侧大纲 |
| 大屏 Studio | `Ctrl+,` | 打开大屏设置 |

***

## 本地开发与构建

### 环境要求
- Node.js 20+
- Rust 工具链（`rustup` / `cargo`）与 MSVC C++ Build Tools（Windows）
- Windows 10/11（系统内置 WebView2）

### 启动开发模式

```powershell
npm install
npm run tauri dev
```

### 前端类型检查、构建与 Rust 单元测试

```powershell
npm run build
cd src-tauri
cargo test
```

### 构建安装包

```powershell
npm run tauri build
```

***

## 致谢与许可

- 本项目采用 [Apache-2.0 License](./LICENSE) 开源。
- 大屏 Markdown 阅读与编辑底座源自 [Ori-Vale/Arolia](https://github.com/Ori-Vale/Arolia)（Apache-2.0），保留完整版权与第三方开源组件说明，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

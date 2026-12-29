<h1 align="center">PinFlow</h1>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-838da8?style=flat-square" alt="Apache-2.0"></a>
  <img src="https://img.shields.io/badge/platform-Windows-5c9e82?style=flat-square" alt="Windows">
  <a href="https://tauri.app"><img src="https://img.shields.io/badge/built%20with-Tauri%202-24C8DB?style=flat-square" alt="Tauri 2"></a>
  <a href="https://www.rust-lang.org"><img src="https://img.shields.io/badge/built%20with-Rust-CE422B?style=flat-square" alt="Rust"></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · English
</p>

**PinFlow** is a dual-window desktop productivity app for Windows that combines a calm, always-on-top or desktop-pinned time-block todo & quick Markdown widget with an on-demand full-screen Markdown studio. All notes and plans live as plain local Markdown and JSON files with zero proprietary lock-in.

![PinFlow Dual-Window Overview](assets/screenshots/hero-dual-window.png)

> **Architecture Note**: The earlier Python + PySide6 prototype is archived under Git tag `v1-python`. The current `main` branch is built with **Tauri 2 + Rust + React 19**, powered by [Ori-Vale/Arolia](https://github.com/Ori-Vale/Arolia) (Apache-2.0) as the full-screen Markdown editing engine.

## Highlights

| Desktop Widget · Time-Block Plan (Light) | Desktop Widget · Quick Notes (Dark) |
| :---: | :---: |
| ![Widget Plan Light](assets/screenshots/widget-plan-light.png) | ![Widget Notes Dark](assets/screenshots/widget-notes-dark.png) |

- **Dual Window Layering (Windows)**: Toggle between always-on-top floating mode and desktop-pinned bottom layer via native Win32 window subclassing, with multi-monitor mixed-DPI bounds clamping and system tray controls.
- **Time-Block Todo List**: Supports `HH:MM~HH:MM` schedules, automatic active-task scroll-to-top (with 15s idle auto-return), batch import from Markdown/TSV tables, and one-click jump to each task's `## Task` section in today's Markdown note.
- **Live Markdown Quick Notes & On-Demand Studio**: Embedded Milkdown 7 WYSIWYG + CodeMirror 6 source editor inside the compact widget (`Ctrl+/` to toggle, `Tab` / `Ctrl+Tab` for nested lists), an on-demand full-screen Studio window with real-time theme & file sync and zero-jump alignment, plus a built-in Markdown & shortcuts quick guide (`?` button in the bottom-right bar).
- **Local-First Plain Workspace**: Stores plans in `workspace/plans/todos.json` and daily notes in `workspace/notes/YYYY-MM-DD.md` (`workspace/` is gitignored by default).

![PinFlow Studio Source Mode and Quick Guide Dialog](assets/screenshots/studio-source-guide.png)

## Development

```powershell
npm install
npm run tauri dev
```

Build & test:

```powershell
npm run build
cd src-tauri
cargo test
```

## License & Acknowledgments

- Licensed under the [Apache-2.0 License](./LICENSE).
- Built upon [Ori-Vale/Arolia](https://github.com/Ori-Vale/Arolia) (Apache-2.0). See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for full attribution and third-party licenses.

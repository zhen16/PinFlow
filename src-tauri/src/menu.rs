// ===============================================================================================
// 中英双语系统菜单栏构建 (menu)
// ===============================================================================================
// 职责：根据当前界面语言构建原生应用菜单（应用 / 文件 / 编辑 / 视图 / 窗口 / 帮助）并绑定快捷键。
// 边界：只负责创建菜单结构与语言判断，菜单事件响应与状态同步由 `lib.rs` 与前端处理。

use tauri::menu::{
    AboutMetadata, Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder,
};
use tauri::{AppHandle, Wry};

/// 结合配置与系统环境变量判断初始菜单语言是否为简体中文（前端挂载后还会按真实 locale 再同步一次）。
pub fn resolve_initial_is_zh(language_pref: &str) -> bool {
    match language_pref {
        "zh_CN" => true,
        "en" => false,
        _ => std::env::var("LC_ALL")
            .or_else(|_| std::env::var("LANG"))
            .map(|val| val.to_ascii_lowercase().starts_with("zh"))
            .unwrap_or(false),
    }
}

/// 创建中英双语桌面应用菜单，并为菜单命令设置快捷键。
pub fn build_app_menu(app: &AppHandle, is_zh: bool) -> tauri::Result<Menu<Wry>> {
    let pkg_info = app.package_info();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: app
            .config()
            .bundle
            .copyright
            .clone()
            .or_else(|| Some("© Ori Vale".to_string())),
        ..Default::default()
    };
    let about_item = PredefinedMenuItem::about(
        app,
        Some(if is_zh { "关于 Arolia" } else { "About Arolia" }),
        Some(about_metadata),
    )?;
    let settings_item =
        MenuItemBuilder::with_id("settings", if is_zh { "设置…" } else { "Settings…" })
            .accelerator("CmdOrCtrl+,")
            .build(app)?;
    let services_item = PredefinedMenuItem::services(
        app,
        Some(if is_zh { "服务" } else { "Services" }),
    )?;
    let hide_item = PredefinedMenuItem::hide(
        app,
        Some(if is_zh { "隐藏 Arolia" } else { "Hide Arolia" }),
    )?;
    let hide_others_item = PredefinedMenuItem::hide_others(
        app,
        Some(if is_zh { "隐藏其他" } else { "Hide Others" }),
    )?;
    let show_all_item = PredefinedMenuItem::show_all(
        app,
        Some(if is_zh { "全部显示" } else { "Show All" }),
    )?;
    let quit_item =
        MenuItemBuilder::with_id("quit", if is_zh { "退出 Arolia" } else { "Quit Arolia" })
            .accelerator("CmdOrCtrl+Q")
            .build(app)?;

    let app_submenu = SubmenuBuilder::new(app, "Arolia")
        .item(&about_item)
        .separator()
        .item(&settings_item)
        .separator()
        .item(&services_item)
        .separator()
        .item(&hide_item)
        .item(&hide_others_item)
        .item(&show_all_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let new_item = MenuItemBuilder::with_id("new", if is_zh { "新建" } else { "New" })
        .accelerator("CmdOrCtrl+N")
        .build(app)?;
    let open_item = MenuItemBuilder::with_id("open", if is_zh { "打开…" } else { "Open…" })
        .accelerator("CmdOrCtrl+O")
        .build(app)?;
    let save_item = MenuItemBuilder::with_id("save", if is_zh { "保存" } else { "Save" })
        .accelerator("CmdOrCtrl+S")
        .build(app)?;
    let save_as_item =
        MenuItemBuilder::with_id("save_as", if is_zh { "另存为…" } else { "Save As…" })
            .accelerator("CmdOrCtrl+Shift+S")
            .build(app)?;
    let close_tab_item = MenuItemBuilder::with_id(
        "close_tab",
        if is_zh { "关闭标签页" } else { "Close Tab" },
    )
    .accelerator("CmdOrCtrl+W")
    .build(app)?;

    let file_submenu = SubmenuBuilder::new(app, if is_zh { "文件" } else { "File" })
        .item(&new_item)
        .item(&open_item)
        .separator()
        .item(&save_item)
        .item(&save_as_item)
        .separator()
        .item(&close_tab_item)
        .build()?;

    let undo_item = PredefinedMenuItem::undo(app, Some(if is_zh { "撤销" } else { "Undo" }))?;
    let redo_item = PredefinedMenuItem::redo(app, Some(if is_zh { "重做" } else { "Redo" }))?;
    let cut_item = PredefinedMenuItem::cut(app, Some(if is_zh { "剪切" } else { "Cut" }))?;
    let copy_item = PredefinedMenuItem::copy(app, Some(if is_zh { "拷贝" } else { "Copy" }))?;
    let paste_item = PredefinedMenuItem::paste(app, Some(if is_zh { "粘贴" } else { "Paste" }))?;
    let select_all_item = PredefinedMenuItem::select_all(
        app,
        Some(if is_zh { "全选" } else { "Select All" }),
    )?;
    let find_item = MenuItemBuilder::with_id("find", if is_zh { "查找…" } else { "Find…" })
        .accelerator("CmdOrCtrl+F")
        .build(app)?;
    let find_replace_item = MenuItemBuilder::with_id(
        "find_replace",
        if is_zh {
            "查找与替换…"
        } else {
            "Find and Replace…"
        },
    )
    .accelerator("CmdOrCtrl+Alt+F")
    .build(app)?;
    let find_next_item = MenuItemBuilder::with_id(
        "find_next",
        if is_zh { "查找下一个" } else { "Find Next" },
    )
    .accelerator("CmdOrCtrl+G")
    .build(app)?;
    let find_prev_item = MenuItemBuilder::with_id(
        "find_prev",
        if is_zh { "查找上一个" } else { "Find Previous" },
    )
    .accelerator("CmdOrCtrl+Shift+G")
    .build(app)?;

    let edit_submenu = SubmenuBuilder::new(app, if is_zh { "编辑" } else { "Edit" })
        .item(&undo_item)
        .item(&redo_item)
        .separator()
        .item(&cut_item)
        .item(&copy_item)
        .item(&paste_item)
        .item(&select_all_item)
        .separator()
        .item(&find_item)
        .item(&find_replace_item)
        .item(&find_next_item)
        .item(&find_prev_item)
        .build()?;

    let toggle_mode_item = MenuItemBuilder::with_id(
        "toggle_mode",
        if is_zh {
            "切换排版 / 源码"
        } else {
            "Switch Typeset / Source"
        },
    )
    .accelerator("CmdOrCtrl+/")
    .build(app)?;
    let toggle_outline_item = MenuItemBuilder::with_id(
        "toggle_outline",
        if is_zh { "显示或隐藏大纲" } else { "Toggle Outline" },
    )
    .accelerator("CmdOrCtrl+\\")
    .build(app)?;
    let fullscreen_item = PredefinedMenuItem::fullscreen(
        app,
        Some(if is_zh { "进入全屏幕" } else { "Toggle Full Screen" }),
    )?;

    let view_submenu = SubmenuBuilder::new(app, if is_zh { "视图" } else { "View" })
        .item(&toggle_mode_item)
        .item(&toggle_outline_item)
        .separator()
        .item(&fullscreen_item)
        .build()?;

    let minimize_item =
        PredefinedMenuItem::minimize(app, Some(if is_zh { "最小化" } else { "Minimize" }))?;
    let maximize_item =
        PredefinedMenuItem::maximize(app, Some(if is_zh { "缩放" } else { "Zoom" }))?;
    let close_window_item = PredefinedMenuItem::close_window(
        app,
        Some(if is_zh { "关闭窗口" } else { "Close Window" }),
    )?;

    let window_submenu = SubmenuBuilder::new(app, if is_zh { "窗口" } else { "Window" })
        .item(&minimize_item)
        .item(&maximize_item)
        .item(&close_window_item)
        .build()?;

    let show_welcome_item = MenuItemBuilder::with_id(
        "show_welcome",
        if is_zh { "显示欢迎页" } else { "Show Welcome" },
    )
    .build(app)?;

    let help_submenu = SubmenuBuilder::new(app, if is_zh { "帮助" } else { "Help" })
        .item(&show_welcome_item)
        .build()?;

    MenuBuilder::new(app)
        .items(&[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
            &help_submenu,
        ])
        .build()
}

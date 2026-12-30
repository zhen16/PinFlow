// ===============================================================================================
// Windows 桌面窗口层级与多屏 DPI 边界钳制 (pinflow/win_layer)
// ===============================================================================================
// 职责：
// 1. 实现桌面悬浮小窗的「置顶悬浮 (top)」与「贴在桌面底层 (desktop)」双模式切换；
// 2. 通过 Win32 子类化拦截 WM_WINDOWPOSCHANGING，确保贴桌面模式下点击交互也不会浮起；
// 3. 在多屏不同 DPI 缩放倍率切换时对窗口逻辑宽高与位置做严格工作区钳制，
//    从根源杜绝跨屏拖动导致窗口下边界无限膨胀、无法触及缩放边缘的问题。

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{LogicalPosition, LogicalSize, WebviewWindow};

pub const WIDGET_MIN_WIDTH: f64 = 396.0;
pub const WIDGET_MAX_WIDTH: f64 = 760.0;
pub const WIDGET_MIN_EXPANDED_HEIGHT: f64 = 390.0;
pub const WIDGET_DEFAULT_WIDTH: f64 = 424.0;
pub const WIDGET_DEFAULT_HEIGHT: f64 = 482.0;
pub const WIDGET_COLLAPSED_HEIGHT: f64 = 52.0;

static IS_DESKTOP_MODE: AtomicBool = AtomicBool::new(false);
static SUBCLASS_INSTALLED: AtomicBool = AtomicBool::new(false);

/// 在给定显示器逻辑工作区内钳制小窗尺寸，确保绝不会超过屏幕可用高度/宽度。
pub fn clamp_widget_size(
    desired_w: f64,
    desired_h: f64,
    collapsed: bool,
    work_w: f64,
    work_h: f64,
) -> (f64, f64) {
    let max_w = (work_w - 24.0).clamp(WIDGET_MIN_WIDTH, WIDGET_MAX_WIDTH);
    let w = desired_w.clamp(WIDGET_MIN_WIDTH, max_w);

    if collapsed {
        return (w, WIDGET_COLLAPSED_HEIGHT);
    }

    let max_h = (work_h - 32.0).max(WIDGET_MIN_EXPANDED_HEIGHT);
    let h = desired_h.clamp(WIDGET_MIN_EXPANDED_HEIGHT, max_h);
    (w, h)
}

/// 在给定显示器逻辑工作区内钳制小窗位置，保证至少标题栏与下边界都处于屏幕可操作范围内。
pub fn clamp_widget_position(
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    work_x: f64,
    work_y: f64,
    work_w: f64,
    work_h: f64,
) -> (f64, f64) {
    let min_x = work_x - w + 120.0;
    let max_x = work_x + work_w - 120.0;
    let clamped_x = x.clamp(min_x, max_x);

    // 顶部绝不能跑出屏幕上方，底部尽量不超出工作区下沿（避免缩放手柄掉出屏幕外）
    let min_y = work_y;
    let max_y = (work_y + work_h - h).max(work_y);
    let clamped_y = y.clamp(min_y, max_y);
    (clamped_x, clamped_y)
}

/// 读取窗口当前所在显示器的逻辑工作区 (x, y, width, height)。
pub fn current_work_area_logical(window: &WebviewWindow) -> (f64, f64, f64, f64) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());

    if let Some(mon) = monitor {
        let scale = mon.scale_factor();
        let area = mon.work_area();
        let pos = area.position.to_logical::<f64>(scale);
        let size = area.size.to_logical::<f64>(scale);
        (pos.x, pos.y, size.width, size.height)
    } else {
        (0.0, 0.0, 1920.0, 1040.0)
    }
}

/// 将当前显示器的最小/最大逻辑尺寸限制直接注册给系统窗口管理器（硬件级限位，拖拽缩放零频闪）。
pub fn sync_widget_size_limits(window: &WebviewWindow, collapsed: bool) {
    let (_, _, work_w, work_h) = current_work_area_logical(window);
    let max_w = (work_w - 24.0).clamp(WIDGET_MIN_WIDTH, WIDGET_MAX_WIDTH);
    if collapsed {
        let _ = window.set_min_size(Some(LogicalSize::new(WIDGET_MIN_WIDTH, WIDGET_COLLAPSED_HEIGHT)));
        let _ = window.set_max_size(Some(LogicalSize::new(max_w, WIDGET_COLLAPSED_HEIGHT)));
    } else {
        let max_h = (work_h - 32.0).max(WIDGET_MIN_EXPANDED_HEIGHT);
        let _ = window.set_min_size(Some(LogicalSize::new(WIDGET_MIN_WIDTH, WIDGET_MIN_EXPANDED_HEIGHT)));
        let _ = window.set_max_size(Some(LogicalSize::new(max_w, max_h)));
    }
}

/// 按当前显示器工作区强行校正并应用逻辑尺寸（跨屏异 DPI 时用于消除系统缩放抖动）。
pub fn enforce_widget_size_on_monitor(
    window: &WebviewWindow,
    desired_w: f64,
    desired_h: f64,
    collapsed: bool,
) -> (f64, f64) {
    sync_widget_size_limits(window, collapsed);
    let (_, _, work_w, work_h) = current_work_area_logical(window);
    let (w, h) = clamp_widget_size(desired_w, desired_h, collapsed, work_w, work_h);
    let _ = window.set_size(LogicalSize::new(w, h));
    (w, h)
}

/// 恢复或重置小窗位置到屏幕右上角或已保存坐标（经过工作区边界安全钳制）。
pub fn apply_widget_bounds(
    window: &WebviewWindow,
    saved_x: Option<f64>,
    saved_y: Option<f64>,
    desired_w: f64,
    desired_h: f64,
    collapsed: bool,
) -> (f64, f64, f64, f64) {
    let (work_x, work_y, work_w, work_h) = current_work_area_logical(window);
    let (w, h) = clamp_widget_size(desired_w, desired_h, collapsed, work_w, work_h);
    let _ = window.set_size(LogicalSize::new(w, h));

    let (x, y) = match (saved_x, saved_y) {
        (Some(sx), Some(sy)) => {
            // 若旧坐标落在任何已连接显示器内，则保留在其所在屏幕并只修正越界；否则回到主屏右上角
            if is_point_near_any_monitor(window, sx, sy) {
                (sx, sy)
            } else {
                (work_x + work_w - w - 28.0, work_y + 32.0)
            }
        }
        _ => (work_x + work_w - w - 28.0, work_y + 32.0),
    };

    let _ = window.set_position(LogicalPosition::new(x, y));

    // 移动完成后再次按目标所在显示器校正一次尺寸和下边界（兼容多屏异 DPI）
    sync_widget_size_limits(window, collapsed);
    let (final_wx, final_wy, final_ww, final_wh) = current_work_area_logical(window);
    let (final_w, final_h) = clamp_widget_size(w, h, collapsed, final_ww, final_wh);
    let (final_x, final_y) = clamp_widget_position(
        x, y, final_w, final_h, final_wx, final_wy, final_ww, final_wh,
    );
    let _ = window.set_size(LogicalSize::new(final_w, final_h));
    let _ = window.set_position(LogicalPosition::new(final_x, final_y));

    (final_x, final_y, final_w, final_h)
}

fn is_point_near_any_monitor(window: &WebviewWindow, lx: f64, ly: f64) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    for mon in monitors {
        let scale = mon.scale_factor();
        let area = mon.work_area();
        let pos = area.position.to_logical::<f64>(scale);
        let size = area.size.to_logical::<f64>(scale);
        if lx >= pos.x - 320.0
            && lx <= pos.x + size.width - 80.0
            && ly >= pos.y - 40.0
            && ly <= pos.y + size.height - 60.0
        {
            return true;
        }
    }
    false
}

/// 使用 Windows 原生 WS_EX_LAYERED + LWA_ALPHA 硬件级设置整窗不透明度（避免 WebView2 透明表面缩放频闪）。
pub fn apply_widget_opacity(window: &WebviewWindow, opacity: f64) {
    let clamped = opacity.clamp(0.45, 1.0);
    #[cfg(target_os = "windows")]
    {
        if let Ok(raw_hwnd) = window.hwnd() {
            win32::apply_opacity_hwnd(raw_hwnd.0 as isize, clamped);
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = (window, clamped);
}

/// 切换小窗的原生层级模式："top"（置顶悬浮）或 "desktop"（贴在桌面底层）。
pub fn apply_widget_mode(window: &WebviewWindow, mode: &str) {
    let desktop = mode == "desktop";
    IS_DESKTOP_MODE.store(desktop, Ordering::SeqCst);

    #[cfg(target_os = "windows")]
    {
        if let Ok(raw_hwnd) = window.hwnd() {
            win32::apply_mode_hwnd(raw_hwnd.0 as isize, desktop);
            return;
        }
    }

    let _ = window.set_always_on_top(!desktop);
}

#[cfg(target_os = "windows")]
mod win32 {
    use super::{IS_DESKTOP_MODE, SUBCLASS_INSTALLED};
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::Ordering;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, FindWindowW, GetWindowLongPtrW, SetLayeredWindowAttributes,
        SetWindowLongPtrW, SetWindowPos, GWLP_HWNDPARENT, GWL_EXSTYLE, HWND_BOTTOM, HWND_NOTOPMOST,
        HWND_TOPMOST, LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER, WINDOWPOS, WM_WINDOWPOSCHANGING, WS_EX_APPWINDOW, WS_EX_LAYERED,
        WS_EX_TOOLWINDOW,
    };

    const SUBCLASS_ID: usize = 0x5049_4E46; // "PINF"

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe extern "system" fn desktop_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _uid_subclass: usize,
        _ref_data: usize,
    ) -> LRESULT {
        if msg == WM_WINDOWPOSCHANGING && IS_DESKTOP_MODE.load(Ordering::SeqCst) && lparam != 0 {
            let wp = &mut *(lparam as *mut WINDOWPOS);
            wp.hwndInsertAfter = HWND_BOTTOM;
            wp.flags &= !SWP_NOZORDER;
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    unsafe fn find_desktop_owner() -> HWND {
        let progman_cls = wide("Progman");
        let def_view_cls = wide("SHELLDLL_DefView");
        let worker_cls = wide("WorkerW");

        let progman = FindWindowW(progman_cls.as_ptr(), ptr::null());
        if !progman.is_null() {
            let def_view =
                FindWindowExW(progman, ptr::null_mut(), def_view_cls.as_ptr(), ptr::null());
            if !def_view.is_null() {
                return progman;
            }
        }

        let mut worker: HWND = ptr::null_mut();
        loop {
            worker = FindWindowExW(ptr::null_mut(), worker, worker_cls.as_ptr(), ptr::null());
            if worker.is_null() {
                break;
            }
            let def_view =
                FindWindowExW(worker, ptr::null_mut(), def_view_cls.as_ptr(), ptr::null());
            if !def_view.is_null() {
                return worker;
            }
        }
        progman
    }

    pub fn apply_opacity_hwnd(hwnd_raw: isize, opacity: f64) {
        let hwnd = hwnd_raw as *mut c_void as HWND;
        if hwnd.is_null() {
            return;
        }
        let alpha = (opacity.clamp(0.45, 1.0) * 255.0).round() as u8;
        unsafe {
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let new_style = ex_style | WS_EX_LAYERED as isize;
            if new_style != ex_style {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_style);
            }
            let _ = SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);
        }
    }

    pub fn apply_mode_hwnd(hwnd_raw: isize, desktop: bool) {
        let hwnd = hwnd_raw as *mut c_void as HWND;
        if hwnd.is_null() {
            return;
        }
        unsafe {
            if !SUBCLASS_INSTALLED.swap(true, Ordering::SeqCst) {
                let _ = SetWindowSubclass(hwnd, Some(desktop_subclass_proc), SUBCLASS_ID, 0);
            }

            // 强制工具窗体样式：不占任务栏与 Alt+Tab
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let new_style = (ex_style | WS_EX_TOOLWINDOW as isize) & !(WS_EX_APPWINDOW as isize);
            if new_style != ex_style {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_style);
            }

            if desktop {
                let owner = find_desktop_owner();
                if !owner.is_null() {
                    SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner as isize);
                }
                SetWindowPos(
                    hwnd,
                    HWND_NOTOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
                SetWindowPos(
                    hwnd,
                    HWND_BOTTOM,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            } else {
                SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, 0);
                SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_widget_position, clamp_widget_size, WIDGET_COLLAPSED_HEIGHT,
        WIDGET_MIN_EXPANDED_HEIGHT,
    };

    #[test]
    fn clamps_runaway_height_after_cross_dpi_move() {
        // 模拟跨屏异 DPI 时系统错误给出 4000px 高度，必须被强行钳制回当前屏幕工作区高度内
        let (w, h) = clamp_widget_size(424.0, 4000.0, false, 1920.0, 1040.0);
        assert_eq!(w, 424.0);
        assert_eq!(h, 1008.0);
    }

    #[test]
    fn clamps_collapsed_height_and_small_monitor_bottom() {
        let (cw, ch) = clamp_widget_size(420.0, 640.0, true, 1280.0, 720.0);
        assert_eq!(cw, 420.0);
        assert_eq!(ch, WIDGET_COLLAPSED_HEIGHT);

        let (_, h) = clamp_widget_size(420.0, 900.0, false, 1280.0, 720.0);
        assert!(h <= 720.0 - 32.0 && h >= WIDGET_MIN_EXPANDED_HEIGHT);

        let (_, y) = clamp_widget_position(800.0, 500.0, 420.0, h, 0.0, 0.0, 1280.0, 720.0);
        assert!(y + h <= 720.0);
    }
}

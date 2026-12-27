"""Windows 窗口层级控制：支持置顶悬浮与贴在桌面底层双模式无缝切换。"""

from __future__ import annotations

import ctypes
import sys
from ctypes import wintypes


IS_WINDOWS = sys.platform == "win32"

WM_WINDOWPOSCHANGING = 0x0046

GWL_EXSTYLE = -20
GWLP_HWNDPARENT = -8

WS_EX_TOOLWINDOW = 0x00000080
WS_EX_APPWINDOW = 0x00040000

HWND_TOPMOST = -1
HWND_NOTOPMOST = -2
HWND_BOTTOM = 1

SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
SWP_FRAMECHANGED = 0x0020


class WINDOWPOS(ctypes.Structure):
    """Win32 WINDOWPOS 结构，用于在 WM_WINDOWPOSCHANGING 中固定窗口 Z 序。"""

    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("hwndInsertAfter", wintypes.HWND),
        ("x", ctypes.c_int),
        ("y", ctypes.c_int),
        ("cx", ctypes.c_int),
        ("cy", ctypes.c_int),
        ("flags", wintypes.UINT),
    ]


class MSG(ctypes.Structure):
    """Win32 MSG 结构，用于解析 Qt nativeEvent 的消息指针。"""

    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("message", wintypes.UINT),
        ("wParam", ctypes.c_size_t),
        ("lParam", ctypes.c_ssize_t),
        ("time", wintypes.DWORD),
        ("pt", wintypes.POINT),
    ]


if IS_WINDOWS:
    _user32 = ctypes.windll.user32
    _LONG_PTR = ctypes.c_ssize_t

    _user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
    _user32.FindWindowW.restype = wintypes.HWND

    _user32.FindWindowExW.argtypes = [
        wintypes.HWND,
        wintypes.HWND,
        wintypes.LPCWSTR,
        wintypes.LPCWSTR,
    ]
    _user32.FindWindowExW.restype = wintypes.HWND

    _user32.SetWindowPos.argtypes = [
        wintypes.HWND,
        wintypes.HWND,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        wintypes.UINT,
    ]
    _user32.SetWindowPos.restype = wintypes.BOOL

    if ctypes.sizeof(ctypes.c_void_p) == 8:
        _get_window_long_ptr = _user32.GetWindowLongPtrW
        _set_window_long_ptr = _user32.SetWindowLongPtrW
    else:
        _get_window_long_ptr = _user32.GetWindowLongW
        _set_window_long_ptr = _user32.SetWindowLongW

    _get_window_long_ptr.argtypes = [wintypes.HWND, ctypes.c_int]
    _get_window_long_ptr.restype = _LONG_PTR

    _set_window_long_ptr.argtypes = [wintypes.HWND, ctypes.c_int, _LONG_PTR]
    _set_window_long_ptr.restype = _LONG_PTR


def find_desktop_owner_hwnd() -> int:
    """查找承载桌面图标（SHELLDLL_DefView）的桌面宿主窗口句柄。"""
    if not IS_WINDOWS:
        return 0

    progman = _user32.FindWindowW("Progman", None)
    if progman:
        def_view = _user32.FindWindowExW(progman, None, "SHELLDLL_DefView", None)
        if def_view:
            return int(progman)

    # 某些 Win10/Win11 状态下 SHELLDLL_DefView 位于 WorkerW 下
    worker = 0
    while True:
        worker = _user32.FindWindowExW(None, worker, "WorkerW", None)
        if not worker:
            break
        def_view = _user32.FindWindowExW(worker, None, "SHELLDLL_DefView", None)
        if def_view:
            return int(worker)

    return int(progman or 0)


def _apply_tool_window_style(hwnd: int) -> None:
    """设置 WS_EX_TOOLWINDOW 并移除 WS_EX_APPWINDOW，避免占任务栏与 Alt+Tab。"""
    ex_style = _get_window_long_ptr(hwnd, GWL_EXSTYLE)
    new_style = (ex_style | WS_EX_TOOLWINDOW) & (~WS_EX_APPWINDOW)
    if new_style != ex_style:
        _set_window_long_ptr(hwnd, GWL_EXSTYLE, new_style)


def apply_window_mode(hwnd: int, mode: str) -> None:
    """切换原生窗口层级：'top'（置顶悬浮）或 'desktop'（贴在桌面底层）。"""
    if not IS_WINDOWS or not hwnd:
        return

    _apply_tool_window_style(hwnd)

    if mode == "desktop":
        # 将 Owner 设为桌面宿主窗口，可让窗口在 Win+D 显示桌面时保持可见
        desktop_owner = find_desktop_owner_hwnd()
        if desktop_owner:
            _set_window_long_ptr(hwnd, GWLP_HWNDPARENT, desktop_owner)

        # 先取消置顶，再放到 Z 序最底层
        _user32.SetWindowPos(
            hwnd,
            HWND_NOTOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        )
        _user32.SetWindowPos(
            hwnd,
            HWND_BOTTOM,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
    else:
        # 解除桌面 Owner 绑定，恢复始终置顶悬浮
        _set_window_long_ptr(hwnd, GWLP_HWNDPARENT, 0)
        _user32.SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        )


def handle_desktop_native_event(message_ptr: int, is_desktop_mode: bool) -> bool:
    """在贴桌面模式下拦截 WM_WINDOWPOSCHANGING，防止点击互动时窗体弹到最前。"""
    if not IS_WINDOWS or not is_desktop_mode or not message_ptr:
        return False

    try:
        msg = MSG.from_address(int(message_ptr))
        if msg.message == WM_WINDOWPOSCHANGING and msg.lParam:
            wp = WINDOWPOS.from_address(msg.lParam)
            wp.hwndInsertAfter = HWND_BOTTOM
            wp.flags &= ~SWP_NOZORDER
    except Exception:
        return False
    return False

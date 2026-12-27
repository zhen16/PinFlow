"""桌面悬浮 / 贴桌面 To-Do List 程序入口。"""

from __future__ import annotations

import sys

from PySide6.QtWidgets import QApplication

from ui.main_window import DesktopTodoWindow, create_app_icon


def main() -> int:
    app = QApplication(sys.argv)
    app.setApplicationName("DesktopTodo")
    app.setWindowIcon(create_app_icon())
    # 允许托盘图标存在，不因弹窗关闭导致主程序退出
    app.setQuitOnLastWindowClosed(False)

    window = DesktopTodoWindow()
    window.show()
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())

"""桌面悬浮 / 贴桌面双模式 To-Do List 主窗口。"""

from __future__ import annotations

from datetime import datetime
from typing import Dict, Optional

from PySide6.QtCore import QPoint, QRectF, Qt, QTimer
from PySide6.QtGui import (
    QAction,
    QColor,
    QIcon,
    QMouseEvent,
    QPainter,
    QPainterPath,
    QPen,
    QPixmap,
)
from PySide6.QtWidgets import (
    QApplication,
    QFrame,
    QGraphicsDropShadowEffect,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QMenu,
    QPushButton,
    QScrollArea,
    QSizeGrip,
    QSlider,
    QStackedWidget,
    QSystemTrayIcon,
    QVBoxLayout,
    QWidget,
    QWidgetAction,
)

from storage import (
    AppState,
    TodoItem,
    is_time_range_active,
    load_state,
    parse_quick_input,
    save_state,
)
from ui.import_dialog import BulkImportDialog, EditTodoDialog
from ui.notes_panel import NotesPanel
from ui.todo_item import TodoItemWidget
from win_layer import apply_window_mode, handle_desktop_native_event


MAIN_STYLESHEET = """
QFrame#mainContainer {
    background-color: rgba(18, 22, 33, 236);
    border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 14px;
}

QWidget {
    font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif;
    color: #e2e8f0;
}

QWidget#headerBar {
    background-color: rgba(30, 37, 54, 185);
    border-top-left-radius: 13px;
    border-top-right-radius: 13px;
    border-bottom: 1px solid rgba(148, 163, 184, 0.12);
}

QFrame#statusDot {
    background-color: #38bdf8;
    border-radius: 4px;
}

QLabel#appTitle {
    color: #f8fafc;
    font-size: 14px;
    font-weight: 700;
}

QFrame#tabGroup {
    background-color: rgba(15, 23, 42, 0.72);
    border: 1px solid rgba(148, 163, 184, 0.16);
    border-radius: 9px;
}

QPushButton#tabBtn {
    background-color: transparent;
    color: #94a3b8;
    border: none;
    border-radius: 7px;
    padding: 3px 9px;
    font-size: 12px;
    font-weight: 600;
}
QPushButton#tabBtn:hover {
    color: #e2e8f0;
}
QPushButton#tabBtn[active="true"] {
    background-color: rgba(56, 189, 248, 0.22);
    color: #f8fafc;
}

QLabel#progressBadge {
    background-color: rgba(56, 189, 248, 0.16);
    color: #7dd3fc;
    border: 1px solid rgba(56, 189, 248, 0.28);
    border-radius: 9px;
    padding: 1px 7px;
    font-size: 11px;
    font-weight: 600;
}

QPushButton#modeBtn {
    border-radius: 9px;
    padding: 3px 9px;
    font-size: 11px;
    font-weight: 600;
}
QPushButton#modeBtn[mode="top"] {
    background-color: rgba(14, 165, 233, 0.22);
    color: #7dd3fc;
    border: 1px solid rgba(56, 189, 248, 0.45);
}
QPushButton#modeBtn[mode="top"]:hover {
    background-color: rgba(14, 165, 233, 0.34);
}
QPushButton#modeBtn[mode="desktop"] {
    background-color: rgba(148, 163, 184, 0.16);
    color: #cbd5e1;
    border: 1px solid rgba(148, 163, 184, 0.30);
}
QPushButton#modeBtn[mode="desktop"]:hover {
    background-color: rgba(148, 163, 184, 0.26);
}

QPushButton#headerIconBtn {
    background-color: transparent;
    color: #94a3b8;
    border: none;
    border-radius: 6px;
    font-size: 12px;
    padding: 2px 5px;
}
QPushButton#headerIconBtn:hover {
    background-color: rgba(148, 163, 184, 0.18);
    color: #f8fafc;
}

QPushButton#closeBtn {
    background-color: transparent;
    color: #94a3b8;
    border: none;
    border-radius: 6px;
    font-size: 15px;
    font-weight: 600;
}
QPushButton#closeBtn:hover {
    background-color: rgba(239, 68, 68, 0.28);
    color: #fecaca;
}

QLineEdit#noteEdit {
    background-color: rgba(245, 158, 11, 0.10);
    color: #fde68a;
    border: 1px solid rgba(245, 158, 11, 0.22);
    border-radius: 8px;
    padding: 6px 10px;
    font-size: 12px;
    selection-background-color: #d97706;
}
QLineEdit#noteEdit:focus {
    background-color: rgba(245, 158, 11, 0.16);
    border: 1px solid rgba(251, 191, 36, 0.55);
}

QScrollArea#todoScroll {
    background: transparent;
    border: none;
}
QWidget#todoListContainer {
    background: transparent;
}
QScrollBar:vertical {
    background: transparent;
    width: 6px;
    margin: 2px 0px;
}
QScrollBar::handle:vertical {
    background: rgba(148, 163, 184, 0.28);
    border-radius: 3px;
    min-height: 28px;
}
QScrollBar::handle:vertical:hover {
    background: rgba(148, 163, 184, 0.48);
}
QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical {
    height: 0px;
}
QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical {
    background: none;
}

QFrame#todoCard {
    background-color: rgba(30, 41, 59, 0.52);
    border: 1px solid rgba(148, 163, 184, 0.12);
    border-radius: 10px;
}
QFrame#todoCard:hover {
    background-color: rgba(39, 53, 74, 0.72);
    border: 1px solid rgba(148, 163, 184, 0.26);
}
QFrame#todoCard[active="true"] {
    background-color: rgba(14, 116, 144, 0.24);
    border: 1px solid rgba(56, 189, 248, 0.58);
}
QFrame#todoCard[done="true"] {
    background-color: rgba(15, 23, 42, 0.36);
    border: 1px solid rgba(148, 163, 184, 0.08);
}

QFrame#accentBar {
    background-color: rgba(148, 163, 184, 0.22);
    border-radius: 2px;
}
QFrame#accentBar[active="true"] {
    background-color: #38bdf8;
}
QFrame#accentBar[done="true"] {
    background-color: rgba(34, 197, 94, 0.42);
}

QCheckBox#todoCheckbox {
    spacing: 0px;
    padding-top: 2px;
}
QCheckBox#todoCheckbox::indicator {
    width: 16px;
    height: 16px;
    border-radius: 5px;
    border: 1.5px solid rgba(148, 163, 184, 0.55);
    background-color: rgba(15, 23, 42, 0.5);
}
QCheckBox#todoCheckbox::indicator:hover {
    border-color: #38bdf8;
}
QCheckBox#todoCheckbox::indicator:checked {
    background-color: #22c55e;
    border-color: #22c55e;
}

QLabel#timeBadge {
    color: #93c5fd;
    background-color: rgba(59, 130, 246, 0.14);
    border-radius: 5px;
    padding: 1px 6px;
    font-size: 11px;
    font-weight: 600;
}
QLabel#timeBadge[active="true"] {
    color: #e0f2fe;
    background-color: rgba(14, 165, 233, 0.42);
}
QLabel#timeBadge[done="true"] {
    color: #64748b;
    background-color: rgba(100, 116, 139, 0.14);
}

QLabel#nowBadge {
    color: #082f49;
    background-color: #38bdf8;
    border-radius: 5px;
    padding: 1px 6px;
    font-size: 10px;
    font-weight: 700;
}

QLabel#todoTitle {
    color: #f1f5f9;
    font-size: 13.5px;
    font-weight: 600;
}
QLabel#todoTitle[done="true"] {
    color: #64748b;
    text-decoration: line-through;
    font-weight: 400;
}

QLabel#todoGoal {
    color: #94a3b8;
    font-size: 12px;
}
QLabel#todoGoal[done="true"] {
    color: #475569;
    text-decoration: line-through;
}

QPushButton#cardActionBtn, QPushButton#cardDangerBtn {
    background-color: transparent;
    color: #94a3b8;
    border: none;
    border-radius: 5px;
    font-size: 12px;
    font-weight: 600;
}
QPushButton#cardActionBtn:hover {
    background-color: rgba(148, 163, 184, 0.22);
    color: #f8fafc;
}
QPushButton#cardDangerBtn:hover {
    background-color: rgba(239, 68, 68, 0.25);
    color: #fca5a5;
}

QLineEdit#quickInput {
    background-color: rgba(15, 23, 42, 0.85);
    color: #f8fafc;
    border: 1px solid rgba(148, 163, 184, 0.24);
    border-radius: 9px;
    padding: 7px 10px;
    font-size: 12.5px;
    selection-background-color: #0284c7;
}
QLineEdit#quickInput:focus {
    border: 1px solid #38bdf8;
}

QPushButton#addBtn {
    background-color: #0284c7;
    color: #ffffff;
    border: none;
    border-radius: 9px;
    font-size: 16px;
    font-weight: 700;
}
QPushButton#addBtn:hover {
    background-color: #0369a1;
}

QLabel#footerClock {
    color: #64748b;
    font-size: 11px;
}

QPushButton#footerLinkBtn {
    background: transparent;
    color: #64748b;
    border: none;
    font-size: 11px;
    padding: 2px 4px;
}
QPushButton#footerLinkBtn:hover {
    color: #cbd5e1;
}

QLabel#emptyLabel {
    color: #64748b;
    font-size: 13px;
    padding: 28px 12px;
}

QMenu {
    background-color: #161b26;
    color: #e2e8f0;
    border: 1px solid rgba(148, 163, 184, 0.25);
    border-radius: 8px;
    padding: 4px;
}
QMenu::item {
    padding: 6px 14px;
    border-radius: 5px;
}
QMenu::item:selected {
    background-color: rgba(56, 189, 248, 0.22);
    color: #f8fafc;
}

/* ---- 随时记 Markdown 面板样式 ---- */
QPushButton#notesNavBtn, QPushButton#notesDateBtn, QPushButton#notesToolBtn, QPushButton#notesModeBtn {
    background-color: rgba(30, 41, 59, 0.65);
    color: #cbd5e1;
    border: 1px solid rgba(148, 163, 184, 0.18);
    border-radius: 6px;
    padding: 2px 7px;
    font-size: 11px;
    font-weight: 600;
}
QPushButton#notesNavBtn {
    padding: 0px;
    font-size: 14px;
}
QPushButton#notesNavBtn:hover, QPushButton#notesDateBtn:hover, QPushButton#notesToolBtn:hover, QPushButton#notesModeBtn:hover {
    background-color: rgba(51, 65, 85, 0.85);
    color: #f8fafc;
    border-color: rgba(56, 189, 248, 0.42);
}
QPushButton#notesModeBtn[live="true"] {
    background-color: rgba(14, 165, 233, 0.22);
    color: #7dd3fc;
    border-color: rgba(56, 189, 248, 0.45);
}

QLabel#notesContextLabel {
    color: #7dd3fc;
    font-size: 11px;
}

QLabel#notesStatusLabel {
    color: #64748b;
    font-size: 11px;
}

QTextEdit#mdEditor {
    background-color: rgba(15, 23, 42, 0.72);
    color: #e2e8f0;
    border: 1px solid rgba(148, 163, 184, 0.18);
    border-radius: 10px;
    padding: 8px 10px;
    font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif;
    font-size: 13px;
    selection-background-color: #0284c7;
}
QTextEdit#mdEditor:focus {
    border: 1px solid rgba(56, 189, 248, 0.55);
}
"""


def create_app_icon() -> QIcon:
    """用代码动态绘制精致的任务勾图标，避免依赖外部图标文件。"""
    pixmap = QPixmap(64, 64)
    pixmap.fill(Qt.GlobalColor.transparent)

    painter = QPainter(pixmap)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)

    bg_path = QPainterPath()
    bg_path.addRoundedRect(QRectF(4, 4, 56, 56), 14, 14)
    painter.fillPath(bg_path, QColor("#0284c7"))

    pen = QPen(QColor("#ffffff"))
    pen.setWidth(6)
    pen.setCapStyle(Qt.PenCapStyle.RoundCap)
    pen.setJoinStyle(Qt.PenJoinStyle.RoundJoin)
    painter.setPen(pen)

    check = QPainterPath()
    check.moveTo(18, 33)
    check.lineTo(28, 43)
    check.lineTo(46, 22)
    painter.drawPath(check)

    painter.end()
    return QIcon(pixmap)


class DesktopTodoWindow(QWidget):
    """无边框半透明主窗口，支持置顶悬浮与贴桌面底层双模式切换。"""

    COLLAPSED_HEIGHT = 58
    MIN_EXPANDED_HEIGHT = 280
    MIN_WIDTH = 330

    def __init__(self) -> None:
        super().__init__()
        self.state: AppState = load_state()
        self._card_widgets: Dict[str, TodoItemWidget] = {}
        self._drag_offset: Optional[QPoint] = None
        self._expanded_height: int = max(
            self.MIN_EXPANDED_HEIGHT,
            int(self.state.geometry.get("h") or 640),
        )
        self._suppress_height_track: bool = False
        self._tray: Optional[QSystemTrayIcon] = None

        self._configure_window()
        self._build_ui()
        self._setup_tray()
        self._restore_geometry()
        self._apply_opacity(self.state.opacity, save=False)
        self._render_todos()
        self._apply_collapsed_state(self.state.collapsed, save=False)
        self._update_clock_and_active()

        # 每 15 秒刷新一次当前时段高亮和时钟
        self._clock_timer = QTimer(self)
        self._clock_timer.timeout.connect(self._update_clock_and_active)
        self._clock_timer.start(15_000)

    def _configure_window(self) -> None:
        self.setWindowTitle("Desktop Todo")
        self.setWindowIcon(create_app_icon())
        flags = (
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.Tool
        )
        if self.state.mode == "top":
            flags |= Qt.WindowType.WindowStaysOnTopHint
        self.setWindowFlags(flags)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setMinimumWidth(self.MIN_WIDTH)
        self.setStyleSheet(MAIN_STYLESHEET)

    def _build_ui(self) -> None:
        outer = QVBoxLayout(self)
        outer.setContentsMargins(6, 6, 6, 6)

        self.container = QFrame(self)
        self.container.setObjectName("mainContainer")
        shadow = QGraphicsDropShadowEffect(self)
        shadow.setBlurRadius(18)
        shadow.setOffset(0, 4)
        shadow.setColor(QColor(0, 0, 0, 120))
        self.container.setGraphicsEffect(shadow)
        outer.addWidget(self.container)

        main_layout = QVBoxLayout(self.container)
        main_layout.setContentsMargins(0, 0, 0, 8)
        main_layout.setSpacing(0)

        # ---- 1. 标题栏（可拖拽） ----
        self.header_bar = QWidget(self.container)
        self.header_bar.setObjectName("headerBar")
        self.header_bar.setFixedHeight(44)
        header_layout = QHBoxLayout(self.header_bar)
        header_layout.setContentsMargins(12, 0, 8, 0)
        header_layout.setSpacing(6)

        dot = QFrame(self.header_bar)
        dot.setObjectName("statusDot")
        dot.setFixedSize(8, 8)
        header_layout.addWidget(dot)

        # 标题栏双视图切换：计划 | 随时记
        tab_group = QFrame(self.header_bar)
        tab_group.setObjectName("tabGroup")
        tab_layout = QHBoxLayout(tab_group)
        tab_layout.setContentsMargins(2, 2, 2, 2)
        tab_layout.setSpacing(2)

        self.tab_plan_btn = QPushButton("计划", tab_group)
        self.tab_plan_btn.setObjectName("tabBtn")
        self.tab_plan_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.tab_plan_btn.clicked.connect(lambda: self.switch_tab(0))
        tab_layout.addWidget(self.tab_plan_btn)

        self.tab_notes_btn = QPushButton("随时记", tab_group)
        self.tab_notes_btn.setObjectName("tabBtn")
        self.tab_notes_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.tab_notes_btn.clicked.connect(lambda: self.switch_tab(1))
        tab_layout.addWidget(self.tab_notes_btn)

        header_layout.addWidget(tab_group, 0, Qt.AlignmentFlag.AlignVCenter)

        self.progress_badge = QLabel("0/0", self.header_bar)
        self.progress_badge.setObjectName("progressBadge")
        self.progress_badge.setFixedHeight(20)
        self.progress_badge.setAlignment(Qt.AlignmentFlag.AlignCenter)
        header_layout.addWidget(self.progress_badge, 0, Qt.AlignmentFlag.AlignVCenter)

        header_layout.addStretch(1)

        self.mode_btn = QPushButton(self.header_bar)
        self.mode_btn.setObjectName("modeBtn")
        self.mode_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.mode_btn.clicked.connect(self.toggle_window_mode)
        header_layout.addWidget(self.mode_btn)

        self.import_btn = QPushButton("导入", self.header_bar)
        self.import_btn.setObjectName("headerIconBtn")
        self.import_btn.setToolTip("批量粘贴日程表格导入")
        self.import_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.import_btn.clicked.connect(self.open_bulk_import)
        header_layout.addWidget(self.import_btn)

        self.opacity_btn = QPushButton("◐", self.header_bar)
        self.opacity_btn.setObjectName("headerIconBtn")
        self.opacity_btn.setFixedWidth(24)
        self.opacity_btn.setToolTip("调节窗口透明度")
        self.opacity_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.opacity_btn.clicked.connect(self._show_opacity_menu)
        header_layout.addWidget(self.opacity_btn)

        self.collapse_btn = QPushButton("▾", self.header_bar)
        self.collapse_btn.setObjectName("headerIconBtn")
        self.collapse_btn.setFixedWidth(24)
        self.collapse_btn.setToolTip("折叠 / 展开列表")
        self.collapse_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.collapse_btn.clicked.connect(self.toggle_collapsed)
        header_layout.addWidget(self.collapse_btn)

        self.close_btn = QPushButton("×", self.header_bar)
        self.close_btn.setObjectName("closeBtn")
        self.close_btn.setFixedSize(24, 24)
        self.close_btn.setToolTip("退出程序")
        self.close_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.close_btn.clicked.connect(self.quit_app)
        header_layout.addWidget(self.close_btn)

        main_layout.addWidget(self.header_bar)

        # ---- 2. 主体内容区（可折叠，内含 计划 / 随时记 双页切换） ----
        self.body_widget = QWidget(self.container)
        body_layout = QVBoxLayout(self.body_widget)
        body_layout.setContentsMargins(10, 10, 10, 0)
        body_layout.setSpacing(8)

        self.page_stack = QStackedWidget(self.body_widget)

        # ---- 第 0 页：今日计划 ----
        plan_page = QWidget(self.page_stack)
        plan_layout = QVBoxLayout(plan_page)
        plan_layout.setContentsMargins(0, 0, 0, 0)
        plan_layout.setSpacing(8)

        # 今日焦点备注（可点击直接编辑）
        self.note_edit = QLineEdit(self.state.note, plan_page)
        self.note_edit.setObjectName("noteEdit")
        self.note_edit.setPlaceholderText("添加今日焦点备注（点击编辑，回车保存）...")
        self.note_edit.setCursorPosition(0)
        self.note_edit.editingFinished.connect(self._on_note_changed)
        plan_layout.addWidget(self.note_edit)

        # 待办滚动列表
        self.scroll_area = QScrollArea(plan_page)
        self.scroll_area.setObjectName("todoScroll")
        self.scroll_area.setWidgetResizable(True)
        self.scroll_area.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)

        self.list_container = QWidget()
        self.list_container.setObjectName("todoListContainer")
        self.list_layout = QVBoxLayout(self.list_container)
        self.list_layout.setContentsMargins(0, 2, 4, 2)
        self.list_layout.setSpacing(7)
        self.list_layout.addStretch(1)

        self.scroll_area.setWidget(self.list_container)
        plan_layout.addWidget(self.scroll_area, 1)

        # 底部快速添加栏
        input_row = QHBoxLayout()
        input_row.setContentsMargins(0, 2, 0, 0)
        input_row.setSpacing(6)

        self.quick_input = QLineEdit(plan_page)
        self.quick_input.setObjectName("quickInput")
        self.quick_input.setPlaceholderText("回车添加，如 19:00~19:30 | 任务 | 目标")
        self.quick_input.returnPressed.connect(self._add_from_quick_input)
        input_row.addWidget(self.quick_input, 1)

        self.add_btn = QPushButton("+", plan_page)
        self.add_btn.setObjectName("addBtn")
        self.add_btn.setFixedSize(34, 34)
        self.add_btn.setToolTip("添加待办")
        self.add_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.add_btn.clicked.connect(self._add_from_quick_input)
        input_row.addWidget(self.add_btn)

        plan_layout.addLayout(input_row)
        self.page_stack.addWidget(plan_page)

        # ---- 第 1 页：随时记（Markdown） ----
        self.notes_panel = NotesPanel(
            get_active_task=self.get_current_active_task_title,
            parent=self.page_stack,
        )
        self.page_stack.addWidget(self.notes_panel)

        body_layout.addWidget(self.page_stack, 1)

        # 极简底栏：当前时间 + 清理已完成 + 缩放手柄
        footer_row = QHBoxLayout()
        footer_row.setContentsMargins(2, 0, 0, 0)
        footer_row.setSpacing(8)

        self.clock_label = QLabel("", self.body_widget)
        self.clock_label.setObjectName("footerClock")
        footer_row.addWidget(self.clock_label)

        footer_row.addStretch(1)

        self.clear_done_btn = QPushButton("清理已完成", self.body_widget)
        self.clear_done_btn.setObjectName("footerLinkBtn")
        self.clear_done_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.clear_done_btn.clicked.connect(self._clear_done_items)
        footer_row.addWidget(self.clear_done_btn)

        self.size_grip = QSizeGrip(self.body_widget)
        self.size_grip.setFixedSize(14, 14)
        self.size_grip.setToolTip("拖动调整窗口大小")
        footer_row.addWidget(self.size_grip, 0, Qt.AlignmentFlag.AlignBottom)

        body_layout.addLayout(footer_row)
        main_layout.addWidget(self.body_widget, 1)

        self._refresh_mode_button()
        self.switch_tab(0)

    def _setup_tray(self) -> None:
        if not QSystemTrayIcon.isSystemTrayAvailable():
            return

        self._tray = QSystemTrayIcon(create_app_icon(), self)
        self._tray.setToolTip("今日计划 - 桌面待办")

        menu = QMenu()
        self.tray_mode_action = QAction(self)
        self.tray_mode_action.triggered.connect(self.toggle_window_mode)
        menu.addAction(self.tray_mode_action)

        self.tray_collapse_action = QAction("折叠 / 展开", self)
        self.tray_collapse_action.triggered.connect(self.toggle_collapsed)
        menu.addAction(self.tray_collapse_action)

        notes_action = QAction("打开随时记 (Markdown)", self)
        notes_action.triggered.connect(self._open_notes_from_tray)
        menu.addAction(notes_action)

        import_action = QAction("批量导入日程...", self)
        import_action.triggered.connect(self.open_bulk_import)
        menu.addAction(import_action)

        menu.addSeparator()

        quit_action = QAction("退出", self)
        quit_action.triggered.connect(self.quit_app)
        menu.addAction(quit_action)

        self._tray.setContextMenu(menu)
        self._tray.activated.connect(self._on_tray_activated)
        self._tray.show()
        self._sync_tray_labels()

    def _sync_tray_labels(self) -> None:
        if not self._tray:
            return
        if self.state.mode == "top":
            self.tray_mode_action.setText("切换为：贴在桌面底层")
        else:
            self.tray_mode_action.setText("切换为：始终置顶悬浮")

    def _on_tray_activated(self, reason: QSystemTrayIcon.ActivationReason) -> None:
        if reason in (
            QSystemTrayIcon.ActivationReason.Trigger,
            QSystemTrayIcon.ActivationReason.DoubleClick,
        ):
            self.show()
            if self.state.mode == "desktop":
                # 贴桌面模式下点击托盘，自动切为置顶方便立刻查看和操作
                self.set_window_mode("top")
            else:
                self.raise_()
                self.activateWindow()

    def _restore_geometry(self) -> None:
        geom = self.state.geometry
        w = max(self.MIN_WIDTH, int(geom.get("w") or 424))
        h = max(self.MIN_EXPANDED_HEIGHT, int(geom.get("h") or 640))
        self._expanded_height = h
        self.resize(w, h)

        x = geom.get("x")
        y = geom.get("y")
        screen = QApplication.primaryScreen()
        if x is not None and y is not None:
            self.move(int(x), int(y))
        elif screen:
            avail = screen.availableGeometry()
            # 默认停靠在屏幕右上区域，留出美观边距
            self.move(avail.right() - w - 28, avail.top() + 36)

    def _save_geometry(self) -> None:
        self.state.geometry["x"] = self.x()
        self.state.geometry["y"] = self.y()
        self.state.geometry["w"] = self.width()
        if not self.state.collapsed:
            self._expanded_height = max(self.MIN_EXPANDED_HEIGHT, self.height())
            self.state.geometry["h"] = self._expanded_height
        save_state(self.state)

    def showEvent(self, event) -> None:  # noqa: N802
        super().showEvent(event)
        # 窗口句柄就绪后立即应用 Windows 层级（置顶或贴桌面）
        QTimer.singleShot(0, lambda: apply_window_mode(int(self.winId()), self.state.mode))

    def nativeEvent(self, event_type, message):  # noqa: N802
        if self.state.mode == "desktop":
            try:
                handle_desktop_native_event(int(message), True)
            except Exception:
                pass
        return super().nativeEvent(event_type, message)

    def _refresh_mode_button(self) -> None:
        is_top = self.state.mode == "top"
        self.mode_btn.setProperty("mode", self.state.mode)
        self.mode_btn.setText("📌 置顶" if is_top else "🖥 贴桌面")
        self.mode_btn.setToolTip(
            "当前：始终置顶悬浮（点击切换为贴在桌面底层）"
            if is_top
            else "当前：贴在桌面底层（点击切换为始终置顶悬浮）"
        )
        self.mode_btn.style().unpolish(self.mode_btn)
        self.mode_btn.style().polish(self.mode_btn)
        self._sync_tray_labels()

    def set_window_mode(self, mode: str) -> None:
        if mode not in ("top", "desktop"):
            return
        self.state.mode = mode
        save_state(self.state)
        self._refresh_mode_button()
        apply_window_mode(int(self.winId()), mode)
        if mode == "top":
            self.raise_()

    def toggle_window_mode(self) -> None:
        next_mode = "desktop" if self.state.mode == "top" else "top"
        self.set_window_mode(next_mode)

    def _apply_opacity(self, value: float, save: bool = True) -> None:
        clamped = max(0.45, min(1.0, float(value)))
        self.state.opacity = clamped
        self.setWindowOpacity(clamped)
        if save:
            save_state(self.state)

    def _show_opacity_menu(self) -> None:
        menu = QMenu(self)
        panel = QWidget(menu)
        layout = QHBoxLayout(panel)
        layout.setContentsMargins(10, 6, 10, 6)
        layout.setSpacing(8)

        label = QLabel("透明度", panel)
        slider = QSlider(Qt.Orientation.Horizontal, panel)
        slider.setRange(45, 100)
        slider.setFixedWidth(120)
        slider.setValue(int(round(self.state.opacity * 100)))

        pct = QLabel(f"{slider.value()}%", panel)
        pct.setFixedWidth(36)

        def on_change(val: int) -> None:
            pct.setText(f"{val}%")
            self._apply_opacity(val / 100.0, save=True)

        slider.valueChanged.connect(on_change)

        layout.addWidget(label)
        layout.addWidget(slider)
        layout.addWidget(pct)

        action = QWidgetAction(menu)
        action.setDefaultWidget(panel)
        menu.addAction(action)
        menu.exec(self.opacity_btn.mapToGlobal(QPoint(0, self.opacity_btn.height() + 4)))

    def _apply_collapsed_state(self, collapsed: bool, save: bool = True) -> None:
        self._suppress_height_track = True
        try:
            if collapsed and not self.state.collapsed and self.height() > self.COLLAPSED_HEIGHT + 20:
                self._expanded_height = max(self.MIN_EXPANDED_HEIGHT, self.height())
            target_expanded_h = max(self.MIN_EXPANDED_HEIGHT, self._expanded_height)

            self.state.collapsed = collapsed
            self.body_widget.setVisible(not collapsed)
            self.collapse_btn.setText("▸" if collapsed else "▾")
            if collapsed:
                self.setMinimumHeight(self.COLLAPSED_HEIGHT)
                self.setMaximumHeight(self.COLLAPSED_HEIGHT)
                self.resize(self.width(), self.COLLAPSED_HEIGHT)
            else:
                self.setMinimumHeight(self.MIN_EXPANDED_HEIGHT)
                self.setMaximumHeight(16777215)
                self.resize(self.width(), target_expanded_h)
        finally:
            self._suppress_height_track = False
        if save:
            self._save_geometry()

    def toggle_collapsed(self) -> None:
        self._apply_collapsed_state(not self.state.collapsed, save=True)

    def switch_tab(self, index: int) -> None:
        """在 0=计划 与 1=随时记 之间切换视图。"""
        if index == 0:
            self.notes_panel.flush_pending_save()
        if self.state.collapsed:
            self._apply_collapsed_state(False, save=True)

        self.page_stack.setCurrentIndex(index)
        is_plan = index == 0
        self.tab_plan_btn.setProperty("active", is_plan)
        self.tab_notes_btn.setProperty("active", not is_plan)
        for btn in (self.tab_plan_btn, self.tab_notes_btn):
            btn.style().unpolish(btn)
            btn.style().polish(btn)

        self.progress_badge.setVisible(is_plan)
        self.import_btn.setVisible(is_plan)
        self.clear_done_btn.setVisible(is_plan)

        if not is_plan:
            self.notes_panel.refresh_active_context()
            QTimer.singleShot(0, self.notes_panel.focus_quick_input)

    def _open_notes_from_tray(self) -> None:
        self.show()
        self.set_window_mode("top")
        self.switch_tab(1)
        self.activateWindow()

    def get_current_active_task_title(self, now: Optional[datetime] = None) -> str:
        """返回当前系统时间段对应的计划任务标题（优先返回未完成项）。"""
        current = now or datetime.now()
        fallback = ""
        for item in self.state.todos:
            if is_time_range_active(item.time_range, current):
                if not item.done:
                    return item.title
                if not fallback:
                    fallback = item.title
        return fallback

    # ---- 待办 CRUD 与渲染 ----

    def _render_todos(self) -> None:
        # 清空现有卡片（保留末尾 stretch）
        while self.list_layout.count() > 1:
            child = self.list_layout.takeAt(0)
            widget = child.widget()
            if widget is not None:
                widget.deleteLater()
        self._card_widgets.clear()

        now = datetime.now()
        if not self.state.todos:
            empty = QLabel("还没有任务，在下方回车添加或点击右上角「导入」", self.list_container)
            empty.setObjectName("emptyLabel")
            empty.setAlignment(Qt.AlignmentFlag.AlignCenter)
            empty.setWordWrap(True)
            self.list_layout.insertWidget(0, empty)
        else:
            for idx, item in enumerate(self.state.todos):
                active = is_time_range_active(item.time_range, now)
                card = TodoItemWidget(item, is_active=active, parent=self.list_container)
                card.toggled.connect(self._on_item_toggled)
                card.edit_requested.connect(self._on_item_edit)
                card.delete_requested.connect(self._on_item_delete)
                card.move_requested.connect(self._on_item_move)
                self.list_layout.insertWidget(idx, card)
                self._card_widgets[item.id] = card

        self._update_progress_badge()

    def _update_progress_badge(self) -> None:
        total = len(self.state.todos)
        done = sum(1 for t in self.state.todos if t.done)
        self.progress_badge.setText(f"{done}/{total}")
        self.clear_done_btn.setEnabled(done > 0)

    def _update_clock_and_active(self) -> None:
        now = datetime.now()
        self.clock_label.setText(now.strftime("%H:%M · %m月%d日"))
        for item in self.state.todos:
            card = self._card_widgets.get(item.id)
            if card is not None:
                card.refresh_visual(is_time_range_active(item.time_range, now))
        self.notes_panel.refresh_active_context()

    def _on_note_changed(self) -> None:
        new_note = self.note_edit.text().strip()
        self.note_edit.setCursorPosition(0)
        if new_note != self.state.note:
            self.state.note = new_note
            save_state(self.state)

    def _add_from_quick_input(self) -> None:
        raw = self.quick_input.text().strip()
        if not raw:
            return
        time_range, title, goal = parse_quick_input(raw)
        if not title:
            return
        self.state.todos.append(TodoItem.create(title=title, time_range=time_range, goal=goal))
        self.quick_input.clear()
        save_state(self.state)
        self._render_todos()
        # 滚动到底部显示新添加项
        QTimer.singleShot(
            0,
            lambda: self.scroll_area.verticalScrollBar().setValue(
                self.scroll_area.verticalScrollBar().maximum()
            ),
        )

    def _on_item_toggled(self, item_id: str, checked: bool) -> None:
        for item in self.state.todos:
            if item.id == item_id:
                item.done = checked
                break
        save_state(self.state)
        self._update_progress_badge()

    def _on_item_edit(self, item_id: str) -> None:
        target = next((t for t in self.state.todos if t.id == item_id), None)
        if not target:
            return
        dialog = EditTodoDialog(target, self)
        dialog.setWindowFlag(Qt.WindowType.WindowStaysOnTopHint, True)
        if dialog.exec():
            tr, title, goal = dialog.get_values()
            target.time_range = tr
            target.title = title
            target.goal = goal
            save_state(self.state)
            self._render_todos()

    def _on_item_delete(self, item_id: str) -> None:
        self.state.todos = [t for t in self.state.todos if t.id != item_id]
        save_state(self.state)
        self._render_todos()

    def _on_item_move(self, item_id: str, delta: int) -> None:
        idx = next((i for i, t in enumerate(self.state.todos) if t.id == item_id), -1)
        if idx < 0:
            return
        new_idx = idx + delta
        if 0 <= new_idx < len(self.state.todos):
            self.state.todos[idx], self.state.todos[new_idx] = (
                self.state.todos[new_idx],
                self.state.todos[idx],
            )
            save_state(self.state)
            self._render_todos()

    def _clear_done_items(self) -> None:
        remaining = [t for t in self.state.todos if not t.done]
        if len(remaining) == len(self.state.todos):
            return
        self.state.todos = remaining
        save_state(self.state)
        self._render_todos()

    def open_bulk_import(self) -> None:
        dialog = BulkImportDialog(self)
        dialog.setWindowFlag(Qt.WindowType.WindowStaysOnTopHint, True)
        if dialog.exec():
            new_items, replace_all = dialog.get_result()
            if not new_items:
                return
            if replace_all:
                self.state.todos = new_items
            else:
                self.state.todos.extend(new_items)
            save_state(self.state)
            self._render_todos()

    # ---- 标题栏拖拽移动与大小保存 ----

    def _is_in_header(self, pos: QPoint) -> bool:
        header_rect = self.header_bar.geometry()
        mapped = self.container.mapFrom(self, pos)
        return header_rect.contains(mapped)

    def mousePressEvent(self, event: QMouseEvent) -> None:  # noqa: N802
        if event.button() == Qt.MouseButton.LeftButton and self._is_in_header(
            event.position().toPoint()
        ):
            self._drag_offset = event.globalPosition().toPoint() - self.frameGeometry().topLeft()
            event.accept()
            return
        super().mousePressEvent(event)

    def mouseMoveEvent(self, event: QMouseEvent) -> None:  # noqa: N802
        if self._drag_offset is not None and (event.buttons() & Qt.MouseButton.LeftButton):
            self.move(event.globalPosition().toPoint() - self._drag_offset)
            event.accept()
            return
        super().mouseMoveEvent(event)

    def mouseReleaseEvent(self, event: QMouseEvent) -> None:  # noqa: N802
        if self._drag_offset is not None:
            self._drag_offset = None
            self._save_geometry()
            event.accept()
            return
        super().mouseReleaseEvent(event)

    def mouseDoubleClickEvent(self, event: QMouseEvent) -> None:  # noqa: N802
        if event.button() == Qt.MouseButton.LeftButton and self._is_in_header(
            event.position().toPoint()
        ):
            self.toggle_collapsed()
            event.accept()
            return
        super().mouseDoubleClickEvent(event)

    def resizeEvent(self, event) -> None:  # noqa: N802
        super().resizeEvent(event)
        if not self._suppress_height_track and not self.state.collapsed and self.isVisible():
            self._expanded_height = max(self.MIN_EXPANDED_HEIGHT, self.height())

    def closeEvent(self, event) -> None:  # noqa: N802
        self.notes_panel.flush_pending_save()
        self._save_geometry()
        if self._tray:
            self._tray.hide()
        super().closeEvent(event)

    def quit_app(self) -> None:
        self.notes_panel.flush_pending_save()
        self._save_geometry()
        if self._tray:
            self._tray.hide()
        QApplication.quit()

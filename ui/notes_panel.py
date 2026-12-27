"""「随时记」Markdown 面板：按天归档、闪念快记（带时间与当前任务）、实时/源码双可写模式。"""

from __future__ import annotations

from datetime import date, timedelta
from typing import Callable, Optional

from PySide6.QtCore import Qt, QTimer
from PySide6.QtGui import QKeySequence, QShortcut
from PySide6.QtWidgets import (
    QApplication,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPushButton,
    QVBoxLayout,
    QWidget,
)

from notes_store import (
    NOTES_DIR,
    append_quick_note,
    ensure_note_file,
    get_note_path,
    load_note,
    open_path_in_os,
    save_note,
)
from ui.live_markdown import LiveMarkdownEditor


class NotesPanel(QWidget):
    """集成在主窗口内的 Markdown 随时记面板（支持实时排版编辑与源码编辑无缝切换）。"""

    def __init__(
        self,
        get_active_task: Callable[[], str],
        parent: Optional[QWidget] = None,
    ) -> None:
        super().__init__(parent)
        self._get_active_task = get_active_task
        self._current_day: date = date.today()
        self._loading: bool = False

        # 编辑防抖保存计时器（输入停止 450ms 后落盘）
        self._save_timer = QTimer(self)
        self._save_timer.setSingleShot(True)
        self._save_timer.setInterval(450)
        self._save_timer.timeout.connect(self._flush_editor_to_disk)

        self._copy_reset_timer = QTimer(self)
        self._copy_reset_timer.setSingleShot(True)
        self._copy_reset_timer.setInterval(1500)
        self._copy_reset_timer.timeout.connect(lambda: self.copy_btn.setText("复制MD"))

        self._build_ui()

        # Typora 同款快捷键：Ctrl+/ 一键切换实时预览模式与源码模式
        self._mode_shortcut = QShortcut(QKeySequence("Ctrl+/"), self)
        self._mode_shortcut.activated.connect(self.toggle_editor_mode)

        self.load_day(self._current_day)
        self.refresh_active_context()

    def _build_ui(self) -> None:
        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(8)

        # ---- 1. 日期切换与快捷操作工具栏 ----
        toolbar = QHBoxLayout()
        toolbar.setContentsMargins(0, 0, 0, 0)
        toolbar.setSpacing(4)

        self.prev_day_btn = QPushButton("‹", self)
        self.prev_day_btn.setObjectName("notesNavBtn")
        self.prev_day_btn.setFixedSize(24, 24)
        self.prev_day_btn.setToolTip("前一天")
        self.prev_day_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.prev_day_btn.clicked.connect(lambda: self._shift_day(-1))
        toolbar.addWidget(self.prev_day_btn)

        self.date_btn = QPushButton(self)
        self.date_btn.setObjectName("notesDateBtn")
        self.date_btn.setFixedHeight(24)
        self.date_btn.setToolTip("点击回到今天")
        self.date_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.date_btn.clicked.connect(self._go_today)
        toolbar.addWidget(self.date_btn)

        self.next_day_btn = QPushButton("›", self)
        self.next_day_btn.setObjectName("notesNavBtn")
        self.next_day_btn.setFixedSize(24, 24)
        self.next_day_btn.setToolTip("后一天")
        self.next_day_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.next_day_btn.clicked.connect(lambda: self._shift_day(1))
        toolbar.addWidget(self.next_day_btn)

        toolbar.addStretch(1)

        self.mode_btn = QPushButton("实时", self)
        self.mode_btn.setObjectName("notesModeBtn")
        self.mode_btn.setFixedHeight(24)
        self.mode_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.mode_btn.clicked.connect(self.toggle_editor_mode)
        toolbar.addWidget(self.mode_btn)

        self.copy_btn = QPushButton("复制MD", self)
        self.copy_btn.setObjectName("notesToolBtn")
        self.copy_btn.setFixedHeight(24)
        self.copy_btn.setToolTip("复制当天 Markdown 全文到剪贴板，方便晚上整理")
        self.copy_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.copy_btn.clicked.connect(self._copy_markdown)
        toolbar.addWidget(self.copy_btn)

        self.open_btn = QPushButton("打开", self)
        self.open_btn.setObjectName("notesToolBtn")
        self.open_btn.setFixedHeight(24)
        self.open_btn.setToolTip("用系统默认程序打开当天 .md 文件")
        self.open_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.open_btn.clicked.connect(self._open_current_file)
        toolbar.addWidget(self.open_btn)

        self.dir_btn = QPushButton("目录", self)
        self.dir_btn.setObjectName("notesToolBtn")
        self.dir_btn.setFixedHeight(24)
        self.dir_btn.setToolTip("打开随记 notes 文件夹")
        self.dir_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.dir_btn.clicked.connect(self._open_notes_dir)
        toolbar.addWidget(self.dir_btn)

        layout.addLayout(toolbar)

        # ---- 2. 当前关联任务上下文与保存状态条 ----
        ctx_row = QHBoxLayout()
        ctx_row.setContentsMargins(2, 0, 2, 0)
        ctx_row.setSpacing(6)

        self.context_label = QLabel("", self)
        self.context_label.setObjectName("notesContextLabel")
        ctx_row.addWidget(self.context_label, 1)

        self.save_status_label = QLabel("已就绪", self)
        self.save_status_label.setObjectName("notesStatusLabel")
        ctx_row.addWidget(self.save_status_label)

        layout.addLayout(ctx_row)

        # ---- 3. 轻量实时 Markdown 编辑器（实时/源码双模式皆可直接编辑） ----
        self.editor = LiveMarkdownEditor(self)
        self.editor.setObjectName("mdEditor")
        self.editor.setPlaceholderText(
            "直接用 Markdown 写笔记（实时渲染，光标移到哪行就展开哪行语法；Ctrl+/ 切源码）\n"
            "或在下方输入闪念回车，自动带时间与当前任务追加..."
        )
        self.editor.textChanged.connect(self._on_editor_changed)
        layout.addWidget(self.editor, 1)

        # ---- 4. 底部闪念快记输入栏 ----
        quick_row = QHBoxLayout()
        quick_row.setContentsMargins(0, 2, 0, 0)
        quick_row.setSpacing(6)

        self.quick_note_input = QLineEdit(self)
        self.quick_note_input.setObjectName("quickInput")
        self.quick_note_input.setPlaceholderText("随时记一条知识点，回车自动带时间+当前任务写入...")
        self.quick_note_input.returnPressed.connect(self._submit_quick_note)
        quick_row.addWidget(self.quick_note_input, 1)

        self.quick_add_btn = QPushButton("记", self)
        self.quick_add_btn.setObjectName("addBtn")
        self.quick_add_btn.setFixedSize(34, 34)
        self.quick_add_btn.setToolTip("追加到当前日期的 Markdown 随记")
        self.quick_add_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.quick_add_btn.clicked.connect(self._submit_quick_note)
        quick_row.addWidget(self.quick_add_btn)

        layout.addLayout(quick_row)

        self._sync_mode_button()

    # ---- 模式切换与读写 ----

    def _sync_mode_button(self) -> None:
        is_live = self.editor.live_mode
        self.mode_btn.setProperty("live", is_live)
        self.mode_btn.setText("实时" if is_live else "源码")
        self.mode_btn.setToolTip(
            "当前：实时排版编辑模式（点击或 Ctrl+/ 切换纯源码模式）"
            if is_live
            else "当前：纯 Markdown 源码模式（点击或 Ctrl+/ 切回实时排版模式）"
        )
        self.mode_btn.style().unpolish(self.mode_btn)
        self.mode_btn.style().polish(self.mode_btn)

    def toggle_editor_mode(self) -> None:
        self.editor.set_live_mode(not self.editor.live_mode)
        self._sync_mode_button()

    def _update_date_label(self) -> None:
        today = date.today()
        suffix = " · 今天" if self._current_day == today else ""
        self.date_btn.setText(f"{self._current_day.strftime('%Y-%m-%d')}{suffix}")
        self.open_btn.setToolTip(f"打开 {get_note_path(self._current_day)}")

    def load_day(self, day: date) -> None:
        self.flush_pending_save()
        self._current_day = day
        self._update_date_label()

        content = load_note(day)
        self._loading = True
        try:
            self.editor.setPlainText(content)
            # 初次加载未聚焦时保持所有行为干净渲染态
            if not self.editor.hasFocus() and self.editor.live_mode:
                self.editor.highlighter.set_active_block(-1)
        finally:
            self._loading = False

        self.save_status_label.setText("已保存" if content else "今日空白")

    def _shift_day(self, delta_days: int) -> None:
        self.load_day(self._current_day + timedelta(days=delta_days))

    def _go_today(self) -> None:
        self.load_day(date.today())

    def refresh_active_context(self) -> None:
        """刷新顶部显示的当前活跃时段任务名。"""
        task_name = self._get_active_task().strip()
        if task_name:
            self.context_label.setText(f"自动关联：{task_name}")
        else:
            self.context_label.setText("当前无进行中时段，快记将仅附带时间戳")

    def _on_editor_changed(self) -> None:
        if self._loading:
            return
        self.save_status_label.setText("保存中...")
        self._save_timer.start()

    def _flush_editor_to_disk(self) -> None:
        content = self.editor.toPlainText()
        path = get_note_path(self._current_day)
        if not content.strip() and not path.exists():
            self.save_status_label.setText("今日空白")
            return
        save_note(self._current_day, content)
        self.save_status_label.setText("已保存")

    def flush_pending_save(self) -> None:
        """切页、切日期或退出前立即落盘尚未保存的编辑。"""
        if self._save_timer.isActive():
            self._save_timer.stop()
            self._flush_editor_to_disk()

    def _submit_quick_note(self) -> None:
        raw = self.quick_note_input.text().strip()
        if not raw:
            return
        self.flush_pending_save()

        active_task = self._get_active_task() if self._current_day == date.today() else ""
        updated = append_quick_note(
            day=self._current_day,
            raw_text=raw,
            active_task=active_task,
        )
        self.quick_note_input.clear()

        self._loading = True
        try:
            self.editor.setPlainText(updated)
            if not self.editor.hasFocus() and self.editor.live_mode:
                self.editor.highlighter.set_active_block(-1)
        finally:
            self._loading = False

        self.save_status_label.setText("已记入")
        QTimer.singleShot(0, self._scroll_to_bottom)

    def _scroll_to_bottom(self) -> None:
        ed_bar = self.editor.verticalScrollBar()
        ed_bar.setValue(ed_bar.maximum())

    def _copy_markdown(self) -> None:
        self.flush_pending_save()
        text = self.editor.toPlainText()
        if not text.strip():
            return
        QApplication.clipboard().setText(text)
        self.copy_btn.setText("✓已复制")
        self._copy_reset_timer.start()

    def _open_current_file(self) -> None:
        self.flush_pending_save()
        path = ensure_note_file(self._current_day)
        open_path_in_os(path)

    def _open_notes_dir(self) -> None:
        self.flush_pending_save()
        NOTES_DIR.mkdir(parents=True, exist_ok=True)
        open_path_in_os(NOTES_DIR)

    def focus_quick_input(self) -> None:
        self.quick_note_input.setFocus()

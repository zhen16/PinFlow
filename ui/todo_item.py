"""单条待办卡片组件：支持时间段标签、当前时段高亮、勾选、编辑与删除。"""

from __future__ import annotations

from PySide6.QtCore import QRectF, Qt, Signal
from PySide6.QtGui import QColor, QMouseEvent, QPainter, QPainterPath, QPen
from PySide6.QtWidgets import (
    QCheckBox,
    QFrame,
    QHBoxLayout,
    QLabel,
    QPushButton,
    QSizePolicy,
    QVBoxLayout,
    QWidget,
)

from storage import TodoItem


class StyledCheckBox(QCheckBox):
    """自绘抗锯齿圆角复选框，勾选时显示清晰白色对勾。"""

    def __init__(self, parent: QWidget | None = None):
        super().__init__(parent)
        self.setFixedSize(20, 22)
        self.setCursor(Qt.CursorShape.PointingHandCursor)

    def paintEvent(self, event) -> None:  # noqa: N802
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)

        rect = QRectF(1.5, 3.0, 16.0, 16.0)
        if self.isChecked():
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor("#22c55e"))
            painter.drawRoundedRect(rect, 4.5, 4.5)

            pen = QPen(QColor("#ffffff"))
            pen.setWidthF(2.1)
            pen.setCapStyle(Qt.PenCapStyle.RoundCap)
            pen.setJoinStyle(Qt.PenJoinStyle.RoundJoin)
            painter.setPen(pen)

            path = QPainterPath()
            path.moveTo(5.2, 11.1)
            path.lineTo(8.3, 14.1)
            path.lineTo(13.8, 7.8)
            painter.drawPath(path)
        else:
            border_color = QColor("#38bdf8") if self.underMouse() else QColor(148, 163, 184, 150)
            painter.setPen(QPen(border_color, 1.5))
            painter.setBrush(QColor(15, 23, 42, 130))
            painter.drawRoundedRect(rect, 4.5, 4.5)
        painter.end()


class TodoItemWidget(QFrame):
    """显示单条带时间段与目标的待办卡片。"""

    toggled = Signal(str, bool)
    edit_requested = Signal(str)
    delete_requested = Signal(str)
    move_requested = Signal(str, int)  # (item_id, delta: -1 上移 / +1 下移)

    def __init__(self, item: TodoItem, is_active: bool = False, parent: QWidget | None = None):
        super().__init__(parent)
        self.item = item
        self._is_active = is_active
        self._hovered = False

        self.setObjectName("todoCard")
        self.setAttribute(Qt.WidgetAttribute.WA_StyledBackground, True)
        self.setCursor(Qt.CursorShape.PointingHandCursor)

        self._build_ui()
        self.refresh_visual(is_active)

    def _build_ui(self) -> None:
        root = QHBoxLayout(self)
        root.setContentsMargins(10, 8, 8, 8)
        root.setSpacing(8)

        # 左侧状态指示条（进行中时点亮）
        self.accent_bar = QFrame(self)
        self.accent_bar.setObjectName("accentBar")
        self.accent_bar.setFixedWidth(3)
        self.accent_bar.setSizePolicy(QSizePolicy.Policy.Fixed, QSizePolicy.Policy.Expanding)
        root.addWidget(self.accent_bar)

        # 勾选框
        self.checkbox = StyledCheckBox(self)
        self.checkbox.setObjectName("todoCheckbox")
        self.checkbox.setChecked(self.item.done)
        self.checkbox.toggled.connect(self._on_toggled)
        root.addWidget(self.checkbox, 0, Qt.AlignmentFlag.AlignTop)

        # 中间内容区
        content_col = QVBoxLayout()
        content_col.setContentsMargins(0, 0, 0, 0)
        content_col.setSpacing(3)

        # 第一行：时间标签 + 进行中徽章 + 操作按钮
        top_row = QHBoxLayout()
        top_row.setContentsMargins(0, 0, 0, 0)
        top_row.setSpacing(6)

        self.time_label = QLabel(self.item.time_range, self)
        self.time_label.setObjectName("timeBadge")
        self.time_label.setVisible(bool(self.item.time_range))
        top_row.addWidget(self.time_label)

        self.now_badge = QLabel("进行中", self)
        self.now_badge.setObjectName("nowBadge")
        self.now_badge.setVisible(False)
        top_row.addWidget(self.now_badge)

        top_row.addStretch(1)

        # 悬停操作按钮组
        self.actions_widget = QWidget(self)
        actions_layout = QHBoxLayout(self.actions_widget)
        actions_layout.setContentsMargins(0, 0, 0, 0)
        actions_layout.setSpacing(2)

        self.btn_up = self._make_action_btn("↑", "上移")
        self.btn_down = self._make_action_btn("↓", "下移")
        self.btn_edit = self._make_action_btn("✎", "编辑（或双击卡片）")
        self.btn_del = self._make_action_btn("×", "删除", danger=True)

        self.btn_up.clicked.connect(lambda: self.move_requested.emit(self.item.id, -1))
        self.btn_down.clicked.connect(lambda: self.move_requested.emit(self.item.id, 1))
        self.btn_edit.clicked.connect(lambda: self.edit_requested.emit(self.item.id))
        self.btn_del.clicked.connect(lambda: self.delete_requested.emit(self.item.id))

        for btn in (self.btn_up, self.btn_down, self.btn_edit, self.btn_del):
            actions_layout.addWidget(btn)

        self.actions_widget.setVisible(False)
        top_row.addWidget(self.actions_widget)

        # 如果既没有时间段，又未悬停，先仍保留按钮在标题右侧布局；当有时间段时单独放顶行
        self.title_label = QLabel(self.item.title, self)
        self.title_label.setObjectName("todoTitle")
        self.title_label.setWordWrap(True)
        self.title_label.setTextInteractionFlags(Qt.TextInteractionFlag.NoTextInteraction)

        if self.item.time_range:
            content_col.addLayout(top_row)
            content_col.addWidget(self.title_label)
        else:
            title_row = QHBoxLayout()
            title_row.setContentsMargins(0, 0, 0, 0)
            title_row.setSpacing(6)
            title_row.addWidget(self.title_label, 1)
            title_row.addWidget(self.actions_widget, 0, Qt.AlignmentFlag.AlignTop)
            content_col.addLayout(title_row)

        # 目标 / 副标题
        self.goal_label = QLabel(self.item.goal, self)
        self.goal_label.setObjectName("todoGoal")
        self.goal_label.setWordWrap(True)
        self.goal_label.setVisible(bool(self.item.goal))
        content_col.addWidget(self.goal_label)

        root.addLayout(content_col, 1)

    def _make_action_btn(self, text: str, tooltip: str, danger: bool = False) -> QPushButton:
        btn = QPushButton(text, self)
        btn.setObjectName("cardDangerBtn" if danger else "cardActionBtn")
        btn.setFixedSize(20, 20)
        btn.setToolTip(tooltip)
        btn.setCursor(Qt.CursorShape.PointingHandCursor)
        return btn

    def _on_toggled(self, checked: bool) -> None:
        self.item.done = checked
        self.refresh_visual(self._is_active)
        self.toggled.emit(self.item.id, checked)

    def refresh_visual(self, is_active: bool) -> None:
        """根据完成状态与当前时段状态更新样式属性。"""
        self._is_active = is_active
        active_highlight = is_active and not self.item.done

        self.setProperty("done", self.item.done)
        self.setProperty("active", active_highlight)
        self.accent_bar.setProperty("active", active_highlight)
        self.accent_bar.setProperty("done", self.item.done)
        self.title_label.setProperty("done", self.item.done)
        self.goal_label.setProperty("done", self.item.done)
        self.time_label.setProperty("active", active_highlight)
        self.time_label.setProperty("done", self.item.done)
        self.now_badge.setVisible(active_highlight)

        for widget in (
            self,
            self.accent_bar,
            self.title_label,
            self.goal_label,
            self.time_label,
        ):
            widget.style().unpolish(widget)
            widget.style().polish(widget)

    def enterEvent(self, event) -> None:  # noqa: N802
        self._hovered = True
        self.actions_widget.setVisible(True)
        super().enterEvent(event)

    def leaveEvent(self, event) -> None:  # noqa: N802
        self._hovered = False
        self.actions_widget.setVisible(False)
        super().leaveEvent(event)

    def mouseDoubleClickEvent(self, event: QMouseEvent) -> None:  # noqa: N802
        if event.button() == Qt.MouseButton.LeftButton:
            self.edit_requested.emit(self.item.id)
            event.accept()
            return
        super().mouseDoubleClickEvent(event)

"""批量导入日程弹窗与单条待办编辑弹窗。"""

from __future__ import annotations

from typing import List, Optional, Tuple

from PySide6.QtCore import Qt
from PySide6.QtWidgets import (
    QDialog,
    QFormLayout,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPlainTextEdit,
    QPushButton,
    QRadioButton,
    QVBoxLayout,
    QWidget,
)

from storage import TodoItem, normalize_time_range, parse_bulk_text


DIALOG_STYLE = """
QDialog {
    background-color: #161b26;
    color: #e6edf7;
    font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif;
    font-size: 13px;
}
QLabel {
    color: #cbd5e1;
}
QLabel#hintLabel {
    color: #94a3b8;
    font-size: 12px;
}
QLineEdit, QPlainTextEdit {
    background-color: #0f131c;
    color: #f1f5f9;
    border: 1px solid rgba(148, 163, 184, 0.25);
    border-radius: 8px;
    padding: 7px 9px;
    selection-background-color: #0284c7;
}
QLineEdit:focus, QPlainTextEdit:focus {
    border: 1px solid #38bdf8;
}
QRadioButton {
    color: #cbd5e1;
    spacing: 6px;
}
QPushButton {
    background-color: rgba(148, 163, 184, 0.14);
    color: #e2e8f0;
    border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 7px;
    padding: 6px 14px;
}
QPushButton:hover {
    background-color: rgba(148, 163, 184, 0.24);
}
QPushButton#primaryBtn {
    background-color: #0284c7;
    border: 1px solid #38bdf8;
    color: #ffffff;
    font-weight: 600;
}
QPushButton#primaryBtn:hover {
    background-color: #0369a1;
}
"""


class EditTodoDialog(QDialog):
    """编辑单条待办的时间段、任务标题与目标。"""

    def __init__(self, item: TodoItem, parent: QWidget | None = None):
        super().__init__(parent)
        self.setWindowTitle("编辑待办")
        self.setModal(True)
        self.setFixedWidth(380)
        self.setStyleSheet(DIALOG_STYLE)

        layout = QVBoxLayout(self)
        layout.setContentsMargins(16, 16, 16, 14)
        layout.setSpacing(12)

        form = QFormLayout()
        form.setSpacing(10)

        self.time_edit = QLineEdit(item.time_range, self)
        self.time_edit.setPlaceholderText("可选，例如 17:00~17:40")

        self.title_edit = QLineEdit(item.title, self)
        self.title_edit.setPlaceholderText("任务内容（必填）")

        self.goal_edit = QLineEdit(item.goal, self)
        self.goal_edit.setPlaceholderText("可选，任务目标或备注")

        form.addRow("时间段：", self.time_edit)
        form.addRow("任务名：", self.title_edit)
        form.addRow("目  标：", self.goal_edit)
        layout.addLayout(form)

        btn_row = QHBoxLayout()
        btn_row.addStretch(1)
        cancel_btn = QPushButton("取消", self)
        save_btn = QPushButton("保存", self)
        save_btn.setObjectName("primaryBtn")
        save_btn.setDefault(True)

        cancel_btn.clicked.connect(self.reject)
        save_btn.clicked.connect(self._on_save)

        btn_row.addWidget(cancel_btn)
        btn_row.addWidget(save_btn)
        layout.addLayout(btn_row)

        self.title_edit.setFocus()
        self.title_edit.selectAll()

    def _on_save(self) -> None:
        if not self.title_edit.text().strip():
            self.title_edit.setFocus()
            return
        self.accept()

    def get_values(self) -> Tuple[str, str, str]:
        return (
            normalize_time_range(self.time_edit.text()),
            self.title_edit.text().strip(),
            self.goal_edit.text().strip(),
        )


class BulkImportDialog(QDialog):
    """支持直接粘贴 Markdown 表格、网页复制表格或每行一条文本，一键解析导入。"""

    def __init__(self, parent: QWidget | None = None):
        super().__init__(parent)
        self.setWindowTitle("批量导入日程")
        self.setModal(True)
        self.resize(480, 380)
        self.setStyleSheet(DIALOG_STYLE)

        self._parsed_items: List[TodoItem] = []

        layout = QVBoxLayout(self)
        layout.setContentsMargins(16, 14, 16, 14)
        layout.setSpacing(10)

        hint = QLabel(
            "直接粘贴日程表格（Markdown 表格、网页复制的表格，或每行一条「时间 | 任务 | 目标」）：",
            self,
        )
        hint.setObjectName("hintLabel")
        hint.setWordWrap(True)
        layout.addWidget(hint)

        self.editor = QPlainTextEdit(self)
        self.editor.setPlaceholderText(
            "示例：\n"
            "09:00~10:30 | 核心学习 / 深度开发 | 优先推进今日最重要的一件事\n"
            "10:30~10:45 | 短暂休息 | 放松\n"
            "或直接粘贴含「时间 / 任务 / 目标」的表格文本..."
        )
        self.editor.textChanged.connect(self._update_preview)
        layout.addWidget(self.editor, 1)

        self.preview_label = QLabel("将识别 0 条任务", self)
        self.preview_label.setObjectName("hintLabel")
        layout.addWidget(self.preview_label)

        mode_row = QHBoxLayout()
        self.radio_replace = QRadioButton("替换当前全部待办", self)
        self.radio_append = QRadioButton("追加到现有列表末尾", self)
        self.radio_replace.setChecked(True)
        mode_row.addWidget(self.radio_replace)
        mode_row.addWidget(self.radio_append)
        mode_row.addStretch(1)
        layout.addLayout(mode_row)

        btn_row = QHBoxLayout()
        btn_row.addStretch(1)
        cancel_btn = QPushButton("取消", self)
        self.import_btn = QPushButton("导入", self)
        self.import_btn.setObjectName("primaryBtn")
        self.import_btn.setEnabled(False)

        cancel_btn.clicked.connect(self.reject)
        self.import_btn.clicked.connect(self.accept)

        btn_row.addWidget(cancel_btn)
        btn_row.addWidget(self.import_btn)
        layout.addLayout(btn_row)

    def _update_preview(self) -> None:
        self._parsed_items = parse_bulk_text(self.editor.toPlainText())
        count = len(self._parsed_items)
        self.preview_label.setText(f"已识别 {count} 条任务")
        self.import_btn.setEnabled(count > 0)

    def get_result(self) -> Tuple[List[TodoItem], bool]:
        """返回 (解析后的任务列表, 是否替换原列表)。"""
        return self._parsed_items, self.radio_replace.isChecked()

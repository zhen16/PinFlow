"""轻量级 Typora/Obsidian 风格实时 Markdown 编辑器（纯 Qt，无 WebEngine 依赖）。

核心机制：
- 底层基于 QTextEdit(acceptRichText=False)，始终保存 100% 纯 Markdown 文本。
- 实时模式（Live Preview）：
  - 标题（# ~ ######）实时放大加粗着色；输入 "# " 后光标进入正文即自动隐藏 "# "，
    光标移回行首 "# " 区域时立即展开供编辑。
  - 无序列表（- / * / +）、任务列表（- [ ] / - [x]）、引用块（> ）、分隔线（---）：
    通过 QPainter 在 viewport 精准自绘圆点、圆角复选框（支持鼠标直接点击勾选）、
    左侧引用竖线与横贯分隔线，底层文本依然保持标准 Markdown。
  - 行内粗体/斜体/粗斜体/删除线/行内代码/链接：
    按光标列位置精确控制显隐——仅当光标落在该语法片段内才显现符号，移开立刻渲染。
- 源码模式（Source Mode，Ctrl+/ 切换）：
  - 关闭隐藏装饰与自绘覆盖，展示完整原始 Markdown 符号与语法高亮。
"""

from __future__ import annotations

import re
from typing import List, Optional, Tuple

from PySide6.QtCore import QPoint, QRectF, Qt
from PySide6.QtGui import (
    QColor,
    QFont,
    QInputMethodEvent,
    QKeyEvent,
    QMouseEvent,
    QPainter,
    QPainterPath,
    QPen,
    QSyntaxHighlighter,
    QTextBlock,
    QTextCharFormat,
    QTextCursor,
    QTextDocument,
)
from PySide6.QtWidgets import QTextEdit, QWidget


# 块级语法正则
HEADING_RE = re.compile(r"^(#{1,6})(\s+)(.*)$")
TASK_RE = re.compile(r"^(\s*)([-*+])(\s+)(\[([ xX])\])(\s+)(.*)$")
BULLET_RE = re.compile(r"^(\s*)([-*+])(\s+)(.*)$")
ORDERED_RE = re.compile(r"^(\s*)(\d+\.)(\s+)(.*)$")
QUOTE_RE = re.compile(r"^(\s*)(>)(\s?)(.*)$")
FENCE_RE = re.compile(r"^\s*```(.*)$")
HR_RE = re.compile(r"^\s*(?:---+|\*\*\*+|___+)\s*$")

# 行内语法正则
INLINE_CODE_RE = re.compile(r"(`)([^`\n]+)(`)")
BOLD_ITALIC_RE = re.compile(r"(\*\*\*|___)([^\s*_](?:.*?[^\s*_])?)(\1)")
BOLD_RE = re.compile(r"(?<!\*)(\*\*|__)([^\s*_](?:.*?[^\s*_])?)(\1)(?!\*)")
STRIKE_RE = re.compile(r"(~~)([^~\n]+)(~~)")
ITALIC_RE = re.compile(r"(?<!\*|\w)(\*)([^\s*\n](?:[^*\n]*?[^\s*\n])?)(\*)(?!\*|\w)")
LINK_RE = re.compile(r"(\[)([^\]\n]+)(\]\()([^\)\n]+)(\))")

STATE_NORMAL = 0
STATE_CODE_BLOCK = 1


class LiveMarkdownHighlighter(QSyntaxHighlighter):
    """支持 Token 级光标动态显隐与源码高亮双模式的 Markdown 高亮器。"""

    def __init__(self, document: QTextDocument) -> None:
        super().__init__(document)
        self._live_mode: bool = True
        self._active_block_num: int = -1
        self._active_col: int = -1
        self._has_selection: bool = False
        self._init_formats()

    def _init_formats(self) -> None:
        self._mono_font_family = "Consolas"

        # 隐身压缩格式：用于隐藏行内/标题语法标记（极小字号 + 全透明，几乎不占宽度）
        self.fmt_hidden = QTextCharFormat()
        self.fmt_hidden.setForeground(QColor(0, 0, 0, 0))
        self.fmt_hidden.setFontPointSize(0.5)

        # 透明占位格式：保留原始宽度，让 viewport 的 QPainter 在同一位置自绘圆点/竖线/勾选框
        self.fmt_transparent_placeholder = QTextCharFormat()
        self.fmt_transparent_placeholder.setForeground(QColor(0, 0, 0, 0))

        # 可见语法符号格式（光标处或源码模式）
        self.fmt_syntax = QTextCharFormat()
        self.fmt_syntax.setForeground(QColor("#64748b"))

        # 标题层级格式
        self.heading_formats = {}
        heading_specs = {
            1: (16.5, "#f8fafc"),
            2: (14.2, "#bae6fd"),
            3: (12.2, "#38bdf8"),
            4: (11.2, "#7dd3fc"),
            5: (10.5, "#93c5fd"),
            6: (10.2, "#94a3b8"),
        }
        for level, (pt, color) in heading_specs.items():
            fmt = QTextCharFormat()
            fmt.setForeground(QColor(color))
            fmt.setFontWeight(QFont.Weight.Bold)
            fmt.setFontPointSize(pt)
            self.heading_formats[level] = fmt

        # 源码模式标题格式
        self.fmt_source_heading = QTextCharFormat()
        self.fmt_source_heading.setForeground(QColor("#38bdf8"))
        self.fmt_source_heading.setFontWeight(QFont.Weight.Bold)

        # 列表与引用格式
        self.fmt_list_marker = QTextCharFormat()
        self.fmt_list_marker.setForeground(QColor("#38bdf8"))
        self.fmt_list_marker.setFontWeight(QFont.Weight.Bold)

        self.fmt_task_done = QTextCharFormat()
        self.fmt_task_done.setForeground(QColor("#64748b"))
        self.fmt_task_done.setFontStrikeOut(True)

        self.fmt_quote_bar = QTextCharFormat()
        self.fmt_quote_bar.setForeground(QColor("#38bdf8"))
        self.fmt_quote_bar.setFontWeight(QFont.Weight.Bold)

        self.fmt_quote_text = QTextCharFormat()
        self.fmt_quote_text.setForeground(QColor("#94a3b8"))
        self.fmt_quote_text.setFontItalic(True)

        self.fmt_hr = QTextCharFormat()
        self.fmt_hr.setForeground(QColor("#475569"))

        # 代码块格式
        self.fmt_code_block = QTextCharFormat()
        self.fmt_code_block.setFontFamilies([self._mono_font_family, "Cascadia Mono", "monospace"])
        self.fmt_code_block.setForeground(QColor("#cbd5e1"))
        self.fmt_code_block.setBackground(QColor(10, 15, 28, 210))
        self.fmt_code_block.setFontPointSize(9.8)

        self.fmt_fence = QTextCharFormat()
        self.fmt_fence.setFontFamilies([self._mono_font_family, "Cascadia Mono", "monospace"])
        self.fmt_fence.setForeground(QColor("#475569"))
        self.fmt_fence.setFontPointSize(9.0)

        self.fmt_fence_dim = QTextCharFormat()
        self.fmt_fence_dim.setFontFamilies([self._mono_font_family, "Cascadia Mono", "monospace"])
        self.fmt_fence_dim.setForeground(QColor(100, 116, 139, 120))
        self.fmt_fence_dim.setFontPointSize(8.2)

        # 行内格式
        self.fmt_inline_code = QTextCharFormat()
        self.fmt_inline_code.setFontFamilies([self._mono_font_family, "Cascadia Mono", "monospace"])
        self.fmt_inline_code.setForeground(QColor("#fde68a"))
        self.fmt_inline_code.setBackground(QColor(51, 65, 85, 190))

        self.fmt_bold = QTextCharFormat()
        self.fmt_bold.setFontWeight(QFont.Weight.Bold)
        self.fmt_bold.setForeground(QColor("#f8fafc"))

        self.fmt_italic = QTextCharFormat()
        self.fmt_italic.setFontItalic(True)
        self.fmt_italic.setForeground(QColor("#cbd5e1"))

        self.fmt_bold_italic = QTextCharFormat()
        self.fmt_bold_italic.setFontWeight(QFont.Weight.Bold)
        self.fmt_bold_italic.setFontItalic(True)
        self.fmt_bold_italic.setForeground(QColor("#f8fafc"))

        self.fmt_strike = QTextCharFormat()
        self.fmt_strike.setFontStrikeOut(True)
        self.fmt_strike.setForeground(QColor("#64748b"))

        self.fmt_link_text = QTextCharFormat()
        self.fmt_link_text.setForeground(QColor("#38bdf8"))
        self.fmt_link_text.setFontUnderline(True)

    @property
    def live_mode(self) -> bool:
        return self._live_mode

    def set_live_mode(self, enabled: bool) -> None:
        if self._live_mode == enabled:
            return
        self._live_mode = enabled
        self.rehighlight()

    def set_cursor_location(
        self,
        block_num: int,
        col: int,
        has_selection: bool = False,
    ) -> None:
        """更新光标所在块与列位置，并仅局部重绘受影响的 1~2 行。"""
        if (
            block_num == self._active_block_num
            and col == self._active_col
            and has_selection == self._has_selection
        ):
            return

        old_num = self._active_block_num
        self._active_block_num = block_num
        self._active_col = col
        self._has_selection = has_selection

        if not self._live_mode:
            return

        doc = self.document()
        if old_num >= 0 and old_num != block_num:
            old_block: QTextBlock = doc.findBlockByNumber(old_num)
            if old_block.isValid():
                self.rehighlightBlock(old_block)
        if block_num >= 0:
            new_block: QTextBlock = doc.findBlockByNumber(block_num)
            if new_block.isValid():
                self.rehighlightBlock(new_block)

    def set_active_block(self, block_num: int) -> None:
        """兼容按行激活接口（block_num=-1 表示失焦纯预览态）。"""
        self.set_cursor_location(block_num, -1, False)

    def _is_cursor_in_range(self, block_num: int, start: int, end: int) -> bool:
        """判断光标是否落在当前行 [start, end] 范围内（有选区时整行展开）。"""
        if block_num != self._active_block_num:
            return False
        if self._has_selection:
            return True
        if self._active_col < 0:
            return True
        return start <= self._active_col <= end

    def highlightBlock(self, text: str) -> None:  # noqa: N802
        block_num = self.currentBlock().blockNumber()
        in_code_block = self.previousBlockState() == STATE_CODE_BLOCK

        # 1. 围栏代码块 ```
        if FENCE_RE.match(text):
            self.setCurrentBlockState(STATE_NORMAL if in_code_block else STATE_CODE_BLOCK)
            is_cur = block_num == self._active_block_num
            self.setFormat(
                0,
                len(text),
                self.fmt_fence if (not self._live_mode or is_cur) else self.fmt_fence_dim,
            )
            return

        if in_code_block:
            self.setCurrentBlockState(STATE_CODE_BLOCK)
            self.setFormat(0, len(text), self.fmt_code_block)
            return

        self.setCurrentBlockState(STATE_NORMAL)
        if not text:
            return

        # 2. 水平分隔线 --- / ***
        if HR_RE.match(text):
            if self._live_mode and block_num != self._active_block_num:
                self.setFormat(0, len(text), self.fmt_transparent_placeholder)
            else:
                self.setFormat(0, len(text), self.fmt_hr)
            return

        # 3. 标题 # ~ ######
        m_heading = HEADING_RE.match(text)
        if m_heading:
            level = len(m_heading.group(1))
            prefix_len = len(m_heading.group(1)) + len(m_heading.group(2))
            if self._live_mode:
                h_fmt = self.heading_formats[level]
                self.setFormat(prefix_len, len(text) - prefix_len, h_fmt)
                # 光标停在行首 "# " 标记区内（或有选区）时展开 #，进入正文打字时自动隐藏
                show_hash = self._is_cursor_in_range(block_num, 0, prefix_len) and (
                    self._active_col < prefix_len or not m_heading.group(3)
                )
                if show_hash:
                    marker = QTextCharFormat(h_fmt)
                    marker.setForeground(QColor("#64748b"))
                    self.setFormat(0, prefix_len, marker)
                else:
                    self.setFormat(0, prefix_len, self.fmt_hidden)
            else:
                self.setFormat(0, len(text), self.fmt_source_heading)
                self.setFormat(0, prefix_len, self.fmt_syntax)

            self._apply_inline(
                text,
                block_num=block_num,
                start_offset=prefix_len,
                base_fmt=self.heading_formats[level] if self._live_mode else None,
            )
            return

        # 4. 引用块 > ...
        m_quote = QUOTE_RE.match(text)
        if m_quote:
            bar_start = len(m_quote.group(1))
            bar_end = bar_start + len(m_quote.group(2)) + len(m_quote.group(3))
            if self._live_mode:
                # 实时模式下隐藏 ">" 原字符，由 viewport 自绘左侧亮青竖线
                self.setFormat(bar_start, 1, self.fmt_transparent_placeholder)
            else:
                self.setFormat(bar_start, 1, self.fmt_quote_bar)
            self.setFormat(bar_end, len(text) - bar_end, self.fmt_quote_text)
            self._apply_inline(text, block_num=block_num, start_offset=bar_end)
            return

        # 5. 任务列表 - [ ] / - [x]
        m_task = TASK_RE.match(text)
        if m_task:
            marker_start = len(m_task.group(1))
            box_end = m_task.end(4)
            is_done = m_task.group(5).lower() == "x"
            if self._live_mode:
                # 隐藏 "- [ ]" / "- [x]"，由 viewport 自绘可点击圆角勾选框
                self.setFormat(marker_start, box_end - marker_start, self.fmt_transparent_placeholder)
            else:
                self.setFormat(marker_start, box_end - marker_start, self.fmt_list_marker)

            if is_done:
                text_start = m_task.end(6)
                self.setFormat(text_start, len(text) - text_start, self.fmt_task_done)
            else:
                self._apply_inline(text, block_num=block_num, start_offset=m_task.end(6))
            return

        # 6. 无序列表 - / * / +
        m_bullet = BULLET_RE.match(text)
        if m_bullet:
            marker_start = len(m_bullet.group(1))
            marker_len = len(m_bullet.group(2))
            if self._live_mode:
                # 隐藏 "-"，由 viewport 原位自绘实心/空心圆点
                self.setFormat(marker_start, marker_len, self.fmt_transparent_placeholder)
            else:
                self.setFormat(marker_start, marker_len, self.fmt_list_marker)
            self._apply_inline(text, block_num=block_num, start_offset=m_bullet.end(3))
            return

        # 7. 有序列表 1. / 2.
        m_ordered = ORDERED_RE.match(text)
        if m_ordered:
            marker_start = len(m_ordered.group(1))
            marker_len = len(m_ordered.group(2))
            self.setFormat(marker_start, marker_len, self.fmt_list_marker)
            self._apply_inline(text, block_num=block_num, start_offset=m_ordered.end(3))
            return

        # 8. 普通段落行内语法
        self._apply_inline(text, block_num=block_num, start_offset=0)

    def _token_marker_fmt(self, block_num: int, start: int, end: int) -> QTextCharFormat:
        if not self._live_mode or self._is_cursor_in_range(block_num, start, end):
            return self.fmt_syntax
        return self.fmt_hidden

    def _apply_inline(
        self,
        text: str,
        block_num: int,
        start_offset: int,
        base_fmt: Optional[QTextCharFormat] = None,
    ) -> None:
        # 行内代码 `code`
        code_spans: List[Tuple[int, int]] = []
        for m in INLINE_CODE_RE.finditer(text, start_offset):
            code_spans.append((m.start(), m.end()))
            m_fmt = self._token_marker_fmt(block_num, m.start(), m.end())
            code_fmt = QTextCharFormat(self.fmt_inline_code)
            if base_fmt is not None and base_fmt.fontPointSize() > 0:
                code_fmt.setFontPointSize(max(9.5, base_fmt.fontPointSize() - 1.5))
            self.setFormat(m.start(1), 1, m_fmt)
            self.setFormat(m.start(2), len(m.group(2)), code_fmt)
            self.setFormat(m.start(3), 1, m_fmt)

        def inside_code(pos: int) -> bool:
            return any(s <= pos < e for s, e in code_spans)

        # 粗斜体 ***text***
        bold_italic_spans: List[Tuple[int, int]] = []
        for m in BOLD_ITALIC_RE.finditer(text, start_offset):
            if inside_code(m.start()):
                continue
            bold_italic_spans.append((m.start(), m.end()))
            m_fmt = self._token_marker_fmt(block_num, m.start(), m.end())
            self.setFormat(m.start(1), len(m.group(1)), m_fmt)
            self.setFormat(m.start(2), len(m.group(2)), self.fmt_bold_italic)
            self.setFormat(m.start(3), len(m.group(3)), m_fmt)

        def inside_bi(pos: int) -> bool:
            return any(s <= pos < e for s, e in bold_italic_spans)

        # 粗体 **text**
        for m in BOLD_RE.finditer(text, start_offset):
            if inside_code(m.start()) or inside_bi(m.start()):
                continue
            m_fmt = self._token_marker_fmt(block_num, m.start(), m.end())
            self.setFormat(m.start(1), len(m.group(1)), m_fmt)
            self.setFormat(m.start(2), len(m.group(2)), self.fmt_bold)
            self.setFormat(m.start(3), len(m.group(3)), m_fmt)

        # 删除线 ~~text~~
        for m in STRIKE_RE.finditer(text, start_offset):
            if inside_code(m.start()):
                continue
            m_fmt = self._token_marker_fmt(block_num, m.start(), m.end())
            self.setFormat(m.start(1), len(m.group(1)), m_fmt)
            self.setFormat(m.start(2), len(m.group(2)), self.fmt_strike)
            self.setFormat(m.start(3), len(m.group(3)), m_fmt)

        # 斜体 *text*
        for m in ITALIC_RE.finditer(text, start_offset):
            if inside_code(m.start()) or inside_bi(m.start()):
                continue
            m_fmt = self._token_marker_fmt(block_num, m.start(), m.end())
            self.setFormat(m.start(1), 1, m_fmt)
            self.setFormat(m.start(2), len(m.group(2)), self.fmt_italic)
            self.setFormat(m.start(3), 1, m_fmt)

        # 链接 [label](url)
        for m in LINK_RE.finditer(text, start_offset):
            if inside_code(m.start()):
                continue
            m_fmt = self._token_marker_fmt(block_num, m.start(), m.end())
            self.setFormat(m.start(1), 1, m_fmt)
            self.setFormat(m.start(2), len(m.group(2)), self.fmt_link_text)
            tail_start = m.start(3)
            tail_len = m.end(5) - tail_start
            self.setFormat(tail_start, tail_len, m_fmt)


class LiveMarkdownEditor(QTextEdit):
    """支持 Typora 风格实时自绘（圆点/复选框/引用条）与源码双可写模式的轻量编辑器。"""

    def __init__(self, parent: Optional[QWidget] = None) -> None:
        super().__init__(parent)
        self.setAcceptRichText(False)
        self.setTabChangesFocus(False)
        self.setLineWrapMode(QTextEdit.LineWrapMode.WidgetWidth)

        self._in_ime: bool = False
        self._task_checkbox_hits: List[Tuple[QRectF, int, int]] = []  # (rect, block_num, state_col)

        self.highlighter = LiveMarkdownHighlighter(self.document())
        self.cursorPositionChanged.connect(self._on_cursor_moved)

    @property
    def live_mode(self) -> bool:
        return self.highlighter.live_mode

    def set_live_mode(self, enabled: bool) -> None:
        self.highlighter.set_live_mode(enabled)
        if enabled:
            self._on_cursor_moved()
        self.viewport().update()

    def _on_cursor_moved(self) -> None:
        if self._in_ime:
            return
        cur = self.textCursor()
        self.highlighter.set_cursor_location(
            cur.blockNumber(),
            cur.positionInBlock(),
            cur.hasSelection(),
        )
        self.viewport().update()

    def inputMethodEvent(self, event: QInputMethodEvent) -> None:  # noqa: N802
        # 中文输入法组合打字期间暂缓局部重绘，选词上屏后立刻同步刷新
        self._in_ime = bool(event.preeditString())
        super().inputMethodEvent(event)
        if not self._in_ime and self.live_mode:
            self._on_cursor_moved()

    def focusOutEvent(self, event) -> None:  # noqa: N802
        if self.live_mode:
            self.highlighter.set_active_block(-1)
            self.viewport().update()
        super().focusOutEvent(event)

    def focusInEvent(self, event) -> None:  # noqa: N802
        super().focusInEvent(event)
        if self.live_mode:
            self._on_cursor_moved()

    def paintEvent(self, event) -> None:  # noqa: N802
        super().paintEvent(event)
        self._task_checkbox_hits.clear()
        if not self.live_mode:
            return

        painter = QPainter(self.viewport())
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)

        vp_height = self.viewport().height()
        vp_width = self.viewport().width()

        # 从当前视口顶部可见的第一个块开始遍历，避免全文扫描
        block = self.cursorForPosition(QPoint(0, 0)).block()
        active_block_num = self.highlighter._active_block_num

        while block.isValid():
            cur_start = QTextCursor(block)
            first_rect = self.cursorRect(cur_start)
            if first_rect.top() > vp_height + 24:
                break

            text = block.text()
            if block.userState() != STATE_CODE_BLOCK and text:
                # 1. 任务列表复选框 - [ ] / - [x]
                m_task = TASK_RE.match(text)
                if m_task:
                    marker_col = len(m_task.group(1))
                    box_end_col = m_task.end(4)
                    is_done = m_task.group(5).lower() == "x"
                    r_start = self._char_rect(block, marker_col)
                    r_end = self._char_rect(block, box_end_col)
                    cy = r_start.center().y()
                    cx = (r_start.left() + r_end.left()) / 2.0
                    box_rect = QRectF(cx - 7.0, cy - 7.0, 14.0, 14.0)
                    self._draw_task_checkbox(painter, box_rect, is_done)
                    self._task_checkbox_hits.append(
                        (box_rect.adjusted(-4, -4, 4, 4), block.blockNumber(), m_task.start(5))
                    )
                    block = block.next()
                    continue

                # 2. 无序列表圆点 - / * / +
                m_bullet = BULLET_RE.match(text)
                if m_bullet:
                    indent_spaces = len(m_bullet.group(1).expandtabs(2))
                    level = indent_spaces // 2
                    marker_col = len(m_bullet.group(1))
                    r_start = self._char_rect(block, marker_col)
                    r_after = self._char_rect(block, marker_col + 1)
                    cx = (r_start.left() + r_after.left()) / 2.0
                    cy = r_start.center().y() + 0.5
                    self._draw_bullet(painter, cx, cy, level)
                    block = block.next()
                    continue

                # 3. 引用块左侧亮青竖线 >
                m_quote = QUOTE_RE.match(text)
                if m_quote:
                    bar_col = len(m_quote.group(1))
                    r_start = self._char_rect(block, bar_col)
                    cur_end = QTextCursor(block)
                    cur_end.movePosition(QTextCursor.MoveOperation.EndOfBlock)
                    r_end = self.cursorRect(cur_end)
                    bar_rect = QRectF(
                        r_start.left() + 1.5,
                        r_start.top() + 2.0,
                        3.0,
                        max(14.0, (r_end.bottom() - r_start.top()) - 4.0),
                    )
                    painter.setPen(Qt.PenStyle.NoPen)
                    painter.setBrush(QColor("#38bdf8"))
                    painter.drawRoundedRect(bar_rect, 1.5, 1.5)
                    block = block.next()
                    continue

                # 4. 水平分隔线 --- / ***
                if HR_RE.match(text) and block.blockNumber() != active_block_num:
                    y = first_rect.center().y()
                    painter.setPen(QPen(QColor(148, 163, 184, 95), 1.2))
                    painter.drawLine(QPoint(8, int(y)), QPoint(vp_width - 12, int(y)))

            block = block.next()

        painter.end()

    def _char_rect(self, block: QTextBlock, col: int):
        cur = QTextCursor(block)
        cur.setPosition(block.position() + min(col, len(block.text())))
        return self.cursorRect(cur)

    @staticmethod
    def _draw_bullet(painter: QPainter, cx: float, cy: float, level: int) -> None:
        if level == 0:
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor("#38bdf8"))
            painter.drawEllipse(QRectF(cx - 2.9, cy - 2.9, 5.8, 5.8))
        elif level == 1:
            painter.setPen(QPen(QColor("#7dd3fc"), 1.3))
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.drawEllipse(QRectF(cx - 2.7, cy - 2.7, 5.4, 5.4))
        else:
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor("#94a3b8"))
            painter.drawRoundedRect(QRectF(cx - 2.4, cy - 2.4, 4.8, 4.8), 1.0, 1.0)

    @staticmethod
    def _draw_task_checkbox(painter: QPainter, rect: QRectF, checked: bool) -> None:
        if checked:
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor("#22c55e"))
            painter.drawRoundedRect(rect, 3.5, 3.5)

            pen = QPen(QColor("#ffffff"), 1.8)
            pen.setCapStyle(Qt.PenCapStyle.RoundCap)
            pen.setJoinStyle(Qt.PenJoinStyle.RoundJoin)
            painter.setPen(pen)
            path = QPainterPath()
            path.moveTo(rect.left() + 3.2, rect.top() + 7.2)
            path.lineTo(rect.left() + 6.0, rect.top() + 10.0)
            path.lineTo(rect.left() + 10.8, rect.top() + 4.4)
            painter.drawPath(path)
        else:
            painter.setPen(QPen(QColor(148, 163, 184, 170), 1.4))
            painter.setBrush(QColor(15, 23, 42, 160))
            painter.drawRoundedRect(rect, 3.5, 3.5)

    def mousePressEvent(self, event: QMouseEvent) -> None:  # noqa: N802
        # 支持实时模式下直接点击任务复选框切换 [ ] <-> [x]
        if self.live_mode and event.button() == Qt.MouseButton.LeftButton:
            pt = event.position()
            for hit_rect, block_num, state_col in self._task_checkbox_hits:
                if hit_rect.contains(pt):
                    self._toggle_task_at(block_num, state_col)
                    event.accept()
                    return
        super().mousePressEvent(event)

    def _toggle_task_at(self, block_num: int, state_col: int) -> None:
        block = self.document().findBlockByNumber(block_num)
        if not block.isValid():
            return
        text = block.text()
        if state_col >= len(text):
            return
        cur = QTextCursor(block)
        cur.setPosition(block.position() + state_col)
        cur.movePosition(QTextCursor.MoveOperation.Right, QTextCursor.MoveMode.KeepAnchor, 1)
        new_ch = " " if text[state_col].lower() == "x" else "x"
        cur.insertText(new_ch)
        self.viewport().update()

    def keyPressEvent(self, event: QKeyEvent) -> None:  # noqa: N802
        key = event.key()
        mods = event.modifiers()

        # Tab：插入 2 空格缩进（列表行在行首加缩进以实现子列表层级）
        if key == Qt.Key.Key_Tab and not mods:
            cur = self.textCursor()
            block_text = cur.block().text()
            if BULLET_RE.match(block_text) or TASK_RE.match(block_text) or ORDERED_RE.match(block_text):
                cur.movePosition(QTextCursor.MoveOperation.StartOfBlock)
                cur.insertText("  ")
            else:
                self.insertPlainText("  ")
            event.accept()
            return

        # Shift+Tab：取消当前行前 2 个空格缩进
        if key == Qt.Key.Key_Backtab:
            cursor = self.textCursor()
            cursor.movePosition(QTextCursor.MoveOperation.StartOfBlock)
            block_text = cursor.block().text()
            if block_text.startswith("  "):
                cursor.movePosition(QTextCursor.MoveOperation.Right, QTextCursor.MoveMode.KeepAnchor, 2)
                cursor.removeSelectedText()
            elif block_text.startswith("\t") or block_text.startswith(" "):
                cursor.movePosition(QTextCursor.MoveOperation.Right, QTextCursor.MoveMode.KeepAnchor, 1)
                cursor.removeSelectedText()
            event.accept()
            return

        # 回车智能续写列表与引用
        if key in (Qt.Key.Key_Return, Qt.Key.Key_Enter) and not mods:
            if self._handle_smart_enter():
                event.accept()
                return

        super().keyPressEvent(event)

    def _handle_smart_enter(self) -> bool:
        cursor = self.textCursor()
        if cursor.hasSelection():
            return False

        block_text = cursor.block().text()
        if cursor.positionInBlock() == 0:
            return False

        m_task = TASK_RE.match(block_text)
        if m_task:
            if not m_task.group(7).strip():
                self._clear_current_line(cursor)
                return True
            prefix = f"{m_task.group(1)}{m_task.group(2)} [ ] "
            cursor.insertText(f"\n{prefix}")
            return True

        m_bullet = BULLET_RE.match(block_text)
        if m_bullet:
            if not m_bullet.group(4).strip():
                self._clear_current_line(cursor)
                return True
            prefix = f"{m_bullet.group(1)}{m_bullet.group(2)} "
            cursor.insertText(f"\n{prefix}")
            return True

        m_ord = ORDERED_RE.match(block_text)
        if m_ord:
            if not m_ord.group(4).strip():
                self._clear_current_line(cursor)
                return True
            next_num = int(m_ord.group(2).rstrip(".")) + 1
            prefix = f"{m_ord.group(1)}{next_num}. "
            cursor.insertText(f"\n{prefix}")
            return True

        m_quote = QUOTE_RE.match(block_text)
        if m_quote:
            if not m_quote.group(4).strip():
                self._clear_current_line(cursor)
                return True
            prefix = f"{m_quote.group(1)}> "
            cursor.insertText(f"\n{prefix}")
            return True

        return False

    @staticmethod
    def _clear_current_line(cursor: QTextCursor) -> None:
        cursor.movePosition(QTextCursor.MoveOperation.StartOfBlock)
        cursor.movePosition(QTextCursor.MoveOperation.EndOfBlock, QTextCursor.MoveMode.KeepAnchor)
        cursor.removeSelectedText()

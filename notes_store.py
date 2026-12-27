"""按天归档的 Markdown 随记存储与闪念快记追加模块。"""

from __future__ import annotations

import os
import re
from datetime import date, datetime
from pathlib import Path
from typing import Optional


NOTES_DIR = Path(__file__).resolve().parent / "notes"


def get_note_path(day: date, notes_dir: Path = NOTES_DIR) -> Path:
    """获取指定日期对应的 Markdown 文件路径。"""
    return notes_dir / f"{day.strftime('%Y-%m-%d')}.md"


def build_daily_header(day: date) -> str:
    """生成每日 Markdown 文件的默认一级标题头。"""
    return f"# {day.strftime('%Y-%m-%d')} 学习随记\n\n"


def load_note(day: date, notes_dir: Path = NOTES_DIR) -> str:
    """读取指定日期的 Markdown 内容；文件不存在时返回空字符串。"""
    path = get_note_path(day, notes_dir)
    if not path.exists():
        return ""
    try:
        return path.read_text(encoding="utf-8")
    except Exception:
        return ""


def save_note(day: date, content: str, notes_dir: Path = NOTES_DIR) -> Path:
    """原子化保存 Markdown 内容到按天归档的 .md 文件。"""
    notes_dir.mkdir(parents=True, exist_ok=True)
    path = get_note_path(day, notes_dir)
    tmp_path = path.with_suffix(".md.tmp")
    tmp_path.write_text(content, encoding="utf-8")
    os.replace(tmp_path, path)
    return path


def _format_entry_body(raw_text: str) -> str:
    """将闪念输入整理为规范的 Markdown 列表项，保留用户已有的 Markdown 语法。"""
    text = raw_text.strip()
    if not text:
        return ""
    lines = text.splitlines()
    if len(lines) == 1:
        line = lines[0].strip()
        # 如果用户已经自己写了列表、标题、引用或代码块标记，不再重复加 "- "
        if re.match(r"^(?:[-*+]\s|\d+\.\s|#{1,6}\s|>\s|```)", line):
            return line
        return f"- {line}"

    # 多行内容：首行若无 Markdown 前缀则转为列表项，其余行保留原样
    first = lines[0].strip()
    if re.match(r"^(?:[-*+]\s|\d+\.\s|#{1,6}\s|>\s|```)", first):
        return text
    rest = "\n".join(f"  {ln}" if ln.strip() else "" for ln in lines[1:])
    return f"- {first}\n{rest}"


def _find_last_heading(content: str) -> str:
    """查找文档中最后一个 ### 级别小节标题（用于同分钟同任务智能归并）。"""
    last_heading = ""
    for line in reversed(content.splitlines()):
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("### "):
            last_heading = stripped
            break
        if stripped.startswith("#"):
            break
    return last_heading


def append_quick_note(
    day: date,
    raw_text: str,
    active_task: str = "",
    now: Optional[datetime] = None,
    notes_dir: Path = NOTES_DIR,
) -> str:
    """向指定日期的 Markdown 文档追加一条带时间戳（及当前时段任务名）的随记并保存。"""
    entry_body = _format_entry_body(raw_text)
    if not entry_body:
        return load_note(day, notes_dir)

    current = load_note(day, notes_dir)
    if not current.strip():
        current = build_daily_header(day)

    ts = (now or datetime.now()).strftime("%H:%M")
    task_label = active_task.strip()
    heading = f"### {ts} · {task_label}" if task_label else f"### {ts}"

    base = current.rstrip()
    last_heading = _find_last_heading(base)

    if last_heading == heading:
        # 同一分钟、同一任务下连续快记，直接归并到当前小节下方
        updated = f"{base}\n{entry_body}\n"
    else:
        sep = "\n\n" if base else ""
        updated = f"{base}{sep}{heading}\n{entry_body}\n"

    save_note(day, updated, notes_dir)
    return updated


def ensure_note_file(day: date, notes_dir: Path = NOTES_DIR) -> Path:
    """确保当天 .md 文件存在（用于外部编辑器打开前初始化）。"""
    path = get_note_path(day, notes_dir)
    if not path.exists():
        save_note(day, build_daily_header(day), notes_dir)
    return path


def open_path_in_os(path: Path) -> None:
    """在 Windows 上调用系统默认方式打开文件或文件夹。"""
    if hasattr(os, "startfile"):
        os.startfile(str(path))  # type: ignore[attr-defined]

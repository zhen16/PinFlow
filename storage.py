"""本地数据持久化、时间段匹配与批量日程解析模块。"""

from __future__ import annotations

import json
import os
import re
import uuid
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path
from typing import List, Optional, Tuple


DATA_DIR = Path(__file__).resolve().parent / "data"
DATA_FILE = DATA_DIR / "todos.json"

# 匹配类似 17:00~17:40 / 17:00-17:40 / 17:00～17:40 / 9:30—10:00 的时间段
TIME_RANGE_RE = re.compile(
    r"^\s*(\d{1,2})[:：](\d{2})\s*[~\-～—–至到]+\s*(\d{1,2})[:：](\d{2})\s*$"
)
LEADING_TIME_RANGE_RE = re.compile(
    r"^\s*(\d{1,2}[:：]\d{2}\s*[~\-～—–至到]+\s*\d{1,2}[:：]\d{2})\s+(.+)$"
)


@dataclass
class TodoItem:
    """单条待办数据结构。"""

    id: str
    title: str
    time_range: str = ""
    goal: str = ""
    done: bool = False

    @classmethod
    def create(
        cls,
        title: str,
        time_range: str = "",
        goal: str = "",
        done: bool = False,
    ) -> "TodoItem":
        return cls(
            id=uuid.uuid4().hex[:10],
            title=title.strip(),
            time_range=normalize_time_range(time_range),
            goal=goal.strip(),
            done=done,
        )


@dataclass
class AppState:
    """应用整体配置与待办列表。"""

    title: str = "今日计划"
    note: str = "专注完成今日核心目标，保持节奏、劳逸结合。"
    mode: str = "top"  # "top" = 置顶悬浮, "desktop" = 贴在桌面底层
    opacity: float = 0.94
    collapsed: bool = False
    geometry: dict = field(
        default_factory=lambda: {"x": None, "y": None, "w": 424, "h": 640}
    )
    todos: List[TodoItem] = field(default_factory=list)


def normalize_time_range(raw: str) -> str:
    """统一时间段格式为 HH:MM~HH:MM（若不是合法时间段则原样返回去首尾空白）。"""
    text = raw.strip()
    if not text:
        return ""
    m = TIME_RANGE_RE.match(text)
    if not m:
        return text
    sh, sm, eh, em = (int(m.group(i)) for i in range(1, 5))
    if 0 <= sh <= 23 and 0 <= sm <= 59 and 0 <= eh <= 23 and 0 <= em <= 59:
        return f"{sh:02d}:{sm:02d}~{eh:02d}:{em:02d}"
    return text


def is_time_range_active(time_range: str, now: Optional[datetime] = None) -> bool:
    """判断当前系统时间是否落在给定时间段内。"""
    if not time_range:
        return False
    m = TIME_RANGE_RE.match(time_range.strip())
    if not m:
        return False
    sh, sm, eh, em = (int(m.group(i)) for i in range(1, 5))
    if not (0 <= sh <= 23 and 0 <= sm <= 59 and 0 <= eh <= 23 and 0 <= em <= 59):
        return False

    current = now or datetime.now()
    cur_min = current.hour * 60 + current.minute
    start_min = sh * 60 + sm
    end_min = eh * 60 + em

    if start_min <= end_min:
        return start_min <= cur_min < end_min
    # 兼容跨午夜时段（如 23:30~00:30）
    return cur_min >= start_min or cur_min < end_min


def parse_quick_input(raw: str) -> Tuple[str, str, str]:
    """解析底部快速输入：支持 '时间 | 任务 | 目标' 或 '时间 任务' 或纯任务。"""
    text = raw.strip()
    if not text:
        return "", "", ""

    # 支持竖线分段
    if "|" in text or "｜" in text:
        parts = [p.strip() for p in re.split(r"[|｜]", text)]
        parts = [p for p in parts if p != ""]
        if len(parts) >= 3:
            if TIME_RANGE_RE.match(parts[0]):
                return normalize_time_range(parts[0]), parts[1], " ".join(parts[2:])
            return "", parts[0], " ".join(parts[1:])
        if len(parts) == 2:
            if TIME_RANGE_RE.match(parts[0]):
                return normalize_time_range(parts[0]), parts[1], ""
            return "", parts[0], parts[1]
        if len(parts) == 1:
            return "", parts[0], ""

    # 支持 "17:00~17:40 任务名称"
    m = LEADING_TIME_RANGE_RE.match(text)
    if m:
        return normalize_time_range(m.group(1)), m.group(2).strip(), ""

    return "", text, ""


def _is_header_row(cols: List[str]) -> bool:
    """识别常见表头行，避免把表头导入成待办。"""
    joined = "".join(c.strip().lower() for c in cols)
    header_keywords = (
        "时间你的任务目标",
        "时间任务目标",
        "时间事项备注",
        "timetaskgoal",
        "时间计划目标",
    )
    if any(k in joined for k in header_keywords):
        return True
    # 识别 Markdown 分隔线，如 |---|---|---|
    if all(re.fullmatch(r"[:\-\s]+", c or "-") for c in cols):
        return True
    return False


def parse_bulk_text(raw: str) -> List[TodoItem]:
    """解析 Markdown 表格、Tab 分隔表格或普通多行文本为待办列表。"""
    items: List[TodoItem] = []
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped:
            continue

        # 跳过纯 Markdown 表格分隔行
        if re.fullmatch(r"[\|\s:\-]+", stripped):
            continue

        cols: List[str] = []
        if "\t" in stripped:
            cols = [c.strip() for c in stripped.split("\t")]
        elif "|" in stripped or "｜" in stripped:
            trimmed = stripped.strip("|｜")
            cols = [c.strip() for c in re.split(r"[|｜]", trimmed)]

        if len(cols) >= 2:
            if _is_header_row(cols):
                continue
            first = cols[0]
            second = cols[1]
            third = cols[2] if len(cols) >= 3 else ""

            if TIME_RANGE_RE.match(first):
                if second:
                    items.append(TodoItem.create(title=second, time_range=first, goal=third))
            else:
                if first:
                    items.append(TodoItem.create(title=first, time_range="", goal=second))
            continue

        # 去掉常见的 Markdown 无序列表前缀（- / * / - [ ]）
        cleaned = re.sub(r"^[-*•]\s*(\[[ xX]\]\s*)?", "", stripped).strip()
        if not cleaned:
            continue
        tr, title, goal = parse_quick_input(cleaned)
        if title:
            items.append(TodoItem.create(title=title, time_range=tr, goal=goal))

    return items


def build_default_state() -> AppState:
    """构建首次启动的通用示例数据。"""
    seed_rows = [
        ("09:00~10:30", "核心学习 / 深度开发", "优先推进今日最重要的一件事"),
        ("10:30~10:45", "短暂休息", "起身活动、喝水放松"),
        ("14:00~16:00", "源码阅读与技术实践", "随时切到「随时记」记录知识点"),
        ("21:00~21:30", "晚间复盘与整理", "整理当天 Markdown 随记并规划明天"),
    ]
    return AppState(
        todos=[
            TodoItem.create(title=title, time_range=tr, goal=goal)
            for tr, title, goal in seed_rows
        ]
    )


def load_state(path: Path = DATA_FILE) -> AppState:
    """从本地 JSON 加载状态；若文件不存在或损坏则回退到默认数据。"""
    if not path.exists():
        state = build_default_state()
        save_state(state, path)
        return state

    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        todos = [
            TodoItem(
                id=str(item.get("id") or uuid.uuid4().hex[:10]),
                title=str(item.get("title", "")).strip(),
                time_range=normalize_time_range(str(item.get("time_range", ""))),
                goal=str(item.get("goal", "")).strip(),
                done=bool(item.get("done", False)),
            )
            for item in raw.get("todos", [])
            if str(item.get("title", "")).strip()
        ]
        geom = raw.get("geometry") or {}
        mode = raw.get("mode", "top")
        if mode not in ("top", "desktop"):
            mode = "top"
        opacity = float(raw.get("opacity", 0.94))
        opacity = max(0.45, min(1.0, opacity))

        return AppState(
            title=str(raw.get("title") or "今日计划"),
            note=str(raw.get("note", "")),
            mode=mode,
            opacity=opacity,
            collapsed=bool(raw.get("collapsed", False)),
            geometry={
                "x": geom.get("x"),
                "y": geom.get("y"),
                "w": int(geom.get("w") or 400),
                "h": int(geom.get("h") or 620),
            },
            todos=todos,
        )
    except Exception:
        return build_default_state()


def save_state(state: AppState, path: Path = DATA_FILE) -> None:
    """原子化保存状态到本地 JSON，防止意外断电或崩溃损坏文件。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "title": state.title,
        "note": state.note,
        "mode": state.mode,
        "opacity": round(float(state.opacity), 2),
        "collapsed": bool(state.collapsed),
        "geometry": state.geometry,
        "todos": [asdict(item) for item in state.todos],
    }
    tmp_path = path.with_suffix(".json.tmp")
    tmp_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    os.replace(tmp_path, path)

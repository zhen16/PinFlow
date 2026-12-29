// ===============================================================================================
// 外部改动轻量行级差异计算 (editor/conflictDiff)
// ===============================================================================================
// 职责：对比当前未保存正文与磁盘最新版本，生成带少量上下文行的变更块（Hunk），供冲突预览弹层展示。
// 边界：纯函数零依赖，只做只读差异摘要，不承担合并写回逻辑。

export type DiffLineKind = "context" | "removed" | "added";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  currentLineNumber: number | null;
  diskLineNumber: number | null;
}

export interface DiffHunk {
  currentStart: number;
  diskStart: number;
  lines: DiffLine[];
}

export interface ConflictDiffResult {
  hunks: DiffHunk[];
  removedCount: number;
  addedCount: number;
}

const MAX_DP_CELLS = 2_000_000; // 防止超大文档导致 LCS 动态规划矩阵占用过多内存或卡顿

function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  return text.replace(/\r\n/g, "\n").split("\n");
}

function buildLineOps(currentLines: string[], diskLines: string[]): DiffLine[] {
  let prefix = 0;
  const minLen = Math.min(currentLines.length, diskLines.length);
  while (prefix < minLen && currentLines[prefix] === diskLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    currentLines[currentLines.length - 1 - suffix] === diskLines[diskLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({
      kind: "context",
      text: currentLines[i],
      currentLineNumber: i + 1,
      diskLineNumber: i + 1,
    });
  }

  const midA = currentLines.slice(prefix, currentLines.length - suffix);
  const midB = diskLines.slice(prefix, diskLines.length - suffix);

  if (midA.length === 0 && midB.length === 0) {
    return ops;
  }

  if (midA.length * midB.length > MAX_DP_CELLS) {
    // 超大文档退化为单块起止差异，避免阻塞主线程
    for (let i = 0; i < midA.length; i += 1) {
      ops.push({
        kind: "removed",
        text: midA[i],
        currentLineNumber: prefix + i + 1,
        diskLineNumber: null,
      });
    }
    for (let j = 0; j < midB.length; j += 1) {
      ops.push({
        kind: "added",
        text: midB[j],
        currentLineNumber: null,
        diskLineNumber: prefix + j + 1,
      });
    }
  } else {
    const rows = midA.length;
    const cols = midB.length;
    const width = cols + 1;
    const dp = new Uint32Array((rows + 1) * width);

    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = cols - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[i * width + j] = dp[(i + 1) * width + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * width + j];
          const right = dp[i * width + (j + 1)];
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      if (midA[i] === midB[j]) {
        ops.push({
          kind: "context",
          text: midA[i],
          currentLineNumber: prefix + i + 1,
          diskLineNumber: prefix + j + 1,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        ops.push({
          kind: "removed",
          text: midA[i],
          currentLineNumber: prefix + i + 1,
          diskLineNumber: null,
        });
        i += 1;
      } else {
        ops.push({
          kind: "added",
          text: midB[j],
          currentLineNumber: null,
          diskLineNumber: prefix + j + 1,
        });
        j += 1;
      }
    }
    while (i < rows) {
      ops.push({
        kind: "removed",
        text: midA[i],
        currentLineNumber: prefix + i + 1,
        diskLineNumber: null,
      });
      i += 1;
    }
    while (j < cols) {
      ops.push({
        kind: "added",
        text: midB[j],
        currentLineNumber: null,
        diskLineNumber: prefix + j + 1,
      });
      j += 1;
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const aIdx = currentLines.length - suffix + k;
    const bIdx = diskLines.length - suffix + k;
    ops.push({
      kind: "context",
      text: currentLines[aIdx],
      currentLineNumber: aIdx + 1,
      diskLineNumber: bIdx + 1,
    });
  }

  return ops;
}

/** 对比当前未保存文本与磁盘最新版本，仅抽出包含改动的区块（前后各保留 `contextLines` 行上下文）。 */
export function computeConflictDiff(
  currentText: string,
  diskText: string,
  contextLines = 2
): ConflictDiffResult {
  const ops = buildLineOps(splitLines(currentText), splitLines(diskText));
  let removedCount = 0;
  let addedCount = 0;
  const changedIndices: number[] = [];

  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].kind === "removed") {
      removedCount += 1;
      changedIndices.push(i);
    } else if (ops[i].kind === "added") {
      addedCount += 1;
      changedIndices.push(i);
    }
  }

  if (changedIndices.length === 0) {
    return { hunks: [], removedCount: 0, addedCount: 0 };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks: DiffHunk[] = ranges.map(({ start, end }) => {
    const lines = ops.slice(start, end + 1);
    const firstCurrent = lines.find((line) => line.currentLineNumber !== null)?.currentLineNumber ?? 1;
    const firstDisk = lines.find((line) => line.diskLineNumber !== null)?.diskLineNumber ?? 1;
    return {
      currentStart: firstCurrent,
      diskStart: firstDisk,
      lines,
    };
  });

  return { hunks, removedCount, addedCount };
}

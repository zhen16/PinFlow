#!/usr/bin/env bash
# ===============================================================================================
# Arolia 构建产物与缓存清理脚本 (Cleanup_Workspace.sh)
# ===============================================================================================
# 职责：按「构建缓存 / 打包成品 / 前端依赖」三个互斥层级扫描体积，支持交互式分级菜单与
#       命令行参数预览、确认和清理 Arolia 项目内的可再生产物。
# 边界：仅作用于本仓库固定白名单路径，不接受任意外部路径；不触碰源码、assets 图标原稿、
#       .orivale 文档，也不清理全局 Cargo / npm 共享缓存。

set -euo pipefail

# -----------------------------------------------------------------------------------------------
# 路径定位与项目根目录安全校验
# -----------------------------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TAURI_DIR="${PROJECT_ROOT}/src-tauri"
TARGET_DIR="${TAURI_DIR}/target"
BUNDLE_DIR="${TARGET_DIR}/bundle"

if [[ ! -f "${TAURI_DIR}/Cargo.toml" || ! -f "${PROJECT_ROOT}/package.json" ]]; then
  echo "错误：未检测到 Arolia 项目根目录标志文件（src-tauri/Cargo.toml 与 package.json）。" >&2
  echo "当前定位目录：${PROJECT_ROOT}" >&2
  exit 1
fi

# -----------------------------------------------------------------------------------------------
# 用法说明与通用辅助函数（兼容 macOS 自带 Bash 3.2）
# -----------------------------------------------------------------------------------------------

print_usage() {
  cat <<EOF
用法: ./scripts/Cleanup_Workspace.sh [分类] [选项]

说明：不传分类参数时进入交互式分级菜单，显示三层占用体积并由你选择要清理的项目。
      不触碰源码、assets 图标原稿、.orivale 文档及全局 Cargo / npm 共享缓存。

分类（可多选，互斥不重复统计）：
  --cache          构建缓存：dist/、dist-ssr/、src-tauri/gen/ 及 target/ 下除 bundle/ 外的全部内容
  --bundle         打包成品：src-tauri/target/bundle/
  --deps           前端依赖：node_modules/（清理后需重新运行 npm install）
  --all            以上三层全部清理

选项：
  --dry-run        仅预览待清理路径与预计释放空间，不实际删除
  -y, --yes        跳过删前二次确认（必须与至少一个分类参数配合使用）
  -h, --help       显示本帮助信息

示例：
  ./scripts/Cleanup_Workspace.sh                    # 启动交互式分级菜单
  ./scripts/Cleanup_Workspace.sh --dry-run          # 扫描并预览三层全部可清理项
  ./scripts/Cleanup_Workspace.sh --cache            # 确认后清理构建缓存，保留打包成品与前端依赖
  ./scripts/Cleanup_Workspace.sh --cache --bundle   # 确认后清理构建缓存与打包成品
  ./scripts/Cleanup_Workspace.sh --all --yes        # 直接清理全部三层
EOF
}

# 将字符串转为小写（Bash 3.2 不支持 ${var,,}）
to_lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

# 将 KB 数值格式化为可读体积（纯 awk，不依赖 bc / numfmt）
format_kb() {
  local kb="${1:-0}"
  awk -v kb="${kb}" 'BEGIN {
    if (kb <= 0) {
      printf "0 B"
    } else if (kb < 1024) {
      printf "%d KB", kb
    } else if (kb < 1048576) {
      printf "%.1f MB", kb / 1024
    } else {
      printf "%.2f GB", kb / 1048576
    }
  }'
}

# 计算单个文件或目录占用体积（单位：KB；不存在时输出 0）
get_path_kb() {
  local target_path="$1"
  if [[ ! -e "${target_path}" && ! -L "${target_path}" ]]; then
    printf '0\n'
    return 0
  fi

  local kb=""
  kb="$(du -sk -- "${target_path}" 2>/dev/null | awk 'NR==1 { print $1 }')"
  if [[ -z "${kb}" ]]; then
    kb="0"
  fi
  printf '%s\n' "${kb}"
}

# 将绝对路径转写为相对于项目根目录的展示路径（目录补斜杠）
format_display_path() {
  local abs_path="$1"
  local rel_path="${abs_path#${PROJECT_ROOT}/}"
  if [[ -d "${abs_path}" && ! -L "${abs_path}" ]]; then
    printf '%s/\n' "${rel_path}"
  else
    printf '%s\n' "${rel_path}"
  fi
}

# -----------------------------------------------------------------------------------------------
# 三个互斥层级的目标收集与体积统计
# -----------------------------------------------------------------------------------------------

CACHE_PATHS=()
CACHE_KB=0
BUNDLE_PATHS=()
BUNDLE_KB=0
DEPS_PATHS=()
DEPS_KB=0
TOTAL_KB=0

# 收集固定白名单内实际存在的路径并累加各层体积
collect_targets() {
  CACHE_PATHS=()
  CACHE_KB=0
  BUNDLE_PATHS=()
  BUNDLE_KB=0
  DEPS_PATHS=()
  DEPS_KB=0

  local p=""
  local kb=0

  # 1. 构建缓存（cache）：dist / dist-ssr / src-tauri/gen / src-tauri/target 下除 bundle 外全部一级条目
  for p in "${PROJECT_ROOT}/dist" "${PROJECT_ROOT}/dist-ssr" "${TAURI_DIR}/gen"; do
    if [[ -e "${p}" || -L "${p}" ]]; then
      CACHE_PATHS+=("${p}")
      kb="$(get_path_kb "${p}")"
      CACHE_KB=$((CACHE_KB + kb))
    fi
  done

  if [[ -d "${TARGET_DIR}" ]]; then
    local had_dotglob=0
    local had_nullglob=0
    if shopt -q dotglob; then had_dotglob=1; fi
    if shopt -q nullglob; then had_nullglob=1; fi

    shopt -s dotglob nullglob
    local entry=""
    local base=""
    for entry in "${TARGET_DIR}"/*; do
      base="$(basename "${entry}")"
      if [[ "${base}" == "." || "${base}" == ".." || "${base}" == "bundle" ]]; then
        continue
      fi
      CACHE_PATHS+=("${entry}")
      kb="$(get_path_kb "${entry}")"
      CACHE_KB=$((CACHE_KB + kb))
    done

    if [[ "${had_dotglob}" -eq 0 ]]; then shopt -u dotglob; fi
    if [[ "${had_nullglob}" -eq 0 ]]; then shopt -u nullglob; fi
  fi

  # 2. 打包成品（bundle）：src-tauri/target/bundle/
  if [[ -e "${BUNDLE_DIR}" || -L "${BUNDLE_DIR}" ]]; then
    BUNDLE_PATHS+=("${BUNDLE_DIR}")
    BUNDLE_KB="$(get_path_kb "${BUNDLE_DIR}")"
  fi

  # 3. 前端依赖（deps）：node_modules/
  if [[ -e "${PROJECT_ROOT}/node_modules" || -L "${PROJECT_ROOT}/node_modules" ]]; then
    DEPS_PATHS+=("${PROJECT_ROOT}/node_modules")
    DEPS_KB="$(get_path_kb "${PROJECT_ROOT}/node_modules")"
  fi

  TOTAL_KB=$((CACHE_KB + BUNDLE_KB + DEPS_KB))
}

# 汇总指定分类下的路径列表与总体积（写入全局变量 SELECTED_PATHS / SELECTED_KB）
SELECTED_PATHS=()
SELECTED_KB=0

build_selection() {
  local want_cache="$1"
  local want_bundle="$2"
  local want_deps="$3"

  SELECTED_PATHS=()
  SELECTED_KB=0

  local p=""
  if [[ "${want_cache}" -eq 1 ]]; then
    if [[ ${#CACHE_PATHS[@]} -gt 0 ]]; then
      for p in "${CACHE_PATHS[@]}"; do
        SELECTED_PATHS+=("${p}")
      done
    fi
    SELECTED_KB=$((SELECTED_KB + CACHE_KB))
  fi

  if [[ "${want_bundle}" -eq 1 ]]; then
    if [[ ${#BUNDLE_PATHS[@]} -gt 0 ]]; then
      for p in "${BUNDLE_PATHS[@]}"; do
        SELECTED_PATHS+=("${p}")
      done
    fi
    SELECTED_KB=$((SELECTED_KB + BUNDLE_KB))
  fi

  if [[ "${want_deps}" -eq 1 ]]; then
    if [[ ${#DEPS_PATHS[@]} -gt 0 ]]; then
      for p in "${DEPS_PATHS[@]}"; do
        SELECTED_PATHS+=("${p}")
      done
    fi
    SELECTED_KB=$((SELECTED_KB + DEPS_KB))
  fi
}

print_overview() {
  local cache_str bundle_str deps_str total_str
  cache_str="$(format_kb "${CACHE_KB}")"
  bundle_str="$(format_kb "${BUNDLE_KB}")"
  deps_str="$(format_kb "${DEPS_KB}")"
  total_str="$(format_kb "${TOTAL_KB}")"

  echo "============================================================"
  echo "  Arolia 构建产物与缓存清理"
  echo "============================================================"
  echo "  项目目录：${PROJECT_ROOT}"
  echo ""
  printf "  [1] 构建缓存   %10s   dist/、gen/、target/ 编译与图标缓存（保留成品）\n" "${cache_str}"
  printf "  [2] 打包成品   %10s   src-tauri/target/bundle/（各平台安装包与独立程序）\n" "${bundle_str}"
  printf "  [3] 前端依赖   %10s   node_modules/（清理后需执行 npm install 恢复）\n" "${deps_str}"
  echo "  ----------------------------------------------------------"
  printf "      可清理合计 %10s\n" "${total_str}"
  echo ""
  echo "  说明：不触碰源码、assets 图标原稿、.orivale 文档及全局 Cargo / npm 缓存。"
}

# 若 src-tauri/target 仅剩空目录或 .DS_Store，则一并移除空壳
cleanup_empty_target_dir() {
  if [[ ! -d "${TARGET_DIR}" ]]; then
    return 0
  fi

  local had_dotglob=0
  local had_nullglob=0
  if shopt -q dotglob; then had_dotglob=1; fi
  if shopt -q nullglob; then had_nullglob=1; fi

  shopt -s dotglob nullglob
  local remaining=("${TARGET_DIR}"/*)
  if [[ "${had_dotglob}" -eq 0 ]]; then shopt -u dotglob; fi
  if [[ "${had_nullglob}" -eq 0 ]]; then shopt -u nullglob; fi

  if [[ ${#remaining[@]} -eq 0 ]]; then
    rmdir "${TARGET_DIR}" 2>/dev/null || true
    echo "  已顺带移除空目录：src-tauri/target/"
    return 0
  fi

  if [[ ${#remaining[@]} -eq 1 && "$(basename "${remaining[0]}")" == ".DS_Store" ]]; then
    rm -f -- "${remaining[0]}"
    rmdir "${TARGET_DIR}" 2>/dev/null || true
    echo "  已顺带移除空目录：src-tauri/target/"
  fi
}

# -----------------------------------------------------------------------------------------------
# 命令行参数解析
# -----------------------------------------------------------------------------------------------

WANT_CACHE=0
WANT_BUNDLE=0
WANT_DEPS=0
DRY_RUN=0
ASSUME_YES=0
EXPLICIT_SELECTION=0

while [[ $# -gt 0 ]]; do
  arg_lower="$(to_lower "$1")"
  case "${arg_lower}" in
    --cache)
      WANT_CACHE=1
      EXPLICIT_SELECTION=1
      ;;
    --bundle)
      WANT_BUNDLE=1
      EXPLICIT_SELECTION=1
      ;;
    --deps)
      WANT_DEPS=1
      EXPLICIT_SELECTION=1
      ;;
    --all)
      WANT_CACHE=1
      WANT_BUNDLE=1
      WANT_DEPS=1
      EXPLICIT_SELECTION=1
      ;;
    --dry-run)
      DRY_RUN=1
      ;;
    -y|--yes)
      ASSUME_YES=1
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      echo "错误：未知参数 $1" >&2
      echo "运行 ./scripts/Cleanup_Workspace.sh --help 查看用法。" >&2
      exit 1
      ;;
  esac
  shift
done

if [[ "${ASSUME_YES}" -eq 1 && "${EXPLICIT_SELECTION}" -eq 0 ]]; then
  echo "错误：使用 -y / --yes 时必须显式指定清理分类（如 --cache、--bundle、--deps 或 --all），以防误删。" >&2
  exit 1
fi

# -----------------------------------------------------------------------------------------------
# 主流程：扫描 -> 选择 -> 预览 / 二次确认 -> 执行清理
# -----------------------------------------------------------------------------------------------

collect_targets

if [[ "${EXPLICIT_SELECTION}" -eq 0 ]]; then
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    # 仅传 --dry-run 时直接展示三层全部可清理路径与体积，不进入交互
    print_overview
    WANT_CACHE=1
    WANT_BUNDLE=1
    WANT_DEPS=1
  else
    print_overview
    echo ""
    echo "  输入编号（支持组合，如 1 2、1,2、all），或输入 0 / 直接回车退出。"
    echo ""
    read -r -p "请选择要清理的项目：" user_input || true
    echo ""

    # 统一将逗号替换为空格，方便逐项解析
    normalized="$(to_lower "${user_input//,/ }")"
    if [[ -z "${normalized}" ]]; then
      echo "已取消，未删除任何文件。"
      exit 0
    fi

    for token in ${normalized}; do
      case "${token}" in
        0|q|quit|exit)
          echo "已取消，未删除任何文件。"
          exit 0
          ;;
        1|cache)
          WANT_CACHE=1
          ;;
        2|bundle)
          WANT_BUNDLE=1
          ;;
        3|deps)
          WANT_DEPS=1
          ;;
        all)
          WANT_CACHE=1
          WANT_BUNDLE=1
          WANT_DEPS=1
          ;;
        *)
          echo "错误：无法识别的选项 \"${token}\"，未删除任何文件。" >&2
          exit 1
          ;;
      esac
    done
  fi
fi

build_selection "${WANT_CACHE}" "${WANT_BUNDLE}" "${WANT_DEPS}"

if [[ ${#SELECTED_PATHS[@]} -eq 0 ]]; then
  echo "所选层级当前没有可清理的内容。"
  exit 0
fi

echo "待清理清单（预计释放 $(format_kb "${SELECTED_KB}")）："
for target in "${SELECTED_PATHS[@]}"; do
  item_kb="$(get_path_kb "${target}")"
  printf "  - %-42s %10s\n" "$(format_display_path "${target}")" "$(format_kb "${item_kb}")"
done
echo ""

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "预览模式结束，未删除任何文件。"
  exit 0
fi

if [[ "${ASSUME_YES}" -eq 0 ]]; then
  read -r -p "确认删除以上内容？[y/N] " confirm || true
  confirm_lower="$(to_lower "${confirm}")"
  if [[ "${confirm_lower}" != "y" && "${confirm_lower}" != "yes" ]]; then
    echo "已取消，未删除任何文件。"
    exit 0
  fi
  echo ""
fi

for target in "${SELECTED_PATHS[@]}"; do
  rm -rf -- "${target}"
  echo "  已删除：$(format_display_path "${target}")"
done

cleanup_empty_target_dir

echo ""
echo "清理完成，预计已释放约 $(format_kb "${SELECTED_KB}")。"
echo "全局 Cargo / npm 共享依赖缓存未被触碰。"
if [[ "${WANT_DEPS}" -eq 1 ]]; then
  echo "提示：已清理 node_modules/，下次开发或打包前请先执行：npm install"
fi

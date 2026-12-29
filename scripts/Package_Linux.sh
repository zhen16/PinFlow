#!/usr/bin/env bash
# ===============================================================================================
# Arolia Linux 打包发布脚本 (Package_Linux.sh)
# ===============================================================================================
# 职责：构建 Tauri 2 Release 可执行程序，按需生成 .deb / .AppImage / .rpm 安装包，
#       并将独立二进制与安装包统一归档于 `src-tauri/target/bundle/Linux/`。
# 边界：仅负责 Linux 本机或已配置交叉工具链的打包流程，不触碰 macOS / Windows 目标。

set -euo pipefail

# -----------------------------------------------------------------------------------------------
# 路径与版本（以 src-tauri/Cargo.toml 为唯一版本源）
# -----------------------------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TAURI_DIR="${PROJECT_ROOT}/src-tauri"
BUNDLE_DIR="${TAURI_DIR}/target/bundle"
LINUX_BUNDLE_DIR="${BUNDLE_DIR}/Linux"
BINARY_NAME="Arolia"

VERSION="$(
  awk '
    /^\[package\]/ { in_pkg = 1; next }
    /^\[/ { in_pkg = 0 }
    in_pkg && /^version[[:space:]]*=/ {
      gsub(/.*=[[:space:]]*"|".*/, "")
      print
      exit
    }
  ' "${TAURI_DIR}/Cargo.toml"
)"

if [[ -z "${VERSION}" ]]; then
  echo "错误：无法从 src-tauri/Cargo.toml 读取版本号" >&2
  exit 1
fi

HOST_ARCH=""

# -----------------------------------------------------------------------------------------------
# 用法说明、环境检查与辅助函数
# -----------------------------------------------------------------------------------------------

print_usage() {
  cat <<EOF
用法: ./scripts/Package_Linux.sh [架构] [选项]

说明：独立可执行文件按架构归档于 src-tauri/target/bundle/Linux/<架构>/，
      .deb / .AppImage / .rpm 安装包平铺输出于 src-tauri/target/bundle/Linux/。

架构（默认按当前本机架构自动选择）：
  x64              Linux x86_64 版本（别名：x86_64 / amd64）
  arm64            Linux ARM64 版本（别名：aarch64）

选项（位置不限）：
  --bin-only       只生成独立可执行文件，跳过安装包封装
  --formats <列表> 逗号分隔的打包格式（默认：deb,appimage，可选：deb / appimage / rpm）
  -h, --help       显示本帮助信息

示例：
  ./scripts/Package_Linux.sh                        # 本机架构（独立程序 + deb + AppImage）
  ./scripts/Package_Linux.sh x64                    # x64（独立程序 + deb + AppImage）
  ./scripts/Package_Linux.sh arm64                  # ARM64（独立程序 + deb + AppImage）
  ./scripts/Package_Linux.sh --formats deb          # 仅打包 .deb
  ./scripts/Package_Linux.sh --formats appimage     # 仅打包 .AppImage
  ./scripts/Package_Linux.sh --formats deb,rpm      # 打包 .deb 与 .rpm
  ./scripts/Package_Linux.sh --bin-only             # 本机架构仅生成独立可执行文件
  ./scripts/Package_Linux.sh x64 --bin-only         # 仅生成 x64 独立可执行文件
  ./scripts/Package_Linux.sh --help                 # 显示本帮助信息
EOF
}

detect_host_arch() {
  local machine
  machine="$(uname -m)"
  case "${machine}" in
    x86_64|amd64)
      printf 'x64\n'
      ;;
    aarch64|arm64)
      printf 'arm64\n'
      ;;
    *)
      echo "错误：未识别的本机架构 ${machine}，请显式指定 x64 或 arm64" >&2
      exit 1
      ;;
  esac
}

require_tool() {
  local tool="$1"
  local hint="$2"
  if ! command -v "${tool}" >/dev/null 2>&1; then
    echo "错误：未找到命令 ${tool}。${hint}" >&2
    exit 1
  fi
}

require_rust_target() {
  local target="$1"
  if ! rustup target list --installed | grep -qx "${target}"; then
    echo "错误：缺少 Rust 编译目标 ${target}，请先执行：rustup target add ${target}" >&2
    exit 1
  fi
}

move_latest_package() {
  local source_dir="$1"
  local extension="$2"
  local destination="$3"

  if [[ ! -d "${source_dir}" ]]; then
    echo "错误：未找到打包输出目录 ${source_dir}" >&2
    exit 1
  fi

  local matched=""
  local file
  while IFS= read -r file; do
    matched="${file}"
    break
  done < <(ls -t "${source_dir}"/*"${extension}" 2>/dev/null || true)

  if [[ -z "${matched}" ]]; then
    echo "错误：在 ${source_dir} 中未找到 *${extension} 产物" >&2
    exit 1
  fi

  mv -f "${matched}" "${destination}"
  echo "    安装包：${destination}"
}

# -----------------------------------------------------------------------------------------------
# 构建与产物归档
# -----------------------------------------------------------------------------------------------

package_arch() {
  local arch_key="$1"
  local formats_csv="$2"
  local bin_only="$3"

  local arch_label=""
  local triple=""
  case "${arch_key}" in
    x64)
      arch_label="x64"
      triple="x86_64-unknown-linux-gnu"
      ;;
    arm64)
      arch_label="ARM64"
      triple="aarch64-unknown-linux-gnu"
      ;;
    *)
      echo "错误：不支持的架构 ${arch_key}" >&2
      exit 1
      ;;
  esac

  local is_host=0
  local release_dir=""
  if [[ "${arch_key}" == "${HOST_ARCH}" ]]; then
    is_host=1
    release_dir="${TAURI_DIR}/target/release"
  else
    require_rust_target "${triple}"
    release_dir="${TAURI_DIR}/target/${triple}/release"
  fi

  local intermediate_bundle_dir="${release_dir}/bundle"
  local release_bin="${release_dir}/${BINARY_NAME}"
  local arch_dir="${LINUX_BUNDLE_DIR}/${arch_label}"
  local standalone_bin="${arch_dir}/${BINARY_NAME}"

  local tauri_args=("build")
  if [[ "${bin_only}" -eq 1 ]]; then
    tauri_args+=("--no-bundle")
    echo "==> 仅构建 Linux 独立程序：${arch_label}..."
  else
    tauri_args+=("--bundles" "${formats_csv}")
    echo "==> 构建并打包 Linux ${arch_label}（格式：${formats_csv}）..."
  fi
  if [[ "${is_host}" -eq 0 ]]; then
    tauri_args+=("--target" "${triple}")
  fi

  (
    cd "${PROJECT_ROOT}"
    npm run tauri -- "${tauri_args[@]}"
  )

  if [[ ! -f "${release_bin}" ]]; then
    echo "错误：未找到 Release 可执行文件 ${release_bin}" >&2
    exit 1
  fi

  mkdir -p "${arch_dir}"
  cp "${release_bin}" "${standalone_bin}"
  chmod +x "${standalone_bin}"
  if [[ -f "${PROJECT_ROOT}/LICENSE" ]]; then
    cp "${PROJECT_ROOT}/LICENSE" "${arch_dir}/LICENSE"
  fi
  if [[ -f "${PROJECT_ROOT}/THIRD_PARTY_NOTICES.md" ]]; then
    cp "${PROJECT_ROOT}/THIRD_PARTY_NOTICES.md" "${arch_dir}/THIRD_PARTY_NOTICES.md"
  fi
  echo "    独立程序：${standalone_bin}"

  if [[ "${bin_only}" -eq 1 ]]; then
    return 0
  fi

  mkdir -p "${LINUX_BUNDLE_DIR}"
  local IFS=','
  local fmt
  for fmt in ${formats_csv}; do
    case "${fmt}" in
      deb)
        move_latest_package \
          "${intermediate_bundle_dir}/deb" \
          ".deb" \
          "${LINUX_BUNDLE_DIR}/Arolia_${VERSION}_Linux_${arch_label}.deb"
        ;;
      appimage)
        move_latest_package \
          "${intermediate_bundle_dir}/appimage" \
          ".AppImage" \
          "${LINUX_BUNDLE_DIR}/Arolia_${VERSION}_Linux_${arch_label}.AppImage"
        ;;
      rpm)
        move_latest_package \
          "${intermediate_bundle_dir}/rpm" \
          ".rpm" \
          "${LINUX_BUNDLE_DIR}/Arolia_${VERSION}_Linux_${arch_label}.rpm"
        ;;
      *)
        echo "错误：不支持的 Linux 打包格式 ${fmt}（可选：deb / appimage / rpm）" >&2
        exit 1
        ;;
    esac
  done

  rm -rf "${intermediate_bundle_dir}"
}

# -----------------------------------------------------------------------------------------------
# 命令行入口与参数解析
# -----------------------------------------------------------------------------------------------

main() {
  local arch=""
  local bin_only=0
  local formats="deb,appimage"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --bin-only)
        bin_only=1
        ;;
      --formats)
        if [[ $# -lt 2 ]]; then
          echo "错误：--formats 缺少参数值（例如：deb,appimage）" >&2
          exit 1
        fi
        formats="$2"
        shift
        ;;
      --formats=*)
        formats="${1#--formats=}"
        ;;
      -h|--help)
        print_usage
        exit 0
        ;;
      x64|x86_64|amd64)
        if [[ -n "${arch}" ]]; then
          echo "错误：重复指定架构参数（已有 ${arch}，又传入 $1）" >&2
          exit 1
        fi
        arch="x64"
        ;;
      arm64|aarch64)
        if [[ -n "${arch}" ]]; then
          echo "错误：重复指定架构参数（已有 ${arch}，又传入 $1）" >&2
          exit 1
        fi
        arch="arm64"
        ;;
      *)
        echo "错误：未知参数 $1" >&2
        print_usage >&2
        exit 1
        ;;
    esac
    shift
  done

  if [[ -z "${formats}" ]]; then
    echo "错误：--formats 不能为空" >&2
    exit 1
  fi

  HOST_ARCH="$(detect_host_arch)"
  if [[ -z "${arch}" ]]; then
    arch="${HOST_ARCH}"
  fi

  require_tool npm "请确认 Node.js 20+ 与 npm 已加入 PATH。"
  require_tool cargo "请确认 Rust 工具链已加入 PATH。"
  require_tool rustup "请确认 rustup 已安装并加入 PATH。"

  package_arch "${arch}" "${formats}" "${bin_only}"

  echo ""
  echo "Linux 打包完成，产物位于：${LINUX_BUNDLE_DIR}"
  ls -lh "${LINUX_BUNDLE_DIR}"
}

main "$@"

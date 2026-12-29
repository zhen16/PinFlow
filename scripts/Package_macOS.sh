#!/usr/bin/env bash
# ===============================================================================================
# Arolia macOS 打包发布脚本 (Package_macOS.sh)
# ===============================================================================================
# 职责：按指定架构（arm64 / x64 / universal / all）与模式（完整 DMG 或 --app-only）
#       构建 Tauri 2 Release `.app`，注入中文本地化、时间戳构建号、许可文件与原生 `Assets.car`
#       图标资产，并按需压制标准 `.dmg` 镜像。
# 边界：仅负责 macOS 本机打包，产物统一归档于 `src-tauri/target/bundle/macOS/`，不触碰其他平台。

set -euo pipefail

# -----------------------------------------------------------------------------------------------
# 路径、版本与构建号（以 src-tauri/Cargo.toml 为唯一版本源）
# -----------------------------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TAURI_DIR="${PROJECT_ROOT}/src-tauri"
BUNDLE_DIR="${TAURI_DIR}/target/bundle"
MACOS_BUNDLE_DIR="${BUNDLE_DIR}/macOS"
ICON_SOURCE="${PROJECT_ROOT}/assets/icons/App_Icon.png"
ICON_ICNS="${TAURI_DIR}/icons/icon.icns"
DOC_ICON_ICNS="${TAURI_DIR}/icons/markdown.icns"
APP_ICON_BUNDLE="${TAURI_DIR}/target/icons/AppIcon.icon"
APP_BUNDLE_NAME="Arolia.app"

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

BUILD_NUMBER="${AROLIA_BUILD_NUMBER:-$(date +%Y%m%d%H%M)}"
VOLUME_NAME="Arolia ${VERSION}"
HOST_ARCH=""

# -----------------------------------------------------------------------------------------------
# 用法说明、环境检查与工具定位
# -----------------------------------------------------------------------------------------------

print_usage() {
  cat <<EOF
用法: ./scripts/Package_macOS.sh [架构] [选项]

说明：.app 统一按架构归档于 src-tauri/target/bundle/macOS/<架构>/Arolia.app，
      .dmg 镜像统一平铺输出于 src-tauri/target/bundle/macOS/，互不覆盖。
      CFBundleVersion 默认使用当前时间戳（可通过 AROLIA_BUILD_NUMBER 覆盖）。

架构（默认按当前本机架构自动选择）：
  arm64       Apple Silicon 单架构（别名：aarch64 / apple-silicon）
  x64         Intel x86_64 单架构（别名：x86_64 / intel）
  universal   Apple Silicon + Intel 通用二进制
  all         同时构建 Apple Silicon、Intel 与 Universal 三个版本

选项（位置不限）：
  --app-only  只生成 .app，跳过 .dmg 镜像压制
  -h, --help  显示本帮助信息

示例：
  ./scripts/Package_macOS.sh                      # 自动匹配本机架构（.app + .dmg）
  ./scripts/Package_macOS.sh arm64                # Apple Silicon（.app + .dmg）
  ./scripts/Package_macOS.sh x64                  # Intel x86_64（.app + .dmg）
  ./scripts/Package_macOS.sh universal            # 通用二进制（.app + .dmg）
  ./scripts/Package_macOS.sh all                  # 生成三个架构的 .app 与对应 .dmg

  ./scripts/Package_macOS.sh --app-only           # 自动匹配本机架构，仅生成 .app
  ./scripts/Package_macOS.sh arm64 --app-only     # 仅生成 Apple Silicon 版 .app
  ./scripts/Package_macOS.sh x64 --app-only       # 仅生成 Intel 版 .app
  ./scripts/Package_macOS.sh universal --app-only # 仅生成通用二进制 .app
  ./scripts/Package_macOS.sh all --app-only       # 生成三个架构的 .app

  ./scripts/Package_macOS.sh --help               # 显示本帮助信息
EOF
}

detect_host_arch() {
  local machine
  machine="$(uname -m)"
  case "${machine}" in
    arm64|aarch64)
      printf 'arm64\n'
      ;;
    x86_64|amd64)
      printf 'x64\n'
      ;;
    *)
      echo "错误：未识别的本机架构 ${machine}，请显式指定 arm64 / x64 / universal / all" >&2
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

resolve_create_dmg() {
  local cached="${HOME}/Library/Caches/.cargo-packager/DMG/script/create-dmg"
  if [[ -x "${cached}" ]]; then
    printf '%s\n' "${cached}"
    return 0
  fi
  if command -v create-dmg >/dev/null 2>&1; then
    command -v create-dmg
    return 0
  fi
  echo "错误：未找到 create-dmg（既不在 cargo-packager 缓存目录，也不在 PATH 中）。" >&2
  echo "可执行 brew install create-dmg 或先通过 cargo-packager 缓存 create-dmg。" >&2
  exit 1
}

# -----------------------------------------------------------------------------------------------
# macOS 原生图标资产编目（Assets.car）生成
# -----------------------------------------------------------------------------------------------

prepare_app_icon_bundle() {
  if [[ ! -f "${ICON_SOURCE}" ]]; then
    echo "警告：未找到图标原稿 ${ICON_SOURCE}，跳过 AppIcon.icon 生成" >&2
    return 0
  fi

  local assets_dir="${APP_ICON_BUNDLE}/Assets"
  mkdir -p "${assets_dir}"

  local swift_cache_dir="${TAURI_DIR}/target/icons/swift-module-cache"
  mkdir -p "${swift_cache_dir}"

  # 使用系统自带 CoreGraphics / ImageIO 把带透明圆角的原稿合成到直角纯色底上，
  # 避免 macOS Icon Composer / Liquid Glass 二次裁角出现灰缝。
  swift -module-cache-path "${swift_cache_dir}" - "${ICON_SOURCE}" "${APP_ICON_BUNDLE}" <<'SWIFT'
import CoreGraphics
import Foundation
import ImageIO

let args = CommandLine.arguments
guard args.count == 3 else {
    fputs("用法错误：需要 <Icon.png> <AppIcon.icon>\n", stderr)
    exit(1)
}

let srcURL = URL(fileURLWithPath: args[1])
let bundleURL = URL(fileURLWithPath: args[2], isDirectory: true)
let assetsURL = bundleURL.appendingPathComponent("Assets", isDirectory: true)
let outImageURL = assetsURL.appendingPathComponent("AppIcon.png")
let outJsonURL = bundleURL.appendingPathComponent("icon.json")

guard let imgSource = CGImageSourceCreateWithURL(srcURL as CFURL, nil),
      let cgImage = CGImageSourceCreateImageAtIndex(imgSource, 0, nil) else {
    fputs("错误：无法读取图标原稿 \(srcURL.path)\n", stderr)
    exit(1)
}

let targetSize = 1024
guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else {
    fputs("错误：无法创建 sRGB 色彩空间\n", stderr)
    exit(1)
}

// 1. 先按目标尺寸绘制到 premultipliedLast 缓冲，方便采样边缘底色并合成满幅正方形
let bytesPerPixel = 4
let bytesPerRow = targetSize * bytesPerPixel
var srcBuf = [UInt8](repeating: 0, count: bytesPerRow * targetSize)

guard let drawCtx = CGContext(
    data: &srcBuf,
    width: targetSize,
    height: targetSize,
    bitsPerComponent: 8,
    bytesPerRow: bytesPerRow,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    fputs("错误：无法创建源位图上下文\n", stderr)
    exit(1)
}
drawCtx.interpolationQuality = .high
drawCtx.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetSize, height: targetSize))

func pixelAt(_ x: Int, _ y: Int) -> (r: Int, g: Int, b: Int, a: Int) {
    let idx = (y * targetSize + x) * 4
    return (Int(srcBuf[idx]), Int(srcBuf[idx + 1]), Int(srcBuf[idx + 2]), Int(srcBuf[idx + 3]))
}

// 2. 从四边内缩中点采样不透明背景色（无法采样时兜底深灰）
let inset = max(1, min(targetSize / 2, targetSize / 24))
let sampleCoords = [
    (targetSize / 2, inset),
    (targetSize / 2, targetSize - 1 - inset),
    (inset, targetSize / 2),
    (targetSize - 1 - inset, targetSize / 2),
]

var sumR = 0, sumG = 0, sumB = 0, count = 0
for (x, y) in sampleCoords {
    let p = pixelAt(x, y)
    if p.a >= 240 {
        let r = min(255, (p.r * 255 + p.a / 2) / p.a)
        let g = min(255, (p.g * 255 + p.a / 2) / p.a)
        let b = min(255, (p.b * 255 + p.a / 2) / p.a)
        sumR += r
        sumG += g
        sumB += b
        count += 1
    }
}

let bgR = count > 0 ? sumR / count : 0x17
let bgG = count > 0 ? sumG / count : 0x15
let bgB = count > 0 ? sumB / count : 0x15

// 3. 按预乘公式合成至纯色不透明直角画布（dst = srcPremul + bg * (255 - a) / 255）
var outBuf = [UInt8](repeating: 255, count: bytesPerRow * targetSize)
for i in stride(from: 0, to: srcBuf.count, by: 4) {
    let a = Int(srcBuf[i + 3])
    let invA = 255 - a
    outBuf[i]     = UInt8(min(255, Int(srcBuf[i])     + (bgR * invA + 127) / 255))
    outBuf[i + 1] = UInt8(min(255, Int(srcBuf[i + 1]) + (bgG * invA + 127) / 255))
    outBuf[i + 2] = UInt8(min(255, Int(srcBuf[i + 2]) + (bgB * invA + 127) / 255))
    outBuf[i + 3] = 255
}

guard let outCtx = CGContext(
    data: &outBuf,
    width: targetSize,
    height: targetSize,
    bitsPerComponent: 8,
    bytesPerRow: bytesPerRow,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
), let outCG = outCtx.makeImage() else {
    fputs("错误：无法生成合成后的 AppIcon 图像\n", stderr)
    exit(1)
}

try FileManager.default.createDirectory(at: assetsURL, withIntermediateDirectories: true)
guard let dest = CGImageDestinationCreateWithURL(outImageURL as CFURL, "public.png" as CFString, 1, nil) else {
    fputs("错误：无法创建 PNG 输出目标\n", stderr)
    exit(1)
}
CGImageDestinationAddImage(dest, outCG, nil)
guard CGImageDestinationFinalize(dest) else {
    fputs("错误：写入 AppIcon.png 失败\n", stderr)
    exit(1)
}

let json = String(
    format: """
{
  "fill" : {
    "solid" : "srgb:%.5f,%.5f,%.5f,1.00000"
  },
  "groups" : [
    {
      "layers" : [
        {
          "glass" : false,
          "image-name" : "AppIcon.png",
          "name" : "AppIcon"
        }
      ]
    }
  ],
  "supported-platforms" : {
    "squares" : [
      "macOS"
    ]
  }
}
""",
    Double(bgR) / 255.0,
    Double(bgG) / 255.0,
    Double(bgB) / 255.0
)
try (json + "\n").write(to: outJsonURL, atomically: true, encoding: .utf8)
SWIFT
}

compile_macos_asset_catalog() {
  local app_bundle_path="$1"

  prepare_app_icon_bundle

  if [[ ! -f "${APP_ICON_BUNDLE}/icon.json" ]] || ! xcrun --find actool >/dev/null 2>&1; then
    echo "警告：未检测到 Xcode actool 或 AppIcon.icon，保留传统 .icns 图标" >&2
    return 0
  fi

  local actool_out="${TAURI_DIR}/target/icons/actool_out"
  rm -rf "${actool_out}"
  mkdir -p "${actool_out}"

  echo "==> 编译原生 macOS Assets.car 图标资产..."
  local actool_log
  if ! actool_log="$(
    xcrun actool "${APP_ICON_BUNDLE}" \
      --compile "${actool_out}" \
      --app-icon AppIcon \
      --enable-on-demand-resources NO \
      --development-region en \
      --target-device mac \
      --minimum-deployment-target 13.0 \
      --platform macosx \
      --output-partial-info-plist "${actool_out}/partial.plist" 2>&1
  )"; then
    echo "${actool_log}" >&2
    return 1
  fi

  if [[ ! -f "${actool_out}/Assets.car" ]]; then
    echo "${actool_log}" >&2
    echo "错误：actool 未生成 Assets.car" >&2
    return 1
  fi

  cp "${actool_out}/Assets.car" "${app_bundle_path}/Contents/Resources/Assets.car"

  local info_plist="${app_bundle_path}/Contents/Info.plist"
  plist_set_string "${info_plist}" "CFBundleIconName" "AppIcon"
}

# -----------------------------------------------------------------------------------------------
# Info.plist 元数据、双语本地化与许可证嵌入
# -----------------------------------------------------------------------------------------------

plist_set_string() {
  local plist_path="$1"
  local key="$2"
  local value="$3"
  if /usr/libexec/PlistBuddy -c "Print :${key}" "${plist_path}" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c "Set :${key} ${value}" "${plist_path}"
  else
    /usr/libexec/PlistBuddy -c "Add :${key} string ${value}" "${plist_path}"
  fi
}

configure_macos_bundle_metadata() {
  local app_bundle_path="$1"
  local info_plist="${app_bundle_path}/Contents/Info.plist"
  local resources_dir="${app_bundle_path}/Contents/Resources"

  plist_set_string "${info_plist}" "CFBundleVersion" "${BUILD_NUMBER}"
  plist_set_string "${info_plist}" "CFBundleDevelopmentRegion" "zh_CN"

  if /usr/libexec/PlistBuddy -c "Print :CFBundleLocalizations" "${info_plist}" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c "Delete :CFBundleLocalizations" "${info_plist}"
  fi
  /usr/libexec/PlistBuddy -c "Add :CFBundleLocalizations array" "${info_plist}"
  /usr/libexec/PlistBuddy -c "Add :CFBundleLocalizations:0 string zh-Hans" "${info_plist}"
  /usr/libexec/PlistBuddy -c "Add :CFBundleLocalizations:1 string en" "${info_plist}"

  mkdir -p "${resources_dir}/zh-Hans.lproj" "${resources_dir}/en.lproj"

  if [[ -f "${DOC_ICON_ICNS}" ]]; then
    cp "${DOC_ICON_ICNS}" "${resources_dir}/markdown.icns"
    if /usr/libexec/PlistBuddy -c "Print :CFBundleDocumentTypes:0" "${info_plist}" >/dev/null 2>&1; then
      plist_set_string "${info_plist}" "CFBundleDocumentTypes:0:CFBundleTypeIconFile" "markdown.icns"
    fi
  fi

  if [[ -f "${PROJECT_ROOT}/LICENSE" ]]; then
    cp "${PROJECT_ROOT}/LICENSE" "${resources_dir}/LICENSE"
  fi
  if [[ -f "${PROJECT_ROOT}/THIRD_PARTY_NOTICES.md" ]]; then
    cp "${PROJECT_ROOT}/THIRD_PARTY_NOTICES.md" "${resources_dir}/THIRD_PARTY_NOTICES.md"
  fi
}

# -----------------------------------------------------------------------------------------------
# 分架构构建与 .app / .dmg 封装
# -----------------------------------------------------------------------------------------------

package_variant() {
  local tauri_target="$1"
  local arch_subdir="$2"
  local dmg_file_name="$3"
  local app_only="$4"
  local create_dmg_bin="$5"

  local target_label="${tauri_target:-host}"
  local built_app=""
  local intermediate_bundle_dir=""

  if [[ -z "${tauri_target}" ]]; then
    # 本机架构不传 --target，直接复用 src-tauri/target/release，避免重复建一份 target triple 目录
    echo "==> 构建 ${arch_subdir}/${APP_BUNDLE_NAME}（目标：${target_label}，复用 target/release，构建号：${BUILD_NUMBER}）..."
    (
      cd "${PROJECT_ROOT}"
      npm run tauri -- build --bundles app
    )
    intermediate_bundle_dir="${TAURI_DIR}/target/release/bundle"
    built_app="${intermediate_bundle_dir}/macos/${APP_BUNDLE_NAME}"
  else
    if [[ "${tauri_target}" == "universal-apple-darwin" ]]; then
      require_rust_target "aarch64-apple-darwin"
      require_rust_target "x86_64-apple-darwin"
    else
      require_rust_target "${tauri_target}"
    fi
    echo "==> 构建 ${arch_subdir}/${APP_BUNDLE_NAME}（目标：${target_label}，构建号：${BUILD_NUMBER}）..."
    (
      cd "${PROJECT_ROOT}"
      npm run tauri -- build --bundles app --target "${tauri_target}"
    )
    intermediate_bundle_dir="${TAURI_DIR}/target/${tauri_target}/release/bundle"
    built_app="${intermediate_bundle_dir}/macos/${APP_BUNDLE_NAME}"
  fi

  if [[ ! -d "${built_app}" ]]; then
    echo "错误：未找到构建产物 ${built_app}" >&2
    exit 1
  fi

  local dest_dir="${MACOS_BUNDLE_DIR}/${arch_subdir}"
  local dest_app="${dest_dir}/${APP_BUNDLE_NAME}"
  mkdir -p "${dest_dir}"
  rm -rf "${dest_app}"
  mv "${built_app}" "${dest_app}"
  rm -rf "${intermediate_bundle_dir}"

  configure_macos_bundle_metadata "${dest_app}"
  compile_macos_asset_catalog "${dest_app}"

  echo "==> 对 ${arch_subdir}/${APP_BUNDLE_NAME} 执行本地 ad-hoc 重签..."
  codesign --force --deep --sign - "${dest_app}"

  if [[ "${app_only}" -eq 1 ]]; then
    return 0
  fi

  local dmg_output_path="${MACOS_BUNDLE_DIR}/${dmg_file_name}"
  rm -f "${dmg_output_path}"
  echo "==> 压制镜像 ${dmg_file_name}（卷标：${VOLUME_NAME}）..."
  (
    cd "${dest_dir}"
    "${create_dmg_bin}" \
      --volname "${VOLUME_NAME}" \
      --volicon "${ICON_ICNS}" \
      --window-size 600 400 \
      --icon "${APP_BUNDLE_NAME}" 180 170 \
      --hide-extension "${APP_BUNDLE_NAME}" \
      --app-drop-link 480 170 \
      "${dmg_output_path}" \
      "${APP_BUNDLE_NAME}"
  )
}

run_arm64() {
  local app_only="$1"
  local create_dmg_bin="$2"
  local tauri_target=""
  if [[ "${HOST_ARCH}" != "arm64" ]]; then
    tauri_target="aarch64-apple-darwin"
  fi
  package_variant \
    "${tauri_target}" \
    "Apple_Silicon" \
    "Arolia_${VERSION}_macOS_Apple_Silicon.dmg" \
    "${app_only}" \
    "${create_dmg_bin}"
}

run_intel() {
  local app_only="$1"
  local create_dmg_bin="$2"
  local tauri_target=""
  if [[ "${HOST_ARCH}" != "x64" ]]; then
    tauri_target="x86_64-apple-darwin"
  fi
  package_variant \
    "${tauri_target}" \
    "Intel" \
    "Arolia_${VERSION}_macOS_Intel.dmg" \
    "${app_only}" \
    "${create_dmg_bin}"
}

run_universal() {
  local app_only="$1"
  local create_dmg_bin="$2"
  package_variant \
    "universal-apple-darwin" \
    "Universal" \
    "Arolia_${VERSION}_macOS_Universal.dmg" \
    "${app_only}" \
    "${create_dmg_bin}"
}

# -----------------------------------------------------------------------------------------------
# 命令行入口与参数解析
# -----------------------------------------------------------------------------------------------

main() {
  local mode=""
  local app_only=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --app-only)
        app_only=1
        ;;
      -h|--help)
        print_usage
        exit 0
        ;;
      arm64|aarch64|apple-silicon)
        if [[ -n "${mode}" ]]; then
          echo "错误：重复指定架构参数（已有 ${mode}，又传入 $1）" >&2
          exit 1
        fi
        mode="arm64"
        ;;
      x64|x86_64|intel)
        if [[ -n "${mode}" ]]; then
          echo "错误：重复指定架构参数（已有 ${mode}，又传入 $1）" >&2
          exit 1
        fi
        mode="x64"
        ;;
      universal)
        if [[ -n "${mode}" ]]; then
          echo "错误：重复指定架构参数（已有 ${mode}，又传入 $1）" >&2
          exit 1
        fi
        mode="universal"
        ;;
      all)
        if [[ -n "${mode}" ]]; then
          echo "错误：重复指定架构参数（已有 ${mode}，又传入 $1）" >&2
          exit 1
        fi
        mode="all"
        ;;
      *)
        echo "错误：未知参数 $1" >&2
        print_usage >&2
        exit 1
        ;;
    esac
    shift
  done

  HOST_ARCH="$(detect_host_arch)"
  if [[ -z "${mode}" ]]; then
    mode="${HOST_ARCH}"
  fi

  require_tool npm "请确认 Node.js 与 npm 已加入 PATH。"
  require_tool cargo "请确认 Rust 工具链已加入 PATH。"
  require_tool rustup "请确认 rustup 已安装并加入 PATH。"
  require_tool swift "请确认已安装 Xcode Command Line Tools。"
  require_tool codesign "请确认已安装 Xcode Command Line Tools。"

  local create_dmg_bin=""
  if [[ "${app_only}" -eq 0 ]]; then
    create_dmg_bin="$(resolve_create_dmg)"
  fi

  case "${mode}" in
    arm64)
      run_arm64 "${app_only}" "${create_dmg_bin}"
      ;;
    x64)
      run_intel "${app_only}" "${create_dmg_bin}"
      ;;
    universal)
      run_universal "${app_only}" "${create_dmg_bin}"
      ;;
    all)
      run_arm64 "${app_only}" "${create_dmg_bin}"
      run_intel "${app_only}" "${create_dmg_bin}"
      run_universal "${app_only}" "${create_dmg_bin}"
      ;;
  esac

  echo ""
  echo "打包完成，产物位于：${MACOS_BUNDLE_DIR}"
  ls -lh "${MACOS_BUNDLE_DIR}"
}

main "$@"

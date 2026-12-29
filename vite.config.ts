// ===============================================================================================
// Vite 前端构建配置 (vite.config.ts)
// ===============================================================================================
// 职责：配置 React 开发服务器与打包行为，并从 `src-tauri/Cargo.toml` 读取唯一版本号注入前端兜底常量。
// 边界：不参与桌面端二进制打包或权限配置，版本源头始终以 `src-tauri/Cargo.toml` 为准。

import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

function readAppVersionFromCargoToml(): string {
  const cargoToml = readFileSync(new URL("./src-tauri/Cargo.toml", import.meta.url), "utf8");
  const match = cargoToml.match(/^\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m);
  if (!match) {
    throw new Error("无法从 src-tauri/Cargo.toml 的 [package] 段读取版本号");
  }
  return match[1];
}

const appVersion = readAppVersionFromCargoToml();

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});

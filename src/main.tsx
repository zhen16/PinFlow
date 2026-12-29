// ===============================================================================================
// 页面启动入口 (main)
// ===============================================================================================
// 职责：按窗口类型（主大屏 main vs 桌面小窗 widget）加载对应根组件。

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./visual/tokens.css";
import "./visual/layout.css";
import "./visual/prose.css";
import "./visual/overlays.css";
import { detectDesktopPlatform } from "./bridge/platform";
import { App } from "./App";
import { WidgetApp } from "./widget/WidgetApp";

// 首帧挂载前先标记运行平台，避免 Windows / Linux 闪出 macOS 左侧交通灯留白
document.documentElement.dataset.platform = detectDesktopPlatform();

const isWidgetWindow = new URLSearchParams(window.location.search).get("window") === "widget";
if (isWidgetWindow) {
  document.documentElement.dataset.window = "widget";
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>{isWidgetWindow ? <WidgetApp /> : <App />}</StrictMode>
);

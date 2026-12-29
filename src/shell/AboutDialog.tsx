// ===============================================================================================
// 关于 Arolia 弹窗 (shell/AboutDialog)
// ===============================================================================================
// 职责：在非 macOS 无原生菜单栏环境下展示应用名称、版本号、简短介绍与版权信息。
// 边界：只读取 Tauri 应用版本号并响应关闭操作，不含更新检查或外链跳转逻辑。

import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { X } from "lucide-react";
// 复用 Tauri 打包资产中已裁好圆角的 256×256 图标，避免在仓库内重复维护两份相同图标文件
import appIconUrl from "../../src-tauri/icons/128x128@2x.png";
import { isTauriRuntime } from "../bridge/platform";
import type { Messages } from "../localization/composer";
import { getMotionDurationMs, useAnimatedPresence, type ResolvedMotion } from "../visual/motion";

export interface AboutDialogProps {
  open: boolean;
  resolvedMotion: ResolvedMotion;
  messages: Messages;
  onClose: () => void;
}

export function AboutDialog({ open, resolvedMotion, messages, onClose }: AboutDialogProps) {
  const [version, setVersion] = useState(__APP_VERSION__);
  const { mounted, closing } = useAnimatedPresence(
    open,
    getMotionDurationMs(resolvedMotion, "panel")
  );

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }
    let active = true;
    void getVersion()
      .then((ver) => {
        if (active && ver) {
          setVersion(ver);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!open || closing) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [closing, onClose, open]);

  if (!mounted) {
    return null;
  }

  return (
    <div
      className="arolia-modal-backdrop"
      data-closing={closing || undefined}
      onClick={() => {
        if (!closing) {
          onClose();
        }
      }}
    >
      <div
        className="arolia-alert arolia-about-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={messages.menuAbout}
        data-closing={closing || undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="arolia-icon-btn arolia-about-close"
          aria-label={messages.closeLabel}
          onClick={() => {
            if (!closing) {
              onClose();
            }
          }}
        >
          <X size={14} strokeWidth={1.8} />
        </button>
        <img
          className="arolia-about-icon"
          src={appIconUrl}
          alt=""
          width={68}
          height={68}
          draggable={false}
        />
        <h2 className="arolia-about-title">Arolia</h2>
        <p className="arolia-about-version">{messages.aboutVersionLabel(version)}</p>
        <p className="arolia-about-copy">© Ori Vale</p>
      </div>
    </div>
  );
}

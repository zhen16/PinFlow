// ===============================================================================================
// 未保存修改确认弹窗 (shell/UnsavedDialog)
// ===============================================================================================
// 职责：关闭标签或退出应用时，以紧凑无横线的 macOS 提示框提供「不保存 / 取消 / 保存」确认。
// 边界：只展示提示并响应按键或点击，不直接执行写盘操作。

import { useEffect } from "react";
import type { Messages } from "../localization/composer";

export interface UnsavedDialogProps {
  fileName: string;
  multiple?: boolean;
  closing?: boolean;
  messages: Messages;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
}

export function UnsavedDialog({
  fileName,
  multiple = false,
  closing = false,
  messages,
  onSave,
  onDiscard,
  onCancel,
}: UnsavedDialogProps) {
  useEffect(() => {
    if (closing) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      } else if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        onSave();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [closing, onCancel, onSave]);

  const titleText = messages.unsavedConfirmTitle(fileName, multiple);

  return (
    <div
      className="arolia-modal-backdrop"
      data-closing={closing || undefined}
      onClick={() => {
        if (!closing) {
          onCancel();
        }
      }}
    >
      <div
        className="arolia-alert"
        role="alertdialog"
        aria-modal="true"
        aria-label={titleText}
        data-closing={closing || undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <h2 className="arolia-alert-title">{titleText}</h2>
        <p className="arolia-alert-message">
          {messages.unsavedConfirmMessage(fileName, multiple)}
        </p>
        <div className="arolia-alert-actions">
          <button
            type="button"
            className="arolia-btn arolia-btn-danger-ghost"
            onClick={() => {
              if (!closing) {
                onDiscard();
              }
            }}
          >
            {messages.unsavedDiscardBtn}
          </button>
          <button
            type="button"
            className="arolia-btn"
            onClick={() => {
              if (!closing) {
                onCancel();
              }
            }}
          >
            {messages.unsavedCancelBtn}
          </button>
          <button
            type="button"
            className="arolia-btn arolia-btn-primary"
            onClick={() => {
              if (!closing) {
                onSave();
              }
            }}
          >
            {messages.unsavedSaveBtn}
          </button>
        </div>
      </div>
    </div>
  );
}

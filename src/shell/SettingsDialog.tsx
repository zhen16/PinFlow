// ===============================================================================================
// 居中设置弹窗 (shell/SettingsDialog)
// ===============================================================================================
// 职责：以左右分栏提供「外观与通用 / 阅读排版 / 底部栏」三类设置，支持自定义语言下拉与即时生效。
// 边界：变更即时生效并同步进本地 `config.json`，不引入多余的「保存」按钮。

import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Minus,
  PanelBottom,
  Plus,
  SlidersHorizontal,
  Type,
  X,
} from "lucide-react";
import { isMacOSPlatform } from "../bridge/platform";
import type { AutoSaveDelay, LinkOpenMode, MotionPreset } from "../bridge/settings";
import type { LanguagePreference, Messages } from "../localization/composer";
import {
  DEFAULT_TYPOGRAPHY,
  LINE_HEIGHT_STEP,
  MAX_FONT_SIZE,
  MAX_LINE_HEIGHT,
  MIN_FONT_SIZE,
  MIN_LINE_HEIGHT,
  type AppSettings,
  type FontFamilyPreference,
  type LetterSpacingPreference,
  type LineWidthOption,
  type ThemePreference,
} from "../state/appSettings";
import { getMotionDurationMs, useAnimatedPresence, type ResolvedMotion } from "../visual/motion";
import { SegmentedControl } from "./SegmentedControl";
import { Tooltip } from "./Tooltip";

type SettingsCategory = "general" | "typography" | "bottomBar";

export interface SettingsDialogProps {
  open: boolean;
  resolvedMotion: ResolvedMotion;
  settings: AppSettings;
  messages: Messages;
  onUpdate: (patch: Partial<AppSettings>) => void;
  onClose: () => void;
}

function ToggleRow({
  label,
  checked,
  onToggle,
}: {
  label: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="arolia-setting-row">
      <span>{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className="arolia-switch"
        onClick={onToggle}
      >
        <span className="arolia-switch-thumb" />
      </button>
    </div>
  );
}

/** 轻量的 macOS 质感自定义下拉框，点击外部或按 Esc 自动收起，支持退场动效。 */
function SelectDropdown<T extends string>({
  ariaLabel,
  value,
  options,
  motionDurationMs,
  onChange,
}: {
  ariaLabel: string;
  value: T;
  options: { value: T; label: string }[];
  motionDurationMs: number;
  onChange: (value: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const { mounted: menuMounted, closing: menuClosing } = useAnimatedPresence(open, motionDurationMs);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const activeOption = options.find((item) => item.value === value) ?? options[0];

  useEffect(() => {
    if (!open) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="arolia-select-wrap">
      <button
        type="button"
        className="arolia-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        data-open={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span>{activeOption.label}</span>
        <ChevronDown size={13} strokeWidth={2} className="arolia-select-chevron" />
      </button>

      {menuMounted && (
        <div
          className="arolia-select-menu"
          role="listbox"
          aria-label={ariaLabel}
          data-closing={menuClosing || undefined}
        >
          {options.map((item) => {
            const selected = item.value === value;
            return (
              <button
                key={item.value}
                type="button"
                role="option"
                aria-selected={selected}
                className="arolia-select-option"
                data-selected={selected}
                onClick={() => {
                  if (menuClosing) {
                    return;
                  }
                  onChange(item.value);
                  setOpen(false);
                }}
              >
                <span className="arolia-select-check" aria-hidden="true">
                  {selected && <Check size={12} strokeWidth={2.2} />}
                </span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SettingsDialog({
  open,
  resolvedMotion,
  settings,
  messages,
  onUpdate,
  onClose,
}: SettingsDialogProps) {
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>("general");
  const modalBodyRef = useRef<HTMLDivElement | null>(null);
  const autoSaveSubrowsRef = useRef<HTMLDivElement | null>(null);
  const prevAutoSaveRef = useRef(settings.autoSave);
  const scrollTopBeforeExpandRef = useRef<number | null>(null);
  const expandedSubrowsHeightRef = useRef(0);
  const panelDurationMs = getMotionDurationMs(resolvedMotion, "panel");
  const { mounted, closing } = useAnimatedPresence(open, panelDurationMs);

  useEffect(() => {
    if (open) {
      setActiveCategory("general");
      prevAutoSaveRef.current = settings.autoSave;
      scrollTopBeforeExpandRef.current = null;
    }
    // 仅在弹窗打开瞬间重置页签与展开基线
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 开启自动保存时随大面板时长同步上推内容区确保子项完整可见，收起时按收缩高度平滑滚回原位
  useEffect(() => {
    const wasAutoSave = prevAutoSaveRef.current;
    prevAutoSaveRef.current = settings.autoSave;
    if (!open || activeCategory !== "general" || wasAutoSave === settings.autoSave) {
      return;
    }

    const body = modalBodyRef.current;
    if (!body) {
      return;
    }

    if (settings.autoSave) {
      scrollTopBeforeExpandRef.current = body.scrollTop;
      const revealBottom = () => {
        const currentBody = modalBodyRef.current;
        const subrows = autoSaveSubrowsRef.current;
        if (!currentBody || !subrows) {
          return;
        }
        const bodyRect = currentBody.getBoundingClientRect();
        const subrowsRect = subrows.getBoundingClientRect();
        const overflowBottom = subrowsRect.bottom - (bodyRect.bottom - 16);
        if (overflowBottom > 0.5) {
          currentBody.scrollTop += overflowBottom;
        }
      };

      if (panelDurationMs <= 0) {
        const raf = window.requestAnimationFrame(revealBottom);
        return () => window.cancelAnimationFrame(raf);
      }

      const startTime = performance.now();
      const totalMs = panelDurationMs + 32;
      let rafId = 0;
      const step = (now: number) => {
        revealBottom();
        if (now - startTime < totalMs) {
          rafId = window.requestAnimationFrame(step);
        }
      };
      rafId = window.requestAnimationFrame(step);
      return () => {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId);
        }
      };
    }

    const targetScrollTop = scrollTopBeforeExpandRef.current;
    scrollTopBeforeExpandRef.current = null;
    if (targetScrollTop === null) {
      return;
    }
    if (panelDurationMs <= 0) {
      body.scrollTop = targetScrollTop;
      return;
    }

    const startScrollTop = body.scrollTop;
    const delta = startScrollTop - targetScrollTop;
    if (Math.abs(delta) < 0.5) {
      return;
    }

    const startHeight = autoSaveSubrowsRef.current?.getBoundingClientRect().height ?? 0;
    expandedSubrowsHeightRef.current = startHeight;
    const startTime = performance.now();
    const totalMs = panelDurationMs + 32;
    let rafId = 0;
    const step = (now: number) => {
      const currentBody = modalBodyRef.current;
      const subrows = autoSaveSubrowsRef.current;
      if (!currentBody) {
        return;
      }
      const elapsed = now - startTime;
      if (elapsed >= totalMs || !subrows) {
        currentBody.scrollTop = targetScrollTop;
        return;
      }
      // 逐帧按子面板实际收缩高度比例同步回滚，彻底避免缓动差导致下方行先露半截再回弹
      const currentHeight = subrows.getBoundingClientRect().height;
      const ratio =
        expandedSubrowsHeightRef.current > 1
          ? Math.max(0, Math.min(1, currentHeight / expandedSubrowsHeightRef.current))
          : 0;
      currentBody.scrollTop = targetScrollTop + delta * ratio;
      rafId = window.requestAnimationFrame(step);
    };
    rafId = window.requestAnimationFrame(step);
    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [activeCategory, open, panelDurationMs, settings.autoSave]);

  if (!mounted) {
    return null;
  }

  const handleRequestClose = () => {
    if (!closing) {
      onClose();
    }
  };

  const categories: { id: SettingsCategory; label: string; icon: typeof SlidersHorizontal }[] = [
    { id: "general", label: messages.settingsGroupGeneral, icon: SlidersHorizontal },
    { id: "typography", label: messages.settingsGroupTypography, icon: Type },
    { id: "bottomBar", label: messages.settingsGroupBottomBar, icon: PanelBottom },
  ];

  const themeOptions: { value: ThemePreference; label: string }[] = [
    { value: "follow_system", label: messages.themeFollowSystem },
    { value: "light", label: messages.themeLight },
    { value: "dark", label: messages.themeDark },
  ];

  const languageOptions: { value: LanguagePreference; label: string }[] = [
    { value: "follow_system", label: messages.languageFollowSystem },
    { value: "zh_CN", label: messages.languageZh },
    { value: "en", label: messages.languageEn },
  ];

  const linkOpenOptions: { value: LinkOpenMode; label: string }[] = [
    { value: "cmd_click", label: messages.linkOpenCmdClick },
    { value: "click", label: messages.linkOpenSingleClick },
  ];

  const motionOptions: { value: MotionPreset; label: string }[] = [
    { value: "follow_system", label: messages.motionFollowSystem },
    { value: "reduced", label: messages.motionReduced },
    { value: "standard", label: messages.motionStandard },
    { value: "lively", label: messages.motionLively },
  ];

  const autoSaveDelayOptions: { value: AutoSaveDelay; label: string }[] = [
    { value: "off", label: messages.autoSaveDelayOff },
    { value: "1s", label: messages.autoSaveDelay1s },
    { value: "3s", label: messages.autoSaveDelay3s },
    { value: "5s", label: messages.autoSaveDelay5s },
  ];

  const fontOptions: { value: FontFamilyPreference; label: string }[] = [
    { value: "sans", label: messages.fontFamilySans },
    { value: "serif", label: messages.fontFamilySerif },
    { value: "mono", label: messages.fontFamilyMono },
  ];

  const letterSpacingOptions: { value: LetterSpacingPreference; label: string }[] = [
    { value: "normal", label: messages.letterSpacingNormal },
    { value: "relaxed", label: messages.letterSpacingRelaxed },
    { value: "wide", label: messages.letterSpacingWide },
  ];

  const widthOptions: { value: LineWidthOption; label: string }[] = [
    { value: 680, label: messages.lineWidthNarrowShort },
    { value: 760, label: messages.lineWidthStandardShort },
    { value: 860, label: messages.lineWidthWideShort },
  ];

  const stepLineHeight = (delta: number) => {
    const next = Math.round((settings.lineHeight + delta) * 100) / 100;
    onUpdate({
      lineHeight: Math.min(MAX_LINE_HEIGHT, Math.max(MIN_LINE_HEIGHT, next)),
    });
  };

  const activeCategoryTitle =
    categories.find((item) => item.id === activeCategory)?.label ?? messages.settingsTitle;

  return (
    <div
      className="arolia-modal-backdrop"
      data-closing={closing || undefined}
      onClick={handleRequestClose}
    >
      <div
        className="arolia-modal"
        role="dialog"
        aria-modal="true"
        aria-label={messages.settingsTitle}
        data-closing={closing || undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <aside className="arolia-settings-sidebar" aria-label={messages.settingsTitle}>
          <div className="arolia-settings-sidebar-title">{messages.settingsTitle}</div>
          <nav className="arolia-settings-nav">
            {categories.map((category) => {
              const Icon = category.icon;
              return (
                <button
                  key={category.id}
                  type="button"
                  className="arolia-settings-nav-item"
                  data-active={activeCategory === category.id}
                  onClick={() => setActiveCategory(category.id)}
                >
                  <Icon size={14} strokeWidth={1.85} />
                  <span>{category.label}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        <section className="arolia-settings-content">
          <div className="arolia-modal-header">
            <span>{activeCategoryTitle}</span>
            <div className="arolia-modal-header-actions">
              {activeCategory === "typography" && (
                <button
                  type="button"
                  className="arolia-link-btn"
                  onClick={() => onUpdate(DEFAULT_TYPOGRAPHY)}
                >
                  {messages.resetTypographyBtn}
                </button>
              )}
              <button
                type="button"
                className="arolia-icon-btn"
                aria-label={messages.closeLabel}
                onClick={handleRequestClose}
              >
                <X size={15} strokeWidth={2} />
              </button>
            </div>
          </div>

          <div ref={modalBodyRef} className="arolia-modal-body">
            {activeCategory === "general" && (
              <div key="general" className="arolia-setting-section arolia-setting-section-animated">
                <div className="arolia-setting-row">
                  <span>{messages.settingThemeLabel}</span>
                  <SegmentedControl
                    ariaLabel={messages.settingThemeLabel}
                    value={settings.theme}
                    options={themeOptions}
                    onChange={(theme) => onUpdate({ theme })}
                  />
                </div>

                <div className="arolia-setting-row">
                  <span>{messages.settingLanguageLabel}</span>
                  <SelectDropdown
                    ariaLabel={messages.settingLanguageLabel}
                    value={settings.language}
                    options={languageOptions}
                    motionDurationMs={panelDurationMs}
                    onChange={(language) => onUpdate({ language })}
                  />
                </div>

                <div className="arolia-setting-row">
                  <span>{messages.settingLinkOpenModeLabel}</span>
                  <SegmentedControl
                    className="arolia-segmented-pair"
                    ariaLabel={messages.settingLinkOpenModeLabel}
                    value={settings.linkOpenMode}
                    options={linkOpenOptions}
                    onChange={(linkOpenMode) => onUpdate({ linkOpenMode })}
                  />
                </div>

                <div className="arolia-setting-row">
                  <span>{messages.settingMotionLabel}</span>
                  <SegmentedControl
                    ariaLabel={messages.settingMotionLabel}
                    value={settings.motionPreset}
                    options={motionOptions}
                    onChange={(motionPreset) => onUpdate({ motionPreset })}
                  />
                </div>

                {isMacOSPlatform() && (
                  <ToggleRow
                    label={messages.settingQuitWhenLastTabClosesLabel}
                    checked={settings.quitWhenLastTabCloses}
                    onToggle={() =>
                      onUpdate({ quitWhenLastTabCloses: !settings.quitWhenLastTabCloses })
                    }
                  />
                )}

                <ToggleRow
                  label={messages.settingRestoreSessionLabel}
                  checked={settings.restoreSession}
                  onToggle={() => onUpdate({ restoreSession: !settings.restoreSession })}
                />

                <ToggleRow
                  label={messages.settingRememberReadingPositionLabel}
                  checked={settings.rememberReadingPosition}
                  onToggle={() =>
                    onUpdate({ rememberReadingPosition: !settings.rememberReadingPosition })
                  }
                />

                <ToggleRow
                  label={messages.settingAutoSaveLabel}
                  checked={settings.autoSave}
                  onToggle={() => onUpdate({ autoSave: !settings.autoSave })}
                />

                <div
                  ref={autoSaveSubrowsRef}
                  className="arolia-setting-subrows"
                  data-open={settings.autoSave}
                  aria-hidden={!settings.autoSave}
                  inert={!settings.autoSave || undefined}
                >
                  <div className="arolia-setting-subrows-inner">
                    <div className="arolia-setting-row arolia-setting-subrow">
                      <span>{messages.settingAutoSaveDelayLabel}</span>
                      <SegmentedControl
                        compact
                        ariaLabel={messages.settingAutoSaveDelayLabel}
                        value={settings.autoSaveDelay}
                        options={autoSaveDelayOptions}
                        onChange={(autoSaveDelay) => onUpdate({ autoSaveDelay })}
                      />
                    </div>

                    <div className="arolia-setting-subrow">
                      <ToggleRow
                        label={messages.settingAutoSaveOnBlurLabel}
                        checked={settings.autoSaveOnBlur}
                        onToggle={() =>
                          onUpdate({ autoSaveOnBlur: !settings.autoSaveOnBlur })
                        }
                      />
                    </div>
                  </div>
                </div>

                <ToggleRow
                  label={messages.settingLineNumbersLabel}
                  checked={settings.showLineNumbers}
                  onToggle={() => onUpdate({ showLineNumbers: !settings.showLineNumbers })}
                />
              </div>
            )}

            {activeCategory === "typography" && (
              <div
                key="typography"
                className="arolia-setting-section arolia-setting-section-animated"
              >
                <div className="arolia-setting-row">
                  <span>{messages.settingFontFamilyLabel}</span>
                  <SegmentedControl
                    ariaLabel={messages.settingFontFamilyLabel}
                    value={settings.fontFamily}
                    options={fontOptions}
                    onChange={(fontFamily) => onUpdate({ fontFamily })}
                  />
                </div>

                <div className="arolia-setting-row">
                  <span>{messages.settingFontSizeLabel}</span>
                  <div className="arolia-stepper">
                    <Tooltip content={messages.decreaseTooltip} side="top">
                      <button
                        type="button"
                        className="arolia-stepper-btn"
                        aria-label={messages.decreaseTooltip}
                        disabled={settings.fontSize <= MIN_FONT_SIZE}
                        onClick={() =>
                          onUpdate({ fontSize: Math.max(MIN_FONT_SIZE, settings.fontSize - 1) })
                        }
                      >
                        <Minus size={13} strokeWidth={2} />
                      </button>
                    </Tooltip>
                    <span className="arolia-stepper-value">{settings.fontSize}px</span>
                    <Tooltip content={messages.increaseTooltip} side="top">
                      <button
                        type="button"
                        className="arolia-stepper-btn"
                        aria-label={messages.increaseTooltip}
                        disabled={settings.fontSize >= MAX_FONT_SIZE}
                        onClick={() =>
                          onUpdate({ fontSize: Math.min(MAX_FONT_SIZE, settings.fontSize + 1) })
                        }
                      >
                        <Plus size={13} strokeWidth={2} />
                      </button>
                    </Tooltip>
                  </div>
                </div>

                <div className="arolia-setting-row">
                  <span>{messages.settingLineHeightLabel}</span>
                  <div className="arolia-stepper">
                    <Tooltip content={messages.decreaseTooltip} side="top">
                      <button
                        type="button"
                        className="arolia-stepper-btn"
                        aria-label={messages.decreaseTooltip}
                        disabled={settings.lineHeight <= MIN_LINE_HEIGHT}
                        onClick={() => stepLineHeight(-LINE_HEIGHT_STEP)}
                      >
                        <Minus size={13} strokeWidth={2} />
                      </button>
                    </Tooltip>
                    <span className="arolia-stepper-value">{settings.lineHeight.toFixed(2)}</span>
                    <Tooltip content={messages.increaseTooltip} side="top">
                      <button
                        type="button"
                        className="arolia-stepper-btn"
                        aria-label={messages.increaseTooltip}
                        disabled={settings.lineHeight >= MAX_LINE_HEIGHT}
                        onClick={() => stepLineHeight(LINE_HEIGHT_STEP)}
                      >
                        <Plus size={13} strokeWidth={2} />
                      </button>
                    </Tooltip>
                  </div>
                </div>

                <div className="arolia-setting-row">
                  <span>{messages.settingLetterSpacingLabel}</span>
                  <SegmentedControl
                    ariaLabel={messages.settingLetterSpacingLabel}
                    value={settings.letterSpacing}
                    options={letterSpacingOptions}
                    onChange={(letterSpacing) => onUpdate({ letterSpacing })}
                  />
                </div>

                <div className="arolia-setting-row">
                  <span>{messages.settingLineWidthLabel}</span>
                  <SegmentedControl
                    ariaLabel={messages.settingLineWidthLabel}
                    value={settings.lineWidth}
                    options={widthOptions}
                    onChange={(lineWidth) => onUpdate({ lineWidth })}
                  />
                </div>
              </div>
            )}

            {activeCategory === "bottomBar" && (
              <div
                key="bottomBar"
                className="arolia-setting-section arolia-setting-section-animated"
              >
                {/* 顺序与底栏从左到右保持一致 */}
                <ToggleRow
                  label={messages.settingPathBarLabel}
                  checked={settings.showPathBar}
                  onToggle={() => onUpdate({ showPathBar: !settings.showPathBar })}
                />

                <ToggleRow
                  label={messages.settingCopyPathLabel}
                  checked={settings.showCopyPath}
                  onToggle={() => onUpdate({ showCopyPath: !settings.showCopyPath })}
                />

                <ToggleRow
                  label={messages.settingRevealInFileManagerLabel}
                  checked={settings.showRevealInFileManager}
                  onToggle={() =>
                    onUpdate({ showRevealInFileManager: !settings.showRevealInFileManager })
                  }
                />

                <ToggleRow
                  label={messages.settingWordCountLabel}
                  checked={settings.showWordCount}
                  onToggle={() => onUpdate({ showWordCount: !settings.showWordCount })}
                />
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

// ===============================================================================================
// English 文案 (localization/en)
// ===============================================================================================
// 职责：提供 English 的界面文案表与欢迎引导短文，是该语言全部用户可见内容的唯一来源。
// 边界：纯文案数据，不做语言解析，也不包含任何界面或业务逻辑。

import { MARKDOWN_EXTENSIONS } from "../bridge/files";
import type { Messages } from "./composer";

const SUPPORTED_EXTENSIONS_EN = `${MARKDOWN_EXTENSIONS.slice(0, -1)
  .map((ext) => `.${ext}`)
  .join(", ")}, and .${MARKDOWN_EXTENSIONS[MARKDOWN_EXTENSIONS.length - 1]}`;

export const enMessages: Messages = {
  untitledTab: "Untitled.md",
  welcomeTabTitle: "Welcome",
  newTabTooltip: "New Document (⌘N)",
  closeTabTooltip: "Close Tab (⌘W)",
  modeTypeset: "Typeset",
  modeSource: "Source",
  outlineTitle: "Outline",
  outlineToggleTooltip: "Outline (⌘\\)",
  outlineEmpty: "No headings in this document",
  settingsTitle: "Settings",
  settingsToggleTooltip: "Settings (⌘,)",
  closeLabel: "Close",
  windowMinimizeTooltip: "Minimize",
  windowMaximizeTooltip: "Maximize",
  windowRestoreTooltip: "Restore",
  windowCloseTooltip: "Close",
  windowControlsAriaLabel: "Window controls",
  statusBarAriaLabel: "Document status bar",
  appMenuTooltip: "Menu",
  menuNewTab: "New Document",
  menuOpenFile: "Open…",
  menuSave: "Save",
  menuSaveAs: "Save As…",
  menuFind: "Find",
  menuFindReplace: "Find and Replace",
  menuShowWelcome: "Show Welcome",
  menuAbout: "About Arolia",
  aboutVersionLabel: (version) => `Version ${version}`,
  unsavedDraftPath: "Unsaved draft",
  welcomePathLabel: "",
  fileListSeparator: ", ",
  unsavedConfirmTitle: (fileName, multiple = false) =>
    multiple ? "Save changes to unsaved documents?" : `Save changes to "${fileName}"?`,
  unsavedConfirmMessage: (fileName, multiple = false) =>
    multiple
      ? `${fileName} have unsaved changes. Your changes will be lost if you don't save them.`
      : "Your changes will be lost if you don't save them.",
  unsavedSaveBtn: "Save",
  unsavedDiscardBtn: "Don't Save",
  unsavedCancelBtn: "Cancel",
  readErrorPrefix: "Failed to open file: ",
  saveErrorPrefix: "Failed to save file: ",
  errorUnsupportedFile: `Only ${SUPPORTED_EXTENSIONS_EN} files are supported.`,
  errorFileNotFound: "The file no longer exists or was moved.",
  errorPermissionDenied: "Permission denied.",
  errorUnopenedFile: "Please open this file via the Open menu or by dragging it into the window.",
  savedToast: "Saved",
  copyPathTooltip: "Copy file path",
  copiedPathToast: "Path copied",
  revealInFileManagerTooltip: "Reveal in Finder",
  wordCountLabel: (count) =>
    count === 1 ? "1 word" : `${count.toLocaleString()} words`,
  wordCountDetailTooltip: (cjk, latin) =>
    `${cjk.toLocaleString()} CJK · ${latin.toLocaleString()} words`,
  dropOverlayHint: "Drop here to open",
  settingsGroupGeneral: "General",
  settingsGroupTypography: "Typography",
  settingsGroupBottomBar: "Bottom Bar",
  settingThemeLabel: "Appearance",
  themeFollowSystem: "Follow System",
  themeLight: "Light",
  themeDark: "Dark",
  settingLanguageLabel: "Language",
  languageFollowSystem: "Follow System",
  languageZh: "简体中文",
  languageEn: "English",
  settingLinkOpenModeLabel: "Open Links",
  linkOpenCmdClick: "⌘ + Click",
  linkOpenSingleClick: "Single Click",
  linkHintCmdClick: "⌘ + Click to open",
  linkHintClick: "Click to open",
  settingMotionLabel: "Motion",
  motionFollowSystem: "System",
  motionReduced: "Reduced",
  motionStandard: "Standard",
  motionLively: "Lively",
  settingQuitWhenLastTabClosesLabel: "Quit when last tab closes",
  settingRestoreSessionLabel: "Restore open tabs on launch",
  settingRememberReadingPositionLabel: "Remember reading position",
  settingAutoSaveLabel: "Auto-save",
  settingAutoSaveDelayLabel: "After idle",
  autoSaveDelayOff: "Off",
  autoSaveDelay1s: "1s",
  autoSaveDelay3s: "3s",
  autoSaveDelay5s: "5s",
  settingAutoSaveOnBlurLabel: "When switching tabs or windows",
  settingLineNumbersLabel: "Show line numbers in Source view",
  settingFontFamilyLabel: "Body Font",
  fontFamilySans: "Sans",
  fontFamilySerif: "Serif",
  fontFamilyMono: "Mono",
  settingFontSizeLabel: "Font Size",
  settingLineHeightLabel: "Line Height",
  settingLetterSpacingLabel: "Letter Spacing",
  letterSpacingNormal: "Normal",
  letterSpacingRelaxed: "Relaxed",
  letterSpacingWide: "Wide",
  settingLineWidthLabel: "Reading Width",
  lineWidthNarrowShort: "Compact",
  lineWidthStandardShort: "Standard",
  lineWidthWideShort: "Wide",
  resetTypographyBtn: "Reset",
  settingPathBarLabel: "Path Bar",
  settingCopyPathLabel: "Copy Path",
  settingRevealInFileManagerLabel: "Reveal in Finder",
  settingWordCountLabel: "Word Count",
  copyCode: "Copy",
  copiedCode: "Copied",
  plainTextLanguage: "Plain Text",
  toggleWrapTooltip: "Word Wrap",
  decreaseTooltip: "Decrease",
  increaseTooltip: "Increase",
  editorPlaceholder: "Start writing…",
  externalModifiedNotice: "This file was modified by another app while this tab has unsaved edits",
  externalDeletedNotice: "The original file was deleted or moved; you can still save the current content",
  externalViewDiffBtn: "View Changes",
  externalReloadBtn: "Reload Original",
  externalSaveRestoreBtn: "Save Again",
  externalDismissBtn: "Dismiss",
  conflictDiffTitle: (fileName) => `"${fileName}" was modified by another app`,
  conflictLegendCurrent: "Current tab (unsaved)",
  conflictLegendDisk: "Original file (modified)",
  conflictSaveCopyBtn: "Save Current As New File",
  conflictLoadDiskBtn: "Reload Original",
  conflictNoVisibleDiff: "Current tab and original file have identical content.",
  conflictStatsLabel: (removed, added) => `-${removed} / +${added} lines`,
  findPlaceholder: "Find…",
  replacePlaceholder: "Replace with…",
  findCaseSensitiveTooltip: "Match Case",
  findPreviousTooltip: "Previous (⇧↩)",
  findNextTooltip: "Next (↩)",
  findToggleReplaceTooltip: "Replace (⌥⌘F)",
  findNoMatches: "No results",
  replaceOneBtn: "Replace",
  replaceAllBtn: "All",
  replaceOneTooltip: "Replace current (↩)",
  replaceAllTooltip: "Replace all (⌘↩)",
};

/** English 欢迎引导短文，供初始欢迎标签阅读与试写。 */
export const enWelcome = `# Welcome to Arolia

Read and edit local Markdown documents with ease. Typeset (formatted view) is great for reading and direct edits, while Source view is for editing raw Markdown.

- \`⌘O\` Open a document, or drag a file into the window
- \`⌘/\` Switch between Typeset and Source view
- \`⌘S\` Save; choose a filename and location on first save
- \`⌘\\\` Open or close the outline
`;

; ===============================================================================================
; Windows NSIS 安装钩子 (scripts/Windows_Installer_Hooks.nsh)
; ===============================================================================================
; 职责：在 Tauri 默认文件关联注册完成后，将 Markdown 文档类型的 DefaultIcon 切换为
;       Arolia.exe 内嵌的第二组文档图标（索引 1，对应 build.rs 中的 32513 ICON），
;       并通知 Windows Shell 刷新文件图标缓存。
; 边界：仅覆写图标与刷新壳体缓存，不改动 Tauri 原生安装路径、卸载项或打开命令。

!macro NSIS_HOOK_POSTINSTALL
  ; Tauri 2 的 APP_ASSOCIATE 以 tauri.conf.json 中 fileAssociations[].name（即 "Markdown Document"）作为 ProgID；
  ; 将其 DefaultIcon 指向 Arolia.exe 内嵌的第二组图标（markdown.ico）
  WriteRegStr SHCTX "Software\Classes\Markdown Document\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",1"

  ; 通知资源管理器文件关联图标已更新（SHCNE_ASSOCCHANGED = 0x08000000）
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

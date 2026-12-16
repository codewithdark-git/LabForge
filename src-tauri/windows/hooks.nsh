; Labmoss was called LabForge up to 0.5.0-beta.1. Windows sees the new name as another program, so
; the old one is removed first. Projects, chats and keys are stored apart from it and stay.
!define OLD_NAME "LabForge"
!define OLD_EXE "labforge.exe"
!define OLD_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${OLD_NAME}"

!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $R8 HKCU "${OLD_KEY}" "InstallLocation"
  StrCpy $R7 $R8 1
  ${If} $R7 == '"'
    StrCpy $R8 $R8 -1 1
  ${EndIf}
  ${If} $R8 != ""
  ${AndIf} ${FileExists} "$R8\uninstall.exe"
    ; Asks before it closes a running app, like any update does.
    !insertmacro CheckIfAppIsRunning "$R8\${OLD_EXE}" "${OLD_NAME}"
    DetailPrint "Removing ${OLD_NAME}"
    ; _?= makes the uninstaller run in place, so ExecWait really waits; it then cannot delete itself.
    ExecWait '"$R8\uninstall.exe" /S _?=$R8'
    Delete "$R8\uninstall.exe"
    RMDir "$R8"
  ${EndIf}
!macroend

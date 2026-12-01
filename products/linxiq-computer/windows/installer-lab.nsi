; Per-user desktop lab. The production installer owns the service, machine directories and policy.
Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"

Name "灵栖联调版"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Linxiq Lab"
RequestExecutionLevel user
SetCompressor /SOLID lzma
BrandingText "linxiq lab ${VERSION}"

!define HOME "$LOCALAPPDATA\linxiq-lab"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\LinxiqLab"

!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_NOTCHECKED
!define MUI_FINISHPAGE_RUN_TEXT "启动灵栖联调版"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenLab
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  SetShellVarContext current
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Linxiq Lab"
FunctionEnd

Function un.onInit
  SetShellVarContext current
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Linxiq Lab"
FunctionEnd

Function OpenLab
  Exec '"$INSTDIR\linxiq-lab.exe" --sign-in'
FunctionEnd

; Close only executables installed by this lab. Their paths are compared in stop-lab.ps1.
!macro StopLab
  InitPluginsDir
  SetOutPath $PLUGINSDIR
  File "stop-lab.ps1"
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\stop-lab.ps1" -InstallDir "$INSTDIR" -StateDir "${HOME}"'
  Pop $0
  ${If} $0 != "0"
    Abort "无法关闭联调版进程。请退出灵栖联调版后再试。"
  ${EndIf}
!macroend

Section "联调版"
  !insertmacro StopLab
  SetOutPath "$INSTDIR"
  File "${STAGE}\linxiq-lab.exe"
  File "${STAGE}\linxiq.mjs"
  File "${STAGE}\linxiq-view.exe"
  File "${STAGE}\lab-server.txt"
  File "${STAGE}\LICENSE"
  File /r "${STAGE}\node"
  SetOutPath "${HOME}\device-drivers"
  File /r "${STAGE}\device-drivers\*.*"
  SetOutPath "$INSTDIR"
  CreateShortcut "$SMPROGRAMS\灵栖联调版.lnk" "$INSTDIR\linxiq-lab.exe" "--sign-in"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "灵栖联调版"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Linxiq"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\linxiq-lab.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  !insertmacro StopLab
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$SMPROGRAMS\灵栖联调版.lnk"
  Delete "${HOME}\device-drivers\current.json"
  RMDir /r "${HOME}\device-drivers\install-bundled"
  RMDir /r "${HOME}\device-drivers\screen"
  RMDir "${HOME}\device-drivers"
  SetOutPath "$LOCALAPPDATA"
  RMDir /r "$INSTDIR"
SectionEnd

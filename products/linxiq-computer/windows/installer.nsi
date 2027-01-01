; linxiq installer: a Windows service (owner, 2026-11-21: like UU 远程, it starts at boot and keeps watch around
; the clock). Built by build.ps1:
;   makensis -DVERSION=… -DSTAGE=… -DOUTFILE=… -DDESKTOP_VERSION=… [-DBUNDLED_PLUGIN] [-DAPP_LOCAL_CRT] installer.nsi
;
; Installs to %ProgramFiles%\linxiq: the service, the tray, the windows, the runtime and its own Node. The home is
; %ProgramData%\linxiq (the identity, settings, the local record of calls, the pinned drivers under
; device-drivers): the service (linxiq-service.exe, LocalSystem, automatic start) runs the runtime there as SYSTEM
; and starts the session host and the tray in the session on the screen (session-link.js). Administrator rights are
; needed once; after that the service runs updates itself (as SYSTEM, silently).
;
; Uninstalling stops and removes the service, the program and the drivers; the sign-in and the local record stay in
; the home for a reinstall.

Unicode true
!include "MUI2.nsh"
!include "WinMessages.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"
; linxiq's icon (brand/, make-icons.py) for the installer and the uninstaller.
!define MUI_ICON "${__FILEDIR__}\..\brand\generated\linxiq.ico"
!define MUI_UNICON "${__FILEDIR__}\..\brand\generated\linxiq.ico"

Name "灵栖 linxiq"
OutFile "${OUTFILE}"
InstallDir "$PROGRAMFILES64\linxiq"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
BrandingText "linxiq ${VERSION}"

!define POINTER_KEY "SOFTWARE\Linxiq"
!define SERVICE "Linxiq"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Linxiq"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define POLICY_KEY "SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"
; SYSTEM, Administrators, Users (well-known SIDs: the names differ by language).
!define ACL_PRIVATE `/inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F`
!define ACL_PRIVATE_FILE `/inheritance:r /grant:r *S-1-5-18:F *S-1-5-32-544:F`
!define ACL_PUBLIC `/inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-32-545:(OI)(CI)RX`

Var DATA_DIR
Var DRIVE_DIR
Var LEGACY_STORAGE_DIR
Var AUTOSTART_OPT
Var hDataDlg
Var hDataEdit
Var hDriveEdit
Var hAutoChk
!define HOME "$DATA_DIR"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
Page custom dataDirsPage dataDirsPageLeave
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!include "FileFunc.nsh"
!include "${__FILEDIR__}\replace.nsh"

Function .onInit
  SetShellVarContext all
  ; An upgrade keeps the existing machine pointer. Command-line options below still
  ; override it for a deliberate migration or a first install with custom paths.
  SetRegView 64
  ReadRegStr $DATA_DIR HKLM "${POINTER_KEY}" "DataDir"
  ReadRegStr $DRIVE_DIR HKLM "${POINTER_KEY}" "DriveDir"
  SetRegView 32
  ReadEnvStr $R9 LOCALAPPDATA
  StrCmp $R9 "" 0 +2
    StrCpy $R9 "$PROFILE\AppData\Local"
  ; Default customizable DataDir & DriveDir; override via /DATA_DIR= /DRIVE_DIR= /AUTOSTART=0|1
  StrCmp $DATA_DIR "" 0 +2
    StrCpy $DATA_DIR "$R9\linxiq"
  StrCpy $LEGACY_STORAGE_DIR ""
  ${If} $DRIVE_DIR == ""
    IfFileExists "$PROFILE\LinxiqStorage\*.*" 0 +2
      StrCpy $LEGACY_STORAGE_DIR "$PROFILE\LinxiqStorage"
    ${If} $LEGACY_STORAGE_DIR == ""
      IfFileExists "D:\LinxiqStorage\*.*" 0 +2
        StrCpy $LEGACY_STORAGE_DIR "D:\LinxiqStorage"
    ${EndIf}
  ${EndIf}
  StrCmp $DRIVE_DIR "" 0 +2
    StrCpy $DRIVE_DIR "$PROFILE\LinxiqDrive"
  StrCpy $AUTOSTART_OPT "auto"
  SetRegView 64
  ClearErrors
  ReadRegDWORD $R8 HKLM "SYSTEM\CurrentControlSet\Services\${SERVICE}" "Start"
  IfErrors +3 0
    StrCmp $R8 "3" 0 +2
      StrCpy $AUTOSTART_OPT "demand"
  SetRegView 32
  ${GetParameters} $0
  ${GetOptions} $0 "/DATA_DIR=" $1
  StrCmp $1 "" +2 0
    StrCpy $DATA_DIR "$1"
  ${GetOptions} $0 "/DRIVE_DIR=" $2
  StrCmp $2 "" +2 0
    StrCpy $DRIVE_DIR "$2"
  ${GetOptions} $0 "/AUTOSTART=" $3
  StrCmp $3 "0" 0 +2
    StrCpy $AUTOSTART_OPT "demand"
  StrCmp $3 "false" 0 +2
    StrCpy $AUTOSTART_OPT "demand"
  StrCmp $3 "1" 0 +2
    StrCpy $AUTOSTART_OPT "auto"
  StrCmp $3 "true" 0 +2
    StrCpy $AUTOSTART_OPT "auto"
FunctionEnd

Function trimTrailingBackslashes
  Exch $0
  Push $1
  Push $2
  ${Do}
    StrLen $1 $0
    ${If} $1 <= 3
      ${ExitDo}
    ${EndIf}
    StrCpy $2 $0 1 -1
    ${If} $2 != "\"
      ${ExitDo}
    ${EndIf}
    IntOp $1 $1 - 1
    StrCpy $0 $0 $1
  ${Loop}
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function isAbsoluteDirValid
  Exch $0
  Push $1
  Push $2
  Push $3
  StrLen $1 $0
  ${If} $1 < 4
    StrCpy $0 "0"
    Goto validDone
  ${EndIf}
  ; Reject characters invalid in Windows paths or single-quoted PowerShell paths
  StrCpy $2 0
  ${DoWhile} $2 < $1
    StrCpy $3 $0 1 $2
    ${If} $3 == "*"
    ${OrIf} $3 == "?"
    ${OrIf} $3 == '"'
    ${OrIf} $3 == "<"
    ${OrIf} $3 == ">"
    ${OrIf} $3 == "|"
    ${OrIf} $3 == "'"
      StrCpy $0 "0"
      Goto validDone
    ${EndIf}
    IntOp $2 $2 + 1
  ${Loop}
  ; Accept UNC paths (\\server\share) or drive-letter paths (X:\folder)
  StrCpy $2 $0 2
  ${If} $2 == "\\"
    StrCpy $0 "1"
    Goto validDone
  ${EndIf}
  StrCpy $2 $0 2 1
  ${If} $2 == ":\"
    StrCpy $0 "1"
    Goto validDone
  ${EndIf}
  StrCpy $0 "0"
validDone:
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function browseDataDir
  ${NSD_GetText} $hDataEdit $0
  nsDialogs::SelectFolderDialog "选择灵栖数据目录" "$0"
  Pop $1
  ${If} $1 != "error"
    ${NSD_SetText} $hDataEdit "$1"
  ${EndIf}
FunctionEnd

Function browseDriveDir
  ${NSD_GetText} $hDriveEdit $0
  nsDialogs::SelectFolderDialog "选择灵栖云盘本地同步目录" "$0"
  Pop $1
  ${If} $1 != "error"
    ${NSD_SetText} $hDriveEdit "$1"
  ${EndIf}
FunctionEnd

Function dataDirsPage
  ${If} ${Silent}
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "数据目录与启动选项" "自定义灵栖数据目录、云盘本地同步目录与开机自启设置。"
  nsDialogs::Create 1018
  Pop $hDataDlg
  ${If} $hDataDlg == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 4u 100% 12u "数据目录（配置、日志、本地凭据与插件状态）："
  Pop $0
  ${NSD_CreateText} 0 18u 235u 14u "$DATA_DIR"
  Pop $hDataEdit
  ${NSD_CreateBrowseButton} 241u 17u 54u 15u "浏览(&B)..."
  Pop $0
  ${NSD_OnClick} $0 browseDataDir

  ${NSD_CreateLabel} 0 44u 100% 12u "云盘本地同步目录（账号云盘双向同步文件夹）："
  Pop $0
  ${NSD_CreateText} 0 58u 235u 14u "$DRIVE_DIR"
  Pop $hDriveEdit
  ${NSD_CreateBrowseButton} 241u 57u 54u 15u "浏览(&R)..."
  Pop $0
  ${NSD_OnClick} $0 browseDriveDir

  ${NSD_CreateCheckbox} 0 88u 100% 14u "开机自动启动灵栖后台服务（可随时在客户端「本机设置」中关闭）"
  Pop $hAutoChk
  ${If} $AUTOSTART_OPT != "demand"
    ${NSD_Check} $hAutoChk
  ${EndIf}

  ${If} $LEGACY_STORAGE_DIR != ""
    ${NSD_CreateLabel} 0 108u 100% 24u "提示：检测到旧版共享存储目录 $LEGACY_STORAGE_DIR。如需直接沿用原工作区，可将上方云盘目录改为该路径，或安装后在客户端「云盘 / 本机设置」中一键统一。"
    Pop $0
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function dataDirsPageLeave
  ${NSD_GetText} $hDataEdit $R0
  ${NSD_GetText} $hDriveEdit $R1

  Push $R0
  Call trimTrailingBackslashes
  Pop $R0
  Push $R1
  Call trimTrailingBackslashes
  Pop $R1

  Push $R0
  Call isAbsoluteDirValid
  Pop $0
  ${If} $0 != "1"
    MessageBox MB_ICONEXCLAMATION|MB_OK "请输入有效的数据目录绝对路径（例如 D:\LinxiqData，不支持根目录或非法字符）。"
    Abort
  ${EndIf}

  Push $R1
  Call isAbsoluteDirValid
  Pop $0
  ${If} $0 != "1"
    MessageBox MB_ICONEXCLAMATION|MB_OK "请输入有效的云盘本地同步目录绝对路径（例如 D:\LinxiqDrive，不支持根目录或非法字符）。"
    Abort
  ${EndIf}

  ${If} $R0 == $R1
    MessageBox MB_ICONEXCLAMATION|MB_OK "数据目录与云盘本地同步目录不能相同，请分别指定。"
    Abort
  ${EndIf}

  ; Reject nested DataDir / DriveDir overlap
  StrLen $2 $R0
  StrCpy $3 $R1 $2
  StrCpy $4 $R1 1 $2
  ${If} $3 == $R0
  ${AndIf} $4 == "\"
    MessageBox MB_ICONEXCLAMATION|MB_OK "云盘本地同步目录不能位于数据目录内部，请分别指定。"
    Abort
  ${EndIf}

  StrLen $2 $R1
  StrCpy $3 $R0 $2
  StrCpy $4 $R0 1 $2
  ${If} $3 == $R1
  ${AndIf} $4 == "\"
    MessageBox MB_ICONEXCLAMATION|MB_OK "数据目录不能位于云盘本地同步目录内部，请分别指定。"
    Abort
  ${EndIf}

  StrCpy $DATA_DIR "$R0"
  StrCpy $DRIVE_DIR "$R1"
  ${NSD_GetState} $hAutoChk $R2
  ${If} $R2 == ${BST_CHECKED}
    StrCpy $AUTOSTART_OPT "auto"
  ${Else}
    StrCpy $AUTOSTART_OPT "demand"
  ${EndIf}
FunctionEnd

Function un.onInit
  SetShellVarContext all
  SetRegView 64
  ReadRegStr $DATA_DIR HKLM "${POINTER_KEY}" "DataDir"
  SetRegView 32
  StrCmp $DATA_DIR "" 0 +3
    ReadEnvStr $R9 LOCALAPPDATA
    StrCpy $DATA_DIR "$R9\linxiq"
FunctionEnd

Section "linxiq"
  !insertmacro SetLinxiqAside
  !insertmacro StopLinxiq $R8

  SetOutPath "$INSTDIR"
  File "${STAGE}\linxiq-service.exe"
  File "${STAGE}\linxiq-tray.exe"
  File "${STAGE}\linxiq-view.exe"
  Delete "$INSTDIR\linxiq-card.exe"
  !insertmacro NewAgentProgram
  File "${STAGE}\linxiq-pages.exe"
  File "${STAGE}\linxiq-webview-shell.exe"
  File "${STAGE}\linxiq-rtc-worker.exe"
  File "${STAGE}\linxiq-storage.exe"
  File "${STAGE}\linxiq-storage-user.mjs"
  File "${STAGE}\linxiq.mjs"
  !ifdef APP_LOCAL_CRT
    ; Those an Agent's linxiq-mcp has loaded cannot be written, and are the same ones.
    SetOverwrite try
    File "${STAGE}\app-local-crt\*.dll"
    SetOverwrite on
  !endif
  !ifdef BUNDLED_PLUGIN
    SetOutPath "$INSTDIR\bundled-plugins"
    File "${STAGE}\bundled-plugins\*.lxp"
    SetOutPath "$INSTDIR"
  !endif
  File "${STAGE}\linxiq-agent-keeper.mjs"
  File /r "${STAGE}\browser-extension"
  RMDir /r "$INSTDIR\extension"
  ; Beside the runtime: preview, skills, adapters, terminal, canvas, bin.
  RMDir /r "$INSTDIR\preview"
  RMDir /r "$INSTDIR\skills"
  RMDir /r "$INSTDIR\adapters"
  RMDir /r "$INSTDIR\canvas"
  RMDir /r "$INSTDIR\terminal"
  RMDir /r "$INSTDIR\webui"
  File /r "${STAGE}\adapters"
  File /r "${STAGE}\terminal"
  File /r "${STAGE}\preview"
  File /r "${STAGE}\skills"
  File /r "${STAGE}\bin"
  File /nonfatal /r "${STAGE}\webui"
  File /nonfatal /r "${STAGE}\canvas"
  !insertmacro NewNode
  ; $INSTDIR\bin on the machine PATH, once. The value is read and written as it is in the registry (REG_EXPAND_SZ,
  ; %SystemRoot% kept): .NET's SetEnvironmentVariable would store it expanded as REG_SZ.
  nsExec::ExecToLog `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$k=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment',$$true); $$p=[string]$$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$d='$INSTDIR\bin'; if (-not (($$p -split ';') -contains $$d)) { $$k.SetValue('Path',($$p.TrimEnd(';')+';'+$$d),[Microsoft.Win32.RegistryValueKind]::ExpandString) }; $$k.Close()"`
  Pop $0
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000

  CreateDirectory "$DATA_DIR"
  CreateDirectory "$DATA_DIR\service"
  CreateDirectory "$DATA_DIR\logs"
  CreateDirectory "$DRIVE_DIR"

  ; Write lightweight install pointer to HKLM\SOFTWARE\Linxiq + read-only mirror $INSTDIR\install.json (§3.4)
  SetRegView 64
  WriteRegStr HKLM "${POINTER_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "${POINTER_KEY}" "DataDir" "$DATA_DIR"
  WriteRegStr HKLM "${POINTER_KEY}" "DriveDir" "$DRIVE_DIR"
  WriteRegStr HKLM "${POINTER_KEY}" "Mode" "service"
  SetRegView 32
  nsExec::ExecToLog `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$j=[ordered]@{version=1;installDir='$INSTDIR';dataDir='$DATA_DIR';driveDir='$DRIVE_DIR';mode='service';versionTag='${VERSION}'}|ConvertTo-Json -Compress;[System.IO.File]::WriteAllText('$INSTDIR\install.json',$$j,[System.Text.UTF8Encoding]::new($$false))"`
  Pop $0

  ; Whose computer this is: the person running the first install (an update, run by the service as SYSTEM, keeps it).
  IfFileExists "$DATA_DIR\service\owner.json" owned 0
    ReadEnvStr $1 USERDOMAIN
    ReadEnvStr $2 USERNAME
    StrCmp $2 "" owned
    StrCmp $2 "SYSTEM" owned
    StrCpy $3 $2 1 -1
    StrCmp $3 "$$" owned
    FileOpen $0 "$DATA_DIR\service\owner.json" w
    FileWrite $0 `{"user":"$1\\$2"}`
    FileClose $0
  owned:

  ; The drivers in the place the runtime looks for them, with the manifest it checks.
  RMDir /r "$DATA_DIR\device-drivers\install-bundled"
  SetOutPath "$DATA_DIR\device-drivers\install-bundled"
  File /r "${STAGE}\drivers\*.*"
  FileOpen $0 "$DATA_DIR\device-drivers\current.json" w
  FileWrite $0 `{"version":1,"platform":"win32","arch":"x64","bundle":"install-bundled","desktopVersion":"${DESKTOP_VERSION}","desktop":"node_modules\\@trycua\\cua-driver\\dist\\index.js"}`
  FileClose $0
  ; dsh-screen: this computer's screen video (H.264, with its own GStreamer), where the runtime looks for it.
  RMDir /r "$DATA_DIR\device-drivers\screen"
  SetOutPath "$DATA_DIR\device-drivers\screen"
  File /r "${STAGE}\screen\*.*"
  SetOutPath "$INSTDIR"

  DetailPrint "正在检查桌面驱动…"
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINXIQ_HOME", t "$DATA_DIR")i'
  nsExec::ExecToLog `"$INSTDIR\node\node.exe" "$INSTDIR\linxiq.mjs" drivers`
  Pop $0

  ; Service startup type honors /AUTOSTART=0|1 (default auto, user can toggle to Manual via WebUI or `linxiq autostart off`).
  nsExec::Exec `sc.exe query ${SERVICE}`
  Pop $0
  StrCmp $0 "0" 0 create
    nsExec::Exec `sc.exe config ${SERVICE} binPath= "\"$INSTDIR\linxiq-service.exe\"" start= $AUTOSTART_OPT obj= LocalSystem DisplayName= "灵栖 linxiq"`
    Pop $0
    Goto configured
  create:
    nsExec::Exec `sc.exe create ${SERVICE} binPath= "\"$INSTDIR\linxiq-service.exe\"" start= $AUTOSTART_OPT obj= LocalSystem DisplayName= "灵栖 linxiq"`
    Pop $0
  configured:
  nsExec::Exec `sc.exe description ${SERVICE} "灵栖 linxiq：锁屏/UAC 接管与用户态守护启动。"`
  Pop $0
  ; Clean exit (code 0) NEVER triggers failure recovery; only unexpected crashes restart.
  nsExec::Exec `sc.exe failure ${SERVICE} reset= 86400 actions= restart/5000/restart/10000/restart/30000`
  Pop $0
  nsExec::Exec `sc.exe failureflag ${SERVICE} 0`
  Pop $0
  nsExec::Exec `sc.exe sdset ${SERVICE} "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWRPWPLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)"`
  Pop $0
  nsExec::Exec `sc.exe start ${SERVICE}`
  Pop $0

  ; Ctrl+Alt+Del from a remote window (SendSAS on secure desktop).
  SetRegView 64
  ClearErrors
  ReadRegDWORD $0 HKLM "${POLICY_KEY}" "SoftwareSASGeneration"
  IfErrors 0 +2
    StrCpy $0 "none"
  IfFileExists "$DATA_DIR\service\sas-policy-before.txt" sasKept 0
    FileOpen $1 "$DATA_DIR\service\sas-policy-before.txt" w
    FileWrite $1 "$0"
    FileClose $1
  sasKept:
  StrCmp $0 "1" sasDone
  StrCmp $0 "3" sasDone
  StrCmp $0 "2" 0 sasServices
    WriteRegDWORD HKLM "${POLICY_KEY}" "SoftwareSASGeneration" 3
    Goto sasDone
  sasServices:
    WriteRegDWORD HKLM "${POLICY_KEY}" "SoftwareSASGeneration" 1
  sasDone:
  SetRegView 32

  CreateShortcut "$SMPROGRAMS\灵栖 linxiq.lnk" "$INSTDIR\linxiq-tray.exe"
  ; Permit LAN-only direct encrypted TCP & WebRTC fast-paths on Private networks (never Public networks).
  nsExec::Exec `netsh advfirewall firewall delete rule name="Linxiq Direct LAN"`
  Pop $0
  nsExec::Exec `netsh advfirewall firewall add rule name="Linxiq Direct LAN" dir=in action=allow program="$INSTDIR\node\node.exe" profile=private enable=yes`
  Pop $0
  nsExec::Exec `netsh advfirewall firewall delete rule name="Linxiq Direct RTC"`
  Pop $0
  nsExec::Exec `netsh advfirewall firewall add rule name="Linxiq Direct RTC" dir=in action=allow program="$INSTDIR\linxiq-rtc-worker.exe" profile=private enable=yes`
  Pop $0
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayName" "灵栖 linxiq"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "Publisher" "linxiq"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\linxiq-tray.exe"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "UninstallString" `"$INSTDIR\uninstall.exe"`
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  !insertmacro StopLinxiq ""
  nsExec::Exec `sc.exe delete ${SERVICE}`
  Pop $0
  DeleteRegKey HKLM "${UNINSTALL_KEY}"
  SetRegView 64
  DeleteRegKey HKLM "${POINTER_KEY}"
  SetRegView 32
  ; The software SAS policy as it was before linxiq.
  IfFileExists "$DATA_DIR\service\sas-policy-before.txt" 0 sasRestored
    FileOpen $1 "$DATA_DIR\service\sas-policy-before.txt" r
    FileRead $1 $0
    FileClose $1
    SetRegView 64
    StrCmp $0 "none" 0 +3
      DeleteRegValue HKLM "${POLICY_KEY}" "SoftwareSASGeneration"
      Goto +2
      WriteRegDWORD HKLM "${POLICY_KEY}" "SoftwareSASGeneration" $0
    SetRegView 32
    Delete "$DATA_DIR\service\sas-policy-before.txt"
  sasRestored:
  Delete "$SMPROGRAMS\灵栖 linxiq.lnk"
  nsExec::Exec `netsh advfirewall firewall delete rule name="Linxiq Direct LAN"`
  Pop $0
  nsExec::Exec `netsh advfirewall firewall delete rule name="Linxiq Direct RTC"`
  Pop $0
  nsExec::ExecToLog `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$k=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment',$$true); $$p=[string]$$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$d='$INSTDIR\bin'; $$k.SetValue('Path',((($$p -split ';') | Where-Object { $$_ -and $$_ -ne $$d }) -join ';'),[Microsoft.Win32.RegistryValueKind]::ExpandString); $$k.Close()"`
  Pop $0
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
  Delete "$INSTDIR\install.json"
  RMDir /r "$DATA_DIR\device-drivers"
  RMDir /r "$INSTDIR"
SectionEnd

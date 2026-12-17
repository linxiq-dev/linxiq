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
; linxiq's icon (brand/, make-icons.py) for the installer and the uninstaller.
!define MUI_ICON "${__FILEDIR__}\..\brand\generated\linxiq.ico"
!define MUI_UNICON "${__FILEDIR__}\..\brand\generated\linxiq.ico"

Name "灵栖 linxiq"
OutFile "${OUTFILE}"
InstallDir "$PROGRAMFILES64\linxiq"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
BrandingText "linxiq ${VERSION}"

; $R9 is %ProgramData% (set in .onInit; NSIS has no constant for it whatever the shell context).
!define HOME "$R9\linxiq"
!define SERVICE "Linxiq"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Linxiq"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define POLICY_KEY "SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"
; SYSTEM, Administrators, Users (well-known SIDs: the names differ by language).
!define ACL_PRIVATE `/inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F`
!define ACL_PRIVATE_FILE `/inheritance:r /grant:r *S-1-5-18:F *S-1-5-32-544:F`
!define ACL_PUBLIC `/inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-32-545:(OI)(CI)RX`

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

; Stop the service, then whatever else of linxiq still runs from its folders (the tray and the session host in
; each session, the drivers), so their files can be replaced. The Agents' linxiq-mcp goes first: it starts linxiq's
; Node again when the process it talks to is gone.
!macro StopLinxiq
  SetShellVarContext current
  nsExec::Exec `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$s = Get-Service ${SERVICE} -ErrorAction SilentlyContinue; if ($$s -and $$s.Status -ne 'Stopped') { Stop-Service ${SERVICE} -Force -ErrorAction SilentlyContinue; try { $$s.WaitForStatus('Stopped', '00:00:20') } catch {} }"`
  Pop $0
  nsExec::Exec `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$roots = @('$INSTDIR', '${HOME}\device-drivers'); Get-CimInstance Win32_Process | Where-Object { $$p = $$_.ExecutablePath; $$p -and ($$roots | Where-Object { $$p.StartsWith($$_, [StringComparison]::OrdinalIgnoreCase) }) } | Sort-Object { $$_.Name -ne 'linxiq-mcp.exe' } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
  Pop $0
  SetShellVarContext all
  Sleep 1000
!macroend

Function .onInit
  SetShellVarContext all
  ReadEnvStr $R9 ProgramData
  StrCmp $R9 "" 0 +2
    StrCpy $R9 "C:\ProgramData"
FunctionEnd

Function un.onInit
  SetShellVarContext all
  ReadEnvStr $R9 ProgramData
  StrCmp $R9 "" 0 +2
    StrCpy $R9 "C:\ProgramData"
FunctionEnd

Section "linxiq"
  !insertmacro StopLinxiq

  SetOutPath "$INSTDIR"
  File "${STAGE}\linxiq-service.exe"
  File "${STAGE}\linxiq-tray.exe"
  File "${STAGE}\linxiq-view.exe"
  Delete "$INSTDIR\linxiq-card.exe"
  File "${STAGE}\linxiq-mcp.exe"
  File "${STAGE}\linxiq-pet.exe"
  File "${STAGE}\linxiq-pages.exe"
  File "${STAGE}\linxiq.mjs"
  !ifdef APP_LOCAL_CRT
    File "${STAGE}\app-local-crt\*.dll"
  !endif
  !ifdef BUNDLED_PLUGIN
    SetOutPath "$INSTDIR\bundled-plugins"
    File "${STAGE}\bundled-plugins\*.lxp"
    SetOutPath "$INSTDIR"
  !endif
  File "${STAGE}\linxiq-agent-keeper.mjs"
  File /r "${STAGE}\browser-extension"
  File /r "${STAGE}\node"
  RMDir /r "$INSTDIR\extension"
  ; Beside the runtime: an Agent's live preview page and the linxiq skill (`linxiq agent setup`), and the linxiq command.
  RMDir /r "$INSTDIR\preview"
  RMDir /r "$INSTDIR\skills"
  RMDir /r "$INSTDIR\adapters"
  RMDir /r "$INSTDIR\company"
  RMDir /r "$INSTDIR\canvas"
  RMDir /r "$INSTDIR\terminal"
  File /r "${STAGE}\adapters"
  File /r "${STAGE}\company"
  File /r "${STAGE}\canvas"
  File /r "${STAGE}\terminal"
  File /r "${STAGE}\preview"
  File /r "${STAGE}\skills"
  File /r "${STAGE}\bin"
  ; $INSTDIR\bin on the machine PATH, once. The value is read and written as it is in the registry (REG_EXPAND_SZ,
  ; %SystemRoot% kept): .NET's SetEnvironmentVariable would store it expanded as REG_SZ.
  nsExec::ExecToLog `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$k=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment',$$true); $$p=[string]$$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$d='$INSTDIR\bin'; if (-not (($$p -split ';') -contains $$d)) { $$k.SetValue('Path',($$p.TrimEnd(';')+';'+$$d),[Microsoft.Win32.RegistryValueKind]::ExpandString) }; $$k.Close()"`
  Pop $0
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000

  CreateDirectory "${HOME}"
  CreateDirectory "${HOME}\service"
  CreateDirectory "${HOME}\logs"

  ; Whose computer this is: the person running the first install (an update, run by the service as SYSTEM, keeps it).
  IfFileExists "${HOME}\service\owner.json" owned 0
    ReadEnvStr $1 USERDOMAIN
    ReadEnvStr $2 USERNAME
    StrCmp $2 "" owned
    StrCmp $2 "SYSTEM" owned
    ; Run as SYSTEM (the service's update), USERNAME is the computer's own account, PC$: not a person.
    StrCpy $3 $2 1 -1
    StrCmp $3 "$$" owned
    FileOpen $0 "${HOME}\service\owner.json" w
    FileWrite $0 `{"user":"$1\\$2"}`
    FileClose $0
  owned:

  ; The drivers in the place the runtime looks for them, with the manifest it checks.
  RMDir /r "${HOME}\device-drivers\install-bundled"
  SetOutPath "${HOME}\device-drivers\install-bundled"
  File /r "${STAGE}\drivers\*.*"
  FileOpen $0 "${HOME}\device-drivers\current.json" w
  FileWrite $0 `{"version":1,"platform":"win32","arch":"x64","bundle":"install-bundled","desktopVersion":"${DESKTOP_VERSION}","desktop":"node_modules\\@trycua\\cua-driver\\dist\\index.js"}`
  FileClose $0
  ; dsh-screen: this computer's screen video (H.264, with its own GStreamer), where the runtime looks for it.
  RMDir /r "${HOME}\device-drivers\screen"
  SetOutPath "${HOME}\device-drivers\screen"
  File /r "${STAGE}\screen\*.*"
  SetOutPath "$INSTDIR"
  ; The marker the tray finds the home by.
  FileOpen $0 "${HOME}\install.json" w
  FileWrite $0 `{"mode":"service","version":"${VERSION}"}`
  FileClose $0

  DetailPrint "正在检查桌面驱动…"
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINXIQ_HOME", t "${HOME}")i'
  nsExec::ExecToLog `"$INSTDIR\node\node.exe" "$INSTDIR\linxiq.mjs" drivers`
  Pop $0

  ; The home: people signed in here may read the drivers, the marker, control.json (the tray's pipe) and the logs;
  ; the identity, the settings, the session link's token and the local record are SYSTEM's and the administrators'.
  nsExec::Exec `icacls "${HOME}" ${ACL_PUBLIC}`
  Pop $0
  ; Folders take the inheritance flags; files do not (icacls refuses (OI)(CI) on a file after it removed the
  ; inheritance, which left a file nobody could read). Files are given to the Administrators first, so an earlier
  ; such file is repaired.
  !macro PrivateFolder PATH
    IfFileExists "${PATH}\*.*" 0 +3
      nsExec::Exec `icacls "${PATH}" ${ACL_PRIVATE}`
      Pop $0
  !macroend
  !macro PrivateFile PATH
    IfFileExists "${PATH}" 0 +5
      nsExec::Exec `takeown /f "${PATH}" /a`
      Pop $0
      nsExec::Exec `icacls "${PATH}" ${ACL_PRIVATE_FILE}`
      Pop $0
  !macroend
  !insertmacro PrivateFolder "${HOME}\remote"
  !insertmacro PrivateFolder "${HOME}\service"
  !insertmacro PrivateFolder "${HOME}\updates"
  !insertmacro PrivateFolder "${HOME}\agents"
  ; The service workbench keeps this computer's tunnel token there (services.js): made now so it is private from the start.
  CreateDirectory "${HOME}\services"
  !insertmacro PrivateFolder "${HOME}\services"
  !insertmacro PrivateFile "${HOME}\settings.json"
  !insertmacro PrivateFile "${HOME}\audit.jsonl"
  !insertmacro PrivateFile "${HOME}\agent-work.jsonl"

  ; The service: automatic start, started again when it ends.
  nsExec::Exec `sc.exe query ${SERVICE}`
  Pop $0
  StrCmp $0 "0" 0 create
    nsExec::Exec `sc.exe config ${SERVICE} binPath= "\"$INSTDIR\linxiq-service.exe\"" start= auto obj= LocalSystem DisplayName= "灵栖 linxiq"`
    Pop $0
    Goto configured
  create:
    nsExec::Exec `sc.exe create ${SERVICE} binPath= "\"$INSTDIR\linxiq-service.exe\"" start= auto obj= LocalSystem DisplayName= "灵栖 linxiq"`
    Pop $0
  configured:
  nsExec::Exec `sc.exe description ${SERVICE} "灵栖 linxiq：开机自启，让本机随时可被账号里的其他设备和助手远程查看、操作。"`
  Pop $0
  nsExec::Exec `sc.exe failure ${SERVICE} reset= 86400 actions= restart/5000/restart/10000/restart/30000`
  Pop $0
  ; The person signed in here (interactive users) may start and stop it: the tray's 退出灵栖 stops it, opening linxiq
  ; starts it again. System and administrators keep full control; services and others only read it.
  nsExec::Exec `sc.exe sdset ${SERVICE} "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWRPWPLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)"`
  Pop $0
  nsExec::Exec `sc.exe start ${SERVICE}`
  Pop $0

  ; Ctrl+Alt+Del from a remote window (dsh-screen's SendSAS on the screen host): Windows sends it for services only
  ; where policy allows software SAS (SoftwareSASGeneration 1 = services, 3 = services and Ease of Access apps). The
  ; value found at the first install is kept for the uninstaller.
  SetRegView 64
  ClearErrors
  ReadRegDWORD $0 HKLM "${POLICY_KEY}" "SoftwareSASGeneration"
  IfErrors 0 +2
    StrCpy $0 "none"
  IfFileExists "${HOME}\service\sas-policy-before.txt" sasKept 0
    FileOpen $1 "${HOME}\service\sas-policy-before.txt" w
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
  !insertmacro StopLinxiq
  nsExec::Exec `sc.exe delete ${SERVICE}`
  Pop $0
  DeleteRegKey HKLM "${UNINSTALL_KEY}"
  ; The software SAS policy as it was before linxiq.
  IfFileExists "${HOME}\service\sas-policy-before.txt" 0 sasRestored
    FileOpen $1 "${HOME}\service\sas-policy-before.txt" r
    FileRead $1 $0
    FileClose $1
    SetRegView 64
    StrCmp $0 "none" 0 +3
      DeleteRegValue HKLM "${POLICY_KEY}" "SoftwareSASGeneration"
      Goto +2
      WriteRegDWORD HKLM "${POLICY_KEY}" "SoftwareSASGeneration" $0
    SetRegView 32
    Delete "${HOME}\service\sas-policy-before.txt"
  sasRestored:
  Delete "$SMPROGRAMS\灵栖 linxiq.lnk"
  ; $INSTDIR\bin off the machine PATH again (read and written as it is, as the install did).
  nsExec::ExecToLog `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$k=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment',$$true); $$p=[string]$$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$d='$INSTDIR\bin'; $$k.SetValue('Path',((($$p -split ';') | Where-Object { $$_ -and $$_ -ne $$d }) -join ';'),[Microsoft.Win32.RegistryValueKind]::ExpandString); $$k.Close()"`
  Pop $0
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
  Delete "${HOME}\install.json"
  RMDir /r "${HOME}\device-drivers"
  RMDir /r "$INSTDIR"
SectionEnd

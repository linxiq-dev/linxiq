; Replacing a linxiq that runs (installer.nsi; tried by tests/windows-replace.test.mjs in a folder of its own).
;
; An Agent's linxiq-mcp.exe stays: the Agent started it and does not start it again, so it would be without linxiq's tools
; ("Transport closed") until the person opens the conversation anew. A program that runs cannot be written, but it can be
; renamed, and it goes on: it waits for linxiq's shared process (mcp-hub.js) and starts the new one by itself. So that it
; does not start one from files half replaced, node.exe is away from the first moment, and comes back last.
;
; In order: SetLinxiqAside, StopLinxiq $R8, the files with NewAgentProgram among them, NewNode. The includer defines
; SERVICE, HOME and STAGE. Uninstalling ends them all: StopLinxiq "".

; → $R8: the programs StopLinxiq leaves running. None when node.exe did not go aside: a linxiq-mcp would start it in between.
!macro SetLinxiqAside
  ; Left by the updates before, where their Agents have gone since.
  Delete "$INSTDIR\linxiq-mcp.old-*.exe"
  Delete "$INSTDIR\node\node.old-*.exe"
  System::Call 'kernel32::GetTickCount()i.R7'
  StrCpy $R8 "linxiq-mcp*"
  IfFileExists "$INSTDIR\node\node.exe" 0 +5
    ClearErrors
    Rename "$INSTDIR\node\node.exe" "$INSTDIR\node\node.old-$R7.exe"
    IfErrors 0 +2
      StrCpy $R8 ""
  ClearErrors
!macroend

; Stop the service, then whatever else of linxiq still runs from its folders (the tray and the session host in
; each session, the drivers, the Agents' shared process), so their files can be replaced. KEEP: a name that stays.
!macro StopLinxiq KEEP
  SetShellVarContext current
  nsExec::Exec `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$s = Get-Service ${SERVICE} -ErrorAction SilentlyContinue; if ($$s -and $$s.Status -ne 'Stopped') { Stop-Service ${SERVICE} -Force -ErrorAction SilentlyContinue; try { $$s.WaitForStatus('Stopped', '00:00:20') } catch {} }"`
  Pop $0
  ; linxiq-mcp goes first where it goes: it starts linxiq's Node again when the process it talks to is gone.
  nsExec::Exec `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$keep = '${KEEP}'; $$roots = @('$INSTDIR', '${HOME}\device-drivers'); Get-CimInstance Win32_Process | Where-Object { $$p = $$_.ExecutablePath; $$p -and -not ($$keep -and $$_.Name -like $$keep) -and ($$roots | Where-Object { $$p.StartsWith($$_, [StringComparison]::OrdinalIgnoreCase) }) } | Sort-Object { $$_.Name -notlike 'linxiq-mcp*' } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
  Pop $0
  SetShellVarContext all
  Sleep 1000
!macroend

; The new linxiq-mcp.exe, beside the one that Agents still run.
!macro NewAgentProgram
  IfFileExists "$INSTDIR\linxiq-mcp.exe" 0 +2
    Rename "$INSTDIR\linxiq-mcp.exe" "$INSTDIR\linxiq-mcp.old-$R7.exe"
  ClearErrors
  File "${STAGE}\linxiq-mcp.exe"
  ; Not in use by anybody: gone at once.
  Delete "$INSTDIR\linxiq-mcp.old-$R7.exe"
  ClearErrors
!macroend

; Last of the files: from now on a waiting linxiq-mcp starts the new linxiq.
!macro NewNode
  SetOutPath "$INSTDIR"
  File /r /x node.exe "${STAGE}\node"
  SetOutPath "$INSTDIR\node"
  File "/oname=node.new.exe" "${STAGE}\node\node.exe"
  Delete "$INSTDIR\node\node.exe"
  Rename "$INSTDIR\node\node.new.exe" "$INSTDIR\node\node.exe"
  Delete "$INSTDIR\node\node.new.exe"
  Delete "$INSTDIR\node\node.old-$R7.exe"
  ClearErrors
  SetOutPath "$INSTDIR"
!macroend

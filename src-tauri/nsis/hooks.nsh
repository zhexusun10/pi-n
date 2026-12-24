; Pi^n Windows NSIS installer hooks.
;
; 1. Confirm the desktop GUI is closed (or let the user cancel) BEFORE any
;    destructive cleanup, so a cancelled upgrade cannot break the existing
;    installation. Then terminate only this installation's bundled backend,
;    ACP adapter and Node, and remove stale `runtime/` and `node/` directories
;    before extracting the new version so deleted files from older Pi baselines
;    cannot survive an in-place upgrade and fail `.pi-n-bundled-manifest.json`
;    verification.
; 2. Notify Windows Explorer to refresh its shell icon cache after install or
;    upgrade so updated application icons appear immediately.
; 3. On uninstall, stop the bundled runtime and reclaim directories that locked
;    native modules may have left behind.

!include "LogicLib.nsh"
; Resolve the helper relative to this include at compile time, before the
; preinstall macro is expanded from Tauri's generated installer script.
!define PI_N_STOP_RUNTIME_SCRIPT "${__FILEDIR__}\stop-installation-runtime.ps1"

!macro PI_N_REQUIRE_DIRECTORY_REMOVED directory
  ${If} ${FileExists} "${directory}\*.*"
    MessageBox MB_OK|MB_ICONSTOP "Cannot replace Pi^n's bundled runtime. Close this installation and retry. No other Pi^n installations will be stopped." /SD IDOK
    Pop $1
    Pop $0
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

; Tauri's own running-app check (RestartManager + user prompt) normally runs
; AFTER this hook. Invoke it first, saving every register it touches, so the
; user can cancel before `runtime/` and `node/` are deleted. `${PRODUCTNAME}`
; and `${MAINBINARYNAME}` resolve when the macro is expanded by the generated
; installer, after Tauri defines them.
!macro PI_N_CONFIRM_APP_CLOSED
  Push $0
  Push $1
  Push $2
  Push $3
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  !ifmacrodef CheckIfAppIsRunning
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !endif
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; Run the scoped stop helper. On install a failure aborts (stale files must not
; survive); on uninstall it is best-effort so removal can still proceed.
!macro PI_N_STOP_BUNDLED_RUNTIME STRICT
  Push $0
  Push $1
  InitPluginsDir
  File /oname=$PLUGINSDIR\pi-n-stop-runtime.ps1 "${PI_N_STOP_RUNTIME_SCRIPT}"
  ; -File receives the directory as data, including spaces, apostrophes and &.
  ; The trailing \. also makes a drive-root directory safe in Windows argv.
  nsExec::ExecToStack /TIMEOUT=20000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\pi-n-stop-runtime.ps1" -InstallDirectory "$INSTDIR\."'
  Pop $0
  Pop $1
  Delete "$PLUGINSDIR\pi-n-stop-runtime.ps1"
  !if "${STRICT}" == "1"
    ${If} $0 != 0
      DetailPrint "Pi^n runtime cleanup failed ($0): $1"
      MessageBox MB_OK|MB_ICONSTOP "Cannot stop this installation's old Pi^n runtime. Close it and retry. No other Pi^n installations will be stopped." /SD IDOK
      Pop $1
      Pop $0
      SetErrorLevel 1
      Abort
    ${EndIf}
  !endif
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Let the user cancel before anything is deleted.
  !insertmacro PI_N_CONFIRM_APP_CLOSED
  Push $0
  Push $1
  !insertmacro PI_N_STOP_BUNDLED_RUNTIME "1"
  RMDir /r "$INSTDIR\runtime"
  !insertmacro PI_N_REQUIRE_DIRECTORY_REMOVED "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\node"
  !insertmacro PI_N_REQUIRE_DIRECTORY_REMOVED "$INSTDIR\node"
  ClearErrors
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  System::Call 'shell32.dll::SHChangeNotify(l, l, i, i) v (0x08000000, 0, 0, 0)'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Stop the bundled runtime before Tauri's own running-app check and file
  ; removal. A lingering process must not block uninstall; POSTUNINSTALL
  ; reclaims what it can.
  !insertmacro PI_N_STOP_BUNDLED_RUNTIME "0"
  ClearErrors
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Locked native modules can leave these behind after Tauri's file removal.
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\node"
  ClearErrors
!macroend

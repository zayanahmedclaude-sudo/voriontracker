; Vorion Tracker NSIS hooks for the Tauri installer.
; Port of agent/scripts/installer.nsh (electron-builder) plus the one-time
; migration from the Electron build.
;
; Command-line options (unchanged):
;   /DEVICETOKEN=<token>   pre-approved device token (or env VORION_DEVICE_TOKEN)
;   /SERVERURL=<url>       API server (default https://api.vorionsystems.com)
;   /EMPLOYEENAME=<name>   employee name shown to the approving administrator
;   /ENROLL=<code>         the company's enrollment code from HourKeepr > Deploy agent
;                          (or env VORION_ENROLL_CODE). It names the company the
;                          computer enrolls into; an admin still approves it.
;                          Passed to the enrollment window and the supervisor in
;                          the VORION_ENROLL_CODE environment variable (never on a
;                          command line) and cleared afterwards.

!include "FileFunc.nsh"
!include "LogicLib.nsh"

Var VorionDeviceToken
Var VorionServerUrl
Var VorionEmployeeName
Var VorionEnrollCode
Var VorionHadService

!define VORION_SERVICE_KEY "SYSTEM\CurrentControlSet\Services\VorionTrackerSupervisor"
!define VORION_LEGACY_UNINSTALLER "Uninstall Vorion Tracker.exe"

!macro NSIS_HOOK_PREINSTALL
  ${GetParameters} $R0
  ${GetOptions} $R0 "/DEVICETOKEN=" $VorionDeviceToken
  ${GetOptions} $R0 "/SERVERURL=" $VorionServerUrl
  ${GetOptions} $R0 "/EMPLOYEENAME=" $VorionEmployeeName
  ${GetOptions} $R0 "/ENROLL=" $VorionEnrollCode
  ${If} $VorionDeviceToken == ""
    ReadEnvStr $VorionDeviceToken "VORION_DEVICE_TOKEN"
  ${EndIf}
  ${If} $VorionEnrollCode == ""
    ReadEnvStr $VorionEnrollCode "VORION_ENROLL_CODE"
  ${EndIf}
  ${If} $VorionServerUrl == ""
    StrCpy $VorionServerUrl "https://api.vorionsystems.com"
  ${EndIf}

  ReadRegStr $VorionHadService HKLM "${VORION_SERVICE_KEY}" "ImagePath"

  ; Stop the running supervisor service (which also stops the agent it guards),
  ; so their locked .exe files can be overwritten. "--prepare-update" preserves
  ; the device enrollment and pending screenshots (both in ProgramData, not
  ; $INSTDIR). Both the Electron (resources\) and Tauri ($INSTDIR\) supervisor
  ; builds support this flag. The installer is elevated, so it succeeds.
  ${If} ${FileExists} "$INSTDIR\VorionSupervisor.exe"
    nsExec::ExecToStack /TIMEOUT=120000 '"$INSTDIR\VorionSupervisor.exe" --prepare-update'
    Pop $R2
    Pop $R5
  ${ElseIf} ${FileExists} "$INSTDIR\resources\VorionSupervisor.exe"
    nsExec::ExecToStack /TIMEOUT=120000 '"$INSTDIR\resources\VorionSupervisor.exe" --prepare-update'
    Pop $R2
    Pop $R5
  ${EndIf}
  Sleep 1500

  ; One-time migration: remove the Electron build in place, keeping the
  ; enrollment ("--updated" makes its uninstaller preserve the service data).
  ${If} ${FileExists} "$INSTDIR\${VORION_LEGACY_UNINSTALLER}"
    DetailPrint "Removing the previous Vorion Tracker (Electron) build..."
    ExecWait '"$INSTDIR\${VORION_LEGACY_UNINSTALLER}" /S --updated _?=$INSTDIR' $R2
    Delete "$INSTDIR\${VORION_LEGACY_UNINSTALLER}"
    RMDir /r "$INSTDIR\resources"
    RMDir /r "$INSTDIR\locales"
    Delete "$INSTDIR\*.pak"
    Delete "$INSTDIR\*.dat"
    Delete "$INSTDIR\*.bin"
    Delete "$INSTDIR\*.dll"
    Delete "$INSTDIR\LICENSE*"
    Delete "$INSTDIR\vk_swiftshader_icd.json"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Trust Vorion's code-signing certificate on this managed computer so the
  ; signed binaries validate (Root: chain, TrustedPublisher: signer).
  nsExec::ExecToStack '"$SYSDIR\certutil.exe" -addstore -f "Root" "$INSTDIR\VorionPublic.cer"'
  Pop $R2
  Pop $R5
  ${If} $R2 != 0
    MessageBox MB_ICONSTOP "Could not install the Vorion root certificate:$\r$\n$R5"
    Abort
  ${EndIf}
  nsExec::ExecToStack '"$SYSDIR\certutil.exe" -addstore -f "TrustedPublisher" "$INSTDIR\VorionPublic.cer"'
  Pop $R2
  Pop $R5
  ${If} $R2 != 0
    MessageBox MB_ICONSTOP "Could not trust the Vorion software publisher:$\r$\n$R5"
    Abort
  ${EndIf}

  ; The enrollment code reaches the enrollment window / supervisor through the
  ; environment (inherited by the child processes), not the command line.
  ${If} $VorionEnrollCode != ""
    System::Call 'Kernel32::SetEnvironmentVariable(t "VORION_ENROLL_CODE", t "$VorionEnrollCode") i .R4'
  ${EndIf}

  ${If} $VorionHadService == ""
  ${AndIf} $VorionDeviceToken == ""
  ${AndIf} $VorionEmployeeName == ""
  ${AndIfNot} ${Silent}
    ; First install: the tracker shows its enrollment screen (employee name,
    ; company code, server) and waits for an administrator to approve the device.
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --enroll --server "$VorionServerUrl"' $R2
    System::Call 'Kernel32::SetEnvironmentVariable(t "VORION_ENROLL_CODE", i 0) i .R4'
    ${If} $R2 != 0
      MessageBox MB_ICONSTOP "Device enrollment was not completed. Run setup again to enroll this computer."
      Abort
    ${EndIf}
  ${Else}
    ; Upgrade or unattended install: reuse the stored enrollment, or the
    ; token / employee name passed on the command line.
    ${If} $VorionDeviceToken != ""
      System::Call 'Kernel32::SetEnvironmentVariable(t "VORION_DEVICE_TOKEN", t "$VorionDeviceToken") i .R4'
    ${EndIf}
    ${If} $VorionEmployeeName != ""
      nsExec::ExecToStack /TIMEOUT=900000 '"$INSTDIR\VorionSupervisor.exe" --install --server "$VorionServerUrl" --employee-name "$VorionEmployeeName" --agent "$INSTDIR\${MAINBINARYNAME}.exe"'
    ${Else}
      nsExec::ExecToStack /TIMEOUT=900000 '"$INSTDIR\VorionSupervisor.exe" --install --server "$VorionServerUrl" --agent "$INSTDIR\${MAINBINARYNAME}.exe"'
    ${EndIf}
    Pop $R2
    Pop $R5
    System::Call 'Kernel32::SetEnvironmentVariable(t "VORION_DEVICE_TOKEN", i 0) i .R4'
    System::Call 'Kernel32::SetEnvironmentVariable(t "VORION_ENROLL_CODE", i 0) i .R4'
    StrCpy $VorionDeviceToken ""
    StrCpy $VorionEnrollCode ""
    ${If} $R2 != 0
      MessageBox MB_ICONSTOP "Vorion supervisor installation failed:$\r$\n$R5"
      Abort
    ${EndIf}
  ${EndIf}

  ; Administrator shortcuts. "Stop" asks for an administrator user name and
  ; password; "Start" re-enables the service after an approved stop.
  ; The folder keeps its install-time name (startMenuFolder); the shortcuts
  ; carry the HourKeepr name. Pre-rebrand shortcuts are removed on upgrade.
  CreateDirectory "$SMPROGRAMS\Vorion Tracker"
  Delete "$SMPROGRAMS\Vorion Tracker\Stop Vorion Tracker (administrator).lnk"
  Delete "$SMPROGRAMS\Vorion Tracker\Start Vorion Tracker (administrator).lnk"
  CreateShortCut "$SMPROGRAMS\Vorion Tracker\Stop HourKeepr (administrator).lnk" "$INSTDIR\VorionSupervisor.exe" "--stop"
  CreateShortCut "$SMPROGRAMS\Vorion Tracker\Start HourKeepr (administrator).lnk" "$INSTDIR\VorionSupervisor.exe" "--start"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  Delete "$SMPROGRAMS\Vorion Tracker\Stop HourKeepr (administrator).lnk"
  Delete "$SMPROGRAMS\Vorion Tracker\Start HourKeepr (administrator).lnk"
  Delete "$SMPROGRAMS\Vorion Tracker\Stop Vorion Tracker (administrator).lnk"
  Delete "$SMPROGRAMS\Vorion Tracker\Start Vorion Tracker (administrator).lnk"
  ${If} $UpdateMode = 1
    ; Replacing binaries: keep enrollment and pending screenshots.
    ExecWait '"$INSTDIR\VorionSupervisor.exe" --prepare-update' $R2
  ${Else}
    ExecWait '"$INSTDIR\VorionSupervisor.exe" --uninstall-elevated' $R2
  ${EndIf}
!macroend

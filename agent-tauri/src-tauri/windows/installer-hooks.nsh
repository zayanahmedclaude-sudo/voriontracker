; HourKeepr Tracker NSIS hooks for the Tauri installer.
; Port of agent/scripts/installer.nsh (electron-builder) plus the one-time
; migration from earlier builds installed as "Vorion Tracker":
;   - the Electron agent (<= 1.2.0) in C:\Program Files\Vorion Tracker
;   - Tauri 2.0.x test builds in the same folder
; Both are removed in place while the device enrollment and pending
; screenshots (ProgramData\VorionTracker) are kept, so employees do not have
; to enroll again.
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
Var LegacyDir

; Internal names kept from the Vorion build so upgrades find the running
; service and its stored enrollment.
!define VORION_SERVICE_KEY "SYSTEM\CurrentControlSet\Services\VorionTrackerSupervisor"
!define VORION_LEGACY_UNINSTALLER "Uninstall Vorion Tracker.exe"
!define LEGACY_NAME "Vorion Tracker"

; Stops the supervisor service (and the agent it guards) through whichever
; supervisor binary is found first. "--prepare-update" keeps the enrollment.
!macro HK_PREPARE_UPDATE_IN DIR
  ${If} ${FileExists} "${DIR}\VorionSupervisor.exe"
    nsExec::ExecToStack /TIMEOUT=120000 '"${DIR}\VorionSupervisor.exe" --prepare-update'
    Pop $R2
    Pop $R5
  ${ElseIf} ${FileExists} "${DIR}\resources\VorionSupervisor.exe"
    nsExec::ExecToStack /TIMEOUT=120000 '"${DIR}\resources\VorionSupervisor.exe" --prepare-update'
    Pop $R2
    Pop $R5
  ${EndIf}
!macroend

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
  StrCpy $LegacyDir "$PROGRAMFILES64\${LEGACY_NAME}"

  ; Stop the running supervisor service so locked .exe files can be replaced.
  ; It may live in this install folder or in the pre-rename folder.
  !insertmacro HK_PREPARE_UPDATE_IN "$INSTDIR"
  ${If} $LegacyDir != $INSTDIR
    !insertmacro HK_PREPARE_UPDATE_IN "$LegacyDir"
  ${EndIf}
  Sleep 1500

  ; Electron build in this folder (an install that kept the old folder).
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

  ; Pre-rename folder (C:\Program Files\Vorion Tracker): remove the Electron
  ; agent or a Tauri 2.0.x build in place, keeping the enrollment, then the
  ; folder and the old shortcuts.
  ${If} $LegacyDir != $INSTDIR
  ${AndIf} ${FileExists} "$LegacyDir\*.*"
    ${If} ${FileExists} "$LegacyDir\${VORION_LEGACY_UNINSTALLER}"
      DetailPrint "Removing the previous Vorion Tracker (Electron) build..."
      ExecWait '"$LegacyDir\${VORION_LEGACY_UNINSTALLER}" /S --updated _?=$LegacyDir' $R2
    ${EndIf}
    ${If} ${FileExists} "$LegacyDir\uninstall.exe"
      DetailPrint "Removing the previous Vorion Tracker build..."
      ; /UPDATE: its uninstall hook runs --prepare-update (keeps enrollment).
      ExecWait '"$LegacyDir\uninstall.exe" /S /UPDATE _?=$LegacyDir' $R2
    ${EndIf}
    RMDir /r "$LegacyDir"
    ; Shortcuts the old builds leave behind in update mode.
    Delete "$DESKTOP\${LEGACY_NAME}.lnk"
    Delete "$SMPROGRAMS\${LEGACY_NAME}.lnk"
    Delete "$SMPROGRAMS\${LEGACY_NAME}\${LEGACY_NAME}.lnk"
    Delete "$SMPROGRAMS\${LEGACY_NAME}\Stop ${LEGACY_NAME}.lnk"
    Delete "$SMPROGRAMS\${LEGACY_NAME}\Stop ${LEGACY_NAME} (administrator).lnk"
    Delete "$SMPROGRAMS\${LEGACY_NAME}\Start ${LEGACY_NAME} (administrator).lnk"
    Delete "$SMPROGRAMS\${LEGACY_NAME}\Stop HourKeepr (administrator).lnk"
    Delete "$SMPROGRAMS\${LEGACY_NAME}\Start HourKeepr (administrator).lnk"
    RMDir "$SMPROGRAMS\${LEGACY_NAME}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Trust the HourKeepr code-signing certificate on this managed computer so
  ; the signed binaries validate (Root: chain, TrustedPublisher: signer).
  nsExec::ExecToStack '"$SYSDIR\certutil.exe" -addstore -f "Root" "$INSTDIR\VorionPublic.cer"'
  Pop $R2
  Pop $R5
  ${If} $R2 != 0
    MessageBox MB_ICONSTOP "Could not install the HourKeepr code-signing certificate:$\r$\n$R5" /SD IDOK
    Abort
  ${EndIf}
  nsExec::ExecToStack '"$SYSDIR\certutil.exe" -addstore -f "TrustedPublisher" "$INSTDIR\VorionPublic.cer"'
  Pop $R2
  Pop $R5
  ${If} $R2 != 0
    MessageBox MB_ICONSTOP "Could not trust the HourKeepr software publisher:$\r$\n$R5" /SD IDOK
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
      MessageBox MB_ICONSTOP "Device enrollment was not completed. Run setup again to enroll this computer." /SD IDOK
      Abort
    ${EndIf}
  ${Else}
    ; Upgrade or unattended install: reuse the stored enrollment, or the
    ; token / employee name passed on the command line. --install re-creates
    ; the service pointing at this folder's agent.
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
      MessageBox MB_ICONSTOP "HourKeepr supervisor installation failed:$\r$\n$R5" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  ; Administrator shortcuts. "Stop" asks for an administrator user name and
  ; password; "Start" re-enables the service after an approved stop.
  CreateDirectory "$SMPROGRAMS\${STARTMENUFOLDER}"
  CreateShortCut "$SMPROGRAMS\${STARTMENUFOLDER}\Stop HourKeepr (administrator).lnk" "$INSTDIR\VorionSupervisor.exe" "--stop"
  CreateShortCut "$SMPROGRAMS\${STARTMENUFOLDER}\Start HourKeepr (administrator).lnk" "$INSTDIR\VorionSupervisor.exe" "--start"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  Delete "$SMPROGRAMS\${STARTMENUFOLDER}\Stop HourKeepr (administrator).lnk"
  Delete "$SMPROGRAMS\${STARTMENUFOLDER}\Start HourKeepr (administrator).lnk"
  ${If} $UpdateMode = 1
    ; Replacing binaries: keep enrollment and pending screenshots.
    ExecWait '"$INSTDIR\VorionSupervisor.exe" --prepare-update' $R2
  ${Else}
    ExecWait '"$INSTDIR\VorionSupervisor.exe" --uninstall-elevated' $R2
  ${EndIf}
!macroend

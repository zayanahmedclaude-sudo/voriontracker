# HourKeepr Tracker — Tauri 2 desktop app

Replaces the Electron agent in `../agent`. Same server API, same supervisor
service and protected queue, same behaviour. The Electron folder is kept until
this build has been verified on employee machines.

## Why it is lighter

| | Electron agent | Tauri agent |
|---|---|---|
| Processes while running in the tray | main + GPU + renderer + hidden capture window | one Rust process |
| UI | Chromium kept alive (hidden window) | WebView2 created when the window opens, destroyed when it closes |
| Live view | hidden BrowserWindow + `getUserMedia` | LiveKit Rust SDK, only while an admin is watching |
| Foreground app | `powershell.exe` started on every lookup (`active-win` was never installed) | `GetForegroundWindow` (Win32) |
| Blocked apps | `tasklist` + `taskkill` processes | Toolhelp snapshot + `TerminateProcess` |
| USB / network drives | PowerShell CIM query every minute | `GetLogicalDrives` / `GetDriveType` |
| Website block | temp `.ps1` run with `-ExecutionPolicy Bypass` | registry API + `InternetSetOption` |
| Timers | ~12 independent `setInterval`s | one 1-second scheduler, single-flight jobs |

## Requirements it implements

- **No employee can close it.** No Quit item in the tray. Closing the window only
  hides the UI. Killing the process: the supervisor service relaunches it
  within ~2 s. Stopping the service needs admin rights. The only way to stop
  it is **Stop tracker (administrator)** (tray menu, app menu, or Start menu
  shortcut), which asks for a Windows administrator **user name and password**.
  The LocalSystem supervisor verifies them (`LogonUser` + BUILTIN\Administrators
  membership). Five wrong attempts lock it for 15 minutes. Every attempt is
  reported as a security event (`agent_stop_denied` / `agent_stopped_by_admin`).
  After an approved stop the service stays disabled (also across reboots) until
  an administrator runs **Start HourKeepr (administrator)**.
- **Live view only on request.** Nothing is captured or sent until the dashboard
  creates a live-view request. The web API now pushes `live-view-request` /
  `live-view-stop` over the socket server, so the stream starts in about a second
  and stops as soon as the admin closes it. A poll (every 60 s idle, 15 s while
  streaming) remains as the fallback and stops the stream ~15 s after the
  viewer's heartbeat lapses.
- **Antivirus.** See "Avoiding antivirus false positives" below.

## Develop

```bash
npm install
npm run app:dev        # Vite + tauri dev (debug build, console logs)
```

Dev builds read `WORKTRACK_SERVER`, `SOCKET_SERVER_URL`, `VORION_DEVICE_TOKEN`
from the environment. Without the supervisor service installed, the
admin-stop check runs locally against Windows credentials.

Tests: `cd src-tauri && cargo test`

## Release

One-time setup:

1. Updater key (keep it next to the code-signing PFX, never commit it):
   `npx tauri signer generate -w ../VorionSign/updater.key`
   Put the printed public key in `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`.
2. Install the Windows SDK signing tools (`signtool.exe`).

Each release (bump `version` in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `package.json`):

```powershell
npm run app:build
```

Signing uses the Vorion Systems code-signing certificate from the Windows
certificate store (Current User > Personal) when `VORION_SIGN_PASSWORD` is not
set; the updater key has no password. Keep the same certificate: Electron
1.2.0 agents only install an update signed by this publisher.

Upload `HourKeeprTrackerSetup.exe`, `VorionTrackerSetup.exe` (same file, for
old download links), `latest.json` and `latest.yml` from
`C:/vorion-build/target/release/bundle/nsis/` to a GitHub release `v<version>`
(title "HourKeepr Tracker <version>") in `VorionDevTeam/tracker-download`.

Since 2.0.1 the app installs as **HourKeepr Tracker** in
`C:\Program Files\HourKeepr Tracker`. The installer removes an Electron or
Tauri build from the old `C:\Program Files\Vorion Tracker` folder in place and
keeps the device enrollment. Internal names stay: the `VorionTrackerSupervisor`
service, `VorionSupervisor.exe`, `%APPDATA%\Vorion Tracker`,
`ProgramData\VorionTracker` and the app identifier.

### Migrating the existing Electron fleet

Electron agents check `latest.yml` on the same release repository. The build
writes one that points at the Tauri installer, so the next "Restart and Update"
on each machine installs the Tauri agent. The installer:

1. backs up the device enrollment and pending screenshots (`--backup-update`),
2. runs the old Electron uninstaller with `--updated` (keeps the enrollment),
3. installs the Tauri agent to the same folder with the same exe name,
4. re-registers the supervisor service and reuses the enrollment.

Employees sign in once after the upgrade (Electron's encrypted token cannot be
read outside Chromium). The device id, alerts and queued timeline events carry over.

Installer switches are unchanged: `/DEVICETOKEN=`, `/SERVERURL=`, `/EMPLOYEENAME=`, `/S`.

## Avoiding antivirus false positives

No installer can promise zero detections, but these are the things AV engines
score, and how this build handles each:

- **No script hosts.** The agent never starts PowerShell, cmd, `tasklist`,
  `taskkill`, `sc.exe` or WMI, and never writes or runs `.ps1` files. (The
  Electron agent did all of these, including `-ExecutionPolicy Bypass`.)
- **Everything is signed.** `scripts/sign-file.ps1` signs the app exe, the
  supervisor and the installer with SHA-256 + RFC 3161 timestamp. A release
  build fails if signing is not possible.
- **No packers, version info present.** Tauri binaries are not packed; both exes
  carry company/product version resources.
- **Transparent behaviour.** Visible tray icon, monitoring notice in the UI, a
  documented service.

Still recommended before each release:

1. Submit `HourKeeprTrackerSetup.exe` to Microsoft as **software developer → incorrectly
   detected** at <https://www.microsoft.com/wdsi/filesubmission>.
2. For managed devices, add Defender exclusions by **certificate/publisher** via
   Intune/GPO rather than by path.
3. The current certificate is self-signed (trusted only on machines where the
   installer added it). An OV/EV code-signing certificate from a public CA
   removes the SmartScreen warning on first install and builds reputation faster.

## Layout

```
src/                React UI (login, workday, messages, admin stop, enrollment)
src-tauri/src/
  agent.rs          identity, HTTP API, sessions, monitoring, heartbeat, idle/lock
  screenshots.rs    GDI capture, WebP, protected queue, R2 upload + commit
  live.rs           on-demand LiveKit publishing
  policy.rs         policy sync, socket.io, blocked apps / websites
  website_block.rs  PAC server + per-user proxy setting
  telemetry.rs      file / USB / transfer / after-hours events
  alerts.rs         admin messages
  timeline.rs       durable timeline outbox (Electron-compatible files)
  admin.rs          administrator-gated stop
  scheduler.rs      single timer loop
  platform/         Win32 integration
  supervisor.rs     named-pipe client for the service
  enroll.rs         first-install enrollment screen (--enroll)
  updater.rs        signed auto-update
src-tauri/windows/installer-hooks.nsh   NSIS hooks (service, migration, shortcuts)
supervisor/         VorionSupervisor service (.NET 8) with admin-stop verification
```

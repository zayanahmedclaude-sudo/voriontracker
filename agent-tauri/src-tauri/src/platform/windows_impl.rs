use super::{ForegroundWindow, Frame, InputProbe, Location, MountedVolume};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, HWND, LPARAM, LocalFree, POINT, RECT};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, EnumDisplayMonitors, GetDC, GetMonitorInfoW,
    ReleaseDC, SelectObject, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT,
    DIB_RGB_COLORS, HALFTONE, HDC, HMONITOR, MONITORINFO, SRCCOPY,
};
use windows::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows::Win32::System::RemoteDesktop::{
    WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW, WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION,
};
use windows::Win32::System::Diagnostics::Debug::MessageBeep;
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, TerminateProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId, MessageBoxW, MONITORINFOF_PRIMARY, MB_ICONWARNING, MB_OK, MB_SETFOREGROUND,
    MB_TOPMOST,
};

fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }

struct OwnedHandle(HANDLE);
impl Drop for OwnedHandle {
    fn drop(&mut self) { unsafe { let _ = CloseHandle(self.0); } }
}

// ── Self-protection: block Task Manager / taskkill from ending the process ──
/// Replaces this process's DACL so only LocalSystem (the supervisor service)
/// may terminate it. Standard users and administrators can still see it but
/// "End task" / `taskkill` return Access Denied, so the only way to stop the
/// tracker is the administrator-password flow, which the SYSTEM service runs.
/// The process can always exit itself (the admin-approved graceful quit), and
/// the service can still kill it for updates or an approved stop.
pub fn protect_from_termination() {
    use windows::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SetSecurityInfo, SE_KERNEL_OBJECT};
    use windows::Win32::Security::{GetSecurityDescriptorDacl, ACL, DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};
    use windows::Win32::System::Threading::GetCurrentProcess;
    // SY = LocalSystem (full control, incl. terminate). BA = Administrators and
    // IU = interactive users get everything EXCEPT PROCESS_TERMINATE (0x1):
    // 0x1FFFFE = PROCESS_ALL_ACCESS & ~PROCESS_TERMINATE.
    let sddl = wide("D:P(A;;GA;;;SY)(A;;0x1FFFFE;;;BA)(A;;0x1FFFFE;;;IU)");
    unsafe {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(PCWSTR(sddl.as_ptr()), 1, &mut sd, None).is_err() || sd.0.is_null() {
            tracing::warn!("[SELF-PROTECT] could not build the process security descriptor");
            return;
        }
        let mut present = windows::core::BOOL(0);
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut defaulted = windows::core::BOOL(0);
        let ok = GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted).is_ok();
        if ok {
            let info = DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;
            let rc = SetSecurityInfo(GetCurrentProcess(), SE_KERNEL_OBJECT, info, None, None, Some(dacl as *const ACL), None);
            if rc.0 == 0 {
                tracing::info!("[SELF-PROTECT] process termination restricted to LocalSystem");
            } else {
                tracing::warn!("[SELF-PROTECT] could not restrict process termination: Win32 error {}", rc.0);
            }
        }
        let _ = LocalFree(Some(HLOCAL(sd.0)));
    }
}

// ── DPAPI ──────────────────────────────────────────────────────────────────
pub fn protect(data: &[u8]) -> Option<Vec<u8>> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB::default();
        CryptProtectData(&input, PCWSTR::null(), None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out).ok()?;
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(out.pbData as _)));
        Some(bytes)
    }
}

pub fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB::default();
        CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out).ok()?;
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(out.pbData as _)));
        Some(bytes)
    }
}

// ── Idle / lock ───────────────────────────────────────────────────────────
/// Seconds since the last keyboard or mouse input in this session.
pub fn idle_seconds() -> u64 {
    unsafe {
        let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        if !GetLastInputInfo(&mut info).as_bool() { return 0; }
        let now = GetTickCount();
        (now.wrapping_sub(info.dwTime) / 1000) as u64
    }
}

/// Last-input tick and cursor position for the integrity statistics. Only
/// GetLastInputInfo and GetCursorPos: no hooks, no key state, no key data.
pub fn input_probe() -> Option<InputProbe> {
    unsafe {
        let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        if !GetLastInputInfo(&mut info).as_bool() { return None; }
        let now_tick = GetTickCount();
        let mut point = POINT::default();
        // Fails on the secure desktop (UAC, lock screen): no position then.
        let cursor = GetCursorPos(&mut point).ok().map(|_| (point.x, point.y));
        Some(InputProbe { last_input_tick: info.dwTime, now_tick, cursor })
    }
}

/// True when this Windows session's desktop is locked.
pub fn is_session_locked() -> bool {
    unsafe {
        let mut buffer = PWSTR::null();
        let mut bytes = 0u32;
        if WTSQuerySessionInformationW(Some(WTS_CURRENT_SERVER_HANDLE), WTS_CURRENT_SESSION, WTSSessionInfoEx, &mut buffer, &mut bytes).is_err()
            || buffer.is_null()
        {
            return false;
        }
        let info = &*(buffer.0 as *const WTSINFOEXW);
        // WTS_SESSIONSTATE_LOCK = 0, WTS_SESSIONSTATE_UNLOCK = 1.
        let locked = info.Level == 1 && info.Data.WTSInfoExLevel1.SessionFlags == 0;
        WTSFreeMemory(buffer.0 as _);
        locked
    }
}

// ── Foreground window ─────────────────────────────────────────────────────
fn process_image_path(pid: u32) -> Option<String> {
    unsafe {
        let handle = OwnedHandle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        QueryFullProcessImageNameW(handle.0, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut size).ok()?;
        Some(String::from_utf16_lossy(&buf[..size as usize]))
    }
}

fn exe_stem(path_or_name: &str) -> String {
    let file = path_or_name.rsplit(['\\', '/']).next().unwrap_or(path_or_name);
    file.strip_suffix(".exe").or_else(|| file.strip_suffix(".EXE")).unwrap_or(file).to_string()
}

pub fn foreground_window() -> Option<ForegroundWindow> {
    unsafe {
        let hwnd: HWND = GetForegroundWindow();
        if hwnd.0.is_null() { return None; }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let mut title = vec![0u16; 1024];
        let len = GetWindowTextW(hwnd, &mut title);
        let title = String::from_utf16_lossy(&title[..len.max(0) as usize]);
        let process_name = if pid == 0 { String::new() } else { process_image_path(pid).map(|p| exe_stem(&p)).unwrap_or_default() };
        Some(ForegroundWindow { process_name, title })
    }
}

// ── Processes ─────────────────────────────────────────────────────────────
/// (pid, executable file name) for every running process.
pub fn list_processes() -> Vec<(u32, String)> {
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let snap = OwnedHandle(snap);
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        if Process32FirstW(snap.0, &mut entry).is_ok() {
            loop {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                out.push((entry.th32ProcessID, String::from_utf16_lossy(&entry.szExeFile[..len])));
                if Process32NextW(snap.0, &mut entry).is_err() { break; }
            }
        }
    }
    out
}

/// Terminates every process whose executable name matches (like `taskkill /F /IM`).
pub fn terminate_processes_named(exe_name: &str) -> usize {
    let wanted = exe_stem(exe_name).to_lowercase();
    let own = std::process::id();
    let mut killed = 0;
    for (pid, name) in list_processes() {
        if pid == own || exe_stem(&name).to_lowercase() != wanted { continue; }
        unsafe {
            if let Ok(h) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                let h = OwnedHandle(h);
                if TerminateProcess(h.0, 1).is_ok() { killed += 1; }
            }
        }
    }
    killed
}

// ── Volumes ───────────────────────────────────────────────────────────────
pub fn mounted_volumes() -> Vec<MountedVolume> {
    use windows::Win32::NetworkManagement::WNet::WNetGetConnectionW;
    use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW};
    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_REMOTE: u32 = 4;
    let mut out = Vec::new();
    let mask = unsafe { GetLogicalDrives() };
    for i in 0..26u32 {
        if mask & (1 << i) == 0 { continue; }
        let letter = (b'A' + i as u8) as char;
        let root = format!("{letter}:\\");
        let root_w = wide(&root);
        let kind = unsafe { GetDriveTypeW(PCWSTR(root_w.as_ptr())) };
        if kind == DRIVE_REMOVABLE {
            let mut serial = 0u32;
            let ok = unsafe { GetVolumeInformationW(PCWSTR(root_w.as_ptr()), None, Some(&mut serial), None, None, None).is_ok() };
            // An empty card reader slot has no volume; skip it like WMI did.
            if ok { out.push(MountedVolume { id: format!("{serial:08X}"), root_path: root, kind: "usb" }); }
        } else if kind == DRIVE_REMOTE {
            let local = wide(&format!("{letter}:"));
            let mut buf = vec![0u16; 1024];
            let mut len = buf.len() as u32;
            let rc = unsafe { WNetGetConnectionW(PCWSTR(local.as_ptr()), Some(PWSTR(buf.as_mut_ptr())), &mut len) };
            let provider = if rc.0 == 0 {
                let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
                String::from_utf16_lossy(&buf[..n])
            } else {
                root.clone()
            };
            out.push(MountedVolume { id: provider, root_path: root, kind: "network" });
        }
    }
    out
}

// ── Screen capture (GDI) ──────────────────────────────────────────────────
struct MonitorRect { rect: RECT, primary: bool }

unsafe extern "system" fn monitor_enum(monitor: HMONITOR, _hdc: HDC, _rect: *mut RECT, data: LPARAM) -> windows::core::BOOL {
    let list = &mut *(data.0 as *mut Vec<MonitorRect>);
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    if GetMonitorInfoW(monitor, &mut info).as_bool() {
        list.push(MonitorRect { rect: info.rcMonitor, primary: info.dwFlags & MONITORINFOF_PRIMARY != 0 });
    }
    true.into()
}

fn monitors() -> Vec<MonitorRect> {
    let mut list: Vec<MonitorRect> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(monitor_enum), LPARAM(&mut list as *mut _ as isize));
    }
    // Primary first, then left-to-right, so the composed image is stable.
    list.sort_by_key(|m| (!m.primary, m.rect.left, m.rect.top));
    list
}

/// Captures one screen rectangle scaled to `width`x`height` with GDI's
/// HALFTONE filter (the scaling happens in the driver, not on our CPU).
fn capture_rect(rect: &RECT, width: u32, height: u32) -> Option<Frame> {
    unsafe {
        let screen = GetDC(None);
        if screen.is_invalid() { return None; }
        let mem = CreateCompatibleDC(Some(screen));
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: -(height as i32), // top-down rows
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let result = (|| {
            let bitmap = CreateDIBSection(Some(mem), &mut info, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
            let old = SelectObject(mem, bitmap.into());
            let src_w = rect.right - rect.left;
            let src_h = rect.bottom - rect.top;
            let ok = if src_w == width as i32 && src_h == height as i32 {
                BitBlt(mem, 0, 0, width as i32, height as i32, Some(screen), rect.left, rect.top, SRCCOPY | CAPTUREBLT).is_ok()
            } else {
                SetStretchBltMode(mem, HALFTONE);
                StretchBlt(mem, 0, 0, width as i32, height as i32, Some(screen), rect.left, rect.top, src_w, src_h, SRCCOPY | CAPTUREBLT).as_bool()
            };
            let frame = if ok && !bits.is_null() {
                let len = (width * height * 4) as usize;
                let mut bgra = std::slice::from_raw_parts(bits as *const u8, len).to_vec();
                // GDI leaves alpha at 0; make it opaque.
                for px in bgra.chunks_exact_mut(4) { px[3] = 255; }
                Some(Frame { width, height, bgra })
            } else { None };
            SelectObject(mem, old);
            let _ = DeleteObject(bitmap.into());
            frame
        })();
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        result
    }
}

/// Every monitor, each scaled to `width`x`height` (matches the Electron
/// thumbnail size behaviour). Returns an empty list when the desktop is not
/// capturable (secure desktop, locked, RDP minimized).
pub fn capture_all_screens(width: u32, height: u32) -> Vec<Frame> {
    monitors().iter().filter_map(|m| capture_rect(&m.rect, width, height)).collect()
}

/// The primary monitor only, scaled — used for the live view stream.
pub fn capture_primary(width: u32, height: u32) -> Option<Frame> {
    let list = monitors();
    let m = list.first()?;
    capture_rect(&m.rect, width, height)
}

// ── UI helpers ────────────────────────────────────────────────────────────
pub fn beep() { unsafe { let _ = MessageBeep(MB_OK); } }

/// Non-blocking warning box (the Electron agent blocked its main loop here).
pub fn warning_box(title: &str, text: &str) {
    let title = wide(title);
    let text = wide(text);
    std::thread::spawn(move || unsafe {
        MessageBoxW(None, PCWSTR(text.as_ptr()), PCWSTR(title.as_ptr()), MB_ICONWARNING | MB_TOPMOST | MB_SETFOREGROUND);
    });
}

/// Opens an http(s) URL in the default browser (ShellExecute "open").
pub fn open_url(url: &str) -> Result<(), String> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let verb = wide("open");
    let target = wide(url);
    let code = unsafe { ShellExecuteW(None, PCWSTR(verb.as_ptr()), PCWSTR(target.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
    // Values above 32 mean success.
    if code.0 as isize > 32 { Ok(()) } else { Err(format!("Could not open the browser (code {})", code.0 as isize)) }
}

// ── Proxy (website blocking) ──────────────────────────────────────────────
/// Sets or clears the per-user PAC URL and tells WinINet to reload, using the
/// registry API directly instead of a generated PowerShell script.
pub fn set_pac_url(url: Option<&str>) -> std::io::Result<()> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_SET_VALUE};
    use winreg::RegKey;
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings", KEY_SET_VALUE)?;
    match url {
        Some(u) => key.set_value("AutoConfigURL", &u.to_string())?,
        None => { let _ = key.delete_value("AutoConfigURL"); }
    }
    key.set_value("ProxyEnable", &0u32)?;
    unsafe {
        use windows::Win32::Networking::WinInet::{InternetSetOptionW, INTERNET_OPTION_REFRESH, INTERNET_OPTION_SETTINGS_CHANGED};
        let _ = InternetSetOptionW(None, INTERNET_OPTION_SETTINGS_CHANGED, None, 0);
        let _ = InternetSetOptionW(None, INTERNET_OPTION_REFRESH, None, 0);
    }
    Ok(())
}

/// Removes this user's "start at login" entries that the Electron agent
/// created for the pre-rename exe (…\Vorion Tracker\Vorion Tracker.exe). The
/// supervisor service starts the agent now; the old entries point at a file
/// the upgrade removed. Returns how many were removed.
pub fn remove_legacy_login_items() -> usize {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE};
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(run) = hkcu.open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Run", KEY_READ | KEY_SET_VALUE) else { return 0 };
    let stale: Vec<String> = run.enum_values().flatten()
        .filter(|(_, v)| is_legacy_login_command(&v.to_string()))
        .map(|(name, _)| name)
        .collect();
    let approved = hkcu.open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run", KEY_SET_VALUE).ok();
    let mut removed = 0;
    for name in stale {
        if run.delete_value(&name).is_ok() { removed += 1; }
        if let Some(k) = &approved { let _ = k.delete_value(&name); }
    }
    removed
}

fn is_legacy_login_command(command: &str) -> bool {
    command.to_ascii_lowercase().contains(r"\vorion tracker\vorion tracker.exe")
}

#[cfg(test)]
mod legacy_login_tests {
    #[test]
    fn matches_only_the_old_electron_exe() {
        assert!(super::is_legacy_login_command(r#""C:\Program Files\Vorion Tracker\Vorion Tracker.exe" --hidden"#));
        assert!(!super::is_legacy_login_command(r#""C:\Program Files\HourKeepr Tracker\HourKeepr Tracker.exe""#));
        assert!(!super::is_legacy_login_command(r"C:\Windows\System32\OneDrive.exe"));
    }
}

/// True when the Windows taskbar uses the light theme (Settings >
/// Personalization > Colors > "Choose your default Windows mode").
pub fn taskbar_is_light() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize").ok()
        .and_then(|k| k.get_value::<u32, _>("SystemUsesLightTheme").ok())
        .map(|v| v == 1)
        .unwrap_or(false)
}

/// True when apps use the light theme (what the window's CSS
/// prefers-color-scheme follows).
pub fn apps_use_light_theme() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize").ok()
        .and_then(|k| k.get_value::<u32, _>("AppsUseLightTheme").ok())
        .map(|v| v == 1)
        .unwrap_or(false)
}

/// The current per-user AutoConfigURL, if any.
pub fn get_pac_url() -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings").ok()?
        .get_value::<String, _>("AutoConfigURL").ok()
        .filter(|u| !u.trim().is_empty())
}

// ── Misc ──────────────────────────────────────────────────────────────────
pub fn hostname() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "unknown".into())
}

pub fn os_release() -> String {
    // Node's os.release() returned e.g. "10.0.26200".
    use winreg::enums::HKEY_LOCAL_MACHINE;
    use winreg::RegKey;
    let key = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
    if let Ok(k) = key {
        let major: u32 = k.get_value("CurrentMajorVersionNumber").unwrap_or(10);
        let minor: u32 = k.get_value("CurrentMinorVersionNumber").unwrap_or(0);
        let build: String = k.get_value("CurrentBuildNumber").unwrap_or_default();
        return format!("{major}.{minor}.{build}");
    }
    "10.0".into()
}

/// Windows Location API with a 5 second budget; None when location services
/// are off or access is denied (the Electron agent behaved the same way).
pub async fn device_location() -> Option<Location> {
    let task = tokio::task::spawn_blocking(|| -> Option<Location> {
        use windows::Devices::Geolocation::Geolocator;
        let locator = Geolocator::new().ok()?;
        let pos = locator.GetGeopositionAsync().ok()?.get().ok()?;
        let coord = pos.Coordinate().ok()?;
        let point = coord.Point().ok()?.Position().ok()?;
        Some(Location { latitude: point.Latitude, longitude: point.Longitude, accuracy: coord.Accuracy().unwrap_or(0.0) })
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), task).await.ok()?.ok()?
}

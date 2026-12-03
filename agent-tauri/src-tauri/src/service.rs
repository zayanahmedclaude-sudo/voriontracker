//! Service Control Manager helpers (replaces spawning sc.exe).

#[cfg(windows)]
pub fn start_supervisor_service() -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Services::{CloseServiceHandle, OpenSCManagerW, OpenServiceW, StartServiceW, SC_MANAGER_CONNECT, SERVICE_START};
    let name: Vec<u16> = crate::config::SUPERVISOR_SERVICE_NAME.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let scm = OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT).map_err(|e| e.to_string())?;
        let result = match OpenServiceW(scm, PCWSTR(name.as_ptr()), SERVICE_START) {
            Ok(svc) => {
                let r = StartServiceW(svc, None).map_err(|e| e.to_string());
                let _ = CloseServiceHandle(svc);
                r
            }
            Err(e) => Err(e.to_string()),
        };
        let _ = CloseServiceHandle(scm);
        // ERROR_SERVICE_ALREADY_RUNNING is success for our purposes.
        match result {
            Err(e) if e.contains("0x80070420") => Ok(()),
            other => other,
        }
    }
}

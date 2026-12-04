//! Administrator-gated shutdown. Employees cannot close the tracker:
//!   - the tray has no Quit item, and closing the window only hides it;
//!   - the process DACL denies PROCESS_TERMINATE to everyone but LocalSystem,
//!     so Task Manager "End task" / `taskkill` is Access Denied for standard
//!     users (see platform::protect_from_termination);
//!   - the supervisor service relaunches the agent within ~2 s if it is killed
//!     by something that holds SeDebugPrivilege (an elevated admin);
//!   - the service itself cannot be stopped without administrator rights.
//!
//! The only supported way to stop it is "Stop tracker (administrator)", which
//! launches the supervisor's NATIVE WINDOWS credential prompt
//! (`VorionSupervisor.exe --stop`). The LocalSystem service verifies the
//! administrator user name and password and then stops the agent. Nothing is
//! typed into the app's own window.

use std::path::PathBuf;

/// Locates the bundled supervisor executable (next to the agent in a packaged
/// install; under `supervisor/publish` in a dev checkout).
pub fn supervisor_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let candidates = [
        dir.join("VorionSupervisor.exe"),
        dir.join("resources").join("VorionSupervisor.exe"),
        // dev: src-tauri/target/<profile>/vorion-tracker.exe → ../../../supervisor/publish
        dir.join("..").join("..").join("..").join("supervisor").join("publish").join("VorionSupervisor.exe"),
    ];
    candidates.into_iter().find(|p| p.exists())
}

/// Opens the native Windows credential prompt to stop the tracker. Returns an
/// error string only when the prompt could not be launched at all.
pub fn request_admin_stop() -> Result<(), String> {
    let Some(exe) = supervisor_exe() else {
        return Err("The HourKeepr supervisor service is not installed on this computer.".into());
    };
    let mut cmd = std::process::Command::new(exe);
    cmd.arg("--stop");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.spawn().map(|_| ()).map_err(|e| format!("Could not open the administrator prompt: {e}"))
}

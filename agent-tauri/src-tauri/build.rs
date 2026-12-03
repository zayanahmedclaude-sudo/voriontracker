fn main() {
    // Bake the server endpoints into the binary at compile time, the same way
    // the Electron build generated embedded-config.ts. Packaged builds never
    // read .env files at runtime.
    for key in ["WORKTRACK_SERVER", "SOCKET_SERVER_URL", "LIVEKIT_URL", "LOCAL_TEST_SERVER_URL", "VORION_LOCAL_TEST", "ALLOWED_UPLOAD_DOMAINS"] {
        println!("cargo:rerun-if-env-changed=VORION_EMBED_{key}");
    }
    tauri_build::build()
}

// Bakes the Google OAuth client from src-tauri/google-client.json (the "Download JSON" file
// from Google Cloud Console) into the app. Without the file, the app builds and runs offline-only.
fn main() {
    println!("cargo:rerun-if-changed=google-client.json");
    if let Ok(s) = std::fs::read_to_string("google-client.json") {
        let v: serde_json::Value = serde_json::from_str(&s).expect("src-tauri/google-client.json is not valid JSON");
        let c = v.get("installed").unwrap_or(&v);
        for (key, env) in [("client_id", "GOOGLE_CLIENT_ID"), ("client_secret", "GOOGLE_CLIENT_SECRET")] {
            if let Some(x) = c.get(key).and_then(|x| x.as_str()) {
                println!("cargo:rustc-env={env}={x}");
            }
        }
    }
    tauri_build::build()
}

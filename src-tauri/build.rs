//! Build script. Besides Tauri's codegen, it embeds the maintainer's Google OAuth
//! "Desktop app" client so end users can sign in with Google without any setup.
//!
//! Sources, first match wins:
//!   1. env LABFORGE_GOOGLE_CLIENT_ID (+ LABFORGE_GOOGLE_CLIENT_SECRET)   — for CI
//!   2. src-tauri/google-oauth.json (git-ignored). Either the file Google Cloud
//!      Console downloads ({"installed":{"client_id","client_secret",…}}) or
//!      {"client_id": "...", "client_secret": "..."}.
//!
//! Google documents that an installed app's client secret is not confidential,
//! so embedding it in the binary is the expected pattern (PKCE protects the flow).
use std::path::Path;

fn main() {
    println!("cargo:rerun-if-env-changed=LABFORGE_GOOGLE_CLIENT_ID");
    println!("cargo:rerun-if-env-changed=LABFORGE_GOOGLE_CLIENT_SECRET");
    println!("cargo:rerun-if-changed=google-oauth.json");

    let (mut id, mut secret) = (env("LABFORGE_GOOGLE_CLIENT_ID"), env("LABFORGE_GOOGLE_CLIENT_SECRET"));
    if id.is_none() {
        if let Some((i, s)) = read_json(Path::new("google-oauth.json")) {
            id = Some(i);
            secret = secret.or(s);
        }
    }
    if let Some(id) = id {
        if !id.ends_with(".apps.googleusercontent.com") {
            panic!("google-oauth.json / LABFORGE_GOOGLE_CLIENT_ID: client_id must end with .apps.googleusercontent.com");
        }
        println!("cargo:rustc-env=LABFORGE_GOOGLE_CLIENT_ID={id}");
        if let Some(s) = secret {
            println!("cargo:rustc-env=LABFORGE_GOOGLE_CLIENT_SECRET={s}");
        }
    }

    tauri_build::build()
}

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn read_json(p: &Path) -> Option<(String, Option<String>)> {
    let text = std::fs::read_to_string(p).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("{} is not valid JSON: {e}", p.display()));
    let o = v.get("installed").or_else(|| v.get("web")).unwrap_or(&v);
    let get = |k: &str| o.get(k).and_then(|x| x.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    Some((get("client_id")?, get("client_secret")))
}

//! Secrets live in Windows Credential Manager (service "LabForge"), never in the DB.
//! Keys used: "google.refresh_token", "google.client_secret", "kaggle.key",
//! "provider.<provider_id>", "agent.<agent_id>.<ENV_NAME>".
use anyhow::{Context, Result};

const SERVICE: &str = "LabForge";

fn entry(key: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, key).context("credential store unavailable")
}

pub fn set(key: &str, value: &str) -> Result<()> {
    entry(key)?.set_password(value).context("failed to save secret")
}

pub fn get(key: &str) -> Option<String> {
    entry(key).ok()?.get_password().ok()
}

pub fn has(key: &str) -> bool {
    get(key).map(|s| !s.is_empty()).unwrap_or(false)
}

pub fn delete(key: &str) {
    if let Ok(e) = entry(key) {
        let _ = e.delete_credential();
    }
}

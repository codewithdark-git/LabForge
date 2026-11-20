//! Google sign-in: OAuth 2.0 installed-app flow (loopback redirect + PKCE).
//!
//! - Client id: setting `google.client_id`, falling back to the compile-time
//!   `LABFORGE_GOOGLE_CLIENT_ID`. Desktop clients also have a (non-confidential)
//!   client secret, stored in Credential Manager as `google.client_secret`.
//! - The refresh token lives in Credential Manager (`google.refresh_token`); the
//!   short-lived access token is cached in memory only.
//! - The profile `{email,name,picture}` is stored in the setting `google.profile`.
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use base64::Engine;
use once_cell::sync::Lazy;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::commands::CmdResult;
use crate::db;
use crate::secrets;
use crate::state::{AppState, SharedState};

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GoogleStatus {
    pub signed_in: bool,
    pub email: Option<String>,
    pub name: Option<String>,
    pub picture: Option<String>,
    pub client_configured: bool,
    pub client_id: Option<String>,
    /// True when sign-in uses the client built into this LabForge build (no user setup).
    pub built_in: bool,
}

const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const REVOKE_URL: &str = "https://oauth2.googleapis.com/revoke";
const USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const SCOPES: &str = "openid email profile https://www.googleapis.com/auth/drive.file";

const KEY_CLIENT_ID: &str = "google.client_id";
const KEY_PROFILE: &str = "google.profile";
const SECRET_CLIENT: &str = "google.client_secret";
const SECRET_REFRESH: &str = "google.refresh_token";

const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const HTTP_TIMEOUT: Duration = Duration::from_secs(60);
const EXPIRED_MSG: &str = "Google session expired — sign in again in Settings → Google";

/// Cached access token: (token, expiry in unix ms).
static TOKEN_CACHE: Lazy<Mutex<Option<(String, i64)>>> = Lazy::new(|| Mutex::new(None));
/// Serializes refreshes so concurrent callers don't hammer the token endpoint.
static REFRESH_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));
/// Only one interactive sign-in at a time.
static SIGN_IN_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

#[derive(Serialize, Deserialize, Default, Clone)]
struct Profile {
    email: Option<String>,
    name: Option<String>,
    picture: Option<String>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    expires_in: Option<i64>,
    refresh_token: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

// ---------- helpers ----------

/// The OAuth client the maintainer built into this binary (see build.rs).
fn builtin_client_id() -> Option<String> {
    option_env!("LABFORGE_GOOGLE_CLIENT_ID").map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// A user-configured client (Settings → Google → "Use your own OAuth client").
fn user_client_id(st: &AppState) -> Option<String> {
    db::get_setting::<String>(st, KEY_CLIENT_ID).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn client_id(st: &AppState) -> Option<String> {
    user_client_id(st).or_else(builtin_client_id)
}

/// The secret that belongs to the client in use: the user's own (Credential Manager)
/// when they configured a client, otherwise the built-in one. Never mixes the two.
fn client_secret(st: &AppState) -> Option<String> {
    if user_client_id(st).is_some() {
        secrets::get(SECRET_CLIENT).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    } else {
        option_env!("LABFORGE_GOOGLE_CLIENT_SECRET").map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    }
}

fn status(st: &AppState) -> GoogleStatus {
    let cid = client_id(st);
    let profile: Profile = db::get_setting(st, KEY_PROFILE).unwrap_or_default();
    GoogleStatus {
        signed_in: secrets::has(SECRET_REFRESH),
        email: profile.email,
        name: profile.name,
        picture: profile.picture,
        client_configured: cid.is_some(),
        client_id: cid,
        built_in: user_client_id(st).is_none() && builtin_client_id().is_some(),
    }
}

fn random_string(len: usize) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
    let mut rng = rand::thread_rng();
    (0..len).map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char).collect()
}

fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

fn cache_token(token: &str, expires_in: Option<i64>) {
    let ttl = expires_in.unwrap_or(3600).max(60);
    *TOKEN_CACHE.lock().unwrap() = Some((token.to_string(), db::now_ms() + ttl * 1000));
}

fn clear_cache() {
    *TOKEN_CACHE.lock().unwrap() = None;
}

fn describe_token_error(resp: &TokenResponse, http: reqwest::StatusCode) -> String {
    let code = resp.error.clone().unwrap_or_else(|| format!("HTTP {http}"));
    let desc = resp.error_description.clone().unwrap_or_default();
    let hint = match code.as_str() {
        "invalid_client" | "unauthorized_client" => {
            " — check the OAuth client ID and secret in Settings → Google (the client must be of type \"Desktop app\")"
        }
        "invalid_request" if desc.to_lowercase().contains("client_secret") => {
            " — this OAuth client requires its client secret; add it in Settings → Google"
        }
        _ => "",
    };
    if desc.is_empty() {
        format!("Google token request failed: {code}{hint}")
    } else {
        format!("Google token request failed: {code} ({desc}){hint}")
    }
}

async fn post_token(st: &AppState, form: &[(&str, String)]) -> anyhow::Result<(reqwest::StatusCode, TokenResponse)> {
    let resp = st
        .http
        .post(TOKEN_URL)
        .timeout(HTTP_TIMEOUT)
        .form(form)
        .send()
        .await
        .context("could not reach Google (oauth2.googleapis.com); check your internet connection")?;
    let code = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let parsed: TokenResponse = serde_json::from_str(&body).map_err(|_| {
        anyhow!("unexpected response from Google token endpoint ({code}): {}", body.chars().take(300).collect::<String>())
    })?;
    Ok((code, parsed))
}

async fn fetch_profile(st: &AppState, access: &str) -> anyhow::Result<Profile> {
    let resp = st
        .http
        .get(USERINFO_URL)
        .bearer_auth(access)
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .context("could not fetch your Google profile")?;
    if !resp.status().is_success() {
        bail!("Google profile request failed: HTTP {}", resp.status());
    }
    let v: serde_json::Value = resp.json().await.context("invalid Google profile response")?;
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).map(|x| x.to_string());
    Ok(Profile { email: s("email"), name: s("name"), picture: s("picture") })
}

// ---------- loopback redirect ----------

enum Callback {
    Code(String),
    Error(String),
}

fn query_param(query: &str, key: &str) -> Option<String> {
    url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}

fn html_page(ok: bool, message: &str) -> String {
    let (title, color) = if ok { ("Signed in to LabForge", "#16a34a") } else { ("Sign-in failed", "#dc2626") };
    let esc = message.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><title>LabForge</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{{color-scheme:light dark}}
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
font-family:"Segoe UI",system-ui,sans-serif;background:#f5f5f4;color:#1c1917}}
@media (prefers-color-scheme:dark){{body{{background:#0c0a09;color:#e7e5e4}}.card{{background:#1c1917!important;border-color:#292524!important}}}}
.card{{max-width:420px;margin:16px;padding:32px;border-radius:14px;background:#fff;border:1px solid #e7e5e4;text-align:center}}
.dot{{width:44px;height:44px;border-radius:50%;margin:0 auto 16px;background:{color};display:flex;align-items:center;justify-content:center;color:#fff;font-size:24px}}
h1{{font-size:20px;margin:0 0 8px}} p{{margin:0;opacity:.75;line-height:1.5}}
</style></head><body><div class="card"><div class="dot">{icon}</div><h1>{title}</h1><p>{esc}</p></div></body></html>"#,
        icon = if ok { "&#10003;" } else { "!" },
    )
}

async fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

/// Read the request head (up to the blank line) and return the request target of a GET.
async fn read_request_target(stream: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    loop {
        let n = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut chunk)).await.ok()?.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 16 * 1024 {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let line = text.lines().next()?;
    let mut parts = line.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    parts.next().map(|s| s.to_string())
}

/// Accept connections until the OAuth redirect (code/error + state) arrives.
/// Each connection's request head is read in its own task, so an idle speculative
/// (preconnect) socket from the browser cannot delay the real redirect.
async fn wait_for_callback(listener: &TcpListener, expected_state: &str) -> anyhow::Result<Callback> {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<(TcpStream, Option<String>)>(16);
    loop {
        let (mut stream, target) = tokio::select! {
            acc = listener.accept() => {
                let (mut stream, _) = acc.context("loopback listener failed")?;
                let tx = tx.clone();
                tokio::spawn(async move {
                    let target = read_request_target(&mut stream).await;
                    let _ = tx.send((stream, target)).await;
                });
                continue;
            }
            Some(item) = rx.recv() => item,
        };
        let Some(target) = target else {
            respond(&mut stream, "400 Bad Request", "").await;
            continue;
        };
        let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));
        if path != "/" {
            // favicon.ico and other browser noise
            respond(&mut stream, "404 Not Found", "").await;
            continue;
        }
        let state = query_param(query, "state");
        let code = query_param(query, "code");
        let error = query_param(query, "error");
        if code.is_none() && error.is_none() {
            respond(&mut stream, "404 Not Found", "").await;
            continue;
        }
        if state.as_deref() != Some(expected_state) {
            let msg = "The sign-in response did not match this request (state mismatch). Start sign-in again from LabForge.";
            respond(&mut stream, "400 Bad Request", &html_page(false, msg)).await;
            return Ok(Callback::Error("sign-in response did not match the request (state mismatch); please try again".into()));
        }
        if let Some(err) = error {
            let msg = match err.as_str() {
                "access_denied" => "Access was denied. You can close this tab and try again from LabForge.".to_string(),
                other => format!("Google returned an error: {other}. You can close this tab."),
            };
            respond(&mut stream, "200 OK", &html_page(false, &msg)).await;
            let user_msg = match err.as_str() {
                "access_denied" => "Google sign-in was cancelled (access denied)".to_string(),
                other => {
                    let desc = query_param(query, "error_description").unwrap_or_default();
                    if desc.is_empty() { format!("Google sign-in failed: {other}") } else { format!("Google sign-in failed: {other} ({desc})") }
                }
            };
            return Ok(Callback::Error(user_msg));
        }
        respond(&mut stream, "200 OK", &html_page(true, "Signed in to LabForge — you can close this tab")).await;
        return Ok(Callback::Code(code.unwrap_or_default()));
    }
}

async fn sign_in(app: &AppHandle, st: &SharedState) -> anyhow::Result<()> {
    let _guard = SIGN_IN_LOCK
        .try_lock()
        .map_err(|_| anyhow!("a Google sign-in is already in progress — finish it in your browser"))?;
    let cid = client_id(st).ok_or_else(|| {
        anyhow!("no Google OAuth client configured — add a Desktop-app client ID in Settings → Google")
    })?;
    let secret = client_secret(st);

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.context("could not open a local port for the sign-in redirect")?;
    let port = listener.local_addr()?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}");
    let state = random_string(32);
    let verifier = random_string(64);
    let challenge = pkce_challenge(&verifier);

    let mut url = url::Url::parse(AUTH_URL)?;
    url.query_pairs_mut()
        .append_pair("client_id", &cid)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", SCOPES)
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent")
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|e| anyhow!("could not open the browser for Google sign-in: {e}"))?;

    let cb = tokio::time::timeout(SIGN_IN_TIMEOUT, wait_for_callback(&listener, &state))
        .await
        .map_err(|_| anyhow!("Google sign-in timed out after 5 minutes — try again"))??;
    drop(listener);
    let code = match cb {
        Callback::Code(c) => c,
        Callback::Error(e) => bail!(e),
    };

    let mut form = vec![
        ("client_id", cid.clone()),
        ("code", code),
        ("code_verifier", verifier),
        ("grant_type", "authorization_code".to_string()),
        ("redirect_uri", redirect_uri),
    ];
    if let Some(s) = secret {
        form.push(("client_secret", s));
    }
    let (http, tok) = post_token(st, &form).await?;
    let access = match (&tok.access_token, http.is_success()) {
        (Some(a), true) => a.clone(),
        _ => bail!(describe_token_error(&tok, http)),
    };
    let refresh = match tok.refresh_token.clone() {
        Some(r) if !r.is_empty() => r,
        _ => bail!("Google did not return a refresh token; remove LabForge from your Google account's third-party access and sign in again"),
    };
    secrets::set(SECRET_REFRESH, &refresh)?;
    cache_token(&access, tok.expires_in);

    match fetch_profile(st, &access).await {
        Ok(p) => db::set_setting(st, KEY_PROFILE, &p)?,
        Err(e) => {
            // Signed in regardless; the profile is cosmetic. Drop any profile of a
            // previously signed-in account so the UI never shows the wrong identity.
            let _ = db::set_setting(st, KEY_PROFILE, &serde_json::Value::Null);
            eprintln!("[labforge] google profile fetch failed: {e:#}");
        }
    }
    Ok(())
}

// ---------- commands ----------

#[tauri::command]
pub async fn google_status(state: State<'_, SharedState>) -> CmdResult<GoogleStatus> {
    Ok(status(&state))
}

/// Import the `client_secret_*.json` file Google Cloud Console downloads for an
/// OAuth client. Reads it locally; only the client id and secret are kept.
#[tauri::command]
pub async fn google_import_client(state: State<'_, SharedState>, path: String) -> CmdResult<GoogleStatus> {
    let meta = std::fs::metadata(&path).map_err(|e| format!("Cannot open that file: {e}"))?;
    if meta.len() > 64 * 1024 {
        return Err("That file is too large to be a Google OAuth client file".into());
    }
    let text = std::fs::read_to_string(&path).map_err(|e| format!("Cannot read that file: {e}"))?;
    let v: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| "That file is not JSON. Pick the client_secret_….json file from Google Cloud Console.".to_string())?;
    if v.get("web").is_some() && v.get("installed").is_none() {
        return Err("This is a \"Web application\" client. LabForge needs a \"Desktop app\" client: in Google Cloud Console → Credentials, create an OAuth client ID of type Desktop app and download its JSON.".into());
    }
    let c = v
        .get("installed")
        .ok_or_else(|| "This doesn't look like a Google OAuth client file (no \"installed\" section).".to_string())?;
    let id = c.get("client_id").and_then(|x| x.as_str()).unwrap_or_default().to_string();
    let secret = c.get("client_secret").and_then(|x| x.as_str()).map(str::to_string);
    google_set_client(state, id, secret).await
}

#[tauri::command]
pub async fn google_set_client(state: State<'_, SharedState>, client_id: String, client_secret: Option<String>) -> CmdResult<GoogleStatus> {
    let id = client_id.trim().to_string();
    if id.is_empty() {
        return Err("Enter the OAuth client ID from Google Cloud Console".into());
    }
    if !id.ends_with(".apps.googleusercontent.com") || id.contains(char::is_whitespace) {
        return Err("That doesn't look like a Google OAuth client ID — it should end with .apps.googleusercontent.com".into());
    }
    // Compare against the effective client (setting or compiled-in default).
    let previous = self::client_id(&state);
    let changed = previous.as_deref().is_some_and(|p| p != id);
    db::set_setting(&state, KEY_CLIENT_ID, &id).map_err(|e| format!("Could not save the client ID: {e}"))?;
    match client_secret.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() => secrets::set(SECRET_CLIENT, s).map_err(|e| format!("Could not save the client secret: {e:#}"))?,
        // The UI never echoes the stored secret back, so re-saving the same client
        // with an empty secret field must keep it (otherwise refreshes start failing).
        _ if !changed && previous.is_some() => {}
        _ => secrets::delete(SECRET_CLIENT),
    }
    // Tokens are bound to the client that issued them.
    if changed {
        secrets::delete(SECRET_REFRESH);
        let _ = db::set_setting(&state, KEY_PROFILE, &serde_json::Value::Null);
        clear_cache();
    }
    Ok(status(&state))
}

#[tauri::command]
pub async fn google_sign_in(app: AppHandle, state: State<'_, SharedState>) -> CmdResult<GoogleStatus> {
    let st = state.inner().clone();
    sign_in(&app, &st).await.map_err(|e| format!("{e:#}"))?;
    Ok(status(&st))
}

#[tauri::command]
pub async fn google_sign_out(state: State<'_, SharedState>) -> CmdResult<GoogleStatus> {
    let st = state.inner().clone();
    // Revoking the refresh token also invalidates its access tokens.
    let token = secrets::get(SECRET_REFRESH)
        .filter(|s| !s.is_empty())
        .or_else(|| TOKEN_CACHE.lock().unwrap().as_ref().map(|(t, _)| t.clone()));
    if let Some(t) = token {
        let _ = st
            .http
            .post(REVOKE_URL)
            .timeout(Duration::from_secs(15))
            .form(&[("token", t)])
            .send()
            .await;
    }
    secrets::delete(SECRET_REFRESH);
    db::set_setting(&st, KEY_PROFILE, &serde_json::Value::Null).map_err(|e| e.to_string())?;
    clear_cache();
    Ok(status(&st))
}

/// A valid access token (refreshing if needed). Errors if not signed in.
pub async fn access_token(st: &SharedState) -> anyhow::Result<String> {
    let fresh = |now: i64| TOKEN_CACHE.lock().unwrap().as_ref().filter(|(_, exp)| *exp - now > 60_000).map(|(t, _)| t.clone());
    if let Some(t) = fresh(db::now_ms()) {
        return Ok(t);
    }
    let _guard = REFRESH_LOCK.lock().await;
    if let Some(t) = fresh(db::now_ms()) {
        return Ok(t);
    }
    let refresh = secrets::get(SECRET_REFRESH)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("not signed in to Google — sign in in Settings → Google"))?;
    let cid = client_id(st)
        .ok_or_else(|| anyhow!("no Google OAuth client configured — add a Desktop-app client ID in Settings → Google"))?;
    let mut form = vec![
        ("client_id", cid),
        ("refresh_token", refresh),
        ("grant_type", "refresh_token".to_string()),
    ];
    if let Some(s) = client_secret(st) {
        form.push(("client_secret", s));
    }
    let (http, tok) = post_token(st, &form).await?;
    if let (Some(a), true) = (&tok.access_token, http.is_success()) {
        cache_token(a, tok.expires_in);
        if let Some(r) = tok.refresh_token.as_deref().filter(|r| !r.is_empty()) {
            let _ = secrets::set(SECRET_REFRESH, r);
        }
        return Ok(a.clone());
    }
    if tok.error.as_deref() == Some("invalid_grant") {
        secrets::delete(SECRET_REFRESH);
        clear_cache();
        bail!(EXPIRED_MSG);
    }
    bail!(describe_token_error(&tok, http))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_matches_rfc7636_example() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn verifier_is_unreserved() {
        let v = random_string(64);
        assert_eq!(v.len(), 64);
        assert!(v.chars().all(|c| c.is_ascii_alphanumeric() || "-._~".contains(c)));
    }

    #[test]
    fn query_parsing() {
        assert_eq!(query_param("code=4%2Fabc&state=xy", "code").as_deref(), Some("4/abc"));
        assert_eq!(query_param("code=1", "state"), None);
    }
}

//! Web search for agents, through a search API the user has a key for (Brave or Tavily; both have a free
//! plan). The key is in Windows Credential Manager. Without a key the tool says how to add one.
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

use crate::commands::CmdResult;
use crate::db;
use crate::state::{AppState, SharedState};

const SETTING: &str = "websearch.provider";
const PROVIDERS: &[&str] = &["brave", "tavily"];

fn secret(provider: &str) -> String {
    format!("websearch.{provider}")
}

#[derive(Serialize)]
pub struct Status {
    pub provider: String,
    pub configured: bool,
}

fn status(st: &AppState) -> Status {
    let provider = db::get_setting::<String>(st, SETTING).filter(|p| PROVIDERS.contains(&p.as_str())).unwrap_or_else(|| "brave".into());
    Status { configured: crate::secrets::has(&secret(&provider)), provider }
}

#[tauri::command]
pub fn web_search_status(state: State<'_, SharedState>) -> CmdResult<Status> {
    Ok(status(&state))
}

/// Choose the search API; `key`: None keeps the saved one, "" removes it.
#[tauri::command]
pub async fn save_web_search(state: State<'_, SharedState>, provider: String, key: Option<String>) -> CmdResult<Status> {
    let st = state.inner();
    if !PROVIDERS.contains(&provider.as_str()) {
        return Err(format!("Unknown search API \"{provider}\"."));
    }
    match key.as_deref().map(str::trim) {
        Some("") => crate::secrets::delete(&secret(&provider)),
        Some(k) => {
            // A key that does not work is not saved.
            query(st, &provider, k, "test", 1).await.map_err(|e| format!("{e:#}"))?;
            crate::secrets::set(&secret(&provider), k).map_err(|e| format!("{e:#}"))?;
        }
        None => {}
    }
    db::set_setting(st, SETTING, &provider).map_err(|e| format!("{e:#}"))?;
    Ok(status(st))
}

#[derive(Debug, PartialEq)]
struct Hit {
    title: String,
    url: String,
    text: String,
}

async fn query(st: &AppState, provider: &str, key: &str, q: &str, max: usize) -> Result<Vec<Hit>> {
    crate::secrets::hide(key);
    let (name, req) = match provider {
        "tavily" => ("Tavily", st.http.post("https://api.tavily.com/search").bearer_auth(key).json(&json!({ "query": q, "max_results": max }))),
        _ => (
            "Brave Search",
            st.http.get("https://api.search.brave.com/res/v1/web/search").query(&[("q", q), ("count", &max.to_string())]).header("X-Subscription-Token", key).header("Accept", "application/json"),
        ),
    };
    let res = req.timeout(Duration::from_secs(20)).send().await.map_err(|_| anyhow!("Could not reach {name}. Check your internet connection."))?;
    match res.status().as_u16() {
        200 => {}
        401 | 403 | 422 => bail!("{name} refused the key. Check it in Settings → General."),
        429 | 432 | 433 => bail!("{name} says the limit of your plan is reached. Try again later."),
        c => bail!("{name} answered HTTP {c}."),
    }
    Ok(hits(provider, &res.json().await?))
}

fn hits(provider: &str, v: &Value) -> Vec<Hit> {
    let (list, body) = if provider == "tavily" { (&v["results"], "content") } else { (&v["web"]["results"], "description") };
    let clean = |v: &Value| v.as_str().unwrap_or("").replace("<strong>", "").replace("</strong>", "").split_whitespace().collect::<Vec<_>>().join(" ");
    list.as_array()
        .into_iter()
        .flatten()
        .map(|r| Hit { title: clean(&r["title"]), url: clean(&r["url"]), text: clean(&r[body]).chars().take(400).collect() })
        .filter(|h| h.url.starts_with("http"))
        .collect()
}

/// The agent's `web_search` tool.
pub async fn tool(st: &AppState, q: &str, max: usize) -> Result<String> {
    let q = q.trim();
    if q.is_empty() {
        bail!("query is empty");
    }
    let s = status(st);
    let Some(key) = crate::secrets::get(&secret(&s.provider)).filter(|k| !k.is_empty()) else {
        bail!("Web search is not set up: the user can add a free Brave Search or Tavily key in Settings → General. Until then use search_papers, hf_search, or fetch_url with an address you know.");
    };
    let found = query(st, &s.provider, &key, q, max.clamp(1, 15)).await?;
    if found.is_empty() {
        return Ok(format!("No web results for \"{q}\"."));
    }
    Ok(found.iter().enumerate().map(|(i, h)| format!("{}. {}\n   {}\n   {}", i + 1, h.title, h.url, h.text)).collect::<Vec<_>>().join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_both_answers() {
        let want = vec![Hit { title: "A b".into(), url: "https://a.org".into(), text: "bold text".into() }];
        let brave = json!({"web": {"results": [{"title": "A  b", "url": "https://a.org", "description": "<strong>bold</strong> text"}, {"title": "x", "url": "javascript:1"}]}});
        assert_eq!(hits("brave", &brave), want);
        assert_eq!(hits("tavily", &json!({"results": [{"title": "A b", "url": "https://a.org", "content": "bold text"}]})), want);
    }
}

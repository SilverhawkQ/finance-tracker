//! Thin Google REST helpers (Sheets v4 + Drive v3).

use crate::auth;
use crate::db::Res;
use reqwest::Method;
use serde_json::Value;
use std::sync::OnceLock;
use std::time::Duration;
use tauri::AppHandle;

pub const SHEETS: &str = "https://sheets.googleapis.com/v4/spreadsheets";
pub const DRIVE: &str = "https://www.googleapis.com/drive/v3/files";

pub fn http() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().timeout(Duration::from_secs(30)).build().expect("http client"))
}

pub async fn call(app: &AppHandle, method: Method, url: &str, body: Option<Value>) -> Res<Value> {
    let token = auth::access_token(app).await?;
    let mut req = http().request(method, url).bearer_auth(token);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.map_err(auth::net_err)?;
    let status = resp.status();
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(v);
    }
    if status == reqwest::StatusCode::UNAUTHORIZED {
        auth::forget_access_token(app);
    }
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err("That spreadsheet wasn't found. It may have been deleted or moved to the trash in Google Drive.".into());
    }
    Err(format!("Google: {}", v["error"]["message"].as_str().unwrap_or(status.canonical_reason().unwrap_or("request failed"))))
}

pub async fn get(app: &AppHandle, url: &str) -> Res<Value> {
    call(app, Method::GET, url, None).await
}
pub async fn post(app: &AppHandle, url: &str, body: Value) -> Res<Value> {
    call(app, Method::POST, url, Some(body)).await
}

pub fn url(base: &str, params: &[(&str, &str)]) -> String {
    reqwest::Url::parse_with_params(base, params).expect("valid url").to_string()
}

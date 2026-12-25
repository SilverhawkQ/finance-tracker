//! Desktop Google sign-in: system browser + loopback redirect + PKCE.
//! The refresh token lives only in the OS keychain; the access token only in memory.

use crate::db::Res;
use crate::{with_db, google::http};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{ErrorKind, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

const DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
const SCOPE: &str = "https://www.googleapis.com/auth/drive.file openid email";
// The UI shows a Reconnect button for this message (needsReconnect in api.ts).
const EXPIRED: &str = "Your Google sign-in expired. Reconnect to keep syncing.";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const EMAIL_KEY: &str = "google.email"; // stored in the settings table, never synced

/// In-memory access token and its expiry.
#[derive(Default)]
pub struct Token(Mutex<Option<(String, Instant)>>);

/// Number of the current sign-in attempt; a new attempt or a cancel ends the one that is waiting.
#[derive(Default)]
pub struct SignIn(AtomicU64);

pub fn cancel_sign_in(app: &AppHandle) -> u64 {
    app.state::<SignIn>().0.fetch_add(1, Ordering::SeqCst) + 1
}

pub fn client() -> Option<(&'static str, &'static str)> {
    Some((option_env!("GOOGLE_CLIENT_ID")?, option_env!("GOOGLE_CLIENT_SECRET").unwrap_or("")))
}
fn need_client() -> Res<(&'static str, &'static str)> {
    client().ok_or_else(|| "Google isn't set up in this build yet. Add src-tauri/google-client.json and restart the app.".into())
}

fn keychain() -> Res<keyring::Entry> {
    keyring::Entry::new(crate::APP_ID, "google-refresh-token").map_err(|e| e.to_string())
}

pub fn email(app: &AppHandle) -> Option<String> {
    with_db(app, |c| {
        c.query_row("SELECT value FROM settings WHERE key=?1", [EMAIL_KEY], |r| r.get(0)).optional().map_err(|e| e.to_string())
    })
    .ok()
    .flatten()
}

fn set_email(app: &AppHandle, email: Option<&str>) -> Res<()> {
    with_db(app, |c| {
        match email {
            Some(e) => c.execute(
                "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![EMAIL_KEY, e],
            ),
            None => c.execute("DELETE FROM settings WHERE key=?1", [EMAIL_KEY]),
        }
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
}

#[derive(Deserialize)]
struct TokenResp {
    access_token: String,
    expires_in: u64,
    refresh_token: Option<String>,
    id_token: Option<String>,
    #[serde(default)]
    scope: String,
}

fn cache(app: &AppHandle, t: &TokenResp) {
    let exp = Instant::now() + Duration::from_secs(t.expires_in);
    *app.state::<Token>().0.lock().unwrap() = Some((t.access_token.clone(), exp));
}

pub fn forget_access_token(app: &AppHandle) {
    *app.state::<Token>().0.lock().unwrap() = None;
}

async fn token_request(form: &[(&str, &str)]) -> Res<TokenResp> {
    let resp = http().post(TOKEN_URL).form(form).send().await.map_err(net_err)?;
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.unwrap_or_default();
    if !status.is_success() {
        if body["error"] == "invalid_grant" {
            return Err(EXPIRED.into());
        }
        return Err(format!("Google sign-in failed: {}", body["error_description"].as_str().or(body["error"].as_str()).unwrap_or("unknown error")));
    }
    serde_json::from_value(body).map_err(|e| e.to_string())
}

pub fn net_err(e: reqwest::Error) -> String {
    if e.is_connect() || e.is_timeout() {
        "Can't reach Google. Check your internet connection.".into()
    } else {
        e.to_string()
    }
}

/// Opens the browser for consent and waits (up to 5 minutes) for Google to redirect back.
pub async fn sign_in(app: &AppHandle) -> Res<String> {
    let (id, secret) = need_client()?;
    let attempt = cancel_sign_in(app);
    let hint = email(app).filter(|e| e.contains('@')).unwrap_or_default(); // reconnecting skips the account picker
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let redirect = format!("http://127.0.0.1:{}", listener.local_addr().map_err(|e| e.to_string())?.port());
    let verifier = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let challenge = B64.encode(Sha256::digest(verifier.as_bytes()));
    let state = uuid::Uuid::new_v4().simple().to_string();
    let url = reqwest::Url::parse_with_params(
        "https://accounts.google.com/o/oauth2/v2/auth",
        &[
            ("client_id", id),
            ("redirect_uri", redirect.as_str()),
            ("response_type", "code"),
            ("scope", SCOPE),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
            ("state", state.as_str()),
            ("access_type", "offline"),
            ("prompt", "consent"),
            ("login_hint", hint.as_str()),
        ],
    )
    .map_err(|e| e.to_string())?;
    app.opener().open_url(url.as_str(), None::<&str>).map_err(|e| e.to_string())?;

    let handle = app.clone();
    let cancelled = move || handle.state::<SignIn>().0.load(Ordering::SeqCst) != attempt;
    let code = tauri::async_runtime::spawn_blocking(move || wait_for_code(listener, &state, cancelled)).await.map_err(|e| e.to_string())??;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_focus(); // back to the app without hunting for its window
    }
    let t = token_request(&[
        ("code", code.as_str()),
        ("client_id", id),
        ("client_secret", secret),
        ("redirect_uri", redirect.as_str()),
        ("grant_type", "authorization_code"),
        ("code_verifier", verifier.as_str()),
    ])
    .await?;
    if !t.scope.split(' ').any(|s| s == DRIVE_SCOPE) {
        return Err("Finance Tracker needs access to the spreadsheets it creates. Connect again and tick the Google Drive box.".into());
    }
    let refresh = t.refresh_token.as_deref().ok_or("Google didn't return a refresh token. Try connecting again.")?;
    keychain()?.set_password(refresh).map_err(|e| format!("Couldn't save the sign-in to your keychain: {e}"))?;
    let email = t.id_token.as_deref().and_then(email_from_id_token).unwrap_or_else(|| "Google account".into());
    set_email(app, Some(&email))?;
    cache(app, &t);
    Ok(email)
}

fn email_from_id_token(jwt: &str) -> Option<String> {
    let payload = B64.decode(jwt.split('.').nth(1)?.trim_end_matches('=')).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&payload).ok()?;
    v["email"].as_str().map(String::from)
}

fn wait_for_code(listener: TcpListener, state: &str, cancelled: impl Fn() -> bool) -> Res<String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(300);
    loop {
        if cancelled() {
            return Err("Google sign-in was cancelled.".into());
        }
        let (mut s, _) = match listener.accept() {
            Ok(x) => x,
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                if Instant::now() > deadline {
                    return Err("Google sign-in timed out. Try again.".into());
                }
                std::thread::sleep(Duration::from_millis(200));
                continue;
            }
            Err(e) => return Err(e.to_string()),
        };
        s.set_nonblocking(false).ok();
        s.set_read_timeout(Some(Duration::from_secs(5))).ok();
        let mut buf = [0u8; 8192];
        let n = s.read(&mut buf).unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]);
        let path = req.split_whitespace().nth(1).unwrap_or("/");
        let url = reqwest::Url::parse(&format!("http://127.0.0.1{path}")).ok();
        let q = |k: &str| url.as_ref().and_then(|u| u.query_pairs().find(|(a, _)| a == k).map(|(_, v)| v.into_owned()));
        let (code, error) = (q("code"), q("error"));
        if code.is_none() && error.is_none() {
            let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            continue; // e.g. the browser asking for /favicon.ico
        }
        let ok = code.is_some() && q("state").as_deref() == Some(state);
        let msg = if ok { "You're signed in. You can close this tab and go back to Finance Tracker." } else { "Sign-in didn't finish. Go back to Finance Tracker and try again." };
        let html = format!("<!doctype html><meta charset=utf-8><title>Finance Tracker</title><body style=\"font-family:system-ui;padding:48px\"><h2>{msg}</h2></body>");
        let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}", html.len()).as_bytes());
        if let Some(e) = error {
            return Err(if e == "access_denied" { "Google sign-in was cancelled.".into() } else { format!("Google sign-in failed: {e}") });
        }
        return if ok { Ok(code.unwrap()) } else { Err("The sign-in response didn't match. Try again.".into()) };
    }
}

/// A valid access token, refreshed from the keychain when needed.
pub async fn access_token(app: &AppHandle) -> Res<String> {
    let cached = app.state::<Token>().0.lock().unwrap().clone();
    if let Some((t, exp)) = cached {
        if exp > Instant::now() + Duration::from_secs(60) {
            return Ok(t);
        }
    }
    let (id, secret) = need_client()?;
    let refresh = keychain()?.get_password().map_err(|_| EXPIRED.to_string())?;
    let t = token_request(&[("client_id", id), ("client_secret", secret), ("refresh_token", refresh.as_str()), ("grant_type", "refresh_token")]).await?;
    cache(app, &t);
    Ok(t.access_token)
}

pub async fn sign_out(app: &AppHandle) -> Res<()> {
    let entry = keychain()?;
    // Revoking would sign out the installed app too, so dev builds skip it.
    if !cfg!(debug_assertions) && let Ok(refresh) = entry.get_password() {
        // Best effort: also revoke on Google's side.
        let _ = http().post("https://oauth2.googleapis.com/revoke").form(&[("token", refresh.as_str())]).send().await;
    }
    let _ = entry.delete_credential();
    forget_access_token(app);
    set_email(app, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn visit(port: u16, path: &str) {
        let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(format!("GET {path} HTTP/1.1\r\n\r\n").as_bytes()).unwrap();
        let _ = s.read(&mut [0u8; 1024]);
    }
    fn listen() -> (TcpListener, u16) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        (l, port)
    }

    #[test]
    fn sign_in_can_be_cancelled() {
        let (l, _) = listen();
        assert_eq!(wait_for_code(l, "s", || true).unwrap_err(), "Google sign-in was cancelled.");
    }

    #[test]
    fn redirect_returns_the_code_and_checks_state() {
        let (l, port) = listen();
        let t = std::thread::spawn(move || wait_for_code(l, "s", || false));
        visit(port, "/favicon.ico");
        visit(port, "/?code=abc&state=s");
        assert_eq!(t.join().unwrap().unwrap(), "abc");

        let (l, port) = listen();
        let t = std::thread::spawn(move || wait_for_code(l, "s", || false));
        visit(port, "/?code=abc&state=other");
        assert!(t.join().unwrap().is_err());
    }
}

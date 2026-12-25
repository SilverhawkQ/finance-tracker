mod auth;
mod db;
mod google;
mod networth;
mod sync;

use db::{NewCategory, NewTx, Res};
use rusqlite::Connection;
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

// ponytail: one global DB lock; fine for a single-user desktop app.
struct Db(Mutex<Connection>);

fn with<T>(db: &Db, f: impl FnOnce(&Connection) -> Res<T>) -> Res<T> {
    let c = db.0.lock().map_err(|_| "Database is unavailable".to_string())?;
    f(&c)
}

pub(crate) fn with_db<T>(app: &AppHandle, f: impl FnOnce(&Connection) -> Res<T>) -> Res<T> {
    with(&app.state::<Db>(), f)
}

// ---------- Google ----------

#[derive(serde::Serialize)]
struct GoogleStatus {
    configured: bool,
    email: Option<String>,
}

#[tauri::command]
fn google_status(app: AppHandle) -> GoogleStatus {
    GoogleStatus { configured: auth::client().is_some(), email: auth::email(&app) }
}

#[tauri::command]
async fn google_connect(app: AppHandle) -> Res<String> {
    auth::sign_in(&app).await
}

#[tauri::command]
fn google_cancel(app: AppHandle) {
    auth::cancel_sign_in(&app);
}

#[tauri::command]
async fn google_disconnect(app: AppHandle) -> Res<()> {
    auth::sign_out(&app).await
}

#[tauri::command]
async fn push_book(app: AppHandle, id: String) -> Res<()> {
    sync::push_book(&app, &id).await
}

#[tauri::command]
async fn sync_books(app: AppHandle, all: bool) -> Vec<String> {
    sync::sync_books(&app, all).await
}

#[tauri::command]
async fn discover_books(app: AppHandle) -> Res<Vec<sync::RemoteBook>> {
    sync::discover(&app).await
}

#[tauri::command]
async fn import_book(app: AppHandle, spreadsheet_id: String) -> Res<String> {
    sync::import_book(&app, &spreadsheet_id).await
}

// ---------- local data ----------

#[tauri::command]
fn list_books(db: State<Db>, from: String, to: String) -> Res<Vec<db::Book>> {
    with(&db, |c| db::list_books(c, &from, &to))
}

#[tauri::command]
fn create_book(
    db: State<Db>,
    name: String,
    start_date: String,
    end_date: Option<String>,
    tracker_name: String,
    opening_cents: i64,
    kind: String,
    categories: Vec<NewCategory>,
) -> Res<(String, String)> {
    with(&db, |c| db::create_book(c, &name, &start_date, end_date.as_deref(), &tracker_name, opening_cents, &kind, &categories))
}

#[tauri::command]
fn add_tracker(db: State<Db>, book_id: String, name: String, opening_cents: i64, kind: String, categories: Vec<NewCategory>) -> Res<String> {
    with(&db, |c| db::add_tracker(c, &book_id, &name, opening_cents, &kind, &categories))
}

// ---------- net worth ----------

#[tauri::command]
fn net_worth(db: State<Db>, tracker_id: String) -> Res<networth::NetWorth> {
    with(&db, |c| networth::view(c, &tracker_id))
}

#[tauri::command]
fn add_account(db: State<Db>, tracker_id: String, name: String, side: String) -> Res<String> {
    with(&db, |c| networth::add_account(c, &tracker_id, &name, &side))
}

#[tauri::command]
fn update_account(db: State<Db>, id: String, name: String, side: String) -> Res<()> {
    with(&db, |c| networth::update_account(c, &id, &name, &side))
}

#[tauri::command]
fn delete_account(db: State<Db>, id: String) -> Res<()> {
    with(&db, |c| networth::delete_account(c, &id))
}

#[tauri::command]
fn move_account(db: State<Db>, id: String, dir: i64) -> Res<()> {
    with(&db, |c| networth::move_account(c, &id, dir))
}

#[tauri::command]
fn set_values(db: State<Db>, edits: Vec<networth::BalanceEdit>) -> Res<()> {
    with(&db, |c| networth::set_values(c, &edits))
}

#[tauri::command]
fn update_tracker(db: State<Db>, id: String, name: String, opening_cents: i64) -> Res<()> {
    with(&db, |c| db::update_tracker(c, &id, &name, opening_cents))
}

#[tauri::command]
fn delete_tracker(db: State<Db>, id: String) -> Res<()> {
    with(&db, |c| db::delete_tracker(c, &id))
}

#[tauri::command]
fn update_transaction(db: State<Db>, id: String, entry: NewTx) -> Res<()> {
    with(&db, |c| db::update_transaction(c, &id, &entry))
}

#[tauri::command]
fn update_book(db: State<Db>, id: String, name: String, start_date: String, end_date: Option<String>) -> Res<()> {
    with(&db, |c| db::update_book(c, &id, &name, &start_date, end_date.as_deref()))
}

#[tauri::command]
fn delete_book(db: State<Db>, id: String) -> Res<()> {
    with(&db, |c| db::delete_book(c, &id))
}

#[tauri::command]
fn add_category(db: State<Db>, tracker_id: String, category: NewCategory) -> Res<String> {
    with(&db, |c| db::add_category(c, &tracker_id, &category))
}

#[tauri::command]
fn tracker_view(db: State<Db>, tracker_id: String, from: String, to: String) -> Res<db::TrackerView> {
    with(&db, |c| db::tracker_view(c, &tracker_id, &from, &to))
}

#[tauri::command]
fn category_items(db: State<Db>, category_id: String, from: String, to: String) -> Res<Vec<db::Tx>> {
    with(&db, |c| db::category_items(c, &category_id, &from, &to))
}

#[tauri::command]
fn add_transaction(db: State<Db>, entry: NewTx) -> Res<String> {
    with(&db, |c| db::add_transaction(c, &entry))
}

#[tauri::command]
fn add_transactions(db: State<Db>, entries: Vec<NewTx>) -> Res<usize> {
    with(&db, |c| db::add_transactions(c, &entries))
}

#[tauri::command]
fn save_category(db: State<Db>, id: String, name: String, kind: String, subs: Vec<db::SubEdit>) -> Res<()> {
    with(&db, |c| db::save_category(c, &id, &name, &kind, &subs))
}

#[tauri::command]
fn delete_category(db: State<Db>, id: String) -> Res<()> {
    with(&db, |c| db::delete_category(c, &id))
}

#[tauri::command]
fn category_counts(db: State<Db>, tracker_id: String) -> Res<HashMap<String, i64>> {
    with(&db, |c| db::category_counts(c, &tracker_id))
}

#[tauri::command]
fn delete_transaction(db: State<Db>, id: String) -> Res<()> {
    with(&db, |c| db::delete_transaction(c, &id))
}

#[tauri::command]
fn get_settings(db: State<Db>) -> Res<HashMap<String, String>> {
    with(&db, db::get_settings)
}

#[tauri::command]
fn set_setting(db: State<Db>, key: String, value: String) -> Res<()> {
    with(&db, |c| db::set_setting(c, &key, &value))
}

// Names the data folder and keychain entry; dev builds get their own.
pub(crate) const APP_ID: &str = if cfg!(debug_assertions) { "com.fintrack.app.dev" } else { "com.fintrack.app" };

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = APP_ID.into();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let conn = db::open(&dir.join("fintrack.db"))?;
            app.manage(Db(Mutex::new(conn)));
            app.manage(auth::Token::default());
            app.manage(auth::SignIn::default());
            app.manage(sync::SyncLock::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_books,
            create_book,
            add_tracker,
            update_tracker,
            net_worth,
            add_account,
            update_account,
            delete_account,
            move_account,
            set_values,
            delete_tracker,
            update_transaction,
            update_book,
            delete_book,
            add_category,
            tracker_view,
            category_items,
            add_transaction,
            add_transactions,
            save_category,
            delete_category,
            category_counts,
            delete_transaction,
            get_settings,
            set_setting,
            google_status,
            google_connect,
            google_cancel,
            google_disconnect,
            push_book,
            sync_books,
            discover_books,
            import_book
        ])
        .run(context)
        .expect("error while running tauri application");
}

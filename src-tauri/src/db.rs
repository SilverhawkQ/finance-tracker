//! Local SQLite store. Every book lives here; Google books will mirror it to Sheets later.
//! Money is stored as integer cents. Dates are ISO `YYYY-MM-DD` strings (validated, so they sort correctly).

use chrono::NaiveDate;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub type Res<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}
pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
/// UTC with millisecond precision and a `Z` suffix, so timestamps compare correctly as strings
/// (same shape as the triggers' strftime).
pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

const SCHEMA: &str = "
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS books(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT,
  spreadsheet_id TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS trackers(
  id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  name TEXT NOT NULL, position INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS categories(
  id TEXT PRIMARY KEY, tracker_id TEXT NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES categories(id) ON DELETE CASCADE, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('simple','subs','itemized')), position INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS transactions(
  id TEXT PRIMARY KEY, tracker_id TEXT NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE, date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('deposit','expense')),
  amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
  description TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tx_tracker_date ON transactions(tracker_id, date);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
";

/// v1: Google sync bookkeeping. Triggers mark a book dirty on any change and log deleted entries
/// of Google books, so the next sync knows what to push and what not to pull back.
const MIGRATION_1: &str = "
ALTER TABLE books ADD COLUMN synced_at TEXT;
ALTER TABLE books ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0;
CREATE TABLE deleted_tx(id TEXT PRIMARY KEY, book_id TEXT NOT NULL, deleted_at TEXT NOT NULL);
CREATE TRIGGER tx_ai AFTER INSERT ON transactions BEGIN
  UPDATE books SET dirty=1 WHERE id=(SELECT book_id FROM trackers WHERE id=NEW.tracker_id); END;
CREATE TRIGGER tx_au AFTER UPDATE ON transactions BEGIN
  UPDATE books SET dirty=1 WHERE id=(SELECT book_id FROM trackers WHERE id=NEW.tracker_id); END;
CREATE TRIGGER tx_ad AFTER DELETE ON transactions BEGIN
  INSERT OR REPLACE INTO deleted_tx(id,book_id,deleted_at)
    SELECT OLD.id, k.book_id, strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM trackers k JOIN books b ON b.id=k.book_id
    WHERE k.id=OLD.tracker_id AND b.spreadsheet_id IS NOT NULL;
  UPDATE books SET dirty=1 WHERE id=(SELECT book_id FROM trackers WHERE id=OLD.tracker_id); END;
CREATE TRIGGER cat_ai AFTER INSERT ON categories BEGIN
  UPDATE books SET dirty=1 WHERE id=(SELECT book_id FROM trackers WHERE id=NEW.tracker_id); END;
CREATE TRIGGER cat_au AFTER UPDATE ON categories BEGIN
  UPDATE books SET dirty=1 WHERE id=(SELECT book_id FROM trackers WHERE id=NEW.tracker_id); END;
CREATE TRIGGER cat_ad AFTER DELETE ON categories BEGIN
  UPDATE books SET dirty=1 WHERE id=(SELECT book_id FROM trackers WHERE id=OLD.tracker_id); END;
CREATE TRIGGER trk_ai AFTER INSERT ON trackers BEGIN UPDATE books SET dirty=1 WHERE id=NEW.book_id; END;
CREATE TRIGGER book_au AFTER UPDATE OF name,start_date,end_date ON books BEGIN UPDATE books SET dirty=1 WHERE id=NEW.id; END;
PRAGMA user_version = 1;
";

/// v2: starting balance per tracker, tracker <-> sheet tab link (so renames keep the tab),
/// and Note folded into Description.
const MIGRATION_2: &str = "
ALTER TABLE trackers ADD COLUMN opening_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trackers ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
ALTER TABLE trackers ADD COLUMN sheet_tab INTEGER;
CREATE TABLE deleted_tab(sheet_tab INTEGER NOT NULL, book_id TEXT NOT NULL);
CREATE TRIGGER trk_au AFTER UPDATE OF name,opening_cents ON trackers BEGIN UPDATE books SET dirty=1 WHERE id=NEW.book_id; END;
CREATE TRIGGER trk_ad AFTER DELETE ON trackers BEGIN
  INSERT INTO deleted_tab(sheet_tab,book_id) SELECT OLD.sheet_tab, OLD.book_id WHERE OLD.sheet_tab IS NOT NULL;
  UPDATE books SET dirty=1 WHERE id=OLD.book_id; END;
UPDATE transactions SET description = CASE WHEN description='' THEN note ELSE description || ' — ' || note END, note=''
  WHERE note<>'';
PRAGMA user_version = 2;
";

/// v3: net-worth trackers. Accounts hold one value per month; NULL means "carry the previous month".
const MIGRATION_3: &str = "
ALTER TABLE trackers ADD COLUMN kind TEXT NOT NULL DEFAULT 'tx';
CREATE TABLE accounts(
  id TEXT PRIMARY KEY, tracker_id TEXT NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
  name TEXT NOT NULL, side TEXT NOT NULL CHECK(side IN ('asset','liability')), position INTEGER NOT NULL);
CREATE TABLE balances(
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, month TEXT NOT NULL,
  cents INTEGER, updated_at TEXT NOT NULL, PRIMARY KEY(account_id, month));
CREATE TABLE deleted_account(id TEXT PRIMARY KEY, book_id TEXT NOT NULL);
CREATE TRIGGER acc_ai AFTER INSERT ON accounts BEGIN
  UPDATE books SET dirty=1 WHERE id=(SELECT book_id FROM trackers WHERE id=NEW.tracker_id); END;
CREATE TRIGGER acc_au AFTER UPDATE ON accounts BEGIN
  UPDATE books SET dirty=1 WHERE id=(SELECT book_id FROM trackers WHERE id=NEW.tracker_id); END;
CREATE TRIGGER acc_ad AFTER DELETE ON accounts BEGIN
  INSERT OR REPLACE INTO deleted_account(id,book_id)
    SELECT OLD.id, k.book_id FROM trackers k JOIN books b ON b.id=k.book_id WHERE k.id=OLD.tracker_id AND b.spreadsheet_id IS NOT NULL;
  UPDATE books SET dirty=1 WHERE id=(SELECT book_id FROM trackers WHERE id=OLD.tracker_id); END;
CREATE TRIGGER bal_ai AFTER INSERT ON balances BEGIN
  UPDATE books SET dirty=1 WHERE id=(SELECT k.book_id FROM accounts a JOIN trackers k ON k.id=a.tracker_id WHERE a.id=NEW.account_id); END;
CREATE TRIGGER bal_au AFTER UPDATE ON balances BEGIN
  UPDATE books SET dirty=1 WHERE id=(SELECT k.book_id FROM accounts a JOIN trackers k ON k.id=a.tracker_id WHERE a.id=NEW.account_id); END;
PRAGMA user_version = 3;
";

fn init(c: &Connection) -> rusqlite::Result<()> {
    c.execute_batch(SCHEMA)?;
    let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if v < 1 {
        c.execute_batch(&format!("BEGIN;{MIGRATION_1}COMMIT;"))?;
    }
    if v < 2 {
        c.execute_batch(&format!("BEGIN;{MIGRATION_2}COMMIT;"))?;
    }
    if v < 3 {
        c.execute_batch(&format!("BEGIN;{MIGRATION_3}COMMIT;"))?;
    }
    Ok(())
}

pub fn open(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let c = Connection::open(path)?;
    c.execute_batch("PRAGMA journal_mode = WAL;")?;
    init(&c)?;
    Ok(c)
}

#[cfg(test)]
pub fn open_memory() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    init(&c).unwrap();
    c
}

// ---------- validation helpers ----------

fn parse_date(s: &str) -> Res<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| format!("Invalid date: {s}"))
}
fn clean(name: &str, what: &str) -> Res<String> {
    let n = name.trim();
    if n.is_empty() {
        return Err(format!("{what} can't be empty"));
    }
    if n.chars().count() > 100 {
        return Err(format!("{what} is too long"));
    }
    Ok(n.to_string())
}
fn check_range(start: &str, end: Option<&str>) -> Res<()> {
    let s = parse_date(start)?;
    if let Some(e) = end {
        if parse_date(e)? < s {
            return Err("End date is before the start date".into());
        }
    }
    Ok(())
}
/// Tracker names become sheet tabs, so they can't clash with the app's own tabs.
const RESERVED_TABS: [&str; 2] = ["categories", "overview"];

// ---------- types ----------

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NewCategory {
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub subs: Vec<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrackerSummary {
    pub id: String,
    pub name: String,
    pub deposits_cents: i64,
    pub expenses_cents: i64,
    pub count: i64,
    pub opening_cents: i64,
    /// opening + deposits - expenses over the requested range
    pub balance_cents: i64,
    /// "tx" (deposits and expenses) or "networth" (account values per month)
    pub kind: String,
    pub net_worth: Option<crate::networth::Summary>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub id: String,
    pub name: String,
    pub start_date: String,
    pub end_date: Option<String>,
    pub is_google: bool,
    pub spreadsheet_id: Option<String>,
    pub synced_at: Option<String>,
    pub dirty: bool,
    pub trackers: Vec<TrackerSummary>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub kind: String,
    pub deposits_cents: i64,
    pub expenses_cents: i64,
    pub count: i64,
    pub subs: Vec<Category>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Tx {
    pub id: String,
    pub date: String,
    pub kind: String,
    pub amount_cents: i64,
    pub description: String,
    pub category_id: String,
    pub category_name: String,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NewTx {
    pub tracker_id: String,
    pub category_id: String,
    pub date: String,
    pub kind: String,
    pub amount_cents: i64,
    #[serde(default)]
    pub description: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrackerView {
    pub id: String,
    pub name: String,
    pub book_id: String,
    pub book_name: String,
    pub start_date: String,
    pub end_date: Option<String>,
    pub deposits_cents: i64,
    pub expenses_cents: i64,
    pub opening_cents: i64,
    /// opening + everything up to the end of the period
    pub balance_cents: i64,
    pub categories: Vec<Category>,
    pub recent: Vec<Tx>,
}

// ---------- books & trackers ----------

/// (deposits, expenses, count) of a tracker within [from, to].
fn totals(c: &Connection, tracker_id: &str, from: &str, to: &str) -> Res<(i64, i64, i64)> {
    c.query_row(
        "SELECT COALESCE(SUM(CASE WHEN kind='deposit' THEN amount_cents END),0),
                COALESCE(SUM(CASE WHEN kind='expense' THEN amount_cents END),0), COUNT(*)
         FROM transactions WHERE tracker_id=?1 AND date BETWEEN ?2 AND ?3",
        params![tracker_id, from, to],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .map_err(err)
}

const MAX_CENTS: i64 = 1_000_000_000_000_00; // a trillion, to keep sums far from overflow

pub fn list_books(c: &Connection, from: &str, to: &str) -> Res<Vec<Book>> {
    let mut stmt = c
        .prepare("SELECT id,name,start_date,end_date,spreadsheet_id,synced_at,dirty FROM books ORDER BY created_at")
        .map_err(err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                (r.get::<_, Option<String>>(4)?, r.get::<_, Option<String>>(5)?, r.get::<_, bool>(6)?),
            ))
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    let mut tstmt = c
        .prepare("SELECT id,name,opening_cents,kind FROM trackers WHERE book_id=?1 ORDER BY position")
        .map_err(err)?;
    let mut out = Vec::new();
    for (id, name, start_date, end_date, (sheet, synced_at, dirty)) in rows {
        let trackers = tstmt
            .query_map([&id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?)))
            .map_err(err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(err)?;
        let mut ts = Vec::new();
        for (tid, tname, opening, kind) in trackers {
            let (d, e, n) = totals(c, &tid, from, to)?;
            let net_worth = if kind == "networth" { Some(crate::networth::summary(c, &tid)?) } else { None };
            ts.push(TrackerSummary { id: tid, name: tname, deposits_cents: d, expenses_cents: e, count: n, opening_cents: opening, balance_cents: opening + d - e, kind, net_worth });
        }
        out.push(Book { id, name, start_date, end_date, is_google: sheet.is_some(), spreadsheet_id: sheet, synced_at, dirty, trackers: ts });
    }
    Ok(out)
}

/// Creates a book holding one tracker. Returns (book_id, tracker_id).
pub fn create_book(
    c: &Connection,
    name: &str,
    start: &str,
    end: Option<&str>,
    tracker_name: &str,
    opening_cents: i64,
    kind: &str,
    cats: &[NewCategory],
) -> Res<(String, String)> {
    let name = clean(name, "Book name")?;
    check_range(start, end)?;
    let tx = c.unchecked_transaction().map_err(err)?;
    let book_id = new_id();
    tx.execute(
        "INSERT INTO books(id,name,start_date,end_date,created_at) VALUES(?1,?2,?3,?4,?5)",
        params![book_id, name, start, end, now()],
    )
    .map_err(err)?;
    let tracker_id = add_tracker_in(&tx, &book_id, tracker_name, opening_cents, kind, cats)?;
    tx.commit().map_err(err)?;
    Ok((book_id, tracker_id))
}

pub fn add_tracker(c: &Connection, book_id: &str, name: &str, opening_cents: i64, kind: &str, cats: &[NewCategory]) -> Res<String> {
    let tx = c.unchecked_transaction().map_err(err)?;
    let id = add_tracker_in(&tx, book_id, name, opening_cents, kind, cats)?;
    tx.commit().map_err(err)?;
    Ok(id)
}

/// Tracker names become sheet tabs: unique per book (case-insensitive) and not the app's own tab names.
fn check_tracker_name(c: &Connection, book_id: &str, name: &str, except: Option<&str>) -> Res<String> {
    let name = clean(name, "Tracker name")?;
    if RESERVED_TABS.contains(&name.to_lowercase().as_str()) {
        return Err(format!("\"{name}\" is reserved. Pick another tracker name."));
    }
    let dup: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM trackers WHERE book_id=?1 AND lower(name)=lower(?2) AND id IS NOT ?3",
            params![book_id, name, except],
            |r| r.get(0),
        )
        .map_err(err)?;
    if dup > 0 {
        return Err(format!("This book already has a tracker called \"{name}\""));
    }
    Ok(name)
}

fn check_opening(cents: i64) -> Res<()> {
    if cents.abs() >= MAX_CENTS {
        return Err("That starting balance is too large".into());
    }
    Ok(())
}

pub(crate) fn add_tracker_in(c: &Connection, book_id: &str, name: &str, opening_cents: i64, kind: &str, cats: &[NewCategory]) -> Res<String> {
    if kind != "tx" && kind != "networth" {
        return Err(format!("Unknown tracker type: {kind}"));
    }
    let exists: i64 = c
        .query_row("SELECT COUNT(*) FROM books WHERE id=?1", [book_id], |r| r.get(0))
        .map_err(err)?;
    if exists == 0 {
        return Err("Book not found".into());
    }
    let name = check_tracker_name(c, book_id, name, None)?;
    check_opening(opening_cents)?;
    let pos: i64 = c
        .query_row("SELECT COALESCE(MAX(position)+1,0) FROM trackers WHERE book_id=?1", [book_id], |r| r.get(0))
        .map_err(err)?;
    let id = new_id();
    c.execute(
        "INSERT INTO trackers(id,book_id,name,position,opening_cents,updated_at,kind) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![id, book_id, name, pos, if kind == "tx" { opening_cents } else { 0 }, now(), kind],
    )
    .map_err(err)?;
    for cat in cats {
        add_category_in(c, &id, cat)?;
    }
    Ok(id)
}

pub fn update_tracker(c: &Connection, id: &str, name: &str, opening_cents: i64) -> Res<()> {
    let book_id: String = c
        .query_row("SELECT book_id FROM trackers WHERE id=?1", [id], |r| r.get(0))
        .optional()
        .map_err(err)?
        .ok_or("Tracker not found")?;
    let name = check_tracker_name(c, &book_id, name, Some(id))?;
    check_opening(opening_cents)?;
    c.execute(
        "UPDATE trackers SET name=?2, opening_cents=?3, updated_at=?4 WHERE id=?1",
        params![id, name, opening_cents, now()],
    )
    .map_err(err)?;
    Ok(())
}

/// Deletes a tracker and its entries. A book always keeps at least one tracker.
pub fn delete_tracker(c: &Connection, id: &str) -> Res<()> {
    let left: i64 = c
        .query_row("SELECT COUNT(*) FROM trackers WHERE book_id=(SELECT book_id FROM trackers WHERE id=?1)", [id], |r| r.get(0))
        .map_err(err)?;
    if left <= 1 {
        return Err("A book needs at least one tracker. Remove the whole book instead.".into());
    }
    c.execute("DELETE FROM trackers WHERE id=?1", [id]).map_err(err)?;
    Ok(())
}

pub fn update_book(c: &Connection, id: &str, name: &str, start: &str, end: Option<&str>) -> Res<()> {
    let name = clean(name, "Book name")?;
    check_range(start, end)?;
    let outside: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM transactions t JOIN trackers k ON k.id=t.tracker_id
             WHERE k.book_id=?1 AND (t.date < ?2 OR (?3 IS NOT NULL AND t.date > ?3))",
            params![id, start, end],
            |r| r.get(0),
        )
        .map_err(err)?;
    if outside > 0 {
        return Err(format!(
            "{outside} entr{} would fall outside the new timeframe",
            if outside == 1 { "y" } else { "ies" }
        ));
    }
    let n = c
        .execute(
            "UPDATE books SET name=?2,start_date=?3,end_date=?4 WHERE id=?1",
            params![id, name, start, end],
        )
        .map_err(err)?;
    if n == 0 {
        return Err("Book not found".into());
    }
    Ok(())
}

/// Removes the book from this device only. A Google book's spreadsheet is left untouched.
pub fn delete_book(c: &Connection, id: &str) -> Res<()> {
    c.execute("DELETE FROM books WHERE id=?1", [id]).map_err(err)?;
    c.execute("DELETE FROM deleted_tx WHERE book_id=?1", [id]).map_err(err)?;
    c.execute("DELETE FROM deleted_tab WHERE book_id=?1", [id]).map_err(err)?;
    c.execute("DELETE FROM deleted_account WHERE book_id=?1", [id]).map_err(err)?;
    Ok(())
}

// ---------- categories ----------

pub fn add_category(c: &Connection, tracker_id: &str, cat: &NewCategory) -> Res<String> {
    let tx = c.unchecked_transaction().map_err(err)?;
    let id = add_category_in(&tx, tracker_id, cat)?;
    tx.commit().map_err(err)?;
    Ok(id)
}

pub(crate) fn add_category_in(c: &Connection, tracker_id: &str, cat: &NewCategory) -> Res<String> {
    let name = clean(&cat.name, "Category name")?;
    if !["simple", "subs", "itemized"].contains(&cat.kind.as_str()) {
        return Err(format!("Unknown category type: {}", cat.kind));
    }
    let subs: Vec<String> = cat.subs.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    if cat.kind == "subs" && subs.is_empty() {
        return Err("Add at least one subcategory".into());
    }
    if cat.kind != "subs" && !subs.is_empty() {
        return Err("Only a category with subcategories can have subcategories".into());
    }
    let mut seen = HashSet::new();
    for s in &subs {
        clean(s, "Subcategory name")?;
        if !seen.insert(s.to_lowercase()) {
            return Err(format!("Subcategory \"{s}\" is listed twice"));
        }
    }
    let dup: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM categories WHERE tracker_id=?1 AND parent_id IS NULL AND lower(name)=lower(?2)",
            params![tracker_id, name],
            |r| r.get(0),
        )
        .map_err(err)?;
    if dup > 0 {
        return Err(format!("There's already a category called \"{name}\""));
    }
    let pos: i64 = c
        .query_row(
            "SELECT COALESCE(MAX(position)+1,0) FROM categories WHERE tracker_id=?1 AND parent_id IS NULL",
            [tracker_id],
            |r| r.get(0),
        )
        .map_err(err)?;
    let id = new_id();
    c.execute(
        "INSERT INTO categories(id,tracker_id,parent_id,name,kind,position) VALUES(?1,?2,NULL,?3,?4,?5)",
        params![id, tracker_id, name, cat.kind, pos],
    )
    .map_err(|e| if e.to_string().contains("FOREIGN KEY") { "Tracker not found".into() } else { err(e) })?;
    for (i, s) in subs.iter().enumerate() {
        c.execute(
            "INSERT INTO categories(id,tracker_id,parent_id,name,kind,position) VALUES(?1,?2,?3,?4,'simple',?5)",
            params![new_id(), tracker_id, id, s, i as i64],
        )
        .map_err(err)?;
    }
    Ok(id)
}

// ---------- transactions ----------

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SubEdit {
    pub id: Option<String>,
    pub name: String,
}

/// Renames a top-level category, changes its type and replaces its subcategory list in one transaction.
/// Entries follow the change: subs -> other type moves sub entries up to the parent; other -> subs moves
/// the parent's own entries into the first subcategory. Subcategories left out of `subs` are deleted with their entries.
pub fn save_category(c: &Connection, id: &str, name: &str, kind: &str, subs: &[SubEdit]) -> Res<()> {
    let name = clean(name, "Category name")?;
    if !["simple", "subs", "itemized"].contains(&kind) {
        return Err(format!("Unknown category type: {kind}"));
    }
    let (tracker_id, old_kind, parent): (String, String, Option<String>) = c
        .query_row("SELECT tracker_id, kind, parent_id FROM categories WHERE id=?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()
        .map_err(err)?
        .ok_or("Category not found")?;
    if parent.is_some() {
        return Err("Edit subcategories from their parent category".into());
    }
    let dup: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM categories WHERE tracker_id=?1 AND parent_id IS NULL AND lower(name)=lower(?2) AND id<>?3",
            params![tracker_id, name, id],
            |r| r.get(0),
        )
        .map_err(err)?;
    if dup > 0 {
        return Err(format!("There's already a category called \"{name}\""));
    }
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for s in subs {
        let n = clean(&s.name, "Subcategory name")?;
        if !seen.insert(n.to_lowercase()) {
            return Err(format!("Subcategory \"{n}\" is listed twice"));
        }
        names.push(n);
    }
    if kind == "subs" && subs.is_empty() {
        return Err("Add at least one subcategory".into());
    }
    if kind != "subs" && !subs.is_empty() {
        return Err("Only a category with subcategories can have subcategories".into());
    }

    let tx = c.unchecked_transaction().map_err(err)?;
    tx.execute("UPDATE categories SET name=?2, kind=?3 WHERE id=?1", params![id, name, kind]).map_err(err)?;
    let existing: HashSet<String> = {
        let mut stmt = tx.prepare("SELECT id FROM categories WHERE parent_id=?1").map_err(err)?;
        let rows = stmt.query_map([id], |r| r.get(0)).map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)?
    };
    if kind == "subs" {
        let mut kept = HashSet::new();
        for (i, (s, n)) in subs.iter().zip(&names).enumerate() {
            let sid = match &s.id {
                Some(sid) if existing.contains(sid) => {
                    tx.execute("UPDATE categories SET name=?2, position=?3 WHERE id=?1", params![sid, n, i as i64]).map_err(err)?;
                    sid.clone()
                }
                Some(_) => return Err("Subcategory not found".into()),
                None => {
                    let sid = new_id();
                    tx.execute(
                        "INSERT INTO categories(id,tracker_id,parent_id,name,kind,position) VALUES(?1,?2,?3,?4,'simple',?5)",
                        params![sid, tracker_id, id, n, i as i64],
                    )
                    .map_err(err)?;
                    sid
                }
            };
            if i == 0 && old_kind != "subs" {
                tx.execute("UPDATE transactions SET category_id=?2 WHERE category_id=?1", params![id, sid]).map_err(err)?;
            }
            kept.insert(sid);
        }
        for gone in existing.difference(&kept) {
            tx.execute("DELETE FROM categories WHERE id=?1", [gone]).map_err(err)?;
        }
    } else {
        tx.execute(
            "UPDATE transactions SET category_id=?1 WHERE category_id IN (SELECT id FROM categories WHERE parent_id=?1)",
            [id],
        )
        .map_err(err)?;
        tx.execute("DELETE FROM categories WHERE parent_id=?1", [id]).map_err(err)?;
    }
    tx.commit().map_err(err)
}

/// Deletes a category, its subcategories and all their entries.
pub fn delete_category(c: &Connection, id: &str) -> Res<()> {
    c.execute("DELETE FROM categories WHERE id=?1", [id]).map_err(err)?;
    Ok(())
}

/// All-time entry count per category id (direct entries only), for edit warnings.
pub fn category_counts(c: &Connection, tracker_id: &str) -> Res<HashMap<String, i64>> {
    let mut stmt = c
        .prepare("SELECT category_id, COUNT(*) FROM transactions WHERE tracker_id=?1 GROUP BY category_id")
        .map_err(err)?;
    let rows = stmt.query_map([tracker_id], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?;
    rows.collect::<Result<HashMap<_, _>, _>>().map_err(err)
}

pub fn add_transaction(c: &Connection, t: &NewTx) -> Res<String> {
    let tx = c.unchecked_transaction().map_err(err)?;
    let id = insert_tx(&tx, t)?;
    tx.commit().map_err(err)?;
    Ok(id)
}

/// Saves many entries at once; if any row is invalid nothing is saved.
pub fn add_transactions(c: &Connection, ts: &[NewTx]) -> Res<usize> {
    if ts.is_empty() {
        return Err("Nothing to save".into());
    }
    let tx = c.unchecked_transaction().map_err(err)?;
    for (i, t) in ts.iter().enumerate() {
        insert_tx(&tx, t).map_err(|e| format!("Row {}: {e}", i + 1))?;
    }
    tx.commit().map_err(err)?;
    Ok(ts.len())
}

/// Checks an entry against its tracker, category and book timeframe. Returns the trimmed description.
fn validate_tx(c: &Connection, t: &NewTx) -> Res<String> {
    if t.amount_cents <= 0 {
        return Err("Amount must be more than zero".into());
    }
    if t.amount_cents >= MAX_CENTS {
        return Err("That amount is too large".into());
    }
    if t.kind != "deposit" && t.kind != "expense" {
        return Err("Entry must be a deposit or an expense".into());
    }
    parse_date(&t.date)?;
    let (cat_tracker, cat_kind): (String, String) = c
        .query_row(
            "SELECT tracker_id, kind FROM categories WHERE id=?1",
            [&t.category_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(err)?
        .ok_or("Category not found")?;
    if cat_tracker != t.tracker_id {
        return Err("Category doesn't belong to this tracker".into());
    }
    if cat_kind == "subs" {
        return Err("Pick a subcategory".into());
    }
    let (start, end): (String, Option<String>) = c
        .query_row(
            "SELECT b.start_date, b.end_date FROM trackers k JOIN books b ON b.id=k.book_id WHERE k.id=?1",
            [&t.tracker_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)?;
    if t.date < start || end.as_deref().is_some_and(|e| t.date.as_str() > e) {
        return Err(format!(
            "That date is outside this book's timeframe ({start} to {})",
            end.as_deref().unwrap_or("ongoing")
        ));
    }
    let d = t.description.trim();
    if d.chars().count() > 500 {
        return Err("That description is too long".into());
    }
    Ok(d.to_string())
}

fn insert_tx(c: &Connection, t: &NewTx) -> Res<String> {
    let description = validate_tx(c, t)?;
    let id = new_id();
    c.execute(
        "INSERT INTO transactions(id,tracker_id,category_id,date,kind,amount_cents,description,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![id, t.tracker_id, t.category_id, t.date, t.kind, t.amount_cents, description, now()],
    )
    .map_err(err)?;
    Ok(id)
}

/// Edits an entry in place. It stays in the same tracker.
pub fn update_transaction(c: &Connection, id: &str, t: &NewTx) -> Res<()> {
    let tracker: String = c
        .query_row("SELECT tracker_id FROM transactions WHERE id=?1", [id], |r| r.get(0))
        .optional()
        .map_err(err)?
        .ok_or("Entry not found")?;
    if tracker != t.tracker_id {
        return Err("An entry can't move to another tracker".into());
    }
    let description = validate_tx(c, t)?;
    c.execute(
        "UPDATE transactions SET category_id=?2,date=?3,kind=?4,amount_cents=?5,description=?6,updated_at=?7 WHERE id=?1",
        params![id, t.category_id, t.date, t.kind, t.amount_cents, description, now()],
    )
    .map_err(err)?;
    Ok(())
}

pub fn delete_transaction(c: &Connection, id: &str) -> Res<()> {
    let n = c.execute("DELETE FROM transactions WHERE id=?1", [id]).map_err(err)?;
    if n == 0 {
        return Err("Entry not found".into());
    }
    Ok(())
}

const TX_SELECT: &str = "SELECT t.id, t.date, t.kind, t.amount_cents, t.description, t.category_id,
    CASE WHEN p.name IS NULL THEN c.name ELSE p.name || ' · ' || c.name END
  FROM transactions t JOIN categories c ON c.id=t.category_id LEFT JOIN categories p ON p.id=c.parent_id";

fn map_tx(r: &rusqlite::Row) -> rusqlite::Result<Tx> {
    Ok(Tx {
        id: r.get(0)?,
        date: r.get(1)?,
        kind: r.get(2)?,
        amount_cents: r.get(3)?,
        description: r.get(4)?,
        category_id: r.get(5)?,
        category_name: r.get(6)?,
    })
}

/// Entries of a category and its subcategories within [from, to], newest first.
pub fn category_items(c: &Connection, category_id: &str, from: &str, to: &str) -> Res<Vec<Tx>> {
    let sql = format!(
        "{TX_SELECT} WHERE (t.category_id=?1 OR c.parent_id=?1) AND t.date BETWEEN ?2 AND ?3
         ORDER BY t.date DESC, t.updated_at DESC"
    );
    let mut stmt = c.prepare(&sql).map_err(err)?;
    let rows = stmt.query_map(params![category_id, from, to], map_tx).map_err(err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(err)
}

pub fn tracker_view(c: &Connection, tracker_id: &str, from: &str, to: &str) -> Res<TrackerView> {
    let (name, book_id, book_name, start_date, end_date, opening_cents): (String, String, String, String, Option<String>, i64) = c
        .query_row(
            "SELECT k.name, b.id, b.name, b.start_date, b.end_date, k.opening_cents FROM trackers k JOIN books b ON b.id=k.book_id WHERE k.id=?1",
            [tracker_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(err)?
        .ok_or("Tracker not found")?;
    let (deposits_cents, expenses_cents, _) = totals(c, tracker_id, from, to)?;
    let (all_d, all_e, _) = totals(c, tracker_id, "0000-01-01", to)?;
    let balance_cents = opening_cents + all_d - all_e;

    // per-category sums for the period
    let mut sums: HashMap<String, (i64, i64, i64)> = HashMap::new();
    {
        let mut stmt = c
            .prepare(
                "SELECT category_id,
                        COALESCE(SUM(CASE WHEN kind='deposit' THEN amount_cents END),0),
                        COALESCE(SUM(CASE WHEN kind='expense' THEN amount_cents END),0), COUNT(*)
                 FROM transactions WHERE tracker_id=?1 AND date BETWEEN ?2 AND ?3 GROUP BY category_id",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map(params![tracker_id, from, to], |r| Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?, r.get(3)?))))
            .map_err(err)?;
        for row in rows {
            let (k, v) = row.map_err(err)?;
            sums.insert(k, v);
        }
    }

    let mut stmt = c
        .prepare(
            "SELECT id,parent_id,name,kind FROM categories WHERE tracker_id=?1
             ORDER BY parent_id IS NOT NULL, position",
        )
        .map_err(err)?;
    let all = stmt
        .query_map([tracker_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?))
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    let mut categories: Vec<Category> = Vec::new();
    for (id, parent_id, cname, kind) in all {
        let (d, e, n) = sums.get(&id).copied().unwrap_or((0, 0, 0));
        let cat = Category { id, parent_id: parent_id.clone(), name: cname, kind, deposits_cents: d, expenses_cents: e, count: n, subs: vec![] };
        match parent_id {
            None => categories.push(cat),
            Some(pid) => {
                if let Some(p) = categories.iter_mut().find(|p| p.id == pid) {
                    p.deposits_cents += d;
                    p.expenses_cents += e;
                    p.count += n;
                    p.subs.push(cat);
                }
            }
        }
    }

    let sql = format!("{TX_SELECT} WHERE t.tracker_id=?1 AND t.date BETWEEN ?2 AND ?3 ORDER BY t.date DESC, t.updated_at DESC LIMIT 8");
    let mut stmt = c.prepare(&sql).map_err(err)?;
    let recent = stmt
        .query_map(params![tracker_id, from, to], map_tx)
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;

    Ok(TrackerView { id: tracker_id.to_string(), name, book_id, book_name, start_date, end_date, deposits_cents, expenses_cents, opening_cents, balance_cents, categories, recent })
}

// ---------- settings (device-only, never synced) ----------

pub fn get_settings(c: &Connection) -> Res<HashMap<String, String>> {
    let mut stmt = c.prepare("SELECT key,value FROM settings").map_err(err)?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?;
    rows.collect::<Result<HashMap<_, _>, _>>().map_err(err)
}

pub fn set_setting(c: &Connection, key: &str, value: &str) -> Res<()> {
    let allowed: &[&str] = match key {
        "theme" => &["light", "dark", "system"],
        "currency" => &["USD", "EUR", "GBP", "CAD", "AUD", "INR", "JPY"],
        "dateFormat" => &["MMM D, YYYY", "D MMM YYYY", "YYYY-MM-DD"],
        "itemEntry" => &["single", "grid"],
        _ => return Err(format!("Unknown setting: {key}")),
    };
    if !allowed.contains(&value) {
        return Err(format!("Invalid value for {key}"));
    }
    c.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )
    .map_err(err)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cat(name: &str, kind: &str, subs: &[&str]) -> NewCategory {
        NewCategory { name: name.into(), kind: kind.into(), subs: subs.iter().map(|s| s.to_string()).collect() }
    }
    fn tx(tracker: &str, category: &str, date: &str, kind: &str, cents: i64, desc: &str) -> NewTx {
        NewTx { tracker_id: tracker.into(), category_id: category.into(), date: date.into(), kind: kind.into(), amount_cents: cents, description: desc.into() }
    }

    #[test]
    fn full_flow() {
        let c = open_memory();
        let (book, tr) = create_book(&c, "Household", "2026-09-01", None, "Checking", 0, "tx",
            &[cat("Income", "simple", &[]), cat("Utilities", "subs", &["Electric", "Gas"]), cat("Misc", "itemized", &[])]).unwrap();
        let v = tracker_view(&c, &tr, "2026-11-01", "2026-11-30").unwrap();
        let income = v.categories[0].id.clone();
        let util = &v.categories[1];
        let electric = util.subs[0].id.clone();
        let util_id = util.id.clone();
        let misc = v.categories[2].id.clone();

        add_transaction(&c, &tx(&tr, &income, "2026-11-01", "deposit", 240000, "Paycheck")).unwrap();
        add_transaction(&c, &tx(&tr, &electric, "2026-11-03", "expense", 8420, "Bill")).unwrap();
        add_transaction(&c, &tx(&tr, &misc, "2026-11-06", "expense", 2299, "Phone case")).unwrap();
        add_transaction(&c, &tx(&tr, &misc, "2026-10-06", "expense", 500, "Old")).unwrap();

        // rules
        assert_eq!(add_transaction(&c, &tx(&tr, &util_id, "2026-11-03", "expense", 1, "x")).unwrap_err(), "Pick a subcategory");
        assert!(add_transaction(&c, &tx(&tr, &misc, "2026-08-31", "expense", 100, "x")).unwrap_err().contains("outside"));
        assert!(add_transaction(&c, &tx(&tr, &misc, "2026-11-03", "expense", 0, "x")).is_err());
        assert!(add_category(&c, &tr, &cat("utilities", "simple", &[])).unwrap_err().contains("already"));
        assert!(add_tracker(&c, &book, "Overview", 0, "tx", &[]).unwrap_err().contains("reserved"));

        // totals, with subcategories rolled into the parent
        let v = tracker_view(&c, &tr, "2026-11-01", "2026-11-30").unwrap();
        assert_eq!((v.deposits_cents, v.expenses_cents), (240000, 10719));
        assert_eq!((v.categories[1].expenses_cents, v.categories[1].count), (8420, 1));
        assert_eq!(v.categories[2].expenses_cents, 2299);
        assert_eq!(v.recent[0].category_name, "Misc");
        assert_eq!(v.recent[1].category_name, "Utilities · Electric");
        assert_eq!(category_items(&c, &util_id, "2026-01-01", "2026-12-31").unwrap().len(), 1);

        let books = list_books(&c, "2026-10-01", "2026-10-31").unwrap();
        assert_eq!(books[0].trackers[0].expenses_cents, 500);

        // shrinking the timeframe can't strand entries
        assert!(update_book(&c, &book, "Household", "2026-11-01", None).unwrap_err().contains("outside"));
        update_book(&c, &book, "Home", "2026-10-01", Some("2026-12-31")).unwrap();

        let id = v.recent[0].id.clone();
        delete_transaction(&c, &id).unwrap();
        assert!(delete_transaction(&c, &id).is_err());

        delete_book(&c, &book).unwrap();
        assert!(list_books(&c, "2026-01-01", "2026-12-31").unwrap().is_empty());
        let left: i64 = c.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn settings_are_validated() {
        let c = open_memory();
        set_setting(&c, "theme", "dark").unwrap();
        set_setting(&c, "theme", "light").unwrap();
        assert!(set_setting(&c, "theme", "neon").is_err());
        assert!(set_setting(&c, "token", "x").is_err());
        assert_eq!(get_settings(&c).unwrap()["theme"], "light");
    }

    #[test]
    fn category_rules() {
        let c = open_memory();
        let (_, tr) = create_book(&c, "B", "2026-01-01", Some("2026-12-31"), "T", 0, "tx", &[]).unwrap();
        assert!(add_category(&c, &tr, &cat("Utilities", "subs", &[])).is_err());
        assert!(add_category(&c, &tr, &cat("Rent", "simple", &["x"])).is_err());
        assert!(add_category(&c, &tr, &cat("U", "subs", &["Gas", "gas"])).is_err());
        assert!(create_book(&c, "B", "2026-05-01", Some("2026-04-01"), "T", 0, "tx", &[]).is_err());
    }

    fn count(c: &Connection, cat: &str) -> i64 {
        category_counts(c, &c.query_row("SELECT tracker_id FROM categories WHERE id=?1", [cat], |r| r.get::<_, String>(0)).unwrap())
            .unwrap()
            .get(cat)
            .copied()
            .unwrap_or(0)
    }
    fn sub(id: Option<&str>, name: &str) -> SubEdit {
        SubEdit { id: id.map(String::from), name: name.into() }
    }

    #[test]
    fn category_edits_move_entries() {
        let c = open_memory();
        let (_, tr) = create_book(&c, "B", "2026-01-01", None, "T", 0, "tx", &[cat("Bills", "simple", &[])]).unwrap();
        let bills = tracker_view(&c, &tr, "2026-01-01", "2026-12-31").unwrap().categories[0].id.clone();
        // nameless entry is fine now
        add_transaction(&c, &tx(&tr, &bills, "2026-02-01", "expense", 100, "")).unwrap();

        // simple -> subs: direct entries go to the first subcategory
        save_category(&c, &bills, "Utilities", "subs", &[sub(None, "Electric"), sub(None, "Gas")]).unwrap();
        let v = tracker_view(&c, &tr, "2026-01-01", "2026-12-31").unwrap();
        let u = &v.categories[0];
        assert_eq!((u.name.as_str(), u.subs.len(), u.count), ("Utilities", 2, 1));
        let (elec, gas) = (u.subs[0].id.clone(), u.subs[1].id.clone());
        assert_eq!(count(&c, &elec), 1);

        // rename one, add one, drop Gas (and its entry)
        add_transaction(&c, &tx(&tr, &gas, "2026-02-02", "expense", 50, "")).unwrap();
        save_category(&c, &bills, "Utilities", "subs", &[sub(Some(&elec), "Power"), sub(None, "Water")]).unwrap();
        let u = tracker_view(&c, &tr, "2026-01-01", "2026-12-31").unwrap().categories.remove(0);
        assert_eq!(u.subs.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["Power", "Water"]);
        assert_eq!(u.count, 1);

        // subs -> itemized: sub entries move up to the parent
        save_category(&c, &bills, "Utilities", "itemized", &[]).unwrap();
        assert_eq!(count(&c, &bills), 1);
        assert!(save_category(&c, &bills, "U", "subs", &[]).is_err());
        assert!(save_category(&c, &bills, "U", "subs", &[sub(None, "a"), sub(None, "A")]).is_err());

        delete_category(&c, &bills).unwrap();
        let left: i64 = c.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn batch_is_all_or_nothing() {
        let c = open_memory();
        let (_, tr) = create_book(&c, "B", "2026-01-01", Some("2026-12-31"), "T", 0, "tx", &[cat("Misc", "itemized", &[])]).unwrap();
        let misc = tracker_view(&c, &tr, "2026-01-01", "2026-12-31").unwrap().categories[0].id.clone();
        let bad = [tx(&tr, &misc, "2026-03-01", "expense", 100, ""), tx(&tr, &misc, "2027-03-01", "expense", 100, "")];
        assert!(add_transactions(&c, &bad).unwrap_err().starts_with("Row 2:"));
        assert_eq!(count(&c, &misc), 0);
        assert_eq!(add_transactions(&c, &bad[..1]).unwrap(), 1);
        assert!(add_transactions(&c, &[]).is_err());
    }

    #[test]
    fn trackers_balances_and_entry_edits() {
        let c = open_memory();
        let (book, a) = create_book(&c, "Vacations", "2026-01-01", None, "Japan", 150000, "tx", &[cat("Food", "subs", &["Ramen", "Sushi"])]).unwrap();
        let b = add_tracker(&c, &book, "Italy", -2500, "tx", &[]).unwrap();
        assert!(add_tracker(&c, &book, "japan", 0, "tx", &[]).unwrap_err().contains("already"));
        assert!(update_tracker(&c, &b, "Japan", 0).unwrap_err().contains("already"));
        update_tracker(&c, &b, "Rome", 100).unwrap();

        let v = tracker_view(&c, &a, "2026-01-01", "2026-12-31").unwrap();
        let (ramen, sushi) = (v.categories[0].subs[0].id.clone(), v.categories[0].subs[1].id.clone());
        let id = add_transaction(&c, &tx(&a, &ramen, "2026-03-01", "expense", 1200, "lunch")).unwrap();
        add_transaction(&c, &tx(&a, &ramen, "2026-05-01", "deposit", 500, "refund")).unwrap();

        // balance at the end of March vs the whole book
        let march = tracker_view(&c, &a, "2026-03-01", "2026-03-31").unwrap();
        assert_eq!((march.opening_cents, march.balance_cents), (150000, 148800));
        let books = list_books(&c, "0000-01-01", "9999-12-31").unwrap();
        let t = &books[0].trackers;
        assert_eq!((t[0].balance_cents, t[0].count, t[1].name.as_str(), t[1].balance_cents), (149300, 2, "Rome", 100));

        // quick edit: move to another subcategory, change amount and kind
        update_transaction(&c, &id, &tx(&a, &sushi, "2026-03-02", "deposit", 900, " dinner ")).unwrap();
        let items = category_items(&c, &v.categories[0].id, "2026-01-01", "2026-12-31").unwrap();
        let e = items.iter().find(|t| t.id == id).unwrap();
        assert_eq!((e.category_name.as_str(), e.kind.as_str(), e.amount_cents, e.description.as_str()), ("Food · Sushi", "deposit", 900, "dinner"));
        assert!(update_transaction(&c, &id, &tx(&a, &v.categories[0].id, "2026-03-02", "deposit", 900, "")).unwrap_err().contains("subcategory"));
        assert!(update_transaction(&c, "nope", &tx(&a, &sushi, "2026-03-02", "deposit", 900, "")).is_err());

        // a book keeps at least one tracker; removing one takes its entries
        delete_tracker(&c, &a).unwrap();
        assert!(delete_tracker(&c, &b).unwrap_err().contains("at least one"));
        let left: i64 = c.query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn migration_folds_notes_into_descriptions() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(SCHEMA).unwrap();
        c.execute_batch(&format!("BEGIN;{MIGRATION_1}COMMIT;")).unwrap();
        c.execute_batch(
            "INSERT INTO books(id,name,start_date,created_at) VALUES('b','B','2026-01-01','x');
             INSERT INTO trackers(id,book_id,name,position) VALUES('t','b','T',0);
             INSERT INTO categories(id,tracker_id,name,kind,position) VALUES('c','t','C','simple',0);
             INSERT INTO transactions(id,tracker_id,category_id,date,kind,amount_cents,description,note,updated_at) VALUES
               ('1','t','c','2026-01-02','expense',1,'Coffee','gift','x'),
               ('2','t','c','2026-01-02','expense',1,'','only note','x'),
               ('3','t','c','2026-01-02','expense',1,'plain','','x');",
        )
        .unwrap();
        init(&c).unwrap();
        let d = |id: &str| c.query_row("SELECT description FROM transactions WHERE id=?1", [id], |r| r.get::<_, String>(0)).unwrap();
        assert_eq!((d("1"), d("2"), d("3")), ("Coffee — gift".into(), "only note".into(), "plain".into()));
    }
}

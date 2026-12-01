//! Google books: readable sheet layout, push, two-way sync, discovery and import.
//!
//! Sync = pull every tracker tab, merge row by row into SQLite (last change wins, judged against the
//! book's last sync time), then write the merged result back over the tabs in one request.
//! Rows are matched by the hidden `id` column; rows typed by hand in Sheets get an id on the next sync.

use crate::db::{self, now, NewCategory, Res};
use crate::google::{self, DRIVE, SHEETS};
use crate::with_db;
use chrono::NaiveDate;
use reqwest::Method;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tauri::{AppHandle, Manager};

const HEADERS: [&str; 8] = ["Date", "Category", "Subcategory", "Description", "Deposit", "Expense", "Note", "id"];
const CATS_TAB: &str = "Categories";
const OVERVIEW_TAB: &str = "Overview";
const UNCATEGORIZED: &str = "Uncategorized";

/// Only one sync runs at a time.
#[derive(Default)]
pub struct SyncLock(tauri::async_runtime::Mutex<()>);

// ---------- local data ----------

struct BookInfo {
    name: String,
    start: String,
    end: Option<String>,
    sheet: Option<String>,
    synced_at: Option<String>,
}

fn book_info(c: &Connection, id: &str) -> Res<BookInfo> {
    c.query_row("SELECT name,start_date,end_date,spreadsheet_id,synced_at FROM books WHERE id=?1", [id], |r| {
        Ok(BookInfo { name: r.get(0)?, start: r.get(1)?, end: r.get(2)?, sheet: r.get(3)?, synced_at: r.get(4)? })
    })
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "Book not found".into())
}

fn trackers(c: &Connection, book_id: &str) -> Res<Vec<(String, String)>> {
    let mut s = c.prepare("SELECT id,name FROM trackers WHERE book_id=?1 ORDER BY position").map_err(|e| e.to_string())?;
    let rows = s.query_map([book_id], |r| Ok((r.get(0)?, r.get(1)?))).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// One transaction as it appears in a tracker tab.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub id: Option<String>,
    pub date: String,
    pub category: String,
    pub sub: String,
    pub description: String,
    pub kind: String,
    pub cents: i64,
    pub note: String,
}

fn local_rows(c: &Connection, tracker_id: &str) -> Res<Vec<(Row, String)>> {
    let mut s = c
        .prepare(
            "SELECT t.id, t.date, COALESCE(p.name, c.name), CASE WHEN p.name IS NULL THEN '' ELSE c.name END,
                    t.description, t.kind, t.amount_cents, t.note, t.updated_at
             FROM transactions t JOIN categories c ON c.id=t.category_id LEFT JOIN categories p ON p.id=c.parent_id
             WHERE t.tracker_id=?1 ORDER BY t.date, t.updated_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = s
        .query_map([tracker_id], |r| {
            Ok((
                Row {
                    id: Some(r.get(0)?),
                    date: r.get(1)?,
                    category: r.get(2)?,
                    sub: r.get(3)?,
                    description: r.get(4)?,
                    kind: r.get(5)?,
                    cents: r.get(6)?,
                    note: r.get(7)?,
                },
                r.get(8)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// Finds or creates the category a sheet row names. Unknown names become new categories;
/// a row without a subcategory under a split category lands in "Other".
fn ensure_category(c: &Connection, tracker_id: &str, cat: &str, sub: &str, itemized: bool) -> Res<String> {
    let top: Option<(String, String)> = c
        .query_row(
            "SELECT id,kind FROM categories WHERE tracker_id=?1 AND parent_id IS NULL AND lower(name)=lower(?2)",
            params![tracker_id, cat],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (pid, kind) = match top {
        Some(x) => x,
        None => {
            let kind = if !sub.is_empty() { "subs" } else if itemized { "itemized" } else { "simple" };
            let subs = if sub.is_empty() { vec![] } else { vec![sub.to_string()] };
            (db::add_category_in(c, tracker_id, &NewCategory { name: cat.into(), kind: kind.into(), subs })?, kind.to_string())
        }
    };
    if kind != "subs" {
        return Ok(pid);
    }
    let sub = if sub.is_empty() { "Other" } else { sub };
    let found: Option<String> = c
        .query_row("SELECT id FROM categories WHERE parent_id=?1 AND lower(name)=lower(?2)", params![pid, sub], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(id) = found {
        return Ok(id);
    }
    let id = db::new_id();
    c.execute(
        "INSERT INTO categories(id,tracker_id,parent_id,name,kind,position)
         VALUES(?1,?2,?3,?4,'simple',(SELECT COALESCE(MAX(position)+1,0) FROM categories WHERE parent_id=?3))",
        params![id, tracker_id, pid, sub],
    )
    .map_err(|e| e.to_string())?;
    Ok(id)
}

fn write_row(c: &Connection, tracker_id: &str, id: &str, r: &Row, insert: bool) -> Res<()> {
    let cat = ensure_category(c, tracker_id, &r.category, &r.sub, false)?;
    let sql = if insert {
        "INSERT INTO transactions(id,tracker_id,category_id,date,kind,amount_cents,description,note,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)"
    } else {
        "UPDATE transactions SET tracker_id=?2,category_id=?3,date=?4,kind=?5,amount_cents=?6,description=?7,note=?8,updated_at=?9 WHERE id=?1"
    };
    c.execute(sql, params![id, tracker_id, cat, r.date, r.kind, r.cents, r.description, r.note, now()])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Merges one tracker tab into SQLite.
/// - row known locally: the sheet wins unless the local copy changed since the last sync
/// - row with an unknown id: added, unless it was deleted on this device since the last sync
/// - local row missing from the sheet: deleted if it existed at the last sync, else kept (new here)
fn merge_tab(c: &Connection, tracker_id: &str, rows: &[Row], synced_at: Option<&str>, deleted_here: &HashSet<String>) -> Res<()> {
    let local: HashMap<String, (Row, String)> = local_rows(c, tracker_id)?.into_iter().map(|(r, u)| (r.id.clone().unwrap(), (r, u))).collect();
    let mut seen = HashSet::new();
    for r in rows {
        match &r.id {
            Some(id) if local.contains_key(id) => {
                seen.insert(id.clone());
                let (l, updated) = &local[id];
                let changed_here = synced_at.is_none_or(|s| updated.as_str() > s);
                if !changed_here && l != r {
                    write_row(c, tracker_id, id, r, false)?;
                }
            }
            Some(id) if deleted_here.contains(id) => {}
            Some(id) if !id_taken(c, id)? => write_row(c, tracker_id, id, r, true)?,
            _ => write_row(c, tracker_id, &db::new_id(), r, true)?,
        }
    }
    if let Some(s) = synced_at {
        for (id, (_, updated)) in &local {
            if !seen.contains(id) && updated.as_str() <= s {
                c.execute("DELETE FROM transactions WHERE id=?1", [id]).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

fn id_taken(c: &Connection, id: &str) -> Res<bool> {
    c.query_row("SELECT COUNT(*) FROM transactions WHERE id=?1", [id], |r| r.get::<_, i64>(0)).map(|n| n > 0).map_err(|e| e.to_string())
}

// ---------- reading sheet values ----------

fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

fn date_cell(v: &Value) -> Option<String> {
    let d = match v {
        // Sheets serial date: days since 1899-12-30
        Value::Number(n) => NaiveDate::from_ymd_opt(1899, 12, 30)? + chrono::Duration::days(n.as_f64()?.floor() as i64),
        Value::String(s) => ["%Y-%m-%d", "%b %d, %Y", "%B %d, %Y", "%m/%d/%Y", "%d %b %Y"]
            .iter()
            .find_map(|f| NaiveDate::parse_from_str(s.trim(), f).ok())?,
        _ => return None,
    };
    Some(d.format("%Y-%m-%d").to_string())
}

/// Ok(None) for an empty cell, Err for something that isn't a number.
fn money_cell(v: &Value) -> Result<Option<i64>, ()> {
    let x = match v {
        Value::Null => return Ok(None),
        Value::Number(n) => n.as_f64().ok_or(())?,
        Value::String(s) => {
            let t: String = s.chars().filter(|ch| ch.is_ascii_digit() || *ch == '.' || *ch == '-').collect();
            if t.is_empty() {
                return Ok(None);
            }
            t.parse::<f64>().map_err(|_| ())?
        }
        _ => return Err(()),
    };
    Ok(Some((x * 100.0).round() as i64))
}

/// Parses a tracker tab, finding columns by header name so reordered or added columns still work.
pub fn parse_tab(tab: &str, values: &[Vec<Value>]) -> Res<Vec<Row>> {
    let Some(head) = values.first() else { return Ok(vec![]) };
    let head: Vec<String> = head.iter().map(|v| text(v).to_lowercase()).collect();
    let col = |name: &str| head.iter().position(|h| h == name);
    let (cd, cc, cs, cdesc, cdep, cexp, cnote, cid) =
        (col("date"), col("category"), col("subcategory"), col("description"), col("deposit"), col("expense"), col("note"), col("id"));
    if cd.is_none() || cdep.is_none() || cexp.is_none() {
        return Err(format!("The {tab} tab is missing its Date, Deposit or Expense heading in row 1. Put it back and sync again."));
    }
    let mut seen_ids = HashSet::new();
    let mut out = Vec::new();
    for (i, row) in values.iter().enumerate().skip(1) {
        if row.iter().all(|v| text(v).is_empty()) {
            continue;
        }
        let get = |c: Option<usize>| c.and_then(|i| row.get(i)).cloned().unwrap_or(Value::Null);
        let fail = |what: &str| format!("Row {} of the {tab} tab {what}. Fix it in Google Sheets, then sync again.", i + 1);
        let date = date_cell(&get(cd)).ok_or_else(|| fail("has a date that can't be read"))?;
        let dep = money_cell(&get(cdep)).map_err(|_| fail("has a deposit that isn't a number"))?.filter(|x| *x > 0);
        let exp = money_cell(&get(cexp)).map_err(|_| fail("has an expense that isn't a number"))?.filter(|x| *x > 0);
        let (kind, cents) = match (dep, exp) {
            (Some(d), None) => ("deposit", d),
            (None, Some(e)) => ("expense", e),
            (Some(_), Some(_)) => return Err(fail("has both a deposit and an expense")),
            (None, None) => return Err(fail("needs a deposit or an expense above zero")),
        };
        let category = Some(text(&get(cc))).filter(|s| !s.is_empty()).unwrap_or_else(|| UNCATEGORIZED.into());
        // A copied row carries the original's hidden id; treat repeats as new rows.
        let id = Some(text(&get(cid))).filter(|s| !s.is_empty() && seen_ids.insert(s.clone()));
        out.push(Row { id, date, category, sub: text(&get(cs)), description: text(&get(cdesc)), kind: kind.into(), cents, note: text(&get(cnote)) });
    }
    Ok(out)
}

/// Categories tab rows: (tracker, category, subcategory, itemized).
fn parse_cats(values: &[Vec<Value>]) -> Vec<(String, String, String, bool)> {
    values
        .iter()
        .skip(1)
        .map(|r| {
            let g = |i: usize| r.get(i).map(text).unwrap_or_default();
            (g(0), g(1), g(2), !g(3).is_empty())
        })
        .filter(|r| !r.0.is_empty() && !r.1.is_empty())
        .collect()
}

// ---------- writing sheet values ----------

fn quote(tab: &str) -> String {
    format!("'{}'", tab.replace('\'', "''"))
}

/// Keeps user text from being read as a formula.
fn cell(s: &str) -> Value {
    if s.starts_with(['=', '+', '-', '@']) { json!(format!("'{s}")) } else { json!(s) }
}

fn pad(mut rows: Vec<Vec<Value>>, width: usize, to: usize) -> Vec<Vec<Value>> {
    while rows.len() < to {
        rows.push(vec![json!(""); width]);
    }
    rows
}

fn tab_values(c: &Connection, tracker_id: &str) -> Res<Vec<Vec<Value>>> {
    let mut out = vec![HEADERS.iter().map(|h| json!(h)).collect::<Vec<_>>()];
    for (r, _) in local_rows(c, tracker_id)? {
        let amount = json!(r.cents as f64 / 100.0);
        let (dep, exp) = if r.kind == "deposit" { (amount, json!("")) } else { (json!(""), amount) };
        out.push(vec![json!(r.date), cell(&r.category), cell(&r.sub), cell(&r.description), dep, exp, cell(&r.note), json!(r.id.unwrap())]);
    }
    Ok(out)
}

fn cats_values(c: &Connection, trks: &[(String, String)]) -> Res<Vec<Vec<Value>>> {
    let mut out = vec![vec![json!("Tracker"), json!("Category"), json!("Subcategory"), json!("Itemized")]];
    for (tid, tname) in trks {
        let mut s = c
            .prepare(
                "SELECT p.name, COALESCE(s.name,''), p.kind FROM categories p LEFT JOIN categories s ON s.parent_id=p.id
                 WHERE p.tracker_id=?1 AND p.parent_id IS NULL ORDER BY p.position, s.position",
            )
            .map_err(|e| e.to_string())?;
        let rows = s
            .query_map([tid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (cat, sub, kind) = row.map_err(|e| e.to_string())?;
            out.push(vec![cell(tname), cell(&cat), cell(&sub), json!(if kind == "itemized" { "Yes" } else { "" })]);
        }
    }
    Ok(out)
}

fn pretty_date(iso: &str) -> String {
    NaiveDate::parse_from_str(iso, "%Y-%m-%d").map(|d| d.format("%b %-d, %Y").to_string()).unwrap_or_else(|_| iso.into())
}
fn timeframe(b: &BookInfo) -> String {
    match &b.end {
        Some(e) => format!("{} to {}", pretty_date(&b.start), pretty_date(e)),
        None => format!("from {}", pretty_date(&b.start)),
    }
}
fn title(b: &BookInfo) -> String {
    format!("{} — {}", b.name, timeframe(b))
}

const PIVOT_BLOCK: usize = 40; // ponytail: fixed rows per tracker pivot; a tracker with 35+ categories would overlap the next block

/// Overview tab: formulas only, so it stays correct when rows are edited directly in Sheets.
fn overview_data(b: &BookInfo, trks: &[(String, String)]) -> Vec<Value> {
    let mut data = vec![json!({"range": "'Overview'!A1", "values": [[b.name], [timeframe(b)], [""], ["Tracker", "Deposits", "Expenses", "Net"]]})];
    for (i, (_, t)) in trks.iter().enumerate() {
        let r = 5 + i;
        let q = quote(t);
        data.push(json!({"range": format!("'Overview'!A{r}"), "values": [[cell(t), format!("=SUM({q}!E2:E)"), format!("=SUM({q}!F2:F)"), format!("=B{r}-C{r}")]]}));
    }
    let mut row = 6 + trks.len() + 1;
    for (_, t) in trks {
        let q = quote(t);
        let formula = format!(
            "=IFERROR(QUERY({{{q}!B2:B, ARRAYFORMULA(TEXT({q}!A2:A, \"yyyy-mm\")), {q}!F2:F}}, \"select Col1, sum(Col3) where Col3 is not null group by Col1 pivot Col2 label Col1 'Category'\", 0), \"No spending yet\")"
        );
        data.push(json!({"range": format!("'Overview'!A{row}"), "values": [[format!("Spending by category and month: {t}")], [formula]]}));
        row += PIVOT_BLOCK;
    }
    data
}

fn currency_symbol(c: &Connection) -> Res<&'static str> {
    let cur: Option<String> = c.query_row("SELECT value FROM settings WHERE key='currency'", [], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    Ok(match cur.as_deref().unwrap_or("USD") {
        "EUR" => "€",
        "GBP" => "£",
        "CAD" => "CA$",
        "AUD" => "A$",
        "INR" => "₹",
        "JPY" => "¥",
        _ => "$",
    })
}

// ---------- sheet formatting (applied when a tab is created) ----------

fn rgb(r: f64, g: f64, b: f64) -> Value {
    json!({"red": r, "green": g, "blue": b})
}

fn header_format(sid: i64) -> Vec<Value> {
    vec![
        json!({"updateSheetProperties": {"properties": {"sheetId": sid, "gridProperties": {"frozenRowCount": 1}}, "fields": "gridProperties.frozenRowCount"}}),
        json!({"repeatCell": {"range": {"sheetId": sid, "startRowIndex": 0, "endRowIndex": 1},
            "cell": {"userEnteredFormat": {"textFormat": {"bold": true}, "backgroundColor": rgb(0.93, 0.94, 0.96)}}, "fields": "userEnteredFormat(textFormat,backgroundColor)"}}),
    ]
}

fn tracker_format(sid: i64, sym: &str) -> Vec<Value> {
    let cols = |a: i64, b: i64| json!({"sheetId": sid, "startRowIndex": 1, "startColumnIndex": a, "endColumnIndex": b});
    let pattern = if sym == "¥" { format!("\"{sym}\"#,##0") } else { format!("\"{sym}\"#,##0.00") };
    let mut v = header_format(sid);
    v.push(json!({"repeatCell": {"range": cols(0, 1), "cell": {"userEnteredFormat": {"numberFormat": {"type": "DATE", "pattern": "mmm d, yyyy"}}}, "fields": "userEnteredFormat.numberFormat"}}));
    v.push(json!({"repeatCell": {"range": cols(4, 6), "cell": {"userEnteredFormat": {"numberFormat": {"type": "CURRENCY", "pattern": pattern}}}, "fields": "userEnteredFormat.numberFormat"}}));
    v.push(json!({"repeatCell": {"range": cols(4, 5), "cell": {"userEnteredFormat": {"textFormat": {"foregroundColor": rgb(0.1, 0.5, 0.25)}}}, "fields": "userEnteredFormat.textFormat.foregroundColor"}}));
    v.push(json!({"updateDimensionProperties": {"range": {"sheetId": sid, "dimension": "COLUMNS", "startIndex": 7, "endIndex": 8}, "properties": {"hiddenByUser": true}, "fields": "hiddenByUser"}}));
    for (i, w) in [110, 140, 140, 260, 110, 110, 240].iter().enumerate() {
        v.push(json!({"updateDimensionProperties": {"range": {"sheetId": sid, "dimension": "COLUMNS", "startIndex": i, "endIndex": i + 1}, "properties": {"pixelSize": w}, "fields": "pixelSize"}}));
    }
    for (c, src) in [(1, "=Categories!B2:B"), (2, "=Categories!C2:C")] {
        v.push(json!({"setDataValidation": {"range": cols(c, c + 1), "rule": {"condition": {"type": "ONE_OF_RANGE", "values": [{"userEnteredValue": src}]}, "strict": false, "showCustomUi": true}}}));
    }
    v.push(json!({"addConditionalFormatRule": {"index": 0, "rule": {"ranges": [cols(0, 7)],
        "booleanRule": {"condition": {"type": "CUSTOM_FORMULA", "values": [{"userEnteredValue": "=ISEVEN(ROW())"}]}, "format": {"backgroundColor": rgb(0.97, 0.97, 0.98)}}}}}));
    v
}

fn overview_format(sid: i64, sym: &str) -> Vec<Value> {
    vec![
        json!({"repeatCell": {"range": {"sheetId": sid, "startRowIndex": 0, "endRowIndex": 1}, "cell": {"userEnteredFormat": {"textFormat": {"bold": true, "fontSize": 14}}}, "fields": "userEnteredFormat.textFormat"}}),
        json!({"repeatCell": {"range": {"sheetId": sid, "startRowIndex": 3, "endRowIndex": 4}, "cell": {"userEnteredFormat": {"textFormat": {"bold": true}}}, "fields": "userEnteredFormat.textFormat"}}),
        json!({"repeatCell": {"range": {"sheetId": sid, "startRowIndex": 4, "startColumnIndex": 1, "endColumnIndex": 26},
            "cell": {"userEnteredFormat": {"numberFormat": {"type": "CURRENCY", "pattern": format!("\"{sym}\"#,##0.00")}}}, "fields": "userEnteredFormat.numberFormat"}}),
        json!({"updateDimensionProperties": {"range": {"sheetId": sid, "dimension": "COLUMNS", "startIndex": 0, "endIndex": 1}, "properties": {"pixelSize": 220}, "fields": "pixelSize"}}),
    ]
}

// ---------- Google calls ----------

async fn tabs(app: &AppHandle, sheet: &str) -> Res<Vec<(String, i64)>> {
    let v = google::get(app, &google::url(&format!("{SHEETS}/{sheet}"), &[("fields", "sheets.properties(sheetId,title)")])).await?;
    Ok(v["sheets"]
        .as_array()
        .map(|a| a.iter().filter_map(|s| Some((s["properties"]["title"].as_str()?.to_string(), s["properties"]["sheetId"].as_i64()?))).collect())
        .unwrap_or_default())
}

/// Adds any missing tabs (formatted). On a fresh spreadsheet also removes Google's default "Sheet1".
async fn ensure_tabs(app: &AppHandle, sheet: &str, existing: &[(String, i64)], trks: &[(String, String)], sym: &str, fresh: bool) -> Res<()> {
    let have: HashSet<&str> = existing.iter().map(|(t, _)| t.as_str()).collect();
    let mut req = Vec::new();
    let add = |title: &str, index: Option<usize>, req: &mut Vec<Value>| -> i64 {
        let sid = (uuid::Uuid::new_v4().as_u128() % 2_000_000_000) as i64 + 1;
        let mut props = json!({"sheetId": sid, "title": title});
        if let Some(i) = index {
            props["index"] = json!(i);
        }
        req.push(json!({"addSheet": {"properties": props}}));
        sid
    };
    // Categories must exist before tracker tabs, whose dropdowns point at it.
    if !have.contains(CATS_TAB) {
        let sid = add(CATS_TAB, None, &mut req);
        req.extend(header_format(sid));
    }
    if !have.contains(OVERVIEW_TAB) {
        let sid = add(OVERVIEW_TAB, None, &mut req);
        req.extend(overview_format(sid, sym));
    }
    for (i, (_, t)) in trks.iter().enumerate() {
        if !have.contains(t.as_str()) {
            let sid = add(t, Some(i), &mut req); // tracker tabs stay first, in app order
            req.extend(tracker_format(sid, sym));
        }
    }
    if fresh {
        for (t, sid) in existing {
            if t == "Sheet1" && !trks.iter().any(|(_, n)| n == t) {
                req.push(json!({"deleteSheet": {"sheetId": sid}}));
            }
        }
    }
    if !req.is_empty() {
        google::post(app, &format!("{SHEETS}/{sheet}:batchUpdate"), json!({"requests": req})).await?;
    }
    Ok(())
}

async fn trash(app: &AppHandle, sheet: &str) {
    let _ = google::call(app, Method::PATCH, &format!("{DRIVE}/{sheet}"), Some(json!({"trashed": true}))).await;
}

// ---------- sync ----------

pub async fn sync_book(app: &AppHandle, book_id: &str, fresh_sheet: Option<String>) -> Res<()> {
    let info = with_db(app, |c| book_info(c, book_id))?;
    let sheet = fresh_sheet.clone().or(info.sheet.clone()).ok_or("This book isn't linked to Google Sheets yet")?;
    let fresh = fresh_sheet.is_some();
    match sync_inner(app, book_id, &sheet, fresh).await {
        Ok(()) => Ok(()),
        Err(e) => {
            if fresh {
                trash(app, &sheet).await; // a failed push leaves no half-built spreadsheet behind
            } else {
                let _ = with_db(app, |c| c.execute("UPDATE books SET dirty=1 WHERE id=?1", [book_id]).map(|_| ()).map_err(|e| e.to_string()));
            }
            Err(e)
        }
    }
}

async fn sync_inner(app: &AppHandle, book_id: &str, sheet: &str, fresh: bool) -> Res<()> {
    let (info, trks, sym) = with_db(app, |c| Ok((book_info(c, book_id)?, trackers(c, book_id)?, currency_symbol(c)?)))?;
    let existing = tabs(app, sheet).await?;
    let have: HashSet<&str> = existing.iter().map(|(t, _)| t.as_str()).collect();

    // 1. pull
    let mut pull: Vec<String> = trks.iter().map(|(_, t)| t.clone()).filter(|t| have.contains(t.as_str())).collect();
    if have.contains(CATS_TAB) {
        pull.push(CATS_TAB.into());
    }
    let mut pulled: HashMap<String, Vec<Vec<Value>>> = HashMap::new();
    if !fresh && !pull.is_empty() {
        let mut params: Vec<(&str, String)> = pull.iter().map(|t| ("ranges", format!("{}!A1:H", quote(t)))).collect();
        params.push(("valueRenderOption", "UNFORMATTED_VALUE".into()));
        params.push(("dateTimeRenderOption", "SERIAL_NUMBER".into()));
        let p: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let v = google::get(app, &google::url(&format!("{SHEETS}/{sheet}/values:batchGet"), &p)).await?;
        for (t, vr) in pull.iter().zip(v["valueRanges"].as_array().cloned().unwrap_or_default()) {
            let rows: Vec<Vec<Value>> = serde_json::from_value(vr["values"].clone()).unwrap_or_default();
            pulled.insert(t.clone(), rows);
        }
    }
    let mut parsed = HashMap::new();
    for (_, t) in &trks {
        if let Some(v) = pulled.get(t) {
            parsed.insert(t.clone(), parse_tab(t, v)?);
        }
    }
    let cats = pulled.get(CATS_TAB).map(|v| parse_cats(v)).unwrap_or_default();

    ensure_tabs(app, sheet, &existing, &trks, sym, fresh).await?;

    // 2. merge into SQLite and build what to write back, in one local transaction
    let (stamp, deleted, data) = with_db(app, |c| {
        let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
        let deleted_here: HashSet<String> = {
            let mut s = tx.prepare("SELECT id FROM deleted_tx WHERE book_id=?1").map_err(|e| e.to_string())?;
            let r = s.query_map([book_id], |r| r.get(0)).map_err(|e| e.to_string())?;
            r.collect::<Result<_, _>>().map_err(|e| e.to_string())?
        };
        for (tname, cat, sub, itemized) in &cats {
            if let Some((tid, _)) = trks.iter().find(|(_, n)| n.eq_ignore_ascii_case(tname)) {
                ensure_category(&tx, tid, cat, sub, *itemized)?;
            }
        }
        for (tid, tname) in &trks {
            if let Some(rows) = parsed.get(tname) {
                merge_tab(&tx, tid, rows, if fresh { None } else { info.synced_at.as_deref() }, &deleted_here)?;
            }
        }
        let stamp = now();
        let book = book_info(&tx, book_id)?;
        let mut data = Vec::new();
        for (tid, tname) in &trks {
            let old = pulled.get(tname).map_or(0, |v| v.len());
            data.push(json!({"range": format!("{}!A1", quote(tname)), "values": pad(tab_values(&tx, tid)?, 8, old)}));
        }
        let old = pulled.get(CATS_TAB).map_or(0, |v| v.len());
        data.push(json!({"range": "'Categories'!A1", "values": pad(cats_values(&tx, &trks)?, 4, old)}));
        data.extend(overview_data(&book, &trks));
        let deleted: Vec<String> = {
            let mut s = tx.prepare("SELECT id FROM deleted_tx WHERE book_id=?1").map_err(|e| e.to_string())?;
            let r = s.query_map([book_id], |r| r.get(0)).map_err(|e| e.to_string())?;
            r.collect::<Result<_, _>>().map_err(|e| e.to_string())?
        };
        tx.execute("UPDATE books SET dirty=0 WHERE id=?1", [book_id]).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((stamp, deleted, (data, book)))
    })?;
    let (data, book) = data;

    // 3. write back. Tabs are overwritten (padded with blanks) in a single request rather than cleared
    // first, so a failure can never leave an empty tab that the next sync would read as "everything deleted".
    // ponytail: rows typed in Sheets during the few seconds between pull and write are overwritten.
    google::post(app, &format!("{SHEETS}/{sheet}/values:batchClear"), json!({"ranges": ["'Overview'!A1:Z"]})).await?;
    google::post(app, &format!("{SHEETS}/{sheet}/values:batchUpdate"), json!({"valueInputOption": "USER_ENTERED", "data": data})).await?;
    google::call(
        app,
        Method::PATCH,
        &format!("{DRIVE}/{sheet}"),
        Some(json!({"name": title(&book), "appProperties": {"app": "fintrack", "name": book.name, "start": book.start, "end": book.end.clone().unwrap_or_default()}})),
    )
    .await?;

    // 4. record success
    with_db(app, |c| {
        c.execute("UPDATE books SET spreadsheet_id=?2, synced_at=?3 WHERE id=?1", params![book_id, sheet, stamp]).map_err(|e| e.to_string())?;
        for id in &deleted {
            c.execute("DELETE FROM deleted_tx WHERE id=?1 AND deleted_at<=?2", params![id, stamp]).map_err(|e| e.to_string())?;
        }
        Ok(())
    })
}

/// Creates a spreadsheet for a local book and fills it. On failure the book stays local.
pub async fn push_book(app: &AppHandle, book_id: &str) -> Res<()> {
    let lock = app.state::<SyncLock>();
    let _guard = lock.0.lock().await;
    let info = with_db(app, |c| book_info(c, book_id))?;
    if info.sheet.is_some() {
        return sync_book(app, book_id, None).await;
    }
    let v = google::post(app, SHEETS, json!({"properties": {"title": title(&info), "locale": "en_US"}})).await?;
    let id = v["spreadsheetId"].as_str().ok_or("Google didn't create the spreadsheet. Try again.")?.to_string();
    sync_book(app, book_id, Some(id)).await
}

/// Syncs Google books: all of them, or only those with local changes. Returns one message per failure.
pub async fn sync_books(app: &AppHandle, all: bool) -> Vec<String> {
    let lock = app.state::<SyncLock>();
    let _guard = lock.0.lock().await;
    let books: Vec<(String, String)> = with_db(app, |c| {
        let mut s = c
            .prepare("SELECT id,name FROM books WHERE spreadsheet_id IS NOT NULL AND (?1 OR dirty=1) ORDER BY created_at")
            .map_err(|e| e.to_string())?;
        let r = s.query_map([all], |r| Ok((r.get(0)?, r.get(1)?))).map_err(|e| e.to_string())?;
        r.collect::<Result<_, _>>().map_err(|e| e.to_string())
    })
    .unwrap_or_default();
    let mut errors = Vec::new();
    for (id, name) in books {
        if let Err(e) = sync_book(app, &id, None).await {
            errors.push(format!("{name}: {e}"));
        }
    }
    errors
}

// ---------- finding books on another device ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBook {
    pub id: String,
    pub name: String,
    pub start_date: String,
    pub end_date: Option<String>,
    pub modified: String,
    pub added: bool,
}

pub async fn discover(app: &AppHandle) -> Res<Vec<RemoteBook>> {
    let v = google::get(
        app,
        &google::url(
            DRIVE,
            &[
                ("q", "appProperties has { key='app' and value='fintrack' } and trashed=false"),
                ("fields", "files(id,name,modifiedTime,appProperties)"),
                ("orderBy", "modifiedTime desc"),
                ("pageSize", "100"),
            ],
        ),
    )
    .await?;
    let local: HashSet<String> = with_db(app, |c| {
        let mut s = c.prepare("SELECT spreadsheet_id FROM books WHERE spreadsheet_id IS NOT NULL").map_err(|e| e.to_string())?;
        let r = s.query_map([], |r| r.get(0)).map_err(|e| e.to_string())?;
        r.collect::<Result<_, _>>().map_err(|e| e.to_string())
    })?;
    Ok(v["files"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter_map(|f| {
            let id = f["id"].as_str()?.to_string();
            let p = &f["appProperties"];
            Some(RemoteBook {
                added: local.contains(&id),
                name: p["name"].as_str().or(f["name"].as_str())?.to_string(),
                start_date: p["start"].as_str().unwrap_or("").to_string(),
                end_date: p["end"].as_str().filter(|s| !s.is_empty()).map(String::from),
                modified: f["modifiedTime"].as_str().unwrap_or("").to_string(),
                id,
            })
        })
        .collect())
}

/// Adds a Google book found in Drive to this device and pulls its rows. Returns its first tracker id.
pub async fn import_book(app: &AppHandle, sheet: &str) -> Res<String> {
    let lock = app.state::<SyncLock>();
    let _guard = lock.0.lock().await;
    let f = google::get(app, &google::url(&format!("{DRIVE}/{sheet}"), &[("fields", "name,appProperties")])).await?;
    let p = &f["appProperties"];
    let name = p["name"].as_str().or(f["name"].as_str()).unwrap_or("Imported book").to_string();
    let start = p["start"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| "2000-01-01".into());
    let end = p["end"].as_str().filter(|s| !s.is_empty()).map(String::from);
    let names: Vec<String> = tabs(app, sheet).await?.into_iter().map(|(t, _)| t).filter(|t| t != CATS_TAB && t != OVERVIEW_TAB).collect();
    if names.is_empty() {
        return Err("This spreadsheet has no tracker tabs to import.".into());
    }
    let (book_id, first) = with_db(app, |c| {
        let taken: i64 = c.query_row("SELECT COUNT(*) FROM books WHERE spreadsheet_id=?1", [sheet], |r| r.get(0)).map_err(|e| e.to_string())?;
        if taken > 0 {
            return Err("That book is already on this device.".into());
        }
        let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
        let id = db::new_id();
        tx.execute(
            "INSERT INTO books(id,name,start_date,end_date,spreadsheet_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![id, name, start, end, sheet, now()],
        )
        .map_err(|e| e.to_string())?;
        let mut first = None;
        for n in &names {
            let t = db::add_tracker_in(&tx, &id, n, &[])?;
            first.get_or_insert(t);
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok((id, first.unwrap()))
    })?;
    if let Err(e) = sync_book(app, &book_id, None).await {
        let _ = with_db(app, |c| db::delete_book(c, &book_id));
        return Err(e);
    }
    Ok(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Connection, String, String) {
        let c = db::open_memory();
        let (book, tr) = db::create_book(&c, "B", "2026-01-01", None, "Checking", &[NewCategory { name: "Rent".into(), kind: "simple".into(), subs: vec![] }]).unwrap();
        c.execute("UPDATE books SET spreadsheet_id='s1' WHERE id=?1", [&book]).unwrap();
        (c, book, tr)
    }
    fn sheet(rows: &[&[Value]]) -> Vec<Vec<Value>> {
        let mut v = vec![HEADERS.iter().map(|h| json!(h)).collect()];
        v.extend(rows.iter().map(|r| r.to_vec()));
        v
    }

    #[test]
    fn parses_tabs_by_header_name() {
        // reordered columns, serial date, currency text, row without id, blank row
        let v = vec![
            vec![json!("Expense"), json!("Date"), json!("Category"), json!("Deposit"), json!("id")],
            vec![json!(12.5), json!(46000), json!("Rent"), json!(""), json!("a")],
            vec![],
            vec![json!(""), json!("2026-03-04"), json!(""), json!("$1,200.00")],
        ];
        let rows = parse_tab("Checking", &v).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].kind.as_str(), rows[0].cents, rows[0].date.as_str(), rows[0].id.as_deref()), ("expense", 1250, "2025-12-09", Some("a")));
        assert_eq!((rows[1].kind.as_str(), rows[1].cents, rows[1].category.as_str(), rows[1].id.clone()), ("deposit", 120000, UNCATEGORIZED, None));

        let bad = vec![v[0].clone(), vec![json!(5), json!("someday")]];
        assert!(parse_tab("Checking", &bad).unwrap_err().starts_with("Row 2 of the Checking tab"));
        assert!(parse_tab("X", &[vec![json!("Date")]]).is_err());
    }

    #[test]
    fn merge_follows_last_change() {
        let (c, book, tr) = setup();
        let rent = db::tracker_view(&c, &tr, "2026-01-01", "2026-12-31").unwrap().categories[0].id.clone();
        let tx = |d: &str| db::NewTx { tracker_id: tr.clone(), category_id: rent.clone(), date: d.into(), kind: "expense".into(), amount_cents: 1000, description: String::new(), note: String::new() };
        let kept = db::add_transaction(&c, &tx("2026-02-01")).unwrap();
        let gone_in_sheet = db::add_transaction(&c, &tx("2026-02-02")).unwrap();
        let deleted_here = db::add_transaction(&c, &tx("2026-02-03")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let synced = now();
        std::thread::sleep(std::time::Duration::from_millis(5));
        db::delete_transaction(&c, &deleted_here).unwrap();
        let new_here = db::add_transaction(&c, &tx("2026-02-04")).unwrap();
        let tomb: HashSet<String> = [deleted_here.clone()].into();

        let rows = parse_tab(
            "Checking",
            &sheet(&[
                // edited in Sheets: amount 10 -> 25
                &[json!("2026-02-01"), json!("Rent"), json!(""), json!(""), json!(""), json!(25), json!(""), json!(kept)],
                // deleted here, still in sheet: stays deleted
                &[json!("2026-02-03"), json!("Rent"), json!(""), json!(""), json!(""), json!(10), json!(""), json!(deleted_here)],
                // typed by hand, new category and subcategory
                &[json!("2026-02-05"), json!("Utilities"), json!("Water"), json!("bill"), json!(""), json!(30), json!(""), json!("")],
            ]),
        )
        .unwrap();
        merge_tab(&c, &tr, &rows, Some(&synced), &tomb).unwrap();

        let local: HashMap<String, Row> = local_rows(&c, &tr).unwrap().into_iter().map(|(r, _)| (r.id.clone().unwrap(), r)).collect();
        assert_eq!(local[&kept].cents, 2500);
        assert!(!local.contains_key(&gone_in_sheet), "removed in Sheets -> removed here");
        assert!(!local.contains_key(&deleted_here), "removed here -> not pulled back");
        assert!(local.contains_key(&new_here), "added here since sync -> kept");
        let hand = local.values().find(|r| r.description == "bill").unwrap();
        assert_eq!((hand.category.as_str(), hand.sub.as_str()), ("Utilities", "Water"));
        assert_eq!(local.len(), 3);
        let dirty: bool = c.query_row("SELECT dirty FROM books WHERE id=?1", [&book], |r| r.get(0)).unwrap();
        assert!(dirty);

        // the written tab round-trips through the parser unchanged
        let back = parse_tab("Checking", &tab_values(&c, &tr).unwrap()).unwrap();
        assert_eq!(back.len(), 3);
        assert!(back.iter().all(|r| r.id.is_some()));
    }

    #[test]
    fn formulas_in_text_are_escaped() {
        assert_eq!(cell("=HYPERLINK(\"x\")"), json!("'=HYPERLINK(\"x\")"));
        assert_eq!(cell("Rent"), json!("Rent"));
        assert_eq!(quote("Bob's"), "'Bob''s'");
    }
}

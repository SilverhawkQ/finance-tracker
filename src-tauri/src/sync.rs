//! Google books: readable sheet layout, push, two-way sync, discovery and import.
//!
//! Sync = pull every tracker tab (and the starting balances on Overview), merge row by row into SQLite
//! (last change wins, judged against the book's last sync time), then write the merged result back in
//! one request. Rows are matched by the hidden `id` column; rows typed by hand in Sheets get an id on the
//! next sync. Each tracker remembers its tab's sheetId, so renaming a tracker renames its tab.

use crate::db::{self, now, NewCategory, Res};
use crate::networth;
use crate::google::{self, DRIVE, SHEETS};
use crate::with_db;
use chrono::NaiveDate;
use reqwest::Method;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tauri::{AppHandle, Manager};

const HEADERS: [&str; 7] = ["Date", "Category", "Subcategory", "Description", "Deposit", "Expense", "id"];
const WIDTH: usize = HEADERS.len();
const CATS_TAB: &str = "Categories";
const OVERVIEW_TAB: &str = "Overview";
const UNCATEGORIZED: &str = "Uncategorized";

/// Only one sync runs at a time.
#[derive(Default)]
pub struct SyncLock(tauri::async_runtime::Mutex<()>);

fn e2s<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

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
    .map_err(e2s)?
    .ok_or_else(|| "Book not found".into())
}

#[derive(Clone)]
struct Trk {
    id: String,
    name: String,
    opening: i64,
    updated_at: String,
    tab: Option<i64>,
    kind: String,
}
impl Trk {
    fn nw(&self) -> bool {
        self.kind == "networth"
    }
}

fn trackers(c: &Connection, book_id: &str) -> Res<Vec<Trk>> {
    let mut s = c
        .prepare("SELECT id,name,opening_cents,updated_at,sheet_tab,kind FROM trackers WHERE book_id=?1 ORDER BY position")
        .map_err(e2s)?;
    let rows = s
        .query_map([book_id], |r| Ok(Trk { id: r.get(0)?, name: r.get(1)?, opening: r.get(2)?, updated_at: r.get(3)?, tab: r.get(4)?, kind: r.get(5)? }))
        .map_err(e2s)?;
    rows.collect::<Result<_, _>>().map_err(e2s)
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
}

fn local_rows(c: &Connection, tracker_id: &str) -> Res<Vec<(Row, String)>> {
    let mut s = c
        .prepare(
            "SELECT t.id, t.date, COALESCE(p.name, c.name), CASE WHEN p.name IS NULL THEN '' ELSE c.name END,
                    t.description, t.kind, t.amount_cents, t.updated_at
             FROM transactions t JOIN categories c ON c.id=t.category_id LEFT JOIN categories p ON p.id=c.parent_id
             WHERE t.tracker_id=?1 ORDER BY t.date, t.updated_at",
        )
        .map_err(e2s)?;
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
                },
                r.get(7)?,
            ))
        })
        .map_err(e2s)?;
    rows.collect::<Result<_, _>>().map_err(e2s)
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
        .map_err(e2s)?;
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
        .map_err(e2s)?;
    if let Some(id) = found {
        return Ok(id);
    }
    let id = db::new_id();
    c.execute(
        "INSERT INTO categories(id,tracker_id,parent_id,name,kind,position)
         VALUES(?1,?2,?3,?4,'simple',(SELECT COALESCE(MAX(position)+1,0) FROM categories WHERE parent_id=?3))",
        params![id, tracker_id, pid, sub],
    )
    .map_err(e2s)?;
    Ok(id)
}

fn write_row(c: &Connection, tracker_id: &str, id: &str, r: &Row, insert: bool) -> Res<()> {
    let cat = ensure_category(c, tracker_id, &r.category, &r.sub, false)?;
    let sql = if insert {
        "INSERT INTO transactions(id,tracker_id,category_id,date,kind,amount_cents,description,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)"
    } else {
        "UPDATE transactions SET tracker_id=?2,category_id=?3,date=?4,kind=?5,amount_cents=?6,description=?7,updated_at=?8 WHERE id=?1"
    };
    c.execute(sql, params![id, tracker_id, cat, r.date, r.kind, r.cents, r.description, now()]).map_err(e2s)?;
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
                c.execute("DELETE FROM transactions WHERE id=?1", [id]).map_err(e2s)?;
            }
        }
    }
    Ok(())
}

fn id_taken(c: &Connection, id: &str) -> Res<bool> {
    c.query_row("SELECT COUNT(*) FROM transactions WHERE id=?1", [id], |r| r.get::<_, i64>(0)).map(|n| n > 0).map_err(e2s)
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

/// A parsed tracker tab. `current` is false when the tab still has an older column layout
/// (e.g. a Note column), so the next write re-lays it out.
#[derive(Debug)]
pub struct Tab {
    pub rows: Vec<Row>,
    pub current: bool,
}

/// Parses a tracker tab, finding columns by header name so reordered or added columns still work.
/// A Note column (older sheets) is folded into Description.
pub fn parse_tab(tab: &str, values: &[Vec<Value>]) -> Res<Tab> {
    let Some(head) = values.first() else { return Ok(Tab { rows: vec![], current: true }) };
    let head: Vec<String> = head.iter().map(|v| text(v).to_lowercase()).collect();
    let want: Vec<String> = HEADERS.iter().map(|h| h.to_lowercase()).collect();
    let current = head.iter().filter(|h| !h.is_empty()).eq(want.iter());
    let col = |name: &str| head.iter().position(|h| h == name);
    let (cd, cc, cs, cdesc, cdep, cexp, cnote, cid) =
        (col("date"), col("category"), col("subcategory"), col("description"), col("deposit"), col("expense"), col("note"), col("id"));
    if cd.is_none() || cdep.is_none() || cexp.is_none() {
        return Err(format!("The {tab} tab is missing its Date, Deposit or Expense heading in row 1. Put it back and sync again."));
    }
    let mut seen_ids = HashSet::new();
    let mut rows = Vec::new();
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
        let (desc, note) = (text(&get(cdesc)), text(&get(cnote)));
        let description = match (desc.is_empty(), note.is_empty()) {
            (_, true) => desc,
            (true, false) => note,
            (false, false) => format!("{desc} — {note}"),
        };
        // A copied row carries the original's hidden id; treat repeats as new rows.
        let id = Some(text(&get(cid))).filter(|s| !s.is_empty() && seen_ids.insert(s.clone()));
        rows.push(Row { id, date, category, sub: text(&get(cs)), description, kind: kind.into(), cents });
    }
    Ok(Tab { rows, current })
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

/// Starting balances from the Overview tab's tracker table, by tracker name.
fn parse_openings(values: &[Vec<Value>]) -> HashMap<String, i64> {
    let Some(h) = values.iter().position(|r| r.first().map(|v| text(v).eq_ignore_ascii_case("tracker")).unwrap_or(false)) else {
        return HashMap::new();
    };
    let Some(col) = values[h].iter().position(|v| text(v).eq_ignore_ascii_case("starting balance")) else {
        return HashMap::new();
    };
    values[h + 1..]
        .iter()
        .take_while(|r| r.first().is_some_and(|v| !text(v).is_empty()))
        .filter_map(|r| Some((text(&r[0]).to_lowercase(), money_cell(r.get(col).unwrap_or(&Value::Null)).ok()?.unwrap_or(0))))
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

/// Pads to at least `rows` rows and `width` columns with blanks, so stale cells get cleared.
fn pad(mut v: Vec<Vec<Value>>, width: usize, rows: usize) -> Vec<Vec<Value>> {
    while v.len() < rows {
        v.push(vec![]);
    }
    for r in &mut v {
        r.resize(width.max(r.len()), json!(""));
    }
    v
}

fn tab_values(c: &Connection, tracker_id: &str) -> Res<Vec<Vec<Value>>> {
    let mut out = vec![HEADERS.iter().map(|h| json!(h)).collect::<Vec<_>>()];
    for (r, _) in local_rows(c, tracker_id)? {
        let amount = json!(r.cents as f64 / 100.0);
        let (dep, exp) = if r.kind == "deposit" { (amount, json!("")) } else { (json!(""), amount) };
        out.push(vec![json!(r.date), cell(&r.category), cell(&r.sub), cell(&r.description), dep, exp, json!(r.id.unwrap())]);
    }
    Ok(out)
}

fn cats_values(c: &Connection, trks: &[Trk]) -> Res<Vec<Vec<Value>>> {
    let mut out = vec![vec![json!("Tracker"), json!("Category"), json!("Subcategory"), json!("Itemized")]];
    for t in trks {
        let mut s = c
            .prepare(
                "SELECT p.name, COALESCE(s.name,''), p.kind FROM categories p LEFT JOIN categories s ON s.parent_id=p.id
                 WHERE p.tracker_id=?1 AND p.parent_id IS NULL ORDER BY p.position, s.position",
            )
            .map_err(e2s)?;
        let rows = s
            .query_map([&t.id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .map_err(e2s)?;
        for row in rows {
            let (cat, sub, kind) = row.map_err(e2s)?;
            out.push(vec![cell(&t.name), cell(&cat), cell(&sub), json!(if kind == "itemized" { "Yes" } else { "" })]);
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

const CHART_ROWS: usize = 18; // rows kept free on Overview for each net-worth chart
const PIVOT_BLOCK: usize = 40; // ponytail: fixed rows per tracker pivot; a tracker with 35+ categories would overlap the next block

/// Overview tab: starting balances (editable) plus formulas, so totals stay right when rows are edited in Sheets.
fn overview_data(b: &BookInfo, trks: &[Trk]) -> Vec<Value> {
    let nw_count = trks.iter().filter(|t| t.nw()).count();
    let mut data = vec![json!({"range": "'Overview'!A1", "values": [
        [b.name], [timeframe(b)], [""],
        ["Tracker", "Starting balance", "Deposits", "Expenses", "Net", "Balance"]]})];
    for (i, t) in trks.iter().enumerate() {
        let r = 5 + i;
        let q = quote(&t.name);
        if t.nw() {
            // latest net worth = last filled cell of the tab's helper column
            data.push(json!({"range": format!("'Overview'!A{r}"), "values": [[
                cell(&t.name), "", "", "", "", format!("=IFERROR(LOOKUP(2,1/({q}!Q2:Q<>\"\"),{q}!Q2:Q),0)"), "Net worth"]]}));
            continue;
        }
        data.push(json!({"range": format!("'Overview'!A{r}"), "values": [[
            cell(&t.name), (t.opening as f64 / 100.0),
            format!("=SUM({q}!E2:E)"), format!("=SUM({q}!F2:F)"), format!("=C{r}-D{r}"), format!("=B{r}+C{r}-D{r}")]]}));
    }
    let mut row = 6 + trks.len() + 1 + CHART_ROWS * nw_count;
    for t in trks.iter().filter(|t| !t.nw()) {
        let q = quote(&t.name);
        let formula = format!(
            "=IFERROR(QUERY({{{q}!B2:B, ARRAYFORMULA(TEXT({q}!A2:A, \"yyyy-mm\")), {q}!F2:F}}, \"select Col1, sum(Col3) where Col3 is not null group by Col1 pivot Col2 label Col1 'Category'\", 0), \"No spending yet\")"
        );
        data.push(json!({"range": format!("'Overview'!A{row}"), "values": [[format!("Spending by category and month: {}", t.name)], [formula]]}));
        row += PIVOT_BLOCK;
    }
    data
}

fn currency_symbol(c: &Connection) -> Res<&'static str> {
    let cur: Option<String> = c.query_row("SELECT value FROM settings WHERE key='currency'", [], |r| r.get(0)).optional().map_err(e2s)?;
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

// ---------- sheet formatting (applied when a tab is created or re-laid out) ----------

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

fn money_pattern(sym: &str) -> String {
    if sym == "¥" { format!("\"{sym}\"#,##0") } else { format!("\"{sym}\"#,##0.00") }
}

fn tracker_format(sid: i64, sym: &str, with_banding: bool) -> Vec<Value> {
    let cols = |a: i64, b: i64| json!({"sheetId": sid, "startRowIndex": 1, "startColumnIndex": a, "endColumnIndex": b});
    let dims = |a: usize, b: usize| json!({"sheetId": sid, "dimension": "COLUMNS", "startIndex": a, "endIndex": b});
    let mut v = header_format(sid);
    v.push(json!({"repeatCell": {"range": cols(0, 1), "cell": {"userEnteredFormat": {"numberFormat": {"type": "DATE", "pattern": "mmm d, yyyy"}}}, "fields": "userEnteredFormat.numberFormat"}}));
    v.push(json!({"repeatCell": {"range": cols(4, 6), "cell": {"userEnteredFormat": {"numberFormat": {"type": "CURRENCY", "pattern": money_pattern(sym)}}}, "fields": "userEnteredFormat.numberFormat"}}));
    v.push(json!({"repeatCell": {"range": cols(4, 5), "cell": {"userEnteredFormat": {"textFormat": {"foregroundColor": rgb(0.1, 0.5, 0.25)}}}, "fields": "userEnteredFormat.textFormat.foregroundColor"}}));
    v.push(json!({"repeatCell": {"range": cols(5, 6), "cell": {"userEnteredFormat": {"textFormat": {"foregroundColor": rgb(0.7, 0.2, 0.15)}}}, "fields": "userEnteredFormat.textFormat.foregroundColor"}}));
    // the id column is the last one; anything after it (older layouts) is shown again
    v.push(json!({"updateDimensionProperties": {"range": dims(WIDTH - 1, WIDTH), "properties": {"hiddenByUser": true}, "fields": "hiddenByUser"}}));
    v.push(json!({"updateDimensionProperties": {"range": dims(WIDTH, WIDTH + 1), "properties": {"hiddenByUser": false}, "fields": "hiddenByUser"}}));
    for (i, w) in [110, 140, 140, 320, 110, 110].iter().enumerate() {
        v.push(json!({"updateDimensionProperties": {"range": dims(i, i + 1), "properties": {"pixelSize": w}, "fields": "pixelSize"}}));
    }
    for (c, src) in [(1, "=Categories!B2:B"), (2, "=Categories!C2:C")] {
        v.push(json!({"setDataValidation": {"range": cols(c, c + 1), "rule": {"condition": {"type": "ONE_OF_RANGE", "values": [{"userEnteredValue": src}]}, "strict": false, "showCustomUi": true}}}));
    }
    if with_banding {
        v.push(json!({"addConditionalFormatRule": {"index": 0, "rule": {"ranges": [cols(0, WIDTH as i64 - 1)],
            "booleanRule": {"condition": {"type": "CUSTOM_FORMULA", "values": [{"userEnteredValue": "=ISEVEN(ROW())"}]}, "format": {"backgroundColor": rgb(0.97, 0.97, 0.98)}}}}}));
    }
    v
}

fn overview_format(sid: i64, sym: &str) -> Vec<Value> {
    vec![
        json!({"repeatCell": {"range": {"sheetId": sid, "startRowIndex": 0, "endRowIndex": 1}, "cell": {"userEnteredFormat": {"textFormat": {"bold": true, "fontSize": 14}}}, "fields": "userEnteredFormat.textFormat"}}),
        json!({"repeatCell": {"range": {"sheetId": sid, "startRowIndex": 3, "endRowIndex": 4}, "cell": {"userEnteredFormat": {"textFormat": {"bold": true}}}, "fields": "userEnteredFormat.textFormat"}}),
        json!({"repeatCell": {"range": {"sheetId": sid, "startRowIndex": 4, "startColumnIndex": 1, "endColumnIndex": 26},
            "cell": {"userEnteredFormat": {"numberFormat": {"type": "CURRENCY", "pattern": money_pattern(sym)}}}, "fields": "userEnteredFormat.numberFormat"}}),
        json!({"updateDimensionProperties": {"range": {"sheetId": sid, "dimension": "COLUMNS", "startIndex": 0, "endIndex": 1}, "properties": {"pixelSize": 220}, "fields": "pixelSize"}}),
    ]
}

// ---------- net-worth tabs ----------
// Laid out like a hand-made sheet: per year, a header row (year + January..December), an ASSETS block with
// TOTAL ASSETS, a LIABILITIES block with TOTAL LIABILITIES, then NET WORTH. Column N (hidden) holds account
// ids so renames keep their row. Columns P:Q list Month / Net worth for the Overview chart.

const MONTH_NAMES: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const NW_WIDTH: usize = 17;

#[derive(Debug, Clone)]
pub struct NwRow {
    pub id: Option<String>,
    pub name: String,
    pub side: String,
    pub values: HashMap<String, i64>, // "YYYY-MM" -> cents
}

fn looks_networth(values: &[Vec<Value>]) -> bool {
    values.first().and_then(|r| r.get(1)).is_some_and(|v| text(v).eq_ignore_ascii_case("january"))
}

pub fn parse_networth(tab: &str, values: &[Vec<Value>]) -> Res<Vec<NwRow>> {
    let mut rows: Vec<NwRow> = Vec::new();
    let (mut year, mut side) = (None::<i64>, "asset");
    for r in values {
        let a = r.first().map(text).unwrap_or_default();
        if r.get(1).is_some_and(|v| text(v).eq_ignore_ascii_case("january")) {
            year = a.parse::<f64>().ok().map(|y| y as i64);
            side = "asset";
            continue;
        }
        let Some(y) = year else { continue };
        let up = a.to_uppercase();
        if a.is_empty() || up.starts_with("TOTAL") || up == "NET WORTH" {
            continue;
        }
        if up == "ASSETS" || up == "LIABILITIES" {
            side = if up == "ASSETS" { "asset" } else { "liability" };
            continue;
        }
        let mut vals = HashMap::new();
        for m in 1..=12usize {
            match money_cell(r.get(m).unwrap_or(&Value::Null)) {
                Ok(Some(c)) => {
                    vals.insert(format!("{y:04}-{m:02}"), c);
                }
                Ok(None) => {}
                Err(_) => return Err(format!("In the {tab} tab, {a}'s {} {y} value isn't a number. Fix it in Google Sheets, then sync again.", MONTH_NAMES[m - 1])),
            }
        }
        let id = r.get(13).map(text).filter(|s| !s.is_empty());
        // the same account appears once per year block
        match rows.iter_mut().find(|x| (id.is_some() && x.id == id) || (x.name.eq_ignore_ascii_case(&a) && x.side == side)) {
            Some(x) => x.values.extend(vals),
            None => rows.push(NwRow { id, name: a, side: side.into(), values: vals }),
        }
    }
    Ok(rows)
}

/// Merges a net-worth tab into SQLite, per account and month. A sheet value counts as entered when it differs
/// from the month before (otherwise it is just the carried-over value). Local changes since the last sync win.
fn merge_networth(c: &Connection, tracker_id: &str, rows: &[NwRow], months: &[String], synced_at: Option<&str>, deleted_here: &HashSet<String>) -> Res<()> {
    let local = networth::accounts(c, tracker_id)?;
    for row in rows {
        if row.id.as_ref().is_some_and(|id| deleted_here.contains(id)) {
            continue;
        }
        let id = match row.id.as_ref().filter(|id| local.iter().any(|a| &a.id == *id)) {
            Some(id) => id.clone(),
            None => match local.iter().find(|a| a.name.eq_ignore_ascii_case(&row.name)) {
                Some(a) => a.id.clone(),
                None => networth::add_account(c, tracker_id, &row.name, &row.side)?,
            },
        };
        let mut entered = HashMap::new();
        let mut prev = None;
        for m in months {
            if let Some(&v) = row.values.get(m) {
                if prev != Some(v) {
                    entered.insert(m.clone(), v);
                }
                prev = Some(v);
            }
        }
        let stored = networth::stored(c, &id)?;
        for m in months {
            let here = stored.get(m);
            if here.is_some_and(|(_, u)| synced_at.is_none_or(|s| u.as_str() > s)) {
                continue; // changed on this device since the last sync
            }
            match entered.get(m) {
                Some(&v) if here.map(|h| h.0) != Some(Some(v)) => {
                    c.execute(
                        "INSERT INTO balances(account_id,month,cents,updated_at) VALUES(?1,?2,?3,?4)
                         ON CONFLICT(account_id,month) DO UPDATE SET cents=excluded.cents, updated_at=excluded.updated_at",
                        params![id, m, v, now()],
                    )
                    .map_err(e2s)?;
                }
                None if here.is_some() => {
                    c.execute("DELETE FROM balances WHERE account_id=?1 AND month=?2", params![id, m]).map_err(e2s)?;
                }
                _ => {}
            }
        }
    }
    Ok(())
}

/// Where things landed in a written net-worth tab, for formatting.
#[derive(Default)]
struct NwLayout {
    headers: Vec<usize>,
    sections: Vec<usize>,
    totals: Vec<usize>,
    nets: Vec<usize>,
    carried: Vec<(usize, usize)>, // (row, column) of carried-over values
    months: usize,                // rows in the P:Q helper (excluding its header)
}

fn col_letter(i: usize) -> char {
    (b'A' + i as u8) as char
}

fn nw_values(c: &Connection, t: &Trk) -> Res<(Vec<Vec<Value>>, NwLayout)> {
    let v = networth::view(c, &t.id)?;
    let mut years: Vec<String> = v.months.iter().map(|m| m[..4].to_string()).collect();
    years.dedup();
    let mut rows: Vec<Vec<Value>> = Vec::new();
    let mut lay = NwLayout::default();
    let mut net_refs = Vec::new();
    for y in &years {
        lay.headers.push(rows.len());
        let mut head = vec![json!(y.parse::<i64>().unwrap_or(0))];
        head.extend(MONTH_NAMES.iter().map(|m| json!(m)));
        head.push(json!("id"));
        rows.push(head);
        let col_month = |m: usize| format!("{y}-{m:02}");
        let idx = |m: usize| v.months.iter().position(|x| *x == col_month(m));
        let mut total_rows = Vec::new();
        for (side, label, total) in [("asset", "ASSETS", "TOTAL ASSETS"), ("liability", "LIABILITIES", "TOTAL LIABILITIES")] {
            lay.sections.push(rows.len());
            rows.push(vec![json!(label)]);
            let first = rows.len();
            for (ai, a) in v.accounts.iter().enumerate().filter(|(_, a)| a.side == side) {
                let mut row = vec![cell(&a.name)];
                for m in 1..=12 {
                    match idx(m).map(|mi| v.cells[ai][mi]) {
                        Some(networth::Cell { cents: Some(x), explicit }) => {
                            if !explicit {
                                lay.carried.push((rows.len(), m));
                            }
                            row.push(json!(x as f64 / 100.0));
                        }
                        _ => row.push(json!("")),
                    }
                }
                row.push(json!(a.id));
                rows.push(row);
            }
            let last = rows.len();
            lay.totals.push(last);
            total_rows.push(last);
            let mut row = vec![json!(total)];
            for m in 1..=12 {
                let col = col_letter(m);
                row.push(match idx(m) {
                    Some(_) if last > first => json!(format!("=SUM({col}{}:{col}{})", first + 1, last)),
                    Some(_) => json!(0),
                    None => json!(""),
                });
            }
            rows.push(row);
            rows.push(vec![]);
        }
        let nr = rows.len();
        lay.nets.push(nr);
        let mut row = vec![json!("NET WORTH")];
        for m in 1..=12 {
            let col = col_letter(m);
            if idx(m).is_some() {
                row.push(json!(format!("={col}{}-{col}{}", total_rows[0] + 1, total_rows[1] + 1)));
                net_refs.push((format!("{} {y}", &MONTH_NAMES[m - 1][..3]), format!("{col}{}", nr + 1)));
            } else {
                row.push(json!(""));
            }
        }
        rows.push(row);
        rows.push(vec![]);
        rows.push(vec![]);
    }
    // helper table for the chart: P = month, Q = net worth (formulas, so edits in Sheets update the chart)
    let need = net_refs.len() + 1;
    while rows.len() < need {
        rows.push(vec![]);
    }
    for r in rows.iter_mut() {
        r.resize(NW_WIDTH, json!(""));
    }
    rows[0][15] = json!("Month");
    rows[0][16] = json!("Net worth");
    for (i, (label, a1)) in net_refs.iter().enumerate() {
        rows[i + 1][15] = json!(label);
        rows[i + 1][16] = json!(format!("={a1}"));
    }
    lay.months = net_refs.len();
    Ok((rows, lay))
}

/// Re-applies the net-worth tab's formatting (its rows move as accounts and years are added).
fn nw_format(sid: i64, lay: &NwLayout, height: usize, sym: &str) -> Vec<Value> {
    let range = |r0: usize, r1: usize, c0: usize, c1: usize| json!({"sheetId": sid, "startRowIndex": r0, "endRowIndex": r1, "startColumnIndex": c0, "endColumnIndex": c1});
    let fmt = |rg: Value, f: Value, fields: &str| json!({"repeatCell": {"range": rg, "cell": {"userEnteredFormat": f}, "fields": fields}});
    let dims = |a: usize, b: usize, px: i64| json!({"updateDimensionProperties": {"range": {"sheetId": sid, "dimension": "COLUMNS", "startIndex": a, "endIndex": b}, "properties": {"pixelSize": px}, "fields": "pixelSize"}});
    let mut v = vec![
        fmt(range(0, height, 0, NW_WIDTH), json!({}), "userEnteredFormat"),
        fmt(range(0, height, 1, 13), json!({"numberFormat": {"type": "CURRENCY", "pattern": money_pattern(sym)}}), "userEnteredFormat.numberFormat"),
        fmt(range(1, height, 16, 17), json!({"numberFormat": {"type": "CURRENCY", "pattern": money_pattern(sym)}}), "userEnteredFormat.numberFormat"),
        fmt(range(0, 1, 15, 17), json!({"textFormat": {"bold": true}}), "userEnteredFormat.textFormat"),
        json!({"updateSheetProperties": {"properties": {"sheetId": sid, "gridProperties": {"frozenColumnCount": 1}}, "fields": "gridProperties.frozenColumnCount"}}),
        json!({"updateDimensionProperties": {"range": {"sheetId": sid, "dimension": "COLUMNS", "startIndex": 13, "endIndex": 14}, "properties": {"hiddenByUser": true}, "fields": "hiddenByUser"}}),
        dims(0, 1, 170),
        dims(1, 13, 110),
        dims(15, 16, 100),
        dims(16, 17, 120),
    ];
    for &r in &lay.headers {
        v.push(fmt(range(r, r + 1, 0, 13), json!({"textFormat": {"bold": true}, "horizontalAlignment": "CENTER", "backgroundColor": rgb(0.93, 0.94, 0.96)}), "userEnteredFormat(textFormat,horizontalAlignment,backgroundColor)"));
    }
    for &r in &lay.sections {
        v.push(fmt(range(r, r + 1, 0, 1), json!({"textFormat": {"bold": true, "foregroundColor": rgb(1.0, 1.0, 1.0)}, "backgroundColor": rgb(0.55, 0.56, 0.6)}), "userEnteredFormat(textFormat,backgroundColor)"));
    }
    for &r in &lay.totals {
        v.push(fmt(range(r, r + 1, 0, 13), json!({"textFormat": {"bold": true}, "backgroundColor": rgb(0.84, 0.85, 0.87)}), "userEnteredFormat(textFormat,backgroundColor)"));
    }
    for &r in &lay.nets {
        v.push(fmt(range(r, r + 1, 0, 13), json!({"textFormat": {"bold": true}, "backgroundColor": rgb(0.74, 0.75, 0.78)}), "userEnteredFormat(textFormat,backgroundColor)"));
    }
    for &(r, c) in &lay.carried {
        v.push(fmt(range(r, r + 1, c, c + 1), json!({"textFormat": {"foregroundColor": rgb(0.6, 0.6, 0.62), "italic": true}}), "userEnteredFormat.textFormat"));
    }
    v
}

fn nw_chart_spec(t: &Trk, tab_sid: i64, months: usize) -> Value {
    let src = |c: usize| json!({"sources": [{"sheetId": tab_sid, "startRowIndex": 0, "endRowIndex": months + 1, "startColumnIndex": c, "endColumnIndex": c + 1}]});
    json!({
        "title": format!("Net worth: {}", t.name),
        "basicChart": {
            "chartType": "LINE", "legendPosition": "NO_LEGEND", "headerCount": 1,
            "axis": [{"position": "BOTTOM_AXIS"}, {"position": "LEFT_AXIS"}],
            "domains": [{"domain": {"sourceRange": src(15)}}],
            "series": [{"series": {"sourceRange": src(16)}, "targetAxis": "LEFT_AXIS", "color": {"red": 0.26, "green": 0.52, "blue": 0.96}}]
        }
    })
}

// ---------- Google calls ----------

async fn tabs(app: &AppHandle, sheet: &str) -> Res<Vec<(String, i64)>> {
    Ok(tabs_and_charts(app, sheet).await?.0)
}

/// Tabs as (title, sheetId), and every chart as (chartId, title).
async fn tabs_and_charts(app: &AppHandle, sheet: &str) -> Res<(Vec<(String, i64)>, Vec<(i64, String)>)> {
    let v = google::get(app, &google::url(&format!("{SHEETS}/{sheet}"), &[("fields", "sheets(properties(sheetId,title),charts(chartId,spec(title)))")])).await?;
    let sheets = v["sheets"].as_array().cloned().unwrap_or_default();
    let tabs = sheets.iter().filter_map(|s| Some((s["properties"]["title"].as_str()?.to_string(), s["properties"]["sheetId"].as_i64()?))).collect();
    let charts = sheets
        .iter()
        .flat_map(|s| s["charts"].as_array().cloned().unwrap_or_default())
        .filter_map(|c| Some((c["chartId"].as_i64()?, c["spec"]["title"].as_str().unwrap_or("").to_string())))
        .collect();
    Ok((tabs, charts))
}

fn new_sheet_id() -> i64 {
    (uuid::Uuid::new_v4().as_u128() % 2_000_000_000) as i64 + 1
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
                let _ = with_db(app, |c| c.execute("UPDATE books SET dirty=1 WHERE id=?1", [book_id]).map(|_| ()).map_err(e2s));
            }
            Err(e)
        }
    }
}

async fn sync_inner(app: &AppHandle, book_id: &str, sheet: &str, fresh: bool) -> Res<()> {
    let (info, trks, sym, gone_tabs) = with_db(app, |c| {
        let mut s = c.prepare("SELECT sheet_tab FROM deleted_tab WHERE book_id=?1").map_err(e2s)?;
        let gone: Vec<i64> = s.query_map([book_id], |r| r.get(0)).map_err(e2s)?.collect::<Result<_, _>>().map_err(e2s)?;
        Ok((book_info(c, book_id)?, trackers(c, book_id)?, currency_symbol(c)?, gone))
    })?;
    let (existing, charts) = tabs_and_charts(app, sheet).await?;
    let has = |t: &str| existing.iter().any(|(n, _)| n == t);

    // Which existing tab belongs to each tracker: by remembered sheetId, else by name.
    let mut claimed = HashSet::new();
    let mut found: HashMap<String, (String, i64)> = HashMap::new(); // tracker id -> (current title, sheetId)
    for t in &trks {
        let hit = t
            .tab
            .and_then(|sid| existing.iter().find(|(_, s)| *s == sid))
            .or_else(|| existing.iter().find(|(n, s)| n == &t.name && !gone_tabs.contains(s) && !claimed.contains(s)));
        if let Some((title, sid)) = hit {
            claimed.insert(*sid);
            found.insert(t.id.clone(), (title.clone(), *sid));
        }
    }

    // 1. pull
    let mut pull: Vec<String> = trks.iter().filter_map(|t| found.get(&t.id).map(|(title, _)| title.clone())).collect();
    for extra in [CATS_TAB, OVERVIEW_TAB] {
        if has(extra) {
            pull.push(extra.into());
        }
    }
    let mut pulled: HashMap<String, Vec<Vec<Value>>> = HashMap::new();
    if !fresh && !pull.is_empty() {
        let mut params: Vec<(&str, String)> = pull.iter().map(|t| ("ranges", format!("{}!A1:Z", quote(t)))).collect();
        params.push(("valueRenderOption", "UNFORMATTED_VALUE".into()));
        params.push(("dateTimeRenderOption", "SERIAL_NUMBER".into()));
        let p: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let v = google::get(app, &google::url(&format!("{SHEETS}/{sheet}/values:batchGet"), &p)).await?;
        for (t, vr) in pull.iter().zip(v["valueRanges"].as_array().cloned().unwrap_or_default()) {
            pulled.insert(t.clone(), serde_json::from_value(vr["values"].clone()).unwrap_or_default());
        }
    }
    let mut parsed: HashMap<String, Tab> = HashMap::new(); // transaction tabs, by tracker id
    let mut nw_parsed: HashMap<String, Vec<NwRow>> = HashMap::new(); // net-worth tabs, by tracker id
    let mut became_nw = Vec::new(); // trackers imported as "tx" whose tab turns out to be a net-worth table
    for t in &trks {
        if let Some(v) = found.get(&t.id).and_then(|(title, _)| pulled.get(title)) {
            if t.nw() || (info.synced_at.is_none() && looks_networth(v)) {
                nw_parsed.insert(t.id.clone(), parse_networth(&t.name, v)?);
                if !t.nw() {
                    became_nw.push(t.id.clone());
                }
            } else {
                parsed.insert(t.id.clone(), parse_tab(&t.name, v)?);
            }
        }
    }
    let cats = pulled.get(CATS_TAB).map(|v| parse_cats(v)).unwrap_or_default();
    let openings = pulled.get(OVERVIEW_TAB).map(|v| parse_openings(v)).unwrap_or_default();

    // 2. shape the spreadsheet: drop removed trackers' tabs, add missing tabs, rename, re-lay out old ones
    let mut req = Vec::new();
    for (_, sid) in existing.iter().filter(|(_, s)| gone_tabs.contains(s) && !claimed.contains(s)) {
        req.push(json!({"deleteSheet": {"sheetId": sid}}));
    }
    // Categories must exist before tracker tabs, whose dropdowns point at it.
    if !has(CATS_TAB) {
        let sid = new_sheet_id();
        req.push(json!({"addSheet": {"properties": {"sheetId": sid, "title": CATS_TAB}}}));
        req.extend(header_format(sid));
    }
    let overview_sid = match existing.iter().find(|(n, _)| n == OVERVIEW_TAB) {
        Some((_, sid)) => *sid,
        None => {
            let sid = new_sheet_id();
            req.push(json!({"addSheet": {"properties": {"sheetId": sid, "title": OVERVIEW_TAB}}}));
            req.extend(overview_format(sid, sym));
            sid
        }
    };
    let mut tab_ids: Vec<(String, i64)> = Vec::new(); // tracker id -> sheetId, saved after success
    for (i, t) in trks.iter().enumerate() {
        match found.get(&t.id) {
            Some((title, sid)) => {
                if title != &t.name {
                    req.push(json!({"updateSheetProperties": {"properties": {"sheetId": sid, "title": t.name}, "fields": "title"}}));
                }
                if parsed.get(&t.id).is_some_and(|p| !p.current) {
                    req.extend(tracker_format(*sid, sym, false));
                }
                tab_ids.push((t.id.clone(), *sid));
            }
            None => {
                let sid = new_sheet_id();
                req.push(json!({"addSheet": {"properties": {"sheetId": sid, "title": t.name, "index": i}}}));
                if !t.nw() {
                    req.extend(tracker_format(sid, sym, true)); // net-worth tabs are formatted on every write
                }
                tab_ids.push((t.id.clone(), sid));
            }
        }
    }
    if fresh {
        for (t, sid) in &existing {
            if t == "Sheet1" && !trks.iter().any(|k| &k.name == t) {
                req.push(json!({"deleteSheet": {"sheetId": sid}}));
            }
        }
    }

    // 3. merge into SQLite and build what to write back, in one local transaction
    let (stamp, deleted, data, book) = with_db(app, |c| {
        let tx = c.unchecked_transaction().map_err(e2s)?;
        let deleted_here: HashSet<String> = {
            let mut s = tx.prepare("SELECT id FROM deleted_tx WHERE book_id=?1").map_err(e2s)?;
            let r = s.query_map([book_id], |r| r.get(0)).map_err(e2s)?;
            r.collect::<Result<_, _>>().map_err(e2s)?
        };
        let synced_at = if fresh { None } else { info.synced_at.as_deref() };
        for id in &became_nw {
            tx.execute("UPDATE trackers SET kind='networth' WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM transactions WHERE tracker_id=?1)", [id]).map_err(e2s)?;
        }
        let deleted_accounts: HashSet<String> = {
            let mut s = tx.prepare("SELECT id FROM deleted_account WHERE book_id=?1").map_err(e2s)?;
            let r = s.query_map([book_id], |r| r.get(0)).map_err(e2s)?;
            r.collect::<Result<_, _>>().map_err(e2s)?
        };
        let nw_months = networth::months(&info.start, info.end.as_deref());
        for (tid, rows) in &nw_parsed {
            merge_networth(&tx, tid, rows, &nw_months, synced_at, &deleted_accounts)?;
        }
        for (tname, cat, sub, itemized) in &cats {
            // Categories rows name the tracker as it was last written, i.e. its current tab title
            let owner = trks.iter().find(|t| found.get(&t.id).map_or(&t.name, |(title, _)| title).eq_ignore_ascii_case(tname));
            if let Some(t) = owner {
                ensure_category(&tx, &t.id, cat, sub, *itemized)?;
            }
        }
        for t in &trks {
            if let Some(p) = parsed.get(&t.id) {
                merge_tab(&tx, &t.id, &p.rows, synced_at, &deleted_here)?;
            }
            // starting balance: Overview wins unless it was changed here since the last sync
            let key = found.get(&t.id).map_or(&t.name, |(title, _)| title).to_lowercase();
            if let Some(&sheet_open) = openings.get(&key) {
                let changed_here = match synced_at {
                    Some(s) => t.updated_at.as_str() > s,
                    None => t.opening != 0,
                };
                if !changed_here && sheet_open != t.opening {
                    tx.execute("UPDATE trackers SET opening_cents=?2, updated_at=?3 WHERE id=?1", params![t.id, sheet_open, now()]).map_err(e2s)?;
                }
            }
        }
        let stamp = now();
        let book = book_info(&tx, book_id)?;
        let trks_now = trackers(&tx, book_id)?;
        let mut data = Vec::new();
        let mut nw_layouts = Vec::new(); // (tracker, layout, rows written)
        for t in &trks_now {
            let old = found.get(&t.id).and_then(|(title, _)| pulled.get(title));
            let (rows, width) = old.map_or((0, 0), |v| (v.len(), v.iter().map(Vec::len).max().unwrap_or(0)));
            if t.nw() {
                let (values, lay) = nw_values(&tx, t)?;
                let values = pad(values, NW_WIDTH.max(width), rows);
                nw_layouts.push((t.clone(), lay, values.len()));
                data.push(json!({"range": format!("{}!A1", quote(&t.name)), "values": values}));
            } else {
                data.push(json!({"range": format!("{}!A1", quote(&t.name)), "values": pad(tab_values(&tx, &t.id)?, WIDTH.max(width), rows)}));
            }
        }
        let old = pulled.get(CATS_TAB).map_or(0, |v| v.len());
        data.push(json!({"range": "'Categories'!A1", "values": pad(cats_values(&tx, &trks_now)?, 4, old)}));
        data.extend(overview_data(&book, &trks_now));
        let deleted: Vec<String> = {
            let mut s = tx.prepare("SELECT id FROM deleted_tx WHERE book_id=?1").map_err(e2s)?;
            let r = s.query_map([book_id], |r| r.get(0)).map_err(e2s)?;
            r.collect::<Result<_, _>>().map_err(e2s)?
        };
        tx.execute("UPDATE books SET dirty=0 WHERE id=?1", [book_id]).map_err(e2s)?;
        tx.commit().map_err(e2s)?;
        Ok((stamp, deleted, (data, nw_layouts, trks_now.len()), book))
    })?;
    let (data, nw_layouts, tracker_count) = data;

    // 4. write back. Tabs are overwritten (padded with blanks) in a single request rather than cleared
    // first, so a failure can never leave an empty tab that the next sync would read as "everything deleted".
    // ponytail: rows typed in Sheets during the few seconds between pull and write are overwritten.
    if !req.is_empty() {
        google::post(app, &format!("{SHEETS}/{sheet}:batchUpdate"), json!({"requests": req})).await?;
    }
    google::post(app, &format!("{SHEETS}/{sheet}/values:batchClear"), json!({"ranges": ["'Overview'!A1:Z"]})).await?;
    google::post(app, &format!("{SHEETS}/{sheet}/values:batchUpdate"), json!({"valueInputOption": "USER_ENTERED", "data": data})).await?;

    // net-worth tabs: formatting (rows move as accounts and years are added) and one Overview chart each
    let mut fmt_req = Vec::new();
    let mut wanted = HashSet::new();
    for (i, (t, lay, height)) in nw_layouts.iter().enumerate() {
        let Some(&(_, sid)) = tab_ids.iter().find(|(id, _)| id == &t.id) else { continue };
        fmt_req.extend(nw_format(sid, lay, *height, sym));
        let spec = nw_chart_spec(t, sid, lay.months);
        let title = spec["title"].as_str().unwrap_or_default().to_string();
        let position = json!({"overlayPosition": {"anchorCell": {"sheetId": overview_sid, "rowIndex": 6 + tracker_count + CHART_ROWS * i, "columnIndex": 0}, "widthPixels": 720, "heightPixels": 320}});
        match charts.iter().find(|(_, ct)| *ct == title) {
            Some((chart_id, _)) => {
                fmt_req.push(json!({"updateChartSpec": {"chartId": chart_id, "spec": spec}}));
                fmt_req.push(json!({"updateEmbeddedObjectPosition": {"objectId": chart_id, "newPosition": position, "fields": "anchorCell,widthPixels,heightPixels"}}));
            }
            None => fmt_req.push(json!({"addChart": {"chart": {"spec": spec, "position": position}}})),
        }
        wanted.insert(title);
    }
    for (chart_id, ct) in &charts {
        if ct.starts_with("Net worth: ") && !wanted.contains(ct) {
            fmt_req.push(json!({"deleteEmbeddedObject": {"objectId": chart_id}}));
        }
    }
    if !fmt_req.is_empty() {
        google::post(app, &format!("{SHEETS}/{sheet}:batchUpdate"), json!({"requests": fmt_req})).await?;
    }
    google::call(
        app,
        Method::PATCH,
        &format!("{DRIVE}/{sheet}"),
        Some(json!({"name": title(&book), "appProperties": {"app": "fintrack", "name": book.name, "start": book.start, "end": book.end.clone().unwrap_or_default()}})),
    )
    .await?;

    // 5. record success
    with_db(app, |c| {
        c.execute("UPDATE books SET spreadsheet_id=?2, synced_at=?3 WHERE id=?1", params![book_id, sheet, stamp]).map_err(e2s)?;
        for (tid, sid) in &tab_ids {
            c.execute("UPDATE trackers SET sheet_tab=?2 WHERE id=?1", params![tid, sid]).map_err(e2s)?;
        }
        c.execute("DELETE FROM deleted_account WHERE book_id=?1", [book_id]).map_err(e2s)?;
        for sid in &gone_tabs {
            c.execute("DELETE FROM deleted_tab WHERE book_id=?1 AND sheet_tab=?2", params![book_id, sid]).map_err(e2s)?;
        }
        for id in &deleted {
            c.execute("DELETE FROM deleted_tx WHERE id=?1 AND deleted_at<=?2", params![id, stamp]).map_err(e2s)?;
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
            .map_err(e2s)?;
        let r = s.query_map([all], |r| Ok((r.get(0)?, r.get(1)?))).map_err(e2s)?;
        r.collect::<Result<_, _>>().map_err(e2s)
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
        let mut s = c.prepare("SELECT spreadsheet_id FROM books WHERE spreadsheet_id IS NOT NULL").map_err(e2s)?;
        let r = s.query_map([], |r| r.get(0)).map_err(e2s)?;
        r.collect::<Result<_, _>>().map_err(e2s)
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
        let taken: i64 = c.query_row("SELECT COUNT(*) FROM books WHERE spreadsheet_id=?1", [sheet], |r| r.get(0)).map_err(e2s)?;
        if taken > 0 {
            return Err("That book is already on this device.".into());
        }
        let tx = c.unchecked_transaction().map_err(e2s)?;
        let id = db::new_id();
        tx.execute(
            "INSERT INTO books(id,name,start_date,end_date,spreadsheet_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![id, name, start, end, sheet, now()],
        )
        .map_err(e2s)?;
        let mut first = None;
        for n in &names {
            let t = db::add_tracker_in(&tx, &id, n, 0, "tx", &[])?;
            first.get_or_insert(t);
        }
        tx.commit().map_err(e2s)?;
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
        let (book, tr) = db::create_book(&c, "B", "2026-01-01", None, "Checking", 0, "tx", &[NewCategory { name: "Rent".into(), kind: "simple".into(), subs: vec![] }]).unwrap();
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
        // reordered columns, serial date, currency text, row without id, blank row, old Note column
        let v = vec![
            vec![json!("Expense"), json!("Date"), json!("Category"), json!("Deposit"), json!("id"), json!("Description"), json!("Note")],
            vec![json!(12.5), json!(46000), json!("Rent"), json!(""), json!("a"), json!("May"), json!("late")],
            vec![],
            vec![json!(""), json!("2026-03-04"), json!(""), json!("$1,200.00"), json!(""), json!(""), json!("bonus")],
        ];
        let tab = parse_tab("Checking", &v).unwrap();
        let rows = tab.rows;
        assert!(!tab.current, "old layout is flagged for re-layout");
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].kind.as_str(), rows[0].cents, rows[0].date.as_str(), rows[0].id.as_deref()), ("expense", 1250, "2025-12-09", Some("a")));
        assert_eq!(rows[0].description, "May — late");
        assert_eq!((rows[1].kind.as_str(), rows[1].cents, rows[1].category.as_str(), rows[1].id.clone()), ("deposit", 120000, UNCATEGORIZED, None));
        assert_eq!(rows[1].description, "bonus");

        let bad = vec![v[0].clone(), vec![json!(5), json!("someday")]];
        assert!(parse_tab("Checking", &bad).unwrap_err().starts_with("Row 2 of the Checking tab"));
        assert!(parse_tab("X", &[vec![json!("Date")]]).is_err());
        assert!(parse_tab("X", &sheet(&[])).unwrap().current);
    }

    #[test]
    fn reads_starting_balances_from_overview() {
        let v = vec![
            vec![json!("Book")],
            vec![json!("from Jan 1")],
            vec![],
            vec![json!("Tracker"), json!("Starting balance"), json!("Deposits")],
            vec![json!("Checking"), json!(1500.25), json!("=SUM(..)")],
            vec![json!("Savings"), json!(-20)],
            vec![],
            vec![json!("Spending by category and month: Checking")],
        ];
        let o = parse_openings(&v);
        assert_eq!((o["checking"], o["savings"], o.len()), (150025, -2000, 2));
        assert!(parse_openings(&[vec![json!("Tracker"), json!("Deposits")]]).is_empty(), "old Overview has no balances");
    }

    #[test]
    fn merge_follows_last_change() {
        let (c, book, tr) = setup();
        let rent = db::tracker_view(&c, &tr, "2026-01-01", "2026-12-31").unwrap().categories[0].id.clone();
        let tx = |d: &str| db::NewTx { tracker_id: tr.clone(), category_id: rent.clone(), date: d.into(), kind: "expense".into(), amount_cents: 1000, description: String::new() };
        let kept = db::add_transaction(&c, &tx("2026-02-01")).unwrap();
        let gone_in_sheet = db::add_transaction(&c, &tx("2026-02-02")).unwrap();
        let deleted_here = db::add_transaction(&c, &tx("2026-02-03")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let synced = now();
        std::thread::sleep(std::time::Duration::from_millis(5));
        db::delete_transaction(&c, &deleted_here).unwrap();
        let new_here = db::add_transaction(&c, &tx("2026-02-04")).unwrap();
        let tomb: HashSet<String> = [deleted_here.clone()].into();

        let tab = parse_tab(
            "Checking",
            &sheet(&[
                // edited in Sheets: amount 10 -> 25
                &[json!("2026-02-01"), json!("Rent"), json!(""), json!(""), json!(""), json!(25), json!(kept)],
                // deleted here, still in sheet: stays deleted
                &[json!("2026-02-03"), json!("Rent"), json!(""), json!(""), json!(""), json!(10), json!(deleted_here)],
                // typed by hand, new category and subcategory
                &[json!("2026-02-05"), json!("Utilities"), json!("Water"), json!("bill"), json!(""), json!(30), json!("")],
            ]),
        )
        .unwrap();
        assert!(tab.current);
        merge_tab(&c, &tr, &tab.rows, Some(&synced), &tomb).unwrap();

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
        assert_eq!(back.rows.len(), 3);
        assert!(back.current && back.rows.iter().all(|r| r.id.is_some()));
    }

    #[test]
    fn helpers() {
        assert_eq!(cell("=HYPERLINK(\"x\")"), json!("'=HYPERLINK(\"x\")"));
        assert_eq!(cell("Rent"), json!("Rent"));
        assert_eq!(quote("Bob's"), "'Bob''s'");
        let p = pad(vec![vec![json!(1)]], 3, 2);
        assert_eq!(p, vec![vec![json!(1), json!(""), json!("")], vec![json!(""), json!(""), json!("")]]);
    }

    #[test]
    fn net_worth_tab_round_trips_and_merges() {
        let c = db::open_memory();
        let (book, t) = db::create_book(&c, "Money", "2026-01-01", None, "Net worth", 0, "networth", &[]).unwrap();
        c.execute("UPDATE books SET spreadsheet_id='s1' WHERE id=?1", [&book]).unwrap();
        let save = networth::add_account(&c, &t, "Savings", "asset").unwrap();
        let car = networth::add_account(&c, &t, "Car", "liability").unwrap();
        let set = |a: &str, m: &str, v: i64| networth::set_values(&c, &[networth::BalanceEdit { account_id: a.into(), month: m.into(), cents: Some(v) }]).unwrap();
        set(&save, "2026-01", 700000);
        set(&save, "2026-03", 500000);
        set(&car, "2026-01", 1800000);
        let trk = trackers(&c, &book).unwrap().remove(0);

        let (values, lay) = nw_values(&c, &trk).unwrap();
        assert_eq!(values[0][1], json!("January"));
        assert_eq!(text(&values[lay.nets[0]][0]), "NET WORTH");
        assert!(lay.carried.contains(&(2, 2)), "Savings in February is carried over");
        let rows = parse_networth("Net worth", &values).unwrap();
        let s = rows.iter().find(|r| r.name == "Savings").unwrap();
        assert_eq!((s.id.as_deref(), s.values["2026-02"], s.values["2026-03"]), (Some(save.as_str()), 700000, 500000));
        assert_eq!(rows.iter().find(|r| r.name == "Car").unwrap().side, "liability");

        // later, in Sheets: Savings February typed as 6,500 and a new account row added by hand
        std::thread::sleep(std::time::Duration::from_millis(5));
        let synced = now();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let mut edited = rows.clone();
        edited.iter_mut().find(|r| r.name == "Savings").unwrap().values.insert("2026-02".into(), 650000);
        edited.push(NwRow { id: None, name: "Pension".into(), side: "asset".into(), values: [("2026-02".to_string(), 2105200)].into() });
        let months = networth::months("2026-01-01", None);
        merge_networth(&c, &t, &edited, &months, Some(&synced), &HashSet::new()).unwrap();
        let v = networth::view(&c, &t).unwrap();
        let si = v.accounts.iter().position(|a| a.name == "Savings").unwrap();
        assert_eq!(v.cells[si][1], networth::Cell { cents: Some(650000), explicit: true });
        assert_eq!(v.cells[si][2].cents, Some(500000));
        let pi = v.accounts.iter().position(|a| a.name == "Pension").unwrap();
        assert_eq!((v.cells[pi][0].cents, v.cells[pi][1].cents, v.cells[pi][2].cents), (None, Some(2105200), Some(2105200)));
        assert!(looks_networth(&values) && !looks_networth(&sheet(&[])));
    }
}

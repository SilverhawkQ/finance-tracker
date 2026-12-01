//! Net-worth trackers: accounts (assets or liabilities) with one value per month.
//! Only values you enter are stored; a month without one carries the previous month's value forward.
//! A stored NULL means "cleared here, carry again" (kept so sync knows it was a deliberate change).

use crate::db::{new_id, now, Res};
use chrono::{Datelike, NaiveDate};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::HashMap;

fn e2s<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub name: String,
    pub side: String,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Cell {
    pub cents: Option<i64>,
    pub explicit: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NetWorth {
    pub id: String,
    pub name: String,
    pub book_id: String,
    pub book_name: String,
    pub start_date: String,
    pub end_date: Option<String>,
    /// "YYYY-MM", from the book's start month to the current month (or the book's end, if earlier)
    pub months: Vec<String>,
    pub accounts: Vec<Account>,
    /// per account, aligned with `months`
    pub cells: Vec<Vec<Cell>>,
    pub assets: Vec<i64>,
    pub liabilities: Vec<i64>,
    pub net: Vec<i64>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub net: i64,
    pub assets: i64,
    pub liabilities: i64,
    pub change: i64,
    /// net worth for up to the last 12 months, oldest first
    pub series: Vec<i64>,
}

pub fn this_month() -> String {
    let t = chrono::Local::now().date_naive();
    format!("{:04}-{:02}", t.year(), t.month())
}

/// Months a value can be entered for: book start .. min(book end, this month). Always at least the start month.
pub fn months(start: &str, end: Option<&str>) -> Vec<String> {
    let first = &start[..7];
    let mut last = this_month();
    if let Some(e) = end {
        last = last.min(e[..7].to_string());
    }
    let mut out = vec![first.to_string()];
    let Ok(mut d) = NaiveDate::parse_from_str(&format!("{first}-01"), "%Y-%m-%d") else { return out };
    loop {
        d = d.checked_add_months(chrono::Months::new(1)).unwrap();
        let m = format!("{:04}-{:02}", d.year(), d.month());
        if m > last {
            return out;
        }
        out.push(m);
    }
}

fn tracker_info(c: &Connection, tracker_id: &str) -> Res<(String, String, String, String, Option<String>, String)> {
    c.query_row(
        "SELECT k.name, b.id, b.name, b.start_date, b.end_date, k.kind FROM trackers k JOIN books b ON b.id=k.book_id WHERE k.id=?1",
        [tracker_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )
    .optional()
    .map_err(e2s)?
    .ok_or_else(|| "Tracker not found".into())
}

pub fn accounts(c: &Connection, tracker_id: &str) -> Res<Vec<Account>> {
    let mut s = c
        .prepare("SELECT id,name,side FROM accounts WHERE tracker_id=?1 ORDER BY side='liability', position")
        .map_err(e2s)?;
    let r = s.query_map([tracker_id], |r| Ok(Account { id: r.get(0)?, name: r.get(1)?, side: r.get(2)? })).map_err(e2s)?;
    r.collect::<Result<_, _>>().map_err(e2s)
}

/// Stored values of one account: month -> (cents or NULL, updated_at).
pub fn stored(c: &Connection, account_id: &str) -> Res<HashMap<String, (Option<i64>, String)>> {
    let mut s = c.prepare("SELECT month,cents,updated_at FROM balances WHERE account_id=?1").map_err(e2s)?;
    let r = s.query_map([account_id], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?)))).map_err(e2s)?;
    r.collect::<Result<_, _>>().map_err(e2s)
}

/// Fills a row: entered values stay, empty months carry the last entered value forward.
pub fn carry(months: &[String], entered: &HashMap<String, (Option<i64>, String)>) -> Vec<Cell> {
    let mut last = None;
    months
        .iter()
        .map(|m| match entered.get(m).and_then(|(v, _)| *v) {
            Some(v) => {
                last = Some(v);
                Cell { cents: Some(v), explicit: true }
            }
            None => Cell { cents: last, explicit: false },
        })
        .collect()
}

pub fn view(c: &Connection, tracker_id: &str) -> Res<NetWorth> {
    let (name, book_id, book_name, start_date, end_date, kind) = tracker_info(c, tracker_id)?;
    if kind != "networth" {
        return Err("This isn't a net-worth tracker".into());
    }
    let months = months(&start_date, end_date.as_deref());
    let accounts = accounts(c, tracker_id)?;
    let mut cells = Vec::new();
    let (mut assets, mut liabilities) = (vec![0; months.len()], vec![0; months.len()]);
    for a in &accounts {
        let row = carry(&months, &stored(c, &a.id)?);
        let totals = if a.side == "asset" { &mut assets } else { &mut liabilities };
        for (i, cell) in row.iter().enumerate() {
            totals[i] += cell.cents.unwrap_or(0);
        }
        cells.push(row);
    }
    let net = assets.iter().zip(&liabilities).map(|(a, l)| a - l).collect();
    Ok(NetWorth { id: tracker_id.into(), name, book_id, book_name, start_date, end_date, months, accounts, cells, assets, liabilities, net })
}

pub fn summary(c: &Connection, tracker_id: &str) -> Res<Summary> {
    let v = view(c, tracker_id)?;
    let n = v.net.len();
    let last = |x: &Vec<i64>| x.last().copied().unwrap_or(0);
    Ok(Summary {
        net: last(&v.net),
        assets: last(&v.assets),
        liabilities: last(&v.liabilities),
        change: if n >= 2 { v.net[n - 1] - v.net[n - 2] } else { 0 },
        series: v.net[n.saturating_sub(12)..].to_vec(),
    })
}

// ---------- accounts ----------

fn check_side(side: &str) -> Res<()> {
    if side == "asset" || side == "liability" { Ok(()) } else { Err("An account is an asset or a liability".into()) }
}

fn check_name(c: &Connection, tracker_id: &str, name: &str, except: Option<&str>) -> Res<String> {
    let n = name.trim();
    if n.is_empty() {
        return Err("Account name can't be empty".into());
    }
    if n.chars().count() > 100 {
        return Err("Account name is too long".into());
    }
    let up = n.to_uppercase();
    if up == "ASSETS" || up == "LIABILITIES" || up.starts_with("TOTAL") || up == "NET WORTH" {
        return Err(format!("\"{n}\" is used for the sheet's own rows. Pick another name."));
    }
    let dup: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM accounts WHERE tracker_id=?1 AND lower(name)=lower(?2) AND id IS NOT ?3",
            params![tracker_id, n, except],
            |r| r.get(0),
        )
        .map_err(e2s)?;
    if dup > 0 {
        return Err(format!("There's already an account called \"{n}\""));
    }
    Ok(n.to_string())
}

pub fn add_account(c: &Connection, tracker_id: &str, name: &str, side: &str) -> Res<String> {
    check_side(side)?;
    let (.., kind) = tracker_info(c, tracker_id)?;
    if kind != "networth" {
        return Err("Accounts belong to net-worth trackers".into());
    }
    let name = check_name(c, tracker_id, name, None)?;
    let id = new_id();
    c.execute(
        "INSERT INTO accounts(id,tracker_id,name,side,position)
         VALUES(?1,?2,?3,?4,(SELECT COALESCE(MAX(position)+1,0) FROM accounts WHERE tracker_id=?2))",
        params![id, tracker_id, name, side],
    )
    .map_err(e2s)?;
    Ok(id)
}

pub fn update_account(c: &Connection, id: &str, name: &str, side: &str) -> Res<()> {
    check_side(side)?;
    let tracker: String = c
        .query_row("SELECT tracker_id FROM accounts WHERE id=?1", [id], |r| r.get(0))
        .optional()
        .map_err(e2s)?
        .ok_or("Account not found")?;
    let name = check_name(c, &tracker, name, Some(id))?;
    c.execute("UPDATE accounts SET name=?2, side=?3 WHERE id=?1", params![id, name, side]).map_err(e2s)?;
    Ok(())
}

pub fn delete_account(c: &Connection, id: &str) -> Res<()> {
    c.execute("DELETE FROM accounts WHERE id=?1", [id]).map_err(e2s)?;
    Ok(())
}

/// Moves an account one place up (-1) or down (+1) within its section.
pub fn move_account(c: &Connection, id: &str, dir: i64) -> Res<()> {
    let (tracker, side): (String, String) = c
        .query_row("SELECT tracker_id, side FROM accounts WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(e2s)?
        .ok_or("Account not found")?;
    let ids: Vec<String> = accounts(c, &tracker)?.into_iter().filter(|a| a.side == side).map(|a| a.id).collect();
    let i = ids.iter().position(|x| x == id).unwrap() as i64;
    let j = i + dir.signum();
    if j < 0 || j >= ids.len() as i64 {
        return Ok(());
    }
    let mut order = ids.clone();
    order.swap(i as usize, j as usize);
    let tx = c.unchecked_transaction().map_err(e2s)?;
    for (p, a) in order.iter().enumerate() {
        tx.execute("UPDATE accounts SET position=?2 WHERE id=?1", params![a, p as i64]).map_err(e2s)?;
    }
    tx.commit().map_err(e2s)
}

// ---------- values ----------

#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BalanceEdit {
    pub account_id: String,
    pub month: String,
    /// None clears the month so it carries the previous value again
    pub cents: Option<i64>,
}

fn write_value(c: &Connection, e: &BalanceEdit) -> Res<()> {
    let tracker: String = c
        .query_row("SELECT tracker_id FROM accounts WHERE id=?1", [&e.account_id], |r| r.get(0))
        .optional()
        .map_err(e2s)?
        .ok_or("Account not found")?;
    let (_, _, _, start, end, _) = tracker_info(c, &tracker)?;
    if !months(&start, end.as_deref()).contains(&e.month) {
        return Err(if e.month > this_month() { "Future months fill in when they arrive".into() } else { "That month is outside this book's timeframe".into() });
    }
    if e.cents.is_some_and(|v| v.abs() >= 100_000_000_000_000) {
        return Err("That value is too large".into());
    }
    c.execute(
        "INSERT INTO balances(account_id,month,cents,updated_at) VALUES(?1,?2,?3,?4)
         ON CONFLICT(account_id,month) DO UPDATE SET cents=excluded.cents, updated_at=excluded.updated_at",
        params![e.account_id, e.month, e.cents, now()],
    )
    .map_err(e2s)?;
    Ok(())
}

/// Saves several values at once (one cell, or a pasted block); all or nothing.
pub fn set_values(c: &Connection, edits: &[BalanceEdit]) -> Res<()> {
    let tx = c.unchecked_transaction().map_err(e2s)?;
    for e in edits {
        write_value(&tx, e)?;
    }
    tx.commit().map_err(e2s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    fn setup() -> (Connection, String) {
        let c = db::open_memory();
        let (_, t) = db::create_book(&c, "Money", "2026-01-15", None, "Net worth", 0, "tx", &[]).unwrap();
        c.execute("UPDATE trackers SET kind='networth' WHERE id=?1", [&t]).unwrap();
        (c, t)
    }
    fn set(c: &Connection, a: &str, m: &str, v: Option<i64>) {
        set_values(c, &[BalanceEdit { account_id: a.into(), month: m.into(), cents: v }]).unwrap();
    }

    #[test]
    fn months_run_from_start_to_now() {
        let m = months("2025-11-03", None);
        assert_eq!(&m[..3], ["2025-11", "2025-12", "2026-01"]);
        assert_eq!(m.last().unwrap(), &this_month());
        assert_eq!(months("2025-11-03", Some("2026-02-01")), ["2025-11", "2025-12", "2026-01", "2026-02"]);
    }

    #[test]
    fn values_carry_forward_and_totals_net() {
        let (c, t) = setup();
        let save = add_account(&c, &t, "Savings", "asset").unwrap();
        let k = add_account(&c, &t, "401K", "asset").unwrap();
        let car = add_account(&c, &t, "Car", "liability").unwrap();
        assert!(add_account(&c, &t, "savings", "asset").unwrap_err().contains("already"));
        assert!(add_account(&c, &t, "Total assets", "asset").is_err());

        set(&c, &save, "2026-01", Some(700000));
        set(&c, &k, "2026-01", Some(1531473));
        set(&c, &k, "2026-02", Some(1625100));
        set(&c, &car, "2026-01", Some(1800000));
        set(&c, &car, "2026-03", Some(1744000));

        let v = view(&c, &t).unwrap();
        assert_eq!(v.accounts.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["Savings", "401K", "Car"]);
        // Savings carries 7,000 into February and March
        assert_eq!(v.cells[0][1], Cell { cents: Some(700000), explicit: false });
        assert_eq!(v.cells[0][2], Cell { cents: Some(700000), explicit: false });
        assert_eq!((v.assets[1], v.liabilities[1], v.net[1]), (2325100, 1800000, 525100));
        assert_eq!(v.net[2], 2325100 - 1744000);

        // clearing February's 401K brings back January's value
        set(&c, &k, "2026-02", None);
        let v = view(&c, &t).unwrap();
        assert_eq!(v.cells[1][1], Cell { cents: Some(1531473), explicit: false });

        // no future months, nothing before the start
        assert!(set_values(&c, &[BalanceEdit { account_id: save.clone(), month: "2999-01".into(), cents: Some(1) }]).unwrap_err().contains("Future"));
        assert!(set_values(&c, &[BalanceEdit { account_id: save.clone(), month: "2025-12".into(), cents: Some(1) }]).is_err());

        move_account(&c, &k, -1).unwrap();
        assert_eq!(accounts(&c, &t).unwrap()[0].name, "401K");
        update_account(&c, &car, "Car loan", "liability").unwrap();
        delete_account(&c, &save).unwrap();
        let s = summary(&c, &t).unwrap();
        assert_eq!((s.assets, s.liabilities), (1531473, 1744000));
    }
}

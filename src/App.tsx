import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "./styles.css";
import { version } from "../package.json";
import logo from "./logo.svg";
import { api, DEFAULT_SETTINGS, errText, fmtDate, fmtMoney, monthLabel, monthRange, needsReconnect, openSheet, shiftMonth, SIGN_IN_CANCELLED, thisMonth } from "./api";
import type { Book, Category, GoogleCtl, GoogleStatus, RemoteBook, Settings, TrackerView, Tx } from "./api";
import { BookDialog, defaultDate, EditCategoryDialog, EntryDialog, entryNotice, entryTargets, NewBookDialog, NewCategoryDialog, NewTrackerDialog, SyncSetupDialog } from "./Dialogs";
import { ItemGrid } from "./ItemGrid";
import { NetWorthPage, Sparkline } from "./NetWorth";
import { Crumbs, DateField, EntryForm, fmt, Icon, notify, PLUS, Toaster, trail, type Target, type TxKind } from "./ui";

type View = { k: "home" } | { k: "tracker"; id: string } | { k: "items"; trackerId: string; categoryId: string; subs?: string[] } | { k: "settings" };
type Period = { mode: "month"; ym: string } | { mode: "all" } | { mode: "custom"; from: string; to: string };
type Dialog =
  | null
  | { k: "book" }
  | { k: "tracker"; bookId: string }
  | { k: "category"; tracker: TrackerView }
  | { k: "editCategory"; tracker: TrackerView; cat: Category }
  | { k: "entry"; tracker: TrackerView; kind: TxKind; categoryId?: string }
  | { k: "bookSettings"; bookId: string }
  | { k: "syncSetup"; local: Book[]; remote: RemoteBook[] };
export type Fmt = { money: (cents: number, sign?: boolean) => string; date: (iso: string) => string };

const ALL: Period = { mode: "all" };
function periodRange(p: Period): [string, string] {
  if (p.mode === "month") return monthRange(p.ym);
  if (p.mode === "custom") return [p.from, p.to];
  return ["0000-01-01", "9999-12-31"];
}
const net = (d: number, e: number) => d - e;
const timeframe = (b: { startDate: string; endDate: string | null }, f: Fmt) => `${f.date(b.startDate)} – ${b.endDate ? f.date(b.endDate) : "ongoing"}`;

// ---------- icons (inline, stroke) ----------
const WALLET = "M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 10h18M16 15h2";
const GEAR = "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1";
const MOON = "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z";
const SUN = "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4";
const CHEVRON = "M9 6l6 6-6 6";
const HOME = "M3 10l9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z";
const TREND = "M3 17l6-6 4 4 8-8M15 7h6v6";

// ---------- title bar (macOS: native buttons over our bar; Windows: our own buttons; Linux: system frame) ----------
const PLATFORM = /Mac/.test(navigator.userAgent) ? "mac" : /Windows/.test(navigator.userAgent) ? "win" : "other";

function TitleBar() {
  if (PLATFORM === "other") return null;
  const w = getCurrentWindow();
  return (
    <header className={`titlebar ${PLATFORM}`} data-tauri-drag-region>
      {PLATFORM === "win" && (
        <div className="win-controls">
          <button aria-label="Minimize" onClick={() => w.minimize()}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10" stroke="currentColor" /></svg>
          </button>
          <button aria-label="Maximize" onClick={() => w.toggleMaximize()}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" /></svg>
          </button>
          <button className="close" aria-label="Close" onClick={() => w.close()}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 0l10 10M10 0L0 10" stroke="currentColor" /></svg>
          </button>
        </div>
      )}
    </header>
  );
}

// Collapsed book ids for one part of the app, remembered on this device.
function useCollapsed(key: string) {
  const [ids, setIds] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(key) ?? "[]");
    } catch {
      return [];
    }
  });
  useEffect(() => localStorage.setItem(key, JSON.stringify(ids)), [key, ids]);
  const toggle = (id: string) => setIds((x) => (x.includes(id) ? x.filter((i) => i !== id) : [...x, id]));
  return [ids, toggle] as const;
}

// Book name that expands or collapses its book; the whole header is clickable.
function BookToggle({ name, open, onToggle }: { name: string; open: boolean; onToggle: () => void }) {
  return (
    <button className="book-toggle" aria-expanded={open} onClick={onToggle}>
      <span className="chevron">
        <Icon d={CHEVRON} size={14} />
      </span>
      <span className="book-toggle-name">{name}</span>
    </button>
  );
}

export default function App() {
  const [sideCollapsed, toggleSide] = useCollapsed("collapsed.sidebar");
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [books, setBooks] = useState<Book[]>([]);
  const [view, setView] = useState<View>({ k: "home" });
  const [period, setPeriod] = useState<Period>(ALL);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [rev, setRev] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const fail = useCallback((e: unknown) => setError(errText(e)), []);
  const closeDialog = useCallback(() => setDialog(null), []);

  // ---- Google: SQLite is always written first; Google books are then mirrored in the background ----
  const [google, setGoogle] = useState<GoogleStatus>({ configured: false, email: null });
  const [sync, setSync] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const emailRef = useRef<string | null>(null);
  emailRef.current = google.email;
  const timer = useRef<number | undefined>(undefined);

  const lastSync = useRef(0);

  /** Background syncs are quiet: a failure shows in the sidebar without a pop-up. */
  const runSync = useCallback(async (all: boolean, quiet = false) => {
    if (!emailRef.current) return;
    lastSync.current = Date.now();
    setSync((s) => ({ ...s, busy: true }));
    const errors = await api.syncBooks(all).catch((e) => [errText(e)]);
    setSync({ busy: false, error: errors[0] ?? null });
    if (errors.length && !quiet) setError(`Sync failed. ${errors[0]}`);
    setRev((r) => r + 1);
  }, []);

  /** Reload after a local change, and push it to Google shortly after (changes are batched). */
  const refresh = useCallback(() => {
    setRev((r) => r + 1);
    if (!emailRef.current) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => runSync(false), 1200);
  }, [runSync]);

  useEffect(() => {
    api
      .googleStatus()
      .then((g) => {
        emailRef.current = g.email;
        setGoogle(g);
        runSync(true); // pull changes made in Sheets or on other devices
      })
      .catch(fail);
  }, [fail, runSync]);

  // Pick up changes made elsewhere when you come back to the app or back online.
  useEffect(() => {
    const onFocus = () => Date.now() - lastSync.current > 60_000 && runSync(true, true);
    const onOnline = () => runSync(true, true);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    };
  }, [runSync]);

  const [connecting, setConnecting] = useState(false);
  /** Signs in, syncs, then offers to set up every book that isn't synced on this device yet. */
  const connect = async (offerSetup = true) => {
    setConnecting(true);
    setError(null);
    try {
      const email = await api.googleConnect();
      emailRef.current = email;
      setGoogle((g) => ({ ...g, email }));
      notify("Google connected");
    } catch (e) {
      if (errText(e) !== SIGN_IN_CANCELLED) fail(e);
      return false;
    } finally {
      setConnecting(false);
    }
    runSync(true);
    if (offerSetup) {
      try {
        const [found, mine] = await Promise.all([api.discoverBooks(), api.listBooks("0000-01-01", "9999-12-31")]);
        const remote = found.filter((r) => !r.added);
        const local = mine.filter((b) => !b.spreadsheetId);
        if (remote.length || local.length) setDialog((d) => d ?? { k: "syncSetup", local, remote });
      } catch (e) {
        fail(e);
      }
    }
    return true;
  };
  const ctl: GoogleCtl = { ...google, connecting, connect, cancel: () => void api.googleCancel().catch(fail) };

  const push = async (bookId: string) => {
    setSync((s) => ({ ...s, busy: true }));
    try {
      await api.pushBook(bookId);
      setSync({ busy: false, error: null });
      notify("Spreadsheet created");
    } catch (e) {
      setSync({ busy: false, error: errText(e) });
      fail(e);
    }
    setRev((r) => r + 1);
  };

  useEffect(() => {
    api.getSettings().then((s) => setSettings({ ...DEFAULT_SETTINGS, ...s } as Settings)).catch(fail);
  }, [fail]);

  // Theme comes from the saved setting (and the OS for "system"), never read back from the DOM.
  const [sysDark, setSysDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = () => setSysDark(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const isDark = settings.theme === "dark" || (settings.theme === "system" && sysDark);
  useEffect(() => {
    document.documentElement.dataset.theme = isDark ? "dark" : "light";
  }, [isDark]);

  // The Dashboard and sidebar show each book's whole timeframe.
  useEffect(() => {
    api.listBooks("0000-01-01", "9999-12-31").then(setBooks).catch(fail);
  }, [rev, fail]);

  const saveSetting = (key: keyof Settings, value: string) => {
    setSettings((s) => ({ ...s, [key]: value }));
    api.setSetting(key, value).catch(fail);
  };
  const f: Fmt = {
    money: (c, sign) => fmtMoney(c, settings.currency, sign),
    date: (iso) => fmtDate(iso, settings.dateFormat),
  };
  fmt.date = f.date;
  fmt.money = (c) => f.money(c);

  const currentTracker = view.k === "tracker" ? view.id : view.k === "items" ? view.trackerId : null;
  const trackerKind = (id: string) => books.flatMap((b) => b.trackers).find((t) => t.id === id)?.kind;
  /** Opening a different tracker starts on its whole timeframe. */
  const openTracker = (id: string) => {
    if (id !== currentTracker) setPeriod(ALL);
    setView({ k: "tracker", id });
  };
  const closeAndRefresh = () => {
    setDialog(null);
    refresh();
  };
  const dialogBook = dialog?.k === "bookSettings" || dialog?.k === "tracker" ? books.find((b) => b.id === dialog.bookId) : undefined;

  return (
    <div className="shell">
      <TitleBar />
      <div className="app">
        <nav className="side" aria-label="Books and trackers">
          <button className="brand" onClick={() => setView({ k: "home" })}>
            <span className="brand-mark">
              <img src={logo} alt="" />
            </span>
            Finance Tracker
          </button>
          <div className="side-scroll">
            <button className={view.k === "home" ? "nav-item active" : "nav-item"} onClick={() => setView({ k: "home" })}>
              <Icon d={HOME} /> Dashboard
            </button>
            <span className="label">Books</span>
            {books.length === 0 && (
              <span className="muted small" style={{ padding: "0 8px" }}>
                No books yet.
              </span>
            )}
            {books.map((b) => (
              <div key={b.id} className="book-nav">
                <div className="book-nav-head">
                  <span className="book-icon" aria-hidden="true" />
                  <span style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                    <span className="row between" style={{ flexWrap: "nowrap", gap: 8 }}>
                      <BookToggle name={b.name} open={!sideCollapsed.includes(b.id)} onToggle={() => toggleSide(b.id)} />
                      <button className="add-pill" aria-label={`Add a tracker to ${b.name}`} onClick={() => setDialog({ k: "tracker", bookId: b.id })}>
                        <Icon d={PLUS} size={13} /> Tracker
                      </button>
                    </span>
                    <span className="row" style={{ gap: 6 }}>
                      <span className={b.isGoogle ? "badge google" : "badge local"}>{b.isGoogle ? "Google Sheets" : "On this device"}</span>
                      <span className="small muted">{timeframe(b, f)}</span>
                    </span>
                  </span>
                </div>
                {/* a collapsed book still shows the tracker you're on */}
                <div className="book-nav-list">
                  {b.trackers
                    .filter((t) => !sideCollapsed.includes(b.id) || t.id === currentTracker)
                    .map((t) => (
                      <button key={t.id} className={currentTracker === t.id ? "nav-item active" : "nav-item"} onClick={() => openTracker(t.id)}>
                        <Icon d={t.kind === "networth" ? TREND : WALLET} />
                        {t.name}
                      </button>
                    ))}
                </div>
              </div>
            ))}
            <button className="btn dashed big" onClick={() => setDialog({ k: "book" })}>
              <Icon d={PLUS} /> New book
            </button>
          </div>
          <div className="side-foot">
            <span className="small muted">Google account</span>
            {google.email ? (
              <>
                <span style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis" }}>{google.email}</span>
                <span className="row small" style={{ gap: 6 }}>
                  <span className={sync.busy ? "dot busy" : sync.error ? "dot bad" : "dot ok"} aria-hidden="true" />
                  <span className="muted">{sync.busy ? "Syncing…" : sync.error ? (needsReconnect(sync.error) ? "Sign-in expired" : "Sync failed") : "Synced"}</span>
                  {connecting ? (
                    <button className="link small" onClick={ctl.cancel}>
                      Cancel sign-in
                    </button>
                  ) : needsReconnect(sync.error) ? (
                    <button className="link small" onClick={() => connect()}>
                      Reconnect
                    </button>
                  ) : (
                    !sync.busy && (
                      <button className="link small" onClick={() => runSync(true)}>
                        Sync now
                      </button>
                    )
                  )}
                </span>
              </>
            ) : (
              <span className="row between">
                <span style={{ fontWeight: 500 }}>{connecting ? "Finish in your browser…" : "Not connected"}</span>
                <button className="link small" onClick={connecting ? ctl.cancel : () => connect()}>
                  {connecting ? "Cancel" : "Connect"}
                </button>
              </span>
            )}
            <div className="row" style={{ marginTop: 8, flexWrap: "nowrap" }}>
              <button className={view.k === "settings" ? "nav-item active" : "nav-item"} style={{ flex: 1, border: "1px solid var(--line)" }} onClick={() => setView({ k: "settings" })}>
                <Icon d={GEAR} /> Settings
              </button>
              <button
                className="icon-btn"
                aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
                title={isDark ? "Switch to light mode" : "Switch to dark mode"}
                onClick={() => saveSetting("theme", isDark ? "light" : "dark")}
              >
                <Icon d={isDark ? SUN : MOON} size={18} />
              </button>
            </div>
          </div>
        </nav>

        <main className="main">
          <div className="page">
            {view.k === "home" && (
              <Home books={books} f={f} open={openTracker} onNewBook={() => setDialog({ k: "book" })} google={ctl} busy={sync.busy} onPush={push} />
            )}
            {view.k === "tracker" && trackerKind(view.id) === "networth" && (
              <NetWorthPage key={view.id} id={view.id} f={f} rev={rev} fail={fail} refresh={refresh} goHome={() => setView({ k: "home" })} />
            )}
            {view.k === "tracker" && trackerKind(view.id) === "tx" && (
              <TrackerPage
                key={view.id}
                id={view.id}
                period={period}
                setPeriod={setPeriod}
                f={f}
                rev={rev}
                fail={fail}
                refresh={refresh}
                goHome={() => setView({ k: "home" })}
                openItems={(categoryId, subs) => setView({ k: "items", trackerId: view.id, categoryId, subs })}
                onDialog={setDialog}
              />
            )}
            {view.k === "items" && (
              <ItemsPage
                key={`${view.categoryId}-${(view.subs ?? []).join()}`}
                trackerId={view.trackerId}
                categoryId={view.categoryId}
                initialSubs={view.subs ?? []}
                period={period}
                setPeriod={setPeriod}
                f={f}
                rev={rev}
                fail={fail}
                refresh={refresh}
                goHome={() => setView({ k: "home" })}
                goTracker={() => openTracker(view.trackerId)}
                entryMode={settings.itemEntry}
                setEntryMode={(m) => saveSetting("itemEntry", m)}
              />
            )}
            {view.k === "settings" && (
              <SettingsPage
                settings={settings}
                saveSetting={saveSetting}
                books={books}
                f={f}
                onOpenBook={(book) => setDialog({ k: "bookSettings", bookId: book.id })}
                google={ctl}
                setGoogle={setGoogle}
                onImported={(trackerId) => {
                  setRev((r) => r + 1);
                  openTracker(trackerId);
                }}
              />
            )}
          </div>
        </main>

        {dialog?.k === "bookSettings" && dialogBook && (
          <BookDialog key={dialogBook.id} b={dialogBook} google={ctl} onClose={closeDialog} onChanged={closeAndRefresh} onRefresh={refresh} />
        )}
        {dialog?.k === "tracker" && dialogBook && (
          <NewTrackerDialog
            book={dialogBook}
            onClose={closeDialog}
            onCreated={(id) => {
              closeAndRefresh();
              openTracker(id);
            }}
          />
        )}
        {dialog?.k === "editCategory" && <EditCategoryDialog tracker={dialog.tracker} cat={dialog.cat} onClose={closeDialog} onSaved={closeAndRefresh} />}
        {dialog?.k === "book" && (
          <NewBookDialog
            google={ctl}
            onClose={closeDialog}
            onCreated={(id, pushError) => {
              closeAndRefresh();
              openTracker(id);
              if (pushError) setError(`The book was saved on this device, but the spreadsheet couldn't be created. ${pushError}`);
            }}
          />
        )}
        {dialog?.k === "syncSetup" && (
          <SyncSetupDialog
            local={dialog.local}
            remote={dialog.remote}
            onClose={() => {
              closeDialog();
              setRev((r) => r + 1); // some books may have been set up before closing
            }}
          />
        )}
        {dialog?.k === "category" && <NewCategoryDialog tracker={dialog.tracker} onClose={closeDialog} onCreated={closeAndRefresh} />}
        {dialog?.k === "entry" && <EntryDialog tracker={dialog.tracker} initialKind={dialog.kind} categoryId={dialog.categoryId} onClose={closeDialog} onSaved={closeAndRefresh} />}

        <Toaster />
        {error && (
          <div className="toast" role="alert">
            <span style={{ flex: 1 }}>{error}</span>
            <button className="link" style={{ color: "inherit" }} onClick={() => setError(null)}>
              Dismiss
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- Home ----------

function Home({
  books,
  f,
  open,
  onNewBook,
  google,
  busy,
  onPush,
}: {
  books: Book[];
  f: Fmt;
  open: (id: string) => void;
  onNewBook: () => void;
  google: GoogleCtl;
  busy: boolean;
  onPush: (bookId: string) => void;
}) {
  const [collapsed, toggle] = useCollapsed("collapsed.dashboard");
  return (
    <>
      <div className="row between" style={{ alignItems: "flex-end" }}>
        <div>
          <h1 style={{ fontSize: 28 }}>Dashboard</h1>
          <p className="muted" style={{ margin: "4px 0 0" }}>
            Totals for each book's whole timeframe
          </p>
        </div>
        <button className="btn big primary" onClick={onNewBook}>
          <Icon d={PLUS} /> New book
        </button>
      </div>
      {books.length === 0 && (
        <section className="card book-card" style={{ alignItems: "flex-start" }}>
          <h2 style={{ fontSize: 18 }}>Start your first book</h2>
          <p className="muted" style={{ margin: 0 }}>
            A book holds one or more trackers, such as Checking and Savings, or one per trip in a Vacations book.
          </p>
          <button className="btn big primary" onClick={onNewBook}>
            <Icon d={PLUS} /> New book
          </button>
        </section>
      )}
      {books.map((b) => (
        <section key={b.id} className="card book-card">
          <div className="row book-head">
            <h2 style={{ fontSize: 16, minWidth: 0 }}>
              <BookToggle name={b.name} open={!collapsed.includes(b.id)} onToggle={() => toggle(b.id)} />
            </h2>
            <span className={b.isGoogle ? "badge google" : "badge local"}>{b.isGoogle ? "Google Sheets" : "On this device"}</span>
            <span className="muted" style={{ fontSize: 13 }}>
              {timeframe(b, f)}
            </span>
          </div>
          {!collapsed.includes(b.id) && (
            <>
              <div className="grid-cards">
                {b.trackers.map((t) => (
                  <button key={t.id} className="tracker-card" onClick={() => open(t.id)}>
                    <span className="row between" style={{ width: "100%" }}>
                      <b style={{ fontSize: 17 }}>{t.name}</b>
                      <span className="muted" aria-hidden="true">
                        ›
                      </span>
                    </span>
                    {t.netWorth ? (
                      <>
                        <span className="stats">
                          <Stat label="Net worth" value={f.money(t.netWorth.net)} hint={`${f.money(t.netWorth.change, true)} from last month`} />
                          <span className="stat" style={{ justifyContent: "flex-end" }}>
                            <Sparkline values={t.netWorth.series} />
                          </span>
                          <Stat label="Assets" cls="dep" value={f.money(t.netWorth.assets)} />
                          <Stat label="Liabilities" cls="exp" value={f.money(t.netWorth.liabilities)} />
                        </span>
                      </>
                    ) : (
                      <span className="stats">
                        <Stat label="Deposits" cls="dep" value={f.money(t.depositsCents, true)} />
                        <Stat label="Expenses" cls="exp" value={f.money(t.expensesCents)} />
                        <Stat label="Net" value={f.money(net(t.depositsCents, t.expensesCents), true)} />
                        <Stat label="Balance" value={f.money(t.balanceCents)} hint={t.openingCents ? `Started at ${f.money(t.openingCents)}` : undefined} />
                      </span>
                    )}
                  </button>
                ))}
              </div>
              {b.spreadsheetId ? (
                <div className="row between local-note">
                  <span className="muted" style={{ fontSize: 13 }}>
                    {b.dirty ? "Changes waiting to sync." : b.syncedAt ? `Synced ${new Date(b.syncedAt).toLocaleString()}.` : "Not synced yet."}
                  </span>
                  <button className="btn outline-blue" onClick={() => openSheet(b.spreadsheetId!)}>
                    Open in Google Sheets
                  </button>
                </div>
              ) : (
                <div className="row between local-note">
                  <span className="muted" style={{ fontSize: 13 }}>
                    {google.connecting ? "Finish signing in in your browser…" : "Saved only on this device. Back it up to Google Sheets to keep it in sync."}
                  </span>
                  {google.email ? (
                    <button className="btn outline-blue" disabled={busy} onClick={() => onPush(b.id)}>
                      {busy ? "Syncing…" : "Back up to Google Sheets"}
                    </button>
                  ) : (
                    <button className="btn outline-blue" onClick={google.connecting ? google.cancel : () => google.connect()}>
                      {google.connecting ? "Cancel" : "Connect Google"}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      ))}
    </>
  );
}

function Stat({ label, value, cls, hint }: { label: string; value: string; cls?: string; hint?: string }) {
  return (
    <span className="stat">
      <span className="small muted">{label}</span>
      <b className={cls ? `num ${cls}` : "num"}>{value}</b>
      {hint && <span className="small muted">{hint}</span>}
    </span>
  );
}

// ---------- Period selector ----------

function PeriodBar({ period, setPeriod }: { period: Period; setPeriod: (p: Period) => void }) {
  const [from, to] = periodRange(period);
  const [mFrom, mTo] = monthRange(thisMonth());
  return (
    <div className="row" style={{ gap: 12 }}>
      <div className="seg" role="group" aria-label="Period">
        <button aria-pressed={period.mode === "all"} onClick={() => setPeriod(ALL)}>
          Whole timeframe
        </button>
        <button aria-pressed={period.mode === "month"} onClick={() => setPeriod({ mode: "month", ym: thisMonth() })}>
          Month
        </button>
        <button aria-pressed={period.mode === "custom"} onClick={() => setPeriod({ mode: "custom", from: mFrom, to: mTo })}>
          Custom range
        </button>
      </div>
      {period.mode === "month" && (
        <div className="row" style={{ gap: 4 }}>
          <button className="icon-btn" style={{ border: 0, background: "none" }} aria-label="Previous month" onClick={() => setPeriod({ mode: "month", ym: shiftMonth(period.ym, -1) })}>
            ‹
          </button>
          <b style={{ minWidth: 130, textAlign: "center" }}>{monthLabel(period.ym)}</b>
          <button className="icon-btn" style={{ border: 0, background: "none" }} aria-label="Next month" onClick={() => setPeriod({ mode: "month", ym: shiftMonth(period.ym, 1) })}>
            ›
          </button>
        </div>
      )}
      {period.mode === "custom" && (
        <div className="row" style={{ gap: 8 }}>
          <div style={{ width: 170 }}>
            <DateField value={from} max={to} ariaLabel="From" onChange={(v) => setPeriod({ mode: "custom", from: v, to })} />
          </div>
          <span className="muted">to</span>
          <div style={{ width: 170 }}>
            <DateField value={to} min={from} ariaLabel="To" onChange={(v) => setPeriod({ mode: "custom", from, to: v })} />
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- Tracker ----------

type PageProps = { period: Period; setPeriod: (p: Period) => void; f: Fmt; rev: number; fail: (e: unknown) => void; refresh: () => void; goHome: () => void };

function useTracker(id: string, period: Period, rev: number, fail: (e: unknown) => void) {
  const [view, setView] = useState<TrackerView | null>(null);
  const [from, to] = periodRange(period);
  useEffect(() => {
    let live = true;
    api.trackerView(id, from, to).then((v) => live && setView(v)).catch(fail);
    return () => {
      live = false;
    };
  }, [id, from, to, rev, fail]);
  return view;
}

function TrackerPage(props: PageProps & { id: string; openItems: (categoryId: string, subs?: string[]) => void; onDialog: (d: Dialog) => void }) {
  const { id, period, setPeriod, f, rev, fail, refresh, goHome, openItems, onDialog } = props;
  const v = useTracker(id, period, rev, fail);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState(false);
  const [editTx, setEditTx] = useState<string | null>(null);
  if (!v) return null;
  const addCategory = () => onDialog({ k: "category", tracker: v });
  const addEntry = (kind: TxKind, categoryId?: string) => onDialog({ k: "entry", tracker: v, kind, categoryId });
  const end = periodRange(period)[1];

  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <Crumbs items={trail(v, goHome)} />
        <div className="row between">
          <h1 style={{ fontSize: 28 }}>{v.name}</h1>
          <div className="row">
            <button className="btn big kind-btn k-dep" onClick={() => addEntry("deposit")}>
              + Deposit
            </button>
            <button className="btn big kind-btn k-exp" onClick={() => addEntry("expense")}>
              + Expense
            </button>
          </div>
        </div>
      </div>

      <PeriodBar period={period} setPeriod={setPeriod} />

      <div className="tiles">
        <div className="card tile">
          <span className="small muted">Deposits</span>
          <b className="dep num">{f.money(v.depositsCents, true)}</b>
        </div>
        <div className="card tile">
          <span className="small muted">Expenses</span>
          <b className="exp num">{f.money(v.expensesCents)}</b>
        </div>
        <div className="card tile">
          <span className="small muted">Net</span>
          <b className="num">{f.money(net(v.depositsCents, v.expensesCents), true)}</b>
        </div>
        <div className="card tile">
          <span className="small muted">{period.mode === "all" ? "Balance" : `Balance on ${f.date(end)}`}</span>
          <b className="num">{f.money(v.balanceCents)}</b>
          <span className="small muted">Started at {f.money(v.openingCents)}</span>
        </div>
      </div>

      <div className="panels">
        <section className="card panel" style={{ flex: "3 1 420px" }} aria-label="Categories">
          <div className="panel-head">
            <h2>Categories</h2>
            {v.categories.length > 0 && (
              <span className="row" style={{ gap: 8 }}>
                <button className={editing ? "btn primary" : "btn"} aria-pressed={editing} onClick={() => setEditing(!editing)}>
                  {editing ? "Done" : "Edit"}
                </button>
                <button className="btn" onClick={addCategory}>
                  <Icon d={PLUS} size={14} /> Category
                </button>
              </span>
            )}
          </div>
          {v.categories.length === 0 && (
            <div className="empty-state">
              <b>No categories yet</b>
              <span className="muted">Add your first one to start logging entries.</span>
              <button className="btn big primary" onClick={addCategory}>
                <Icon d={PLUS} /> Add category
              </button>
            </div>
          )}
          {editing && v.categories.length > 0 && <div className="edit-hint">Click a category to rename it, change its type or edit its subcategories.</div>}
          {v.categories.map((c) => (
            <CategoryRow
              key={c.id}
              c={c}
              f={f}
              editing={editing}
              expanded={!!open[c.id]}
              onToggle={() => setOpen({ ...open, [c.id]: !open[c.id] })}
              onOpen={(subs) => (editing ? onDialog({ k: "editCategory", tracker: v, cat: c }) : openItems(c.id, subs))}
              onEdit={() => onDialog({ k: "editCategory", tracker: v, cat: c })}
              onAdd={(categoryId) => addEntry(c.expensesCents === 0 && c.depositsCents > 0 ? "deposit" : "expense", categoryId)}
              refresh={refresh}
            />
          ))}
        </section>

        <section className="card panel" style={{ flex: "2 1 300px" }} aria-label="Recent entries">
          <div className="panel-head">
            <h2>Recent entries</h2>
          </div>
          {v.recent.length === 0 && <div className="empty">Nothing logged in this period.</div>}
          {v.recent.map((t) =>
            editTx === t.id ? (
              <div key={t.id} className="entry editing">
                <QuickEdit t={t} v={v} targets={entryTargets(v.categories)} onDone={() => setEditTx(null)} refresh={refresh} />
              </div>
            ) : (
              <EntryRow key={t.id} t={t} f={f} fail={fail} refresh={refresh} onEdit={() => setEditTx(t.id)} />
            ),
          )}
        </section>
      </div>
    </>
  );
}

function amountOf(c: { depositsCents: number; expensesCents: number }, f: Fmt) {
  // Show deposits for income-style categories, otherwise what was spent.
  return c.expensesCents === 0 && c.depositsCents > 0 ? { text: f.money(c.depositsCents, true), cls: "num dep" } : { text: f.money(c.expensesCents), cls: "num exp" };
}

function CategoryRow({
  c,
  f,
  editing,
  expanded,
  onToggle,
  onOpen,
  onEdit,
  onAdd,
  refresh,
}: {
  c: Category;
  f: Fmt;
  editing: boolean;
  expanded: boolean;
  onToggle: () => void;
  onOpen: (subs?: string[]) => void;
  onEdit: () => void;
  onAdd: (categoryId: string) => void;
  refresh: () => void;
}) {
  const a = amountOf(c, f);
  if (editing)
    return (
      <button className="cat-row" onClick={() => onOpen()}>
        <span style={{ flex: 1, display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 500 }}>{c.name}</span>
          <span className="small muted">{c.kind === "subs" ? c.subs.map((s) => s.name).join(", ") : c.kind === "itemized" ? "Itemized" : "Simple"}</span>
        </span>
        <span className="link">Edit</span>
      </button>
    );
  const hasSubs = c.kind === "subs";
  return (
    <div className="cat">
      <div className="cat-line">
        <button className="cat-row" onClick={hasSubs ? onToggle : () => onOpen()} aria-expanded={hasSubs ? expanded : undefined}>
          <span style={{ flex: 1, display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span style={{ fontWeight: 500 }}>{c.name}</span>
            {c.kind === "itemized" && <span className="badge itemized">Itemized · {c.count}</span>}
            {hasSubs && <span className="small muted">{c.subs.length} subcategories</span>}
          </span>
          <b className={a.cls}>{a.text}</b>
          <span className="muted" style={{ width: 16 }} aria-hidden="true">
            {hasSubs ? (expanded ? "▾" : "▸") : "›"}
          </span>
        </button>
        {!hasSubs && (
          <button className="add-btn" aria-label={`Add an entry to ${c.name}`} title={`Add to ${c.name}`} onClick={() => onAdd(c.id)}>
            <Icon d={PLUS} size={15} />
          </button>
        )}
      </div>
      {hasSubs && expanded && (
        <div className="subs">
          {c.subs.map((s) => {
            const sa = amountOf(s, f);
            return (
              <div key={s.id} className="sub-line">
                <button className="sub-name" onClick={() => onOpen([s.id])} title={`See ${s.name} entries`}>
                  {s.name}
                </button>
                <span className={sa.cls}>{sa.text}</span>
                <button className="add-btn sm" aria-label={`Add an entry to ${c.name} · ${s.name}`} title={`Add to ${s.name}`} onClick={() => onAdd(s.id)}>
                  <Icon d={PLUS} size={14} />
                </button>
              </div>
            );
          })}
          <SubAdd c={c} refresh={refresh} />
          <div className="row" style={{ gap: 16 }}>
            <button className="link" style={{ fontSize: 13 }} onClick={() => onOpen()}>
              See all {c.name} entries
            </button>
            <button className="link" style={{ fontSize: 13 }} onClick={onEdit}>
              Edit
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Inline "+ Add subcategory" under an expanded category. */
function SubAdd({ c, refresh }: { c: Category; refresh: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    if (!name.trim()) return setError("Type a name first");
    try {
      await api.saveCategory(c.id, c.name, "subs", [...c.subs.map((s) => ({ id: s.id, name: s.name })), { id: null, name }]);
      notify(`Subcategory added · ${name.trim()}`);
      setName("");
      setError(null);
      refresh();
    } catch (e) {
      setError(errText(e));
    }
  };
  return (
    <div className="sub-add">
      <input
        aria-label={`New subcategory in ${c.name}`}
        placeholder="+ Add subcategory"
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          }
        }}
      />
      {name && (
        <button className="btn" onClick={add}>
          Add
        </button>
      )}
      {error && <span className="field-error">{error}</span>}
    </div>
  );
}

function DeleteButton({ t, fail, refresh }: { t: Tx; fail: (e: unknown) => void; refresh: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const del = () =>
    api
      .deleteTransaction(t.id)
      .then(() => {
        notify("Entry deleted");
        refresh();
      })
      .catch(fail);
  return confirm ? (
    <span className="row" style={{ flexWrap: "nowrap", gap: 6 }}>
      <button className="btn danger" onClick={del}>
        Delete
      </button>
      <button className="btn" onClick={() => setConfirm(false)}>
        Keep
      </button>
    </span>
  ) : (
    <button className="link quiet" onClick={() => setConfirm(true)} aria-label={`Delete ${t.description || "entry"}`}>
      Delete
    </button>
  );
}

function EntryRow({ t, f, fail, refresh, onEdit }: { t: Tx; f: Fmt; fail: (e: unknown) => void; refresh: () => void; onEdit: () => void }) {
  return (
    <div className="entry">
      <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
        <span style={{ fontWeight: 500 }}>{t.description || (t.kind === "deposit" ? "Deposit" : "Expense")}</span>
        <span className="small muted">
          {f.date(t.date)} · {t.categoryName}
        </span>
      </span>
      <span className="row" style={{ flexWrap: "nowrap" }}>
        <b className={t.kind === "deposit" ? "num dep" : "num exp"}>{f.money(t.amountCents * (t.kind === "deposit" ? 1 : -1), true)}</b>
        <button className="link quiet" onClick={onEdit} aria-label={`Edit ${t.description || "entry"}`}>
          Edit
        </button>
        <DeleteButton t={t} fail={fail} refresh={refresh} />
      </span>
    </div>
  );
}

/** Inline edit of one entry: same fields and checks as adding. */
function QuickEdit({ t, v, targets, onDone, refresh, lockKind }: { t: Tx; v: TrackerView; targets: Target[]; onDone: () => void; refresh: () => void; lockKind?: boolean }) {
  return (
    <EntryForm
      layout="row"
      trackerId={v.id}
      targets={targets}
      min={v.startDate}
      max={v.endDate ?? undefined}
      lockKind={lockKind}
      initial={{ kind: t.kind, date: t.date, categoryId: t.categoryId, amount: (t.amountCents / 100).toFixed(2), description: t.description }}
      submitLabel="Save"
      autoFocus
      onCancel={onDone}
      onSubmit={async (entry) => {
        await api.updateTransaction(t.id, entry);
        notify("Entry updated");
        onDone();
        refresh();
      }}
    />
  );
}

// ---------- Category entries (itemized and regular) ----------

function ItemsPage(
  props: PageProps & {
    trackerId: string;
    categoryId: string;
    initialSubs: string[];
    goTracker: () => void;
    entryMode: Settings["itemEntry"];
    setEntryMode: (m: Settings["itemEntry"]) => void;
  },
) {
  const { trackerId, categoryId, initialSubs, period, setPeriod, f, rev, fail, refresh, goHome, goTracker, entryMode, setEntryMode } = props;
  const v = useTracker(trackerId, period, rev, fail);
  const [items, setItems] = useState<Tx[]>([]);
  const [sel, setSel] = useState<string[]>(initialSubs);
  const [editTx, setEditTx] = useState<string | null>(null);
  const [from, to] = periodRange(period);
  useEffect(() => {
    api.categoryItems(categoryId, from, to).then(setItems).catch(fail);
  }, [categoryId, from, to, rev, fail]);

  const cat = v?.categories.find((c) => c.id === categoryId);
  if (!v || !cat) return null;
  const itemized = cat.kind === "itemized";
  const hasSubs = cat.kind === "subs";
  const shown = hasSubs && sel.length ? items.filter((t) => sel.includes(t.categoryId)) : items;
  const sum = (list: Tx[]) => ({
    depositsCents: list.filter((t) => t.kind === "deposit").reduce((a, t) => a + t.amountCents, 0),
    expensesCents: list.filter((t) => t.kind === "expense").reduce((a, t) => a + t.amountCents, 0),
  });
  const total = amountOf(sum(shown), f);
  const selNames = cat.subs.filter((s) => sel.includes(s.id)).map((s) => s.name);
  const targets: Target[] = hasSubs ? cat.subs.map((s) => ({ id: s.id, label: s.name, itemized: false })) : [{ id: cat.id, label: cat.name, itemized }];
  const firstTarget = hasSubs ? (sel[0] ?? cat.subs[0]?.id ?? "") : cat.id;
  const defaultKind: TxKind = cat.expensesCents === 0 && cat.depositsCents > 0 ? "deposit" : "expense";
  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <Crumbs items={[...trail(v, goHome, goTracker), { label: cat.name }]} />
        <div className="row between">
          <div className="row" style={{ alignItems: "baseline", gap: 12 }}>
            <h1 style={{ fontSize: 28 }}>{cat.name}</h1>
            {itemized && <span className="badge itemized">Itemized</span>}
            <span className="muted">
              {shown.length} {itemized ? (shown.length === 1 ? "item" : "items") : shown.length === 1 ? "entry" : "entries"} · <span className={total.cls}>{total.text}</span>
              {selNames.length > 0 && ` in ${selNames.join(", ")}`}
            </span>
          </div>
          {itemized && (
            <div className="seg" role="group" aria-label="Entry mode">
              <button aria-pressed={entryMode === "single"} onClick={() => setEntryMode("single")}>
                One at a time
              </button>
              <button aria-pressed={entryMode === "grid"} onClick={() => setEntryMode("grid")}>
                Quick grid
              </button>
            </div>
          )}
        </div>
      </div>

      <PeriodBar period={period} setPeriod={setPeriod} />

      {hasSubs && (
        <div className="chips" role="group" aria-label="Filter by subcategory">
          <button className="chip-btn" aria-pressed={sel.length === 0} onClick={() => setSel([])}>
            All <span className="chip-total">{amountOf(sum(items), f).text}</span>
          </button>
          {cat.subs.map((s) => (
            <button key={s.id} className="chip-btn" aria-pressed={sel.includes(s.id)} onClick={() => toggle(s.id)}>
              {s.name} <span className="chip-total">{amountOf(sum(items.filter((t) => t.categoryId === s.id)), f).text}</span>
            </button>
          ))}
        </div>
      )}

      {itemized && entryMode === "grid" ? (
        <ItemGrid view={v} cat={cat} f={f} onSaved={refresh} />
      ) : (
        <section className="card" aria-label={itemized ? "Add item" : "Add entry"}>
          <EntryForm
            key={firstTarget}
            layout="row"
            trackerId={v.id}
            targets={targets}
            categoryLabel="Subcategory"
            lockKind={itemized}
            min={v.startDate}
            max={v.endDate ?? undefined}
            initial={{ kind: itemized ? "expense" : defaultKind, date: defaultDate(v.startDate, v.endDate), categoryId: firstTarget, amount: "", description: "" }}
            submitLabel={itemized ? "Add item" : "Add entry"}
            resetAfter
            onSubmit={async (entry) => {
              await api.addTransaction(entry);
              notify(entryNotice(entry.kind, entry.amountCents));
              refresh();
            }}
          />
        </section>
      )}

      <section className="card panel" aria-label="Entries">
        {shown.length === 0 && (
          <div className="empty" style={{ borderTop: 0 }}>
            Nothing logged {sel.length ? `in ${selNames.join(", ")} ` : ""}in this period.
          </div>
        )}
        {shown.length > 0 && (
          <div className="table-box">
            <table style={{ minWidth: 560 }}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Description</th>
                  {hasSubs && <th>Subcategory</th>}
                  <th style={{ textAlign: "right" }}>Amount</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((t) =>
                  editTx === t.id ? (
                    <tr key={t.id} className="editing">
                      <td colSpan={hasSubs ? 5 : 4} style={{ padding: 0 }}>
                        <QuickEdit t={t} v={v} targets={targets} lockKind={itemized} onDone={() => setEditTx(null)} refresh={refresh} />
                      </td>
                    </tr>
                  ) : (
                    <tr key={t.id}>
                      <td style={{ whiteSpace: "nowrap", color: "var(--text-2)" }}>{f.date(t.date)}</td>
                      <td style={{ fontWeight: 500 }}>{t.description || <span className="muted">{itemized ? "Item" : "—"}</span>}</td>
                      {hasSubs && <td>{t.categoryName.split(" · ")[1] ?? ""}</td>}
                      <td style={{ textAlign: "right" }}>
                        <b className={t.kind === "deposit" ? "num dep" : "num exp"}>{t.kind === "deposit" ? f.money(t.amountCents, true) : f.money(t.amountCents)}</b>
                      </td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <span className="row" style={{ justifyContent: "flex-end", flexWrap: "nowrap" }}>
                          <button className="link quiet" onClick={() => setEditTx(t.id)} aria-label={`Edit ${t.description || "entry"}`}>
                            Edit
                          </button>
                          <DeleteButton t={t} fail={fail} refresh={refresh} />
                        </span>
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

// ---------- Settings ----------

function GoogleSection({ google, setGoogle, f, onImported }: { google: GoogleCtl; setGoogle: (g: GoogleStatus) => void; f: Fmt; onImported: (trackerId: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [remote, setRemote] = useState<RemoteBook[] | null>(null);
  const [confirmOut, setConfirmOut] = useState(false);

  const act = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    }
    setBusy(null);
  };
  const disconnect = () =>
    act("Disconnecting…", async () => {
      await api.googleDisconnect();
      setGoogle({ configured: google.configured, email: null });
      setRemote(null);
      setConfirmOut(false);
    });
  const find = () => act("Looking in your Google Drive…", async () => setRemote(await api.discoverBooks()));
  const add = (r: RemoteBook) => act(`Adding ${r.name}…`, async () => onImported(await api.importBook(r.id)));

  return (
    <section className="card book-card" aria-label="Google account">
      <div>
        <h2 style={{ fontSize: 16 }}>Google account</h2>
        <span className="muted" style={{ fontSize: 13 }}>
          Your sign-in is kept in this device's keychain. The app can only see spreadsheets it created.
        </span>
      </div>

      {!google.configured ? (
        <div className="note-box">
          Google isn't set up in this build yet. Put the OAuth client file at <code>src-tauri/google-client.json</code> and restart the app.
        </div>
      ) : !google.email ? (
        <div className="row between">
          <span style={{ fontWeight: 500 }}>{google.connecting ? "Finish signing in in your browser…" : "Not connected"}</span>
          <button className={google.connecting ? "btn" : "btn primary"} onClick={google.connecting ? google.cancel : () => google.connect()}>
            {google.connecting ? "Cancel" : "Connect Google"}
          </button>
        </div>
      ) : (
        <>
          <div className="row between">
            <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span className="small muted">Connected as</span>
              <span style={{ fontWeight: 500 }}>{google.email}</span>
            </span>
            {confirmOut ? (
              <span className="row">
                <span className="small muted">Google books stay on this device but stop syncing.</span>
                <button className="btn danger" disabled={!!busy} onClick={disconnect}>
                  Disconnect
                </button>
                <button className="btn" onClick={() => setConfirmOut(false)}>
                  Cancel
                </button>
              </span>
            ) : (
              <button className="btn" onClick={() => setConfirmOut(true)}>
                Disconnect
              </button>
            )}
          </div>
          <div className="local-note" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="row between">
              <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <b>Books in your Google Drive</b>
                <span className="muted small">Add books you created on another device.</span>
              </span>
              <button className="btn" disabled={!!busy} onClick={find}>
                {remote ? "Look again" : "Find my books"}
              </button>
            </div>
            {remote?.length === 0 && <span className="muted small">No Finance Tracker books found in this Google account.</span>}
            {remote && remote.length > 0 && (
              <div className="book-list">
                {remote.map((r) => (
                  <div key={r.id} className="book-row" style={{ cursor: "default" }}>
                    <span style={{ flex: 1, display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                      <b>{r.name}</b>
                      <span className="small muted">
                        {r.startDate ? `${f.date(r.startDate)} – ${r.endDate ? f.date(r.endDate) : "ongoing"}` : ""}
                        {r.modified ? ` · edited ${new Date(r.modified).toLocaleDateString()}` : ""}
                      </span>
                    </span>
                    {r.added ? (
                      <span className="small muted">On this device</span>
                    ) : (
                      <button className="btn" disabled={!!busy} onClick={() => add(r)}>
                        Add to this device
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
      {busy && google.email && <span className="small muted">{busy}</span>}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
    </section>
  );
}

function SettingsPage({
  settings,
  saveSetting,
  books,
  f,
  onOpenBook,
  google,
  setGoogle,
  onImported,
}: {
  settings: Settings;
  saveSetting: (k: keyof Settings, v: string) => void;
  books: Book[];
  f: Fmt;
  onOpenBook: (b: Book) => void;
  google: GoogleCtl;
  setGoogle: (g: GoogleStatus) => void;
  onImported: (trackerId: string) => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, maxWidth: 760 }}>
      <h1 style={{ fontSize: 28 }}>Settings</h1>

      <GoogleSection google={google} setGoogle={setGoogle} f={f} onImported={onImported} />

      <section className="card book-card" aria-label="Appearance">
        <div>
          <h2 style={{ fontSize: 16 }}>Appearance</h2>
          <span className="muted" style={{ fontSize: 13 }}>
            Saved on this device only.
          </span>
        </div>
        <div className="row between">
          <span style={{ fontWeight: 500 }}>Theme</span>
          <div className="seg" role="group" aria-label="Theme">
            {(["light", "dark", "system"] as const).map((t) => (
              <button key={t} aria-pressed={settings.theme === t} onClick={() => saveSetting("theme", t)}>
                {t[0].toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
        </div>
        <label className="row between local-note">
          <span style={{ fontWeight: 500 }}>Currency</span>
          <select value={settings.currency} onChange={(e) => saveSetting("currency", e.target.value)}>
            <option value="USD">US Dollar ($)</option>
            <option value="EUR">Euro (€)</option>
            <option value="GBP">British Pound (£)</option>
            <option value="CAD">Canadian Dollar (CA$)</option>
            <option value="AUD">Australian Dollar (A$)</option>
            <option value="INR">Indian Rupee (₹)</option>
            <option value="JPY">Japanese Yen (¥)</option>
          </select>
        </label>
        <label className="row between local-note">
          <span style={{ fontWeight: 500 }}>Date format</span>
          <select value={settings.dateFormat} onChange={(e) => saveSetting("dateFormat", e.target.value)}>
            <option value="MMM D, YYYY">Nov 3, 2026</option>
            <option value="D MMM YYYY">3 Nov 2026</option>
            <option value="YYYY-MM-DD">2026-11-03</option>
          </select>
        </label>
      </section>

      <section className="card book-card" aria-label="Books">
        <div>
          <h2 style={{ fontSize: 16 }}>Books</h2>
          <span className="muted" style={{ fontSize: 13 }}>
            Choose a book to rename it, change its timeframe, back it up to Google Sheets or remove it.
          </span>
        </div>
        {books.length === 0 && <span className="muted">No books yet.</span>}
        {books.length > 0 && (
          <div className="book-list">
            {books.map((b) => (
              <button key={b.id} className="book-row" onClick={() => onOpenBook(b)}>
                <span style={{ flex: 1, display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                  <b>{b.name}</b>
                  <span className="small muted">
                    {timeframe(b, f)} · {b.trackers.length} tracker{b.trackers.length === 1 ? "" : "s"}
                  </span>
                </span>
                <span className={b.isGoogle ? "badge google" : "badge local"}>{b.isGoogle ? "Google Sheets" : "On this device"}</span>
                <span className="muted" aria-hidden="true">
                  ›
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="card book-card row between" style={{ flexDirection: "row" }} aria-label="About">
        <span style={{ fontWeight: 500 }}>Finance Tracker</span>
        <span className="muted">Version {version}</span>
      </section>
    </div>
  );
}


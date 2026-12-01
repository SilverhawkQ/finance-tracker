import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "./styles.css";
import { api, DEFAULT_SETTINGS, errText, fmtDate, fmtMoney, monthLabel, monthRange, openSheet, parseCents, shiftMonth, thisMonth } from "./api";
import type { Book, Category, GoogleStatus, RemoteBook, Settings, TrackerView, Tx } from "./api";
import { BookDialog, defaultDate, EditCategoryDialog, EntryDialog, NewBookDialog, NewCategoryDialog } from "./Dialogs";
import { ItemGrid } from "./ItemGrid";

type View = { k: "home" } | { k: "tracker"; id: string } | { k: "items"; trackerId: string; categoryId: string } | { k: "settings" };
type Period = { mode: "month"; ym: string } | { mode: "all" } | { mode: "custom"; from: string; to: string };
type Dialog =
  | null
  | { k: "book" }
  | { k: "category"; tracker: TrackerView }
  | { k: "editCategory"; tracker: TrackerView; cat: Category }
  | { k: "entry"; tracker: TrackerView; kind: "deposit" | "expense" }
  | { k: "bookSettings"; book: Book };
export type Fmt = { money: (cents: number, sign?: boolean) => string; date: (iso: string) => string };

function periodRange(p: Period): [string, string] {
  if (p.mode === "month") return monthRange(p.ym);
  if (p.mode === "custom") return [p.from, p.to];
  return ["0000-01-01", "9999-12-31"];
}
const net = (d: number, e: number) => d - e;
const timeframe = (b: { startDate: string; endDate: string | null }, f: Fmt) => `${f.date(b.startDate)} – ${b.endDate ? f.date(b.endDate) : "ongoing"}`;

// ---------- icons (inline, stroke) ----------
const Icon = ({ d, size = 16 }: { d: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
const PLUS = "M12 5v14M5 12h14";
const CHART = "M3 3v18h18M7 15l4-4 3 3 5-6";
const BOOK = "M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5";
const WALLET = "M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 10h18M16 15h2";
const GEAR = "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1";
const MOON = "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z";
const SUN = "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4";
const HOME = "M3 10l9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z";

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

/** Dashboard / Book [/ Tracker]. The tracker level is skipped when it has the book's name (a book's first tracker does). */
function trail(v: TrackerView, goHome: () => void, goTracker?: () => void) {
  const same = v.name.toLowerCase() === v.bookName.toLowerCase();
  return [
    { label: "Dashboard", onClick: goHome },
    { label: v.bookName, onClick: same ? goTracker : undefined },
    ...(same ? [] : [{ label: v.name, onClick: goTracker }]),
  ];
}

function Crumbs({ items }: { items: { label: string; onClick?: () => void }[] }) {
  return (
    <nav className="crumbs" aria-label="Breadcrumb">
      {items.map((it, i) => (
        <Fragment key={i}>
          {i > 0 && <span aria-hidden="true">/</span>}
          {it.onClick ? (
            <button className="link" onClick={it.onClick}>
              {it.label}
            </button>
          ) : (
            <span>{it.label}</span>
          )}
        </Fragment>
      ))}
    </nav>
  );
}

export default function App() {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [books, setBooks] = useState<Book[]>([]);
  const [view, setView] = useState<View>({ k: "home" });
  const [period, setPeriod] = useState<Period>({ mode: "month", ym: thisMonth() });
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

  const runSync = useCallback(async (all: boolean) => {
    if (!emailRef.current) return;
    setSync((s) => ({ ...s, busy: true }));
    const errors = await api.syncBooks(all).catch((e) => [errText(e)]);
    setSync({ busy: false, error: errors[0] ?? null });
    if (errors.length) setError(`Sync failed. ${errors[0]}`);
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
    api.googleStatus().then(setGoogle).catch(fail);
  }, [fail]);
  useEffect(() => {
    if (google.email) runSync(true); // pull changes made in Sheets or on other devices
  }, [google.email, runSync]);

  const push = async (bookId: string) => {
    setSync((s) => ({ ...s, busy: true }));
    try {
      await api.pushBook(bookId);
      setSync({ busy: false, error: null });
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

  const [homeFrom, homeTo] = monthRange(thisMonth());
  useEffect(() => {
    api.listBooks(homeFrom, homeTo).then(setBooks).catch(fail);
  }, [rev, homeFrom, homeTo, fail]);

  const saveSetting = (key: keyof Settings, value: string) => {
    setSettings((s) => ({ ...s, [key]: value }));
    api.setSetting(key, value).catch(fail);
  };
  const f: Fmt = {
    money: (c, sign) => fmtMoney(c, settings.currency, sign),
    date: (iso) => fmtDate(iso, settings.dateFormat),
  };
  const openTracker = (id: string) => setView({ k: "tracker", id });
  const closeAndRefresh = () => {
    setDialog(null);
    refresh();
  };

  return (
    <div className="shell">
    <TitleBar />
    <div className="app">
      <nav className="side" aria-label="Books and trackers">
        <button className="brand" onClick={() => setView({ k: "home" })}>
          <span className="brand-mark">
            <Icon d={CHART} size={18} />
          </span>
          Finance Tracker
        </button>
        <div className="side-scroll">
          <button className={view.k === "home" ? "nav-item active" : "nav-item"} onClick={() => setView({ k: "home" })}>
            <Icon d={HOME} /> Dashboard
          </button>
          <span className="label">Books</span>
          {books.length === 0 && <span className="muted small" style={{ padding: "0 8px" }}>No books yet.</span>}
          {books.map((b) => (
            <div key={b.id} className="book-nav">
              <div className="book-nav-head">
                <span className="book-icon">
                  <Icon d={BOOK} />
                </span>
                <span style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                  <b style={{ fontSize: 15 }}>{b.name}</b>
                  <span className="row" style={{ gap: 6 }}>
                    <span className={b.isGoogle ? "badge google" : "badge local"}>{b.isGoogle ? "Google Sheets" : "On this device"}</span>
                    <span className="small muted">{timeframe(b, f)}</span>
                  </span>
                </span>
              </div>
              <div className="book-nav-list">
                {b.trackers.map((t) => {
                  const active = (view.k === "tracker" && view.id === t.id) || (view.k === "items" && view.trackerId === t.id);
                  return (
                    <button key={t.id} className={active ? "nav-item active" : "nav-item"} onClick={() => openTracker(t.id)}>
                      <Icon d={WALLET} />
                      {t.name}
                    </button>
                  );
                })}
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
                <span className="muted">{sync.busy ? "Syncing…" : sync.error ? "Sync failed" : "Synced"}</span>
                {!sync.busy && (
                  <button className="link small" onClick={() => runSync(true)}>
                    Sync now
                  </button>
                )}
              </span>
            </>
          ) : (
            <span className="row between">
              <span style={{ fontWeight: 500 }}>Not connected</span>
              <button className="link small" onClick={() => setView({ k: "settings" })}>
                Connect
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
            <Home books={books} f={f} open={openTracker} onNewBook={() => setDialog({ k: "book" })} connected={!!google.email} busy={sync.busy} onPush={push} />
          )}
          {view.k === "tracker" && (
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
              openItems={(categoryId) => setView({ k: "items", trackerId: view.id, categoryId })}
              onDialog={setDialog}
            />
          )}
          {view.k === "items" && (
            <ItemsPage
              trackerId={view.trackerId}
              categoryId={view.categoryId}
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
              onOpenBook={(book) => setDialog({ k: "bookSettings", book })}
              google={google}
              setGoogle={setGoogle}
              onImported={(trackerId) => {
                setRev((r) => r + 1);
                openTracker(trackerId);
              }}
            />
          )}
        </div>
      </main>

      {dialog?.k === "bookSettings" && <BookDialog b={dialog.book} connected={!!google.email} onClose={closeDialog} onChanged={closeAndRefresh} />}
      {dialog?.k === "editCategory" && <EditCategoryDialog tracker={dialog.tracker} cat={dialog.cat} onClose={closeDialog} onSaved={closeAndRefresh} />}
      {dialog?.k === "book" && (
        <NewBookDialog
          books={books}
          connected={!!google.email}
          onClose={closeDialog}
          onCreated={(id, pushError) => {
            setDialog(null);
            refresh();
            openTracker(id);
            if (pushError) setError(`The book was saved on this device, but the spreadsheet couldn't be created. ${pushError}`);
          }}
        />
      )}
      {dialog?.k === "category" && (
        <NewCategoryDialog
          tracker={dialog.tracker}
          onClose={closeDialog}
          onCreated={() => {
            setDialog(null);
            refresh();
          }}
        />
      )}
      {dialog?.k === "entry" && (
        <EntryDialog
          tracker={dialog.tracker}
          initialKind={dialog.kind}
          onClose={closeDialog}
          onSaved={() => {
            setDialog(null);
            refresh();
          }}
        />
      )}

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
  connected,
  busy,
  onPush,
}: {
  books: Book[];
  f: Fmt;
  open: (id: string) => void;
  onNewBook: () => void;
  connected: boolean;
  busy: boolean;
  onPush: (bookId: string) => void;
}) {
  return (
    <>
      <div className="row between" style={{ alignItems: "flex-end" }}>
        <div>
          <h1 style={{ fontSize: 28 }}>Dashboard</h1>
          <p className="muted" style={{ margin: "4px 0 0" }}>
            {monthLabel(thisMonth())}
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
            A book holds one or more trackers, such as Checking or Savings, over a timeframe you choose.
          </p>
          <button className="btn big primary" onClick={onNewBook}>
            <Icon d={PLUS} /> New book
          </button>
        </section>
      )}
      {books.map((b) => (
        <section key={b.id} className="card book-card">
          <div className="row">
            <h2 style={{ fontSize: 16 }}>{b.name}</h2>
            <span className={b.isGoogle ? "badge google" : "badge local"}>{b.isGoogle ? "Google Sheets" : "On this device"}</span>
            <span className="muted" style={{ fontSize: 13 }}>
              {timeframe(b, f)}
            </span>
          </div>
          <div className="grid-cards">
            {b.trackers.map((t) => (
              <button key={t.id} className="tracker-card" onClick={() => open(t.id)}>
                <span className="row between" style={{ width: "100%" }}>
                  <b style={{ fontSize: 17 }}>{t.name}</b>
                  <span className="muted" aria-hidden="true">
                    ›
                  </span>
                </span>
                <Stats d={t.depositsCents} e={t.expensesCents} f={f} />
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
                {connected ? "Saved only on this device. Push it to Google Sheets to back it up and sync it." : "Saved only on this device. Connect Google in Settings to back it up."}
              </span>
              <button className="btn outline-blue" disabled={!connected || busy} onClick={() => onPush(b.id)}>
                {busy ? "Syncing…" : "Push to Google Sheets"}
              </button>
            </div>
          )}
        </section>
      ))}
    </>
  );
}

function Stats({ d, e, f }: { d: number; e: number; f: Fmt }) {
  return (
    <span className="stats">
      <span className="stat">
        <span className="small muted">Deposits</span>
        <b className="dep num">{f.money(d, true)}</b>
      </span>
      <span className="stat">
        <span className="small muted">Expenses</span>
        <b className="num">{f.money(e)}</b>
      </span>
      <span className="stat">
        <span className="small muted">Net</span>
        <b className="num">{f.money(net(d, e), true)}</b>
      </span>
    </span>
  );
}

// ---------- Period selector ----------

function PeriodBar({ period, setPeriod }: { period: Period; setPeriod: (p: Period) => void }) {
  const [from, to] = periodRange(period);
  return (
    <div className="row" style={{ gap: 12 }}>
      <div className="seg" role="group" aria-label="Period">
        <button aria-pressed={period.mode === "month"} onClick={() => setPeriod({ mode: "month", ym: thisMonth() })}>
          Month
        </button>
        <button aria-pressed={period.mode === "custom"} onClick={() => setPeriod({ mode: "custom", from: monthRange(thisMonth())[0], to: monthRange(thisMonth())[1] })}>
          Custom range
        </button>
        <button aria-pressed={period.mode === "all"} onClick={() => setPeriod({ mode: "all" })}>
          Whole timeframe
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
          <input type="date" aria-label="From" value={from} max={to} onChange={(e) => e.target.value && setPeriod({ mode: "custom", from: e.target.value, to })} />
          <span className="muted">to</span>
          <input type="date" aria-label="To" value={to} min={from} onChange={(e) => e.target.value && setPeriod({ mode: "custom", from, to: e.target.value })} />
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

function TrackerPage(props: PageProps & { id: string; openItems: (categoryId: string) => void; onDialog: (d: Dialog) => void }) {
  const { id, period, setPeriod, f, rev, fail, refresh, goHome, openItems, onDialog } = props;
  const v = useTracker(id, period, rev, fail);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState(false);
  if (!v) return null;
  const addCategory = () => onDialog({ k: "category", tracker: v });

  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <Crumbs items={trail(v, goHome)} />
        <div className="row between">
          <h1 style={{ fontSize: 28 }}>{v.name}</h1>
          <div className="row">
            <button className="btn big outline-blue" onClick={() => onDialog({ k: "entry", tracker: v, kind: "deposit" })}>
              + Deposit
            </button>
            <button className="btn big primary" onClick={() => onDialog({ k: "entry", tracker: v, kind: "expense" })}>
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
          <b className="num">{f.money(v.expensesCents)}</b>
        </div>
        <div className="card tile">
          <span className="small muted">Net</span>
          <b className="num">{f.money(net(v.depositsCents, v.expensesCents), true)}</b>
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
              onOpen={() => (editing ? onDialog({ k: "editCategory", tracker: v, cat: c }) : openItems(c.id))}
            />
          ))}
        </section>

        <section className="card panel" style={{ flex: "2 1 300px" }} aria-label="Recent entries">
          <div className="panel-head">
            <h2>Recent entries</h2>
          </div>
          {v.recent.length === 0 && <div className="empty">Nothing logged in this period.</div>}
          {v.recent.map((t) => (
            <EntryRow key={t.id} t={t} f={f} fail={fail} refresh={refresh} />
          ))}
        </section>
      </div>
    </>
  );
}

function amountOf(c: { depositsCents: number; expensesCents: number }, f: Fmt) {
  // Show deposits for income-style categories, otherwise what was spent.
  return c.expensesCents === 0 && c.depositsCents > 0
    ? { text: f.money(c.depositsCents, true), cls: "num dep" }
    : { text: f.money(c.expensesCents), cls: "num" };
}

function CategoryRow({ c, f, editing, expanded, onToggle, onOpen }: { c: Category; f: Fmt; editing: boolean; expanded: boolean; onToggle: () => void; onOpen: () => void }) {
  const a = amountOf(c, f);
  if (editing)
    return (
      <button className="cat-row" onClick={onOpen}>
        <span style={{ flex: 1, display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 500 }}>{c.name}</span>
          <span className="small muted">
            {c.kind === "subs" ? c.subs.map((s) => s.name).join(", ") : c.kind === "itemized" ? "Itemized" : "Simple"}
          </span>
        </span>
        <span className="link">Edit</span>
      </button>
    );
  const hasSubs = c.kind === "subs";
  return (
    <div>
      <div className="row" style={{ gap: 0, flexWrap: "nowrap" }}>
        <button className="cat-row" onClick={hasSubs ? onToggle : onOpen} aria-expanded={hasSubs ? expanded : undefined}>
          <span style={{ flex: 1, display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span style={{ fontWeight: 500 }}>{c.name}</span>
            {c.kind === "itemized" && <span className="badge itemized">Itemized · {c.count}</span>}
          </span>
          <b className={a.cls}>{a.text}</b>
          <span className="muted" style={{ width: 16 }} aria-hidden="true">
            {hasSubs ? (expanded ? "▾" : "▸") : "›"}
          </span>
        </button>
      </div>
      {hasSubs && expanded && (
        <div className="subs">
          {c.subs.map((s) => (
            <div key={s.id} className="row between">
              <span>{s.name}</span>
              <span className={amountOf(s, f).cls}>{amountOf(s, f).text}</span>
            </div>
          ))}
          <button className="link" style={{ alignSelf: "flex-start", fontSize: 13 }} onClick={onOpen}>
            See all {c.name} entries
          </button>
        </div>
      )}
    </div>
  );
}

function EntryRow({ t, f, fail, refresh, showCategory = true }: { t: Tx; f: Fmt; fail: (e: unknown) => void; refresh: () => void; showCategory?: boolean }) {
  const [confirm, setConfirm] = useState(false);
  const del = () => api.deleteTransaction(t.id).then(refresh).catch(fail);
  return (
    <div className="entry">
      <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
        <span style={{ fontWeight: 500 }}>{t.description || (t.kind === "deposit" ? "Deposit" : "Expense")}</span>
        <span className="small muted">
          {f.date(t.date)}
          {showCategory ? ` · ${t.categoryName}` : ""}
          {t.note ? ` · ${t.note}` : ""}
        </span>
      </span>
      <span className="row" style={{ flexWrap: "nowrap" }}>
        <b className={t.kind === "deposit" ? "num dep" : "num"}>{f.money(t.amountCents * (t.kind === "deposit" ? 1 : -1), t.kind === "deposit")}</b>
        {confirm ? (
          <>
            <button className="btn danger" onClick={del}>
              Delete
            </button>
            <button className="btn" onClick={() => setConfirm(false)}>
              Keep
            </button>
          </>
        ) : (
          <button className="link" style={{ color: "var(--muted)", fontSize: 13 }} onClick={() => setConfirm(true)} aria-label={`Delete ${t.description || "entry"}`}>
            Delete
          </button>
        )}
      </span>
    </div>
  );
}

// ---------- Category entries (itemized and regular) ----------

function ItemsPage(
  props: PageProps & { trackerId: string; categoryId: string; goTracker: () => void; entryMode: Settings["itemEntry"]; setEntryMode: (m: Settings["itemEntry"]) => void },
) {
  const { trackerId, categoryId, period, setPeriod, f, rev, fail, refresh, goHome, goTracker, entryMode, setEntryMode } = props;
  const v = useTracker(trackerId, period, rev, fail);
  const [items, setItems] = useState<Tx[]>([]);
  const [from, to] = periodRange(period);
  useEffect(() => {
    api.categoryItems(categoryId, from, to).then(setItems).catch(fail);
  }, [categoryId, from, to, rev, fail]);

  const cat = v?.categories.find((c) => c.id === categoryId);
  if (!v || !cat) return null;
  const itemized = cat.kind === "itemized";

  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <Crumbs items={[...trail(v, goHome, goTracker), { label: cat.name }]} />
        <div className="row between">
          <div className="row" style={{ alignItems: "baseline", gap: 12 }}>
            <h1 style={{ fontSize: 28 }}>{cat.name}</h1>
            {itemized && <span className="badge itemized">Itemized</span>}
            <span className="muted">
              {items.length} {itemized ? "items" : "entries"} · {amountOf(cat, f).text}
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

      {itemized && entryMode === "grid" ? <ItemGrid view={v} cat={cat} f={f} onSaved={refresh} /> : <AddInline view={v} cat={cat} refresh={refresh} />}

      <section className="card panel" aria-label="Entries">
        {items.length === 0 && <div className="empty" style={{ borderTop: 0 }}>Nothing logged in this period.</div>}
        {items.length > 0 && (
          <div className="table-box">
            <table style={{ minWidth: 560 }}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>{itemized ? "Item" : "Description"}</th>
                  {cat.kind === "subs" && <th>Subcategory</th>}
                  <th>Note</th>
                  <th style={{ textAlign: "right" }}>Amount</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((t) => (
                  <ItemRow key={t.id} t={t} f={f} itemized={itemized} showSub={cat.kind === "subs"} fail={fail} refresh={refresh} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function ItemRow({ t, f, itemized, showSub, fail, refresh }: { t: Tx; f: Fmt; itemized: boolean; showSub: boolean; fail: (e: unknown) => void; refresh: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <tr>
      <td style={{ whiteSpace: "nowrap", color: "var(--text-2)" }}>{f.date(t.date)}</td>
      <td style={{ fontWeight: 500 }}>{t.description || <span className="muted">{itemized ? "Item" : "—"}</span>}</td>
      {showSub && <td>{t.categoryName.split(" · ")[1] ?? ""}</td>}
      <td className="muted">{t.note}</td>
      <td style={{ textAlign: "right" }}>
        <b className={t.kind === "deposit" ? "num dep" : "num"}>{t.kind === "deposit" ? f.money(t.amountCents, true) : f.money(t.amountCents)}</b>
      </td>
      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
        {confirm ? (
          <span className="row" style={{ justifyContent: "flex-end", flexWrap: "nowrap" }}>
            <button className="btn danger" onClick={() => api.deleteTransaction(t.id).then(refresh).catch(fail)}>
              Delete
            </button>
            <button className="btn" onClick={() => setConfirm(false)}>
              Keep
            </button>
          </span>
        ) : (
          <button className="link" style={{ color: "var(--muted)", fontSize: 13 }} onClick={() => setConfirm(true)} aria-label={`Delete ${t.description || "entry"}`}>
            Delete
          </button>
        )}
      </td>
    </tr>
  );
}

function AddInline({ view, cat, refresh }: { view: TrackerView; cat: Category; refresh: () => void }) {
  const itemized = cat.kind === "itemized";
  const [kind, setKind] = useState<"deposit" | "expense">(cat.expensesCents === 0 && cat.depositsCents > 0 ? "deposit" : "expense");
  const [date, setDate] = useState(defaultDate(view.startDate, view.endDate));
  const [sub, setSub] = useState(cat.subs[0]?.id ?? "");
  const [desc, setDesc] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cents = parseCents(amount);
    if (cents === null) return setError("Enter an amount like 12.50");
    try {
      await api.addTransaction({
        trackerId: view.id,
        categoryId: cat.kind === "subs" ? sub : cat.id,
        date,
        kind: itemized ? "expense" : kind,
        amountCents: cents,
        description: desc,
        note,
      });
      setDesc("");
      setAmount("");
      setNote("");
      setError(null);
      refresh();
    } catch (err) {
      setError(errText(err));
    }
  };

  return (
    <form className="card" onSubmit={submit} aria-label={itemized ? "Add item" : "Add entry"}>
      <div className="form-row">
        {!itemized && (
          <div className="seg" role="group" aria-label="Type">
            <button type="button" aria-pressed={kind === "expense"} onClick={() => setKind("expense")}>
              Expense
            </button>
            <button type="button" aria-pressed={kind === "deposit"} onClick={() => setKind("deposit")}>
              Deposit
            </button>
          </div>
        )}
        <label className="field" style={{ flex: "0 1 160px" }}>
          Date
          <input type="date" required value={date} min={view.startDate} max={view.endDate ?? undefined} onChange={(e) => setDate(e.target.value)} />
        </label>
        {cat.kind === "subs" && (
          <label className="field" style={{ flex: "0 1 160px" }}>
            Subcategory
            <select value={sub} onChange={(e) => setSub(e.target.value)}>
              {cat.subs.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field" style={{ flex: "2 1 180px" }}>
          {itemized ? "Item (optional)" : "Description (optional)"}
          <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="What was it?" />
        </label>
        <label className="field" style={{ flex: "0 1 120px" }}>
          {itemized ? "Cost" : "Amount"}
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
        </label>
        <label className="field" style={{ flex: "2 1 180px" }}>
          Note (optional)
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note" />
        </label>
        <button type="submit" className="btn big primary">
          {itemized ? "Add item" : "Add entry"}
        </button>
      </div>
      {error && (
        <div style={{ padding: "0 20px 16px" }}>
          <p role="alert" className="form-error">
            {error}
          </p>
        </div>
      )}
    </form>
  );
}

// ---------- Settings ----------

function GoogleSection({ google, setGoogle, f, onImported }: { google: GoogleStatus; setGoogle: (g: GoogleStatus) => void; f: Fmt; onImported: (trackerId: string) => void }) {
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
  const connect = () => act("Finish signing in in your browser…", async () => setGoogle({ ...google, email: await api.googleConnect() }));
  const disconnect = () =>
    act("Disconnecting…", async () => {
      await api.googleDisconnect();
      setGoogle({ ...google, email: null });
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
          <span style={{ fontWeight: 500 }}>Not connected</span>
          <button className="btn primary" disabled={!!busy} onClick={connect}>
            {busy ?? "Connect Google"}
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
  google: GoogleStatus;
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
            Choose a book to rename it, change its timeframe, push it to Google Sheets or remove it.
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
        <span className="muted">Version 0.1.0 (prototype)</span>
      </section>
    </div>
  );
}


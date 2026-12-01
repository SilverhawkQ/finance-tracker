// Asset-tracking trackers: summary with a chart, a spreadsheet-like year grid, a month view, and account management.
import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from "react";
import { api, errText, parseSignedCents } from "./api";
import type { Account, BalanceEdit, NetWorth, NwCell, Side } from "./api";
import type { Fmt } from "./App";
import { Modal } from "./Dialogs";
import { Crumbs, FieldError, Icon, Label, notify, PLUS, trail } from "./ui";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad2 = (n: number) => String(n).padStart(2, "0");
const monthName = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const shortMonth = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1].slice(0, 3)} ${ym.slice(0, 4)}`;
/** Plain editable number, e.g. 7,000.00 */
const plain = (cents: number) => (cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const SIDES: { side: Side; label: string; total: string }[] = [
  { side: "asset", label: "Assets", total: "Total assets" },
  { side: "liability", label: "Liabilities", total: "Total liabilities" },
];

type Save = (edits: BalanceEdit[], message: string) => Promise<void>;
type Tab = "summary" | "year" | "month";

export function NetWorthPage({ id, f, rev, fail, refresh, goHome }: { id: string; f: Fmt; rev: number; fail: (e: unknown) => void; refresh: () => void; goHome: () => void }) {
  const [v, setV] = useState<NetWorth | null>(null);
  const [tab, setTab] = useState<Tab>("summary");
  const [manage, setManage] = useState(false);
  useEffect(() => {
    let live = true;
    api.netWorth(id).then((x) => live && setV(x)).catch(fail);
    return () => {
      live = false;
    };
  }, [id, rev, fail]);
  if (!v) return null;

  const save: Save = async (edits, message) => {
    try {
      await api.setValues(edits);
      notify(message);
      refresh();
    } catch (e) {
      fail(e);
    }
  };

  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <Crumbs items={trail(v, goHome)} />
        <div className="row between">
          <div className="row" style={{ alignItems: "baseline", gap: 12 }}>
            <h1 style={{ fontSize: 28 }}>{v.name}</h1>
            <span className="badge itemized">Asset tracking</span>
          </div>
          <div className="row">
            <div className="seg" role="group" aria-label="View">
              {(["summary", "year", "month"] as Tab[]).map((t) => (
                <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
                  {t === "summary" ? "Summary" : t === "year" ? "Year" : "Month"}
                </button>
              ))}
            </div>
            <button className="btn" onClick={() => setManage(true)}>
              Accounts
            </button>
          </div>
        </div>
      </div>

      {v.accounts.length === 0 ? (
        <section className="card empty-state" style={{ borderTop: 0 }}>
          <b>Add your accounts</b>
          <span className="muted">Assets like Savings, 401K or a brokerage account, and liabilities like a credit card or car loan.</span>
          <button className="btn big primary" onClick={() => setManage(true)}>
            <Icon d={PLUS} /> Add accounts
          </button>
        </section>
      ) : tab === "summary" ? (
        <Summary v={v} f={f} />
      ) : tab === "year" ? (
        <YearGrid v={v} f={f} save={save} fail={fail} />
      ) : (
        <MonthView v={v} f={f} save={save} fail={fail} />
      )}

      {manage && <AccountsDialog v={v} onClose={() => setManage(false)} refresh={refresh} />}
    </>
  );
}

// ---------- editing one value ----------

/** Turns what was typed into a change: blank clears an entered value (it carries over again). */
function editFor(a: Account, month: string, cell: NwCell, typed: string): BalanceEdit | "invalid" | null {
  const t = typed.trim();
  if (t === "") return cell.explicit ? { accountId: a.id, month, cents: null } : null;
  const c = parseSignedCents(t);
  if (c === null) return "invalid";
  if (c === cell.cents) return null; // unchanged (or same as the carried value)
  return { accountId: a.id, month, cents: c };
}

function ValueInput({
  a,
  month,
  cell,
  save,
  fail,
  onEnter,
  cellId,
  onPaste,
}: {
  a: Account;
  month: string;
  cell: NwCell;
  save: Save;
  fail: (e: unknown) => void;
  onEnter?: () => boolean;
  cellId?: string;
  onPaste?: (e: ClipboardEvent<HTMLInputElement>) => void;
}) {
  const shown = cell.explicit && cell.cents !== null ? plain(cell.cents) : "";
  const commit = (el: HTMLInputElement) => {
    if (el.value === shown) return;
    const edit = editFor(a, month, cell, el.value);
    if (edit === "invalid") {
      el.value = shown;
      return fail(`Enter a number like 7000 or 7,000.00 for ${a.name}`);
    }
    if (edit) save([edit], edit.cents === null ? `${a.name} · ${monthName(month)} carries over again` : `Saved · ${a.name}, ${monthName(month)}`);
  };
  return (
    <input
      key={`${a.id}-${month}-${cell.cents}-${cell.explicit}`}
      data-nw={cellId}
      className={cell.explicit ? "nw-input" : "nw-input carried"}
      inputMode="decimal"
      defaultValue={shown}
      placeholder={cell.cents !== null ? plain(cell.cents) : "—"}
      aria-label={`${a.name}, ${monthName(month)}${cell.explicit ? "" : cell.cents !== null ? ", carried over" : ""}`}
      title={cell.explicit ? undefined : cell.cents !== null ? "Carried over from the month before. Type to change it." : undefined}
      onBlur={(e) => commit(e.currentTarget)}
      onPaste={onPaste}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (!onEnter?.()) e.currentTarget.blur();
        }
        if (e.key === "Escape") {
          e.currentTarget.value = shown;
          e.currentTarget.blur();
        }
      }}
    />
  );
}

// ---------- summary ----------

function Delta({ cents, f, goodWhenUp = true, label }: { cents: number; f: Fmt; goodWhenUp?: boolean; label: string }) {
  const cls = cents === 0 ? "muted" : cents > 0 === goodWhenUp ? "dep" : "exp";
  return (
    <span className="small">
      <span className={cls}>{f.money(cents, true)}</span> <span className="muted">{label}</span>
    </span>
  );
}

function Summary({ v, f }: { v: NetWorth; f: Fmt }) {
  const [range, setRange] = useState<"year" | "all">("year");
  const [extra, setExtra] = useState({ assets: false, liabilities: false });
  const last = v.months.length - 1;
  const prev = Math.max(0, last - 1);
  const year = v.months[last].slice(0, 4);
  const yearStart = v.months.findIndex((m) => m.startsWith(year));
  const base = Math.max(0, yearStart - 1); // December of last year when there is one
  const since = base === yearStart ? `since ${shortMonth(v.months[base])}` : `since the start of ${year}`;
  const from = range === "year" ? yearStart : 0;
  const lines = [
    { name: "Net worth", values: v.net.slice(from), cls: "line-net" },
    ...(extra.assets ? [{ name: "Assets", values: v.assets.slice(from), cls: "line-assets" }] : []),
    ...(extra.liabilities ? [{ name: "Liabilities", values: v.liabilities.slice(from), cls: "line-liab" }] : []),
  ];

  return (
    <>
      <div className="tiles">
        <div className="card tile">
          <span className="small muted">Net worth · {monthName(v.months[last])}</span>
          <b className="num">{f.money(v.net[last])}</b>
          {last > 0 && <Delta cents={v.net[last] - v.net[prev]} f={f} label="from last month" />}
          {last > 0 && <Delta cents={v.net[last] - v.net[base]} f={f} label={since} />}
        </div>
        <div className="card tile">
          <span className="small muted">Total assets</span>
          <b className="num dep">{f.money(v.assets[last])}</b>
          {last > 0 && <Delta cents={v.assets[last] - v.assets[prev]} f={f} label="from last month" />}
        </div>
        <div className="card tile">
          <span className="small muted">Total liabilities</span>
          <b className="num exp">{f.money(v.liabilities[last])}</b>
          {last > 0 && <Delta cents={v.liabilities[last] - v.liabilities[prev]} f={f} goodWhenUp={false} label="from last month" />}
        </div>
      </div>

      <section className="card panel" aria-label="Net worth chart">
        <div className="panel-head" style={{ flexWrap: "wrap", gap: 8 }}>
          <h2>Net worth by month</h2>
          <span className="row" style={{ gap: 12 }}>
            <label className="check">
              <input type="checkbox" checked={extra.assets} onChange={(e) => setExtra({ ...extra, assets: e.target.checked })} /> Assets
            </label>
            <label className="check">
              <input type="checkbox" checked={extra.liabilities} onChange={(e) => setExtra({ ...extra, liabilities: e.target.checked })} /> Liabilities
            </label>
            <div className="seg" role="group" aria-label="Chart range">
              <button aria-pressed={range === "year"} onClick={() => setRange("year")}>
                This year
              </button>
              <button aria-pressed={range === "all"} onClick={() => setRange("all")}>
                Whole timeframe
              </button>
            </div>
          </span>
        </div>
        <div style={{ padding: "4px 20px 16px" }}>
          <LineChart labels={v.months.slice(from)} lines={lines} f={f} />
        </div>
      </section>

      <div className="panels">
        {SIDES.map(({ side, label, total }) => {
          const items = v.accounts
            .map((a, i) => ({ a, cents: v.cells[i][last].cents ?? 0 }))
            .filter((x) => x.a.side === side)
            .sort((x, y) => y.cents - x.cents);
          const sum = side === "asset" ? v.assets[last] : v.liabilities[last];
          return (
            <section key={side} className="card panel" style={{ flex: "1 1 320px" }} aria-label={label}>
              <div className="panel-head">
                <h2>{label}</h2>
                <b className={side === "asset" ? "num dep" : "num exp"}>{f.money(sum)}</b>
              </div>
              {items.length === 0 && <div className="empty">No {label.toLowerCase()} yet.</div>}
              {items.map(({ a, cents }) => (
                <div key={a.id} className="share-row">
                  <span className="row between" style={{ width: "100%" }}>
                    <span>{a.name}</span>
                    <span className="num">
                      {f.money(cents)} <span className="small muted">{sum > 0 ? `${Math.round((cents / sum) * 100)}%` : ""}</span>
                    </span>
                  </span>
                  <span className="share-bar" aria-hidden="true">
                    <span className={side === "asset" ? "fill-dep" : "fill-exp"} style={{ width: `${sum > 0 ? Math.max(0, (cents / sum) * 100) : 0}%` }} />
                  </span>
                </div>
              ))}
              <div className="entry">
                <b>{total}</b>
                <b className="num">{f.money(sum)}</b>
              </div>
            </section>
          );
        })}
      </div>
    </>
  );
}

/** A readable step for axis ticks: 1, 2 or 5 times a power of ten. */
function niceStep(raw: number) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1))));
  return [1, 2, 5, 10].map((k) => k * p).find((s) => s >= raw) ?? 10 * p;
}

function LineChart({ labels, lines, f }: { labels: string[]; lines: { name: string; values: number[]; cls: string }[]; f: Fmt }) {
  const svg = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const W = 800,
    H = 300,
    L = 92,
    R = 18,
    T = 14,
    B = 40;
  const n = labels.length;
  const all = lines.flatMap((l) => l.values);
  const lo0 = Math.min(0, ...all);
  const hi0 = Math.max(0, ...all, lo0 + 100);
  const step = niceStep((hi0 - lo0) / 4);
  const lo = Math.floor(lo0 / step) * step;
  const hi = Math.ceil(hi0 / step) * step;
  const x = (i: number) => (n === 1 ? (L + W - R) / 2 : L + (i * (W - L - R)) / (n - 1));
  const y = (c: number) => T + ((hi - c) / (hi - lo)) * (H - T - B);
  const ticks: number[] = [];
  for (let t = lo; t <= hi + 1; t += step) ticks.push(t);
  const every = Math.ceil(n / 12);

  const onMove = (e: React.MouseEvent) => {
    const r = svg.current!.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const i = n === 1 ? 0 : Math.round(((px - L) / (W - L - R)) * (n - 1));
    setHover(Math.min(n - 1, Math.max(0, i)));
  };

  return (
    <div className="chart-wrap">
      <svg ref={svg} viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label={`Net worth by month, ${shortMonth(labels[0])} to ${shortMonth(labels[n - 1])}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className={t === 0 ? "grid zero" : "grid"} />
            <text x={L - 10} y={y(t) + 4} textAnchor="end" className="axis">
              {f.money(t)}
            </text>
          </g>
        ))}
        {labels.map((m, i) =>
          i % every === 0 || i === n - 1 ? (
            <text key={m} x={x(i)} y={H - 14} textAnchor="middle" className="axis">
              {n > 12 ? shortMonth(m) : MONTHS[Number(m.slice(5, 7)) - 1].slice(0, 3)}
            </text>
          ) : null,
        )}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} className="grid hover" />}
        {lines.map((l) => (
          <g key={l.name} className={l.cls}>
            <polyline fill="none" points={l.values.map((c, i) => `${x(i)},${y(c)}`).join(" ")} />
            {l.values.map((c, i) => (n <= 24 || i === hover ? <circle key={i} cx={x(i)} cy={y(c)} r={i === hover ? 5 : 3} /> : null))}
          </g>
        ))}
      </svg>
      {hover !== null && (
        <div className="chart-tip" style={{ left: `${(x(hover) / W) * 100}%` }}>
          <b>{monthName(labels[hover])}</b>
          {lines.map((l) => (
            <span key={l.name} className={`tip-${l.cls}`}>
              {l.name}: {f.money(l.values[hover])}
            </span>
          ))}
        </div>
      )}
      <ul className="sr-only">
        {labels.map((m, i) => (
          <li key={m}>
            {monthName(m)}: {f.money(lines[0].values[i])}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------- year grid ----------

function YearGrid({ v, f, save, fail }: { v: NetWorth; f: Fmt; save: Save; fail: (e: unknown) => void }) {
  const years = [...new Set(v.months.map((m) => m.slice(0, 4)))];
  const [year, setYear] = useState(years[years.length - 1]);
  const yi = years.indexOf(year);
  const idx = (m: number) => v.months.indexOf(`${year}-${pad2(m)}`);
  const order = v.accounts.map((a, i) => ({ a, i })); // already assets first, then liabilities

  const focus = (row: number, m: number) => {
    const el = document.querySelector<HTMLInputElement>(`[data-nw="${row}-${m}"]`);
    el?.focus(); // moving focus saves the cell being left
    return !!el;
  };

  /** Pastes a block copied from Excel or Google Sheets, starting at this cell. */
  const paste = (row: number, m: number) => (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!/[\t\n]/.test(text.trim())) return;
    e.preventDefault();
    const edits: BalanceEdit[] = [];
    let bad = 0;
    text
      .replace(/\r/g, "")
      .split("\n")
      .filter((l) => l.trim())
      .forEach((line, dr) => {
        const target = order[row + dr];
        if (!target) return;
        line.split("\t").forEach((val, dc) => {
          const mm = m + dc;
          const mi = mm <= 12 ? idx(mm) : -1;
          if (mi < 0 || !val.trim()) return;
          const edit = editFor(target.a, v.months[mi], v.cells[target.i][mi], val);
          if (edit === "invalid") bad++;
          else if (edit) edits.push(edit);
        });
      });
    if (bad) fail(`${bad} pasted ${bad === 1 ? "value isn't a number" : "values aren't numbers"}, so nothing was saved.`);
    else if (edits.length) save(edits, `${edits.length} ${edits.length === 1 ? "value" : "values"} saved`);
  };

  const totalRow = (label: string, values: number[], cls: string) => (
    <tr className={cls}>
      <th scope="row">{label}</th>
      {MONTHS.map((_, k) => {
        const mi = idx(k + 1);
        return <td key={k}>{mi >= 0 ? f.money(values[mi]) : ""}</td>;
      })}
    </tr>
  );

  return (
    <section className="card panel" aria-label={`Accounts ${year}`}>
      <div className="panel-head">
        <div className="row" style={{ gap: 4 }}>
          <button className="icon-btn" style={{ border: 0, background: "none" }} aria-label="Previous year" disabled={yi <= 0} onClick={() => setYear(years[yi - 1])}>
            ‹
          </button>
          <h2 style={{ minWidth: 60, textAlign: "center" }}>{year}</h2>
          <button className="icon-btn" style={{ border: 0, background: "none" }} aria-label="Next year" disabled={yi >= years.length - 1} onClick={() => setYear(years[yi + 1])}>
            ›
          </button>
        </div>
        <span className="small muted">Grey values carry over from the month before. Type to change one; clear it to carry over again.</span>
      </div>
      <div className="table-box">
        <table className="nw-grid">
          <thead>
            <tr>
              <th>{year}</th>
              {MONTHS.map((m) => (
                <th key={m}>{m.slice(0, 3)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {SIDES.map(({ side, label, total }) => (
              <SideRows key={side}>
                <tr className="nw-section">
                  <th colSpan={13}>{label}</th>
                </tr>
                {order
                  .filter(({ a }) => a.side === side)
                  .map(({ a, i }) => {
                    const row = order.findIndex((o) => o.i === i);
                    return (
                      <tr key={a.id}>
                        <th scope="row">{a.name}</th>
                        {MONTHS.map((_, k) => {
                          const mi = idx(k + 1);
                          if (mi < 0) return <td key={k} className="off" />;
                          return (
                            <td key={k}>
                              <ValueInput
                                a={a}
                                month={v.months[mi]}
                                cell={v.cells[i][mi]}
                                save={save}
                                fail={fail}
                                cellId={`${row}-${k + 1}`}
                                onEnter={() => focus(row + 1, k + 1)}
                                onPaste={paste(row, k + 1)}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                {totalRow(total, side === "asset" ? v.assets : v.liabilities, "nw-total")}
              </SideRows>
            ))}
            {totalRow("Net worth", v.net, "nw-net")}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const SideRows = ({ children }: { children: React.ReactNode }) => <>{children}</>;

// ---------- month view ----------

function MonthView({ v, f, save, fail }: { v: NetWorth; f: Fmt; save: Save; fail: (e: unknown) => void }) {
  const [i, setI] = useState(v.months.length - 1);
  const mi = Math.min(i, v.months.length - 1);
  const month = v.months[mi];
  return (
    <section className="card panel" aria-label={monthName(month)}>
      <div className="panel-head">
        <div className="row" style={{ gap: 4 }}>
          <button className="icon-btn" style={{ border: 0, background: "none" }} aria-label="Previous month" disabled={mi <= 0} onClick={() => setI(mi - 1)}>
            ‹
          </button>
          <h2 style={{ minWidth: 150, textAlign: "center" }}>{monthName(month)}</h2>
          <button className="icon-btn" style={{ border: 0, background: "none" }} aria-label="Next month" disabled={mi >= v.months.length - 1} onClick={() => setI(mi + 1)}>
            ›
          </button>
        </div>
        {mi > 0 && <Delta cents={v.net[mi] - v.net[mi - 1]} f={f} label={`net worth from ${MONTHS[Number(v.months[mi - 1].slice(5, 7)) - 1]}`} />}
      </div>
      {SIDES.map(({ side, label, total }) => (
        <div key={side}>
          <div className="nw-month-section">{label}</div>
          {v.accounts.map((a, ai) =>
            a.side !== side ? null : (
              <div key={a.id} className="nw-month-row">
                <span>{a.name}</span>
                <span className="small muted">{v.cells[ai][mi].explicit ? "" : v.cells[ai][mi].cents !== null ? "carried over" : "not set"}</span>
                <ValueInput a={a} month={month} cell={v.cells[ai][mi]} save={save} fail={fail} />
              </div>
            ),
          )}
          <div className="nw-month-row total">
            <b>{total}</b>
            <span />
            <b className={side === "asset" ? "num dep" : "num exp"}>{f.money(side === "asset" ? v.assets[mi] : v.liabilities[mi])}</b>
          </div>
        </div>
      ))}
      <div className="nw-month-row net">
        <b>Net worth</b>
        <span />
        <b className="num">{f.money(v.net[mi])}</b>
      </div>
    </section>
  );
}

// ---------- accounts ----------

function AccountRow({ a, first, last, refresh }: { a: Account; first: boolean; last: boolean; refresh: () => void }) {
  const [name, setName] = useState(a.name);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>, message?: string) => {
    setError(null);
    try {
      await fn();
      if (message) notify(message);
      refresh();
    } catch (e) {
      setError(errText(e));
    }
  };
  const rename = () => name.trim() !== a.name && run(() => api.updateAccount(a.id, name, a.side), `Renamed to ${name.trim()}`);
  return (
    <div className="tracker-edit">
      <div className="row" style={{ flexWrap: "nowrap" }}>
        <input
          aria-label={`Name of ${a.name}`}
          className="req-input"
          style={{ flex: 1, minWidth: 0 }}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={rename}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
        <select aria-label={`Section for ${a.name}`} value={a.side} onChange={(e) => run(() => api.updateAccount(a.id, a.name, e.target.value as Side), `${a.name} moved`)}>
          <option value="asset">Asset</option>
          <option value="liability">Liability</option>
        </select>
        <button className="icon-btn" aria-label={`Move ${a.name} up`} disabled={first} onClick={() => run(() => api.moveAccount(a.id, -1))}>
          ↑
        </button>
        <button className="icon-btn" aria-label={`Move ${a.name} down`} disabled={last} onClick={() => run(() => api.moveAccount(a.id, 1))}>
          ↓
        </button>
        {!confirm && (
          <button className="btn danger" onClick={() => setConfirm(true)}>
            Remove
          </button>
        )}
      </div>
      {confirm && (
        <div className="row confirm-line">
          <span className="small" style={{ color: "var(--danger)" }}>
            Remove {a.name} and every value entered for it? This can't be undone.
          </span>
          <button className="btn danger" onClick={() => run(() => api.deleteAccount(a.id), `${a.name} removed`)}>
            Remove for good
          </button>
          <button className="btn" onClick={() => setConfirm(false)}>
            Keep it
          </button>
        </div>
      )}
      <FieldError msg={error} />
    </div>
  );
}

function AccountsDialog({ v, onClose, refresh }: { v: NetWorth; onClose: () => void; refresh: () => void }) {
  const [name, setName] = useState("");
  const [side, setSide] = useState<Side>("asset");
  const [error, setError] = useState<string | null>(null);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError("Give the account a name");
    try {
      await api.addAccount(v.id, name, side);
      notify(`Account added · ${name.trim()}`);
      setName("");
      setError(null);
      refresh();
    } catch (err) {
      setError(errText(err));
    }
  };
  return (
    <Modal title="Accounts" onClose={onClose}>
      <div>
        <h2>Accounts</h2>
        <span className="muted small">Assets add to your net worth, liabilities (money owed) subtract from it.</span>
      </div>
      {SIDES.map(({ side: s, label }) => {
        const list = v.accounts.filter((a) => a.side === s);
        return (
          <div key={s} className="dialog-section">
            <b>{label}</b>
            {list.length === 0 && <span className="muted small">None yet.</span>}
            {list.map((a, i) => (
              <AccountRow key={`${a.id}-${a.name}-${a.side}`} a={a} first={i === 0} last={i === list.length - 1} refresh={refresh} />
            ))}
          </div>
        );
      })}
      <form className="dialog-section" onSubmit={add} noValidate>
        <b>Add an account</b>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <label className="field" style={{ flex: "2 1 200px" }}>
            <Label text="Name" req />
            <input autoFocus className="req-input" aria-invalid={!!error} value={name} onChange={(e) => setName(e.target.value)} placeholder="Savings" />
            <FieldError msg={error} />
          </label>
          <label className="field" style={{ flex: "1 1 140px" }}>
            <Label text="Section" req />
            <select className="req-input" value={side} onChange={(e) => setSide(e.target.value as Side)}>
              <option value="asset">Asset</option>
              <option value="liability">Liability</option>
            </select>
          </label>
          <button type="submit" className="btn primary" style={{ marginTop: 21 }}>
            <Icon d={PLUS} size={14} /> Add
          </button>
        </div>
      </form>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn big" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}

/** Small trend line for the Dashboard card. */
export function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const lo = Math.min(...values);
  const hi = Math.max(...values, lo + 1);
  const pts = values.map((c, i) => `${(i / (values.length - 1)) * 100},${28 - ((c - lo) / (hi - lo)) * 26}`).join(" ");
  return (
    <svg className="spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      <polyline fill="none" points={pts} />
    </svg>
  );
}

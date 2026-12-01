import { useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { api, errText, parseCents, parseDateLoose } from "./api";
import type { Category, TrackerView } from "./api";
import type { Fmt } from "./App";
import { defaultDate } from "./Dialogs";
import { CalendarButton, notify } from "./ui";

type Row = { date: string; item: string; cost: string };
const COLS = ["date", "item", "cost"] as const;
const LABELS = { date: "Date", item: "Description", cost: "Cost" };
const blank = (): Row => ({ date: "", item: "", cost: "" });
const startRows = () => [blank(), blank(), blank()];
const filled = (r: Row) => COLS.some((k) => r[k].trim());

/** Spreadsheet-style entry for itemized categories: type or paste many rows, save them in one go. */
export function ItemGrid({ view, cat, f, onSaved }: { view: TrackerView; cat: Category; f: Fmt; onSaved: () => void }) {
  const [rows, setRows] = useState<Row[]>(startRows);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fallback = defaultDate(view.startDate, view.endDate);

  // Always keep one empty row at the bottom to type into.
  const update = (rs: Row[]) => {
    setRows(filled(rs[rs.length - 1]) ? [...rs, blank()] : rs);
    setError(null);
  };
  const set = (i: number, k: keyof Row, v: string) => update(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));

  const parsed = rows.map((r) => ({ cents: parseCents(r.cost), date: r.date.trim() ? parseDateLoose(r.date) : fallback }));
  const live = rows.map((_, i) => i).filter((i) => filled(rows[i]));
  const bad = live.filter((i) => parsed[i].cents === null || parsed[i].date === null);
  const total = live.reduce((a, i) => a + (parsed[i].cents ?? 0), 0);
  const okCount = live.length - bad.length;

  const onPaste = (e: ClipboardEvent<HTMLInputElement>, i: number, col: number) => {
    const text = e.clipboardData.getData("text");
    if (!/[\t\n]/.test(text.trim())) return; // single value: let the input handle it
    e.preventDefault();
    const next = [...rows];
    text
      .replace(/\r/g, "")
      .split("\n")
      .filter((l) => l.trim())
      .forEach((line, n) => {
        const r = { ...(next[i + n] ?? blank()) };
        line.split("\t").forEach((v, j) => {
          const k = COLS[col + j];
          if (k) r[k] = v.trim();
        });
        next[i + n] = r;
      });
    update(next);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>, i: number, col: number) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (i === rows.length - 1) setRows([...rows, blank()]);
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>(`[data-cell="${i + 1}-${col}"]`)?.focus());
  };

  const save = async () => {
    if (live.length === 0) return setError("Enter at least one cost");
    if (bad.length) return setError(`Fix the highlighted ${bad.length === 1 ? "row" : "rows"} first: each needs a cost like 12.50 and a valid date.`);
    setBusy(true);
    try {
      const n = await api.addTransactions(
        live.map((i) => ({
          trackerId: view.id,
          categoryId: cat.id,
          date: parsed[i].date!,
          kind: "expense" as const,
          amountCents: parsed[i].cents!,
          description: rows[i].item,
        })),
      );
      setRows(startRows());
      setError(null);
      notify(`${n} ${n === 1 ? "item" : "items"} saved · ${f.money(total)}`);
      onSaved();
    } catch (err) {
      // Backend numbers rows among the saved ones; map back to grid row numbers.
      setError(errText(err).replace(/^Row (\d+)/, (_, k) => `Row ${live[Number(k) - 1] + 1}`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" aria-label="Quick grid">
      <div className="grid-help small muted">
        Type, or paste rows from Excel or Google Sheets. Only <b>Cost</b> is required. A blank date means {f.date(fallback)}.
      </div>
      <div className="table-box">
        <table className="sheet">
          <colgroup>
            <col style={{ width: 44 }} />
            <col style={{ width: 190 }} />
            <col />
            <col style={{ width: 140 }} />
          </colgroup>
          <thead>
            <tr>
              <th />
              {COLS.map((k) => (
                <th key={k} style={k === "cost" ? { textAlign: "right" } : undefined}>
                  {LABELS[k]}
                  {k === "cost" && <span className="req-tag">Required</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const isLive = filled(r);
              return (
                <tr key={i}>
                  <td className="rn">{i + 1}</td>
                  {COLS.map((k, col) => {
                    const invalid = isLive && ((k === "cost" && parsed[i].cents === null) || (k === "date" && parsed[i].date === null));
                    return (
                      <td key={k} className={[invalid && "bad", k === "cost" && "req-cell", k === "date" && "date-cell"].filter(Boolean).join(" ") || undefined}>
                        <input
                          data-cell={`${i}-${col}`}
                          aria-label={`Row ${i + 1} ${LABELS[k]}`}
                          aria-invalid={invalid || undefined}
                          value={r[k]}
                          inputMode={k === "cost" ? "decimal" : undefined}
                          placeholder={k === "date" ? f.date(fallback) : k === "cost" ? "0.00" : ""}
                          style={k === "cost" ? { textAlign: "right" } : undefined}
                          onChange={(e) => set(i, k, e.target.value)}
                          onPaste={(e) => onPaste(e, i, col)}
                          onKeyDown={(e) => onKey(e, i, col)}
                        />
                        {k === "date" && (
                          <CalendarButton
                            label={`Pick a date for row ${i + 1}`}
                            value={parsed[i].date ?? fallback}
                            min={view.startDate}
                            max={view.endDate ?? undefined}
                            onPick={(d) => set(i, "date", f.date(d))}
                          />
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="grid-foot">
        <span className="muted">
          {okCount} {okCount === 1 ? "item" : "items"} · <b className="num exp">{f.money(total)}</b>
          {bad.length > 0 && <span style={{ color: "var(--danger)" }}> · {bad.length} need fixing</span>}
        </span>
        <span className="row">
          <button className="btn" onClick={() => update(startRows())} disabled={busy}>
            Clear
          </button>
          <button className="btn primary kind-btn k-exp" onClick={save} disabled={busy}>
            {okCount ? `Save ${okCount} ${okCount === 1 ? "item" : "items"}` : "Save items"}
          </button>
        </span>
      </div>
      {error && (
        <div style={{ padding: "0 20px 16px" }}>
          <p role="alert" className="form-error">
            {error}
          </p>
        </div>
      )}
    </section>
  );
}

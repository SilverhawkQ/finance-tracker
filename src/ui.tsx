// Shared UI pieces: icons, display formatting, the date picker, notifications, field labels and the entry form.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { addDays, errText, parseCents, today } from "./api";
import type { NewTx } from "./api";

// ---------- icons ----------
export const Icon = ({ d, size = 16 }: { d: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
export const PLUS = "M12 5v14M5 12h14";
export const CHECK = "M5 12.5l4.5 4.5L19 7.5";
export const CAL = "M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM4 10h16M8 2v4M16 2v4";
export const LEFT = "M15 18l-6-6 6-6";
export const RIGHT = "M9 18l6-6-6-6";

// ---------- breadcrumbs ----------
/** Dashboard / Book [/ Tracker]. The tracker level is skipped when it has the book's name. */
export function trail(v: { name: string; bookName: string }, goHome: () => void, goTracker?: () => void) {
  const same = v.name.toLowerCase() === v.bookName.toLowerCase();
  return [
    { label: "Dashboard", onClick: goHome },
    { label: v.bookName, onClick: same ? goTracker : undefined },
    ...(same ? [] : [{ label: v.name, onClick: goTracker }]),
  ];
}

export function Crumbs({ items }: { items: { label: string; onClick?: () => void }[] }) {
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


// ---------- display formatting, set by App from the user's settings ----------
export const fmt = {
  date: (iso: string) => iso,
  money: (cents: number) => (cents / 100).toFixed(2),
};

// ---------- notifications ----------
/** Shows a small green confirmation in the top-right corner. */
export function notify(text: string) {
  window.dispatchEvent(new CustomEvent("ft-notify", { detail: text }));
}

export function Toaster() {
  const [msg, setMsg] = useState<{ text: string; key: number } | null>(null);
  useEffect(() => {
    let t: number | undefined;
    const on = (e: Event) => {
      // A burst of saves updates the same notice instead of stacking.
      setMsg({ text: (e as CustomEvent<string>).detail, key: Date.now() });
      window.clearTimeout(t);
      t = window.setTimeout(() => setMsg(null), 2200);
    };
    window.addEventListener("ft-notify", on);
    return () => {
      window.removeEventListener("ft-notify", on);
      window.clearTimeout(t);
    };
  }, []);
  return (
    <div className="notice-area" role="status" aria-live="polite">
      {msg && (
        <div key={msg.key} className="notice">
          <span className="notice-check">
            <Icon d={CHECK} size={14} />
          </span>
          {msg.text}
        </div>
      )}
    </div>
  );
}

// ---------- field labels ----------
export function Label({ text, req, opt }: { text: string; req?: boolean; opt?: boolean }) {
  return (
    <span className="label-row">
      {text}
      {req && <span className="req-tag">Required</span>}
      {opt && <span className="opt-tag">optional</span>}
    </span>
  );
}

export const FieldError = ({ msg }: { msg?: string | null }) => (msg ? <span className="field-error">{msg}</span> : null);

// ---------- date picker ----------
const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function monthGrid(ym: string): string[] {
  const first = `${ym}-01`;
  const [y, m] = ym.split("-").map(Number);
  const start = addDays(first, -new Date(y, m - 1, 1).getDay());
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
}

const iso = (t: Date) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
/** Moves by whole months, keeping the day where the target month allows (Jan 31 + 1 month = Feb 28). */
function shiftMonths(c: string, n: number): string {
  const [y, m, d] = c.split("-").map(Number);
  const last = new Date(y, m - 1 + n + 1, 0).getDate();
  return iso(new Date(y, m - 1 + n, Math.min(d, last)));
}

type Level = "days" | "months" | "years";
const YEARS_PER_PAGE = 12;

/**
 * Three levels: days of a month → the 12 months of a year (click the title) → a page of years (click it again).
 * Picking a year goes back to its months, picking a month goes back to its days.
 */
function Calendar({ value, min, max, onPick, onClose }: { value: string; min?: string; max?: string; onPick: (iso: string) => void; onClose: () => void }) {
  const [cursor, setCursor] = useState(value || today());
  const [level, setLevel] = useState<Level>("days");
  const grid = useRef<HTMLDivElement>(null);
  const [y, m] = cursor.split("-").map(Number);
  const ym = cursor.slice(0, 7);
  const pageStart = y - (y % YEARS_PER_PAGE);
  // A day, month or year is selectable if any part of it is inside [min, max].
  const inRange = (from: string, to: string) => (!min || to >= min) && (!max || from <= max);
  const allowed = (d: string) => inRange(d, d);
  const monthOk = (yy: number, mm: number) => inRange(`${yy}-${String(mm).padStart(2, "0")}-01`, `${yy}-${String(mm).padStart(2, "0")}-31`);
  const yearOk = (yy: number) => inRange(`${yy}-01-01`, `${yy}-12-31`);

  useEffect(() => grid.current?.focus(), [level]);

  const step = { days: [1, 7, 1], months: [1, 3, 12], years: [12, 36, 144] }[level]; // [left/right, up/down, page] in days or months
  const moveBy = (n: number) => setCursor((c) => (level === "days" ? addDays(c, n) : shiftMonths(c, n)));
  const page = (dir: number) => setCursor((c) => shiftMonths(c, dir * (level === "days" ? 1 : level === "months" ? 12 : 12 * YEARS_PER_PAGE)));
  const drill = () => {
    if (level === "years") yearOk(y) && setLevel("months");
    else if (level === "months") monthOk(y, m) && setLevel("days");
    else if (allowed(cursor)) onPick(cursor);
  };

  const onKey = (e: React.KeyboardEvent) => {
    const keys: Record<string, () => void> = {
      ArrowLeft: () => moveBy(-step[0]),
      ArrowRight: () => moveBy(step[0]),
      ArrowUp: () => moveBy(-step[1]),
      ArrowDown: () => moveBy(step[1]),
      PageUp: () => page(-1),
      PageDown: () => page(1),
      Enter: drill,
      Escape: onClose,
    };
    if (keys[e.key]) {
      e.preventDefault();
      e.stopPropagation(); // Escape closes the calendar, not the dialog around it
      keys[e.key]();
    }
  };

  const t = today();
  const title =
    level === "days" ? `${MONTHS[m - 1]} ${y}` : level === "months" ? String(y) : `${pageStart} – ${pageStart + YEARS_PER_PAGE - 1}`;
  const unit = level === "days" ? "month" : level === "months" ? "year" : "years";
  const pickYear = (yy: number) => {
    setCursor((c) => shiftMonths(c, (yy - y) * 12));
    setLevel("months");
  };
  const pickMonth = (mm: number) => {
    setCursor((c) => shiftMonths(c, mm - m));
    setLevel("days");
  };

  return (
    <div className="cal" role="dialog" aria-label="Choose a date">
      <div className="cal-head">
        <button type="button" className="cal-nav" aria-label={`Previous ${unit}`} onClick={() => page(-1)}>
          <Icon d={LEFT} />
        </button>
        {level === "years" ? (
          <b className="cal-title">{title}</b>
        ) : (
          <button
            type="button"
            className="cal-title zoom"
            aria-label={level === "days" ? `${title}. Choose a month` : `${title}. Choose a year`}
            onClick={() => setLevel(level === "days" ? "months" : "years")}
          >
            {title}
            <span aria-hidden="true">▾</span>
          </button>
        )}
        <button type="button" className="cal-nav" aria-label={`Next ${unit}`} onClick={() => page(1)}>
          <Icon d={RIGHT} />
        </button>
      </div>

      {level === "days" && (
        <div className="cal-grid" role="grid" tabIndex={0} ref={grid} onKeyDown={onKey} aria-activedescendant={`d-${cursor}`}>
          {WEEKDAYS.map((w) => (
            <span key={w} className="cal-wd" aria-hidden="true">
              {w}
            </span>
          ))}
          {monthGrid(ym).map((d) => {
            const cls = ["cal-day", d.slice(0, 7) !== ym && "out", d === value && "sel", d === t && "today", d === cursor && "cursor"].filter(Boolean).join(" ");
            return (
              <button key={d} id={`d-${d}`} type="button" tabIndex={-1} className={cls} disabled={!allowed(d)} aria-selected={d === value} aria-label={fmt.date(d)} onClick={() => onPick(d)}>
                {Number(d.slice(8))}
              </button>
            );
          })}
        </div>
      )}

      {level === "months" && (
        <div className="cal-grid big" role="grid" tabIndex={0} ref={grid} onKeyDown={onKey} aria-activedescendant={`m-${m}`}>
          {MONTHS.map((name, i) => {
            const mm = i + 1;
            const cls = ["cal-day", value.slice(0, 7) === `${y}-${String(mm).padStart(2, "0")}` && "sel", t.slice(0, 7) === `${y}-${String(mm).padStart(2, "0")}` && "today", mm === m && "cursor"]
              .filter(Boolean)
              .join(" ");
            return (
              <button key={name} id={`m-${mm}`} type="button" tabIndex={-1} className={cls} disabled={!monthOk(y, mm)} aria-label={`${name} ${y}`} onClick={() => pickMonth(mm)}>
                {name.slice(0, 3)}
              </button>
            );
          })}
        </div>
      )}

      {level === "years" && (
        <div className="cal-grid big" role="grid" tabIndex={0} ref={grid} onKeyDown={onKey} aria-activedescendant={`y-${y}`}>
          {Array.from({ length: YEARS_PER_PAGE }, (_, i) => pageStart + i).map((yy) => {
            const cls = ["cal-day", value.slice(0, 4) === String(yy) && "sel", t.slice(0, 4) === String(yy) && "today", yy === y && "cursor"].filter(Boolean).join(" ");
            return (
              <button key={yy} id={`y-${yy}`} type="button" tabIndex={-1} className={cls} disabled={!yearOk(yy)} onClick={() => pickYear(yy)}>
                {yy}
              </button>
            );
          })}
        </div>
      )}

      <div className="cal-foot">
        <button type="button" className="link" disabled={!allowed(t)} onClick={() => onPick(t)}>
          Today
        </button>
        <span className="small muted">{level === "days" ? "Arrow keys move, Enter picks" : "Enter opens, arrow keys move"}</span>
      </div>
    </div>
  );
}

/** Opens the calendar in a fixed-position popover next to `anchor`. */
function Popover({ anchor, onClose, children }: { anchor: HTMLElement; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ top: -9999, left: -9999 });
  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect();
    const w = box.current?.offsetWidth ?? 300;
    const h = box.current?.offsetHeight ?? 340;
    const below = r.bottom + 6 + h < window.innerHeight;
    setPos({ top: below ? r.bottom + 6 : Math.max(8, r.top - h - 6), left: Math.min(Math.max(8, r.left), window.innerWidth - w - 8) });
  }, [anchor]);
  useEffect(() => {
    const down = (e: MouseEvent) => !box.current?.contains(e.target as Node) && !anchor.contains(e.target as Node) && onClose();
    const away = () => onClose();
    document.addEventListener("mousedown", down);
    window.addEventListener("resize", away);
    window.addEventListener("scroll", away, true);
    return () => {
      document.removeEventListener("mousedown", down);
      window.removeEventListener("resize", away);
      window.removeEventListener("scroll", away, true);
    };
  }, [anchor, onClose]);
  // Portalled to <body>: no clipping by scroll areas, and clicks inside don't reach a wrapping <label>.
  return createPortal(
    <div ref={box} className="popover" style={pos}>
      {children}
    </div>,
    document.body,
  );
}

/** A date field with the app's own calendar. `value` is an ISO date ("" = none). */
export function DateField({
  value,
  onChange,
  min,
  max,
  invalid,
  disabled,
  placeholder = "Pick a date",
  ariaLabel,
}: {
  value: string;
  onChange: (iso: string) => void;
  min?: string;
  max?: string;
  invalid?: boolean;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={invalid ? "date-field invalid" : "date-field"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel ? `${ariaLabel}: ${value ? fmt.date(value) : "not set"}` : undefined}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <span className={value ? "" : "muted"}>{value ? fmt.date(value) : placeholder}</span>
        <Icon d={CAL} />
      </button>
      {open && btn.current && (
        <Popover anchor={btn.current} onClose={() => setOpen(false)}>
          <Calendar
            value={value}
            min={min}
            max={max}
            onClose={() => {
              setOpen(false);
              btn.current?.focus();
            }}
            onPick={(d) => {
              onChange(d);
              setOpen(false);
              btn.current?.focus();
            }}
          />
        </Popover>
      )}
    </>
  );
}

/** Just the calendar button, for places that keep their own text box (the quick grid). */
export function CalendarButton({ value, min, max, onPick, label }: { value: string; min?: string; max?: string; onPick: (iso: string) => void; label: string }) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button ref={btn} type="button" className="cal-btn" aria-label={label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon d={CAL} size={15} />
      </button>
      {open && btn.current && (
        <Popover anchor={btn.current} onClose={() => setOpen(false)}>
          <Calendar
            value={value}
            min={min}
            max={max}
            onClose={() => setOpen(false)}
            onPick={(d) => {
              onPick(d);
              setOpen(false);
            }}
          />
        </Popover>
      )}
    </>
  );
}

// ---------- expense / deposit switch ----------
export type TxKind = "deposit" | "expense";

export function KindSwitch({ kind, setKind, stretch }: { kind: TxKind; setKind: (k: TxKind) => void; stretch?: boolean }) {
  const s = stretch ? { flex: 1 } : undefined;
  return (
    <div className="seg kind-seg" role="group" aria-label="Type">
      <button type="button" style={s} className="k-exp" aria-pressed={kind === "expense"} onClick={() => setKind("expense")}>
        Expense
      </button>
      <button type="button" style={s} className="k-dep" aria-pressed={kind === "deposit"} onClick={() => setKind("deposit")}>
        Deposit
      </button>
    </div>
  );
}

// ---------- the entry form (add, quick edit, dialog) ----------
export type Target = { id: string; label: string; itemized: boolean };
export type Draft = { kind: TxKind; date: string; categoryId: string; amount: string; description: string };

/**
 * Fields in one order everywhere: type, date, category or subcategory, amount, description.
 * `layout="row"` lays them out in a line (description takes the rest); "stack" is for dialogs.
 */
export function EntryForm({
  trackerId,
  targets,
  initial,
  min,
  max,
  layout,
  categoryLabel = "Category",
  lockKind,
  submitLabel,
  onSubmit,
  onCancel,
  resetAfter,
  autoFocus,
}: {
  trackerId: string;
  targets: Target[];
  initial: Draft;
  min: string;
  max?: string;
  layout: "row" | "stack";
  categoryLabel?: string;
  lockKind?: boolean;
  submitLabel: string;
  onSubmit: (entry: NewTx) => Promise<void>;
  onCancel?: () => void;
  resetAfter?: boolean;
  autoFocus?: boolean;
}) {
  const [d, setD] = useState<Draft>(initial);
  const [errs, setErrs] = useState<Partial<Record<keyof Draft, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const amountRef = useRef<HTMLInputElement>(null);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => {
    setD((x) => ({ ...x, [k]: v }));
    setErrs((e) => ({ ...e, [k]: undefined }));
  };
  const target = targets.find((t) => t.id === d.categoryId);
  const showCategory = targets.length > 1;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cents = parseCents(d.amount);
    const next: typeof errs = {};
    if (cents === null) next.amount = d.amount.trim() ? "Enter a number like 12.50" : "Enter an amount";
    if (!target) next.categoryId = targets.length ? `Pick a ${categoryLabel.toLowerCase()}` : "Add a category first";
    if (!d.date) next.date = "Pick a date";
    setErrs(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit({ trackerId, categoryId: d.categoryId, date: d.date, kind: d.kind, amountCents: cents!, description: d.description });
      if (resetAfter) {
        setD((x) => ({ ...x, amount: "", description: "" }));
        amountRef.current?.focus();
      }
    } catch (err) {
      setError(errText(err));
    }
    setBusy(false);
  };

  const kindCls = d.kind === "deposit" ? "k-dep" : "k-exp";
  const row = layout === "row";
  return (
    <form
      className={row ? "entry-form row-form" : "entry-form"}
      onSubmit={submit}
      onKeyDown={(e) => {
        if (e.key === "Escape" && onCancel) {
          e.stopPropagation();
          onCancel();
        }
      }}
      noValidate
    >
      <div className={row ? "form-row" : "stack"}>
        {!lockKind && (
          <div className="field">
            <Label text="Type" />
            <KindSwitch kind={d.kind} setKind={(k) => set("kind", k)} stretch={!row} />
          </div>
        )}
        <label className="field" style={row ? { flex: "0 0 170px" } : undefined}>
          <Label text="Date" req />
          <DateField value={d.date} min={min} max={max} invalid={!!errs.date} onChange={(v) => set("date", v)} />
          <FieldError msg={errs.date} />
        </label>
        {showCategory && (
          <label className="field" style={row ? { flex: "0 1 190px" } : undefined}>
            <Label text={categoryLabel} req />
            <select className="req-input" aria-invalid={!!errs.categoryId} value={d.categoryId} onChange={(e) => set("categoryId", e.target.value)}>
              {!target && <option value="">Choose…</option>}
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
            <FieldError msg={errs.categoryId} />
          </label>
        )}
        {!showCategory && targets.length === 0 && <FieldError msg={errs.categoryId} />}
        <label className="field" style={row ? { flex: "0 1 140px" } : undefined}>
          <Label text={target?.itemized ? "Cost" : "Amount"} req />
          <input
            ref={amountRef}
            autoFocus={autoFocus}
            inputMode="decimal"
            className={`req-input amount ${kindCls}`}
            aria-invalid={!!errs.amount}
            value={d.amount}
            placeholder="0.00"
            onChange={(e) => set("amount", e.target.value)}
          />
          <FieldError msg={errs.amount} />
        </label>
        <label className="field" style={row ? { flex: "1 1 200px" } : undefined}>
          <Label text="Description" opt />
          <input value={d.description} onChange={(e) => set("description", e.target.value)} placeholder={target?.itemized ? "What was it?" : "What was it for?"} />
        </label>
        <div className={row ? "form-actions" : "row"} style={row ? undefined : { justifyContent: "flex-end" }}>
          {onCancel && (
            <button type="button" className="btn" onClick={onCancel}>
              Cancel
            </button>
          )}
          <button type="submit" className={`btn primary kind-btn ${kindCls}`} disabled={busy}>
            {submitLabel}
          </button>
        </div>
      </div>
      {error && (
        <p role="alert" className="form-error" style={{ margin: row ? "0 20px 16px" : 0 }}>
          {error}
        </p>
      )}
    </form>
  );
}

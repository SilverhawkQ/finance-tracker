import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, centsToInput, errText, openSheet, parseSignedCents, today } from "./api";
import type { Book, Category, GoogleCtl, Kind, RemoteBook, SubEdit, TrackerKind, TrackerSummary, TrackerView } from "./api";
import { DateField, EntryForm, FieldError, fmt, Label, notify, type Target, type TxKind } from "./ui";

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title}>
        {children}
      </div>
    </div>
  );
}

function FormError({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="form-error">
      {error}
    </p>
  ) : null;
}

function Actions({ busy, label, onClose }: { busy: boolean; label: string; onClose: () => void }) {
  return (
    <div className="row" style={{ justifyContent: "flex-end" }}>
      <button type="button" className="btn big" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="btn big primary" disabled={busy}>
        {label}
      </button>
    </div>
  );
}

/** Default an entry's date to today, kept inside the book's timeframe. */
export function defaultDate(start: string, end: string | null) {
  const t = today();
  if (t < start) return start;
  if (end && t > end) return end;
  return t;
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** Optional signed money input for starting balances. */
function OpeningField({ value, setValue, error }: { value: string; setValue: (v: string) => void; error?: string | null }) {
  return (
    <label className="field">
      <Label text="Starting balance" opt />
      <input inputMode="decimal" value={value} aria-invalid={!!error} onChange={(e) => setValue(e.target.value)} placeholder="0.00" />
      {error ? <FieldError msg={error} /> : <span className="hint">Money already in the account on the start date. Use a minus sign for money owed.</span>}
    </label>
  );
}

/** Transactions (deposits and expenses) or asset tracking (account values per month). */
function KindChoice({ kind, setKind }: { kind: TrackerKind; setKind: (k: TrackerKind) => void }) {
  return (
    <div className="field">
      <Label text="Tracker type" req />
      <div className="choices">
        <button type="button" className="choice" aria-pressed={kind === "tx"} onClick={() => setKind("tx")}>
          <b style={{ color: "var(--ink)" }}>Transactions</b>
          <span className="small muted">Deposits and expenses, like a bank account</span>
        </button>
        <button type="button" className="choice" aria-pressed={kind === "networth"} onClick={() => setKind("networth")}>
          <b style={{ color: "var(--ink)" }}>Asset tracking</b>
          <span className="small muted">What each account is worth, month by month</span>
        </button>
      </div>
    </div>
  );
}

// ---------- Sync setup ----------

/** Shown after connecting: adds books found in Drive and backs up local ones in one go. */
export function SyncSetupDialog({ local, remote, onClose }: { local: Book[]; remote: RemoteBook[]; onClose: () => void }) {
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const [done, setDone] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const jobs = [
    ...remote.map((r) => ({ id: r.id, name: r.name, run: () => api.importBook(r.id) as Promise<unknown> })),
    ...local.map((b) => ({ id: b.id, name: b.name, run: () => api.pushBook(b.id) as Promise<unknown> })),
  ];
  const todo = jobs.filter((j) => !skip.has(j.id) && !done.has(j.id));

  const start = async () => {
    setError(null);
    const failed: string[] = [];
    for (const [i, j] of todo.entries()) {
      setBusy(`Syncing ${j.name} (${i + 1} of ${todo.length})…`);
      try {
        await j.run();
        setDone((d) => new Set(d).add(j.id));
      } catch (e) {
        failed.push(`${j.name}: ${errText(e)}`);
      }
    }
    setBusy(null);
    if (failed.length) return setError(failed.join(" "));
    notify(`${plural(todo.length, "book")} synced`);
    onClose();
  };
  const toggle = (id: string) =>
    setSkip((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  const list = (title: string, hint: string, items: { id: string; name: string }[]) =>
    items.length > 0 && (
      <div className="dialog-section">
        <b>{title}</b>
        <span className="muted small">{hint}</span>
        {items.map((x) => (
          <label key={x.id} className="check">
            <input type="checkbox" checked={!skip.has(x.id)} disabled={!!busy || done.has(x.id)} onChange={() => toggle(x.id)} />
            {x.name}
            {done.has(x.id) && <span className="muted small">Done</span>}
          </label>
        ))}
      </div>
    );

  return (
    <Modal title="Sync your books" onClose={busy ? () => {} : onClose}>
      <h2>Google is connected</h2>
      <span className="muted">Choose what to sync on this device. You can change this later.</span>
      {list("In your Google Drive", "Books you made on another device. They'll be added here.", remote)}
      {list("Only on this device", "Each one gets its own spreadsheet in your Google Drive.", local)}
      <FormError error={error} />
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn big" disabled={!!busy} onClick={onClose}>
          Not now
        </button>
        <button className="btn big primary" disabled={!!busy || !todo.length} onClick={start}>
          {busy ?? `Sync ${plural(todo.length, "book")}`}
        </button>
      </div>
    </Modal>
  );
}

// ---------- New book ----------

export function NewBookDialog({
  google: account,
  onClose,
  onCreated,
}: {
  google: GoogleCtl;
  onClose: () => void;
  onCreated: (trackerId: string, pushError?: string) => void;
}) {
  const [name, setName] = useState("");
  const [tracker, setTracker] = useState("");
  const [trackerTouched, setTrackerTouched] = useState(false);
  const [opening, setOpening] = useState("");
  const [kind, setKind] = useState<TrackerKind>("tx");
  const [start, setStart] = useState(today());
  const [end, setEnd] = useState("");
  const [ongoing, setOngoing] = useState(true);
  const [google, setGoogle] = useState(!!account.email);
  const [busy, setBusy] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const trackerName = trackerTouched ? tracker : name; // follows the book name until edited

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cents = parseSignedCents(opening);
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = "Give the book a name";
    if (!trackerName.trim()) next.tracker = "Give the first tracker a name";
    if (!ongoing && !end) next.end = "Pick an end date or choose Ongoing";
    if (cents === null && kind === "tx") next.opening = "Enter a number like 1500 or -250.50";
    setErrs(next);
    if (Object.keys(next).length) return;
    setBusy("Creating…");
    setError(null);
    try {
      const [bookId, trackerId] = await api.createBook({ name, startDate: start, endDate: ongoing ? null : end, trackerName, openingCents: kind === "tx" ? cents! : 0, kind, categories: [] });
      notify(`Book created · ${name.trim()}`);
      if (!google) return onCreated(trackerId);
      setBusy("Creating the spreadsheet…");
      // The book exists either way; a failed push just leaves it on this device.
      api.pushBook(bookId).then(
        () => onCreated(trackerId),
        (err) => onCreated(trackerId, errText(err)),
      );
    } catch (err) {
      setError(errText(err));
      setBusy(null);
    }
  };

  return (
    <Modal title="New book" onClose={onClose}>
      <form onSubmit={submit} style={{ display: "contents" }} noValidate>
        <h2>New book</h2>
        <label className="field">
          <Label text="Book name" req />
          <input autoFocus className="req-input" aria-invalid={!!errs.name} value={name} onChange={(e) => setName(e.target.value)} placeholder="Vacations" />
          <FieldError msg={errs.name} />
        </label>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <label className="field" style={{ flex: "1 1 200px" }}>
            <Label text="First tracker" req />
            <input
              className="req-input"
              aria-invalid={!!errs.tracker}
              value={trackerName}
              onChange={(e) => {
                setTracker(e.target.value);
                setTrackerTouched(true);
              }}
              placeholder="Japan 2026"
            />
            {errs.tracker ? <FieldError msg={errs.tracker} /> : <span className="hint">Each tracker is its own tab. Add more later from the sidebar.</span>}
          </label>
          {kind === "tx" && (
            <div style={{ flex: "1 1 180px" }}>
              <OpeningField value={opening} setValue={setOpening} error={errs.opening} />
            </div>
          )}
        </div>
        <KindChoice kind={kind} setKind={setKind} />

        <fieldset style={{ border: 0, padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 8 }}>
          <legend className="field" style={{ paddingBottom: 6 }}>
            <Label text="Timeframe" req />
          </legend>
          <div className="row" style={{ alignItems: "flex-start" }}>
            <div className="field" style={{ flex: "1 1 160px" }}>
              Start
              <DateField value={start} onChange={setStart} ariaLabel="Start date" />
            </div>
            <div className="field" style={{ flex: "1 1 160px" }}>
              End
              <DateField value={ongoing ? "" : end} min={start} disabled={ongoing} invalid={!!errs.end} placeholder={ongoing ? "Ongoing" : "Pick a date"} onChange={setEnd} ariaLabel="End date" />
              <FieldError msg={errs.end} />
            </div>
          </div>
          <label className="check">
            <input type="checkbox" checked={ongoing} onChange={(e) => setOngoing(e.target.checked)} /> Ongoing (no end date)
          </label>
        </fieldset>

        <div className="field">
          <span>Save to</span>
          <div className="choices">
            <button type="button" className="choice" aria-pressed={google} disabled={account.connecting} onClick={async () => setGoogle(!!account.email || (await account.connect(false)))}>
              <b>Google Sheets</b>
              <span className="small muted">{account.email ? "Synced to your Google Drive" : account.connecting ? "Finish signing in in your browser…" : "Click to connect your Google account"}</span>
            </button>
            <button type="button" className="choice" aria-pressed={!google} onClick={() => setGoogle(false)}>
              <b>This device only</b>
              <span className="small muted">Works offline, back up later</span>
            </button>
          </div>
          {account.connecting && (
            <button type="button" className="link small" style={{ alignSelf: "flex-start" }} onClick={account.cancel}>
              Cancel sign-in
            </button>
          )}
        </div>

        <p className="muted small" style={{ margin: 0 }}>
          You'll add categories inside the book.
        </p>

        <FormError error={error} />
        <Actions busy={!!busy} label={busy ?? "Create book"} onClose={onClose} />
      </form>
    </Modal>
  );
}

// ---------- New tracker ----------

export function NewTrackerDialog({ book, onClose, onCreated }: { book: Book; onClose: () => void; onCreated: (trackerId: string) => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<TrackerKind>("tx");
  const [opening, setOpening] = useState("");
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cents = parseSignedCents(opening);
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = "Give the tracker a name";
    if (cents === null && kind === "tx") next.opening = "Enter a number like 1500 or -250.50";
    setErrs(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      const id = await api.addTracker(book.id, name, kind === "tx" ? cents! : 0, kind);
      notify(`Tracker added · ${name.trim()}`);
      onCreated(id);
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title="New tracker" onClose={onClose}>
      <form onSubmit={submit} style={{ display: "contents" }} noValidate>
        <div>
          <h2>New tracker</h2>
          <span className="muted small">In {book.name}. It gets its own tab{book.isGoogle ? " in the spreadsheet" : ""}.</span>
        </div>
        <label className="field">
          <Label text="Name" req />
          <input autoFocus className="req-input" aria-invalid={!!errs.name} value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === "tx" ? "Italy" : "My assets"} />
          <FieldError msg={errs.name} />
        </label>
        <KindChoice kind={kind} setKind={setKind} />
        {kind === "tx" && <OpeningField value={opening} setValue={setOpening} error={errs.opening} />}
        <FormError error={error} />
        <Actions busy={busy} label="Add tracker" onClose={onClose} />
      </form>
    </Modal>
  );
}

// ---------- Categories ----------

const KINDS: { id: Kind; label: string; desc: string }[] = [
  { id: "simple", label: "Simple", desc: "One total, like Rent or Gym" },
  { id: "subs", label: "With subcategories", desc: "Split into parts you name, like Utilities → Electric, Water" },
  { id: "itemized", label: "Itemized", desc: "A list of many items with notes, like Miscellaneous" },
];

function KindPicker({ kind, setKind }: { kind: Kind; setKind: (k: Kind) => void }) {
  return (
    <div className="field">
      <span>Type</span>
      {KINDS.map((k) => (
        <button key={k.id} type="button" className="choice" aria-pressed={kind === k.id} onClick={() => setKind(k.id)}>
          <b style={{ color: "var(--ink)" }}>{k.label}</b>
          <span className="small muted">{k.desc}</span>
        </button>
      ))}
    </div>
  );
}

function SubsEditor({ subs, setSubs, counts = {} }: { subs: SubEdit[]; setSubs: (s: SubEdit[]) => void; counts?: Record<string, number> }) {
  return (
    <div className="field">
      <span>Subcategories</span>
      {subs.map((s, i) => (
        <div key={s.id ?? `new-${i}`} className="row" style={{ flexWrap: "nowrap", gap: 6 }}>
          <input
            style={{ flex: 1 }}
            aria-label={`Subcategory ${i + 1}`}
            value={s.name}
            placeholder="Subcategory name"
            onChange={(e) => setSubs(subs.map((v, j) => (j === i ? { ...v, name: e.target.value } : v)))}
          />
          {s.id && counts[s.id] ? <span className="small muted">{plural(counts[s.id], "entry", "entries")}</span> : null}
          <button type="button" className="icon-btn" aria-label={`Remove ${s.name || "subcategory"}`} disabled={subs.length === 1} onClick={() => setSubs(subs.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      <button type="button" className="btn dashed" style={{ alignSelf: "flex-start" }} onClick={() => setSubs([...subs, { id: null, name: "" }])}>
        + Add subcategory
      </button>
    </div>
  );
}

export function NewCategoryDialog({ tracker, onClose, onCreated }: { tracker: TrackerView; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Kind>("simple");
  const [subs, setSubs] = useState<SubEdit[]>([{ id: null, name: "" }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.addCategory(tracker.id, { name, kind, subs: kind === "subs" ? subs.map((s) => s.name) : [] });
      notify(`Category added · ${name.trim()}`);
      onCreated();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title="New category" onClose={onClose}>
      <form onSubmit={submit} style={{ display: "contents" }}>
        <div>
          <h2>New category</h2>
          <span className="muted small">
            In {tracker.name} · {tracker.bookName}
          </span>
        </div>
        <label className="field">
          <Label text="Name" req />
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Utilities" />
        </label>
        <KindPicker kind={kind} setKind={setKind} />
        {kind === "subs" && <SubsEditor subs={subs} setSubs={setSubs} />}
        {kind === "itemized" && <div className="note-box">Opens its own page where you log many items, each with a cost and an optional note.</div>}
        <FormError error={error} />
        <Actions busy={busy} label="Add category" onClose={onClose} />
      </form>
    </Modal>
  );
}

export function EditCategoryDialog({ tracker, cat, onClose, onSaved }: { tracker: TrackerView; cat: Category; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(cat.name);
  const [kind, setKindRaw] = useState<Kind>(cat.kind);
  const [subs, setSubsRaw] = useState<SubEdit[]>(cat.subs.length ? cat.subs.map((s) => ({ id: s.id, name: s.name })) : [{ id: null, name: "" }]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [confirm, setConfirm] = useState<null | "save" | "delete">(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.categoryCounts(tracker.id).then(setCounts).catch((e) => setError(errText(e)));
  }, [tracker.id]);

  // Any edit cancels a pending "are you sure".
  const setKind = (k: Kind) => (setKindRaw(k), setConfirm(null));
  const setSubs = (s: SubEdit[]) => (setSubsRaw(s), setConfirm(null));

  const n = (id: string) => counts[id] ?? 0;
  const finalSubs = kind === "subs" ? subs.filter((s) => s.id || s.name.trim()) : [];
  const removed = cat.kind === "subs" && kind === "subs" ? cat.subs.filter((s) => !finalSubs.some((x) => x.id === s.id)) : [];
  const lost = removed.reduce((a, s) => a + n(s.id), 0);
  const subTotal = cat.subs.reduce((a, s) => a + n(s.id), 0);
  const total = n(cat.id) + subTotal;

  let moveNote = "";
  if (cat.kind === "subs" && kind !== "subs" && subTotal > 0) moveNote = `${plural(subTotal, "entry", "entries")} from its subcategories will move into ${name.trim() || cat.name}.`;
  if (cat.kind !== "subs" && kind === "subs" && n(cat.id) > 0)
    moveNote = `${plural(n(cat.id), "entry", "entries")} will move into the first subcategory${finalSubs[0]?.name.trim() ? `, ${finalSubs[0].name.trim()}` : ""}.`;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      onSaved();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (lost > 0 && confirm !== "save") return setConfirm("save");
    run(async () => {
      await api.saveCategory(cat.id, name, kind, finalSubs);
      notify("Category saved");
    });
  };

  const del = () => {
    if (total > 0 && confirm !== "delete") return setConfirm("delete");
    run(async () => {
      await api.deleteCategory(cat.id);
      notify(`${cat.name} deleted`);
    });
  };

  return (
    <Modal title="Edit category" onClose={onClose}>
      <form onSubmit={submit} style={{ display: "contents" }}>
        <div>
          <h2>Edit category</h2>
          <span className="muted small">
            In {tracker.name} · {tracker.bookName}
          </span>
        </div>
        <label className="field">
          <Label text="Name" req />
          <input autoFocus value={name} onChange={(e) => (setName(e.target.value), setConfirm(null))} />
        </label>
        <KindPicker kind={kind} setKind={setKind} />
        {kind === "subs" && <SubsEditor subs={subs} setSubs={setSubs} counts={counts} />}
        {moveNote && <div className="note-box">{moveNote}</div>}
        {confirm === "save" && (
          <p role="alert" className="form-error">
            Removing {removed.map((s) => s.name).join(", ")} also deletes {plural(lost, "entry", "entries")}. This can't be undone. Save again to confirm.
          </p>
        )}
        {confirm === "delete" && (
          <p role="alert" className="form-error">
            Deleting {cat.name} also deletes {plural(total, "entry", "entries")}. This can't be undone. Click Delete again to confirm.
          </p>
        )}
        <FormError error={error} />
        <div className="row between">
          <button type="button" className="btn big danger" disabled={busy} onClick={del}>
            {confirm === "delete" ? "Delete for good" : "Delete category"}
          </button>
          <span className="row">
            <button type="button" className="btn big" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className={confirm === "save" ? "btn big danger" : "btn big primary"} disabled={busy}>
              {confirm === "save" ? "Save and delete" : "Save"}
            </button>
          </span>
        </div>
      </form>
    </Modal>
  );
}

// ---------- Book (settings) ----------

function TrackerEditRow({ t, canRemove, onChanged }: { t: TrackerSummary; canRemove: boolean; onChanged: () => void }) {
  const [name, setName] = useState(t.name);
  const [opening, setOpening] = useState(centsToInput(t.openingCents));
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cents = parseSignedCents(opening);
  const changed = name.trim() !== t.name || cents !== t.openingCents;

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (err) {
      setError(errText(err));
    }
  };
  const save = () =>
    run(async () => {
      if (cents === null) throw "Enter a starting balance like 1500 or -250.50";
      await api.updateTracker(t.id, name, cents);
      notify(`Tracker saved · ${name.trim()}`);
    });

  return (
    <div className="tracker-edit">
      <div className="row" style={{ alignItems: "flex-end" }}>
        <label className="field" style={{ flex: "2 1 160px" }}>
          <Label text="Name" req />
          <input className="req-input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {t.kind === "tx" ? (
          <label className="field" style={{ flex: "1 1 120px" }}>
            <Label text="Starting balance" opt />
            <input inputMode="decimal" value={opening} aria-invalid={cents === null} onChange={(e) => setOpening(e.target.value)} placeholder="0.00" />
          </label>
        ) : (
          <span className="badge itemized" style={{ alignSelf: "center" }}>
            Asset tracking
          </span>
        )}
        <button className="btn primary" disabled={!changed} onClick={save}>
          Save
        </button>
        {canRemove && !confirm && (
          <button className="btn danger" onClick={() => setConfirm(true)}>
            Remove
          </button>
        )}
      </div>
      {confirm && (
        <div className="row confirm-line">
          <span className="small" style={{ color: "var(--danger)" }}>
            Remove {t.name} and {t.kind === "tx" ? `its ${plural(t.count, "entry", "entries")}` : "all its account values"}? This can't be undone.
          </span>
          <button
            className="btn danger"
            onClick={() =>
              run(async () => {
                await api.deleteTracker(t.id);
                notify(`${t.name} removed`);
              })
            }
          >
            Remove for good
          </button>
          <button className="btn" onClick={() => setConfirm(false)}>
            Keep it
          </button>
        </div>
      )}
      <FormError error={error} />
    </div>
  );
}

export function BookDialog({ b, google, onClose, onChanged, onRefresh }: { b: Book; google: GoogleCtl; onClose: () => void; onChanged: () => void; onRefresh: () => void }) {
  const [name, setName] = useState(b.name);
  const [start, setStart] = useState(b.startDate);
  const [end, setEnd] = useState(b.endDate ?? "");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      onChanged();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={b.name} onClose={onClose}>
      <div className="row between">
        <h2>{b.name}</h2>
        <span className={b.isGoogle ? "badge google" : "badge local"}>{b.isGoogle ? "Google Sheets" : "On this device"}</span>
      </div>

      <form
        className="dialog-section"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          run(async () => {
            await api.updateBook(b.id, name, start, end || null);
            notify("Book saved");
          });
        }}
      >
        <b>Name and timeframe</b>
        <label className="field">
          <Label text="Name" req />
          <input className="req-input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <div className="field" style={{ flex: "1 1 160px" }}>
            Start
            <DateField value={start} onChange={setStart} ariaLabel="Start date" />
          </div>
          <div className="field" style={{ flex: "1 1 160px" }}>
            End
            <DateField value={end} min={start} onChange={setEnd} placeholder="Ongoing" ariaLabel="End date" />
            {end && (
              <button type="button" className="link small" style={{ alignSelf: "flex-start" }} onClick={() => setEnd("")}>
                Make it ongoing
              </button>
            )}
          </div>
        </div>
        <button type="submit" className="btn primary" style={{ alignSelf: "flex-start" }} disabled={busy}>
          Save changes
        </button>
      </form>

      <div className="dialog-section">
        <b>Trackers</b>
        <span className="muted small">Each tracker is its own tab{b.isGoogle ? " in the spreadsheet; renaming one renames its tab" : ""}.</span>
        {b.trackers.map((t) => (
          <TrackerEditRow key={`${t.id}-${t.name}-${t.openingCents}`} t={t} canRemove={b.trackers.length > 1} onChanged={onRefresh} />
        ))}
      </div>

      {b.spreadsheetId ? (
        <div className="dialog-section">
          <b>Google Sheets</b>
          <span className="muted small">{b.syncedAt ? `Last synced ${new Date(b.syncedAt).toLocaleString()}.` : "Not synced yet."}</span>
          <button className="btn outline-blue" style={{ alignSelf: "flex-start" }} onClick={() => openSheet(b.spreadsheetId!)}>
            Open in Google Sheets
          </button>
        </div>
      ) : (
        <div className="dialog-section">
          <b>Back up to Google Sheets</b>
          <span className="muted small">
            {google.connecting ? "Finish signing in in your browser…" : "Creates a spreadsheet in your Google Drive and keeps it in sync from now on."}
          </span>
          <button
            className="btn outline-blue"
            style={{ alignSelf: "flex-start" }}
            disabled={busy && !google.connecting}
            onClick={async () => {
              if (google.connecting) return google.cancel();
              if (!google.email && !(await google.connect(false))) return;
              run(async () => {
                await api.pushBook(b.id);
                notify("Spreadsheet created");
              });
            }}
          >
            {google.connecting ? "Cancel sign-in" : busy ? "Working…" : google.email ? "Back up to Google Sheets" : "Connect Google and back up"}
          </button>
        </div>
      )}

      <div className="dialog-section">
        <b style={{ color: "var(--danger)" }}>Remove from this device</b>
        <span className="muted small">
          {b.spreadsheetId
            ? "Removes the book from this device only. The spreadsheet stays in your Google Drive, and you can add it back from Settings."
            : confirm
              ? "This deletes the book and every entry in it from this device. It can't be undone."
              : `Deletes ${b.name} and its entries from this device.`}
        </span>
        <span className="row">
          <button
            className="btn danger"
            disabled={busy}
            onClick={() =>
              confirm
                ? run(async () => {
                    await api.deleteBook(b.id);
                    notify(`${b.name} removed`);
                  })
                : setConfirm(true)
            }
          >
            {confirm ? "Remove for good" : "Remove from this device"}
          </button>
          {confirm && (
            <button className="btn" onClick={() => setConfirm(false)}>
              Keep it
            </button>
          )}
        </span>
      </div>

      <FormError error={error} />
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn big" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}

// ---------- Entry (deposit / expense) ----------

/** Categories an entry can be filed under: subcategories replace a parent that has them. */
export function entryTargets(cats: Category[]): Target[] {
  return cats.flatMap((c) =>
    c.kind === "subs" ? c.subs.map((s) => ({ id: s.id, label: `${c.name} · ${s.name}`, itemized: false })) : [{ id: c.id, label: c.name, itemized: c.kind === "itemized" }],
  );
}

export const entryNotice = (kind: TxKind, cents: number) => `${kind === "deposit" ? "Deposit" : "Expense"} added · ${fmt.money(cents)}`;

export function EntryDialog({
  tracker,
  initialKind,
  categoryId,
  onClose,
  onSaved,
}: {
  tracker: TrackerView;
  initialKind: TxKind;
  categoryId?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const targets = entryTargets(tracker.categories);
  return (
    <Modal title="New entry" onClose={onClose}>
      <h2>New entry · {tracker.name}</h2>
      <EntryForm
        layout="stack"
        trackerId={tracker.id}
        targets={targets}
        min={tracker.startDate}
        max={tracker.endDate ?? undefined}
        initial={{ kind: initialKind, date: defaultDate(tracker.startDate, tracker.endDate), categoryId: categoryId ?? targets[0]?.id ?? "", amount: "", description: "" }}
        submitLabel="Save entry"
        autoFocus
        onCancel={onClose}
        onSubmit={async (entry) => {
          await api.addTransaction(entry);
          notify(entryNotice(entry.kind, entry.amountCents));
          onSaved();
        }}
      />
    </Modal>
  );
}

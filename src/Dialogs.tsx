import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, errText, openSheet, parseCents, today } from "./api";
import type { Book, Category, Kind, SubEdit, TrackerView } from "./api";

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

// ---------- New book / tracker ----------

export function NewBookDialog({
  books,
  connected,
  onClose,
  onCreated,
}: {
  books: Book[];
  connected: boolean;
  onClose: () => void;
  onCreated: (trackerId: string, pushError?: string) => void;
}) {
  const [name, setName] = useState("");
  const [dest, setDest] = useState("new"); // "new" or an existing book id
  const [start, setStart] = useState(today());
  const [end, setEnd] = useState("");
  const [ongoing, setOngoing] = useState(true);
  const [google, setGoogle] = useState(connected);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError("Give it a name");
    if (dest === "new" && !ongoing && !end) return setError("Pick an end date or choose Ongoing");
    setBusy("Creating…");
    setError(null);
    try {
      if (dest !== "new") return onCreated(await api.addTracker(dest, name, []));
      const [bookId, trackerId] = await api.createBook({ name, startDate: start, endDate: ongoing ? null : end, trackerName: name, categories: [] });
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
      <form onSubmit={submit} style={{ display: "contents" }}>
        <h2>New book</h2>
        <label className="field">
          <span>Name</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Checking" />
        </label>

        <label className="field">
          <span>Spreadsheet</span>
          <select value={dest} onChange={(e) => setDest(e.target.value)}>
            <option value="new">Its own new book</option>
            {books.map((b) => (
              <option key={b.id} value={b.id}>
                Add as a tracker in {b.name}
              </option>
            ))}
          </select>
        </label>

        {dest === "new" && (
          <fieldset style={{ border: 0, padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 8 }}>
            <legend className="field" style={{ paddingBottom: 6 }}>
              <span>Timeframe</span>
            </legend>
            <div className="row">
              <label className="field" style={{ flex: "1 1 160px" }}>
                Start
                <input type="date" required value={start} onChange={(e) => setStart(e.target.value)} />
              </label>
              <label className="field" style={{ flex: "1 1 160px" }}>
                End
                <input type="date" disabled={ongoing} value={end} min={start} onChange={(e) => setEnd(e.target.value)} />
              </label>
            </div>
            <label className="check">
              <input type="checkbox" checked={ongoing} onChange={(e) => setOngoing(e.target.checked)} /> Ongoing (no end date)
            </label>
          </fieldset>
        )}

        {dest === "new" && (
          <div className="field">
            <span>Save to</span>
            <div className="choices">
              <button type="button" className="choice" aria-pressed={google} disabled={!connected} onClick={() => setGoogle(true)}>
                <b>Google Sheets</b>
                <span className="small muted">{connected ? "Synced to your Google Drive" : "Connect Google in Settings first"}</span>
              </button>
              <button type="button" className="choice" aria-pressed={!google} onClick={() => setGoogle(false)}>
                <b>This device only</b>
                <span className="small muted">Works offline, push later</span>
              </button>
            </div>
          </div>
        )}

        <p className="muted small" style={{ margin: 0 }}>
          You'll add categories inside the book.
        </p>

        <FormError error={error} />
        <Actions busy={!!busy} label={busy ?? (dest === "new" ? "Create book" : "Add tracker")} onClose={onClose} />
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
          <span>Name</span>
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
    run(() => api.saveCategory(cat.id, name, kind, finalSubs));
  };

  const del = () => {
    if (total > 0 && confirm !== "delete") return setConfirm("delete");
    run(() => api.deleteCategory(cat.id));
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
          <span>Name</span>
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

export function BookDialog({ b, connected, onClose, onChanged }: { b: Book; connected: boolean; onClose: () => void; onChanged: () => void }) {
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
        onSubmit={(e) => {
          e.preventDefault();
          run(() => api.updateBook(b.id, name, start, end || null));
        }}
      >
        <b>Name and timeframe</b>
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="row">
          <label className="field" style={{ flex: "1 1 160px" }}>
            Start
            <input type="date" required value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="field" style={{ flex: "1 1 160px" }}>
            End (blank means ongoing)
            <input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} />
          </label>
        </div>
        <button type="submit" className="btn primary" style={{ alignSelf: "flex-start" }} disabled={busy}>
          Save changes
        </button>
      </form>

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
          <b>Push to Google Sheets</b>
          <span className="muted small">
            {connected ? "Creates a spreadsheet in your Google Drive and keeps it in sync from now on." : "Connect Google in Settings to back up and sync this book."}
          </span>
          <button className="btn outline-blue" style={{ alignSelf: "flex-start" }} disabled={!connected || busy} onClick={() => run(() => api.pushBook(b.id))}>
            {busy ? "Working…" : "Push to Google Sheets"}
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
          <button className="btn danger" disabled={busy} onClick={() => (confirm ? run(() => api.deleteBook(b.id)) : setConfirm(true))}>
            {confirm ? "Delete for good" : "Remove from this device"}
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
export function entryTargets(cats: Category[]) {
  return cats.flatMap((c) =>
    c.kind === "subs" ? c.subs.map((s) => ({ id: s.id, label: `${c.name} · ${s.name}`, itemized: false })) : [{ id: c.id, label: c.name, itemized: c.kind === "itemized" }],
  );
}

export function EntryDialog({
  tracker,
  initialKind,
  onClose,
  onSaved,
}: {
  tracker: TrackerView;
  initialKind: "deposit" | "expense";
  onClose: () => void;
  onSaved: () => void;
}) {
  const targets = entryTargets(tracker.categories);
  const [kind, setKind] = useState(initialKind);
  const [amount, setAmount] = useState("");
  const [categoryId, setCategoryId] = useState(targets[0]?.id ?? "");
  const [date, setDate] = useState(defaultDate(tracker.startDate, tracker.endDate));
  const [description, setDescription] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cents = parseCents(amount);
    if (cents === null) return setError("Enter an amount like 12.50");
    if (!categoryId) return setError("Add a category first");
    setBusy(true);
    setError(null);
    try {
      await api.addTransaction({ trackerId: tracker.id, categoryId, date, kind, amountCents: cents, description, note });
      onSaved();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title="New entry" onClose={onClose}>
      <form onSubmit={submit} style={{ display: "contents" }}>
        <h2>New entry · {tracker.name}</h2>
        <div className="seg" role="group" aria-label="Type">
          <button type="button" style={{ flex: 1 }} aria-pressed={kind === "expense"} onClick={() => setKind("expense")}>
            Expense
          </button>
          <button type="button" style={{ flex: 1 }} aria-pressed={kind === "deposit"} onClick={() => setKind("deposit")}>
            Deposit
          </button>
        </div>
        <label className="field">
          <span>Amount</span>
          <input autoFocus inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" style={{ fontSize: 20, fontWeight: 600, minHeight: 48 }} />
        </label>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <label className="field" style={{ flex: "1 1 200px" }}>
            <span>Category</span>
            <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              {targets.length === 0 && <option value="">No categories yet</option>}
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field" style={{ flex: "1 1 160px" }}>
            <span>Date</span>
            <input type="date" required value={date} min={tracker.startDate} max={tracker.endDate ?? undefined} onChange={(e) => setDate(e.target.value)} />
          </label>
        </div>
        <label className="field">
          <span>{targets.find((t) => t.id === categoryId)?.itemized ? "Item" : "Description"} (optional)</span>
          <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What was it?" />
        </label>
        <label className="field">
          <span>Note (optional)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note" />
        </label>
        <FormError error={error} />
        <Actions busy={busy} label="Save entry" onClose={onClose} />
      </form>
    </Modal>
  );
}

import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";

export type Kind = "simple" | "subs" | "itemized";
export type TrackerSummary = { id: string; name: string; depositsCents: number; expensesCents: number };
export type Book = {
  id: string;
  name: string;
  startDate: string;
  endDate: string | null;
  isGoogle: boolean;
  spreadsheetId: string | null;
  syncedAt: string | null;
  dirty: boolean;
  trackers: TrackerSummary[];
};
export type GoogleStatus = { configured: boolean; email: string | null };
export type RemoteBook = { id: string; name: string; startDate: string; endDate: string | null; modified: string; added: boolean };
export const openSheet = (id: string) => openUrl(`https://docs.google.com/spreadsheets/d/${id}/edit`);
export type Category = {
  id: string;
  parentId: string | null;
  name: string;
  kind: Kind;
  depositsCents: number;
  expensesCents: number;
  count: number;
  subs: Category[];
};
export type Tx = {
  id: string;
  date: string;
  kind: "deposit" | "expense";
  amountCents: number;
  description: string;
  note: string;
  categoryId: string;
  categoryName: string;
};
export type TrackerView = {
  id: string;
  name: string;
  bookId: string;
  bookName: string;
  startDate: string;
  endDate: string | null;
  depositsCents: number;
  expensesCents: number;
  categories: Category[];
  recent: Tx[];
};
export type NewCategory = { name: string; kind: Kind; subs: string[] };
export type NewTx = {
  trackerId: string;
  categoryId: string;
  date: string;
  kind: "deposit" | "expense";
  amountCents: number;
  description: string;
  note: string;
};
export type Settings = { theme: "light" | "dark" | "system"; currency: string; dateFormat: string; itemEntry: "single" | "grid" };
export type SubEdit = { id: string | null; name: string };

export const api = {
  listBooks: (from: string, to: string) => invoke<Book[]>("list_books", { from, to }),
  createBook: (a: { name: string; startDate: string; endDate: string | null; trackerName: string; categories: NewCategory[] }) =>
    invoke<[string, string]>("create_book", a), // [bookId, trackerId]
  addTracker: (bookId: string, name: string, categories: NewCategory[]) =>
    invoke<string>("add_tracker", { bookId, name, categories }),
  updateBook: (id: string, name: string, startDate: string, endDate: string | null) =>
    invoke<void>("update_book", { id, name, startDate, endDate }),
  deleteBook: (id: string) => invoke<void>("delete_book", { id }),
  addCategory: (trackerId: string, category: NewCategory) => invoke<string>("add_category", { trackerId, category }),
  trackerView: (trackerId: string, from: string, to: string) => invoke<TrackerView>("tracker_view", { trackerId, from, to }),
  categoryItems: (categoryId: string, from: string, to: string) => invoke<Tx[]>("category_items", { categoryId, from, to }),
  addTransaction: (entry: NewTx) => invoke<string>("add_transaction", { entry }),
  addTransactions: (entries: NewTx[]) => invoke<number>("add_transactions", { entries }),
  saveCategory: (id: string, name: string, kind: Kind, subs: SubEdit[]) => invoke<void>("save_category", { id, name, kind, subs }),
  deleteCategory: (id: string) => invoke<void>("delete_category", { id }),
  categoryCounts: (trackerId: string) => invoke<Record<string, number>>("category_counts", { trackerId }),
  deleteTransaction: (id: string) => invoke<void>("delete_transaction", { id }),
  getSettings: () => invoke<Record<string, string>>("get_settings"),
  setSetting: (key: keyof Settings, value: string) => invoke<void>("set_setting", { key, value }),
  googleStatus: () => invoke<GoogleStatus>("google_status"),
  googleConnect: () => invoke<string>("google_connect"),
  googleDisconnect: () => invoke<void>("google_disconnect"),
  pushBook: (id: string) => invoke<void>("push_book", { id }),
  syncBooks: (all: boolean) => invoke<string[]>("sync_books", { all }),
  discoverBooks: () => invoke<RemoteBook[]>("discover_books"),
  importBook: (spreadsheetId: string) => invoke<string>("import_book", { spreadsheetId }),
};

export const DEFAULT_SETTINGS: Settings = { theme: "light", currency: "USD", dateFormat: "MMM D, YYYY", itemEntry: "single" };

// ---------- dates ----------

const pad = (n: number) => String(n).padStart(2, "0");
export const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
export const thisMonth = () => today().slice(0, 7);
export function monthRange(ym: string): [string, string] {
  const [y, m] = ym.split("-").map(Number);
  const last = new Date(y, m, 0).getDate();
  return [`${ym}-01`, `${ym}-${pad(last)}`];
}
export function shiftMonth(ym: string, by: number): string {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + by, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const monthLabel = (ym: string) => `${MONTHS_LONG[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

/** Accepts ISO dates and whatever a spreadsheet pastes ("11/3/2026", "Nov 3, 2026"). Returns ISO or null. */
export function parseDateLoose(input: string): string | null {
  const s = input.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (!s || Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function fmtDate(iso: string, fmt: string): string {
  const [y, m, d] = iso.split("-");
  const mon = MONTHS[Number(m) - 1];
  if (fmt === "YYYY-MM-DD") return iso;
  if (fmt === "D MMM YYYY") return `${Number(d)} ${mon} ${y}`;
  return `${mon} ${Number(d)}, ${y}`;
}

// ---------- money ----------

/** "1,234.5" -> 123450. Returns null for anything that isn't a positive amount with at most 2 decimals. */
export function parseCents(input: string): number | null {
  const s = input.replace(/[,\s]/g, "");
  if (!/^\d+(\.\d{0,2})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

export function fmtMoney(cents: number, currency: string, sign = false): string {
  const s = new Intl.NumberFormat(undefined, { style: "currency", currency }).format(Math.abs(cents) / 100);
  if (!sign) return cents < 0 ? `-${s}` : s;
  return cents > 0 ? `+${s}` : cents < 0 ? `-${s}` : s;
}

export const errText = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : "Something went wrong");

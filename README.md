# Finance Tracker

A personal finance app for **Windows** and **macOS** that keeps your money in **your own Google Sheets**.

Log deposits and expenses, or track what your accounts are worth month by month. Everything syncs to spreadsheets in your Google Drive that stay easy to read and edit by hand. There is no server and no account with us; your data lives on your device and in your Drive.

> **Status:** early test version (0.2). Expect rough edges, and keep your own backup of anything important.

## What it does

- **Books and trackers.** A *book* is one spreadsheet, like "Personal Finance" or "Vacations". Each *tracker* inside it is a tab, like Checking, Savings or "Japan 2026". Every book has a timeframe you choose.
- **Transaction trackers** for deposits and expenses:
  - Categories, subcategories (Utilities → Electric, Water) and itemized categories for lots of small purchases.
  - A spreadsheet-style quick grid that accepts rows pasted from Excel or Google Sheets.
  - An optional starting balance, so existing accounts show the right balance.
  - Totals for the whole timeframe, a month, or a custom range, with filtering by subcategory.
- **Asset tracking** for net worth:
  - Asset and liability accounts with one value per month. Each month carries over the last value until you change it.
  - A summary with a net-worth chart, a year grid that works like a spreadsheet, and a month view.
- **Google Sheets sync:**
  - Each book becomes a readable spreadsheet with formatted tabs, category dropdowns, an Overview tab with totals and pivots, and a net-worth chart.
  - Edits made in the sheet sync back to the app.
  - The app can only see spreadsheets it created (`drive.file` access).
- **Works offline.** Books can stay on one device only and be pushed to Google Sheets later.
- **Light and dark mode**, keyboard-friendly forms, and the app's own calendar.

## Install

Download the installer from **[Releases](../../releases)** (the newest version is at the top).

### Windows

1. Download `Finance Tracker_x.y.z_x64-setup.exe` and run it.
2. Windows SmartScreen may say it "protected your PC" because the app isn't code-signed yet. Click **More info → Run anyway**.
3. Start **Finance Tracker** from the Start menu.

### macOS (Apple Silicon and Intel)

1. Download the `.dmg` for your Mac: `aarch64` for Apple Silicon (M1–M4), `x64` for Intel.
2. Open it and drag **Finance Tracker** into **Applications**.
3. The app isn't notarized by Apple yet, so the first launch is blocked:
   - Open the app once, then go to **System Settings → Privacy & Security**, click **Open Anyway** and confirm.
   - Version 0.2.0 and earlier may say the app **"is damaged and can't be opened"**. Install a newer version, or run this once in Terminal and open it again:
     ```bash
     xattr -cr "/Applications/Finance Tracker.app"
     ```

### Connect Google

1. Click **Connect** in the sidebar. Your browser opens to sign in.
2. Choose your account. Google may show the app as `silverhawkq.github.io`, its website, instead of "Finance Tracker".
3. Allow access to *the Google Drive files this app uses*. The app can't see any of your other files.
4. Choose which books to sync: ones already in your Google Drive, and ones saved only on this device. You can do this later from **Settings → Find my books**.

The app syncs when it opens, after each change, and when you come back to it. If your sign-in expires, click **Reconnect** in the sidebar.

Your sign-in is stored in your computer's keychain (Windows Credential Manager or macOS Keychain). App settings such as theme, currency and date format stay on each device.

## Privacy

- No backend server: the app talks directly to Google from your computer.
- Your data is kept in a local database on your computer, and in your own Google Drive for books you connect.
- Read the full [privacy policy](https://silverhawkq.github.io/finance-tracker/privacy.html).
- The app requests only the `drive.file` permission, so it can see only files it created, plus your email address to show which account is connected.

## Build from source

Requirements: [Rust](https://rustup.rs) (stable), [Bun](https://bun.sh), and on macOS the Xcode command-line tools (`xcode-select --install`). On Windows, the Microsoft C++ Build Tools are also needed.

```bash
git clone https://github.com/SilverhawkQ/finance-tracker.git
cd finance-tracker
bun install
bun run tauri dev     # run in development
bun run tauri build   # build installers into src-tauri/target/release/bundle/
```

Development builds keep their own database and Google sign-in (`com.fintrack.app.dev`), separate from the installed app, so testing doesn't touch your real books.

For a Mac build that runs on both Apple Silicon and Intel:

```bash
rustup target add x86_64-apple-darwin
bun run tauri build --target universal-apple-darwin
```

### Google sign-in for your own build

Without a Google OAuth client the app builds and runs offline only. To turn on Google:

1. In [Google Cloud Console](https://console.cloud.google.com), create a project and enable the **Google Sheets API** and the **Google Drive API**.
2. Under **Google Auth Platform**:
   - Set up branding.
   - Choose **External** under **Audience**, and add yourself as a test user.
   - Add the scope `https://www.googleapis.com/auth/drive.file`.
3. Go to **Clients → Create client → Desktop app**, then **Download JSON**.
4. Save that file as `src-tauri/google-client.json`. It's git-ignored, so never commit it.
5. While the project's publishing status is **Testing**, Google ends every sign-in after 7 days. To avoid that, choose **Audience → Publish app**.
6. Rebuild. The client is built into the app, so a build made before the file was added has no Google sign-in.

### Releases

[`.github/workflows/build.yml`](.github/workflows/build.yml) builds the Windows installer and both Mac disk images on GitHub Actions.

- **Run it by hand** from the Actions tab, or **push a tag** such as `v0.2.0` to also create a draft release.
- It reads the OAuth client from the repository secret `GOOGLE_CLIENT_JSON`.

## Project layout

```
src/                 React + TypeScript UI
  App.tsx            app shell, dashboard, tracker and category pages, settings
  NetWorth.tsx       asset tracking: summary chart, year grid, month view
  Dialogs.tsx        books, trackers, categories, entries
  ItemGrid.tsx       spreadsheet-style quick entry
  ui.tsx             shared pieces: date picker, entry form, notifications
src-tauri/src/       Rust core
  db.rs              SQLite storage and rules (money in integer cents)
  networth.rs        account values and month carry-over
  auth.rs            Google sign-in (loopback + PKCE, keychain)
  google.rs          Sheets / Drive REST calls
  sync.rs            sheet layout, two-way sync, finding and importing books
```

Run the core's tests with `cargo test` inside `src-tauri/`.

## Built with

[Tauri 2](https://tauri.app), React 19, TypeScript, Vite, Rust and SQLite (rusqlite).

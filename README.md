# Steam Auto-Seller

A local Node.js tool with a web UI for automatically listing Steam inventory items on the Community Market and handling mobile confirmations under a price limit.

> **AI Disclaimer:** This project was built with AI assistance. Review the code yourself before signing in with your Steam account, and test your filters in Dry-Run mode first. Use at your own risk — automated market activity can be affected by Steam rate limits or policy changes.

## What it does

- **Game plugins (`plugins/`)** — each game has its own plugin folder so new games can be added without touching the core code. Currently included:
  - **CS2 (`plugins/cs2`)** — filter by rarity (e.g. Consumer Grade / gray), wear (e.g. Well-Worn, Battle-Scarred), category, and AND/OR rules. Knives, gloves, StatTrak, Souvenir, and stickered skins are excluded by default.
  - **Steam Items (`plugins/steam-items`)** — trading cards, backgrounds, emoticons, and booster packs. Foil cards and gems are excluded by default, and you can set how many copies to keep.
  - **Banana (`plugins/banana`)** — sells extra common/uncommon duplicates while keeping 1 copy of each banana and skipping rare names (`Golden`, `Diamond`, etc.).
- **Automatic wallet currency & balance** — automatically detects your Steam Wallet currency (USD, CAD, EUR, GBP, PLN, BRL, JPY, etc.) and live balance when signed in, and displays all prices, charts, and caps across the dashboard in your account's currency.
- **Pricing** — pulls Steam Market price history and defaults to the max price from the past 7 days (`week_max`). Also supports 7-day average, median, lowest listing, or undercutting by `0.01`. Calculates Steam's 5% + 10% fees so you see both the listing price and what you actually receive.
- **Optional rule-based Auto-Sell** — toggle **Rule Auto-Sell** ON or OFF from the top bar anytime. Turn it off if you only want to browse prices/charts, sell directly from your inventory, or run fixed-price timed sells.
- **Inventory, direct multi-select selling & persistent price cache** — browse all items across your games (with true stack counts), check one or more items to sell directly from the Inventory tab with an "Are you sure?" quantity/price confirmation modal, and click any item for an interactive historical price and volume chart (`7D`, `30D`, `90D`, `1Y`, `All`). Fetched prices and trends are saved locally per account in `data/price-cache.json` while you own the item and automatically deleted once you sell all copies.
- **Built-in Steam Authenticator (SDA) & mobile confirmations** — enroll this app directly as your Steam Mobile Authenticator in the **Authenticator (SDA)** tab (or import an existing `.maFile`). Displays live 5-character Steam Guard codes for all saved accounts, auto-confirms market listings at or below your price cap (default `$1.00`), and holds anything over the cap — plus all trade offers (hard-blocked from auto-confirm) — in the **Confirmations** tab for manual approval. Sensitive actions (revealing your `Rxxxxx` revocation code, exporting an encrypted or plaintext `.maFile` backup, or disabling 2FA) require re-entering your Master Passphrase.
- **Master-Password encrypted vault (`data/vault.json`) with OS Face / PIN Quick-Unlock & New-Computer 2FA** — all saved Steam accounts, passwords, refresh tokens, and SDA keys are encrypted with `scrypt` + `AES-256-GCM` with no key file written to disk. Defaults to unlocking with your computer's native **Windows Hello (Face / Fingerprint / PIN)** or **Linux system authentication** on the same machine, locks automatically on inactivity or Windows screen lock, and supports **Vault 2FA** (6-digit TOTP authenticator app + recovery codes) required whenever moving to a new computer.
- **Cross-computer / cross-OS transfer (`.sas-transfer.enc`)** — export your entire setup (accounts, passwords, Built-in SDA keys, plugin rules, disabled games, timed sells, and history) as a single encrypted file and import it on another Windows or Linux computer with mandatory 2FA verification (Vault TOTP or a one-time 6-digit Transfer Code).
- **Multiple Steam accounts** — add and switch between multiple Steam accounts right from the sidebar or Setup tab, or run a Timed Sell across all saved accounts sequentially.
- **Timed Sell schedules (auto-start, unattended options & auto-shutdown)** — schedule either rule-based plugin sells or **Specific Item** sells at a fixed price (e.g. *"sell 100 normal `Banana` at `$0.03` at 11:00 AM daily"*, even with Rule Auto-Sell off). Registers a Windows Task Scheduler job or Linux `systemd --user` timer (`cron` fallback) to wake the server early (e.g. `10:55 AM`), connect, sell at `11:00 AM`, confirm under your safety cap, and automatically shut the server back off when done. Supports strict locked-vault mode or optional per-job scoped unattended runner tokens (Windows DPAPI / Linux `secret-tool`) that let a scheduled job run while the Master Vault and web UI stay locked.
- **Dry-Run and Demo modes** — Dry-Run is on by default so nothing gets listed until you turn it off. Demo mode loads fake inventory items so you can test the filters without logging into Steam.
- **Updates** — use the **Check for Updates** button in the sidebar to check GitHub manually. The app does not check for updates automatically unless a Steam interface/API error occurs (in case Steam changed an endpoint and a fix is available).

## Install (Windows)

### Quick install (PowerShell)

Open PowerShell and run:

```powershell
irm https://raw.githubusercontent.com/derrrene/steam-auto-seller/main/install.ps1 | iex
```

This downloads the repo to `C:\Users\<YourName>\Steam-Auto-Seller`, installs Node.js LTS via `winget` if you don't have it, runs `npm install`, compiles the native Windows tray launcher (`SteamAutoSeller.exe`), and adds a **Steam Auto-Seller** icon to your Desktop and Start Menu.

- **System tray icon:** When running, the icon stays in your Windows hidden icon tray so you can always see it is active.
- **Left-click** the tray icon to open the dashboard; **right-click** for the dark menu (**Open Dashboard**, **Restart Server**, **Open Logs Folder**, **Quit**).
- **Single-instance lock:** Double-clicking the desktop icon while it is already running simply opens the dashboard instead of starting a second copy.

### Manual install (ZIP or Git)

1. Download the ZIP from GitHub (or run `git clone https://github.com/derrrene/steam-auto-seller.git`).
2. Double-click `install.bat` to install dependencies, build the tray app, and create the Desktop & Start Menu icon.
3. Double-click the **Steam Auto-Seller** icon on your Desktop anytime to launch it (or run `npm start` if you want terminal logs).

### Uninstall (Windows)

Remove via **Windows Settings → Installed Apps → Steam Auto-Seller**, the **Uninstall Steam Auto-Seller** Start Menu shortcut, or by double-clicking `uninstall.bat` in the install folder. The uninstaller stops the app, deletes scheduled tasks, shortcuts, registry entry, and app files, and lets you choose whether to keep your settings and encrypted accounts (backed up so reinstalling restores them automatically) or delete everything.

## Install & Uninstall (Linux)

### Quick install (bash)

```bash
curl -fsSL https://raw.githubusercontent.com/derrrene/steam-auto-seller/main/install.sh | bash
```

This installs to `~/Steam-Auto-Seller`, checks/installs Node.js 18+, runs `npm install`, creates `start.sh` (with single-instance protection and automatic browser open), and adds **Steam Auto-Seller** and **Uninstall Steam Auto-Seller** icons to your Applications menu (and Desktop if present). Timed Sells automatically use **`systemd --user` timers** (falling back to `cron`) to wake the server early, sell on time, and shut back down.

### Uninstall (Linux)

Launch **Uninstall Steam Auto-Seller** from your Applications menu or run `~/Steam-Auto-Seller/uninstall.sh` (`--keep-settings` or `--remove-all` supported). It stops the server, removes all `systemd --user` timers / `cron` entries, desktop shortcuts, icon, and app folder, with the same optional backup of settings and encrypted accounts.

## Usage

### 1. Test your filters first
Open `http://127.0.0.1:3456`. If you want to try the UI before logging in, turn on **Demo Inventory** at the top and click **Scan & Preview**. Dry-Run mode is enabled by default, so clicking sell only simulates the run.

### 2. Edit rules per game
Open the **Game Plugins** tab.
- **CS2** defaults to `OR` matching with `Consumer Grade` + `Well-Worn` / `Battle-Scarred`, priced at the 7-day high. Switch match logic to `AND` if you only want items that meet both conditions.
- **Banana** defaults to keeping 1 copy of each item and selling duplicates.
- Click **Save Rules** after changing anything.

### 3. Unlock your vault & connect your Steam account
On first open, create a **Master Passphrase** (at least 8 characters) to initialize `data/vault.json` (if you are upgrading from an older install, it automatically encrypts and migrates your existing saved accounts and shreds the old key file).

Then open **Steam & Vault Setup**:
- **Without 2FA keys:** Enter your Steam username and password, click **Save Account Locally**, then **Connect to Steam** and approve on your phone or enter your 5-character Guard code. You can scan your real inventory and list items, confirming them on your phone as usual.
- **Built-in Authenticator (SDA) or `.maFile` (auto-confirm):** Open the **Authenticator (SDA)** tab to attach this app directly as your Steam Mobile Authenticator (write down your `Rxxxxx` revocation code — the app requires you to confirm it before finalizing with your SMS code), or import an existing `.maFile` in **Steam & Vault Setup**.
  - Note: enabling or switching authenticators triggers Steam's standard 7–15 day trade/market hold. Keep your Steam revocation code (`Rxxxxx`) and an encrypted backup somewhere safe.

### 4. Go live
1. Set your **Auto-Confirm Cap** (e.g. `$1.00`) in the Overview tab and click **Save Controls**.
2. Turn **Demo Inventory** off and run **Scan & Preview** on your real inventory while still in Dry-Run mode.
3. Uncheck anything you don't want listed.
4. Turn **Dry-Run Mode** off and click **List Selected on Steam**.
5. Listings above your cap show up in the **Confirmations** tab where you can confirm or cancel them.

## Adding more games

Drop a new folder in `plugins/<game-id>/index.js` following [plugins/README.md](plugins/README.md) and restart the server. The dashboard picks up new plugins automatically.

## Privacy & security

- **Local-only server:** Binds strictly to `127.0.0.1` and talks only to Steam (plus GitHub when you check for updates).
- **Web security protections:** Enforces strict `Host` header validation (blocks DNS rebinding), `Origin` / `Referer` / `Sec-Fetch-Site` checks, `HttpOnly; SameSite=Strict` session cookies, double-submit `X-CSRF-Token` validation on all state-changing API routes, `Content-Security-Policy`, `X-Frame-Options: DENY`, `no-store` API caching, and sanitized HTML/CSS rendering.
- **Master-Password Vault (`data/vault.json`):** Saved Steam passwords, refresh tokens, and SDA keys are encrypted with `scrypt` (`N=131072`) + `AES-256-GCM` with zero key file on disk, atomic `fsync` writes + rolling backups, brute-force unlock backoff, idle + Windows screen-lock auto-lock, and log redaction. Never share `data/`, your `.maFile`, or your Steam revocation code.
- **Pre-push privacy scanner:** A Git `pre-commit` / `pre-push` hook (`npm run check:privacy`) automatically scans tracked, staged, and pushed files before every commit and push to block accidental leaks of API keys, `.maFile` secrets, emails, or local PC paths/usernames.
- Unit tests can be run with `npm test`.

## License

[MIT](LICENSE)

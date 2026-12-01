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
- **Inventory & price charts** — browse all items across your games (both matched and protected), filter/sort by game, price, or 7-day change, batch-fetch prices with live progress, and click any item to open an interactive historical price and volume chart (`7D`, `30D`, `90D`, `1Y`, `All`).
- **Mobile confirmations with a price cap** — if you import your `.maFile` (`shared_secret` and `identity_secret`), market listings at or below your cap (default `$1.00`) are confirmed automatically. Anything over the cap — and all trade offers — stay in the **Confirmations** tab for manual approval (or phone approval).
- **Multiple Steam accounts** — add and switch between multiple Steam accounts right from the sidebar or Setup tab (all encrypted locally in `data/secrets.json`), or run a Timed Sell across all saved accounts sequentially.
- **Timed Sell schedules (auto-start & auto-shutdown)** — schedule jobs like *"sell up to 100 Bananas at 11:00 AM daily"* in the **Timed Sells** tab. Registers a Windows Task Scheduler job to wake `SteamAutoSeller.exe` early (e.g. `10:55 AM`), connect, sell at `11:00 AM`, confirm under your safety cap, and automatically shut the server back off when done.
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

## Usage

### 1. Test your filters first
Open `http://127.0.0.1:3456`. If you want to try the UI before logging in, turn on **Demo Inventory** at the top and click **Scan & Preview**. Dry-Run mode is enabled by default, so clicking sell only simulates the run.

### 2. Edit rules per game
Open the **Game Plugins** tab.
- **CS2** defaults to `OR` matching with `Consumer Grade` + `Well-Worn` / `Battle-Scarred`, priced at the 7-day high. Switch match logic to `AND` if you only want items that meet both conditions.
- **Banana** defaults to keeping 1 copy of each item and selling duplicates.
- Click **Save Rules** after changing anything.

### 3. Connect your Steam account
Open the **Steam & .maFile Setup** tab:
- **Without `.maFile`:** Enter your Steam username and password, click **Save Locally**, then **Connect to Steam** and type the 5-character code from your phone. You can scan your real inventory and list items, then confirm them on your phone as usual.
- **With `.maFile` (auto-confirm):** Import a `.maFile` from a desktop authenticator like Steam Desktop Authenticator (SDA) or ArchiSteamFarm. Once imported, the app generates login codes and auto-confirms market listings under your price cap.
  - Note: switching Steam Guard to SDA triggers Steam's standard 7–15 day trade/market hold. Keep your Steam revocation code (`Rxxxxx`) written down somewhere safe.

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
- **Web security protections:** Enforces strict `Host` header validation (blocks DNS rebinding), `Origin` / `Sec-Fetch-Site` checks, per-session `X-CSRF-Token` validation on all state-changing API routes, `Content-Security-Policy`, `X-Frame-Options: DENY`, `no-store` API caching, and sanitized HTML/CSS rendering.
- **Encrypted local credentials:** Saved Steam credentials and `.maFile` secrets are encrypted on disk (`AES-256-GCM`) inside the gitignored `data/` folder and redacted from logs. Never share `data/`, your `.maFile`, or your Steam revocation code.
- **Pre-push privacy scanner:** A Git `pre-commit` / `pre-push` hook (`npm run check:privacy`) automatically scans tracked files before every commit and push to block accidental leaks of API keys, `.maFile` secrets, emails, or local PC paths/usernames.
- Unit tests can be run with `npm test`.

## License

[MIT](LICENSE)

# ⚡ Steam Community Market Auto-Seller

A local-first **Steam Community Market Auto-Seller** with a modular **Game Plugin system**, **7-day Market Price History strategies** (such as *Max Price of the Past Week*), **safety-capped Steam Guard mobile confirmations**, and a **local Web Dashboard UI**.

Built for selling items you already own — safely, automatically, and strictly on your own PC (`127.0.0.1`).

---

## ✨ Key Features

- **🧩 Modular Game Plugins (`plugins/`)** — Built-in plugins ready out of the box, plus a clean plugin interface to add more games anytime:
  - **🎯 Counter-Strike 2 (`cs2`)** — Filter by rarity (e.g., *Consumer Grade / Gray*), exterior wear (e.g., *Well-Worn & Battle-Scarred*), AND/OR match logic, item categories, plus automatic protection for **Knives, Gloves, StatTrak™, Souvenir, and stickered skins**.
  - **🃏 Steam Community Items (`steam-items`)** — Trading Cards, Profile Backgrounds, Emoticons, and Booster Packs, with Foil card & Gems protection and duplicate-keeping.
  - **🍌 Banana (`banana`)** — Auto-sell common/uncommon duplicate Banana drops (AppID `2923300`) while keeping 1 of each unique banana and protecting rare keywords (`Golden`, `Diamond`, etc.).
- **📈 Smart Pricing Engine (USD)**
  - **Max price of the past 7 days** (`week_max`, default) from Steam Market price history, with an optional 95th-percentile spike trimmer.
  - Volume-weighted average, 7-day median, lowest active listing match, or lowest-listing undercut (`-$0.01`).
  - Exact Valve integer-cent fee math (5% Steam + 10% game fee, `$0.01` min each) showing both **Buyer Pays** and **You Receive** before listing.
- **📱 Safety-Capped Mobile Confirmations**
  - Uses your local Steam Guard `identity_secret` (`.maFile`) to automatically confirm Market Listings at or below your configurable USD cap (default **`$1.00`**).
  - **Holds** any listing above your cap — and **all Trade Offer confirmations** — in the Dashboard's **Confirmations** queue for manual approval (or phone confirmation).
- **🛡️ Safe By Default**
  - Starts in **Dry-Run Mode** (simulates listings without touching Steam) and includes a **Demo Inventory Mode** so you can test every filter, price chart, and confirmation rule before signing in.

---

## 🚀 Simple Installation (Windows)

### Option 1: One-Line Installer (Recommended)
Open **PowerShell** (Start Menu → type `PowerShell`) and paste:

```powershell
irm https://raw.githubusercontent.com/derrrene/steam-auto-seller/main/install.ps1 | iex
```

What this installer does automatically:
1. Downloads Steam Auto-Seller to `C:\Users\<YourName>\Steam-Auto-Seller`
2. Installs **Node.js LTS** automatically via `winget` if it isn't installed yet
3. Runs `npm install` to set up dependencies
4. Creates a **Steam Auto-Seller** shortcut on your Desktop
5. Offers to launch the Web Dashboard right away (`http://127.0.0.1:3456`)

### Option 2: Download ZIP & Double-Click
1. Click the green **`<> Code`** button above → **Download ZIP**, and extract the folder.
2. Double-click **`install.bat`** (auto-installs Node.js if needed, installs packages, and creates a Desktop shortcut).
3. Anytime you want to open the bot later, double-click **`start.bat`** or your Desktop shortcut.

### Option 3: Developer / Manual Setup
```bash
git clone https://github.com/derrrene/steam-auto-seller.git
cd steam-auto-seller
npm install
npm start
```
Then open **http://127.0.0.1:3456** in your browser.

---

## 📖 How to Use

### Step 1: Test Safely in Demo Mode (No Steam Login Needed)
1. Open the dashboard at **http://127.0.0.1:3456**.
2. Toggle **🧪 Demo Inventory Mode** ON in the top bar (leave **🛡️ DRY-RUN MODE** ON).
3. Click **🔍 Scan & Preview** to see sample CS2, Steam Items, and Banana inventories matched against your rules, complete with 7-day price sparklines, net payouts, and which items would be auto-confirmed vs. held above your safety cap.

### Step 2: Customize Your Game Rules
1. Go to the **🧩 Game Plugins** tab.
2. Pick a 1-click preset or customize each game's filters:
   - **CS2 Example (Default):** `OR` match logic + `Consumer Grade (Gray)` + `Well-Worn` & `Battle-Scarred` + Pricing Strategy `Max Price of Past N Days (7)` — automatically sells gray drops and worn skins at their 7-day high while protecting knives, StatTrak™, and stickered skins.
   - **Banana Example (Default):** `Keep At Least 1 Copy` + `Only Sell Duplicates` — keeps 1 of each banana and sells all extra common/uncommon duplicates.
3. Click **💾 Save Rules** on any game card you edit.

### Step 3: Connect Your Steam Account
Go to the **🔐 Steam & .maFile Setup** tab. You have two choices:

- **Mode A — Preview & Manual Phone Confirm (No Authenticator Switch / No Hold):**
  1. Enter your **Steam Username** and **Password** (leave `shared_secret` and `identity_secret` blank).
  2. Click **💾 Save Locally** → **🔌 Connect to Steam**.
  3. Enter the 5-character Steam Guard code from your phone when prompted.
  4. You can scan your real inventory, preview prices, and create listings (confirming them manually in your Steam Mobile app).

- **Mode B — Full Auto-Confirmations (`.maFile`):**
  1. Obtain your account's `.maFile` (containing `shared_secret` and `identity_secret`) using an open-source authenticator such as **Steam Desktop Authenticator (SDA)** or **ArchiSteamFarm**.
     > **⚠️ Steam Hold Notice:** Moving Steam Guard from your phone to SDA triggers Steam's standard one-time **7–15 day trade/market hold**. Always write down your Steam **Revocation Code (`Rxxxxx`)** safely offline.
  2. In the **🔐 Steam & .maFile Setup** tab, upload or paste your `.maFile` JSON and click **📥 Import .maFile JSON**.
  3. Click **🔌 Connect to Steam** — the bot now logs in automatically, shows your live 5-character Steam Guard code in the sidebar, and auto-confirms market listings under your safety cap!

### Step 4: Set Your Safety Cap & Go Live
1. In the **📊 Overview & Scanner** tab, set your **Auto-Confirm ≤ `$`** safety cap (e.g., `$1.00`) and click **Save Controls**.
2. Turn **Demo Inventory Mode** OFF and click **🔍 Scan & Preview** to inspect your real Steam inventory while still in **Dry-Run Mode**.
3. Uncheck any individual item you want to keep.
4. When you're happy with the preview, toggle **🛡️ DRY-RUN MODE** OFF to unlock **🔥 LIVE SELLING MODE**, then click **🔥 LIVE List Selected on Steam**.
5. Listings at or below your safety cap confirm automatically; anything above your cap appears in the **📱 Confirmations** tab for your 1-click approval or rejection.
6. *(Optional)* Enable **Auto-Scan Schedule** (e.g., every 30 minutes) to automatically scan and list new drops in the background.

---

## 🧩 Adding Plugins for More Games

Every folder inside `plugins/<game-id>/` with an `index.js` is automatically loaded on startup and rendered in the Dashboard UI. See [`plugins/README.md`](plugins/README.md) for the exact plugin template.

---

## 🔒 Security & Privacy

- **100% Local:** The Express server binds strictly to `127.0.0.1` (localhost only). Nothing is ever sent to any third-party server — only directly to Steam.
- **Gitignored Secrets:** Your credentials, refresh token, and `.maFile` secrets are stored locally in `data/secrets.json`, which is excluded in `.gitignore`.
- **Never share** your `.maFile`, `data/secrets.json`, or Steam Revocation Code (`Rxxxxx`) with anyone.
- Use responsibly and keep reasonable delays (built-in by default) to respect Steam's rate limits and terms of service.

---

## 🧪 Running Tests

```bash
npm test
```

## 📄 License

[MIT](LICENSE)

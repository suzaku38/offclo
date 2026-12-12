# Offclo

An offline server for a tactical RPG.
It answers the game client's API calls locally, so you can keep playing on your own PC without the official servers.

- **Offline mode only.** There is no account system, and the game never connects to the official servers.
- **Social features are disabled:** friends, world chat and guilds.
- Game assets are **not** included in this repository (see [Installation](#installation)).

> This is an unofficial fan project. It is not affiliated with, endorsed by, or connected to the developers or publishers.

---

## Features

- Main quests: read the story and play the battles
- Daily quests (including skip)
- Gacha (draw rates follow the original rate tables)
- Free gacha: a free 10-pull gacha with 1 guaranteed SSR, unlimited and with no cost, based on the giveaway gacha held before the service ended. Characters from collaborations are not included. SSR rate is 30% (15% Main + 15% Support), 3x the original free gacha
- Character stories
- Equipment enhancement (level up, limit break, enchant)

Also available:

- Character growth: level, affection, class up, limit break, engage, training board, memory book
- Missions, login bonuses and the present box
- Shop exchanges and fragment exchanges
- A local admin page (`/admin`) and a character viewer (`/admin/viewer`)

Your progress is saved to `data/state/user_state.json`. A new game starts from a fresh account right after the tutorial.

## Not implemented

- Friends (the friend list is a static record; adding, searching and blocking players do not work)
- World chat and guild chat
- Guilds (create, join, guild quests)
- Rankings (shown from a static record and never updated)
- Abyssal Maze
- Oracle Liberator
- Board game and slot events
- Amulet limit break, bulk enhancement and synthesis
- Legend Mastery: Legend / Tenmei enhancement
- Master Rank jewel release
- Real-money purchases
- Account creation, account linking and account deletion

---

## Requirements

- Windows 10 / 11
- [Node.js](https://nodejs.org/) 18 or later
- OpenSSL, used to create the certificates. [Git for Windows](https://gitforwindows.org/) already includes it.
- A Chromium-based browser (Chrome or Edge)
- Optional: Python 3 and `pip install UnityPy`, needed only for the character viewer

## Installation

### 1. Download this repository

Download it as a ZIP and extract it, or clone it:

```
git clone https://github.com/<your-name>/offclo.git
cd offclo
npm install
```

`npm install` downloads the Node.js packages the server needs. Run it once.

### 2. Download the assets

Download the asset archive (`offclo-assets.7z`, about 11 GB; ~16 GB extracted) from Google Drive: *([Link](https://drive.google.com/file/d/1T3qWctQlnL2qTuodxuXaXUAiPod9t5B5/view?usp=drive_link))*

You need [7-Zip](https://www.7-zip.org/), or another tool that opens `.7z` files, to extract it.
Extract it **at the `offclo` folder** (the folder that holds `server.js`), **not** inside `public`.
The archive adds the game client under `public/`, the master data zips under `files/`, and the extracted master data under `data/master_csv/`.

When you are done, the folder should look like this:

```
offclo/
├─ server.js
├─ lib/
├─ tools/
├─ files/                ← master data zips (from the archive)
│   └─ <GUID>.zip
├─ data/
│   └─ master_csv/       ← master data, extracted (from the archive)
└─ public/
   ├─ ifr.html           ← from the archive
   ├─ pcr/               ← from the archive
   ├─ pcg/               ← from the archive
   ├─ Build/             ← from the archive
   ├─ StreamingAssets/   ← from the archive
   └─ v1/                ← already in this repository, do not delete
```

**Keeping the assets somewhere else.** To store the assets in another folder or on another drive:

1. Copy `data/config.example.json` to `data/config.json`.
2. Edit its `"assets"` section. Relative paths start from the server folder; absolute paths work too.
3. Restart the server.

```json
"assets": {
  "public": "D:/LegendClover/public",
  "masterZip": "files",
  "masterCsv": "data/master_csv",
  "pcResource": "legeclox_cl/legeclox_cl_Data/resource"
}
```

| Key | Contents | Default |
|---|---|---|
| `public` | Browser client and web files (`ifr.html`, `pcr/`, `Build/`, …) | `public` |
| `masterZip` | Master data zip files (`<GUID>.zip`) | `files` |
| `masterCsv` | Master data CSV files (the contents of the zip) | `data/master_csv` |
| `pcResource` | PC client assets (only needed for the PC client) | `legeclox_cl/legeclox_cl_Data/resource` |

When the server starts, it prints the folder it uses for each asset type, and marks any folder it cannot find.

### 3. Edit the hosts file

Open `C:\Windows\System32\drivers\etc\hosts` in a text editor started **as administrator**, and add these lines:

```
127.0.0.1 play.games.dmm.com
127.0.0.1 play.games.dmm.co.jp
127.0.0.1 www.dmm.com
127.0.0.1 front.legend-clover.net
127.0.0.1 misc.legend-clover.net
127.0.0.1 master.legend-clover.net
127.0.0.1 asset.legend-clover.net
127.0.0.1 pcr.legend-clover.net
127.0.0.1 pcg.legend-clover.net
127.0.0.1 realtime-pubsub-prod.dev-alter.net
```

This sends the game's traffic to your own PC instead of the official servers.
To undo it, delete these lines again.

### 4. Create the SSL certificates

The game only talks over HTTPS, so the server needs a certificate that your browser trusts.
The included tool creates a private certificate authority (CA) just for your PC, and uses it to sign the server certificate.

1. Open a terminal in the repository folder and run:

   ```
   node tools/make_cert.js
   ```

   It creates these files in `ssl/`:

   | File | Purpose |
   |---|---|
   | `ca.crt` | Your CA certificate. Install it in the next step. |
   | `ca.key` | Your CA's private key. **Never share it.** |
   | `server.crt`, `server.key` | The certificate the server uses. |

   If the tool cannot find OpenSSL, install Git for Windows or OpenSSL, or add `openssl.exe` to your `PATH`.

   The CA can only sign certificates for the game's host names and for private network addresses (such as `192.168.x.x`).
   Even if `ca.key` leaked, it could not be used to impersonate other websites.

2. Make Windows trust your CA.
   Open PowerShell in the repository folder: in File Explorer, open the folder that contains `server_start.bat`, click the address bar, type `powershell`, and press Enter.
   Then run:

   ```powershell
   Import-Certificate -FilePath .\ssl\ca.crt -CertStoreLocation Cert:\CurrentUser\Root
   ```

   Accept the security warning that appears.
   You can also double-click `ssl\ca.crt`, choose **Install Certificate…**, and place it in **Trusted Root Certification Authorities**.

3. Close **all** browser windows and open the browser again.

You only need to do this once. If you run `make_cert.js` again, for example after your PC's IP address changes, it reuses the same CA, so you do not have to install `ca.crt` again. Only `--new-ca` creates a new CA, which you would then have to install.

### 5. Start the server

Double-click `server_start.bat`, or run:

```
node server.js
```

When the server is ready, it prints `HTTPS Server running on port 443`.
Then open this page in your browser:

```
https://front.legend-clover.net/ifr.html
```

Keep the server window open while you play.
To stop the server, close the window or press `Ctrl+C`.

---

## Tips

| What | How |
|---|---|
| Admin page | `https://front.legend-clover.net/admin` (only from the same PC). Add all characters, set affection, add items, change the title screen. |
| Character viewer | `https://front.legend-clover.net/admin/viewer`. Shows standing art and SD art with animations. Needs Python and UnityPy. |
| Start over | Stop the server and delete `data/state/`. |
| Settings | `data/config.json` (copy it from `data/config.example.json`). Restart the server after changing `assets`. |
| Port 443 in use | Another program, such as IIS or Skype, is using port 443. Stop it first. |
| Certificate warning in the browser | Make sure `ca.crt` is in **Trusted Root Certification Authorities**, then restart the browser. |

### Playing from a phone on the same network

By default, the server accepts connections from your PC only. To play from a phone:

1. Add `"lan": true` to `data/config.json` and restart the server.
   Other devices on your network can then reach the server, so do this only on a network you trust, such as your home Wi-Fi.
   If Windows Firewall asks, allow Node.js on **private networks** only.
2. Point the game's host names at your PC. See `tools/android_hosts.txt`, or run `tools/lan_dns.js`, a small DNS server for devices whose hosts file you cannot edit.
3. Install `ssl/ca.crt` on the phone as a CA certificate. Do not copy `ca.key` to the phone.

## License / disclaimer

The server code in this repository is provided as-is, for personal and preservation use.
All game content belongs to its respective rights holders and is not distributed here.

## Community
[Discord](https://discord.gg/AmVB5hBpV)

# Offclo

An offline server for a tactical RPG.
It answers the game client's API calls locally, so you can keep playing on your own PC without the official servers.

- **Offline mode only.** There is no account system, and the game never connects to the official servers.
- **Social features are disabled:** friends, world chat and guilds.
- Game assets are **not** included in this repository (see [Installation](#installation)).
- **To play in English**, also download the English UI pack (see [2. Download the assets](#2-download-the-assets)). Without it, the game text is in English but the title logo, menus and story scenes stay in Japanese.

> This is an unofficial fan project. It is not affiliated with, endorsed by, or connected to the developers or publishers.

---

## Features

- Main quests: read the story and play the battles
- Daily quests (including skip)
- Gacha (draw rates follow the original rate tables)
- **Free + Collab** is a separate unlimited free 10-pull with the original 346 characters plus 34 collaboration SSR characters and costume variants. It keeps the 30% base SSR rate and guarantees at least one SSR per 10-pull. Collaboration characters are not guaranteed.
- Free gacha: a free 10-pull gacha with 1 guaranteed SSR, unlimited and with no cost, based on the giveaway gacha held before the service ended. Characters from collaborations are not included. SSR rate is 30% (15% Main + 15% Support), 3x the original free gacha
- Character stories
- Equipment enhancement (level up, limit break, enchant) and amulets (enhancement, limit break, synthesis)

Also available:

- Character growth: level, affection, class up, limit break, engage, training board, memory book
- Missions, login bonuses and the present box
- Shop exchanges and fragment exchanges
- Legend Mastery (Legend / Tenmei / Master enhancement) and Master Rank jewel release. Master enhancement sends daily treasure keys to the present box and raises the daily sub-quest limits
- Oracle Liberator
- Board game (Legeroku). Time-limited events can be held again from the admin page (they start today and keep their original length)
- Admin page: grant amulets, set the player rank, and mark the main story cleared up to a chapter (to unlock content)
- A local admin page (`/admin`) and a character viewer (`/admin/viewer`)

Your progress is saved to `data/state/user_state.json`. A new game starts from a fresh account right after the tutorial.

## Not implemented

- Friends (the friend list is a static record; adding, searching and blocking players do not work)
- World chat and guild chat
- Guilds (create, join, guild quests)
- Rankings (shown from a static record and never updated)
- Abyssal Maze
- Slot events
- Board game limited missions
- Skip limits are not checked by the server (the game client checks them, including the increase from Master enhancement)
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
git clone https://github.com/suzaku38/offclo.git
cd offclo
npm install
```

`npm install` downloads the Node.js packages the server needs. Run it once.

### 2. Download the assets

Download the archives from Google Drive:

| Archive | Size | Needed | Download |
|---|---|---|---|
| `offclo-assets.7z` | about 11 GB (~16 GB extracted) | Always | [Link](https://drive.google.com/file/d/1T3qWctQlnL2qTuodxuXaXUAiPod9t5B5/view?usp=sharing) |
| `offclo-en-assets.7z` (English UI pack) | about 530 MB (1.2 GB extracted) | To play in English | [Link](https://drive.google.com/file/d/18ASB6b5MkPlEPKaucsT97fj9QeosOwVa/view?usp=sharing) |

The main archive already includes English master data, so character names, skills, items and quest text are in English.
The English UI pack adds the English title logo, menus, buttons and story scenes; without it, they stay in Japanese.
It also brings newer English master data with machine translations of the text the English version never had (characters, voice lines, skills and character stories released after the English service ended; see [Machine translation](#machine-translation-of-text-the-english-version-never-had-optional)).

You need [7-Zip](https://www.7-zip.org/), or another tool that opens `.7z` files, to extract them.
Extract both **at the `offclo` folder** (the folder that holds `server.js`), **not** inside `public`.
The main archive adds the game client under `public/`, the master data zips under `files/`, and the extracted master data under `data/master_csv/`.
The English UI pack adds `data/en_assets/out/`, `data/master_csv_en/` and one more zip in `files/`.

When you are done, the folder should look like this:

```
offclo/
├─ server.js
├─ lib/
├─ tools/
├─ files/                ← master data zips (main archive; the English UI pack adds one)
│   └─ <GUID>.zip
├─ data/
│   ├─ master_csv/       ← master data, extracted (main archive)
│   ├─ master_csv_en/    ← English master data, extracted (English UI pack)
│   └─ en_assets/
│       └─ out/          ← English UI pack (pcg/pcr/winr.fileInfo, web/, winr/, server/)
└─ public/
   ├─ ifr.html           ← main archive
   ├─ pcr/               ← main archive
   ├─ pcg/               ← main archive
   ├─ Build/             ← main archive
   ├─ StreamingAssets/   ← main archive
   └─ v1/                ← already in this repository, do not delete
```

The server uses the English UI pack while `"language"` in `data/config.json` is `"en"`, the default. With `"ja"`, it serves the original Japanese files.
After installing the pack or switching the language, reload the game. If the old screens still show, clear the browser cache.
If you installed an older English UI pack, extract the new one over it (overwrite the files).

**Keeping the assets somewhere else.** To store the assets in another folder or on another drive:

1. Open `data/config.json`.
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

If you created your certificates before the chat stand-in was added (`realtime-pubsub-prod.dev-alter.net`), run `node tools/make_cert.js --new-ca` once and install the new `ca.crt` as above. An older CA is not allowed to sign that name, so the browser console keeps showing a WebSocket error every second. The game still works without it.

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

## Updating

When a new version of the server is released, update it like this. You do not need to download the assets again.

1. Stop the server (close its window).
2. Double-click `update.bat` in the `offclo` folder. It downloads the latest version.
3. When it says `Update complete`, start the server again with `server_start.bat`.

You do not need to know Git or use the command line. If [Git for Windows](https://gitforwindows.org/) is installed (it also provides OpenSSL for the certificates, so you may already have it), `update.bat` uses it and shows what changed. Without Git, it downloads the latest version as a ZIP file from GitHub instead.
This works the same whether you downloaded the ZIP or used `git clone`.
If your folder has no `update.bat` (older downloads do not include it), or an older `update.bat` says that Git is not installed, download the ZIP of this repository once more and copy only `update.bat` and `tools/update.js` into your `offclo` folder. Then run `update.bat`.

| Kept | Replaced with the latest version |
|---|---|
| Your save data (`data/state/`), certificates (`ssl/`), the game assets, and your settings in `data/config.json` (a copy is saved as `data/config.json.bak`) | All other files from this repository. If you edited any of them yourself, those edits are lost. |

If you are used to Git, you can run `git pull` and then `npm install` in the folder instead. If `git pull` stops because `data/config.json` has local changes, use `update.bat`, which keeps your settings.

---

## Tips

| What | How |
|---|---|
| Admin page | `https://front.legend-clover.net/admin` (only from the same PC). Add all characters, set affection, add items, change the title screen. |
| Character viewer | `https://front.legend-clover.net/admin/viewer`. Shows standing art and SD art with animations, plus story CGs, backgrounds, title screens and logos. The BGM tab plays the game's music with track names, looping at the same point as in the game. Needs Python and UnityPy. |
| Update the server | Stop the server and double-click `update.bat`. See [Updating](#updating). |
| Start over | Stop the server and delete `data/state/`. |
| Settings | `data/config.json`. See [Settings](#settings) below. |
| Port 443 in use | Another program, such as IIS or Skype, is using port 443. Stop it first. |
| Certificate warning in the browser | Make sure `ca.crt` is in **Trusted Root Certification Authorities**, then restart the browser. |

### Settings

Settings are in `data/config.json`. Edit it with a text editor. Most changes take effect without restarting the server.

| Key | What it does |
|---|---|
| `language` | `"en"` (default) or `"ja"`. Sets the language of the game text (English master data), the admin page, the character viewer and the server console. The title logo and menus switch too if the [English UI pack](#2-download-the-assets) is installed. You can also switch it on the admin page. Restart the game from the title screen afterwards. |
| `title` | The title screen. Pick a preset on the admin page, or write `"preset"` (an id from `data/title_presets.json`). `"background"`, `"bgm"` and `"logoScale"` override single items of the preset. Reopen the title screen in the game to see the change. |
| `lan` | `true` lets other devices on your network connect. Restart the server after changing it. See below. |
| `assets` | Where the assets are. Restart the server after changing it. See [Keeping the assets somewhere else](#2-download-the-assets). |

```json
{
  "language": "en",
  "title": {
    "preset": "title_fiveanniversary_01"
  }
}
```

### Playing from a phone on the same network

By default, the server accepts connections from your PC only. To play from a phone:

1. Add `"lan": true` to `data/config.json` and restart the server.
   Other devices on your network can then reach the server, so do this only on a network you trust, such as your home Wi-Fi.
   If Windows Firewall asks, allow Node.js on **private networks** only.
2. Point the game's host names at your PC. See `tools/android_hosts.txt`, or run `tools/lan_dns.js`, a small DNS server for devices whose hosts file you cannot edit.
3. Install `ssl/ca.crt` on the phone as a CA certificate. Do not copy `ca.key` to the phone.

## Machine translation of text the English version never had (optional)

The English service ended before some characters were released, so their text stays in Japanese.
`tools/translate_en_extra.py` translates it with a local LLM: names, voice lines, skill names and descriptions, engage skills, profiles (legend episodes), and character story titles.
It uses [llama.cpp](https://github.com/ggml-org/llama.cpp) (`llama-server`) with the PLaMo 3 Translate model (GGUF), which runs on a GPU with about 8 GB of memory or more.

```
python -I tools/translate_en_extra.py --llama-server <path>/llama-server.exe --model <path>/plamo-3-translate-8b-Q4_K_M.gguf --names-only
python -I tools/translate_en_extra.py --llama-server <path>/llama-server.exe --model <path>/plamo-3-translate-8b-Q4_K_M.gguf --parts voice,text
python -I tools/build_lang_master.py
```

Check the names in `data/en_extra/Character/Character.json` after the first command; the second one uses them.
The translations are saved in `data/en_extra/` (you can edit them by hand), and `tools/build_lang_master.py` puts them into the English master data.
Skill texts follow the wording of the official English text: an identical official translation is used when there is one, and similar official translations are given to the model as examples.
Long voice lines are shown with a smaller font so that they fit in the 4-line speech balloon.
`--parts scenario` translates the character stories that have no English version into `data/en_assets/scenario_mt/`, for building the English UI pack.
Only episode 1 is translated by default. Episodes 2 and later are adult scenes; add `--episodes 2,3` to translate them, and `--chars <CharacterID>,...` to limit the characters.

To translate the scenarios on another machine, such as Google Colab, instead of your own GPU:

```
python -I tools/translate_en_extra.py --export-scenarios jobs.json --episodes 2,3
(run tools/colab_scenario_mt.ipynb on Colab with jobs.json and tools/scenario_mt.py)
python -I tools/translate_en_extra.py --import-scenarios <folder of the translated json files>
```

## License / disclaimer

The server code in this repository is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE) (earlier versions were MIT; see [NOTICE](NOTICE)).
Parts of it are based on [LegendServer](https://github.com/FlyGame91/LegendServer) by FlyGame91 (AGPL-3.0).

It is provided as-is, for personal and preservation use.
All game content belongs to its respective rights holders and is not distributed here.

## Community
[Discord](https://discord.gg/AmVB5hBpV)

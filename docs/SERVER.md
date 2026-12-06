# Liminal home server

Run Liminal once on a Linux box in your home lab and let everyone in the house
use it from a browser: laptop, phone, tablet. Each person has their own
account and their own encrypted journal. It's for your LAN and your Tailscale
network, **not the public internet**.

For anyone who uses it, the server replaces the desktop app. The Windows and
Mac desktop apps carry on working as before; nothing here changes them.

- [What you need](#what-you-need)
- [Install](#install)
- [HTTPS (needed for dictation)](#https-needed-for-dictation)
- [Accounts and invites](#accounts-and-invites)
- [AI: Ollama or the built-in engine](#ai-ollama-or-the-built-in-engine)
- [GPUs and memory](#gpus-and-memory)
- [Backups](#backups)
- [Moving from the desktop app](#moving-from-the-desktop-app)
- [Updating](#updating)
- [What's private, and from whom](#whats-private-and-from-whom)
- [Troubleshooting](#troubleshooting)

## What you need

- Linux x64 with **Docker** and **Docker Compose v2**.
- An **NVIDIA GPU** with the
  [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).
  Voice (read aloud) and dictation use about 3-5 GB of GPU memory while in
  use. RTX 20-series and newer; 30-series and newer are faster.
- About **20 GB of disk**: ~12 GB of container images, ~2 GB of voice and
  dictation models, plus your data and any AI models you download.
- For reflections and chat, an AI model: either an **Ollama** server (on this
  box or another) or Liminal's **built-in engine** (llama.cpp, runs in the
  container).

No NVIDIA GPU? Liminal still runs, but read-aloud and dictation on the CPU are
slow. See [Troubleshooting](#no-nvidia-gpu).

## Install

```bash
git clone https://github.com/savvatsekmes/Liminal.git
cd Liminal/server
./install.sh
```

The installer walks through five steps and can be run again at any time:

1. **Preflight**: checks Docker, Compose and your permissions.
2. **Storage**: asks where to keep data (`LIMINAL_DATA_DIR`) and backups
   (`LIMINAL_BACKUP_DIR`), and creates both. They must belong to your user; if
   the parent folder is root's, it tells you the one `sudo` line to run.
3. **GPU**: lists your GPUs (from inside a container, so it sees what Docker
   sees) and asks which one voice should use.
4. **Settings**: writes `server/.env` with a freshly generated sign-in secret,
   your time zone, and any extra host names (see the next section).
5. **Build and start**: builds the two images and starts them.

The first build takes a while (it downloads CUDA, PyTorch and the AI engine).
The first start downloads the voice and dictation models (~1-2 GB); follow it
with `docker compose logs -f tts`.

Everything is configured in `server/.env`; [`.env.example`](../server/.env.example)
explains each setting. After editing it: `docker compose up -d`.

### What runs

| Container | What it is | Reachable from |
|---|---|---|
| `liminal` | The app: web pages, API, built-in AI engine | Port `LIMINAL_PORT` (8084) on `LIMINAL_BIND` (127.0.0.1) |
| `tts` | Liminal's own voice (Chatterbox, 23 languages) and dictation (Whisper) server | The `liminal` container only. Never published. |

## HTTPS (needed for dictation)

Browsers only allow the **microphone** (dictation) and the **clipboard** on
HTTPS pages or `localhost`. Over plain `http://192.168.x.x` they're blocked.
So put HTTPS in front. Liminal listens on `127.0.0.1` by default for exactly
this reason.

### Easiest: Tailscale

If the server is on your tailnet:

```bash
sudo tailscale serve --bg --https=8085 http://127.0.0.1:8084
```

Then open `https://<machine>.<tailnet>.ts.net:8085` on any device on your
tailnet. Tailscale provides the certificate. Add that name to `.env` so
Liminal accepts it, then `docker compose up -d`:

```
LIMINAL_ALLOWED_HOSTS=<machine>.<tailnet>.ts.net
```

Any free port works. If you already serve something else on 443, don't
replace it: pick another port as above. `tailscale serve status` shows what's
in use.

### On the LAN too, for devices without Tailscale

Liminal can also serve HTTPS straight onto your LAN with a small Caddy
container (the optional `lan-https` profile). Three ways to get a certificate:

**Simplest: a self-signed certificate on the LAN IP.** Nothing to set up on
any device. Each browser warns once; click **Advanced → Proceed** and from
then on the page counts as HTTPS, so dictation and the clipboard work.

```
# .env
LAN_HTTPS_HOST=192.168.0.10
LAN_HTTPS_BIND=192.168.0.10
LAN_HTTPS_PORT=8085
LAN_TLS=/certs/cert.pem /certs/key.pem
LIMINAL_ALLOWED_HOSTS=...           # IP addresses are always allowed
```
```bash
./make-self-signed-cert.sh 192.168.0.10     # valid 10 years
docker compose --profile lan-https up -d
```

LAN devices open `https://192.168.0.10:8085`; away from home, use the
Tailscale address. They're separate sites to the browser, so you sign in on
each once. Fine for a household; for people you don't know, use one of the
options below so nobody is taught to click past certificate warnings.

**One address everywhere (Tailscale certificate).** Use the machine's
Tailscale name on the LAN as well, so every device opens the same
`https://<machine>.<tailnet>.ts.net:8085` and the browser trusts it with
nothing installed:

1. In `.env`:
   ```
   LAN_HTTPS_HOST=<machine>.<tailnet>.ts.net
   LAN_HTTPS_PORT=8085
   LAN_HTTPS_BIND=<this machine's LAN IP>
   LAN_TLS=/certs/cert.pem /certs/key.pem
   ```
2. Fetch the certificate, start Caddy, and serve the same port on Tailscale:
   ```bash
   ./renew-tailscale-cert.sh
   docker compose --profile lan-https up -d
   sudo tailscale serve --bg --https=8085 http://127.0.0.1:8084
   ```
3. On each LAN device that isn't on Tailscale, point the name at the server's
   LAN address in its hosts file (`/etc/hosts`, or
   `C:\Windows\System32\drivers\etc\hosts` on Windows, as administrator):
   ```
   192.168.0.10  <machine>.<tailnet>.ts.net
   ```
4. Tailscale certificates last 90 days. Renew weekly from cron:
   ```
   17 4 * * 1  /path/to/Liminal/server/renew-tailscale-cert.sh
   ```

Devices on Tailscale reach Tailscale's copy of the port; LAN devices reach
Caddy's. Bind Caddy to the LAN address (not `0.0.0.0`) so the two don't clash.

**A LAN-only name (Caddy's own certificate).** Set `LAN_HTTPS_HOST` to a name
like `liminal.home.arpa` and `LAN_TLS=internal`, point that name at the
server in your router's DNS or each device's hosts file, and install Caddy's
root certificate on each device (it's in `LIMINAL_DATA_DIR/caddy/pki`).

With a name, add it to `LIMINAL_ALLOWED_HOSTS`.

### Why the host-name list

Liminal only answers to `localhost`, IP addresses, the machine's own name and
the names in `LIMINAL_ALLOWED_HOSTS`. That stops "DNS rebinding", where a web
page you visit points its own domain at your server to read your journal. If
you see **"Unrecognised host"**, add the name you used to the list.

## Accounts and invites

- The **first account** created on a new server becomes its **admin**.
  Create yours straight after installing.
- After that, sign-up is closed. The admin makes **invite links** in
  **Settings → People**. Each link works once and expires after 7 days.
  Send it privately; whoever opens it picks their own username and password.
  On a network where you trust everyone (a family LAN), set
  `LIMINAL_OPEN_SIGNUP=1` in `.env` to skip invites: anyone who can reach
  the server can then sign up. Each journal stays private to its owner either
  way; an unwanted account only costs disk space and GPU time.
- Everyone gets a **recovery key** when they sign up. It's the only way back
  in if they forget their password. The admin **can't** reset passwords
  (see [What's private](#whats-private-and-from-whom)).
- In **Settings → People** the admin can also make another person admin, or
  remove an account (this deletes that person's journal; you type their name
  to confirm). There's always at least one admin.

## AI: Ollama or the built-in engine

**Ollama (recommended when you already run it).** One copy of a model then
serves Liminal and your other apps. Set `OLLAMA_URL` in `.env` (the default,
`http://host.docker.internal:11434`, means "Ollama on this machine"). If
Ollama runs in another container, publish its port on the host or put both
on one Docker network. `OLLAMA_MODEL` is the model everyone starts with and
`VISION_MODEL` the one that describes photos (a model that does both, like
Qwen 3.5+ or Gemma 3, avoids loading a second one). Each person can pick
another model Ollama has in **Settings → Language Model**; only the admin can
pull new ones.

**Built-in engine.** Liminal ships llama.cpp's `llama-server` (pinned build
b11750, CUDA 12.8). The admin downloads a model in **Settings → Language
Model** and it runs on `LLM_GPU`. It needs as much GPU memory as the model's
size, so on a card shared with other things, use a small model or Ollama.

**Sharing Ollama with other apps.** Ollama reloads a model whenever a call
asks for a different context size than it's loaded with, and Liminal
normally asks for 8K or 16K. If the model is shared, set
`OLLAMA_NUM_CTX=model`: Liminal then uses the model's own context size (the
`num_ctx` in its Modelfile) whenever it's big enough, and otherwise always
the same 16K, so it doesn't cause reloads. If another tool sometimes needs the GPU (a game mode, a VM),
`OLLAMA_FALLBACK_MODEL` names a smaller model to use while any file in
`OLLAMA_FALLBACK_WHEN` exists (photo descriptions pause meanwhile if that
model can't read images); mount the folder holding those marker files
read-only in a `docker-compose.override.yml` (not tracked by git), e.g.

```yaml
services:
  liminal:
    volumes:
      - /home/you/.local/state:/host-state:ro
```

Each person can still use their own Claude or OpenAI **API key** in Settings;
it's stored encrypted with their own password.

## GPUs and memory

Pick GPUs by index or, better, by UUID (`nvidia-smi -L`), which doesn't change
when you add or move cards:

```
TTS_GPU=GPU-0825...   # voice + dictation
LLM_GPU=GPU-0825...   # built-in AI engine, if used
```

If the card is shared with an LLM or other services:

- `TTS_RELEASE_IDLE_S=5` (default): 5 seconds after the last request, the
  voice server hands its cached working memory back. The loaded models stay
  (~3 GB) so the next read-aloud is quick.
- `TTS_UNLOAD_IDLE_MIN=30`: after 30 idle minutes, unload the voice and
  dictation models too, freeing the card almost completely. The next request
  reloads them, which takes 10-30 seconds.

## Backups

**Nightly server backups.** Every day at `LIMINAL_BACKUP_TIME` (03:30), the
server snapshots its data into `LIMINAL_BACKUP_DIR` and keeps the newest
`LIMINAL_BACKUP_KEEP` (14). A snapshot holds the database (copied safely while
Liminal runs), each person's search index, avatars and imported media. Models
and voices are left out because they download again. The admin sees the last
backup and can run one now in **Settings → People**.

Journals inside a snapshot stay encrypted with each person's own password.
Set `LIMINAL_BACKUP_PASSPHRASE` to encrypt the whole file too (it's then
`.tar.gz.gpg`). Keep that passphrase somewhere safe: without it the file
can't be opened. Put `LIMINAL_BACKUP_DIR` on another disk or a NAS, and back
up `server/.env` as well.

To **restore a server backup**:

```bash
cd Liminal/server
docker compose down
# move the current data aside, then unpack the backup into the app folder
mv /srv/liminal/data/app /srv/liminal/data/app.before-restore
mkdir /srv/liminal/data/app
tar -xzf /srv/liminal/backups/liminal-server-<date>.tar.gz -C /srv/liminal/data/app
#   encrypted:  gpg -d liminal-server-<date>.tar.gz.gpg | tar -xz -C /srv/liminal/data/app
docker compose up -d
```

Everyone signs in again afterwards.

**Each person's own automatic backups.** Like the desktop app backing up
when it closes, the server backs up a person's journal when they **sign out**,
and when they've changed something and then gone quiet for their auto-lock
time (**Settings → Auto-lock after**; 30 minutes if that is "Never"), which
covers a session timing out or a browser just being closed. No changes, no
new file. **Settings → Data → Automatic backups** shows the last one and has
**Back up now**.

Where they go works like the desktop app, where you pick a folder and
Liminal writes into `<folder>/Liminal_Backup/<username>`. Here you (the
admin) set the top folder people can choose from with
`LIMINAL_PEOPLE_BACKUP_DIR` (default `<backup folder>/people`), and each person
picks a folder inside it under **Settings → Data → Automatic backups → Change
folder** (default: the top folder itself). The server then adds
`Liminal_Backup/<username>`, naming it exactly as the desktop app does. So if
the desktop app backs up to your NAS share, point `LIMINAL_PEOPLE_BACKUP_DIR`
at that same share and both apps' backups land in the same
`Liminal_Backup/<you>` folder. Server files are called
`liminal-server-backup-…-u<number>.liminal` so the two apps never delete each
other's when they tidy up. Each person sets how many to keep under **Max
backups** (5–20, the same setting as the desktop app, so a restored desktop
choice carries over); until they do, `LIMINAL_PERSON_BACKUP_KEEP` (10). Every file opens with that person's password,
on this server or in the desktop app.

If the folder is a NAS share, set `LIMINAL_PEOPLE_BACKUP_REQUIRE_EXISTING=1`.
A share that isn't mounted looks like an empty local folder, and backups
would quietly land on this machine's own disk. With it set, the server only
writes into a `Liminal_Backup` folder that is already there (the desktop app
makes one; or make it yourself) and never creates it, so while the share is
missing, backups wait and **Settings → Data** shows a warning. The compose
file mounts the folder with `rslave`, so a remounted share shows up inside
the container without restarting it.

The server doesn't store passwords: at sign-in it keeps only the key derived
from it, in memory, so after a restart these backups resume once each person
signs in again. Removing an account removes its server backup files (and
nothing else in its folder). `LIMINAL_PERSON_BACKUPS=0` turns them off.

**Your own backup.** Anyone can download their own journal as an encrypted
`.liminal` file in **Settings → Data → Download a backup**. It opens with
their password and restores on any Liminal: this server, another one, or the
desktop app.

## Moving from the desktop app

**One person at a time (recommended).** In the desktop app, make a backup
(**Settings → Data → Back up now**). On the server, the person signs up (with
an invite, unless they're the first) and restores it in **Settings → Data →
Restore from backup**, entering the password the backup was made with. Their
entries, notes, conversations, reflections, memories, portrait and settings
come across, re-encrypted with their new account's key.

**YubiKey.** The server doesn't use YubiKeys: a browser ties a security key
to the address it was set up on, and can't use one at all on a plain IP
address. Before moving, turn YubiKey off in the desktop app (**Settings →
Account**) and then make the backup; a backup made with YubiKey on can't be
opened here. An account that arrives with YubiKey still on (by copying the
data folder) signs in once with its recovery key (**Forgot password?**; you
can keep the same password), which turns YubiKey off, and from then on the
password works.

**The whole data folder (one household moving over at once).** Stop the
desktop app, then copy its data folder (Windows `%APPDATA%\Liminal`, macOS
`~/Library/Application Support/Liminal`) into `LIMINAL_DATA_DIR/app` on the
server, with Liminal stopped there too. Every desktop account comes across
with its password unchanged. The oldest account becomes the server's admin.
The first time each person signs in, Liminal saves a copy of the database
(in `backups/pre-migration/` inside the data folder), then moves that
person's search index into their own folder and encrypts a few fields older
versions kept as plain text. That copy still holds those fields unencrypted,
so it's deleted automatically after 30 days.

## Updating

```bash
cd Liminal
git pull
cd server
docker compose up -d --build
```

Your data, models and caches live in `LIMINAL_DATA_DIR` and are untouched by
rebuilds. After an update, everyone signs in again.

## What's private, and from whom

- **Journals are encrypted with each person's own password.** Entries, notes,
  reflections, conversations (and their titles), memories, threads, the
  written character portrait, photo descriptions, life context, home-page
  insights and personal API keys are stored encrypted with a key that only
  that person's password (or recovery key) unlocks. The admin, anyone with
  access to the disk, and the backups can't read them without it.
- **Not encrypted:** usernames, dates, entry and note titles, tags, and most
  settings. The search index stores numbers derived from the text (not the
  text), in a folder per person.
- **While someone is signed in**, their key is in the server's memory so
  Liminal can work with their journal. Someone with root on the server could
  in principle read it from memory then. Only run Liminal on a machine you
  trust, and keep it off the public internet: don't port-forward it.
- **Photos** that older Notion imports copied in are served only to their
  owner. Photos you add to entries live inside the encrypted entry.
- Restarting the server locks every journal until each person signs in
  again.

## Troubleshooting

**"Unrecognised host".** Add the name in your address bar to
`LIMINAL_ALLOWED_HOSTS` in `.env`, then `docker compose up -d`.

**"Cross-site request refused".** The page was opened under one address and
is talking to another. Use one address (e.g. always the `ts.net` name).

**Dictation button does nothing / microphone blocked.** You're on plain
HTTP. Use HTTPS (see above).

**Read aloud fails right after starting.** The voice server is still
downloading or loading its models: `docker compose logs -f tts`.

**"Please sign in again" everywhere.** The server restarted. Journals lock on
restart by design.

**Logs.** `docker compose logs -f liminal` and `docker compose logs -f tts`.
The built-in engine writes `llama_server.log` in the data folder.

### No NVIDIA GPU

Build the app with the CPU engine and run voice on the CPU: in `.env` set
`LLAMA_VARIANT=cpu`, then in `docker-compose.yml` remove both `runtime: nvidia`
lines and add `RUNTIME_IMAGE: ubuntu:24.04` under the `liminal` service's
build `args`. Read-aloud and dictation work but are slow; Ollama on another
machine is the better source of AI.

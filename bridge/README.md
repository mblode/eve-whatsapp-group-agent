# WhatsApp group bridge

Connects a real WhatsApp account to the eve agent so it can take part in **group chats**, which the official WhatsApp Business API does not support.

It logs in with [Baileys](https://github.com/WhiskeySockets/Baileys), listens to group messages, forwards them to the eve agent's `/eve/v1/whatsapp/message` endpoint, and posts the reply back into the group.

> ⚠️ This automates a normal WhatsApp account, which is against WhatsApp's Terms of Service. The number can be banned. **Use a dedicated/burner number, not your personal one.**

## How it fits together

```
WhatsApp group ──► Baileys bridge (Railway) ──HTTP──► eve agent (Vercel)
       ▲                                                     │
       └──────────────────── reply ◄─────────────────────────┘
```

The eve side lives in `../agent/channels/whatsapp.ts`. The two sides authenticate with a shared secret (`WHATSAPP_BRIDGE_SECRET`) that must be identical on both.

## HTTP API

Alongside the WhatsApp socket the bridge runs a small JSON HTTP API on `PORT` (Railway injects this; defaults to `8080` locally). The eve agent calls back into it — via tools — to read the captured message/resource buffer and to read/write per-group memory.

Every request **except** `GET /health` must send the header `x-bridge-secret: <WHATSAPP_BRIDGE_SECRET>` — the same shared secret that guards message forwarding. A missing/wrong secret returns `401`; if the secret isn't configured on the bridge at all, routes return `503`.

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness probe → `{ ok: true }` (no auth). |
| `GET` | `/messages?group=<jid>&n=<n>` | Recent captured messages → `{ messages: [{ t, s, n, x }] }`. Records may also include `role` (`"user"`/`"assistant"`) and `surface` (`"dm"`/`"group"`). `n` default 150, clamped 1–2000. |
| `GET` | `/resources?group=<jid>&n=<n>` | Recent shared links → `{ resources: [{ t, s, n, url }] }`. `n` default 40, clamped 1–200. |
| `GET` | `/reactions?group=<jid>&n=<n>` | Recent emoji reactions → `{ reactions: [{ t, s, target, emoji }] }` (`s` reactor, `target` reacted-to message id, empty `emoji` = removed). `n` default 200, clamped 1–5000. |
| `GET` | `/memory?group=<jid>` | Per-group memory → `{ memory: { <category>: "<prose>" } }`. |
| `GET` | `/memory/history?group=<jid>&n=<n>` | Memory write log (newest last) → `{ history: [{ t, category, by }] }` (prose omitted). Powers the agent's memory-freshness metric. `n` default 100, clamped 1–1000. |
| `POST` | `/memory` | Body `{ group, category, content, by, reason }` → replace a memory category. Returns `{ saved: true }`. |
| `GET` | `/export?group=<jid>` | Every stored message for a group, for `scripts/reingest-archive.ts --export` → `{ messages }`. |
| `POST` | `/backfill` | Body `{ group, n }` → ask WhatsApp for history older than the oldest message seen. Results arrive later. `n` default 200, clamped 1–2000. `409` if it can't be requested. |
| `POST` | `/report` | Body `{ summary, kind, details, requestedBy }` → DM a feature request or bug report to `MAINTAINER_JID`. Returns `{ delivered }`. |
| `POST` | `/invite` | Body `{ fullName, phone, email, linkedIn, note, requestedBy, source }` → DM a member referral to `MAINTAINER_JID`. Returns `{ delivered }`. |
| `POST` | `/send` | Body `{ jid, text }` → send a message to `MAINTAINER_JID`; any other target gets `403`. |

A malformed URL or JSON body returns `400`, and an oversized body `413`.

`group` is the WhatsApp group JID (e.g. `1234567890-987654@g.us`); it's required on every route that reads or writes a group's data. The buffer lives on the Railway volume under `<DATA_DIR>/{messages,resources,memory}/`.

### Pointing the agent at the bridge

The eve agent reaches this API over the public internet, so it needs the bridge's **public** Railway URL:

1. Railway dashboard → the bridge service → **Settings → Networking → Generate Domain**. This creates a public HTTPS domain (e.g. `your-bridge-production.up.railway.app`).
2. On the **Vercel** (eve agent) project, set `BRIDGE_URL` to that domain and redeploy. With `WHATSAPP_BRIDGE_SECRET` matching on both sides, the agent's tools can now read the buffer and read/write memory.

## Trigger modes

By default the bot only replies in a group when it is **@-mentioned**, so it isn't noisy in a busy one. Quoting one of its messages is not enough on its own: the reply has to @mention it too.

- `TRIGGER_MODE=mention` (default) — reply on @mention.
- `TRIGGER_MODE=prefix` — reply to messages starting with `TRIGGER_PREFIX` (default `!bot`).
- `TRIGGER_MODE=all` — reply to every message (noisy; use only in a test group).

An image shared with the bot (in a DM, or with a caption that @mentions it in a group) is downloaded and forwarded so the bot can see it. PDFs, office files and text files work the same way, and voice notes are transcribed when `OPENAI_API_KEY` is set (in practice in DMs, since a voice note can't carry an @mention). Video is logged as a placeholder only. See `VISION_ENABLED` below.

Messages that arrive while the bridge is offline are recorded when it reconnects, so recaps and search stay complete, but they are never answered. The same goes for any message that is more than five minutes old when it arrives.

`TRIGGER_MODE` applies to **groups**. A 1:1 DM is always treated as addressed to the bot, but the bot only **replies** to DMs from members — the phone whitelist derived from `bridge/members.ts` (see `whitelist.ts`). DMs from non-members are still logged to the transcript — they just get no reply. An empty roster means no DM gets a reply (other than the bot's own self-chat), so add your members first.

## Messaging yourself (self-chat console)

The linked account's own **"Message yourself"** chat is treated as a DM to the agent — a handy personal console. Every message there is `fromMe`, which is normally dropped, so it's special-cased: a DM whose JID matches one of the account's own identities (its number or `@lid`) is kept and answered, bypassing the member allowlist (you don't need to add your own number to `members.ts`). The bot's own reply lands back in the same chat; it won't loop, because the bridge skips any message it just sent. Outbound messages in every other chat stay unanswered, unchanged.

## Run locally (first login)

```bash
cd bridge
cp .env.example .env        # fill in EVE_URL + WHATSAPP_BRIDGE_SECRET
npm install
AUTH_DIR=./auth npm start
```

A QR code prints in the terminal. On the burner phone: **WhatsApp → Settings → Linked devices → Link a device**, then scan it. Login is saved to `./auth`.

Prefer a pairing code over QR? Set `PAIRING_NUMBER=15551234567` (international, no `+`) and an 8-digit code is logged instead.

## Deploy to Railway

The bridge needs a long-running host (it holds a WhatsApp socket), so it runs on Railway, not Vercel.

1. **New service** from this repo, set the service **Root Directory** to `bridge`.
2. **Add a volume** mounted at `/data` so the WhatsApp login survives restarts.
3. **Variables:**
   - `EVE_URL=https://your-agent.vercel.app`
   - `WHATSAPP_BRIDGE_SECRET=` (same value as on Vercel) — guards both message forwarding **and** the read/write HTTP API above.
   - `AUTH_DIR=/data/auth`
   - `TRIGGER_MODE=mention`
   - `BOT_NAME=Robin` — name attributed to the bot's own messages in the transcript.
   - `VISION_ENABLED=true` (default) — download images shared with the bot and forward them so it can see them; set `false` to disable. `MAX_IMAGE_BYTES` caps each image (default 4MB; WhatsApp pre-compresses and Anthropic downsizes large images server-side).
   - `OPENAI_API_KEY=` — enables voice-note transcription. When set, the bridge downloads a shared voice message, transcribes it via an OpenAI-compatible `/audio/transcriptions` endpoint, and forwards the text to the agent as the message (Claude can't hear audio). Unset = off, and audio keeps the plain `[audio]` placeholder. `TRANSCRIBE_BASE_URL` (default `https://api.openai.com/v1`) and `TRANSCRIBE_MODEL` (default `gpt-4o-mini-transcribe`) point it at a provider — e.g. Groq with `https://api.groq.com/openai/v1` + `whisper-large-v3-turbo` (the key still rides in `OPENAI_API_KEY`). `AUDIO_ENABLED=true` (default) gates the feature; `MAX_AUDIO_BYTES` (default 16MB), `MAX_AUDIO_SECONDS` (default 600) and `TRANSCRIBE_TIMEOUT_MS` (default 30000) bound cost and latency.
   - `MEDIA_TIMEOUT_MS=` (default 30000): how long one attachment download may take before the bot answers without it.
   - optionally `ALLOWED_GROUPS=`, `PAIRING_NUMBER=`
   - `PORT` is provided by Railway automatically; the HTTP API binds to it. After deploy, **Generate Domain** (see _Pointing the agent at the bridge_ above) and set `BRIDGE_URL` on Vercel to the public domain.
4. **Deploy**, open the deploy **logs**, and scan the QR (or read the pairing code). The volume keeps you logged in across future deploys. If the device is ever unlinked from the phone, the bridge sets the old login aside as `<AUTH_DIR>.logged-out-<time>` and logs a new QR; delete the old folder once you've paired again.
5. In WhatsApp, **add the burner number to the group** and @mention it.

### Upgrading an older copy

The bridge now starts from `main.ts`. If you set your own start command (in Railway's settings, a Dockerfile, a process manager or anywhere else) and it runs `index.ts`, change it to:

```bash
node --import tsx main.ts
```

`index.ts` only exports the bridge now, so running it directly starts the HTTP API but never connects to WhatsApp. Run `node` itself rather than `npm start`, which doesn't pass on the stop signal and so skips the clean shutdown. Your login and stored data carry over as they are.

## eve side (Vercel)

Set `WHATSAPP_BRIDGE_SECRET` on the Vercel project to the same value and redeploy:

```bash
vercel env add WHATSAPP_BRIDGE_SECRET production
vercel deploy --prod
```

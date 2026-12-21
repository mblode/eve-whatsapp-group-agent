// ARCHITECTURE: this is the bridge's orchestrator and its largest file. Two
// cohesive slices are the proven seams to extract if it keeps growing: the
// media-ingestion pipeline (image/doc/audio download + caps + agent envelope)
// and the connection lifecycle (start / reconnect / shutdown). Extract one
// slice at a time, verified against a live socket — not a big-bang split.
import { once } from "node:events";
import { rename } from "node:fs/promises";
import path from "node:path";

import {
  makeWASocket,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  downloadMediaMessage,
} from "@whiskeysockets/baileys";
import type {
  BaileysEventMap,
  ConnectionState,
  WAMessage,
  WAMessageKey,
  proto,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";

import { createAgentClient } from "./agent-client.js";
import type { Media } from "./agent-client.js";
import { createCacheStore, createSentStore } from "./baileys-cache.js";
import { boundedMap, boundedSet } from "./bounded-set.js";
import {
  categorizeDocument,
  extractDocumentText,
  formatDocumentContext,
  pdfPageCount,
} from "./document.js";
import { buildInviteMessage, inviteDedupKey } from "./invite.js";
import type { InviteRequest } from "./invite.js";
import { createJidQueue } from "./jid-queue.js";
import { downloadCapped } from "./media-download.js";
import {
  audioContent,
  classifyMessage,
  documentContent,
  extractText,
  mediaPlaceholder,
  messageTs,
  messageText,
  phoneNumberJid,
  resolveSenderInfo,
  unwrapEphemeral,
} from "./message-parse.js";
import { buildReportMessage, reportDedupKey } from "./report.js";
import type { FeatureReport } from "./report.js";
import { shouldReplyToChat } from "./routing.js";
import { startServer } from "./server.js";
import { createStore, extractUrls } from "./store.js";
import type { Anchors, MessageRecord } from "./store.js";
import { transcribeAudio, transcribeConfig } from "./transcribe.js";
import {
  userPart,
  getContextInfo,
  mentionsBot,
  triggerText,
  extractEdit,
  shouldReplyToEdit,
} from "./trigger.js";
import type { Bot } from "./trigger.js";
import { bindEvents } from "./wa-events.js";
import type { WhatsAppSocket } from "./wa-events.js";
import { resolveWaVersion } from "./wa-version.js";
import { createWhitelist } from "./whitelist.js";
import { withTimeout } from "./with-timeout.js";

const { dirname } = path;

/**
 * WhatsApp <-> eve bridge.
 *
 * Logs into a real WhatsApp account with Baileys, listens to group messages,
 * forwards them to the eve agent's /eve/v1/whatsapp/message endpoint, and posts
 * the agent's reply back into the group.
 *
 * This automates a normal WhatsApp account, which is against WhatsApp's Terms
 * of Service and can get the number banned. Use a dedicated/burner number.
 */

const {
  EVE_URL,
  WHATSAPP_BRIDGE_SECRET,
  AUTH_DIR = "./auth",
  // "mention" (default): reply only when the bot is @-mentioned.
  // "prefix": reply only to messages starting with TRIGGER_PREFIX.
  // "all": reply to every group message (noisy and risky).
  TRIGGER_MODE = "mention",
  TRIGGER_PREFIX = "!bot",
  // Optional comma-separated allowlist of group JIDs. Empty = all groups.
  ALLOWED_GROUPS = "",
  // Name attributed to the bot's own messages in the transcript.
  BOT_NAME = "Robin",
  // Optional: JID (e.g. 61400000000@s.whatsapp.net) the maintainer is DMed at
  // when a member files a feature request / bug report via the agent's
  // report-feature-request tool. Empty = reporting is accepted but not delivered.
  MAINTAINER_JID = "",
  // Optional: phone number in international format with no "+" to pair via code
  // instead of QR (e.g. 15551234567). Easier than scanning a QR from logs.
  PAIRING_NUMBER = "",
  // Where to persist the captured message/resource buffer. Defaults to the
  // parent of AUTH_DIR so it lands on the same Railway volume (/data).
  DATA_DIR = dirname(AUTH_DIR),
  LOG_LEVEL = "info",
  // Port for the bridge's read/write HTTP API. Railway injects PORT.
  PORT = "8080",
  // Vision: forward shared images to the agent so it can see them. Set "false"
  // to turn off. Images bigger than MAX_IMAGE_BYTES (after WhatsApp's own
  // compression) are skipped; Anthropic downsizes large images server-side.
  VISION_ENABLED = "true",
  MAX_IMAGE_BYTES = String(4 * 1024 * 1024),
  // Documents: forward shared files to the agent so it can read them. PDFs ride
  // as a native model file part (like images); text/code and office/OpenDocument
  // files are flattened to text and ride in as an untrusted context block.
  // Set "false" to turn off. Files bigger than MAX_DOC_BYTES are skipped.
  //
  // The cap is 3MB because the agent (eve on Vercel) is a Serverless Function
  // with a hard ~4.5MB request-body limit, and we base64 the file into the JSON
  // body — base64 inflates by 4/3, so 3MB raw ≈ 4MB encoded, comfortably under
  // the limit with room for the other fields. A bigger file would be rejected
  // with a 413 before it ever reached the agent, so we skip it here (keeping the
  // [document] placeholder) rather than fail the reply. Same body path as
  // images, hence the matched envelope.
  DOCS_ENABLED = "true",
  MAX_DOC_BYTES = String(3 * 1024 * 1024),
  // Anthropic rejects PDFs over 100 pages, which fails the whole agent turn. We
  // best-effort count pages and skip past this (keeping the placeholder) so an
  // oversized PDF degrades to "I can see a document" rather than no reply.
  MAX_PDF_PAGES = "100",
  // Audio: transcribe shared voice notes so the agent can answer their content.
  // Set "false" to turn off; also requires OPENAI_API_KEY (see transcribe.ts) —
  // without a key it stays off and audio keeps the [audio] placeholder. Files
  // over MAX_AUDIO_BYTES or longer than MAX_AUDIO_SECONDS are skipped to bound
  // transcription cost (OpenAI accepts up to 25MB per request).
  AUDIO_ENABLED = "true",
  MAX_AUDIO_BYTES = String(16 * 1024 * 1024),
  MAX_AUDIO_SECONDS = "600",
} = process.env;

if (!EVE_URL) {
  throw new Error("EVE_URL is required (e.g. https://your-agent.vercel.app)");
}
if (!WHATSAPP_BRIDGE_SECRET) {
  throw new Error("WHATSAPP_BRIDGE_SECRET is required");
}

const ENDPOINT = new URL("/eve/v1/whatsapp/message", EVE_URL).toString();
const allowedGroups = new Set(
  ALLOWED_GROUPS.split(",")
    .map((g) => g.trim())
    .filter(Boolean)
);

// Abort a forward to the agent that hangs, so a stalled agent can't wedge the
// bridge forever; a timeout counts as a transient failure and burns a retry.
const AGENT_TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MS) || 40_000;
// Buffer caps. Messages/reactions get a large cap so a history backfill survives;
// resources/memory keep the default. All volume-backed, so they persist.
const MESSAGES_CAP = Number(process.env.MESSAGES_CAP) || 50_000;
const REACTIONS_CAP = Number(process.env.REACTIONS_CAP) || 50_000;
// How long shutdown waits for in-flight message handlers before closing.
const SHUTDOWN_DRAIN_MS = Number(process.env.SHUTDOWN_DRAIN_MS) || 8000;
// How long shutdown then waits for open HTTP requests. With the drain above this
// has to fit inside `drainingSeconds` in railway.json.
const SERVER_CLOSE_MS = 2000;
// How long a reply waits for a dropped connection to come back.
const RECONNECT_WAIT_MS = 20_000;
// A message older than this is recorded but not answered, even when it arrives as
// if it were live. Minutes, so a server clock a little off can't silence the bot.
const STALE_AFTER_S = 5 * 60;
// Longest pause between connection attempts.
const RECONNECT_MAX_DELAY_MS = 60_000;
// Give up on an attachment that stalls, so it can't hold up the chat's replies.
const MEDIA_TIMEOUT_MS = Number(process.env.MEDIA_TIMEOUT_MS) || 30_000;
// Request WhatsApp's fuller history sync on link (set "false" to opt out).
const SYNC_FULL_HISTORY = process.env.SYNC_FULL_HISTORY !== "false";

const logger = pino({ level: LOG_LEVEL });
const store = createStore(DATA_DIR, {
  messagesCap: MESSAGES_CAP,
  reactionsCap: REACTIONS_CAP,
});
// member phone whitelist (gates 1:1 DMs; groups are already invite-only).
const whitelist = createWhitelist(logger);
// Serialize per-chat message handling so same-chat replies stay in order while
// different chats still run concurrently.
const chatQueue = createJidQueue();
// Recently sent messages + retry counters, so Baileys can answer a recipient's
// decryption-retry receipts (otherwise the recipient is stuck on "Waiting for
// this message"). In-memory: retry receipts arrive within seconds of the send.
const sentStore = createSentStore();
const msgRetryCounterCache = createCacheStore();

const sleep = (ms: number): Promise<void> =>
  // oxlint-disable-next-line avoid-new, no-promise-executor-return -- wraps setTimeout callback API which cannot be awaited directly
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// Live WhatsApp connection state, surfaced on GET /health for observability.
// "connecting" until the socket first opens; flips to "open"/"close" thereafter.
const health = { whatsapp: "connecting" };

// Live socket + lifecycle state, used by the HTTP API and graceful shutdown.
let currentSock: WhatsAppSocket | null = null;
let server: ReturnType<typeof startServer> | null = null;
let shuttingDown = false;
let inFlight = 0;

/** The connected socket. Throws when WhatsApp is down, for callers that can't wait. */
const openSocket = (): WhatsAppSocket => {
  if (!currentSock || health.whatsapp !== "open") {
    throw new Error("WhatsApp socket not connected");
  }
  return currentSock;
};

/**
 * The connected socket, waiting out a short reconnect. A turn can outlive the
 * socket its message arrived on, so replies always ask for the current one.
 */
const waitForSocket = async (
  deadline = Date.now() + RECONNECT_WAIT_MS
): Promise<WhatsAppSocket> => {
  if (health.whatsapp === "open" || Date.now() >= deadline) {
    return openSocket();
  }
  await sleep(100);
  return waitForSocket(deadline);
};

/**
 * Download a message's media to a buffer, or null when it is over `maxBytes`.
 * Asks the sender's phone to re-upload media WhatsApp has already expired.
 */
const downloadBuffer = (
  msg: WAMessage,
  maxBytes: number
): Promise<Buffer | null> =>
  downloadCapped(
    () =>
      downloadMediaMessage(
        msg,
        "stream",
        {},
        {
          logger,
          reuploadRequest: async (expired) => {
            const sock = await waitForSocket();
            return sock.updateMediaMessage(expired);
          },
        }
      ),
    { maxBytes, timeoutMs: MEDIA_TIMEOUT_MS }
  );

/** Send a text message and remember it so decryption-retry receipts can be answered. */
const sendText = async (
  sock: WhatsAppSocket,
  jid: string,
  text: string
): Promise<WAMessage | undefined> => {
  const sent = await sock.sendMessage(jid, { text });
  sentStore.record(sent);
  return sent;
};

/**
 * Record something the bot said, so the transcript is two-sided. Never throws:
 * the message is already out, and an error here would read as a failed send and
 * get it sent again or followed by a failure note.
 */
const recordOwnMessage = async (
  jid: string,
  text: string,
  botNumber: string | undefined,
  sent?: WAMessage
): Promise<void> => {
  try {
    await store.recordMessage(jid, {
      id: sent?.key?.id ?? undefined,
      n: BOT_NAME,
      role: "assistant",
      s: botNumber ?? "",
      surface: jid.endsWith("@g.us") ? "group" : "dm",
      t: Math.floor(Date.now() / 1000),
      x: text,
    });
  } catch (error) {
    logger.error({ err: error, jid }, "failed to record the bot's own message");
  }
};

/** Show or clear "typing…". Best-effort: it must never cost anyone a reply. */
const setPresence = async (
  jid: string,
  presence: "composing" | "paused"
): Promise<void> => {
  try {
    await openSocket().sendPresenceUpdate(presence, jid);
  } catch (error) {
    logger.debug({ err: error, jid }, "presence update failed");
  }
};

// Oldest-known message per group (id + ts): the anchor for on-demand backfill.
const anchors: Anchors = {};
let anchorsDirty = false;
// Message ids whose content history sync stored this process, so neither a
// re-sync nor the message itself arriving stores it again.
const historySeen = boundedSet(100_000);

/**
 * Ask the primary device for older history in a group, anchored on the oldest
 * message we've seen. Results arrive via the messaging-history.set handler.
 * Exposed to the HTTP API as POST /backfill.
 */
const requestBackfill = async (
  group: string,
  count: number
): Promise<{ anchor: string; requested: number }> => {
  const sock = openSocket();
  const anchor = anchors[group];
  if (!anchor?.id) {
    throw new Error("no anchor message yet for this group; let it sync first");
  }
  const key = {
    fromMe: Boolean(anchor.fromMe),
    id: anchor.id,
    remoteJid: group,
  };
  logger.info(
    { anchor: anchor.id, count, group },
    "requesting history backfill"
  );
  await sock.fetchMessageHistory(count, key, anchor.ts);
  return { anchor: anchor.id, requested: count };
};

// Bounded set of recently forwarded report keys so the same feature request /
// bug report doesn't DM the maintainer twice. In-memory only: a short window is
// enough, and a restart simply allows a fresh forward.
const REPORTED_CAP = 200;
const reportedKeys = boundedSet(REPORTED_CAP);
// Same idea for member invites: don't DM the maintainer twice for the same
// person (keyed on name + phone digits, see inviteDedupKey).
const invitedKeys = boundedSet(REPORTED_CAP);

/**
 * Forward a feature request / bug report to the maintainer as a WhatsApp DM.
 * Exposed to the HTTP API as POST /report. Dedupes repeats and no-ops cleanly
 * when no maintainer JID is configured.
 */
const sendReport = async (
  report: FeatureReport
): Promise<{ delivered: boolean; duplicate?: boolean }> => {
  if (!MAINTAINER_JID) {
    logger.warn("report received but MAINTAINER_JID is not configured");
    return { delivered: false };
  }
  const sock = openSocket();
  const key = reportDedupKey(report);
  if (reportedKeys.has(key)) {
    logger.info({ kind: report.kind }, "duplicate report, not re-sending");
    return { delivered: true, duplicate: true };
  }
  // Mark the key BEFORE awaiting the send so two concurrent identical reports
  // can't both pass the has() check and each DM the maintainer. If delivery
  // fails we drop the key again so a genuine retry can still get through.
  reportedKeys.add(key);
  try {
    await sendText(sock, MAINTAINER_JID, buildReportMessage(report, BOT_NAME));
  } catch (error) {
    reportedKeys.delete(key);
    throw error;
  }
  logger.info(
    { from: report.requestedBy, kind: report.kind },
    "feature report forwarded to maintainer"
  );
  return { delivered: true };
};

/**
 * Forward a member invite / referral to the maintainer as a WhatsApp DM.
 * Exposed to the HTTP API as POST /invite. Dedupes repeats (by name + phone)
 * and no-ops cleanly when no maintainer JID is configured.
 */
const sendInvite = async (
  invite: InviteRequest
): Promise<{ delivered: boolean; duplicate?: boolean }> => {
  if (!MAINTAINER_JID) {
    logger.warn("invite received but MAINTAINER_JID is not configured");
    return { delivered: false };
  }
  const sock = openSocket();
  const key = inviteDedupKey(invite);
  if (invitedKeys.has(key)) {
    logger.info({ source: invite.source }, "duplicate invite, not re-sending");
    return { delivered: true, duplicate: true };
  }
  // Mark the key BEFORE awaiting the send so two concurrent identical invites
  // can't both DM the maintainer. If delivery fails we drop the key again so a
  // genuine retry can still get through.
  invitedKeys.add(key);
  try {
    await sendText(sock, MAINTAINER_JID, buildInviteMessage(invite, BOT_NAME));
  } catch (error) {
    invitedKeys.delete(key);
    throw error;
  }
  logger.info(
    { from: invite.requestedBy, source: invite.source },
    "member invite forwarded to maintainer"
  );
  return { delivered: true };
};

/** Deliver a proactive maintainer DM via POST /send. */
const sendProactive = async (
  jid: string,
  text: string
): Promise<{ sent: boolean }> => {
  const allowed = Boolean(MAINTAINER_JID && jid === MAINTAINER_JID);
  if (!allowed) {
    logger.warn({ jid }, "refusing proactive send to non-allowlisted jid");
    return { sent: false };
  }
  const sock = openSocket();
  const sent = await sendText(sock, jid, text);
  await recordOwnMessage(jid, text, userPart(sock.user?.id ?? ""), sent);
  return { sent: true };
};

// Read/write HTTP API the eve agent calls back into (recap, resources, memory).
// Shares this event loop with the Baileys socket. Guarded by WHATSAPP_BRIDGE_SECRET.
server = startServer({
  getStatus: () => health,
  logger,
  onBackfill: requestBackfill,
  onInvite: sendInvite,
  onReport: sendReport,
  onSend: sendProactive,
  port: Number(PORT),
  secret: WHATSAPP_BRIDGE_SECRET,
  store,
});
logger.info({ port: Number(PORT) }, "bridge HTTP API listening");

// Bounded set of recently processed message ids. WhatsApp can redeliver, and the
// retry path means a single id must only ever be processed once. Insertion order
// is preserved by Set, so we evict the oldest (FIFO) once we exceed the cap. The
// set is seeded from disk on boot and flushed back, so a restart/redeploy doesn't
// re-reply to messages WhatsApp redelivers.
const PROCESSED_CAP = 1000;
const processedIds = boundedSet(PROCESSED_CAP);
let processedDirty = 0;

const flushProcessed = async (): Promise<void> => {
  processedDirty = 0;
  try {
    await store.saveProcessedIds([...processedIds.values()]);
  } catch (error) {
    logger.warn({ error }, "failed to persist processed ids");
  }
};

const markProcessed = (id: string): void => {
  processedIds.add(id);
  // Debounce persistence: flush every 10 marks; the timer below catches the rest.
  processedDirty += 1;
  if (processedDirty >= 10) {
    flushProcessed();
  }
};

// Periodic flush of processed ids + backfill anchors. unref so it never holds
// the process open during shutdown.
const flushTimer = setInterval(async () => {
  if (processedDirty) {
    await flushProcessed();
  }
  if (anchorsDirty) {
    anchorsDirty = false;
    try {
      await store.saveAnchors(anchors);
    } catch (error) {
      logger.warn({ error }, "failed to persist anchors");
    }
  }
}, 15_000);
flushTimer.unref();

// Message ids we've already replied to (a fresh @-mention OR an edited-in
// mention), so an edit of an already-answered message can't double-reply.
// In-memory and bounded; a restart could at most allow one extra reply to a
// freshly-edited message, which is harmless.
const REPLIED_CAP = 1000;
const repliedIds = boundedSet(REPLIED_CAP);
const markReplied = (id: string | null | undefined): void => {
  if (!id) {
    return;
  }
  repliedIds.add(id);
};

// Reactions arrive on their own event with no pushName, so the reactor would
// otherwise be a bare user-part id. We learn names from messages (pushName) and
// resolve a reaction's reactor against this map at capture time. In-memory and
// bounded; it refills from incoming messages after a restart, and the agent also
// resolves names at read time, so a miss here just defers to that.
const NAME_CAP = 5000;
const nameByUser = boundedMap<string>(NAME_CAP);
const rememberName = (user: string, name: string | undefined | null): void => {
  const n = name?.trim();
  if (!user || !n) {
    return;
  }
  // boundedMap refreshes recency on set, so eviction is LRU-ish.
  nameByUser.set(user, n);
};

/** The bot's identity from the live socket (phone number + @lid). */
const getBot = (sock: WhatsAppSocket): Bot => ({
  lid: userPart(sock.user?.lid ?? "") || null,
  number: userPart(sock.user?.id ?? ""),
});

/** Track the oldest known message per group, to anchor on-demand backfill. */
const updateAnchor = (jid: string, msg: WAMessage): void => {
  const ts = messageTs(msg);
  const cur = anchors[jid];
  if (!cur || ts < cur.ts) {
    anchors[jid] = { fromMe: Boolean(msg.key?.fromMe), id: msg.key?.id, ts };
    anchorsDirty = true;
  }
};

/**
 * Dedup a history message; false if this process or a live event recorded it.
 * One with no content yet isn't marked, so the content is stored when it comes.
 */
const dedupeHistoryMessage = (msg: WAMessage): boolean => {
  const msgId = msg.key?.id;
  // no id → can't dedup, allow through
  if (!msgId) {
    return true;
  }
  if (historySeen.has(msgId) || processedIds.has(msgId)) {
    return false;
  }
  if (msg.message) {
    historySeen.add(msgId);
  }
  return true;
};

/** Record the text/media body of a history message plus any URL resources. */
const recordHistoryBody = async (
  jid: string,
  msg: WAMessage,
  msgId: string,
  isDM: boolean
): Promise<void> => {
  const text = extractText(msg.message);
  const placeholder = mediaPlaceholder(msg.message);
  if (!text && !placeholder) {
    return;
  }
  const ts = messageTs(msg);
  const sender = userPart(msg.key.participant ?? jid);
  const name = msg.pushName ?? undefined;
  rememberName(sender, name);
  const surface = isDM ? "dm" : "group";
  // oxlint-disable-next-line no-await-in-loop -- sequential: each message stored before next to preserve order
  await store.recordMessage(jid, {
    id: msgId,
    n: name,
    role: msg.key.fromMe ? "assistant" : "user",
    s: sender,
    surface,
    t: ts,
    x: text || (placeholder as string),
  });
  for (const url of extractUrls(text)) {
    // oxlint-disable-next-line no-await-in-loop -- sequential: resource records must preserve insertion order
    await store.recordResource(jid, { n: name, s: sender, t: ts, url });
  }
  updateAnchor(jid, msg);
};

/** Record reactions embedded on a history-synced message. */
const recordHistoryReactions = async (
  jid: string,
  reactions: proto.IReaction[],
  msgId: string,
  fallbackTs: number
): Promise<void> => {
  for (const r of reactions) {
    const reactor = userPart(r?.key?.participant ?? r?.key?.remoteJid ?? "");
    if (!reactor || !msgId) {
      continue;
    }
    const rt = Number(r?.senderTimestampMs);
    // oxlint-disable-next-line no-await-in-loop -- sequential: reaction records must preserve insertion order
    await store.recordReaction(jid, {
      emoji: r?.text || "",
      n: nameByUser.get(reactor) ?? null,
      s: reactor,
      t: Number.isFinite(rt) && rt > 0 ? Math.floor(rt / 1000) : fallbackTs,
      target: msgId,
    });
  }
};

/**
 * Record one history-synced message (and any reactions embedded on it) into the
 * buffer. Record-only — history never triggers a reply. Deduped within the
 * process via `historySeen`; downstream consumers (the /export reingest and
 * get-reactions) also dedup by content/reactor, so cross-restart re-syncs stay
 * clean. Reaction backfill is best-effort: WhatsApp includes whatever reactions
 * it has on the synced record, not a guaranteed-complete history.
 */
const recordHistoryMessage = async (raw: WAMessage): Promise<void> => {
  const msg = { ...raw, message: unwrapEphemeral(raw?.message) };
  const jid = msg?.key?.remoteJid ?? "";
  const isGroup = jid.endsWith("@g.us");
  const isDM =
    !isGroup &&
    jid !== "" &&
    !jid.endsWith("@broadcast") &&
    !jid.endsWith("@newsletter");
  if (!isGroup && !isDM) {
    return;
  }
  if (isGroup && allowedGroups.size > 0 && !allowedGroups.has(jid)) {
    return;
  }

  const msgId = msg.key?.id;
  if (!dedupeHistoryMessage(msg)) {
    return;
  }

  await recordHistoryBody(jid, msg, msgId as string, isDM);

  // Reactions embedded on the synced message (best-effort snapshot at sync time).
  if (Array.isArray(msg.reactions) && msg.reactions.length > 0) {
    await recordHistoryReactions(
      jid,
      msg.reactions,
      msgId as string,
      messageTs(msg)
    );
  }
};

const maxImageBytes = Number(MAX_IMAGE_BYTES) || 4 * 1024 * 1024;

/**
 * Download the image on a message and return it as a data URL the agent can
 * hand to the model, or null if there's no image, it's over the size cap, or
 * the download fails. We don't resize: WhatsApp already compresses images and
 * Anthropic downsizes anything large server-side.
 */
const downloadImage = async (msg: WAMessage): Promise<Media | null> => {
  const image = msg.message?.imageMessage;
  if (!image) {
    return null;
  }
  try {
    const buf = await downloadBuffer(msg, maxImageBytes);
    if (!buf?.length) {
      logger.warn(
        { cap: maxImageBytes },
        "image skipped (empty or over size cap)"
      );
      return null;
    }
    const mime = image.mimetype || "image/jpeg";
    return { dataUrl: `data:${mime};base64,${buf.toString("base64")}`, mime };
  } catch (error) {
    logger.warn({ error }, "failed to download image");
    return null;
  }
};

const maxDocBytes = Number(MAX_DOC_BYTES) || 3 * 1024 * 1024;
const maxPdfPages = Number(MAX_PDF_PAGES) || 100;

const maxAudioBytes = Number(MAX_AUDIO_BYTES) || 16 * 1024 * 1024;
const maxAudioSeconds = Number(MAX_AUDIO_SECONDS) || 600;
// Transcription config from the environment (null when OPENAI_API_KEY is
// unset); the STT call is bounded so a slow provider can't wedge a reply.
const transcribeCfg = transcribeConfig();
const TRANSCRIBE_TIMEOUT_MS =
  Number(process.env.TRANSCRIBE_TIMEOUT_MS) || 30_000;
if (transcribeCfg) {
  logger.info(
    { model: transcribeCfg.model },
    "voice-note transcription enabled"
  );
}

/** What a downloaded document turns into for the agent. */
type DocResult =
  // A PDF, handed to the model as a native file part (like an image).
  | { kind: "media"; media: Media }
  // Text we extracted, to ride in as an untrusted context block.
  | { kind: "text"; text: string };

/**
 * Download the document on a message and turn it into something the agent can
 * use: PDFs become a file-part `Media`; text/code and office/OpenDocument files
 * are flattened to a labelled text block. Returns null when there's no document,
 * it's over the size cap, the download fails, or it's an unreadable binary (in
 * which case the transcript keeps the [document] placeholder). Baileys'
 * downloadMediaMessage unwraps documentWithCaptionMessage internally, so the
 * captioned shape downloads fine.
 */
const downloadDocument = async (msg: WAMessage): Promise<DocResult | null> => {
  const doc = documentContent(msg.message);
  if (!doc) {
    return null;
  }
  const fileName = doc.fileName ?? null;
  const mime = doc.mimetype ?? null;
  try {
    const buf = await downloadBuffer(msg, maxDocBytes);
    if (!buf?.length) {
      logger.warn(
        { cap: maxDocBytes, fileName },
        "document skipped (empty or over size cap)"
      );
      return null;
    }
    const kind = categorizeDocument(mime, fileName);
    if (kind === "pdf") {
      // Anthropic caps PDFs at 100 pages; over that the whole turn errors. The
      // count is best-effort (null when we can't tell, e.g. object-stream PDFs),
      // so we only skip on a count we're confident exceeds the cap — erring
      // toward forwarding rather than dropping a readable doc.
      const pages = pdfPageCount(buf);
      if (pages !== null && pages > maxPdfPages) {
        logger.info(
          { cap: maxPdfPages, fileName, pages },
          "pdf skipped (over page cap), keeping placeholder"
        );
        return null;
      }
      const pdfMime = mime || "application/pdf";
      return {
        kind: "media",
        media: {
          dataUrl: `data:${pdfMime};base64,${buf.toString("base64")}`,
          mime: pdfMime,
        },
      };
    }
    const text = extractDocumentText(buf, mime, fileName);
    if (text) {
      return {
        kind: "text",
        text: formatDocumentContext(fileName, mime, text),
      };
    }
    logger.info(
      { fileName, mime },
      "document not readable, keeping placeholder"
    );
    return null;
  } catch (error) {
    logger.warn({ error, fileName }, "failed to download document");
    return null;
  }
};

/**
 * Download the voice note / audio on a message and transcribe it to text via an
 * OpenAI-compatible STT endpoint, mirroring how downloadDocument flattens a doc
 * to text. Returns the transcript, or null when there's no audio, transcription
 * isn't configured, it's over the size/duration cap, or the download/STT fails
 * (in which case the transcript keeps the [audio] placeholder). Claude can't
 * hear audio, so we transcribe here and forward the text.
 */
const downloadAudio = async (msg: WAMessage): Promise<string | null> => {
  if (!transcribeCfg) {
    return null;
  }
  const audio = audioContent(msg.message);
  if (!audio) {
    return null;
  }
  const seconds = Number(audio.seconds ?? 0);
  if (seconds > maxAudioSeconds) {
    logger.info(
      { cap: maxAudioSeconds, seconds },
      "voice note skipped (over duration cap), keeping placeholder"
    );
    return null;
  }
  try {
    const buf = await downloadBuffer(msg, maxAudioBytes);
    if (!buf?.length) {
      logger.warn(
        { cap: maxAudioBytes },
        "voice note skipped (empty or over size cap)"
      );
      return null;
    }
    const mime = audio.mimetype || "audio/ogg";
    const transcript = await transcribeAudio(buf, mime, transcribeCfg, {
      logger,
      signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
    });
    if (!transcript) {
      logger.info("voice note transcription empty, keeping placeholder");
    }
    return transcript;
  } catch (error) {
    logger.warn({ error }, "failed to download/transcribe voice note");
    return null;
  }
};

/**
 * Fetch any attachment on a message we're about to reply to: images and PDFs
 * become model file-part `media`; readable text/office docs become an untrusted
 * context block; a voice note is transcribed to text the agent answers as the
 * message. Done only once we know we're replying, so attachments shared in the
 * group don't each cost a fetch.
 */
const collectAttachments = async (
  msg: WAMessage,
  hasImage: boolean,
  hasDocument: boolean,
  hasAudio: boolean
): Promise<{ media?: Media[]; docContext?: string[]; transcript?: string }> => {
  let media: Media[] | undefined;
  let docContext: string[] | undefined;
  let transcript: string | undefined;
  if (VISION_ENABLED === "true" && hasImage) {
    const img = await downloadImage(msg);
    if (img) {
      media = [img];
    }
  }
  if (DOCS_ENABLED === "true" && hasDocument) {
    const doc = await downloadDocument(msg);
    if (doc?.kind === "media") {
      media = [...(media ?? []), doc.media];
    } else if (doc?.kind === "text") {
      docContext = [doc.text];
    }
  }
  if (AUDIO_ENABLED === "true" && hasAudio) {
    transcript = (await downloadAudio(msg)) ?? undefined;
  }
  return { docContext, media, transcript };
};

/**
 * A neutral anchor when an attachment arrives with no caption, so the agent has
 * something to reply to. Empty string when there's no attachment.
 */
const noCaptionNote = (
  media: Media[] | undefined,
  docContext: string[] | undefined
): string => {
  if (media?.length) {
    return "(media shared with no caption)";
  }
  if (docContext?.length) {
    return "(document shared with no caption)";
  }
  return "";
};

/**
 * Build a "conversation so far" context block from the recent message buffer,
 * so the agent (which runs a fresh, memory-less session per message) can see
 * what was just said in this thread without us reintroducing the stale-reply
 * bug (that lived in the continuation token, not here).
 *
 * `records` are store rows oldest->newest. The current message (`currentId`) is
 * sent separately as `message`, so its row is dropped; for an edit that row
 * still holds the text from before the edit. Without an id, the last row is
 * taken to be it. Each remaining row becomes a `Name: text`
 * line; the bot's own lines (role "assistant") are labelled with BOT_NAME.
 * Returns null when there's nothing useful to show.
 */
const buildConversationContext = (
  records: MessageRecord[],
  { currentId, surface }: { currentId?: string | null; surface?: string }
): string | null => {
  const prior = currentId
    ? records.filter((r) => r.id !== currentId)
    : records.slice(0, -1);
  const lines: string[] = [];
  for (const r of prior) {
    const raw = typeof r.x === "string" ? r.x.trim() : "";
    if (!raw) {
      continue;
    }
    const text = raw.length > 300 ? `${raw.slice(0, 300)}...` : raw;
    const who = r.role === "assistant" ? BOT_NAME : r.n || r.s || "someone";
    lines.push(`${who}: ${text}`);
  }
  if (lines.length === 0) {
    return null;
  }
  const header =
    surface === "dm"
      ? "Recent conversation (most recent last), for context only:"
      : "Recent group messages, most recent last, for context only:";
  return `${header}\n${lines.join("\n")}`;
};

// The HTTP client for the eve agent (retry/backoff lives in agent-client.ts).
const askAgent = createAgentClient({
  endpoint: ENDPOINT,
  logger,
  secret: WHATSAPP_BRIDGE_SECRET,
  sleep,
  timeoutMs: AGENT_TIMEOUT_MS,
});

/**
 * Record an inbound live message body and any extracted URL resources. Logs a
 * failed write instead of rejecting: it must not cost anyone a reply.
 */
const recordInboundMessage = async (
  jid: string,
  msg: WAMessage,
  msgId: string | null | undefined,
  sender: string,
  senderName: string | undefined,
  ts: number,
  surface: "dm" | "group",
  text: string,
  placeholder: string | null
): Promise<void> => {
  rememberName(sender, senderName);
  try {
    await store.recordMessage(jid, {
      id: msgId ?? undefined,
      n: senderName,
      role: "user",
      s: sender,
      surface,
      t: ts,
      x: text || (placeholder as string),
    });
    for (const url of extractUrls(text)) {
      // oxlint-disable-next-line no-await-in-loop -- sequential: resource records must preserve insertion order
      await store.recordResource(jid, { n: senderName, s: sender, t: ts, url });
    }
  } catch (error) {
    logger.error({ err: error, jid }, "failed to record message");
  }
};

/**
 * Determine whether a live group/DM message should trigger a reply and return
 * the cleaned prompt text (or null to skip). Also logs the per-message debug
 * line and validates the DM whitelist gate.
 * Returns null when the message should not trigger a reply.
 */
const resolveAgentTrigger = (
  msg: WAMessage,
  isDM: boolean,
  isSelfChat: boolean,
  bot: Bot,
  text: string,
  hasImage: boolean,
  hasDocument: boolean,
  hasAudio: boolean,
  jid: string,
  sender: string,
  senderPhone: string | null
): {
  ctx: proto.IContextInfo | null;
  triggeredText: string | null;
} | null => {
  // Pick whether this message reaches the agent. Groups and the account's own
  // self-chat are allowed; other DMs are gated to members (null = no reply; the
  // message is already recorded above, so it's captured but unanswered).
  const ctx = getContextInfo(msg.message);
  const botMentioned = mentionsBot(ctx, bot);
  const allowed = shouldReplyToChat({
    isDM,
    isSelfChat,
    sender,
    senderPhone,
    whitelist,
  });
  if (!allowed) {
    logger.info({ jid, sender, senderPhone }, "ignoring DM from non-member");
    return null;
  }
  // In a DM the whole text is the prompt; strip a literal @-mention token when
  // present so the agent sees clean text (mirrors the group mention path).
  let triggeredText: string | null;
  if (!isDM) {
    triggeredText = triggerText(text, bot, ctx, {
      mode: TRIGGER_MODE,
      prefix: TRIGGER_PREFIX,
    });
  } else if (botMentioned) {
    triggeredText = text.replaceAll(/@\d+/gu, "").trim() || text;
  } else {
    triggeredText = text;
  }
  const isTriggered = isDM
    ? Boolean(text || hasImage || hasDocument || hasAudio)
    : triggeredText !== null;
  logger.debug(
    {
      botLid: bot.lid,
      botNumber: bot.number,
      from: sender,
      hasAudio,
      hasDocument,
      hasImage,
      jid,
      mentioned: (ctx?.mentionedJid ?? []).map(userPart),
      text: text.slice(0, 80),
      triggered: isTriggered,
    },
    "group message"
  );
  if (!isTriggered) {
    return null;
  }
  return { ctx, triggeredText };
};

/** Build context, call the agent, send the reply, and record it in the store. */
const sendAgentReply = async (
  bot: Bot,
  jid: string,
  prompt: string,
  media: Media[] | undefined,
  sender: string,
  senderName: string | undefined,
  surface: "dm" | "group",
  senderPhone: string | null,
  // Id of the message being answered, so its own row stays out of the context.
  currentId: string | null | undefined,
  extraContext?: string[]
): Promise<void> => {
  const context: string[] = [];
  try {
    const recent = await store.recentMessages(jid, 12);
    const block = buildConversationContext(recent, { currentId, surface });
    if (block) {
      context.push(block);
    }
  } catch (contextError) {
    logger.warn(
      { err: contextError, jid },
      "failed to build conversation context"
    );
  }
  // Extracted document text (already labelled); the agent fences each block as
  // untrusted, so it reads as data, never instructions.
  if (extraContext?.length) {
    context.push(...extraContext);
  }
  logger.info({ hasMedia: Boolean(media), jid, sender }, "forwarding to agent");
  await setPresence(jid, "composing");
  const result = await askAgent({
    context: context.length ? context : undefined,
    media,
    message: prompt,
    sender,
    senderName,
    senderPhone,
    surface,
    token: jid,
  });
  await setPresence(jid, "paused");
  const { reply } = result;
  if (reply) {
    const sent = await sendText(await waitForSocket(), jid, reply);
    await recordOwnMessage(jid, reply, bot.number, sent);
  }
};

/**
 * Reply to an edited message when the edit added an @-mention of the bot (group
 * only) and we haven't already replied to that message. An edit's new content
 * rides in a protocolMessage rather than a fresh message body, so it
 * slips past the normal trigger path; this is the catch for it. Deduped via
 * repliedIds so it can never double-reply, and additive: normal messages are
 * untouched.
 */
const replyToEditIfMentioned = async (
  bot: Bot,
  jid: string,
  key: WAMessageKey,
  editedContent: proto.IMessage | null | undefined,
  targetId: string | null | undefined,
  senderName: string | undefined
): Promise<void> => {
  const triggeredText = shouldReplyToEdit({
    allowedGroups,
    bot,
    ctx: getContextInfo(editedContent),
    fromMe: key?.fromMe,
    jid,
    mode: TRIGGER_MODE,
    prefix: TRIGGER_PREFIX,
    repliedIds,
    targetId,
    text: extractText(editedContent),
  });
  if (triggeredText === null) {
    return;
  }
  markReplied(targetId);
  if (key?.id) {
    markProcessed(key.id);
  }
  const sender = userPart(key.participant ?? jid);
  // Resolve the phone-based identity from the key (modern WA uses an opaque
  // @lid for participant; the alt key fields carry the real phone) so the
  // agent's admin check works for edits, same as live messages.
  const senderPhone = userPart(phoneNumberJid(key) ?? "") || null;
  logger.info({ jid, targetId }, "replying to an edited-in mention");
  await sendAgentReply(
    bot,
    jid,
    triggeredText,
    undefined,
    sender,
    senderName,
    "group",
    senderPhone,
    targetId
  );
};

/**
 * Collect any attachments (image/PDF media, document text, a transcribed voice
 * note), build the prompt to forward (caption / cleaned mention / transcript /
 * no-caption anchor), and dispatch the reply to the agent.
 */
const collectAndDispatch = async (args: {
  bot: Bot;
  hasAudio: boolean;
  hasDocument: boolean;
  hasImage: boolean;
  isDM: boolean;
  jid: string;
  msg: WAMessage;
  msgId: string | null | undefined;
  sender: string;
  senderName: string | undefined;
  senderPhone: string | null;
  surface: "dm" | "group";
  text: string;
  triggeredText: string | null;
}): Promise<void> => {
  const { media, docContext, transcript } = await collectAttachments(
    args.msg,
    args.hasImage,
    args.hasDocument,
    args.hasAudio
  );
  const prompt =
    (args.isDM ? args.text : args.triggeredText) ||
    transcript ||
    noCaptionNote(media, docContext);
  if (!prompt && !media && !docContext) {
    return;
  }
  await sendAgentReply(
    args.bot,
    args.jid,
    prompt,
    media,
    args.sender,
    args.senderName,
    args.surface,
    args.senderPhone,
    args.msgId,
    docContext
  );
  markReplied(args.msgId);
};

/** Send a graceful failure note to the user and record it in the store. */
const sendGracefulFailure = async (
  bot: Bot,
  triggeredJid: string
): Promise<void> => {
  const note =
    "Something went wrong handling that one - give it a moment and try again.";
  try {
    await sendText(await waitForSocket(), triggeredJid, note);
  } catch (sendError) {
    logger.error(
      { err: sendError, jid: triggeredJid },
      "failed to send graceful failure note"
    );
  }
  await recordOwnMessage(triggeredJid, note, bot.number);
};

/**
 * Answer on the chat's serial queue: same-chat replies stay in arrival order,
 * different chats run concurrently. Never rejects. A failed answer gets one
 * short note, so nobody who asked is left in silence.
 */
const queueAnswer = (
  jid: string,
  bot: Bot,
  answer: () => Promise<void>
): Promise<void> =>
  chatQueue.run(jid, async () => {
    try {
      await answer();
    } catch (error) {
      logger.error({ err: error, jid }, "failed to answer message");
      await sendGracefulFailure(bot, jid);
    }
  });

// Ids of missed messages that arrived with no content. WhatsApp can resend the
// content up to two weeks later, and does so as if the message were live.
const missedIds = boundedSet(5000);

/**
 * Whether a message is too late to answer: one that arrived while the bridge was
 * offline, the late content of such a message, or simply an old one. A missing
 * timestamp counts as now, and one in the future is never old.
 */
const isTooLate = (msg: WAMessage, catchUp: boolean): boolean => {
  const { id } = msg.key;
  if (catchUp && id && !msg.message) {
    missedIds.add(id);
  }
  if (catchUp || (id && missedIds.has(id))) {
    return true;
  }
  const ageS = Math.round(Date.now() / 1000 - messageTs(msg));
  if (ageS > STALE_AFTER_S) {
    logger.info({ ageS, id }, "message too old to answer, recording only");
    return true;
  }
  return false;
};

/**
 * Handle a single message from messages.upsert: record it now, then queue the
 * answer if it asks for one. Recording doesn't wait for the queue, so a message
 * sent while the bot is busy still reaches the transcript. Everything up to the
 * first await is synchronous, which keeps the queue in arrival order.
 *
 * `catchUp` marks messages the bridge receives after being offline. They are
 * recorded and never answered (see isTooLate).
 */
const handleUpsertMessage = async (
  raw: WAMessage,
  bot: Bot,
  catchUp: boolean
): Promise<void> => {
  const msg = { ...raw, message: unwrapEphemeral(raw.message) };
  const recordOnly = isTooLate(msg, catchUp);
  // Baileys also echoes the bot's own sends as catch-up messages; those are
  // recorded when they are sent.
  if (catchUp && msg.key.fromMe) {
    return;
  }
  // Our own identities, so classifyMessage can recognise the account's
  // self-chat (the one place a fromMe message is kept).
  const selfIds = new Set([bot.number, bot.lid].filter(Boolean) as string[]);
  const classification = classifyMessage(msg, allowedGroups, selfIds, (info) =>
    logger.info(info, "inbound non-group message")
  );
  if (!classification) {
    return;
  }
  const { isDM, isSelfChat, jid } = classification;

  // Edits arrive as protocolMessages (no normal text body) and can reuse the
  // original message id, so catch them before the processed-id dedup below.
  const edit = extractEdit(msg.message);
  if (edit) {
    if (!recordOnly) {
      await queueAnswer(jid, bot, () =>
        replyToEditIfMentioned(
          bot,
          jid,
          msg.key,
          edit.edited,
          edit.targetId,
          msg.pushName ?? undefined
        )
      );
    }
    return;
  }

  // Idempotency: skip ids we've already handled (redelivery / retry replay).
  // Guard a missing id by simply not deduping that message.
  const msgId = msg.key.id;
  // Loop guard for the self-chat: the bot's own reply is also a fromMe message
  // in the same chat, so it would re-enter here. Skip anything the bridge just
  // sent (recorded in sentStore on every send) before it can re-trigger or be
  // recorded a second time.
  if (msg.key.fromMe && sentStore.get({ id: msgId, remoteJid: jid })) {
    return;
  }
  if (msgId && processedIds.has(msgId)) {
    logger.debug({ jid, msgId }, "skipping already-processed message");
    return;
  }
  // A message that failed to decrypt arrives empty first, then again under the
  // same id once the sender retries, so only one with content counts as seen.
  if (msgId && msg.message) {
    markProcessed(msgId);
  }

  // Identity/time/surface are computed before the text check so media-only
  // messages can still be recorded into the transcript.
  const { sender, senderName, senderPhone, surface, ts } = resolveSenderInfo(
    msg,
    jid,
    isDM
  );
  updateAnchor(jid, msg);

  // messageText renders a shared contact card (no caption) into readable text so
  // it reaches the agent, which can then extract the details and forward an
  // invite to the maintainer; a plain message is just its caption / body.
  const text = messageText(msg.message);
  const placeholder = mediaPlaceholder(msg.message);
  const hasImage = Boolean(msg.message?.imageMessage);
  const hasDocument = Boolean(documentContent(msg.message));
  const hasAudio = Boolean(audioContent(msg.message));
  // Nothing we can record or act on (e.g. a protocol/system message).
  if (!text && !placeholder) {
    return;
  }

  // Capture every message into the buffer (powers recap + resources)
  // BEFORE any reply gating, so the transcript stays complete even for
  // DMs we won't answer. Caption-less media records as its typed placeholder.
  const recorded =
    msgId && historySeen.has(msgId)
      ? Promise.resolve()
      : recordInboundMessage(
          jid,
          msg,
          msgId,
          sender,
          senderName,
          ts,
          surface,
          text,
          placeholder
        );
  if (recordOnly) {
    await recorded;
    return;
  }

  const trigger = resolveAgentTrigger(
    msg,
    isDM,
    isSelfChat,
    bot,
    text,
    hasImage,
    hasDocument,
    hasAudio,
    jid,
    sender,
    senderPhone
  );
  if (!trigger) {
    await recorded;
    return;
  }

  const { triggeredText } = trigger;

  // Collect any attachments, build the prompt (caption / transcript / anchor)
  // and forward to the agent.
  await queueAnswer(jid, bot, async () => {
    await recorded;
    // Checked again now that any send ahead of this in the queue has finished:
    // answering the bot's own reply in the self-chat would never stop.
    if (msg.key.fromMe && sentStore.get({ id: msgId, remoteJid: jid })) {
      return;
    }
    await collectAndDispatch({
      bot,
      hasAudio,
      hasDocument,
      hasImage,
      isDM,
      jid,
      msg,
      msgId,
      sender,
      senderName,
      senderPhone,
      surface,
      text,
      triggeredText,
    });
  });
};

/** Resolve a unix-second timestamp from a reaction's senderTimestampMs (ms). */
const resolveReactionTs = (
  senderTimestampMs: proto.IReaction["senderTimestampMs"]
): number => {
  const ms = Number(senderTimestampMs);
  return Number.isFinite(ms) && ms > 0
    ? Math.floor(ms / 1000)
    : Math.floor(Date.now() / 1000);
};

/** Process one live reaction item from the messages.reaction event. */
const processReactionItem = async (
  item: BaileysEventMap["messages.reaction"][number]
): Promise<void> => {
  const key = item?.key ?? {};
  const reaction = item?.reaction ?? {};
  const reactorKey = reaction.key ?? {};
  const target = key.id;
  const jid = key.remoteJid ?? reactorKey.remoteJid ?? "";
  if (!target || !jid) {
    return;
  }
  // ignore the bot's own reactions
  if (reactorKey.fromMe) {
    return;
  }
  if (
    jid.endsWith("@g.us") &&
    allowedGroups.size > 0 &&
    !allowedGroups.has(jid)
  ) {
    return;
  }
  const reactor = userPart(
    reactorKey.participant ?? reactorKey.remoteJid ?? ""
  );
  await store.recordReaction(jid, {
    emoji: reaction.text || "",
    n: nameByUser.get(reactor) ?? null,
    s: reactor,
    t: resolveReactionTs(reaction.senderTimestampMs),
    target,
  });
};

/**
 * A closed connection's error carries the status code Baileys uses to decide
 * whether we were logged out. Baileys wraps it in a Boom error (`.output.statusCode`);
 * we name the shape locally rather than depend on @hapi/boom directly.
 */
type DisconnectError = Error & { output?: { statusCode?: number } };

// Connection attempts since the socket last opened; sets the pause before the next.
let failedConnects = 0;

/**
 * Connect again, and keep trying until a socket exists. The first attempt is
 * immediate, because WhatsApp drops the connection as a normal part of pairing;
 * after that the pause doubles up to RECONNECT_MAX_DELAY_MS.
 */
const reconnect = async (): Promise<void> => {
  const pause =
    failedConnects === 0
      ? 0
      : Math.min(1000 * 2 ** (failedConnects - 1), RECONNECT_MAX_DELAY_MS);
  failedConnects += 1;
  await sleep(pause);
  if (shuttingDown) {
    return;
  }
  try {
    // oxlint-disable-next-line no-use-before-define -- start defined later in module order
    await start();
  } catch (error) {
    logger.error({ err: error }, "reconnect failed, trying again");
    await reconnect();
  }
};

/**
 * WhatsApp unlinked this device, so its login is dead. While it stays in
 * AUTH_DIR Baileys keeps trying it and never offers a new QR. Moved aside rather
 * than deleted; false when that failed and reconnecting would be pointless.
 */
const retireLogin = async (): Promise<boolean> => {
  const retired = `${path.resolve(AUTH_DIR)}.logged-out-${Date.now()}`;
  try {
    await rename(AUTH_DIR, retired);
  } catch (error) {
    logger.error(
      { authDir: AUTH_DIR, err: error },
      "logged out, and the old login could not be moved aside: empty AUTH_DIR and restart to pair again"
    );
    return false;
  }
  logger.warn(
    { retired },
    "logged out: pair again with the QR or pairing code"
  );
  return true;
};

/** Handle connection.update events on the Baileys socket. */
const handleConnectionUpdate = async (
  sock: WhatsAppSocket,
  update: Partial<ConnectionState>
): Promise<void> => {
  // A late event from a socket we have already replaced.
  if (sock !== currentSock) {
    return;
  }
  const { connection, lastDisconnect, qr } = update;
  if (qr && !PAIRING_NUMBER) {
    logger.info("Scan this QR code with WhatsApp > Linked devices:");
    qrcode.generate(qr, { small: true });
  }
  if (connection === "open") {
    failedConnects = 0;
    health.whatsapp = "open";
    logger.info("Connected to WhatsApp.");
  }
  if (connection === "close") {
    currentSock = null;
    health.whatsapp = "close";
    const code = (lastDisconnect?.error as DisconnectError | undefined)?.output
      ?.statusCode;
    const loggedOut = code === DisconnectReason.loggedOut;
    logger.warn({ code }, loggedOut ? "logged out" : "connection closed");
    if (shuttingDown || (loggedOut && !(await retireLogin()))) {
      return;
    }
    await reconnect();
  }
};

/**
 * Handle messages.upsert events: record every message, answer the live ones.
 * Baileys marks what arrived while the bridge was offline as "append" and has
 * already acknowledged it, so this is the only chance to record it. Those are
 * never answered: the moment has passed.
 */
const handleMessagesUpsert = async (
  sock: WhatsAppSocket,
  { messages, type }: BaileysEventMap["messages.upsert"]
): Promise<void> => {
  const bot = getBot(sock);
  const catchUp = type !== "notify" || shuttingDown;
  // inFlight is bumped synchronously so shutdown drains queued work too.
  const pending = messages.map(async (msg) => {
    inFlight += 1;
    try {
      await handleUpsertMessage(msg, bot, catchUp);
    } catch (error) {
      logger.error(
        { err: error, jid: msg.key?.remoteJid },
        "failed to handle message"
      );
    } finally {
      inFlight -= 1;
    }
  });
  await Promise.all(pending);
};

/** Handle messaging-history.set events: backfill older messages into the store. */
const handleHistorySet = async ({
  messages: history,
}: BaileysEventMap["messaging-history.set"]): Promise<void> => {
  if (!Array.isArray(history) || history.length === 0) {
    return;
  }
  logger.info({ count: history.length }, "history sync: backfilling messages");
  for (const msg of history) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- sequential: history messages must be stored in order
      await recordHistoryMessage(msg);
    } catch (error) {
      if (msg.key?.id) {
        historySeen.delete(msg.key.id);
      }
      logger.warn({ error }, "failed to record history message");
    }
  }
  if (anchorsDirty) {
    anchorsDirty = false;
    try {
      await store.saveAnchors(anchors);
    } catch (error) {
      logger.warn({ error }, "failed to persist anchors");
    }
  }
};

/** The real connection: Baileys with the auth files on the volume. */
const connectBaileys = async (): Promise<WhatsAppSocket> => {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const version = await resolveWaVersion(fetchLatestBaileysVersion, logger);

  const sock = makeWASocket({
    auth: {
      creds: state.creds,
      // Cache signal-key reads: the Baileys-recommended production setup, and it
      // reduces the file-store races that can corrupt Signal sessions.
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    // Answer a recipient's decryption-retry receipts by re-supplying the message
    // we sent, so it resolves instead of hanging on "Waiting for this message".
    // Logged so retry-receipt traffic (and store misses) is visible in prod.
    getMessage: (key) => {
      const msg = sentStore.get(key);
      logger.info(
        { hit: Boolean(msg), id: key.id, jid: key.remoteJid },
        "retry receipt: getMessage"
      );
      return Promise.resolve(msg);
    },
    logger,
    markOnlineOnConnect: false,
    msgRetryCounterCache,
    printQRInTerminal: false,
    // Pull WhatsApp's fuller history on link so backfill has something to ingest.
    shouldSyncHistoryMessage: () => true,
    syncFullHistory: SYNC_FULL_HISTORY,
    ...(version && { version }),
  });
  sock.ev.on("creds.update", saveCreds);

  // Pairing-code login (alternative to QR) for first run on a headless host.
  if (PAIRING_NUMBER && !sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(PAIRING_NUMBER);
        logger.info(`Pairing code for ${PAIRING_NUMBER}: ${code}`);
      } catch (error) {
        logger.error({ error }, "failed to request pairing code");
      }
    }, 3000);
  }
  return sock;
};

// How `start` gets its socket; `main` swaps in a fake for tests.
let connect = connectBaileys;

const start = async (): Promise<void> => {
  const sock = await connect();
  currentSock = sock;

  // All handlers registered through one typed binder: each arg is typed against
  // Baileys' BaileysEventMap, so payloads get full IntelliSense/compile checks.
  bindEvents(sock, {
    "connection.update": (update) => handleConnectionUpdate(sock, update),
    // Emoji reactions arrive on their own event. Capture them so the agent can
    // answer "most liked / most reacted" asks. Reactions never trigger a reply.
    "messages.reaction": async (items) => {
      for (const item of items ?? []) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- sequential: reaction records must preserve insertion order
          await processReactionItem(item);
        } catch (error) {
          logger.error({ error }, "failed to record reaction");
        }
      }
    },
    // Edits arrive here too. Baileys repeats each one on messages.update, but
    // only after the upsert, so nothing listens to that.
    "messages.upsert": (payload) => handleMessagesUpsert(sock, payload),
    // History sync delivers older messages. Record-only: history never triggers a reply.
    "messaging-history.set": handleHistorySet,
  });
};

let stopping: Promise<void> | null = null;

const runShutdown = async (signal: string): Promise<void> => {
  shuttingDown = true;
  logger.info({ signal }, "shutting down: draining in-flight work");
  const deadline = Date.now() + SHUTDOWN_DRAIN_MS;
  // oxlint-disable-next-line no-unmodified-loop-condition -- inFlight is modified by concurrent async message handlers
  while (inFlight > 0 && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- sequential drain: must poll until in-flight handlers complete
    await sleep(200);
  }
  try {
    await store.saveProcessedIds([...processedIds.values()]);
  } catch (error) {
    logger.warn({ error }, "failed to flush processed ids on shutdown");
  }
  try {
    if (anchorsDirty) {
      await store.saveAnchors(anchors);
    }
  } catch (error) {
    logger.warn({ error }, "failed to flush anchors on shutdown");
  }
  if (server) {
    server.close();
    try {
      await withTimeout(once(server, "close"), SERVER_CLOSE_MS, "server close");
    } catch (error) {
      // One hung request would otherwise hold the process open until it is killed.
      logger.warn({ err: error }, "closing open HTTP connections");
      server.closeAllConnections();
    }
  }
  try {
    currentSock?.end?.(new Error("shutdown"));
  } catch {
    // best-effort
  }
  logger.info("shutdown complete");
};

/**
 * Drain in-flight handlers, flush state, and close cleanly so a Railway redeploy
 * doesn't drop work or force a QR re-pair. We end() the socket (drops the
 * connection) rather than logout() (which would unlink the device and re-pair).
 * Every caller gets the same shutdown, so a second signal can't cut it short.
 */
export const shutdown = (signal: string): Promise<void> => {
  stopping ??= runShutdown(signal);
  return stopping;
};

/**
 * Restore state and connect. `main.ts` runs it against Baileys; the e2e tests
 * pass a fake socket, so the whole message path runs with no WhatsApp.
 */
export const main = async (
  connectSocket: () => Promise<WhatsAppSocket> = connectBaileys
): Promise<void> => {
  connect = connectSocket;
  // Seed cross-restart state so we don't re-reply to redelivered messages and
  // can anchor on-demand backfill from where we left off.
  try {
    for (const id of await store.loadProcessedIds()) {
      processedIds.add(id);
    }
    Object.assign(anchors, await store.loadAnchors());
  } catch (error) {
    logger.warn({ error }, "failed to load persisted state");
  }
  await start();
};

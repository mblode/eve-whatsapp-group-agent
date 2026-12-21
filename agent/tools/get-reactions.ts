import { defineTool } from "eve/tools";
import { z } from "zod";

import { bridgeConfigured, bridgeGet } from "#lib/bridge-client.js";
import { loadArchive } from "#lib/chat-archive.js";
import { toArchiveDate } from "#lib/live-tail.js";
import {
  aggregateByTarget,
  buildNameMap,
  summariseBakedReactions,
  topReactors,
} from "#lib/reactions.js";
import type {
  RawMessage,
  RawReaction,
  ReactedMessage,
} from "#lib/reactions.js";
import { groupJidFromAuth } from "#lib/session.js";

/**
 * Emoji reactions on group messages, from two sources merged:
 *   1. The embedded archive's baked reactions — the deep history recovered from
 *      WhatsApp Web (search/BM25 only carry text, so this is the agent's only
 *      window into who-reacted-to-what historically). Available even off-bridge.
 *   2. The bridge's live reactions — recent reacts plus who-reacts-most names,
 *      which the frozen archive can't have.
 *
 * Answers "most liked / most reacted message", "top reactions", "who reacts
 * most". Coverage is best-effort: WhatsApp never replays a complete reaction
 * history, so absence means "not captured", not "nobody reacted".
 */

const truncateText = (x: string): string =>
  x.length > 200 ? `${x.slice(0, 200)}…` : x;

/**
 * Dedup key for the merged top list: date+author+text. Date is part of the key
 * so two distinct messages with the same author and text on different days stay
 * separate — without it they'd collapse into one. Exported for tests.
 */
export const topKey = (m: ReactedMessage): string =>
  `${m.date ?? ""} ${m.from} ${m.text}`;

/**
 * Fold reacted messages into a deduped map keyed by {@link topKey}, keeping the
 * higher reaction count when the same message arrives from both the baked
 * archive and the live bridge (the recent overlap). Exported for tests.
 */
export const dedupTop = (
  messages: Iterable<ReactedMessage>
): Map<string, ReactedMessage> => {
  const byKey = new Map<string, ReactedMessage>();
  for (const m of messages) {
    const key = topKey(m);
    const prev = byKey.get(key);
    if (!prev || m.reactions > prev.reactions) {
      byKey.set(key, m);
    }
  }
  return byKey;
};

/**
 * Fold live reactions into the baked summary. A message that is both baked and
 * live (the recent overlap) is listed once, at its higher count, and only adds
 * what the archive missed to the emoji tally.
 */
const mergeLive = (
  baked: { byEmoji: Record<string, number>; ranked: ReactedMessage[] },
  messages: RawMessage[],
  reactions: RawReaction[]
): { byEmoji: Record<string, number>; rows: ReactedMessage[] } => {
  const byEmoji = { ...baked.byEmoji };
  // Truncated up front so baked and live rows compare equal in topKey.
  const bakedRows = baked.ranked.map((m) => ({
    ...m,
    text: truncateText(m.text),
  }));
  const bakedByKey = dedupTop(bakedRows);
  const byId = new Map(messages.filter((m) => m.id).map((m) => [m.id, m]));
  const liveRows: ReactedMessage[] = [];
  // Reactions to messages the bridge no longer holds. They have no text or
  // author to compare, so each stays a row of its own.
  const unbuffered: ReactedMessage[] = [];
  for (const [target, agg] of aggregateByTarget(reactions)) {
    const m = byId.get(target);
    const row: ReactedMessage = {
      // Convert the bridge's unix-seconds `t` to the archive D/M/YYYY shape
      // so the dedup key lines up with baked rows' dates.
      date: m ? toArchiveDate(m.t) : undefined,
      emojis: agg.emojis,
      from: m?.n || m?.s || "unknown",
      reactions: agg.count,
      text: m ? truncateText(m.x) : "(message not buffered)",
    };
    (m ? liveRows : unbuffered).push(row);
    const known = m ? bakedByKey.get(topKey(row)) : undefined;
    for (const [e, n] of Object.entries(agg.emojis)) {
      const extra = n - (known?.emojis[e] ?? 0);
      if (extra > 0) {
        byEmoji[e] = (byEmoji[e] ?? 0) + extra;
      }
    }
  }
  return {
    byEmoji,
    rows: [...dedupTop([...bakedRows, ...liveRows]).values(), ...unbuffered],
  };
};

export default defineTool({
  description:
    "Emoji reactions on group messages: the most-reacted messages (with text + author), a per-emoji tally, and who reacts most (live). Merges the deep baked history with recent live reactions. Use for 'most liked / most reacted message', 'top reactions', 'what landed', or 'who reacts most'. Best-effort coverage, so absence means 'not captured', not 'nobody reacted'.",
  async execute(input, ctx) {
    const limit = input.limit ?? 10;

    // Base: reactions baked into the embedded archive. Works without the bridge.
    const baked = summariseBakedReactions(loadArchive());
    let reactions: RawReaction[] = [];
    let messages: RawMessage[] = [];
    let liveError: string | undefined;
    const jid = groupJidFromAuth(ctx.session.auth);
    if (bridgeConfigured() && jid) {
      try {
        const [liveReactions, liveMessages] = await Promise.all([
          bridgeGet<{ reactions: RawReaction[] }>(
            `/reactions?group=${encodeURIComponent(jid)}&n=5000`
          ),
          bridgeGet<{ messages: RawMessage[] }>(
            `/messages?group=${encodeURIComponent(jid)}&n=2000`
          ),
        ]);
        reactions = liveReactions.reactions ?? [];
        messages = liveMessages.messages ?? [];
      } catch (error) {
        liveError = String(error);
      }
    }

    const { byEmoji, rows } = mergeLive(baked, messages, reactions);
    const top = rows
      .toSorted((a, b) => b.reactions - a.reactions)
      .slice(0, limit);
    const totalReactions = Object.values(byEmoji).reduce((a, b) => a + b, 0);
    // Match the other bridge-backed tools' availability contract: we have data
    // whenever the baked archive carried any reactions (works off-bridge), so
    // only report unavailable when there are no baked reactions AND the live
    // fetch failed. When baked data exists, `liveError` signals partial (live)
    // data rather than flipping availability.
    const available = baked.ranked.length > 0 || liveError === undefined;
    return {
      available,
      byEmoji,
      liveError,
      top,
      topReactors: topReactors(reactions, buildNameMap(messages), limit),
      totalReactions,
    };
  },
  inputSchema: z.object({
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe(
        "How many top-reacted messages (and top reactors) to return (default 10)."
      ),
  }),
});

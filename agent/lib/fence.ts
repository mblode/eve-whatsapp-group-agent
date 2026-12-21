/**
 * Fences around member-supplied text in a prompt: the tag marks where untrusted
 * data starts and stops, so the content must not be able to write one itself.
 */

/** Every tag the prompt gives a meaning to. */
const PROMPT_TAGS = ["untrusted_context", "whatsapp_context"] as const;

type PromptTag = (typeof PROMPT_TAGS)[number];

// Characters that render as nothing: zero-width, bidi, soft hyphen, control.
const INVISIBLE = String.raw`[\p{Default_Ignorable_Code_Point}\p{Cc}]*`;

/** Match one tag character, in plain or fullwidth form. */
const letter = (char: string): string => {
  const wide = String.fromCodePoint((char.codePointAt(0) ?? 0) + 0xfe_e0);
  return `[${char}${wide}]`;
};

/**
 * The start of a prompt tag, opening or closing, however it is dressed up. A
 * model reads `</ Tag foo`, a missing `>` or a fullwidth bracket as the tag too,
 * so only the bracket, slashes and name have to match.
 */
const TAG_START = new RegExp(
  String.raw`[<\uFF1C\uFE64\u2039\u2329\u3008\u27E8](?<rest>[\s/\\\uFF0F\uFF3C\p{Default_Ignorable_Code_Point}\p{Cc}]*(?:${PROMPT_TAGS.map(
    (tag) => [...tag].map(letter).join(INVISIBLE)
  ).join("|")})(?![\p{L}\p{N}_]))`,
  "giu"
);

/** Escape the opening bracket of any prompt tag in member-supplied text. */
export const neutraliseTags = (content: string): string =>
  content.replaceAll(TAG_START, "&lt;$<rest>");

/** Wrap untrusted content in `<tag>`, with prompt tags neutralised inside it. */
export const fenced = (tag: PromptTag, content: string): string =>
  `<${tag}>\n${neutraliseTags(content)}\n</${tag}>`;

// Longer than any name WhatsApp lets someone set.
const MAX_NAME_CHARS = 60;

// Invisible characters, except the two that emoji are built with: a variation
// selector, and a joiner between two emoji.
const INVISIBLE_IN_NAME =
  /(?!\u200D|\uFE0F)\p{Default_Ignorable_Code_Point}|(?<!\p{Extended_Pictographic}|\p{Emoji_Modifier}|\uFE0F)\u200D|\u200D(?!\p{Extended_Pictographic})/gu;

/**
 * A display name as one plain line. Members choose their own WhatsApp names, and
 * a name is written into a trusted block as `sender_name: ...`, so it can't carry
 * line breaks, tags or hidden characters, or run on. Undefined when nothing
 * printable is left.
 */
export const plainName = (name: unknown): string | undefined => {
  if (typeof name !== "string") {
    return;
  }
  const line = name
    .replaceAll(INVISIBLE_IN_NAME, "")
    .replaceAll(/[<>\uFF1C\uFF1E\s\p{Cc}]+/gu, " ")
    .trim();
  return [...line].slice(0, MAX_NAME_CHARS).join("").trim() || undefined;
};

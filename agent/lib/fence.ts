/**
 * Fences around member-supplied text in a prompt: the tag marks where untrusted
 * data starts and stops, so the content must not be able to write the tag itself.
 */

/** Escape a fence's own tag wherever it appears in the content it will wrap. */
export const neutraliseFence = (tag: string, content: string): string =>
  content.replaceAll(
    // Any case and stray whitespace still reads as the tag to a model.
    new RegExp(`<\\s*(?<slash>/?)\\s*${tag}\\s*>`, "giu"),
    `&lt;$<slash>${tag}&gt;`
  );

/** Wrap untrusted content in `<tag>`, with that tag neutralised inside it. */
export const fenced = (tag: string, content: string): string =>
  `<${tag}>\n${neutraliseFence(tag, content)}\n</${tag}>`;

/**
 * A display name as one plain line. Members choose their own WhatsApp names, and
 * a name is written into a trusted block as `sender_name: ...`, so it can't carry
 * line breaks or tags. Undefined when nothing printable is left.
 */
export const plainName = (name: unknown): string | undefined =>
  typeof name === "string"
    ? name.replaceAll(/[<>\s\p{Cc}]+/gu, " ").trim() || undefined
    : undefined;

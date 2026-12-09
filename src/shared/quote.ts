/**
 * Conventional reply/forward quoting shared by the web composer and MCP tools.
 *
 * Replies follow the common client convention: an attribution line
 * ("On …, … wrote:") followed by the original text with RFC 3676 style `>`
 * prefixes, plus an HTML alternative that wraps the original in
 * `<blockquote type="cite">` inside a `gmail_quote` container so receiving
 * clients (Gmail, Apple Mail, Outlook, Thunderbird, Folio) can fold it.
 */
export interface ComposeQuote {
  kind: "reply" | "forward";
  /** Attribution (reply) or forwarded-message header lines. */
  header: string[];
  /** Original plain text, without `>` prefixes. */
  text: string;
  /** Sanitized original HTML fragment; empty when only text is available. */
  html: string;
}

/** Keep generated alternatives within the send API's per-part limit. */
export const MAX_BODY_LENGTH = 500_000;

const blockquoteOpen =
  '<blockquote type="cite" style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const normalizeNewlines = (text: string) => text.replace(/\r\n?/g, "\n");

/** Prefix every line with `>`; already quoted lines become `>>`. */
export function prefixQuoted(text: string): string {
  return normalizeNewlines(text)
    .replace(/\s+$/, "")
    .split("\n")
    .map((line) =>
      line.startsWith(">") ? `>${line}` : line ? `> ${line}` : ">",
    )
    .join("\n");
}

/** Convert plain text into simple HTML, turning `>` runs into nested quotes. */
export function textToHtml(text: string): string {
  let depth = 0;
  let html = "";
  for (const line of normalizeNewlines(text).split("\n")) {
    const marker = /^(?:> ?)+/.exec(line)?.[0] || "";
    const level = (marker.match(/>/g) || []).length;
    for (; depth < level; depth++) html += blockquoteOpen;
    for (; depth > level; depth--) html += "</blockquote>";
    const content = line.slice(marker.length);
    html += content ? `<div>${escapeHtml(content)}</div>` : "<div><br></div>";
  }
  for (; depth > 0; depth--) html += "</blockquote>";
  return `<div dir="auto" style="white-space:pre-wrap">${html}</div>`;
}

/** Plain-text form of a quote, as it is appended below the new text. */
export function quoteText(quote: ComposeQuote): string {
  const header = quote.header.join("\n");
  return quote.kind === "reply"
    ? `${header}\n${prefixQuoted(quote.text)}`
    : `${header}\n\n${normalizeNewlines(quote.text).replace(/\s+$/, "")}`;
}

/** HTML form of a quote; falls back to the text when no HTML is available. */
export function quoteHtml(quote: ComposeQuote, preferText = false): string {
  const body =
    !preferText && quote.html ? quote.html : textToHtml(quote.text || "");
  const header = `<div dir="auto" class="gmail_attr">${quote.header
    .map(escapeHtml)
    .join("<br>")}<br></div>`;
  return quote.kind === "reply"
    ? `<div class="gmail_quote folio_quote">${header}${blockquoteOpen.replace(
        "<blockquote ",
        '<blockquote class="gmail_quote" ',
      )}${body}</blockquote></div>`
    : `<div class="gmail_quote folio_quote">${header}<br>${body}</div>`;
}

/**
 * Build the outgoing text and HTML bodies. HTML is only added when there is
 * quoted content, so plain new messages stay plain text.
 */
export function composeBodies(
  text: string,
  quote?: ComposeQuote | null,
): { text: string; html?: string } {
  const own = normalizeNewlines(text).replace(/\s+$/, "");
  if (!quote) {
    return /^>/m.test(own)
      ? { text: own, html: textToHtml(own) }
      : { text: own };
  }
  const plain = [own, quoteText(quote)].filter(Boolean).join("\n\n");
  const lead = own ? `${textToHtml(own)}<br>` : "";
  let html = `${lead}${quoteHtml(quote)}`;
  // Very large newsletters can exceed the API limit; keep a readable fallback.
  if (html.length > MAX_BODY_LENGTH) html = `${lead}${quoteHtml(quote, true)}`;
  return html.length > MAX_BODY_LENGTH
    ? { text: plain }
    : { text: plain, html };
}

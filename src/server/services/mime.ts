import PostalMime, { type Address, type RawEmail } from "postal-mime";

export const parseEmail = (raw: RawEmail) =>
  PostalMime.parse(raw, {
    maxNestingDepth: 30,
    maxHeadersSize: 1048576,
    maxRfc822NestingDepth: 3,
  });

export const emailAddresses = (items?: Address[]): string[] =>
  items?.flatMap((a) =>
    a.group ? emailAddresses(a.group) : a.address ? [a.address] : [],
  ) || [];

const namedEntities: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi,
    (match, entity: string) => {
      const lower = entity.toLowerCase();
      if (lower in namedEntities) return namedEntities[lower];
      if (lower.startsWith("#")) {
        const code = lower.startsWith("#x")
          ? Number.parseInt(lower.slice(2), 16)
          : Number.parseInt(lower.slice(1), 10);
        if (
          Number.isInteger(code) &&
          code >= 0x20 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
        )
          return String.fromCodePoint(code);
        return code === 9 || code === 10 || code === 13 ? " " : "";
      }
      return match;
    },
  );
}

export function htmlToSnippet(html: string, maxLength = 220): string {
  const sample = html
    .slice(0, 200_000)
    .replace(
      /<(head|style|script|noscript|title|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      " ",
    )
    .replace(/<(style|script|noscript|title|template)\b[^>]*>[\s\S]*$/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]*>/g, " ");
  return decodeEntities(sample).replace(/\s+/g, " ").trim().slice(0, maxLength);
}

export function messageSnippet(
  text?: string | null,
  html?: string | null,
  maxLength = 220,
): string {
  const plain = (text || "").replace(/\s+/g, " ").trim();
  if (plain) return plain.slice(0, maxLength);
  return html ? htmlToSnippet(html, maxLength) : "";
}

export function formatFromAddress(
  displayName: string | null | undefined,
  email: string,
): string {
  const trimmed = (displayName || "").trim();
  if (!trimmed) return email;
  if (/^[\x20-\x7e]+$/.test(trimmed))
    return `${JSON.stringify(trimmed)} <${email}>`;
  const encoder = new TextEncoder();
  const words: string[] = [];
  let chunk: number[] = [];
  const flush = () => {
    if (!chunk.length) return;
    words.push(`=?UTF-8?B?${btoa(String.fromCharCode(...chunk))}?=`);
    chunk = [];
  };
  for (const character of trimmed) {
    const bytes = encoder.encode(character);
    if (chunk.length + bytes.length > 45) flush();
    chunk.push(...bytes);
  }
  flush();
  return `${words.join(" ")} <${email}>`;
}

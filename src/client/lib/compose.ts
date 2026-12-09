import type { MessageDetail } from "../../shared/types";
import { prefixQuoted, type ComposeQuote } from "../../shared/quote";

export type ComposeMode = "new" | "reply" | "replyAll" | "forward";

export function replyRecipients(message: MessageDetail): string[] {
  if (message.direction === "outbound") return message.to_addresses;
  return message.reply_to_addresses.length
    ? message.reply_to_addresses
    : [message.from_address];
}

function baseAddress(address: string): string {
  const at = address.lastIndexOf("@");
  if (at <= 0) return address;
  const local = address.slice(0, at);
  const plus = local.indexOf("+");
  return plus > 0 ? `${local.slice(0, plus)}${address.slice(at)}` : address;
}

export function replyAllRecipients(
  message: MessageDetail,
  ownAddresses: string[],
): { to: string[]; cc: string[] } {
  const owned = new Set(
    ownAddresses.map((address) => address.trim().toLowerCase()),
  );
  const seen = new Set(owned);
  const take = (addresses: string[]) =>
    addresses.filter((address) => {
      const normalized = address.trim().toLowerCase();
      if (
        !normalized ||
        seen.has(normalized) ||
        owned.has(baseAddress(normalized))
      )
        return false;
      seen.add(normalized);
      return true;
    });
  const to = take([...replyRecipients(message), ...message.to_addresses]);
  const cc = take(message.cc_addresses);
  // Sending requires a To recipient. After removing owned addresses, a sent
  // conversation may have only external Cc recipients left.
  if (!to.length && cc.length) to.push(cc.shift()!);
  return { to, cc };
}

/** Read a detached template; no email nodes or remote resources enter the page. */
export function htmlToPlainText(html: string): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  const content = template.content;
  content
    .querySelectorAll("script, style, head, title, noscript, iframe, object")
    .forEach((node) => node.remove());
  // Innermost first, so nested quotes become "> >" in the text alternative.
  Array.from(content.querySelectorAll("blockquote"))
    .reverse()
    .forEach((node) => {
      const inner = htmlToPlainText(node.innerHTML);
      node.replaceWith(
        content.ownerDocument.createTextNode(
          inner ? `\n${prefixQuoted(inner)}\n\n` : "",
        ),
      );
    });
  content.querySelectorAll("a[href]").forEach((link) => {
    const href = link.getAttribute("href") || "";
    if (/^(https?:|mailto:)/i.test(href) && link.textContent?.trim() !== href)
      link.append(` <${href}>`);
  });
  content.querySelectorAll("img").forEach((image) => {
    image.replaceWith(document.createTextNode(image.getAttribute("alt") || ""));
  });
  content.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
  content.querySelectorAll("td, th").forEach((node) => node.append("\t"));
  content
    .querySelectorAll(
      "p, div, section, article, blockquote, h1, h2, h3, h4, h5, h6, li, tr, pre, hr",
    )
    .forEach((node) => node.append("\n\n"));
  return Array.from(content.childNodes, (node) => node.textContent || "")
    .join("")
    .replace(/[\t ]+\n/g, "\n")
    .replace(/\n[\t ]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const removedQuoteSelectors =
  "script, style, link, meta, base, title, head, noscript, iframe, frame, frameset, object, embed, applet, input, button, select, textarea, template";

/**
 * Prepare an original HTML body for quoting in an outgoing message: keep its
 * formatting, but drop active content, page-level styles and `cid:` images
 * whose parts are not re-attached.
 */
export function quotableHtml(html: string): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  const content = template.content;
  const owner = content.ownerDocument;
  content
    .querySelectorAll(removedQuoteSelectors)
    .forEach((node) => node.remove());
  content
    .querySelectorAll("form")
    .forEach((form) => form.replaceWith(...Array.from(form.childNodes)));
  content.querySelectorAll("*").forEach((element) => {
    for (const { name, value } of Array.from(element.attributes)) {
      const lower = name.toLowerCase();
      if (
        lower.startsWith("on") ||
        (["href", "src", "xlink:href", "action", "formaction"].includes(
          lower,
        ) &&
          /^\s*(?:javascript|vbscript|data:text)/i.test(value))
      )
        element.removeAttribute(name);
    }
  });
  content.querySelectorAll("img").forEach((image) => {
    if (/^\s*cid:/i.test(image.getAttribute("src") || ""))
      image.replaceWith(owner.createTextNode(image.getAttribute("alt") || ""));
  });
  const holder = owner.createElement("div");
  holder.appendChild(content);
  return holder.textContent?.trim() || holder.querySelector("img")
    ? holder.innerHTML.trim()
    : "";
}

export interface QuoteLabels {
  /** Reply attribution, e.g. "On {time}, {name} wrote:". */
  wrote: (sender: string, date: string) => string;
  forwarded: string;
  from: string;
  date: string;
  to: string;
  cc: string;
  subject: string;
}

export function buildQuote(
  message: MessageDetail,
  kind: ComposeQuote["kind"],
  labels: QuoteLabels,
  formattedDate: string,
  extractHtml = htmlToPlainText,
  cleanHtml = quotableHtml,
): ComposeQuote {
  const text = message.body_text?.trim()
    ? message.body_text
    : message.body_html
      ? extractHtml(message.body_html)
      : "";
  const sender = message.from_name
    ? `${message.from_name} <${message.from_address}>`
    : message.from_address;
  const header =
    kind === "reply"
      ? [labels.wrote(sender, formattedDate)]
      : [
          `---------- ${labels.forwarded} ---------`,
          `${labels.from}: ${sender}`,
          `${labels.date}: ${formattedDate}`,
          `${labels.subject}: ${message.subject}`,
          `${labels.to}: ${message.to_addresses.join(", ")}`,
          ...(message.cc_addresses.length
            ? [`${labels.cc}: ${message.cc_addresses.join(", ")}`]
            : []),
        ];
  return {
    kind,
    header,
    text,
    html: message.body_html ? cleanHtml(message.body_html) : "",
  };
}

const messageIds = (value: string | null) =>
  value?.match(/<[^<>\s\u0000-\u001f\u007f]+>/g) || [];

/** Keep the thread root and the most recent IDs within the API/header budget. */
export function replyThreadHeaders(
  message: Pick<MessageDetail, "message_id" | "references_header">,
) {
  const limit = 998;
  const inReplyTo =
    messageIds(message.message_id).find((id) => id.length <= limit) || "";
  const ids = [
    ...new Set([
      ...messageIds(message.references_header).filter(
        (id) => id.length <= limit,
      ),
      ...(inReplyTo ? [inReplyTo] : []),
    ]),
  ];
  if (ids.join(" ").length <= limit)
    return { inReplyTo, references: ids.join(" ") };
  const root = ids[0];
  const recent: string[] = [];
  let length = root.length;
  for (let index = ids.length - 1; index > 0; index--) {
    const nextLength = length + 1 + ids[index].length;
    if (nextLength > limit) {
      // An unusually large ID can make root + latest impossible; keep the latest.
      if (!recent.length) return { inReplyTo, references: ids[index] };
      break;
    }
    recent.unshift(ids[index]);
    length = nextLength;
  }
  return { inReplyTo, references: [root, ...recent].join(" ") };
}

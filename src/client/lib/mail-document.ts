import type { Attachment } from "../../shared/types";

// Allow user-initiated links, while keeping the mail itself unable to run
// scripts, access the app's origin, submit forms, or load remote resources.
export const mailSandbox = "allow-popups allow-popups-to-escape-sandbox";

const inertSelectors =
  "base, meta, script, noscript, iframe, object, embed, template, animate, set";
const remoteUrlPattern = /^(?:https?:|\/\/)/i;
const cssRemoteUrlPattern = /url\(\s*['"]?\s*(?:https?:|\/\/)/i;
const safeInlineMimePattern =
  /^image\/(png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/i;
const safeInlineDataUrlPattern =
  /^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[A-Za-z0-9+/]+=*$/i;
const maxInlineImageBytes = 5 * 1024 * 1024;
const maxTotalInlineBytes = 10 * 1024 * 1024;

export interface MailDocumentOptions {
  allowRemoteImages?: boolean;
  inlineImages?: Record<string, string>;
  /** Fold quoted history behind a "•••" toggle with this accessible label. */
  quoteToggleLabel?: string;
}

export interface MailHtmlInspection {
  hasRemoteImages: boolean;
  contentIds: string[];
}

export function normalizeContentId(value: string): string {
  let id = value.trim().replace(/^cid:/i, "").trim();
  try {
    id = decodeURIComponent(id);
  } catch {
    // Keep original characters when percent-encoding is malformed.
  }
  return id
    .replace(/^<+|>+$/g, "")
    .trim()
    .toLowerCase();
}

function isRemoteSrcset(value: string): boolean {
  return value
    .split(",")
    .map((candidate) => candidate.trim().split(/\s+/)[0] || "")
    .some((url) => remoteUrlPattern.test(url));
}

function linkHref(value: string): string | null {
  const href = value.trim();
  if (href.startsWith("#")) return href;
  try {
    // Some senders omit the scheme; never resolve relative paths against Folio.
    const url = new URL(href.startsWith("//") ? `https:${href}` : href);
    return ["http:", "https:", "mailto:"].includes(url.protocol)
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function inspectMailHtml(html: string): MailHtmlInspection {
  if (!html) return { hasRemoteImages: false, contentIds: [] };
  const template = document.createElement("template");
  template.innerHTML = html;
  const content = template.content;
  content.querySelectorAll(inertSelectors).forEach((node) => node.remove());

  let hasRemoteImages = false;
  const cidSet = new Set<string>();

  const checkSource = (raw: string | null) => {
    const value = raw?.trim() || "";
    if (!value) return;
    if (/^cid:/i.test(value)) {
      const normalized = normalizeContentId(value);
      if (normalized) cidSet.add(normalized);
      return;
    }
    if (remoteUrlPattern.test(value)) hasRemoteImages = true;
  };

  content.querySelectorAll("img").forEach((img) => {
    checkSource(img.getAttribute("src"));
    const srcset = img.getAttribute("srcset");
    if (srcset && isRemoteSrcset(srcset)) hasRemoteImages = true;
  });
  content.querySelectorAll("source[srcset]").forEach((source) => {
    const srcset = source.getAttribute("srcset") || "";
    if (isRemoteSrcset(srcset)) hasRemoteImages = true;
  });
  content.querySelectorAll("image").forEach((image) => {
    checkSource(image.getAttribute("href") || image.getAttribute("xlink:href"));
  });
  content.querySelectorAll("[background]").forEach((element) => {
    checkSource(element.getAttribute("background"));
  });
  if (!hasRemoteImages) {
    content.querySelectorAll("[style]").forEach((element) => {
      if (cssRemoteUrlPattern.test(element.getAttribute("style") || ""))
        hasRemoteImages = true;
    });
  }
  if (!hasRemoteImages) {
    content.querySelectorAll("style").forEach((style) => {
      if (cssRemoteUrlPattern.test(style.textContent || ""))
        hasRemoteImages = true;
    });
  }

  return { hasRemoteImages, contentIds: [...cidSet] };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function loadInlineImages(
  attachments: Attachment[],
  contentIds: string[],
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Record<string, string>> {
  if (!attachments.length || !contentIds.length) return {};
  const needed = new Set(contentIds.map(normalizeContentId).filter(Boolean));
  if (!needed.size) return {};

  const result: Record<string, string> = {};
  let totalBytes = 0;

  for (const attachment of attachments) {
    if (signal?.aborted) break;
    if (!attachment.content_id) continue;
    const cid = normalizeContentId(attachment.content_id);
    if (!cid || !needed.has(cid) || cid in result) continue;
    const mime = attachment.content_type.split(";")[0].trim().toLowerCase();
    if (!safeInlineMimePattern.test(mime)) continue;
    if (
      attachment.size > maxInlineImageBytes ||
      totalBytes + attachment.size > maxTotalInlineBytes
    )
      continue;
    try {
      const response = await fetcher(
        `/api/v1/messages/attachments/${attachment.id}`,
        { credentials: "same-origin", signal },
      );
      if (!response.ok || signal?.aborted) continue;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (
        bytes.byteLength > maxInlineImageBytes ||
        totalBytes + bytes.byteLength > maxTotalInlineBytes
      )
        continue;
      totalBytes += bytes.byteLength;
      result[cid] = `data:${mime};base64,${bytesToBase64(bytes)}`;
    } catch {
      if (signal?.aborted) break;
    }
  }
  return result;
}

export function mailDocument(
  html: string,
  options: MailDocumentOptions = {},
): string {
  // Template contents are inert, including remote images, while being edited.
  const template = document.createElement("template");
  template.innerHTML = html;
  const content = template.content;
  content.querySelectorAll(inertSelectors).forEach((node) => node.remove());

  const inlineImages = options.inlineImages || {};
  const resolveCid = (raw: string | null): string | null => {
    const value = raw?.trim() || "";
    if (!/^cid:/i.test(value)) return null;
    const dataUrl = inlineImages[normalizeContentId(value)];
    return dataUrl && safeInlineDataUrlPattern.test(dataUrl) ? dataUrl : null;
  };

  content.querySelectorAll("img").forEach((img) => {
    const resolved = resolveCid(img.getAttribute("src"));
    if (resolved) img.setAttribute("src", resolved);
    img.setAttribute("referrerpolicy", "no-referrer");
  });
  content.querySelectorAll("image").forEach((image) => {
    const resolved = resolveCid(
      image.getAttribute("href") || image.getAttribute("xlink:href"),
    );
    if (resolved) {
      image.removeAttribute("xlink:href");
      image.setAttribute("href", resolved);
    }
  });
  content.querySelectorAll("[background]").forEach((element) => {
    const resolved = resolveCid(element.getAttribute("background"));
    if (resolved) element.setAttribute("background", resolved);
  });

  content.querySelectorAll("a, area").forEach((link) => {
    const href = linkHref(
      link.getAttribute("href") || link.getAttribute("xlink:href") || "",
    );
    for (const attribute of [
      "href",
      "xlink:href",
      "target",
      "download",
      "ping",
      "attributionsrc",
    ])
      link.removeAttribute(attribute);
    link.setAttribute("rel", "noopener noreferrer");
    link.setAttribute("referrerpolicy", "no-referrer");
    if (href) {
      // A srcdoc's base URL is the app URL: keep fragment jumps in the mail.
      link.setAttribute(
        "href",
        href.startsWith("#") ? `about:srcdoc${href}` : href,
      );
      if (!href.startsWith("#")) link.setAttribute("target", "_blank");
    }
  });
  // Serialize in the template's inert owner document, without adopting mail
  // images into the live application document.
  if (options.quoteToggleLabel)
    collapseQuotedHtml(content, options.quoteToggleLabel);
  const body = content.ownerDocument.createElement("div");
  body.appendChild(content);
  const imgSrc = options.allowRemoteImages ? "data: https: http:" : "data:";
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'"><style>body{margin:0;padding:20px 24px;overflow-wrap:anywhere;font:14px/1.6 sans-serif}img{max-width:100%}${quoteToggleStyle}</style></head><body>${body.innerHTML}</body></html>`;
}

// `<details>` toggles natively, so folding works without allowing scripts.
const quoteToggleStyle =
  "details.folio-quote{margin:8px 0}details.folio-quote>summary{display:inline-block;list-style:none;cursor:pointer;padding:0 8px;border-radius:9999px;background:#e8eaed;color:#5f6368;font:bold 12px/16px sans-serif;letter-spacing:1px;user-select:none}details.folio-quote>summary::-webkit-details-marker{display:none}details.folio-quote>summary:hover{background:#dadce0}details.folio-quote[open]>summary{margin-bottom:8px}";

// Quote containers written by common clients (Gmail, Apple Mail,
// Thunderbird, Yahoo, Outlook) and by Folio itself.
const quoteSelector =
  ".gmail_quote, .gmail_quote_container, .yahoo_quoted, blockquote[type=cite], .moz-cite-prefix, #divRplyFwdMsg, #appendonsend";
// Outlook marks the start of the original and quotes everything after it.
const tailQuoteSelector = "#divRplyFwdMsg, #appendonsend";
const forwardPattern =
  /^\s*(?:-{2,}\s*(?:forwarded message|转发的邮件|已转发邮件|原始邮件已转发)|begin forwarded message)/i;
const attributionPattern = /(?:wrote|写道)\s*[:：]?\s*$/i;
const outlookHeaderPattern = /^\s*(?:from|发件人)\s*[:：]/i;

function meaningful(node: Node): boolean {
  if (node.nodeType === 3) return !!node.textContent?.trim();
  if (node.nodeType !== 1) return false;
  const element = node as Element;
  if (["STYLE", "TITLE"].includes(element.nodeName.toUpperCase())) return false;
  return (
    !!element.textContent?.trim() ||
    element.nodeName.toUpperCase() === "IMG" ||
    !!element.querySelector("img")
  );
}

function hasContentBefore(node: Node, root: Node): boolean {
  for (let current: Node | null = node; current && current !== root;) {
    for (let sibling = current.previousSibling; sibling;) {
      if (meaningful(sibling)) return true;
      sibling = sibling.previousSibling;
    }
    current = current.parentNode;
  }
  return false;
}

/** Climb while the parent has no meaningful content outside the node. */
function outermost(node: Node, root: Node): Node {
  let current = node;
  while (current.parentNode && current.parentNode !== root) {
    const parent: Node = current.parentNode;
    if (
      Array.from(parent.childNodes).some(
        (child) => child !== current && meaningful(child),
      )
    )
      break;
    current = parent;
  }
  return current;
}

function outlookHeaders(root: DocumentFragment): Element[] {
  // Outlook desktop: a top-bordered block starting with "From:".
  return Array.from(root.querySelectorAll("div[style], p[style]")).filter(
    (element) =>
      /border-top:\s*solid/i.test(element.getAttribute("style") || "") &&
      outlookHeaderPattern.test(element.textContent || ""),
  );
}

/** Fold the first quoted history after the new content into `<details>`. */
function collapseQuotedHtml(root: DocumentFragment, label: string) {
  const outlook = outlookHeaders(root);
  const candidates = Array.from(root.querySelectorAll("*")).filter(
    (element) => element.matches(quoteSelector) || outlook.includes(element),
  );
  for (const candidate of candidates) {
    const tail =
      candidate.matches(tailQuoteSelector) || outlook.includes(candidate);
    let start = outermost(candidate, root);
    const nodes: Node[] = [];
    if (tail) {
      const previous = start.previousSibling;
      if (previous?.nodeName.toUpperCase() === "HR") start = previous;
      for (let node: Node | null = start; node; node = node.nextSibling)
        nodes.push(node);
    } else {
      // Include an attribution line ("On …, … wrote:") placed just before.
      let previous = start.previousSibling;
      while (previous && !meaningful(previous))
        previous = previous.previousSibling;
      if (
        previous &&
        attributionPattern.test(previous.textContent || "") &&
        (previous.textContent || "").length < 300
      )
        start = previous;
      for (let node: Node | null = start; node; node = node.nextSibling) {
        nodes.push(node);
        if (node === outermost(candidate, root)) break;
      }
      // Following quote blocks (Apple Mail splits attribution and body).
      for (
        let node = nodes[nodes.length - 1].nextSibling;
        node &&
        (!meaningful(node) ||
          (node.nodeType === 1 &&
            ((node as Element).matches(quoteSelector) ||
              !!(node as Element).querySelector(quoteSelector))));
        node = node.nextSibling
      )
        nodes.push(node);
      while (nodes.length > 1 && !meaningful(nodes[nodes.length - 1]))
        nodes.pop();
    }
    const text = nodes.map((node) => node.textContent || "").join("");
    if (
      forwardPattern.test(text) ||
      !nodes.some(meaningful) ||
      !hasContentBefore(start, root)
    )
      continue;
    const owner = root.ownerDocument;
    const details = owner.createElement("details");
    details.setAttribute("class", "folio-quote");
    const summary = owner.createElement("summary");
    summary.setAttribute("title", label);
    summary.setAttribute("aria-label", label);
    summary.textContent = "•••";
    const container = owner.createElement("div");
    details.appendChild(summary);
    details.appendChild(container);
    start.parentNode!.insertBefore(details, start);
    for (const node of nodes) container.appendChild(node);
    return;
  }
}

const replySeparatorPattern =
  /^\s*-{2,}\s*(?:original message|原始邮件|原邮件)\s*-{2,}\s*$/i;
const outlookRulePattern = /^\s*_{10,}\s*$/;
const wroteOnlyPattern = /^\s*(?:wrote|写道)\s*[:：]\s*$/i;

/**
 * Split a plain-text body into the new content and the quoted history after
 * it, using reply separators or a trailing `>` block with its attribution.
 */
export function splitQuotedText(
  text: string,
): { body: string; quote: string } | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let start = lines.findIndex(
    (line, index) =>
      replySeparatorPattern.test(line) ||
      (outlookRulePattern.test(line) &&
        outlookHeaderPattern.test(
          lines.slice(index + 1).find((next) => next.trim()) || "",
        )),
  );
  if (start < 0) {
    let end = lines.length - 1;
    while (end >= 0 && !lines[end].trim()) end--;
    let index = end;
    while (index >= 0 && (/^\s*>/.test(lines[index]) || !lines[index].trim()))
      index--;
    if (index < end) {
      start = index + 1;
      while (start <= end && !lines[start].trim()) start++;
      if (index >= 0 && attributionPattern.test(lines[index])) {
        start = index;
        // Long attributions wrap: "On …, Name <\naddr> wrote:".
        if (
          index > 0 &&
          lines[index - 1].trim() &&
          (wroteOnlyPattern.test(lines[index]) ||
            /^\s*(?:on\s|在)/i.test(lines[index - 1])) &&
          !/^\s*(?:on\s|在)/i.test(lines[index])
        )
          start = index - 1;
      }
    }
  }
  if (start <= 0) return null;
  const body = lines.slice(0, start).join("\n").replace(/\s+$/, "");
  if (!body.trim()) return null;
  return { body, quote: lines.slice(start).join("\n").replace(/\s+$/, "") };
}

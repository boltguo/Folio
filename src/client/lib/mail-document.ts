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
  const body = content.ownerDocument.createElement("div");
  body.appendChild(content);
  const imgSrc = options.allowRemoteImages ? "data: https: http:" : "data:";
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'"><style>body{margin:0;padding:20px 24px;overflow-wrap:anywhere;font:14px/1.6 sans-serif}img{max-width:100%}</style></head><body>${body.innerHTML}</body></html>`;
}

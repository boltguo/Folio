import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import {
  inspectMailHtml,
  loadInlineImages,
  mailDocument,
  mailSandbox,
  normalizeContentId,
  splitQuotedText,
  type MailDocumentOptions,
} from "../src/client/lib/mail-document";

beforeEach(() => {
  vi.stubGlobal("document", parseHTML("<html><body></body></html>").document);
});
afterEach(() => vi.unstubAllGlobals());

const render = (html: string, options?: MailDocumentOptions) =>
  parseHTML(mailDocument(html, options)).document;

describe("email links", () => {
  it("opens verification and invoice links outside the reader without an opener or referrer", () => {
    const document = render(`
      <a id="verify" href="https://account.example/verify?a=1&amp;b=2" target="_blank">Verify</a>
      <a id="invoice" href="https://billing.example/invoice" target="_top" ping="https://tracking.example/ping" download>Invoice</a>
      <a id="plain" href="http://example.net">Website</a>
      <area id="image-map" href="//example.net/map">
      <a id="contact" href="mailto:hello@example.net?subject=Hello">Contact</a>
    `);
    for (const id of ["verify", "invoice", "plain", "image-map", "contact"]) {
      const link = document.getElementById(id)!;
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
      expect(link.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(link.hasAttribute("ping")).toBe(false);
      expect(link.hasAttribute("download")).toBe(false);
    }
    expect(document.getElementById("verify")!.getAttribute("href")).toBe(
      "https://account.example/verify?a=1&b=2",
    );
    expect(document.getElementById("image-map")!.getAttribute("href")).toBe(
      "https://example.net/map",
    );
  });

  it.each([
    "javascript:alert(1)",
    "java&#x09;script:alert(1)",
    "data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;",
    "file:///etc/passwd",
    "/api/v1/auth/logout",
    "relative/path",
  ])("keeps unsafe or relative links inert: %s", (href) => {
    const link = render(
      `<a href="${href}" target="_blank">Read more</a>`,
    ).querySelector("a")!;
    expect(link.textContent).toBe("Read more");
    expect(link.hasAttribute("href")).toBe(false);
    expect(link.hasAttribute("target")).toBe(false);
  });

  it("preserves in-message anchors and normalizes SVG links too", () => {
    const document =
      render(`<a id="jump" href="#details" target="_top">Details</a>
      <div id="details">Details here</div>
      <svg><a xlink:href="https://example.net/svg"><text>Open</text>
      <set attributeName="href" to="javascript:alert(1)"></set></a></svg>`);
    expect(document.getElementById("jump")!.getAttribute("href")).toBe(
      "about:srcdoc#details",
    );
    expect(document.getElementById("jump")!.hasAttribute("target")).toBe(false);
    const svgLink = document.querySelector("svg a")!;
    expect(svgLink.getAttribute("href")).toBe("https://example.net/svg");
    expect(svgLink.hasAttribute("xlink:href")).toBe(false);
    expect(document.querySelector("set")).toBeNull();
  });

  it("keeps script and remote-resource restrictions when allowing links", () => {
    const document =
      render(`<html><head><base href="https://attacker.example/" target="_top">
      <meta http-equiv="refresh" content="0;url=https://attacker.example/"></head><body>
      <p>Message body</p><script>window.open('https://attacker.example/')</script>
      <img src="https://tracking.example/pixel"><iframe src="https://attacker.example/"></iframe>
      <div><template shadowrootmode="open"><a href="javascript:alert(1)" target="_blank">Hidden link</a></template></div>
      </body></html>`);
    expect(document.querySelector("p")!.textContent).toBe("Message body");
    expect(document.querySelector("base, script, iframe, template")).toBeNull();
    const policy = document
      .querySelector('meta[http-equiv="Content-Security-Policy"]')!
      .getAttribute("content")!;
    expect(document.querySelectorAll("meta")).toHaveLength(1);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("img-src data:");
    expect(policy).not.toContain("https:");
    expect(policy).toContain("form-action 'none'");
    expect(mailSandbox.split(" ")).toEqual([
      "allow-popups",
      "allow-popups-to-escape-sandbox",
    ]);
  });
});

describe("email images", () => {
  it("detects remote images and cid references without flagging data-only HTML", () => {
    expect(
      inspectMailHtml('<p>Hello</p><img src="data:image/png;base64,AA==">'),
    ).toEqual({ hasRemoteImages: false, contentIds: [] });

    expect(
      inspectMailHtml(
        '<img src="https://cdn.example/logo.png"><img src="CID:Logo%201@example.net">',
      ),
    ).toEqual({
      hasRemoteImages: true,
      contentIds: ["logo 1@example.net"],
    });

    expect(
      inspectMailHtml(
        '<div style="background-image:url(https://cdn.example/bg.png)">Hi</div>',
      ).hasRemoteImages,
    ).toBe(true);
  });

  it("allows remote images only when explicitly enabled while keeping scripts and forms blocked", () => {
    const document = render(
      '<img src="https://cdn.example/qr.png"><script>alert(1)</script>',
      { allowRemoteImages: true },
    );
    const policy = document
      .querySelector('meta[http-equiv="Content-Security-Policy"]')!
      .getAttribute("content")!;
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("img-src data: https: http:");
    expect(policy).toContain("form-action 'none'");
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("img")!.getAttribute("referrerpolicy")).toBe(
      "no-referrer",
    );
  });

  it("substitutes resolved cid inline images and ignores unsafe non-image data URLs", () => {
    expect(normalizeContentId("<Logo@Example.COM>")).toBe("logo@example.com");
    const safeDataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const document = render(
      '<img id="ok" src="cid:Logo@Example.COM"><img id="bad" src="cid:evil@example.com">',
      {
        inlineImages: {
          "logo@example.com": safeDataUrl,
          "evil@example.com": "data:text/html;base64,PHNjcmlwdD4=",
        },
      },
    );
    expect(document.getElementById("ok")!.getAttribute("src")).toBe(
      safeDataUrl,
    );
    expect(document.getElementById("bad")!.getAttribute("src")).toBe(
      "cid:evil@example.com",
    );
  });

  it("fetches only referenced safe inline image attachments within size limits", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        }),
    );
    const loaded = await loadInlineImages(
      [
        {
          id: "att-1",
          filename: "qr.png",
          content_type: "image/png",
          size: 4,
          content_id: "<qr@example.net>",
        },
        {
          id: "att-2",
          filename: "unreferenced.png",
          content_type: "image/png",
          size: 4,
          content_id: "<other@example.net>",
        },
        {
          id: "att-3",
          filename: "script.html",
          content_type: "text/html",
          size: 4,
          content_id: "<html@example.net>",
        },
        {
          id: "att-4",
          filename: "huge.png",
          content_type: "image/png",
          size: 6 * 1024 * 1024,
          content_id: "<huge@example.net>",
        },
      ],
      ["qr@example.net", "html@example.net", "huge@example.net"],
      undefined,
      fetcher,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      "/api/v1/messages/attachments/att-1",
      expect.objectContaining({ credentials: "same-origin" }),
    );
    expect(loaded).toEqual({
      "qr@example.net": "data:image/png;base64,iVBORw==",
    });
  });
});

describe("quoted history", () => {
  const label = "Show or hide quoted text";
  const folded = (html: string) => render(html, { quoteToggleLabel: label });

  it("folds a Gmail quote after the new content into a script-free toggle", () => {
    const document = folded(
      '<div dir="ltr">Sounds good</div><br><div class="gmail_quote"><div class="gmail_attr">On Mon, A wrote:<br></div><blockquote class="gmail_quote">Earlier</blockquote></div>',
    );
    const details = document.querySelector("details.folio-quote")!;
    expect(details).toBeTruthy();
    expect(details.hasAttribute("open")).toBe(false);
    expect(details.querySelector("summary")!.getAttribute("aria-label")).toBe(
      label,
    );
    expect(details.textContent).toContain("On Mon, A wrote:");
    expect(details.textContent).toContain("Earlier");
    expect(details.textContent).not.toContain("Sounds good");
    expect(document.querySelector("script")).toBeNull();
  });
  it("includes the Apple Mail / Thunderbird attribution before a cite blockquote", () => {
    const document = folded(
      '<div>Thanks</div><div class="moz-cite-prefix">On 12/8/26, B wrote:</div><blockquote type="cite">Old</blockquote>',
    );
    const details = document.querySelector("details.folio-quote")!;
    expect(details.textContent).toContain("B wrote:");
    expect(details.textContent).toContain("Old");
    const appleDocument = folded(
      '<div>Reply</div><div>On Dec 8, C wrote:</div><blockquote type="cite"><div>Older</div></blockquote>',
    );
    expect(
      appleDocument.querySelector("details.folio-quote")!.textContent,
    ).toContain("C wrote:");
  });
  it("folds everything from Outlook's reply header to the end", () => {
    const document = folded(
      '<div>New</div><div id="appendonsend"></div><hr><div id="divRplyFwdMsg"><b>From:</b> D</div><div>Original body</div>',
    );
    const details = document.querySelector("details.folio-quote")!;
    expect(details.querySelector("hr")).toBeTruthy();
    expect(details.textContent).toContain("Original body");
    expect(document.body.textContent).toContain("New");
    expect(details.textContent).not.toContain("New");
  });
  it("leaves forwards, quote-only mail and disabled rendering untouched", () => {
    expect(
      folded(
        '<div>FYI</div><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From: E</div><div>Forwarded body</div></div>',
      ).querySelector("details"),
    ).toBeNull();
    expect(
      folded('<blockquote type="cite">Only a quote</blockquote>').querySelector(
        "details",
      ),
    ).toBeNull();
    expect(
      render(
        '<div>New</div><blockquote type="cite">Old</blockquote>',
      ).querySelector("details"),
    ).toBeNull();
  });
});

describe("plain-text quoted history", () => {
  it("splits a trailing > block with its attribution", () => {
    expect(
      splitQuotedText(
        "Sounds good.\n\nOn Mon, Dec 8, 2026 at 7:00 PM Alice <\nalice@example.net> wrote:\n> Hi\n>\n>> older\n",
      ),
    ).toEqual({
      body: "Sounds good.",
      quote:
        "On Mon, Dec 8, 2026 at 7:00 PM Alice <\nalice@example.net> wrote:\n> Hi\n>\n>> older",
    });
    expect(
      splitQuotedText("好的\n\nAlice 于 2026年12月8日 写道：\n> 你好")?.quote,
    ).toBe("Alice 于 2026年12月8日 写道：\n> 你好");
  });
  it("recognizes legacy Folio and Outlook separators", () => {
    expect(
      splitQuotedText("Reply\n\n--- 原邮件 ---\nFrom: A\n\nBody")?.body,
    ).toBe("Reply");
    expect(
      splitQuotedText(
        "Reply\n\n________________________________\nFrom: A\nSent: Today\n\nBody",
      )?.quote.startsWith("____"),
    ).toBe(true);
  });
  it("does not fold inline replies, forwards or quote-only text", () => {
    expect(
      splitQuotedText("> question\nanswer\n> question 2\nanswer 2"),
    ).toBeNull();
    expect(
      splitQuotedText("FYI\n\n---------- Forwarded message ---------\nBody"),
    ).toBeNull();
    expect(splitQuotedText("> only quoted")).toBeNull();
    expect(splitQuotedText("Just text")).toBeNull();
  });
});

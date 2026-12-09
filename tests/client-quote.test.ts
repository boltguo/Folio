import { describe, expect, it } from "vitest";
import {
  composeBodies,
  prefixQuoted,
  quoteHtml,
  quoteText,
  textToHtml,
  type ComposeQuote,
} from "../src/shared/quote";

const reply: ComposeQuote = {
  kind: "reply",
  header: ["On Dec 8, 2026, Alice <alice@example.net> wrote:"],
  text: "Hi Bob,\n\nSee you soon.\n\n> Earlier question\n",
  html: "<p>Hi Bob,</p><p>See you soon.</p>",
};

describe("conventional quoting", () => {
  it("prefixes every line, nesting existing quotes instead of re-flattening them", () => {
    expect(prefixQuoted("a\n\n> b\r\nc  \n")).toBe("> a\n>\n>> b\n> c");
  });
  it("puts the attribution above a > quote and the new text on top", () => {
    expect(quoteText(reply)).toBe(
      "On Dec 8, 2026, Alice <alice@example.net> wrote:\n> Hi Bob,\n>\n> See you soon.\n>\n>> Earlier question",
    );
    const bodies = composeBodies("Thanks!\n", reply);
    expect(bodies.text.startsWith("Thanks!\n\nOn Dec 8, 2026")).toBe(true);
    expect(bodies.html).toContain("<div>Thanks!</div>");
    expect(bodies.html).toContain('class="gmail_quote folio_quote"');
    expect(bodies.html).toContain(
      '<blockquote class="gmail_quote" type="cite"',
    );
    expect(bodies.html).toContain("<p>Hi Bob,</p>");
    expect(bodies.html!.indexOf("Thanks!")).toBeLessThan(
      bodies.html!.indexOf("gmail_quote"),
    );
  });
  it("escapes text and converts > runs into nested blockquotes", () => {
    const html = textToHtml("<b>&</b>\n> one\n> > two\nback");
    expect(html).toContain("<div>&lt;b&gt;&amp;&lt;/b&gt;</div>");
    expect(html.match(/<blockquote/g)).toHaveLength(2);
    expect(html.indexOf("two")).toBeLessThan(html.lastIndexOf("</blockquote>"));
    expect(html).toMatch(/<\/blockquote><div>back<\/div>/);
  });
  it("forwards without > prefixes and keeps the forwarded header escaped", () => {
    const forward: ComposeQuote = {
      kind: "forward",
      header: ["---------- Forwarded message ---------", "From: A <a@x>"],
      text: "Body",
      html: "",
    };
    expect(quoteText(forward)).toBe(
      "---------- Forwarded message ---------\nFrom: A <a@x>\n\nBody",
    );
    expect(quoteHtml(forward)).toContain("From: A &lt;a@x&gt;");
    expect(quoteHtml(forward)).not.toContain("<blockquote");
  });
  it("keeps plain new messages plain text and falls back when the HTML is too large", () => {
    expect(composeBodies("Hello\n")).toEqual({ text: "Hello" });
    expect(composeBodies("Hi\n> quoted").html).toContain("<blockquote");
    const huge = composeBodies("Hi", {
      ...reply,
      html: `<p>${"x".repeat(600_000)}</p>`,
    });
    expect(huge.html).toBeDefined();
    expect(huge.html).not.toContain("xxxxxxxxxx");
    expect(huge.html).toContain("Hi Bob,");
  });
  it("allows sending only the quote", () => {
    expect(composeBodies("", reply).text.startsWith("On Dec 8")).toBe(true);
  });
});

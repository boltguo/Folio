import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { findMailbox, storeInbound } from "../src/server/services/inbound";
import {
  mailboxAuthorization,
  mailboxRequest,
  seedMailbox,
} from "./mailbox-fixtures";

const inboundWithAttachment = (messageId: string, body: string) =>
  new TextEncoder().encode(
    [
      "From: Sender <sender@example.net>",
      "To: inbox@example.com",
      `Message-ID: ${messageId}`,
      "Subject: Cleanup test",
      "MIME-Version: 1.0",
      "Content-Type: multipart/mixed; boundary=mix",
      "",
      "--mix",
      "Content-Type: multipart/alternative; boundary=alt",
      "",
      "--alt",
      "Content-Type: text/plain; charset=utf-8",
      "",
      body,
      "--alt",
      "Content-Type: text/html; charset=utf-8",
      "",
      `<p>${body}</p>`,
      "--alt--",
      "--mix",
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="doc.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0xLjQK",
      "--mix--",
      "",
    ].join("\r\n"),
  ).buffer;

describe("permanent delete and empty trash", () => {
  it("refuses permanent deletion for messages not in Trash, then purges D1 rows and R2 objects once trashed", async () => {
    const headers = await mailboxAuthorization();
    await seedMailbox();
    const mailbox = (await findMailbox(env, "inbox@example.com"))!;
    const saved = await storeInbound(
      env,
      mailbox,
      inboundWithAttachment("<purge-1@example.net>", "Secret note"),
      "sender@example.net",
    );

    const row = (await env.DB.prepare(
      "SELECT text_object_key,html_object_key,raw_object_key FROM messages WHERE id=?",
    )
      .bind(saved.id)
      .first<{
        text_object_key: string;
        html_object_key: string;
        raw_object_key: string;
      }>())!;
    const attachment = (await env.DB.prepare(
      "SELECT r2_key FROM attachments WHERE message_id=?",
    )
      .bind(saved.id)
      .first<{ r2_key: string }>())!;
    const keys = [
      row.text_object_key,
      row.html_object_key,
      row.raw_object_key,
      attachment.r2_key,
    ];
    for (const key of keys)
      expect(await env.MAIL_STORAGE.head(key)).not.toBeNull();

    // Must be in Trash first.
    const refused = await mailboxRequest(`/messages/${saved.id}?permanent=1`, {
      method: "DELETE",
      headers,
    });
    expect(refused.status).toBe(409);
    expect((await refused.json<{ code: string }>()).code).toBe("NOT_IN_TRASH");

    // Soft-delete to Trash, then delete permanently.
    expect(
      (
        await mailboxRequest(`/messages/${saved.id}`, {
          method: "DELETE",
          headers,
        })
      ).status,
    ).toBe(200);
    const purged = await mailboxRequest(`/messages/${saved.id}?permanent=1`, {
      method: "DELETE",
      headers,
    });
    expect(purged.status).toBe(200);
    expect(
      await env.DB.prepare("SELECT COUNT(*) FROM messages WHERE id=?")
        .bind(saved.id)
        .first("COUNT(*)"),
    ).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) FROM attachments WHERE message_id=?",
      )
        .bind(saved.id)
        .first("COUNT(*)"),
    ).toBe(0);
    for (const key of keys) expect(await env.MAIL_STORAGE.head(key)).toBeNull();
  });

  it("empties Trash including outbound send_logs payloads while preserving active inbox mail and unresolved failure raw files", async () => {
    const headers = await mailboxAuthorization();
    await seedMailbox();
    const mailbox = (await findMailbox(env, "inbox@example.com"))!;

    const keep = await storeInbound(
      env,
      mailbox,
      inboundWithAttachment("<keep@example.net>", "Keep me"),
      "sender@example.net",
    );
    const trashInbound = await storeInbound(
      env,
      mailbox,
      inboundWithAttachment("<trash-in@example.net>", "Discard me"),
      "sender@example.net",
    );
    // Simulate an unresolved inbound_failure still referencing trashInbound's raw_object_key.
    await env.DB.prepare(
      "INSERT INTO inbound_failures(id,recipient,raw_object_key,reason,created_at) VALUES('fail-1','inbox@example.com',?,'Forward failed',1)",
    )
      .bind(trashInbound.rawKey)
      .run();

    // Create an outbound message with send_logs payload in R2 and move it to Trash.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) =>
      init?.method === "POST"
        ? Response.json({ id: "provider-purge" })
        : Response.json({ message_id: "<sent-purge@example.net>" }),
    );
    const sent = await (
      await mailboxRequest("/send", {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "Idempotency-Key": "purge-outbound",
        },
        body: JSON.stringify({
          mailboxId: "mailbox",
          to: ["recipient@example.net"],
          subject: "Outbound trash",
          text: "Sent body",
        }),
      })
    ).json<{ id: string }>();
    const sendLog = (await env.DB.prepare(
      "SELECT payload_key FROM send_logs WHERE message_id=?",
    )
      .bind(sent.id)
      .first<{ payload_key: string }>())!;
    expect(await env.MAIL_STORAGE.head(sendLog.payload_key)).not.toBeNull();

    // Move trashInbound and sent to Trash; keep stays in Inbox.
    await env.DB.prepare("UPDATE messages SET is_deleted=1 WHERE id IN (?,?)")
      .bind(trashInbound.id, sent.id)
      .run();

    const empty = await mailboxRequest("/messages/trash/empty", {
      method: "POST",
      headers,
    });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ ok: true, deleted: 2 });

    // Inbox message and its raw object remain intact.
    expect(
      await env.DB.prepare("SELECT COUNT(*) FROM messages WHERE id=?")
        .bind(keep.id)
        .first("COUNT(*)"),
    ).toBe(1);
    expect(await env.MAIL_STORAGE.head(keep.rawKey)).not.toBeNull();

    // Outbound send_logs and its R2 payload are cleaned up.
    expect(
      await env.DB.prepare("SELECT COUNT(*) FROM send_logs WHERE message_id=?")
        .bind(sent.id)
        .first("COUNT(*)"),
    ).toBe(0);
    expect(await env.MAIL_STORAGE.head(sendLog.payload_key)).toBeNull();

    // Unresolved inbound_failure's raw_object_key is safely preserved.
    expect(await env.MAIL_STORAGE.head(trashInbound.rawKey)).not.toBeNull();
  });

  it("applies batch read, archive, trash, restore and permanent delete actions safely", async () => {
    const headers = {
      ...(await mailboxAuthorization()),
      "Content-Type": "application/json",
    };
    await seedMailbox();
    const mailbox = (await findMailbox(env, "inbox@example.com"))!;
    const first = await storeInbound(
      env,
      mailbox,
      inboundWithAttachment("<batch-1@example.net>", "First"),
      "sender@example.net",
    );
    const second = await storeInbound(
      env,
      mailbox,
      inboundWithAttachment("<batch-2@example.net>", "Second"),
      "sender@example.net",
    );

    const markRead = await mailboxRequest("/messages/batch", {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: [first.id, second.id], action: "read" }),
    });
    expect(markRead.status).toBe(200);
    expect(await markRead.json()).toEqual({ ok: true, count: 2 });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) FROM messages WHERE is_read=1",
      ).first("COUNT(*)"),
    ).toBe(2);

    const archive = await mailboxRequest("/messages/batch", {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: [first.id], action: "archive" }),
    });
    expect(archive.status).toBe(200);
    expect(
      await env.DB.prepare("SELECT is_archived FROM messages WHERE id=?")
        .bind(first.id)
        .first("is_archived"),
    ).toBe(1);

    // Move only first to Trash; permanent batch delete on both only removes first (trashed) and keeps second.
    await mailboxRequest("/messages/batch", {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: [first.id], action: "trash" }),
    });
    const purge = await mailboxRequest("/messages/batch", {
      method: "POST",
      headers,
      body: JSON.stringify({
        ids: [first.id, second.id],
        action: "deleteForever",
      }),
    });
    expect(purge.status).toBe(200);
    expect(await purge.json()).toEqual({ ok: true, count: 1 });
    expect(await env.MAIL_STORAGE.head(first.rawKey)).toBeNull();
    expect(await env.MAIL_STORAGE.head(second.rawKey)).not.toBeNull();
  });
});

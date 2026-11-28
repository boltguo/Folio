import { Hono } from "hono";
import { z } from "zod";
import type { Env, Variables } from "../types";
import type {
  Attachment,
  MailMessage,
  MessageDetail,
  RecipientDelivery,
} from "../../shared/types";
import { now, parseList, safeFilename } from "../lib";
import { emailAddresses, parseEmail } from "../services/mime";

type MessageRow = Omit<MailMessage, "to_addresses" | "cc_addresses"> & {
  to_addresses: string;
  cc_addresses: string;
};
type DetailRow = MessageRow &
  Omit<
    MessageDetail,
    | keyof MailMessage
    | "bcc_addresses"
    | "reply_to_addresses"
    | "attachments"
    | "body_html"
    | "deliveries"
  > & {
    bcc_addresses: string;
    reply_to_addresses: string | null;
    text_object_key: string | null;
    html_object_key: string | null;
    raw_object_key: string | null;
    created_at: number;
  };
const app = new Hono<{ Bindings: Env; Variables: Variables }>();
app.get("/", async (c) => {
  const q = z
    .object({
      folder: z
        .enum(["inbox", "sent", "starred", "archive", "trash"])
        .default("inbox"),
      mailbox: z.string().optional(),
      domain: z.string().optional(),
      unread: z.enum(["0", "1"]).optional(),
      q: z.string().max(200).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).max(1000000).default(0),
    })
    .parse(c.req.query());
  const where = [q.folder === "trash" ? "m.is_deleted=1" : "m.is_deleted=0"],
    args: (string | number)[] = [];
  if (q.folder === "sent") where.push("m.direction='outbound'");
  if (q.folder === "starred") where.push("m.is_starred=1");
  if (q.folder === "archive") where.push("m.is_archived=1");
  if (q.folder === "inbox")
    where.push("m.direction='inbound' AND m.is_archived=0");
  if (q.mailbox) {
    where.push("m.mailbox_id=?");
    args.push(q.mailbox);
  }
  if (q.domain) {
    where.push("d.id=?");
    args.push(q.domain);
  }
  if (q.unread === "1") where.push("m.is_read=0");
  if (q.q) {
    where.push(
      `(instr(lower(m.subject),lower(?))>0
        OR instr(lower(m.from_address),lower(?))>0
        OR instr(lower(COALESCE(m.from_name,'')),lower(?))>0
        OR instr(lower(m.snippet),lower(?))>0
        OR EXISTS (SELECT 1 FROM json_each(m.to_addresses) WHERE instr(lower(value),lower(?))>0)
        OR EXISTS (SELECT 1 FROM json_each(m.cc_addresses) WHERE instr(lower(value),lower(?))>0)
        OR EXISTS (SELECT 1 FROM json_each(m.bcc_addresses) WHERE instr(lower(value),lower(?))>0)
        OR m.id IN (SELECT message_id FROM attachments WHERE instr(lower(filename),lower(?))>0))`,
    );
    args.push(...Array<string>(8).fill(q.q));
  }
  const from = `FROM messages m LEFT JOIN mailboxes b ON b.id=m.mailbox_id LEFT JOIN domains d ON d.id=b.domain_id WHERE ${where.join(" AND ")}`;
  const rows = await c.env.DB.prepare(
    `SELECT m.id,m.direction,m.from_address,m.from_name,m.to_addresses,m.cc_addresses,m.subject,m.snippet,m.status,m.delivery_revision,(SELECT error_message FROM send_logs WHERE message_id=m.id LIMIT 1) send_error,m.is_read,m.is_starred,m.is_archived,m.is_deleted,m.has_attachments,m.received_at,b.email mailbox_email,d.name domain_name ${from} ORDER BY m.received_at DESC,m.id DESC LIMIT ? OFFSET ?`,
  )
    .bind(...args, q.limit, q.offset)
    .all<MessageRow>();
  const total = await c.env.DB.prepare(`SELECT COUNT(*) n ${from}`)
    .bind(...args)
    .first<{ n: number }>();
  return c.json({
    items: rows.results.map((m) => ({
      ...m,
      to_addresses: parseList(m.to_addresses),
      cc_addresses: parseList(m.cc_addresses),
    })),
    total: total!.n,
    limit: q.limit,
    offset: q.offset,
  });
});
app.get("/:id", async (c) => {
  const m = await c.env.DB.prepare(
    `SELECT m.*,b.email mailbox_email,d.name domain_name,l.error_message send_error,
     l.submission_state,l.retryable send_retryable,l.can_edit send_can_edit
     FROM messages m LEFT JOIN mailboxes b ON b.id=m.mailbox_id LEFT JOIN domains d ON d.id=b.domain_id LEFT JOIN send_logs l ON l.message_id=m.id WHERE m.id=?`,
  )
    .bind(c.req.param("id"))
    .first<DetailRow>();
  if (!m) return c.json({ error: "Message not found", code: "NOT_FOUND" }, 404);
  const attachments = await c.env.DB.prepare(
    "SELECT id,filename,content_type,size,content_id FROM attachments WHERE message_id=?",
  )
    .bind(m.id)
    .all<Attachment>();
  const deliveries =
    m.direction === "outbound"
      ? (
          await c.env.DB.prepare(
            `SELECT address,recipient_type,status,status_updated_at,error_code,error_message,complained_at
         FROM message_deliveries WHERE message_id=?
         ORDER BY CASE recipient_type WHEN 'to' THEN 0 WHEN 'cc' THEN 1 ELSE 2 END,address`,
          )
            .bind(m.id)
            .all<RecipientDelivery>()
        ).results
      : [];
  const html = m.html_object_key
    ? await c.env.MAIL_STORAGE.get(m.html_object_key)
    : null;
  if (m.html_object_key && !html)
    throw new Error("Message HTML object is missing");
  const text = m.text_object_key
    ? await c.env.MAIL_STORAGE.get(m.text_object_key)
    : null;
  if (m.text_object_key && !text)
    throw new Error("Message text object is missing");
  let replyTo = parseList(m.reply_to_addresses);
  if (
    m.reply_to_addresses === null &&
    m.direction === "inbound" &&
    m.raw_object_key
  ) {
    // Recover Reply-To for mail received before this field was persisted.
    // A missing/corrupt legacy raw object must not hide the saved body.
    try {
      const raw = await c.env.MAIL_STORAGE.get(m.raw_object_key);
      if (raw) replyTo = emailAddresses((await parseEmail(raw.body)).replyTo);
    } catch (error) {
      console.warn("legacy_reply_to_lookup_failed", { messageId: m.id, error });
    }
  }
  return c.json({
    ...m,
    to_addresses: parseList(m.to_addresses),
    cc_addresses: parseList(m.cc_addresses),
    bcc_addresses: parseList(m.bcc_addresses),
    reply_to_addresses: replyTo,
    attachments: attachments.results,
    deliveries,
    has_raw: m.direction === "inbound" && !!m.raw_object_key,
    submission_state: m.provider_message_id ? "accepted" : m.submission_state,
    send_retryable:
      !m.provider_message_id &&
      !!m.send_retryable &&
      now() - m.created_at < 23 * 3600,
    send_can_edit: !m.provider_message_id && !!m.send_can_edit,
    body_text: text ? await text.text() : m.body_text,
    body_html: html ? await html.text() : null,
  });
});
app.get("/:id/raw", async (c) => {
  const message = await c.env.DB.prepare(
    "SELECT direction,subject,raw_object_key FROM messages WHERE id=?",
  )
    .bind(c.req.param("id"))
    .first<{
      direction: "inbound" | "outbound";
      subject: string;
      raw_object_key: string | null;
    }>();
  if (!message)
    return c.json({ error: "Message not found", code: "NOT_FOUND" }, 404);
  if (message.direction !== "inbound" || !message.raw_object_key)
    return c.json(
      {
        error: "No original mail is available for this message",
        code: "RAW_UNAVAILABLE",
      },
      404,
    );
  const object = await c.env.MAIL_STORAGE.get(message.raw_object_key);
  if (!object)
    return c.json(
      { error: "Original mail object is missing", code: "RAW_MISSING" },
      404,
    );
  const filename = `${safeFilename(message.subject || "message").replace(/\.eml$/i, "")}.eml`;
  const encodedFilename = encodeURIComponent(filename).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return new Response(object.body, {
    headers: {
      "Content-Type": "message/rfc822",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodedFilename}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
app.patch("/:id", async (c) => {
  const b = z
    .object({
      isRead: z.boolean().optional(),
      isStarred: z.boolean().optional(),
      isArchived: z.boolean().optional(),
      isDeleted: z.boolean().optional(),
    })
    .strict()
    .refine((x) => Object.keys(x).length > 0, "No changes supplied")
    .parse(await c.req.json());
  const result = await c.env.DB.prepare(
    "UPDATE messages SET is_read=COALESCE(?,is_read),is_starred=COALESCE(?,is_starred),is_archived=COALESCE(?,is_archived),is_deleted=COALESCE(?,is_deleted) WHERE id=? RETURNING id",
  )
    .bind(
      b.isRead == null ? null : Number(b.isRead),
      b.isStarred == null ? null : Number(b.isStarred),
      b.isArchived == null ? null : Number(b.isArchived),
      b.isDeleted == null ? null : Number(b.isDeleted),
      c.req.param("id"),
    )
    .first();
  return result
    ? c.json({ ok: true })
    : c.json({ error: "Message not found", code: "NOT_FOUND" }, 404);
});
const chunkList = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    chunks.push(items.slice(i, i + size));
  return chunks;
};

const placeholders = (count: number) => Array(count).fill("?").join(",");

export async function purgeDeletedMessages(
  env: Env,
  ids?: string[],
): Promise<number> {
  let deleted = 0;
  const candidateKeys = new Set<string>();
  const deleteChunk = async (
    rows: {
      id: string;
      text_object_key: string | null;
      html_object_key: string | null;
      raw_object_key: string | null;
    }[],
  ) => {
    if (!rows.length) return 0;
    const chunkIds = rows.map((row) => row.id);
    const inClause = placeholders(chunkIds.length);
    const [attachments, logs] = await Promise.all([
      env.DB.prepare(
        `SELECT r2_key FROM attachments WHERE message_id IN (${inClause})`,
      )
        .bind(...chunkIds)
        .all<{ r2_key: string }>(),
      env.DB.prepare(
        `SELECT payload_key FROM send_logs WHERE message_id IN (${inClause})`,
      )
        .bind(...chunkIds)
        .all<{ payload_key: string }>(),
    ]);
    for (const row of rows) {
      if (row.text_object_key) candidateKeys.add(row.text_object_key);
      if (row.html_object_key) candidateKeys.add(row.html_object_key);
      if (row.raw_object_key) candidateKeys.add(row.raw_object_key);
    }
    for (const attachment of attachments.results)
      if (attachment.r2_key) candidateKeys.add(attachment.r2_key);
    for (const log of logs.results)
      if (log.payload_key) candidateKeys.add(log.payload_key);
    const removed = await env.DB.prepare(
      `DELETE FROM messages WHERE is_deleted=1 AND id IN (${inClause}) RETURNING id`,
    )
      .bind(...chunkIds)
      .all<{ id: string }>();
    return removed.results.length;
  };

  if (ids) {
    for (const batch of chunkList([...new Set(ids)], 40)) {
      const rows = (
        await env.DB.prepare(
          `SELECT id,text_object_key,html_object_key,raw_object_key FROM messages WHERE is_deleted=1 AND id IN (${placeholders(batch.length)})`,
        )
          .bind(...batch)
          .all<{
            id: string;
            text_object_key: string | null;
            html_object_key: string | null;
            raw_object_key: string | null;
          }>()
      ).results;
      deleted += await deleteChunk(rows);
    }
  } else {
    while (true) {
      const rows = (
        await env.DB.prepare(
          "SELECT id,text_object_key,html_object_key,raw_object_key FROM messages WHERE is_deleted=1 LIMIT 40",
        ).all<{
          id: string;
          text_object_key: string | null;
          html_object_key: string | null;
          raw_object_key: string | null;
        }>()
      ).results;
      if (!rows.length) break;
      const removed = await deleteChunk(rows);
      deleted += removed;
      if (removed === 0) break;
    }
  }

  if (candidateKeys.size) {
    const referenced = new Set<string>();
    for (const keyBatch of chunkList([...candidateKeys], 30)) {
      const inClause = placeholders(keyBatch.length);
      const [failures, remainingMessages] = await Promise.all([
        env.DB.prepare(
          `SELECT raw_object_key AS key FROM inbound_failures WHERE resolved_at IS NULL AND raw_object_key IN (${inClause})`,
        )
          .bind(...keyBatch)
          .all<{ key: string }>(),
        env.DB.prepare(
          `SELECT raw_object_key AS key FROM messages WHERE raw_object_key IN (${inClause})
           UNION SELECT text_object_key AS key FROM messages WHERE text_object_key IN (${inClause})
           UNION SELECT html_object_key AS key FROM messages WHERE html_object_key IN (${inClause})`,
        )
          .bind(...keyBatch, ...keyBatch, ...keyBatch)
          .all<{ key: string }>(),
      ]);
      for (const row of failures.results) if (row.key) referenced.add(row.key);
      for (const row of remainingMessages.results)
        if (row.key) referenced.add(row.key);
    }
    const removable = [...candidateKeys].filter((key) => !referenced.has(key));
    for (const keyBatch of chunkList(removable, 500)) {
      try {
        await env.MAIL_STORAGE.delete(keyBatch);
      } catch (error) {
        console.error("r2_cleanup_failed", {
          count: keyBatch.length,
          error,
        });
      }
    }
  }
  return deleted;
}

const batchInput = z.object({
  ids: z.array(z.string().min(1)).min(1).max(100),
  action: z.enum([
    "read",
    "unread",
    "archive",
    "unarchive",
    "trash",
    "restore",
    "deleteForever",
  ]),
});

app.post("/batch", async (c) => {
  const b = batchInput.parse(await c.req.json());
  const uniqueIds = [...new Set(b.ids)];
  if (b.action === "deleteForever") {
    const count = await purgeDeletedMessages(c.env, uniqueIds);
    return c.json({ ok: true, count });
  }
  const sqlByAction: Record<
    Exclude<z.infer<typeof batchInput>["action"], "deleteForever">,
    string
  > = {
    read: "UPDATE messages SET is_read=1 WHERE id IN",
    unread: "UPDATE messages SET is_read=0 WHERE id IN",
    archive: "UPDATE messages SET is_archived=1 WHERE is_deleted=0 AND id IN",
    unarchive: "UPDATE messages SET is_archived=0 WHERE is_deleted=0 AND id IN",
    trash: "UPDATE messages SET is_deleted=1 WHERE id IN",
    restore: "UPDATE messages SET is_deleted=0 WHERE id IN",
  };
  let count = 0;
  for (const batch of chunkList(uniqueIds, 40)) {
    const updated = await c.env.DB.prepare(
      `${sqlByAction[b.action]} (${placeholders(batch.length)}) RETURNING id`,
    )
      .bind(...batch)
      .all<{ id: string }>();
    count += updated.results.length;
  }
  return c.json({ ok: true, count });
});

app.post("/trash/empty", async (c) => {
  const deleted = await purgeDeletedMessages(c.env);
  return c.json({ ok: true, deleted });
});
app.delete("/:id", async (c) => {
  if (c.req.query("permanent") === "1") {
    const row = await c.env.DB.prepare(
      "SELECT is_deleted FROM messages WHERE id=?",
    )
      .bind(c.req.param("id"))
      .first<{ is_deleted: number }>();
    if (!row)
      return c.json({ error: "Message not found", code: "NOT_FOUND" }, 404);
    if (!row.is_deleted)
      return c.json(
        {
          error: "Move message to trash before deleting permanently",
          code: "NOT_IN_TRASH",
        },
        409,
      );
    await purgeDeletedMessages(c.env, [c.req.param("id")]);
    return c.json({ ok: true, permanent: true });
  }
  const result = await c.env.DB.prepare(
    "UPDATE messages SET is_deleted=1 WHERE id=? RETURNING id",
  )
    .bind(c.req.param("id"))
    .first();
  return result
    ? c.json({ ok: true })
    : c.json({ error: "Message not found", code: "NOT_FOUND" }, 404);
});
app.get("/attachments/:id", async (c) => {
  const a = await c.env.DB.prepare(
    "SELECT filename,content_type,r2_key FROM attachments WHERE id=?",
  )
    .bind(c.req.param("id"))
    .first<{ filename: string; content_type: string; r2_key: string }>();
  if (!a)
    return c.json({ error: "Attachment not found", code: "NOT_FOUND" }, 404);
  const object = await c.env.MAIL_STORAGE.get(a.r2_key);
  if (!object) throw new Error("Attachment object is missing");
  return new Response(object.body, {
    headers: {
      "Content-Type": a.content_type,
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
export default app;

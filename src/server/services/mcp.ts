import { z } from "zod";
import type { Env } from "../types";
import { parseList } from "../lib";
import { emailAddress, headerText } from "../validation";
import { baseRecipient } from "./inbound";
import { htmlToSnippet } from "./mime";
import { composeBodies } from "../../shared/quote";
import { submitOutboundEmail } from "./outbound";
import type { BearerAuth, OAuthScope } from "./oauth";

export class InsufficientScopeError extends Error {
  constructor(public readonly requiredScope: OAuthScope) {
    super(`Insufficient scope: requires ${requiredScope}`);
  }
}

export class McpToolError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface McpToolDefinition {
  name: string;
  description: string;
  requiredScope: OAuthScope;
  inputSchema: Record<string, unknown>;
}

const TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "list_mailboxes",
    description:
      "List all configured custom-domain mailboxes, their receiving/sending capabilities, forwarding status, and unread counts.",
    requiredScope: "mail:read",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_messages",
    description:
      "List or search emails in a folder. Useful for checking unread incoming mail, recent notifications, or sent mail.",
    requiredScope: "mail:read",
    inputSchema: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          enum: ["inbox", "sent", "starred", "archive", "trash"],
          description: "Folder to query (defaults to inbox).",
        },
        unread_only: {
          type: "boolean",
          description: "When true, return only unread messages.",
        },
        mailbox: {
          type: "string",
          description:
            "Optional mailbox ID or email address to filter messages.",
        },
        query: {
          type: "string",
          description:
            "Optional search keyword matching subject, sender, recipients, preview, or attachment names.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum number of messages to return (default 20).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Pagination offset (default 0).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_message",
    description:
      "Read the full content, headers, attachments, and delivery status of a single email by message_id.",
    requiredScope: "mail:read",
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          description: "The Folio message ID from list_messages.",
        },
        mark_read: {
          type: "boolean",
          description:
            "Optional: mark the message as read after fetching (requires mail:write scope; default false).",
        },
      },
      required: ["message_id"],
      additionalProperties: false,
    },
  },
  {
    name: "update_message",
    description:
      "Update flags on a single email (mark read/unread, star/unstar, archive/unarchive, or move to/restore from trash).",
    requiredScope: "mail:write",
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          description: "The Folio message ID to update.",
        },
        is_read: { type: "boolean" },
        is_starred: { type: "boolean" },
        is_archived: { type: "boolean" },
        is_deleted: {
          type: "boolean",
          description: "True moves to Trash; false restores from Trash.",
        },
      },
      required: ["message_id"],
      additionalProperties: false,
    },
  },
  {
    name: "batch_update_messages",
    description:
      "Apply an organization action (read, unread, archive, unarchive, trash, restore) to multiple emails at once. Never permanently deletes messages.",
    requiredScope: "mail:write",
    inputSchema: {
      type: "object",
      properties: {
        message_ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 100,
        },
        action: {
          type: "string",
          enum: ["read", "unread", "archive", "unarchive", "trash", "restore"],
        },
      },
      required: ["message_ids", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "send_email",
    description:
      "Send a new plain-text email from one of your enabled custom-domain mailboxes via Resend.",
    requiredScope: "mail:send",
    inputSchema: {
      type: "object",
      properties: {
        from: {
          type: "string",
          description:
            "Sender mailbox ID or full email address (from list_mailboxes).",
        },
        to: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 50,
        },
        cc: { type: "array", items: { type: "string" }, maxItems: 50 },
        bcc: { type: "array", items: { type: "string" }, maxItems: 50 },
        subject: { type: "string", maxLength: 998 },
        text: { type: "string", description: "Plain-text email body." },
        reply_to: { type: "string", description: "Optional Reply-To address." },
        idempotency_key: {
          type: "string",
          description:
            "Optional unique key (1-200 chars) to prevent duplicate sends on retries.",
        },
      },
      required: ["from", "to", "subject", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "reply_email",
    description:
      "Reply (or reply all) to an existing email, automatically setting recipients and thread headers (In-Reply-To / References).",
    requiredScope: "mail:send",
    inputSchema: {
      type: "object",
      properties: {
        message_id: {
          type: "string",
          description: "The Folio message ID to reply to.",
        },
        text: { type: "string", description: "Your plain-text reply body." },
        reply_all: {
          type: "boolean",
          description: "Reply to all recipients except your own mailboxes.",
        },
        from: {
          type: "string",
          description:
            "Optional sender mailbox ID or email address (defaults to the mailbox that received the original email).",
        },
        subject: {
          type: "string",
          description: "Optional custom subject (defaults to Re: <original>).",
        },
        quote_original: {
          type: "boolean",
          description: "Append quoted original message (default true).",
        },
        idempotency_key: {
          type: "string",
          description:
            "Optional unique key (1-200 chars) to prevent duplicate replies on retries.",
        },
      },
      required: ["message_id", "text"],
      additionalProperties: false,
    },
  },
];

export function listToolsForAuth(auth: BearerAuth) {
  return TOOL_DEFINITIONS.filter((tool) =>
    auth.scopes.has(tool.requiredScope),
  ).map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
}

async function resolveMailbox(env: Env, value: string) {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return env.DB.prepare(
    `SELECT b.id,b.email,b.display_name,b.enabled,d.sending_enabled,d.receiving_enabled
     FROM mailboxes b JOIN domains d ON d.id=b.domain_id
     WHERE b.id=? OR lower(b.email)=lower(?)`,
  )
    .bind(trimmed, trimmed)
    .first<{
      id: string;
      email: string;
      display_name: string;
      enabled: number;
      sending_enabled: number;
      receiving_enabled: number;
    }>();
}

const messageIdsPattern = (value: string | null) =>
  value?.match(/<[^<>\s\u0000-\u001f\u007f]+>/g) || [];

function buildReplyThreadHeaders(
  messageId: string | null,
  referencesHeader: string | null,
) {
  const limit = 998;
  const inReplyTo =
    messageIdsPattern(messageId).find((item) => item.length <= limit) || "";
  const ids = [
    ...new Set([
      ...messageIdsPattern(referencesHeader).filter(
        (item) => item.length <= limit,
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
      if (!recent.length) return { inReplyTo, references: ids[index] };
      break;
    }
    recent.unshift(ids[index]);
    length = nextLength;
  }
  return { inReplyTo, references: [root, ...recent].join(" ") };
}

const listMessagesArgs = z.object({
  folder: z
    .enum(["inbox", "sent", "starred", "archive", "trash"])
    .default("inbox"),
  unread_only: z.boolean().optional(),
  mailbox: z.string().trim().max(254).optional(),
  query: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).max(100000).default(0),
});

const getMessageArgs = z.object({
  message_id: z.string().min(1),
  mark_read: z.boolean().optional(),
});

const updateMessageArgs = z
  .object({
    message_id: z.string().min(1),
    is_read: z.boolean().optional(),
    is_starred: z.boolean().optional(),
    is_archived: z.boolean().optional(),
    is_deleted: z.boolean().optional(),
  })
  .refine(
    (b) =>
      b.is_read !== undefined ||
      b.is_starred !== undefined ||
      b.is_archived !== undefined ||
      b.is_deleted !== undefined,
    "At least one flag must be provided",
  );

const batchArgs = z.object({
  message_ids: z.array(z.string().min(1)).min(1).max(100),
  action: z.enum([
    "read",
    "unread",
    "archive",
    "unarchive",
    "trash",
    "restore",
  ]),
});

const sendEmailArgs = z.object({
  from: z.string().min(1),
  to: z.array(emailAddress).min(1).max(50),
  cc: z.array(emailAddress).max(50).default([]),
  bcc: z.array(emailAddress).max(50).default([]),
  subject: headerText.default(""),
  text: z.string().min(1).max(500_000),
  reply_to: emailAddress.optional(),
  idempotency_key: z.string().trim().min(1).max(200).optional(),
});

const replyEmailArgs = z.object({
  message_id: z.string().min(1),
  text: z.string().min(1).max(500_000),
  reply_all: z.boolean().default(false),
  from: z.string().trim().min(1).optional(),
  subject: headerText.optional(),
  quote_original: z.boolean().default(true),
  idempotency_key: z.string().trim().min(1).max(200).optional(),
});

export async function callMcpTool(
  env: Env,
  auth: BearerAuth,
  name: string,
  rawArgs: unknown,
): Promise<unknown> {
  const tool = TOOL_DEFINITIONS.find((item) => item.name === name);
  if (!tool) throw new McpToolError(`Unknown tool: ${name}`);
  if (!auth.scopes.has(tool.requiredScope))
    throw new InsufficientScopeError(tool.requiredScope);

  const argsObj =
    rawArgs && typeof rawArgs === "object" ? rawArgs : ({} as unknown);

  if (name === "list_mailboxes") {
    const rows = await env.DB.prepare(
      `SELECT b.id,b.email,b.display_name,b.enabled,b.forward_enabled,b.forward_to,
              d.name AS domain_name,d.receiving_enabled,d.sending_enabled,
              (SELECT COUNT(*) FROM messages m WHERE m.mailbox_id=b.id AND m.direction='inbound' AND m.is_read=0 AND m.is_deleted=0) AS unread_count
       FROM mailboxes b JOIN domains d ON d.id=b.domain_id ORDER BY d.name,b.local_part`,
    ).all<{
      id: string;
      email: string;
      display_name: string;
      enabled: number;
      forward_enabled: number;
      forward_to: string | null;
      domain_name: string;
      receiving_enabled: number;
      sending_enabled: number;
      unread_count: number;
    }>();
    return {
      mailboxes: rows.results.map((m) => ({
        id: m.id,
        email: m.email,
        display_name: m.display_name || null,
        domain: m.domain_name,
        enabled: !!m.enabled,
        can_receive: !!m.enabled && !!m.receiving_enabled,
        can_send: !!m.enabled && !!m.sending_enabled,
        forward_to: m.forward_enabled ? m.forward_to : null,
        unread_count: m.unread_count,
      })),
    };
  }

  if (name === "list_messages") {
    const q = listMessagesArgs.parse(argsObj);
    const where = [q.folder === "trash" ? "m.is_deleted=1" : "m.is_deleted=0"];
    const bindArgs: (string | number)[] = [];
    if (q.folder === "sent") where.push("m.direction='outbound'");
    if (q.folder === "starred") where.push("m.is_starred=1");
    if (q.folder === "archive") where.push("m.is_archived=1");
    if (q.folder === "inbox")
      where.push("m.direction='inbound' AND m.is_archived=0");
    if (q.unread_only) where.push("m.is_read=0");
    if (q.mailbox) {
      const mb = await resolveMailbox(env, q.mailbox);
      if (!mb) return { total: 0, limit: q.limit, offset: q.offset, items: [] };
      where.push("m.mailbox_id=?");
      bindArgs.push(mb.id);
    }
    if (q.query) {
      where.push(
        `(instr(lower(m.subject),lower(?))>0
          OR instr(lower(m.from_address),lower(?))>0
          OR instr(lower(COALESCE(m.from_name,'')),lower(?))>0
          OR instr(lower(m.snippet),lower(?))>0
          OR EXISTS (SELECT 1 FROM json_each(m.to_addresses) WHERE instr(lower(value),lower(?))>0)
          OR EXISTS (SELECT 1 FROM json_each(m.cc_addresses) WHERE instr(lower(value),lower(?))>0)
          OR m.id IN (SELECT message_id FROM attachments WHERE instr(lower(filename),lower(?))>0))`,
      );
      bindArgs.push(...Array<string>(7).fill(q.query));
    }
    const from = `FROM messages m LEFT JOIN mailboxes b ON b.id=m.mailbox_id WHERE ${where.join(" AND ")}`;
    const [rows, total] = await Promise.all([
      env.DB.prepare(
        `SELECT m.id,m.direction,m.from_address,m.from_name,m.to_addresses,m.cc_addresses,m.subject,m.snippet,m.status,m.is_read,m.is_starred,m.is_archived,m.is_deleted,m.has_attachments,m.received_at,b.email AS mailbox_email ${from} ORDER BY m.received_at DESC,m.id DESC LIMIT ? OFFSET ?`,
      )
        .bind(...bindArgs, q.limit, q.offset)
        .all<{
          id: string;
          direction: string;
          from_address: string;
          from_name: string | null;
          to_addresses: string;
          cc_addresses: string;
          subject: string;
          snippet: string;
          status: string;
          is_read: number;
          is_starred: number;
          is_archived: number;
          is_deleted: number;
          has_attachments: number;
          received_at: number;
          mailbox_email: string | null;
        }>(),
      env.DB.prepare(`SELECT COUNT(*) n ${from}`)
        .bind(...bindArgs)
        .first<{ n: number }>(),
    ]);
    return {
      total: total?.n || 0,
      limit: q.limit,
      offset: q.offset,
      items: rows.results.map((m) => ({
        id: m.id,
        direction: m.direction,
        mailbox_email: m.mailbox_email,
        from_address: m.from_address,
        from_name: m.from_name,
        to_addresses: parseList(m.to_addresses),
        cc_addresses: parseList(m.cc_addresses),
        subject: m.subject,
        snippet: m.snippet,
        status: m.status,
        is_read: !!m.is_read,
        is_starred: !!m.is_starred,
        is_archived: !!m.is_archived,
        is_deleted: !!m.is_deleted,
        has_attachments: !!m.has_attachments,
        received_at: m.received_at,
        received_at_iso: new Date(m.received_at * 1000).toISOString(),
      })),
    };
  }

  if (name === "get_message") {
    const q = getMessageArgs.parse(argsObj);
    if (q.mark_read && !auth.scopes.has("mail:write"))
      throw new InsufficientScopeError("mail:write");
    const m = await env.DB.prepare(
      `SELECT m.*,b.email AS mailbox_email FROM messages m LEFT JOIN mailboxes b ON b.id=m.mailbox_id WHERE m.id=?`,
    )
      .bind(q.message_id)
      .first<{
        id: string;
        mailbox_id: string | null;
        mailbox_email: string | null;
        direction: "inbound" | "outbound";
        message_id: string | null;
        in_reply_to: string | null;
        references_header: string | null;
        from_address: string;
        from_name: string | null;
        to_addresses: string;
        cc_addresses: string;
        bcc_addresses: string;
        reply_to_addresses: string | null;
        subject: string;
        body_text: string | null;
        text_object_key: string | null;
        html_object_key: string | null;
        status: string;
        is_read: number;
        is_starred: number;
        is_archived: number;
        is_deleted: number;
        received_at: number;
      }>();
    if (!m) throw new McpToolError("Message not found");
    const [attachments, deliveries, textObj, htmlObj] = await Promise.all([
      env.DB.prepare(
        "SELECT id,filename,content_type,size FROM attachments WHERE message_id=?",
      )
        .bind(m.id)
        .all<{
          id: string;
          filename: string;
          content_type: string;
          size: number;
        }>(),
      m.direction === "outbound"
        ? env.DB.prepare(
            "SELECT address,recipient_type,status,error_message FROM message_deliveries WHERE message_id=?",
          )
            .bind(m.id)
            .all()
        : Promise.resolve({ results: [] }),
      m.text_object_key
        ? env.MAIL_STORAGE.get(m.text_object_key)
        : Promise.resolve(null),
      m.html_object_key
        ? env.MAIL_STORAGE.get(m.html_object_key)
        : Promise.resolve(null),
    ]);
    const rawText = textObj ? await textObj.text() : m.body_text || "";
    const rawHtml = htmlObj ? await htmlObj.text() : null;
    const bodyText = rawText.trim()
      ? rawText
      : rawHtml
        ? htmlToSnippet(rawHtml, 20_000)
        : "";
    let isRead = !!m.is_read;
    if (q.mark_read && !isRead) {
      await env.DB.prepare("UPDATE messages SET is_read=1 WHERE id=?")
        .bind(m.id)
        .run();
      isRead = true;
    }
    return {
      id: m.id,
      direction: m.direction,
      mailbox_id: m.mailbox_id,
      mailbox_email: m.mailbox_email,
      from_address: m.from_address,
      from_name: m.from_name,
      to_addresses: parseList(m.to_addresses),
      cc_addresses: parseList(m.cc_addresses),
      bcc_addresses:
        m.direction === "outbound" ? parseList(m.bcc_addresses) : [],
      reply_to_addresses: parseList(m.reply_to_addresses),
      subject: m.subject,
      body_text: bodyText,
      has_html: !!rawHtml,
      status: m.status,
      is_read: isRead,
      is_starred: !!m.is_starred,
      is_archived: !!m.is_archived,
      is_deleted: !!m.is_deleted,
      received_at: m.received_at,
      received_at_iso: new Date(m.received_at * 1000).toISOString(),
      attachments: attachments.results,
      deliveries: deliveries.results,
    };
  }

  if (name === "update_message") {
    const q = updateMessageArgs.parse(argsObj);
    const updated = await env.DB.prepare(
      `UPDATE messages
       SET is_read=COALESCE(?,is_read),
           is_starred=COALESCE(?,is_starred),
           is_archived=COALESCE(?,is_archived),
           is_deleted=COALESCE(?,is_deleted)
       WHERE id=? RETURNING id`,
    )
      .bind(
        q.is_read == null ? null : Number(q.is_read),
        q.is_starred == null ? null : Number(q.is_starred),
        q.is_archived == null ? null : Number(q.is_archived),
        q.is_deleted == null ? null : Number(q.is_deleted),
        q.message_id,
      )
      .first();
    if (!updated) throw new McpToolError("Message not found");
    return { ok: true, message_id: q.message_id };
  }

  if (name === "batch_update_messages") {
    const q = batchArgs.parse(argsObj);
    const uniqueIds = [...new Set(q.message_ids)];
    const sqlByAction = {
      read: "UPDATE messages SET is_read=1 WHERE id IN",
      unread: "UPDATE messages SET is_read=0 WHERE id IN",
      archive: "UPDATE messages SET is_archived=1 WHERE is_deleted=0 AND id IN",
      unarchive:
        "UPDATE messages SET is_archived=0 WHERE is_deleted=0 AND id IN",
      trash: "UPDATE messages SET is_deleted=1 WHERE id IN",
      restore: "UPDATE messages SET is_deleted=0 WHERE id IN",
    };
    let updatedCount = 0;
    for (let i = 0; i < uniqueIds.length; i += 40) {
      const batch = uniqueIds.slice(i, i + 40);
      const placeholders = Array(batch.length).fill("?").join(",");
      const rows = await env.DB.prepare(
        `${sqlByAction[q.action]} (${placeholders}) RETURNING id`,
      )
        .bind(...batch)
        .all<{ id: string }>();
      updatedCount += rows.results.length;
    }
    return { ok: true, action: q.action, updated_count: updatedCount };
  }

  if (name === "send_email") {
    const q = sendEmailArgs.parse(argsObj);
    const mailbox = await resolveMailbox(env, q.from);
    if (!mailbox) throw new McpToolError(`Sender mailbox not found: ${q.from}`);
    const result = await submitOutboundEmail(
      env,
      {
        mailboxId: mailbox.id,
        to: q.to,
        cc: q.cc,
        bcc: q.bcc,
        subject: q.subject,
        text: q.text,
        replyTo: q.reply_to,
      },
      q.idempotency_key || `mcp-${crypto.randomUUID()}`,
    );
    if (result.status >= 400)
      throw new McpToolError(
        String(result.body.error || `Send failed (${result.status})`),
      );
    return result.body;
  }

  if (name === "reply_email") {
    const q = replyEmailArgs.parse(argsObj);
    const original = await env.DB.prepare(
      `SELECT id,mailbox_id,direction,message_id,references_header,from_address,from_name,to_addresses,cc_addresses,reply_to_addresses,subject,body_text,text_object_key,html_object_key,received_at
       FROM messages WHERE id=?`,
    )
      .bind(q.message_id)
      .first<{
        id: string;
        mailbox_id: string | null;
        direction: "inbound" | "outbound";
        message_id: string | null;
        references_header: string | null;
        from_address: string;
        from_name: string | null;
        to_addresses: string;
        cc_addresses: string;
        reply_to_addresses: string | null;
        subject: string;
        body_text: string | null;
        text_object_key: string | null;
        html_object_key: string | null;
        received_at: number;
      }>();
    if (!original) throw new McpToolError("Original message not found");

    const senderRef = q.from || original.mailbox_id || "";
    const mailbox = senderRef ? await resolveMailbox(env, senderRef) : null;
    if (!mailbox)
      throw new McpToolError(
        "Sender mailbox not found; specify a valid `from` mailbox.",
      );

    const origTo = parseList(original.to_addresses);
    const origCc = parseList(original.cc_addresses);
    const origReplyTo = parseList(original.reply_to_addresses);
    const baseReplyTo =
      original.direction === "outbound"
        ? origTo
        : origReplyTo.length
          ? origReplyTo
          : [original.from_address];

    let to: string[] = baseReplyTo;
    let cc: string[] = [];

    if (q.reply_all) {
      const ownRows = await env.DB.prepare("SELECT email FROM mailboxes").all<{
        email: string;
      }>();
      const owned = new Set(ownRows.results.map((r) => r.email.toLowerCase()));
      const seen = new Set(owned);
      const take = (items: string[]) =>
        items.filter((addr) => {
          const normalized = addr.trim().toLowerCase();
          const base = baseRecipient(normalized) || normalized;
          if (!normalized || seen.has(normalized) || owned.has(base))
            return false;
          seen.add(normalized);
          return true;
        });
      to = take([...baseReplyTo, ...origTo]);
      cc = take(origCc);
      if (!to.length && cc.length) to.push(cc.shift()!);
    }

    if (!to.length)
      throw new McpToolError("Could not determine reply recipients");

    const subject =
      q.subject ??
      (/^re:/i.test(original.subject)
        ? original.subject
        : `Re: ${original.subject}`);
    const thread = buildReplyThreadHeaders(
      original.message_id,
      original.references_header,
    );

    let bodies: { text: string; html?: string } = { text: q.text };
    if (q.quote_original) {
      const [textObj, htmlObj] = await Promise.all([
        original.text_object_key
          ? env.MAIL_STORAGE.get(original.text_object_key)
          : Promise.resolve(null),
        original.html_object_key
          ? env.MAIL_STORAGE.get(original.html_object_key)
          : Promise.resolve(null),
      ]);
      const origBody =
        (textObj ? await textObj.text() : original.body_text || "").trim() ||
        (htmlObj ? htmlToSnippet(await htmlObj.text(), 10_000) : "");
      if (origBody) {
        const sender = original.from_name
          ? `${original.from_name} <${original.from_address}>`
          : original.from_address;
        const date = new Date(original.received_at * 1000).toUTCString();
        // Conventional attribution + `>` quote, with a foldable HTML part.
        bodies = composeBodies(q.text, {
          kind: "reply",
          header: [`On ${date}, ${sender} wrote:`],
          text: origBody,
          html: "",
        });
      }
    }

    const result = await submitOutboundEmail(
      env,
      {
        mailboxId: mailbox.id,
        to,
        cc,
        bcc: [],
        subject,
        ...bodies,
        inReplyTo: thread.inReplyTo || undefined,
        references: thread.references || undefined,
      },
      q.idempotency_key || `mcp-reply-${crypto.randomUUID()}`,
    );
    if (result.status >= 400)
      throw new McpToolError(
        String(result.body.error || `Reply failed (${result.status})`),
      );
    return { ...result.body, to, cc, subject };
  }

  throw new McpToolError(`Unhandled tool: ${name}`);
}

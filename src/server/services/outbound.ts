import type { Env } from "../types";
import type { SubmissionState } from "../../shared/types";
import { id, now, safeFilename, sha256 } from "../lib";
import { sendInput } from "../validation";
import {
  getResendMessageId,
  ResendError,
  sendWithResend,
  type SendPayload,
} from "./resend";
import { reconcileWebhooks } from "./webhooks";
import { deliveryRecipients, seedDeliveryStatements } from "./deliveries";
import { formatFromAddress, messageSnippet } from "./mime";

export interface SendResult {
  status: number;
  body: Record<string, unknown>;
  retryAfter?: number;
}

interface SendRecord {
  id: string;
  message_id: string;
  idempotency_key: string;
  payload_hash: string;
  payload_key: string;
  created_at: number;
  status: string;
  provider_message_id: string | null;
  submission_state: SubmissionState;
  retryable: number;
  can_edit: number;
  error_code: string | null;
  error_message: string | null;
  retry_after: number;
  lease_until?: number;
}

interface StoredSend {
  mailboxId: string;
  payload: SendPayload;
}

const findRecord = (env: Env, key: string) =>
  env.DB.prepare(
    `SELECT l.*,m.status,m.provider_message_id FROM send_logs l JOIN messages m ON m.id=l.message_id WHERE l.idempotency_key=?`,
  )
    .bind(key)
    .first<SendRecord>();

const accepted = (record: SendRecord) => !!record.provider_message_id;

const safety = (
  record: SendRecord | null,
  retryable: boolean,
  canEdit: boolean,
) => {
  const submissionState = record?.provider_message_id
    ? "accepted"
    : (record?.lease_until || 0) > now()
      ? "uncertain"
      : record?.submission_state || "not_accepted";
  return {
    submissionState,
    retryable: submissionState !== "accepted" && retryable,
    canEdit:
      submissionState === "not_accepted" &&
      canEdit &&
      (!record || !!record.can_edit),
    ...(record ? { messageId: record.message_id } : {}),
  };
};

async function deliver(env: Env, record: SendRecord): Promise<SendResult> {
  if (accepted(record)) {
    if (
      ["bounced", "failed", "suppressed", "partial_failed"].includes(
        record.status,
      )
    )
      return {
        status: 409,
        body: {
          error:
            "This email was accepted by Resend and has a delivery failure. Review each recipient before creating another email.",
          code: "DELIVERY_FINAL",
          status: record.status,
          ...safety(record, false, false),
        },
      };
    return {
      status: 200,
      body: {
        id: record.message_id,
        status: record.status,
        providerMessageId: record.provider_message_id,
        duplicate: true,
        ...safety(record, false, false),
      },
    };
  }
  if (!env.RESEND_API_KEY)
    return {
      status: 503,
      body: {
        error: "RESEND_API_KEY is not configured",
        code: "RESEND_CONFIG",
        ...safety(record, true, true),
      },
    };
  // Resend retains idempotency keys for 24 hours. Stop early instead of risking another delivery.
  if (now() - record.created_at >= 23 * 3600)
    return {
      status: 409,
      body: {
        error:
          "Safe retry window expired. Check the Resend dashboard before creating a new email.",
        code: "RETRY_EXPIRED",
        ...safety(record, false, true),
      },
    };
  if (!record.retryable)
    return {
      status: record.submission_state === "not_accepted" ? 422 : 409,
      body: {
        error:
          record.error_message ||
          "This request needs attention before it can be sent again.",
        details: record.error_message || undefined,
        code: record.error_code || "SEND_REJECTED",
        status: record.status,
        ...safety(record, false, !!record.can_edit),
      },
    };
  if (record.retry_after > now()) {
    const retryAfter = record.retry_after - now();
    return {
      status: 429,
      retryAfter,
      body: {
        error: "Resend asked to wait before retrying this email.",
        code: "SEND_RATE_LIMITED",
        retryAfter,
        ...safety(record, true, false),
      },
    };
  }
  const object = await env.MAIL_STORAGE.get(record.payload_key);
  if (!object) throw new Error("Stored send payload is missing");
  const raw = await object.text();
  if ((await sha256(raw)) !== record.payload_hash)
    throw new Error("Stored send payload checksum mismatch");
  const stored: StoredSend = JSON.parse(raw);
  const sender = await env.DB.prepare(
    "SELECT b.enabled,d.sending_enabled FROM mailboxes b JOIN domains d ON d.id=b.domain_id WHERE b.id=?",
  )
    .bind(stored.mailboxId)
    .first<{ enabled: number; sending_enabled: number }>();
  if (!sender?.enabled || !sender.sending_enabled)
    return {
      status: 400,
      body: {
        error: "Sender mailbox or domain is not enabled for sending",
        code: "SENDER_DISABLED",
        ...safety(record, true, true),
      },
    };
  const t = now();
  const claim = await env.DB.prepare(
    `UPDATE send_logs SET lease_until=?,attempted_at=COALESCE(attempted_at,?)
     WHERE id=? AND lease_until<=? AND retryable=1 AND retry_after<=? AND provider_message_id IS NULL
     RETURNING id,submission_state`,
  )
    .bind(t + 120, t, record.id, t, t)
    .first<{ id: string; submission_state: SubmissionState }>();
  if (!claim)
    return {
      status: 409,
      body: {
        error:
          "This email is already being submitted. Wait two minutes, then retry the same email.",
        code: "SEND_BUSY",
        messageId: record.message_id,
        submissionState: "uncertain",
        retryable: true,
        canEdit: false,
      },
    };
  // Persist uncertainty before the network call so a crashed invocation cannot
  // later make the composer treat a possibly accepted email as a new request.
  const marked = await env.DB.prepare(
    `UPDATE send_logs SET submission_state='uncertain',retryable=1,can_edit=0,retry_after=0
     WHERE id=? AND lease_until=? AND provider_message_id IS NULL`,
  )
    .bind(record.id, t + 120)
    .run();
  if (!marked.meta.changes)
    return {
      status: 409,
      body: {
        error: "Another attempt is confirming this email.",
        code: "SEND_BUSY",
        messageId: record.message_id,
        submissionState: "uncertain",
        retryable: true,
        canEdit: false,
      },
    };
  let providerId: string;
  try {
    providerId = await sendWithResend(
      env,
      stored.payload,
      record.idempotency_key,
    );
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : "Unknown sending error";
    const failure =
      error instanceof ResendError
        ? error
        : new ResendError(reason, "SEND_UNCONFIRMED", "uncertain", true);
    const preserveUncertainty =
      claim.submission_state === "uncertain" &&
      failure.submissionState === "not_accepted";
    const submissionState = preserveUncertainty
      ? "uncertain"
      : failure.submissionState;
    const retryable = preserveUncertainty || failure.retryable;
    const canEdit = submissionState === "not_accepted" && !retryable;
    const code = preserveUncertainty ? "SEND_UNCONFIRMED" : failure.code;
    const status = submissionState === "not_accepted" ? "failed" : "unknown";
    console.error("send_not_confirmed", {
      messageId: record.message_id,
      status,
      reason,
    });
    const persisted = await env.DB.batch([
      env.DB.prepare(
        `UPDATE messages SET status=? WHERE id=? AND provider_message_id IS NULL
         AND EXISTS(SELECT 1 FROM send_logs WHERE id=? AND lease_until=?)`,
      ).bind(status, record.message_id, record.id, t + 120),
      env.DB.prepare(
        `UPDATE message_deliveries SET status=?,error_code=?,error_message=? WHERE message_id=?
         AND EXISTS(SELECT 1 FROM send_logs WHERE id=? AND lease_until=? AND provider_message_id IS NULL)`,
      ).bind(
        status,
        failure.providerCode || code,
        reason.slice(0, 1000),
        record.message_id,
        record.id,
        t + 120,
      ),
      env.DB.prepare(
        `UPDATE send_logs SET status=?,error_message=?,submission_state=?,retryable=?,can_edit=?,error_code=?,retry_after=?,lease_until=0
         WHERE id=? AND provider_message_id IS NULL AND lease_until=?`,
      ).bind(
        status,
        reason.slice(0, 1000),
        submissionState,
        Number(retryable),
        Number(canEdit),
        code,
        failure.retryAfter ? now() + failure.retryAfter : 0,
        record.id,
        t + 120,
      ),
    ]);
    if (!persisted[2].meta.changes)
      return {
        status: 409,
        body: {
          error: "Another attempt is confirming this email.",
          code: "SEND_BUSY",
          messageId: record.message_id,
          submissionState: "uncertain",
          retryable: true,
          canEdit: false,
        },
      };
    return {
      status:
        code === "SEND_RATE_LIMITED"
          ? 429
          : canEdit
            ? 422
            : code === "SEND_IDEMPOTENCY_CONFLICT"
              ? 409
              : 502,
      retryAfter: failure.retryAfter,
      body: {
        error: reason,
        code,
        details: reason,
        messageId: record.message_id,
        status,
        submissionState,
        retryable,
        canEdit,
        retryAfter: failure.retryAfter,
        providerCode: failure.providerCode,
      },
    };
  }
  try {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE messages SET status='sent',provider_message_id=? WHERE id=? AND provider_message_id IS NULL",
      ).bind(providerId, record.message_id),
      env.DB.prepare(
        `UPDATE send_logs SET status='sent',provider_message_id=?,submission_state='accepted',retryable=0,can_edit=0,
         error_message=NULL,error_code=NULL,retry_after=0,lease_until=0 WHERE id=?`,
      ).bind(providerId, record.id),
      env.DB.prepare(
        `UPDATE message_deliveries SET status='sent',error_code=NULL,error_message=NULL
         WHERE message_id=? AND status IN ('pending','unknown','failed') AND status_updated_at=0`,
      ).bind(record.message_id),
    ]);
  } catch (error) {
    console.error("accepted_send_persistence_failed", {
      messageId: record.message_id,
      providerId,
      error,
    });
    return {
      status: 502,
      body: {
        error:
          "Resend accepted this email but local confirmation failed. Retry the same email after two minutes; do not create a new copy.",
        code: "SEND_PERSISTENCE",
        messageId: record.message_id,
        status: "unknown",
        submissionState: "accepted",
        retryable: true,
        canEdit: false,
      },
    };
  }
  try {
    const messageId = await getResendMessageId(env, providerId);
    if (messageId)
      await env.DB.prepare("UPDATE messages SET message_id=? WHERE id=?")
        .bind(messageId, record.message_id)
        .run();
  } catch (error) {
    console.warn("sent_message_id_lookup_failed", { providerId, error });
  }
  await reconcileWebhooks(env, providerId);
  const result = await env.DB.prepare("SELECT status FROM messages WHERE id=?")
    .bind(record.message_id)
    .first<{ status: string }>();
  return {
    status: 200,
    body: {
      id: record.message_id,
      status: result!.status,
      providerMessageId: providerId,
      submissionState: "accepted",
      retryable: false,
      canEdit: false,
    },
  };
}

export async function submitOutboundEmail(
  env: Env,
  rawInput: unknown,
  rawClientKey?: string | null,
): Promise<SendResult> {
  const clientKey = rawClientKey?.trim();
  if (!clientKey || clientKey.length > 200)
    return {
      status: 400,
      body: {
        error: "An Idempotency-Key header of 1-200 characters is required",
        code: "INVALID_SEND_KEY",
        ...safety(null, false, true),
      },
    };
  const key = `folio/${await sha256(clientKey)}`;
  const prior = await findRecord(env, key);
  const b = sendInput.parse(rawInput);
  if (!env.RESEND_API_KEY)
    return {
      status: 503,
      body: {
        error: "RESEND_API_KEY is not configured",
        code: "RESEND_CONFIG",
        ...safety(prior, true, true),
      },
    };
  const mailbox = await env.DB.prepare(
    "SELECT b.email,b.display_name,b.enabled,d.sending_enabled FROM mailboxes b JOIN domains d ON d.id=b.domain_id WHERE b.id=?",
  )
    .bind(b.mailboxId)
    .first<{
      email: string;
      display_name: string;
      enabled: number;
      sending_enabled: number;
    }>();
  if (!mailbox?.enabled || !mailbox.sending_enabled)
    return {
      status: 400,
      body: {
        error: "Sender mailbox or domain is not enabled for sending",
        code: "SENDER_DISABLED",
        ...safety(prior, true, true),
      },
    };
  const headers: Record<string, string> = {};
  if (b.inReplyTo) headers["In-Reply-To"] = b.inReplyTo;
  if (b.references) headers.References = b.references;
  const payload: SendPayload = {
    from: formatFromAddress(mailbox.display_name, mailbox.email),
    to: b.to,
    cc: b.cc,
    bcc: b.bcc,
    subject: b.subject || "(no subject)",
    text: b.text,
    html: b.html,
    reply_to: b.replyTo,
    headers,
    attachments: b.attachments.map((a) => ({
      filename: safeFilename(a.filename),
      content: a.content,
      content_type: a.contentType,
    })),
  };
  const raw = JSON.stringify({
      mailboxId: b.mailboxId,
      payload,
    } satisfies StoredSend),
    hash = await sha256(raw);
  if (prior) {
    if (prior.payload_hash !== hash)
      return {
        status: 409,
        body: {
          error: "This idempotency key already belongs to a different email",
          code: "SEND_KEY_CONFLICT",
          ...safety(prior, false, prior.submission_state === "not_accepted"),
        },
      };
    return deliver(env, prior);
  }
  const mid = id(),
    logId = id(),
    t = now(),
    base = `outbox/${await sha256(key)}/${hash}`,
    payloadKey = `${base}/payload.json`;
  await env.MAIL_STORAGE.put(payloadKey, raw, {
    httpMetadata: { contentType: "application/json" },
  });
  const htmlKey = b.html ? `${base}/body.html` : null;
  if (htmlKey)
    await env.MAIL_STORAGE.put(htmlKey, b.html!, {
      httpMetadata: { contentType: "text/html; charset=utf-8" },
    });
  const textKey = b.text ? `${base}/body.txt` : null;
  if (textKey)
    await env.MAIL_STORAGE.put(textKey, b.text!, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    });
  const statements = [
    env.DB.prepare(
      `INSERT INTO messages(id,mailbox_id,direction,in_reply_to,references_header,from_address,from_name,to_addresses,cc_addresses,bcc_addresses,subject,snippet,text_object_key,html_object_key,reply_to_addresses,status,has_attachments,is_read,received_at,created_at)
      VALUES(?,?,'outbound',?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,1,?,?)`,
    ).bind(
      mid,
      b.mailboxId,
      b.inReplyTo || null,
      b.references || null,
      mailbox.email,
      mailbox.display_name || null,
      JSON.stringify(b.to),
      JSON.stringify(b.cc),
      JSON.stringify(b.bcc),
      payload.subject,
      messageSnippet(b.text, b.html),
      textKey,
      htmlKey,
      JSON.stringify(b.replyTo ? [b.replyTo] : []),
      Number(b.attachments.length > 0),
      t,
      t,
    ),
    env.DB.prepare(
      "INSERT INTO send_logs(id,message_id,status,idempotency_key,payload_hash,payload_key,created_at) VALUES(?,?,'pending',?,?,?,?)",
    ).bind(logId, mid, key, hash, payloadKey, t),
    ...seedDeliveryStatements(env, mid, deliveryRecipients(b.to, b.cc, b.bcc)),
  ];
  for (const [index, a] of payload.attachments.entries()) {
    const bytes = Uint8Array.from(atob(a.content), (x) => x.charCodeAt(0)),
      objectKey = `${base}/attachments/${index}`;
    await env.MAIL_STORAGE.put(objectKey, bytes, {
      httpMetadata: { contentType: a.content_type },
    });
    statements.push(
      env.DB.prepare(
        "INSERT INTO attachments(id,message_id,filename,content_type,size,r2_key,created_at) VALUES(?,?,?,?,?,?,?)",
      ).bind(
        id(),
        mid,
        a.filename,
        a.content_type,
        bytes.byteLength,
        objectKey,
        t,
      ),
    );
  }
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const concurrent = await findRecord(env, key);
    if (!concurrent) throw error;
    if (concurrent.payload_hash !== hash)
      return {
        status: 409,
        body: {
          error: "This idempotency key already belongs to a different email",
          code: "SEND_KEY_CONFLICT",
          ...safety(
            concurrent,
            false,
            concurrent.submission_state === "not_accepted",
          ),
        },
      };
    return deliver(env, concurrent);
  }
  return deliver(env, {
    id: logId,
    message_id: mid,
    idempotency_key: key,
    payload_hash: hash,
    payload_key: payloadKey,
    created_at: t,
    status: "pending",
    provider_message_id: null,
    submission_state: "not_accepted",
    retryable: 1,
    can_edit: 0,
    error_code: null,
    error_message: null,
    retry_after: 0,
  });
}

export async function retryOutboundEmail(
  env: Env,
  messageId: string,
): Promise<SendResult> {
  const record = await env.DB.prepare(
    `SELECT l.*,m.status,m.provider_message_id FROM send_logs l JOIN messages m ON m.id=l.message_id WHERE m.id=?`,
  )
    .bind(messageId)
    .first<SendRecord>();
  if (!record)
    return {
      status: 404,
      body: { error: "Sent message not found", code: "NOT_FOUND" },
    };
  return deliver(env, record);
}

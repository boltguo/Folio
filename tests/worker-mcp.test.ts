import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/server/index";
import { id, now, sessionDigest } from "../src/server/lib";
import { findMailbox, storeInbound } from "../src/server/services/inbound";
import { seedMailbox } from "./mailbox-fixtures";

async function mcpReq(body: unknown, token?: string, method = "POST") {
  const context = createExecutionContext();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await worker.fetch(
    new Request("https://mail.example.com/mcp", {
      method,
      headers,
      body: method === "POST" ? JSON.stringify(body) : undefined,
    }),
    env,
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

async function seedOAuthToken(scope: string) {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO admins(id,email,password_hash,created_at) VALUES('admin','admin@example.com','unused',1)",
  ).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO oauth_clients(client_id,client_name,redirect_uris,created_at) VALUES('client-1','Test Agent','[\"https://agent.example/cb\"]',1)",
  ).run();
  const accessToken = `folio_at_${id()}`;
  const refreshToken = `folio_rt_${id()}`;
  const t = now();
  await env.DB.prepare(
    `INSERT INTO oauth_tokens(id,client_id,admin_id,access_token_hash,refresh_token_hash,scope,expires_at,refresh_expires_at,created_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      id(),
      "client-1",
      "admin",
      await sessionDigest(accessToken, env.SESSION_SECRET),
      await sessionDigest(refreshToken, env.SESSION_SECRET),
      scope,
      t + 3600,
      t + 86400,
      t,
    )
    .run();
  return accessToken;
}

describe("Remote MCP server", () => {
  it("challenges unauthenticated callers with RFC 9728 WWW-Authenticate metadata", async () => {
    const res = await mcpReq({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate")!;
    expect(challenge).toContain(
      'resource_metadata="https://mail.example.com/.well-known/oauth-protected-resource"',
    );
  });

  it("enforces granted scopes in tools/list and tools/call", async () => {
    const readOnlyToken = await seedOAuthToken("mail:read");
    const init = await mcpReq(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      },
      readOnlyToken,
    );
    expect(init.status).toBe(200);
    expect(
      (await init.json<{ result: { protocolVersion: string } }>()).result
        .protocolVersion,
    ).toBe("2025-06-18");

    // Notification returns 202 with empty body.
    const notif = await mcpReq(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      readOnlyToken,
    );
    expect(notif.status).toBe(202);

    // tools/list hides write and send tools from a read-only token.
    const listRes = await (
      await mcpReq(
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        readOnlyToken,
      )
    ).json<{ result: { tools: { name: string }[] } }>();
    expect(listRes.result.tools.map((t) => t.name)).toEqual([
      "list_mailboxes",
      "list_messages",
      "get_message",
    ]);

    // Calling a send tool with a read-only token returns 403 insufficient_scope.
    const forbidden = await mcpReq(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "send_email",
          arguments: {
            from: "inbox@example.com",
            to: ["friend@example.net"],
            subject: "Hi",
            text: "Hello",
          },
        },
      },
      readOnlyToken,
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("WWW-Authenticate")).toContain(
      'error="insufficient_scope"',
    );
    expect(forbidden.headers.get("WWW-Authenticate")).toContain(
      'scope="mail:send"',
    );
  });

  it("reads, organizes, sends, and replies to mail via MCP tools", async () => {
    await seedMailbox();
    const token = await seedOAuthToken("mail:read mail:write mail:send");
    const mailbox = (await findMailbox(env, "inbox@example.com"))!;

    const rawHtmlMail = new TextEncoder().encode(
      [
        "From: Alice <alice@example.net>",
        "Reply-To: Support <support@example.net>",
        "To: inbox+github@example.com, Bob <bob@example.net>",
        "Cc: Carol <carol@example.net>",
        "Message-ID: <thread-root@example.net>",
        "Subject: Daily Check",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<html><body><p>Hello from <b>Alice</b>!</p></body></html>",
      ].join("\r\n"),
    );
    const saved = await storeInbound(
      env,
      mailbox,
      rawHtmlMail.buffer,
      "alice@example.net",
      "inbox+github@example.com",
    );

    const call = async <T>(
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const res = await mcpReq(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        },
        token,
      );
      expect(res.status).toBe(200);
      const body = await res.json<{
        result: { isError?: boolean; structuredContent: T };
      }>();
      expect(body.result.isError).toBeUndefined();
      return body.result.structuredContent;
    };

    const mailboxes = await call<{
      mailboxes: { email: string; unread_count: number; can_send: boolean }[];
    }>("list_mailboxes");
    expect(mailboxes.mailboxes).toHaveLength(1);
    expect(mailboxes.mailboxes[0]).toMatchObject({
      email: "inbox@example.com",
      unread_count: 1,
      can_send: true,
    });

    const listed = await call<{
      total: number;
      items: { id: string; subject: string; is_read: boolean }[];
    }>("list_messages", {
      folder: "inbox",
      unread_only: true,
      mailbox: "inbox@example.com",
    });
    expect(listed.total).toBe(1);
    expect(listed.items[0].id).toBe(saved.id);
    expect(listed.items[0].is_read).toBe(false);

    // get_message extracts readable text for HTML-only mail and can mark read.
    const detail = await call<{
      body_text: string;
      is_read: boolean;
      reply_to_addresses: string[];
    }>("get_message", { message_id: saved.id, mark_read: true });
    expect(detail.body_text).toBe("Hello from Alice !");
    expect(detail.is_read).toBe(true);
    expect(detail.reply_to_addresses).toEqual(["support@example.net"]);

    // update_message stars the message.
    await call("update_message", { message_id: saved.id, is_starred: true });
    expect(
      await env.DB.prepare("SELECT is_starred FROM messages WHERE id=?")
        .bind(saved.id)
        .first("is_starred"),
    ).toBe(1);

    // reply_email (reply_all) respects Reply-To, excludes own +tag alias, and sets thread headers.
    const resendSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) =>
        init?.method === "POST"
          ? Response.json({ id: "provider-mcp-1" })
          : Response.json({ message_id: "<reply-1@example.com>" }),
      );
    const replied = await call<{
      id: string;
      to: string[];
      cc: string[];
      subject: string;
    }>("reply_email", {
      message_id: saved.id,
      text: "Thanks, received!",
      reply_all: true,
      idempotency_key: "mcp-reply-key-1",
    });
    expect(replied.subject).toBe("Re: Daily Check");
    expect(replied.to).toEqual(["support@example.net", "bob@example.net"]);
    expect(replied.cc).toEqual(["carol@example.net"]);
    const postCall = resendSpy.mock.calls.find(
      ([, init]) => init?.method === "POST",
    )!;
    const sentPayload = JSON.parse(String(postCall[1]!.body)) as {
      headers: Record<string, string>;
      text: string;
    };
    expect(sentPayload.headers["In-Reply-To"]).toBe(
      "<thread-root@example.net>",
    );
    expect(sentPayload.headers.References).toBe("<thread-root@example.net>");
    expect(sentPayload.text).toContain("Thanks, received!");
    expect(sentPayload.text).toContain("Hello from Alice !");

    // send_email works with sender email and records an outbound message in D1.
    const sent = await call<{ id: string; status: string }>("send_email", {
      from: "inbox@example.com",
      to: ["digest@example.net"],
      subject: "Daily summary",
      text: "All caught up.",
      idempotency_key: "mcp-send-key-1",
    });
    expect(sent.status).toBe("sent");
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) FROM messages WHERE direction='outbound'",
      ).first("COUNT(*)"),
    ).toBe(2);
  });
});

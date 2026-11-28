import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { ResendCheckResult } from "../src/shared/types";
import { mailboxAuthorization, mailboxRequest } from "./mailbox-fixtures";

async function seedDomains() {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO domains(id,name,status,receiving_enabled,sending_enabled,created_at,updated_at) VALUES('d1','verified.example','active',1,1,1,1)",
    ),
    env.DB.prepare(
      "INSERT INTO domains(id,name,status,receiving_enabled,sending_enabled,created_at,updated_at) VALUES('d2','pending.example','receiving',1,0,1,1)",
    ),
    env.DB.prepare(
      "INSERT INTO domains(id,name,status,receiving_enabled,sending_enabled,created_at,updated_at) VALUES('d3','missing.example','pending',0,0,1,1)",
    ),
    env.DB.prepare(
      "INSERT INTO domains(id,name,status,receiving_enabled,sending_enabled,created_at,updated_at) VALUES('d4','disabled.example','active',1,1,1,1)",
    ),
  ]);
}

describe("Resend configuration check", () => {
  it("matches Folio domains against Resend verification and sending capabilities", async () => {
    const headers = await mailboxAuthorization();
    await seedDomains();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        data: [
          {
            name: "VERIFIED.example",
            status: "verified",
            capabilities: { sending: "enabled", receiving: "disabled" },
          },
          {
            name: "pending.example",
            status: "pending",
            capabilities: { sending: "enabled" },
          },
          {
            name: "disabled.example",
            status: "verified",
            capabilities: { sending: "disabled" },
          },
        ],
      }),
    );

    const response = await mailboxRequest("/settings/check-resend", {
      method: "POST",
      headers,
    });
    expect(response.status).toBe(200);
    const body = await response.json<ResendCheckResult>();
    expect(body).toEqual({
      ok: true,
      keyStatus: "valid",
      domains: [
        {
          id: "d4",
          name: "disabled.example",
          folioSendingEnabled: true,
          resendStatus: "verified",
          resendSendingEnabled: false,
          ready: false,
        },
        {
          id: "d3",
          name: "missing.example",
          folioSendingEnabled: false,
          resendStatus: null,
          resendSendingEnabled: null,
          ready: false,
        },
        {
          id: "d2",
          name: "pending.example",
          folioSendingEnabled: false,
          resendStatus: "pending",
          resendSendingEnabled: true,
          ready: false,
        },
        {
          id: "d1",
          name: "verified.example",
          folioSendingEnabled: true,
          resendStatus: "verified",
          resendSendingEnabled: true,
          ready: true,
        },
      ],
    });
  });

  it("recognizes valid sending-only API keys that cannot list domains", async () => {
    const headers = await mailboxAuthorization();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json(
        {
          name: "restricted_api_key",
          message: "This API key is restricted to only send emails",
        },
        { status: 401 },
      ),
    );
    const response = await mailboxRequest("/settings/check-resend", {
      method: "POST",
      headers,
    });
    expect(response.status).toBe(200);
    const body = await response.json<ResendCheckResult>();
    expect(body).toMatchObject({
      ok: true,
      keyStatus: "sending_only",
      domains: [],
    });
  });

  it("reports invalid API keys and upstream failures cleanly", async () => {
    const headers = await mailboxAuthorization();
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json(
          { name: "validation_error", message: "API key is invalid" },
          { status: 401 },
        ),
      )
      .mockRejectedValueOnce(new Error("Network timeout"));

    const invalid = await (
      await mailboxRequest("/settings/check-resend", {
        method: "POST",
        headers,
      })
    ).json<ResendCheckResult>();
    expect(invalid).toMatchObject({
      ok: false,
      keyStatus: "invalid",
      detail: "API key is invalid",
    });

    const error = await (
      await mailboxRequest("/settings/check-resend", {
        method: "POST",
        headers,
      })
    ).json<ResendCheckResult>();
    expect(error).toMatchObject({
      ok: false,
      keyStatus: "error",
      detail: "Network timeout",
    });
  });
});

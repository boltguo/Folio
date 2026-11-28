import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/server/index";
import { verifyBearerToken } from "../src/server/services/oauth";

async function req(path: string, init: RequestInit = {}) {
  const context = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://mail.example.com${path}`, init),
    env,
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

async function pkcePair(verifier = "a".repeat(64)) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  const challenge = btoa(String.fromCharCode(...digest))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return { verifier, challenge };
}

function extractInputValue(html: string, name: string): string {
  const match = html.match(
    new RegExp(`name="${name}"\\s+value="([^"]*)"`, "i"),
  );
  return match?.[1] || "";
}

describe("OAuth 2.1 + PKCE + DCR", () => {
  it("exposes RFC 9728 protected resource and RFC 8414 authorization server metadata", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await req(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource: "https://mail.example.com/mcp",
        authorization_servers: ["https://mail.example.com"],
        scopes_supported: ["mail:read", "mail:write", "mail:send"],
        bearer_methods_supported: ["header"],
      });
    }
    const asMeta = await (
      await req("/.well-known/oauth-authorization-server")
    ).json<Record<string, unknown>>();
    expect(asMeta).toMatchObject({
      issuer: "https://mail.example.com",
      authorization_endpoint: "https://mail.example.com/oauth/authorize",
      token_endpoint: "https://mail.example.com/oauth/token",
      registration_endpoint: "https://mail.example.com/oauth/register",
      revocation_endpoint: "https://mail.example.com/oauth/revoke",
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("validates redirect_uris during dynamic client registration", async () => {
    for (const badUri of [
      "javascript:alert(1)",
      "http://evil.example/cb",
      "https://client.example/cb#frag",
    ]) {
      const res = await req("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Bad Client",
          redirect_uris: [badUri],
        }),
      });
      expect(res.status).toBe(400);
    }

    const ok = await req("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Desktop",
        redirect_uris: [
          "https://claude.ai/api/mcp/auth_callback",
          "http://127.0.0.1:43123/callback",
          "cursor://anysphere.cursor-mcp/oauth",
        ],
      }),
    });
    expect(ok.status).toBe(201);
    const registered = await ok.json<{
      client_id: string;
      token_endpoint_auth_method: string;
      client_secret?: string;
    }>();
    expect(registered.client_id).toMatch(/^folio_/);
    expect(registered.token_endpoint_auth_method).toBe("none");
    expect(registered.client_secret).toBeUndefined();
  });

  it("completes login, selective scope consent, PKCE code exchange, refresh rotation, and revocation", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const registered = await (
      await req("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Scheduled Agent",
          redirect_uris: [redirectUri],
        }),
      })
    ).json<{ client_id: string }>();

    const { verifier, challenge } = await pkcePair("v".repeat(50));
    const authQuery = new URLSearchParams({
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: redirectUri,
      state: "xyz-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://mail.example.com/mcp",
    });

    // Unauthenticated GET renders login screen.
    const loginPage = await req(`/oauth/authorize?${authQuery}`);
    expect(loginPage.status).toBe(200);
    expect(await loginPage.text()).toContain('name="step" value="login"');

    // Submit admin credentials (bootstraps first admin via env.ADMIN_EMAIL/ADMIN_PASSWORD).
    const loginForm = new URLSearchParams({
      client_id: registered.client_id,
      redirect_uri: redirectUri,
      state: "xyz-state",
      scope: "",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://mail.example.com/mcp",
      step: "login",
      email: env.ADMIN_EMAIL!,
      password: env.ADMIN_PASSWORD!,
    });
    const consentResponse = await req("/oauth/authorize", {
      method: "POST",
      headers: {
        Origin: "https://mail.example.com",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: loginForm.toString(),
    });
    expect(consentResponse.status).toBe(200);
    const cookie = consentResponse.headers.get("Set-Cookie")!.split(";")[0];
    const consentHtml = await consentResponse.text();
    expect(consentHtml).toContain("Scheduled Agent");
    const csrf = extractInputValue(consentHtml, "csrf");
    expect(csrf).toBeTruthy();

    // Approve ONLY mail:read and mail:write (deliberately leave mail:send unchecked).
    const approveForm = new URLSearchParams({
      client_id: registered.client_id,
      redirect_uri: redirectUri,
      state: "xyz-state",
      scope: "",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://mail.example.com/mcp",
      step: "consent",
      csrf,
      decision: "approve",
    });
    approveForm.append("granted_scope", "mail:read");
    approveForm.append("granted_scope", "mail:write");

    const approved = await req("/oauth/authorize", {
      method: "POST",
      headers: {
        Origin: "https://mail.example.com",
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: approveForm.toString(),
    });
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe(redirectUri);
    expect(location.searchParams.get("state")).toBe("xyz-state");
    const code = location.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // Wrong PKCE verifier fails and consumes the one-time authorization code.
    const badVerifier = await req("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code,
        code_verifier: "wrong".repeat(12),
      }).toString(),
    });
    expect(badVerifier.status).toBe(400);

    // Approve a fresh code and exchange it with the matching verifier.
    const approved2 = await req("/oauth/authorize", {
      method: "POST",
      headers: {
        Origin: "https://mail.example.com",
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: approveForm.toString(),
    });
    const code2 = new URL(approved2.headers.get("Location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await req("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code: code2,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json<{
      access_token: string;
      refresh_token: string;
      token_type: string;
      scope: string;
    }>();
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.scope).toBe("mail:read mail:write");

    const verified = await verifyBearerToken(
      env,
      `Bearer ${tokens.access_token}`,
    );
    expect(verified?.scopes.has("mail:read")).toBe(true);
    expect(verified?.scopes.has("mail:write")).toBe(true);
    expect(verified?.scopes.has("mail:send")).toBe(false);

    // Refresh token rejects scope escalation.
    const escalated = await req("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: registered.client_id,
        refresh_token: tokens.refresh_token,
        scope: "mail:read mail:send",
      }).toString(),
    });
    expect(escalated.status).toBe(400);
    expect((await escalated.json<{ error: string }>()).error).toBe(
      "invalid_scope",
    );

    // Refresh token rotates both access and refresh tokens cleanly.
    const refreshedRes = await req("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: registered.client_id,
        refresh_token: tokens.refresh_token,
        scope: "mail:read",
      }).toString(),
    });
    expect(refreshedRes.status).toBe(200);
    const refreshed = await refreshedRes.json<{
      access_token: string;
      refresh_token: string;
      scope: string;
    }>();
    expect(refreshed.scope).toBe("mail:read");
    expect(refreshed.access_token).not.toBe(tokens.access_token);
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);

    // Old refresh token can no longer be reused.
    const replayRefresh = await req("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: registered.client_id,
        refresh_token: tokens.refresh_token,
      }).toString(),
    });
    expect(replayRefresh.status).toBe(400);

    // Revoking invalidates the active access token immediately.
    const revokeRes = await req("/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshed.access_token }).toString(),
    });
    expect(revokeRes.status).toBe(200);
    expect(
      await verifyBearerToken(env, `Bearer ${refreshed.access_token}`),
    ).toBeNull();

    // Denying consent redirects with access_denied.
    const denyForm = new URLSearchParams({
      client_id: registered.client_id,
      redirect_uri: redirectUri,
      state: "deny-state",
      scope: "",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "",
      step: "consent",
      csrf,
      decision: "deny",
    });
    const denied = await req("/oauth/authorize", {
      method: "POST",
      headers: {
        Origin: "https://mail.example.com",
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: denyForm.toString(),
    });
    expect(denied.status).toBe(302);
    const deniedUrl = new URL(denied.headers.get("Location")!);
    expect(deniedUrl.searchParams.get("error")).toBe("access_denied");
    expect(deniedUrl.searchParams.get("state")).toBe("deny-state");
  });

  it("lists active OAuth grants in Settings and allows admin revocation", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const registered = await (
      await req("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Daily Digest Bot",
          redirect_uris: [redirectUri],
        }),
      })
    ).json<{ client_id: string }>();

    const { verifier, challenge } = await pkcePair("s".repeat(50));
    const loginRes = await req("/oauth/authorize", {
      method: "POST",
      headers: {
        Origin: "https://mail.example.com",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        state: "s1",
        scope: "",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "https://mail.example.com/mcp",
        step: "login",
        email: env.ADMIN_EMAIL!,
        password: env.ADMIN_PASSWORD!,
      }).toString(),
    });
    const cookie = loginRes.headers.get("Set-Cookie")!.split(";")[0];
    const csrf = extractInputValue(await loginRes.text(), "csrf");

    const approveBody = new URLSearchParams({
      client_id: registered.client_id,
      redirect_uri: redirectUri,
      state: "s1",
      scope: "",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://mail.example.com/mcp",
      step: "consent",
      csrf,
      decision: "approve",
    });
    approveBody.append("granted_scope", "mail:read");
    const approved = await req("/oauth/authorize", {
      method: "POST",
      headers: {
        Origin: "https://mail.example.com",
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: approveBody.toString(),
    });
    const code = new URL(approved.headers.get("Location")!).searchParams.get(
      "code",
    )!;
    const tokens = await (
      await req("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: registered.client_id,
          redirect_uri: redirectUri,
          code,
          code_verifier: verifier,
        }).toString(),
      })
    ).json<{ access_token: string }>();

    const settingsBefore = await (
      await req("/api/v1/settings", {
        headers: { Cookie: cookie },
      })
    ).json<{
      oauthGrants: Array<{ id: string; client_name: string; scope: string }>;
    }>();
    const grant = settingsBefore.oauthGrants.find(
      (g) => g.client_name === "Daily Digest Bot",
    );
    expect(grant).toBeDefined();
    expect(grant?.scope).toBe("mail:read");

    const delRes = await req(`/api/v1/settings/oauth-grants/${grant!.id}`, {
      method: "DELETE",
      headers: {
        Origin: "https://mail.example.com",
        Cookie: cookie,
      },
    });
    expect(delRes.status).toBe(200);

    const settingsAfter = await (
      await req("/api/v1/settings", {
        headers: { Cookie: cookie },
      })
    ).json<{ oauthGrants: Array<{ id: string }> }>();
    expect(settingsAfter.oauthGrants.some((g) => g.id === grant!.id)).toBe(
      false,
    );
    expect(
      await verifyBearerToken(env, `Bearer ${tokens.access_token}`),
    ).toBeNull();
  });

  it("omits form-action CSP restriction for OAuth redirects and bounces cross-site GETs once to reuse SameSite=Strict sessions", async () => {
    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/folio";
    const registered = await (
      await req("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Google",
          redirect_uris: [redirectUri],
        }),
      })
    ).json<{ client_id: string }>();

    const { challenge } = await pkcePair("g".repeat(50));
    const authQuery = new URLSearchParams({
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: redirectUri,
      state: "google-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });

    // Cross-site navigation without cookie triggers a one-time same-origin meta refresh.
    const crossSite = await req(`/oauth/authorize?${authQuery}`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSite.status).toBe(200);
    const csp = crossSite.headers.get("Content-Security-Policy") || "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("form-action");
    const bounceHtml = await crossSite.text();
    expect(bounceHtml).toContain('http-equiv="refresh"');
    expect(bounceHtml).toContain("_same_site=1");

    // Following the bounce without a cookie renders the login form instead of looping.
    authQuery.set("_same_site", "1");
    const afterBounce = await req(`/oauth/authorize?${authQuery}`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(afterBounce.status).toBe(200);
    const loginHtml = await afterBounce.text();
    expect(loginHtml).not.toContain('http-equiv="refresh"');
    expect(loginHtml).toContain('name="step" value="login"');
  });
});

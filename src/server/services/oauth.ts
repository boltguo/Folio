import type { Env } from "../types";
import { now, sessionDigest } from "../lib";

export const OAUTH_SCOPES = ["mail:read", "mail:write", "mail:send"] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

export const ACCESS_TOKEN_TTL = 3600;
export const REFRESH_TOKEN_TTL = 90 * 24 * 3600;
export const AUTH_CODE_TTL = 300;

const blockedSchemes = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
]);

export function appOrigin(env: Env, requestUrl: string): string {
  return (env.APP_ORIGIN || new URL(requestUrl).origin).replace(/\/$/, "");
}

export function parseScopes(raw?: string | null): OAuthScope[] {
  if (!raw) return [];
  const valid = new Set<string>(OAUTH_SCOPES);
  const out: OAuthScope[] = [];
  for (const part of raw.trim().split(/\s+/)) {
    if (valid.has(part) && !out.includes(part as OAuthScope))
      out.push(part as OAuthScope);
  }
  return out;
}

export function validateRedirectUri(value: string): boolean {
  if (!value || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  const protocol = url.protocol.toLowerCase();
  if (blockedSchemes.has(protocol)) return false;
  if (protocol === "https:") return !!url.hostname;
  if (protocol === "http:") {
    return (
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]"
    );
  }
  // Allow native desktop custom URI schemes (e.g. cursor://, claude://, vscode://).
  return /^[a-z][a-z0-9+.-]*:$/.test(protocol);
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyPkceS256(
  verifier: string,
  challenge: string,
): Promise<boolean> {
  if (
    verifier.length < 43 ||
    verifier.length > 128 ||
    !/^[A-Za-z0-9._~-]+$/.test(verifier) ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)
  )
    return false;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return constantTimeEqual(base64Url(digest), challenge);
}

export async function signOAuthCsrf(
  sessionHash: string,
  clientId: string,
  secret: string,
  bucket = Math.floor(now() / 900),
): Promise<string> {
  return sessionDigest(
    `oauth_csrf:${sessionHash}:${clientId}:${bucket}`,
    secret,
  );
}

export async function verifyOAuthCsrf(
  token: string,
  sessionHash: string,
  clientId: string,
  secret: string,
): Promise<boolean> {
  if (!token) return false;
  const currentBucket = Math.floor(now() / 900);
  for (const bucket of [currentBucket, currentBucket - 1]) {
    const expected = await signOAuthCsrf(sessionHash, clientId, secret, bucket);
    if (constantTimeEqual(token, expected)) return true;
  }
  return false;
}

export interface SessionInfo {
  adminId: string;
  sessionHash: string;
}

export async function authenticateSessionCookie(
  env: Env,
  cookieHeader?: string | null,
): Promise<SessionInfo | null> {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return null;
  const token = cookieHeader
    ?.split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith("folio_session="))
    ?.slice("folio_session=".length);
  if (!token) return null;
  const sessionHash = await sessionDigest(token, env.SESSION_SECRET);
  const session = await env.DB.prepare(
    "SELECT admin_id,expires_at FROM sessions WHERE id_hash=?",
  )
    .bind(sessionHash)
    .first<{ admin_id: string; expires_at: number }>();
  if (!session || session.expires_at <= now()) return null;
  return { adminId: session.admin_id, sessionHash };
}

export interface BearerAuth {
  tokenId: string;
  clientId: string;
  adminId: string;
  scope: string;
  scopes: Set<OAuthScope>;
  resource: string | null;
}

export async function verifyBearerToken(
  env: Env,
  authHeader?: string | null,
): Promise<BearerAuth | null> {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return null;
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) return null;
  const rawToken = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!rawToken) return null;
  const tokenHash = await sessionDigest(rawToken, env.SESSION_SECRET);
  const row = await env.DB.prepare(
    `SELECT id,client_id,admin_id,scope,resource,expires_at,last_used_at,revoked_at
     FROM oauth_tokens WHERE access_token_hash=?`,
  )
    .bind(tokenHash)
    .first<{
      id: string;
      client_id: string;
      admin_id: string;
      scope: string;
      resource: string | null;
      expires_at: number;
      last_used_at: number | null;
      revoked_at: number | null;
    }>();
  const t = now();
  if (!row || row.revoked_at !== null || row.expires_at <= t) return null;
  if (!row.last_used_at || t - row.last_used_at >= 60) {
    try {
      await env.DB.prepare("UPDATE oauth_tokens SET last_used_at=? WHERE id=?")
        .bind(t, row.id)
        .run();
    } catch (error) {
      console.warn("oauth_last_used_update_failed", { tokenId: row.id, error });
    }
  }
  const scopes = new Set(parseScopes(row.scope));
  return {
    tokenId: row.id,
    clientId: row.client_id,
    adminId: row.admin_id,
    scope: row.scope,
    scopes,
    resource: row.resource,
  };
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function wwwAuthenticateHeader(
  origin: string,
  options: { error?: string; description?: string; scope?: string } = {},
): string {
  const parts = [
    `realm="folio"`,
    `resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
  ];
  if (options.error) parts.push(`error="${options.error}"`);
  if (options.description)
    parts.push(
      `error_description="${options.description.replaceAll('"', "'")}"`,
    );
  parts.push(`scope="${options.scope || OAUTH_SCOPES.join(" ")}"`);
  return `Bearer ${parts.join(", ")}`;
}

import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Env, Variables } from "../types";
import {
  hashPassword,
  id,
  now,
  parseList,
  randomToken,
  sessionDigest,
  sha256,
  verifyPassword,
} from "../lib";
import { setSessionCookie } from "../middleware/auth";
import { emailAddress, password } from "../validation";
import {
  ACCESS_TOKEN_TTL,
  appOrigin,
  AUTH_CODE_TTL,
  authenticateSessionCookie,
  escapeHtml,
  OAUTH_SCOPES,
  parseScopes,
  REFRESH_TOKEN_TTL,
  signOAuthCsrf,
  validateRedirectUri,
  verifyOAuthCsrf,
  verifyPkceS256,
  type OAuthScope,
} from "../services/oauth";

type AppEnv = { Bindings: Env; Variables: Variables };

interface OAuthClientRow {
  client_id: string;
  client_secret_hash: string | null;
  client_name: string;
  redirect_uris: string;
  token_endpoint_auth_method: string;
}

interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
}

const app = new Hono<AppEnv>();

function setOAuthCors(c: Context<AppEnv>) {
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  c.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
}

app.options("/.well-known/*", (c) => {
  setOAuthCors(c);
  return c.body(null, 204);
});
app.options("/oauth/*", (c) => {
  setOAuthCors(c);
  return c.body(null, 204);
});

app.get("/.well-known/oauth-protected-resource", (c) => {
  setOAuthCors(c);
  const origin = appOrigin(c.env, c.req.url);
  return c.json({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
  });
});

app.get("/.well-known/oauth-protected-resource/mcp", (c) => {
  setOAuthCors(c);
  const origin = appOrigin(c.env, c.req.url);
  return c.json({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
  });
});

app.get("/.well-known/oauth-authorization-server", (c) => {
  setOAuthCors(c);
  const origin = appOrigin(c.env, c.req.url);
  return c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: [
      "none",
      "client_secret_post",
      "client_secret_basic",
    ],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [...OAUTH_SCOPES],
  });
});

const registerInput = z.object({
  client_name: z.string().trim().max(100).optional(),
  redirect_uris: z.array(z.string().trim().min(1)).min(1).max(10),
  token_endpoint_auth_method: z
    .enum(["none", "client_secret_post", "client_secret_basic"])
    .optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().max(200).optional(),
});

async function checkRateLimit(
  env: Env,
  prefix: string,
  ip: string,
  maxAttempts: number,
): Promise<number | null> {
  const t = now();
  const key = await sha256(`${prefix}:${ip}`);
  await env.DB.prepare("DELETE FROM login_attempts WHERE expires_at <= ?")
    .bind(t)
    .run();
  const attempt = await env.DB.prepare(
    `INSERT INTO login_attempts(key, attempts, expires_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET attempts=attempts+1
     RETURNING attempts, expires_at`,
  )
    .bind(key, t + 900)
    .first<{ attempts: number; expires_at: number }>();
  if (attempt && attempt.attempts > maxAttempts)
    return Math.max(1, attempt.expires_at - t);
  return null;
}

app.post(
  "/oauth/register",
  bodyLimit({
    maxSize: 16 * 1024,
    onError: (c) =>
      c.json(
        { error: "invalid_client_metadata", error_description: "Too large" },
        413,
      ),
  }),
  async (c) => {
    setOAuthCors(c);
    if (!c.env.SESSION_SECRET || c.env.SESSION_SECRET.length < 32)
      return c.json(
        {
          error: "server_error",
          error_description: "SESSION_SECRET is not configured",
        },
        503,
      );
    const retryAfter = await checkRateLimit(
      c.env,
      "oauth_dcr",
      c.req.header("CF-Connecting-IP") || "local",
      20,
    );
    if (retryAfter !== null) {
      c.header("Retry-After", String(retryAfter));
      return c.json(
        {
          error: "invalid_request",
          error_description: "Too many client registrations. Try again later.",
        },
        429,
      );
    }
    let parsed: z.infer<typeof registerInput>;
    try {
      parsed = registerInput.parse(await c.req.json());
    } catch {
      return c.json(
        {
          error: "invalid_client_metadata",
          error_description: "Invalid dynamic client registration payload",
        },
        400,
      );
    }
    if (!parsed.redirect_uris.every(validateRedirectUri))
      return c.json(
        {
          error: "invalid_redirect_uri",
          error_description:
            "Every redirect_uri must use HTTPS, loopback HTTP, or a safe native URI scheme without fragments",
        },
        400,
      );

    const authMethod = parsed.token_endpoint_auth_method || "none";
    const clientId = `folio_${randomToken(16)}`;
    const clientName = parsed.client_name || "MCP Client";
    const clientSecret =
      authMethod === "none" ? null : `folio_cs_${randomToken(32)}`;
    const clientSecretHash = clientSecret
      ? await sessionDigest(clientSecret, c.env.SESSION_SECRET)
      : null;
    const t = now();

    // Clean up old unused DCR clients without tokens so open registration cannot bloat D1.
    await c.env.DB.prepare(
      `DELETE FROM oauth_clients WHERE created_at < ?
       AND NOT EXISTS (SELECT 1 FROM oauth_tokens WHERE client_id=oauth_clients.client_id)`,
    )
      .bind(t - 30 * 24 * 3600)
      .run();

    await c.env.DB.prepare(
      `INSERT INTO oauth_clients(client_id,client_secret_hash,client_name,redirect_uris,token_endpoint_auth_method,created_at)
       VALUES(?,?,?,?,?,?)`,
    )
      .bind(
        clientId,
        clientSecretHash,
        clientName,
        JSON.stringify(parsed.redirect_uris),
        authMethod,
        t,
      )
      .run();

    return c.json(
      {
        client_id: clientId,
        client_id_issued_at: t,
        client_name: clientName,
        redirect_uris: parsed.redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: authMethod,
        ...(clientSecret
          ? { client_secret: clientSecret, client_secret_expires_at: 0 }
          : {}),
      },
      201,
    );
  },
);

function isChinese(c: Context<AppEnv>): boolean {
  return /\bzh\b/i.test(c.req.header("Accept-Language") || "");
}

function renderHtml(
  c: Context<AppEnv>,
  title: string,
  body: string,
  status = 200,
  extraHead = "",
) {
  c.header("Cache-Control", "no-store");
  c.header("X-Frame-Options", "DENY");
  c.header("X-Content-Type-Options", "nosniff");
  // Omit form-action: Chromium enforces form-action across 302 OAuth callback
  // redirects and downstream client hops, blocking valid consent submissions.
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  const html = `<!doctype html>
<html lang="${isChinese(c) ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${extraHead}
<title>${escapeHtml(title)} — Folio</title>
<style>
  :root{color-scheme:light dark;--bg:#f8fafc;--card:#ffffff;--fg:#0f172a;--muted:#475569;--border:#e2e8f0;--accent:#2563eb;--accent-fg:#ffffff;--warn-bg:#fef3c7;--warn-fg:#92400e;--err-bg:#fee2e2;--err-fg:#991b1b}
  @media (prefers-color-scheme:dark){:root{--bg:#0b1120;--card:#111827;--fg:#f8fafc;--muted:#94a3b8;--border:#1f2937;--accent:#3b82f6;--accent-fg:#ffffff;--warn-bg:#451a03;--warn-fg:#fcd34d;--err-bg:#450a0a;--err-fg:#fca5a5}}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.6 system-ui,-apple-system,sans-serif}
  .card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:28px;box-shadow:0 12px 30px rgba(0,0,0,.08)}
  h1{margin:0 0 6px;font-size:19px;line-height:1.35}
  .sub{margin:0 0 20px;color:var(--muted);font-size:13px;word-break:break-word}
  .client-box{padding:12px 14px;border-radius:10px;border:1px solid var(--border);margin-bottom:18px;font-size:13px}
  .client-box strong{display:block;font-size:14px}
  .client-box span{color:var(--muted);font-size:12px;word-break:break-all}
  label.field{display:block;margin-bottom:14px;font-size:13px;font-weight:500}
  input[type=email],input[type=password]{display:block;width:100%;margin-top:6px;padding:10px 12px;border-radius:8px;border:1px solid var(--border);background:transparent;color:var(--fg);font:inherit}
  .scope{display:flex;align-items:flex-start;gap:10px;padding:11px 12px;border:1px solid var(--border);border-radius:10px;margin-bottom:10px;cursor:pointer}
  .scope input{margin-top:3px;width:16px;height:16px;accent-color:var(--accent);flex-shrink:0}
  .scope b{display:block;font-size:13px}
  .scope small{display:block;color:var(--muted);font-size:12px;margin-top:2px}
  .warn{display:block;margin-top:6px;padding:6px 8px;border-radius:6px;background:var(--warn-bg);color:var(--warn-fg);font-size:11px}
  .err{padding:10px 12px;border-radius:8px;background:var(--err-bg);color:var(--err-fg);font-size:13px;margin-bottom:16px}
  .actions{display:flex;gap:10px;margin-top:20px}
  button{flex:1;padding:10px 14px;border-radius:8px;font:500 14px/1.2 inherit;cursor:pointer;border:1px solid var(--border);background:transparent;color:var(--fg)}
  button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
  .meta{margin-top:16px;color:var(--muted);font-size:12px;text-align:center}
</style>
</head>
<body><main class="card">${body}</main></body>
</html>`;
  return c.html(html, status as 200 | 400 | 401 | 403 | 429 | 503);
}

function hiddenFields(params: AuthorizeParams): string {
  const entries: [string, string][] = [
    ["client_id", params.clientId],
    ["redirect_uri", params.redirectUri],
    ["state", params.state],
    ["scope", params.scope],
    ["code_challenge", params.codeChallenge],
    ["code_challenge_method", params.codeChallengeMethod],
    ["resource", params.resource],
  ];
  return entries
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`,
    )
    .join("");
}

function redirectHost(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    return url.host || url.protocol;
  } catch {
    return redirectUri;
  }
}

function renderLoginPage(
  c: Context<AppEnv>,
  client: OAuthClientRow,
  params: AuthorizeParams,
  error = "",
  status = 200,
) {
  const zh = isChinese(c);
  const title = zh ? "登录 Folio 以继续授权" : "Sign in to Folio to authorize";
  const body = `
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(
      zh
        ? "请先使用 Folio 管理员账号登录，再选择要授予该 MCP 客户端的权限。"
        : "Sign in as the Folio administrator before choosing which permissions to grant.",
    )}</p>
    <div class="client-box">
      <strong>${escapeHtml(client.client_name || "MCP Client")}</strong>
      <span>${escapeHtml(redirectHost(params.redirectUri))}</span>
    </div>
    ${error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : ""}
    <form method="post" action="/oauth/authorize">
      ${hiddenFields(params)}
      <input type="hidden" name="step" value="login">
      <label class="field">${zh ? "管理员邮箱" : "Administrator email"}
        <input type="email" name="email" autocomplete="username" required>
      </label>
      <label class="field">${zh ? "密码" : "Password"}
        <input type="password" name="password" autocomplete="current-password" required>
      </label>
      <div class="actions">
        <button type="submit" class="primary">${zh ? "登录并继续" : "Sign in and continue"}</button>
      </div>
    </form>`;
  return renderHtml(c, title, body, status);
}

function renderConsentPage(
  c: Context<AppEnv>,
  client: OAuthClientRow,
  params: AuthorizeParams,
  csrfToken: string,
  checkedScopes?: OAuthScope[],
  error = "",
  status = 200,
) {
  const zh = isChinese(c);
  const requested = parseScopes(params.scope);
  const selected = new Set<OAuthScope>(
    checkedScopes ?? (requested.length ? requested : [...OAUTH_SCOPES]),
  );
  const title = zh ? "授权 MCP 客户端访问邮箱" : "Authorize MCP client";
  const scopeCopy: Record<
    OAuthScope,
    { label: string; desc: string; warn?: string }
  > = zh
    ? {
        "mail:read": {
          label: "读取邮件（mail:read）",
          desc: "查看邮箱列表、搜索并读取邮件正文与附件信息。",
        },
        "mail:write": {
          label: "整理邮件（mail:write）",
          desc: "标记已读/未读、星标、归档与移入回收站（不含彻底删除）。",
        },
        "mail:send": {
          label: "发送与回复邮件（mail:send）",
          desc: "以你的自定义邮箱发送新邮件或回复来信。",
          warn: "注意：允许外部 AI 自动发信时，请留意来信中的提示词注入风险。",
        },
      }
    : {
        "mail:read": {
          label: "Read mail (mail:read)",
          desc: "List mailboxes, search messages, and read message content.",
        },
        "mail:write": {
          label: "Organize mail (mail:write)",
          desc: "Mark read/unread, star, archive, and move messages to Trash (never permanently deletes).",
        },
        "mail:send": {
          label: "Send & reply (mail:send)",
          desc: "Send new emails and reply from your enabled custom-domain mailboxes.",
          warn: "Note: granting send access lets this AI client send mail on your behalf.",
        },
      };

  const checkboxes = OAUTH_SCOPES.map((scope) => {
    const info = scopeCopy[scope];
    return `<label class="scope">
      <input type="checkbox" name="granted_scope" value="${scope}"${selected.has(scope) ? " checked" : ""}>
      <span>
        <b>${escapeHtml(info.label)}</b>
        <small>${escapeHtml(info.desc)}</small>
        ${info.warn ? `<span class="warn">${escapeHtml(info.warn)}</span>` : ""}
      </span>
    </label>`;
  }).join("");

  const body = `
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(
      zh
        ? "勾选允许该客户端使用的权限，后续可随时在 Folio「设置」中撤销。"
        : "Choose which permissions to grant. You can revoke access anytime in Folio Settings.",
    )}</p>
    <div class="client-box">
      <strong>${escapeHtml(client.client_name || "MCP Client")}</strong>
      <span>${escapeHtml(redirectHost(params.redirectUri))}</span>
    </div>
    ${error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : ""}
    <form method="post" action="/oauth/authorize">
      ${hiddenFields(params)}
      <input type="hidden" name="step" value="consent">
      <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
      ${checkboxes}
      <div class="actions">
        <button type="submit" name="decision" value="deny">${zh ? "拒绝" : "Deny"}</button>
        <button type="submit" name="decision" value="approve" class="primary">${zh ? "允许授权" : "Authorize"}</button>
      </div>
    </form>
    <p class="meta">${escapeHtml(
      zh
        ? "授权采用 OAuth 2.1 + PKCE，支持定时任务通过刷新令牌自动续期。"
        : "Protected with OAuth 2.1 + PKCE and rotating refresh tokens.",
    )}</p>`;
  return renderHtml(c, title, body, status);
}

async function validateAuthorizeRequest(
  env: Env,
  raw: {
    responseType: string;
    clientId: string;
    redirectUri: string;
    state: string;
    scope: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    resource: string;
  },
): Promise<
  | { ok: true; client: OAuthClientRow; params: AuthorizeParams }
  | { ok: false; message: string; status: number }
> {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32)
    return {
      ok: false,
      message: "SESSION_SECRET is not configured",
      status: 503,
    };
  if (raw.responseType !== "code")
    return {
      ok: false,
      message: "Unsupported response_type (expected code)",
      status: 400,
    };
  if (!raw.clientId || !raw.redirectUri)
    return {
      ok: false,
      message: "Missing required client_id or redirect_uri",
      status: 400,
    };
  const client = await env.DB.prepare(
    "SELECT client_id,client_secret_hash,client_name,redirect_uris,token_endpoint_auth_method FROM oauth_clients WHERE client_id=?",
  )
    .bind(raw.clientId)
    .first<OAuthClientRow>();
  if (!client)
    return { ok: false, message: "Unknown OAuth client_id", status: 400 };
  const allowedUris = parseList(client.redirect_uris);
  if (!allowedUris.includes(raw.redirectUri))
    return {
      ok: false,
      message: "redirect_uri does not match registered client",
      status: 400,
    };
  if (
    raw.codeChallengeMethod !== "S256" ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(raw.codeChallenge)
  )
    return {
      ok: false,
      message: "A valid PKCE S256 code_challenge is required",
      status: 400,
    };
  return {
    ok: true,
    client,
    params: {
      clientId: raw.clientId,
      redirectUri: raw.redirectUri,
      state: raw.state,
      scope: raw.scope,
      codeChallenge: raw.codeChallenge,
      codeChallengeMethod: raw.codeChallengeMethod,
      resource: raw.resource,
    },
  };
}

function renderSameSiteBounce(c: Context<AppEnv>, nextPath: string) {
  const zh = isChinese(c);
  const title = zh ? "正在检查登录状态…" : "Checking your Folio session…";
  const body = `
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(
      zh
        ? "正在确认浏览器中已有的 Folio 登录状态，请稍候。"
        : "Confirming your existing Folio session. You will be redirected automatically.",
    )}</p>
    <p class="meta"><a href="${escapeHtml(nextPath)}">${escapeHtml(
      zh ? "如果没有自动跳转，点此继续" : "Continue",
    )}</a></p>
  `;
  return renderHtml(
    c,
    title,
    body,
    200,
    `<meta http-equiv="refresh" content="0;url=${escapeHtml(nextPath)}">`,
  );
}

app.get("/oauth/authorize", async (c) => {
  const checked = await validateAuthorizeRequest(c.env, {
    responseType: c.req.query("response_type") || "",
    clientId: c.req.query("client_id") || "",
    redirectUri: c.req.query("redirect_uri") || "",
    state: c.req.query("state") || "",
    scope: c.req.query("scope") || "",
    codeChallenge: c.req.query("code_challenge") || "",
    codeChallengeMethod: c.req.query("code_challenge_method") || "",
    resource: c.req.query("resource") || "",
  });
  if (!checked.ok)
    return renderHtml(
      c,
      isChinese(c) ? "授权请求无效" : "Invalid authorization request",
      `<h1>${escapeHtml(isChinese(c) ? "授权请求无效" : "Invalid authorization request")}</h1><div class="err">${escapeHtml(checked.message)}</div>`,
      checked.status,
    );
  const session = await authenticateSessionCookie(
    c.env,
    c.req.header("Cookie"),
  );
  if (!session) {
    // SameSite=Strict cookies are withheld on initial cross-site top-level GETs.
    // A single same-origin meta-refresh turns the navigation same-origin without
    // weakening SameSite=Strict, so already-signed-in users skip re-login.
    const url = new URL(c.req.url);
    if (
      c.req.header("Sec-Fetch-Site") === "cross-site" &&
      !url.searchParams.has("_same_site")
    ) {
      url.searchParams.set("_same_site", "1");
      return renderSameSiteBounce(c, `/oauth/authorize?${url.searchParams}`);
    }
    return renderLoginPage(c, checked.client, checked.params);
  }
  const csrf = await signOAuthCsrf(
    session.sessionHash,
    checked.client.client_id,
    c.env.SESSION_SECRET,
  );
  return renderConsentPage(c, checked.client, checked.params, csrf);
});

app.post(
  "/oauth/authorize",
  bodyLimit({
    maxSize: 16 * 1024,
    onError: (c) => c.text("Request body is too large", 413),
  }),
  async (c) => {
    const origin = c.req.header("Origin");
    const expectedOrigin = appOrigin(c.env, c.req.url);
    if (origin && origin !== expectedOrigin)
      return renderHtml(
        c,
        "Forbidden",
        `<div class="err">Invalid request origin</div>`,
        403,
      );
    const form = await c.req.formData();
    const field = (name: string) => {
      const value = form.get(name);
      return typeof value === "string" ? value : "";
    };
    const checked = await validateAuthorizeRequest(c.env, {
      responseType: "code",
      clientId: field("client_id"),
      redirectUri: field("redirect_uri"),
      state: field("state"),
      scope: field("scope"),
      codeChallenge: field("code_challenge"),
      codeChallengeMethod: field("code_challenge_method"),
      resource: field("resource"),
    });
    if (!checked.ok)
      return renderHtml(
        c,
        "Invalid request",
        `<div class="err">${escapeHtml(checked.message)}</div>`,
        checked.status,
      );

    const step = field("step");
    const zh = isChinese(c);

    if (step === "login") {
      const retryAfter = await checkRateLimit(
        c.env,
        "/api/v1/auth/login",
        c.req.header("CF-Connecting-IP") || "local",
        10,
      );
      if (retryAfter !== null) {
        c.header("Retry-After", String(retryAfter));
        return renderLoginPage(
          c,
          checked.client,
          checked.params,
          zh
            ? "尝试次数过多，请在 15 分钟后重试。"
            : "Too many attempts. Try again in 15 minutes.",
          429,
        );
      }
      const parsedEmail = emailAddress.safeParse(field("email"));
      const rawPassword = field("password");
      if (!parsedEmail.success || !rawPassword || rawPassword.length > 256)
        return renderLoginPage(
          c,
          checked.client,
          checked.params,
          zh ? "邮箱或密码不正确。" : "Invalid email or password.",
          401,
        );
      const email = parsedEmail.data.toLowerCase();
      let admin = await c.env.DB.prepare(
        "SELECT id,password_hash FROM admins WHERE email=?",
      )
        .bind(email)
        .first<{ id: string; password_hash: string }>();
      if (!admin) {
        const count = await c.env.DB.prepare(
          "SELECT COUNT(*) n FROM admins",
        ).first<{ n: number }>();
        if (
          count?.n === 0 &&
          email === c.env.ADMIN_EMAIL?.trim().toLowerCase() &&
          rawPassword === c.env.ADMIN_PASSWORD
        ) {
          password.parse(rawPassword);
          const adminId = id();
          const passwordHash = await hashPassword(rawPassword);
          await c.env.DB.prepare(
            "INSERT INTO admins(id,email,password_hash,created_at) VALUES(?,?,?,?) ON CONFLICT(email) DO NOTHING",
          )
            .bind(adminId, email, passwordHash, now())
            .run();
          admin = await c.env.DB.prepare(
            "SELECT id,password_hash FROM admins WHERE email=?",
          )
            .bind(email)
            .first<{ id: string; password_hash: string }>();
        }
      }
      if (!admin || !(await verifyPassword(rawPassword, admin.password_hash)))
        return renderLoginPage(
          c,
          checked.client,
          checked.params,
          zh ? "邮箱或密码不正确。" : "Invalid email or password.",
          401,
        );

      const token = randomToken();
      const t = now();
      const sessionHash = await sessionDigest(token, c.env.SESSION_SECRET);
      await c.env.DB.batch([
        c.env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(t),
        c.env.DB.prepare(
          "INSERT INTO sessions(id_hash,admin_id,expires_at,created_at) VALUES(?,?,?,?)",
        ).bind(sessionHash, admin.id, t + 2592000, t),
      ]);
      c.header(
        "Set-Cookie",
        setSessionCookie(token, new URL(c.req.url).protocol === "https:"),
      );
      const csrf = await signOAuthCsrf(
        sessionHash,
        checked.client.client_id,
        c.env.SESSION_SECRET,
      );
      return renderConsentPage(c, checked.client, checked.params, csrf);
    }

    if (step !== "consent")
      return renderHtml(
        c,
        "Invalid request",
        `<div class="err">Unsupported authorization step</div>`,
        400,
      );

    const session = await authenticateSessionCookie(
      c.env,
      c.req.header("Cookie"),
    );
    if (!session) return renderLoginPage(c, checked.client, checked.params);
    const csrfOk = await verifyOAuthCsrf(
      field("csrf"),
      session.sessionHash,
      checked.client.client_id,
      c.env.SESSION_SECRET,
    );
    if (!csrfOk) {
      const freshCsrf = await signOAuthCsrf(
        session.sessionHash,
        checked.client.client_id,
        c.env.SESSION_SECRET,
      );
      return renderConsentPage(
        c,
        checked.client,
        checked.params,
        freshCsrf,
        undefined,
        zh
          ? "授权页面已过期，请重新确认。"
          : "Authorization form expired. Please try again.",
        400,
      );
    }

    const redirect = new URL(checked.params.redirectUri);
    if (field("decision") !== "approve") {
      redirect.searchParams.set("error", "access_denied");
      if (checked.params.state)
        redirect.searchParams.set("state", checked.params.state);
      return c.redirect(redirect.toString(), 302);
    }

    const grantedScopes = parseScopes(
      form
        .getAll("granted_scope")
        .filter((item): item is string => typeof item === "string")
        .join(" "),
    );
    if (!grantedScopes.length) {
      const freshCsrf = await signOAuthCsrf(
        session.sessionHash,
        checked.client.client_id,
        c.env.SESSION_SECRET,
      );
      return renderConsentPage(
        c,
        checked.client,
        checked.params,
        freshCsrf,
        [],
        zh
          ? "请至少勾选一项权限。"
          : "Select at least one permission to authorize.",
        400,
      );
    }

    const code = randomToken(32);
    const t = now();
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").bind(t),
      c.env.DB.prepare(
        `INSERT INTO oauth_codes(code_hash,client_id,admin_id,redirect_uri,code_challenge,scope,resource,expires_at,created_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      ).bind(
        await sessionDigest(code, c.env.SESSION_SECRET),
        checked.client.client_id,
        session.adminId,
        checked.params.redirectUri,
        checked.params.codeChallenge,
        grantedScopes.join(" "),
        checked.params.resource || null,
        t + AUTH_CODE_TTL,
        t,
      ),
    ]);

    redirect.searchParams.set("code", code);
    if (checked.params.state)
      redirect.searchParams.set("state", checked.params.state);
    return c.redirect(redirect.toString(), 302);
  },
);

async function parseTokenBody(
  c: Context<AppEnv>,
): Promise<Record<string, string>> {
  const contentType = c.req.header("Content-Type") || "";
  if (contentType.includes("application/json")) {
    const json = (await c.req.json()) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(json || {}))
      if (typeof v === "string") out[k] = v;
    return out;
  }
  const text = new TextDecoder().decode(await c.req.arrayBuffer());
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

function parseBasicAuth(
  header?: string | null,
): { clientId: string; clientSecret: string } | null {
  if (!header || !/^Basic\s+/i.test(header)) return null;
  try {
    const decoded = atob(header.replace(/^Basic\s+/i, "").trim());
    const colon = decoded.indexOf(":");
    if (colon <= 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, colon)),
      clientSecret: decodeURIComponent(decoded.slice(colon + 1)),
    };
  } catch {
    return null;
  }
}

async function authenticateClient(
  c: Context<AppEnv>,
  body: Record<string, string>,
): Promise<OAuthClientRow | null> {
  const basic = parseBasicAuth(c.req.header("Authorization"));
  const clientId = basic?.clientId || body.client_id || "";
  const clientSecret = basic?.clientSecret || body.client_secret || "";
  if (!clientId) return null;
  const client = await c.env.DB.prepare(
    "SELECT client_id,client_secret_hash,client_name,redirect_uris,token_endpoint_auth_method FROM oauth_clients WHERE client_id=?",
  )
    .bind(clientId)
    .first<OAuthClientRow>();
  if (!client) return null;
  if (client.client_secret_hash) {
    if (!clientSecret) return null;
    const digest = await sessionDigest(clientSecret, c.env.SESSION_SECRET);
    if (digest !== client.client_secret_hash) return null;
  }
  return client;
}

app.post(
  "/oauth/token",
  bodyLimit({
    maxSize: 16 * 1024,
    onError: (c) =>
      c.json({ error: "invalid_request", error_description: "Too large" }, 413),
  }),
  async (c) => {
    setOAuthCors(c);
    if (!c.env.SESSION_SECRET || c.env.SESSION_SECRET.length < 32)
      return c.json({ error: "server_error" }, 503);

    let body: Record<string, string>;
    try {
      body = await parseTokenBody(c);
    } catch {
      return c.json({ error: "invalid_request" }, 400);
    }

    const client = await authenticateClient(c, body);
    if (!client)
      return c.json(
        {
          error: "invalid_client",
          error_description: "Client authentication failed",
        },
        401,
      );

    const grantType = body.grant_type;
    const t = now();

    if (grantType === "authorization_code") {
      const code = body.code || "";
      const redirectUri = body.redirect_uri || "";
      const codeVerifier = body.code_verifier || "";
      if (!code || !redirectUri || !codeVerifier)
        return c.json(
          {
            error: "invalid_request",
            error_description: "Missing code, redirect_uri or code_verifier",
          },
          400,
        );
      const codeHash = await sessionDigest(code, c.env.SESSION_SECRET);
      const record = await c.env.DB.prepare(
        `UPDATE oauth_codes SET used_at=? WHERE code_hash=? AND used_at IS NULL
         RETURNING client_id,admin_id,redirect_uri,code_challenge,scope,resource,expires_at`,
      )
        .bind(t, codeHash)
        .first<{
          client_id: string;
          admin_id: string;
          redirect_uri: string;
          code_challenge: string;
          scope: string;
          resource: string | null;
          expires_at: number;
        }>();
      if (
        !record ||
        record.expires_at <= t ||
        record.client_id !== client.client_id ||
        record.redirect_uri !== redirectUri ||
        !(await verifyPkceS256(codeVerifier, record.code_challenge))
      )
        return c.json(
          {
            error: "invalid_grant",
            error_description: "Invalid, expired, or already used code",
          },
          400,
        );

      const accessToken = `folio_at_${randomToken(32)}`;
      const refreshToken = `folio_rt_${randomToken(32)}`;
      await c.env.DB.prepare(
        `INSERT INTO oauth_tokens(id,client_id,admin_id,access_token_hash,refresh_token_hash,scope,resource,expires_at,refresh_expires_at,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
        .bind(
          id(),
          client.client_id,
          record.admin_id,
          await sessionDigest(accessToken, c.env.SESSION_SECRET),
          await sessionDigest(refreshToken, c.env.SESSION_SECRET),
          record.scope,
          record.resource,
          t + ACCESS_TOKEN_TTL,
          t + REFRESH_TOKEN_TTL,
          t,
        )
        .run();

      return c.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL,
        refresh_token: refreshToken,
        scope: record.scope,
      });
    }

    if (grantType === "refresh_token") {
      const refreshToken = body.refresh_token || "";
      if (!refreshToken)
        return c.json(
          {
            error: "invalid_request",
            error_description: "Missing refresh_token",
          },
          400,
        );
      const refreshHash = await sessionDigest(
        refreshToken,
        c.env.SESSION_SECRET,
      );
      const existing = await c.env.DB.prepare(
        `SELECT id,client_id,scope,refresh_expires_at,revoked_at
         FROM oauth_tokens WHERE refresh_token_hash=?`,
      )
        .bind(refreshHash)
        .first<{
          id: string;
          client_id: string;
          scope: string;
          refresh_expires_at: number;
          revoked_at: number | null;
        }>();
      if (
        !existing ||
        existing.revoked_at !== null ||
        existing.refresh_expires_at <= t ||
        existing.client_id !== client.client_id
      )
        return c.json(
          {
            error: "invalid_grant",
            error_description: "Invalid or expired refresh token",
          },
          400,
        );

      let nextScope = existing.scope;
      if (body.scope?.trim()) {
        const granted = new Set(parseScopes(existing.scope));
        const requestedParts = body.scope.trim().split(/\s+/);
        if (
          !requestedParts.length ||
          !requestedParts.every((part) => granted.has(part as OAuthScope))
        )
          return c.json(
            {
              error: "invalid_scope",
              error_description:
                "Requested scope exceeds previously granted scope",
            },
            400,
          );
        nextScope = [...new Set(requestedParts)].join(" ");
      }

      const newAccessToken = `folio_at_${randomToken(32)}`;
      const newRefreshToken = `folio_rt_${randomToken(32)}`;
      const rotated = await c.env.DB.prepare(
        `UPDATE oauth_tokens
         SET access_token_hash=?,refresh_token_hash=?,scope=?,expires_at=?,refresh_expires_at=?
         WHERE id=? AND refresh_token_hash=? AND revoked_at IS NULL
         RETURNING id`,
      )
        .bind(
          await sessionDigest(newAccessToken, c.env.SESSION_SECRET),
          await sessionDigest(newRefreshToken, c.env.SESSION_SECRET),
          nextScope,
          t + ACCESS_TOKEN_TTL,
          t + REFRESH_TOKEN_TTL,
          existing.id,
          refreshHash,
        )
        .first();
      if (!rotated)
        return c.json(
          {
            error: "invalid_grant",
            error_description: "Refresh token was already rotated or revoked",
          },
          400,
        );

      return c.json({
        access_token: newAccessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL,
        refresh_token: newRefreshToken,
        scope: nextScope,
      });
    }

    return c.json({ error: "unsupported_grant_type" }, 400);
  },
);

app.post(
  "/oauth/revoke",
  bodyLimit({
    maxSize: 8 * 1024,
    onError: (c) => c.json({ error: "invalid_request" }, 413),
  }),
  async (c) => {
    setOAuthCors(c);
    if (!c.env.SESSION_SECRET || c.env.SESSION_SECRET.length < 32)
      return c.json({ error: "server_error" }, 503);
    let body: Record<string, string>;
    try {
      body = await parseTokenBody(c);
    } catch {
      return c.json({ ok: true });
    }
    const token = body.token || "";
    if (token) {
      const digest = await sessionDigest(token, c.env.SESSION_SECRET);
      await c.env.DB.prepare(
        `UPDATE oauth_tokens SET revoked_at=?
         WHERE (access_token_hash=? OR refresh_token_hash=?) AND revoked_at IS NULL`,
      )
        .bind(now(), digest, digest)
        .run();
    }
    return c.json({ ok: true });
  },
);

export default app;

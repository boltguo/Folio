import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ZodError } from "zod";
import type { Env, Variables } from "../types";
import {
  appOrigin,
  verifyBearerToken,
  wwwAuthenticateHeader,
  type BearerAuth,
} from "../services/oauth";
import {
  callMcpTool,
  InsufficientScopeError,
  listToolsForAuth,
  McpToolError,
} from "../services/mcp";

type AppEnv = { Bindings: Env; Variables: Variables };

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const app = new Hono<AppEnv>();

function setMcpCors(c: Context<AppEnv>) {
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  c.header(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version",
  );
  c.header("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
}

app.options("/", (c) => {
  setMcpCors(c);
  return c.body(null, 204);
});

app.get("/", async (c) => {
  setMcpCors(c);
  const auth = await verifyBearerToken(c.env, c.req.header("Authorization"));
  if (!auth) {
    c.header(
      "WWW-Authenticate",
      wwwAuthenticateHeader(appOrigin(c.env, c.req.url)),
    );
    return c.json({ error: "Unauthorized" }, 401);
  }
  // Stateless Streamable HTTP server without server-initiated SSE stream.
  c.header("Allow", "POST, DELETE, OPTIONS");
  return c.body(null, 405);
});

app.delete("/", async (c) => {
  setMcpCors(c);
  const auth = await verifyBearerToken(c.env, c.req.header("Authorization"));
  if (!auth) {
    c.header(
      "WWW-Authenticate",
      wwwAuthenticateHeader(appOrigin(c.env, c.req.url)),
    );
    return c.json({ error: "Unauthorized" }, 401);
  }
  return c.body(null, 204);
});

async function handleJsonRpc(
  env: Env,
  auth: BearerAuth,
  req: JsonRpcRequest,
): Promise<JsonRpcResponse | null> {
  if (!req || typeof req !== "object" || req.jsonrpc !== "2.0" || !req.method) {
    return {
      jsonrpc: "2.0",
      id: req?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC request" },
    };
  }
  const isNotification = req.id === undefined;
  const id = req.id ?? null;

  if (
    req.method === "notifications/initialized" ||
    req.method === "notifications/cancelled"
  )
    return null;

  if (req.method === "initialize") {
    const clientVersion =
      typeof req.params?.protocolVersion === "string"
        ? req.params.protocolVersion
        : "";
    const protocolVersion = (
      SUPPORTED_PROTOCOL_VERSIONS as readonly string[]
    ).includes(clientVersion)
      ? clientVersion
      : "2025-03-26";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "folio-mail", version: "0.1.0" },
        instructions:
          "Folio personal custom-domain mailbox. Use list_mailboxes and list_messages to inspect mail, get_message to read content, update_message/batch_update_messages to organize, and send_email/reply_email to send.",
      },
    };
  }

  if (req.method === "ping") return { jsonrpc: "2.0", id, result: {} };

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: listToolsForAuth(auth) },
    };
  }

  if (req.method === "tools/call") {
    const toolName =
      typeof req.params?.name === "string" ? req.params.name : "";
    if (!toolName) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Missing tool name" },
      };
    }
    try {
      const output = await callMcpTool(
        env,
        auth,
        toolName,
        req.params?.arguments,
      );
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
          structuredContent: output,
        },
      };
    } catch (error) {
      if (error instanceof InsufficientScopeError) throw error;
      if (error instanceof ZodError) {
        const message = error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; ");
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Invalid arguments: ${message}` }],
          },
        };
      }
      if (error instanceof McpToolError) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: error.message }],
          },
        };
      }
      console.error("mcp_tool_error", { toolName, error });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: "Internal server error" }],
        },
      };
    }
  }

  if (isNotification) return null;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

app.post(
  "/",
  bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) =>
      c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Request body is too large" },
        },
        413,
      ),
  }),
  async (c) => {
    setMcpCors(c);
    const origin = appOrigin(c.env, c.req.url);
    const auth = await verifyBearerToken(c.env, c.req.header("Authorization"));
    if (!auth) {
      c.header(
        "WWW-Authenticate",
        wwwAuthenticateHeader(origin, {
          error: "invalid_token",
          description: "Missing or invalid Bearer access token",
        }),
      );
      return c.json({ error: "Unauthorized" }, 401);
    }

    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        },
        400,
      );
    }

    try {
      if (Array.isArray(payload)) {
        if (!payload.length || payload.length > 20)
          return c.json(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid JSON-RPC batch" },
            },
            400,
          );
        const responses: JsonRpcResponse[] = [];
        for (const item of payload) {
          const res = await handleJsonRpc(c.env, auth, item as JsonRpcRequest);
          if (res) responses.push(res);
        }
        return responses.length ? c.json(responses) : c.body(null, 202);
      }

      const response = await handleJsonRpc(
        c.env,
        auth,
        payload as JsonRpcRequest,
      );
      return response ? c.json(response) : c.body(null, 202);
    } catch (error) {
      if (error instanceof InsufficientScopeError) {
        c.header(
          "WWW-Authenticate",
          wwwAuthenticateHeader(origin, {
            error: "insufficient_scope",
            scope: error.requiredScope,
            description: error.message,
          }),
        );
        return c.json(
          {
            error: "insufficient_scope",
            required_scope: error.requiredScope,
          },
          403,
        );
      }
      throw error;
    }
  },
);

export default app;

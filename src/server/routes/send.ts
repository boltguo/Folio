import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Env, Variables } from "../types";
import {
  retryOutboundEmail,
  submitOutboundEmail,
  type SendResult,
} from "../services/outbound";

type AppEnv = { Bindings: Env; Variables: Variables };
const app = new Hono<AppEnv>();

function respond(
  c: {
    header: (name: string, value: string) => void;
    json: (data: unknown, status?: ContentfulStatusCode) => Response;
  },
  result: SendResult,
) {
  if (result.retryAfter !== undefined)
    c.header("Retry-After", String(result.retryAfter));
  return c.json(result.body, result.status as ContentfulStatusCode);
}

app.post("/", async (c) => {
  const clientKey = c.req.header("Idempotency-Key");
  if (!clientKey?.trim() || clientKey.trim().length > 200)
    return respond(c, await submitOutboundEmail(c.env, {}, clientKey));
  const result = await submitOutboundEmail(
    c.env,
    await c.req.json(),
    clientKey,
  );
  return respond(c, result);
});

app.post("/:id/retry", async (c) => {
  const result = await retryOutboundEmail(c.env, c.req.param("id"));
  return respond(c, result);
});

export default app;

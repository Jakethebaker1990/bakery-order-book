// ask-claude: lets the app read receipts, recipe cards and order photos with Claude.
// The Claude API key lives in Supabase (Edge Functions -> Secrets, name ANTHROPIC_API_KEY);
// it never reaches the browser or GitHub. Only signed-in team members can call this.
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2.119.1";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const EFFORT: Record<string, "low" | "medium" | "high"> = { quick: "low", default: "medium", complex: "high" };
const JSON_RULE =
  "Reply with only the JSON value that was asked for: no explanation, no markdown code fences.";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { code: "invalid_argument", message: "POST only" });

  // Signed-in team members only (the public anon key alone is not enough).
  const auth = req.headers.get("Authorization") ?? "";
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } },
  });
  const { data: who } = await sb.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
  if (!who?.user) return reply(401, { code: "not_granted", message: "Sign in to use this." });

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) return reply(503, { code: "not_granted", message: "Photo reading isn't set up yet." });

  let body: { mode?: string; input?: unknown; images?: { media_type: string; data: string }[]; modelTier?: string };
  try {
    body = await req.json();
  } catch {
    return reply(400, { code: "invalid_argument", message: "Bad request" });
  }
  const images = (body.images ?? []).slice(0, 10).map((im) => ({
    type: "image" as const,
    source: { type: "base64" as const, media_type: im.media_type as "image/jpeg", data: im.data },
  }));

  // Input is a prompt string, or a list of {role, content} turns ending on the user.
  type Turn = { role: "user" | "assistant"; content: string };
  const turns: Turn[] = typeof body.input === "string"
    ? [{ role: "user", content: body.input }]
    : Array.isArray(body.input) ? (body.input as Turn[]) : [];
  if (!turns.length || turns[turns.length - 1].role !== "user") {
    return reply(400, { code: "invalid_argument", message: "The last message must be from the user." });
  }
  const messages = turns.map((t, i) => {
    const last = i === turns.length - 1;
    const text = last && body.mode === "json" ? `${t.content}\n\n${JSON_RULE}` : t.content;
    return {
      role: t.role,
      content: last ? [...images, { type: "text" as const, text }] : [{ type: "text" as const, text }],
    };
  });

  const client = new Anthropic({ apiKey });
  try {
    const params = {
      model: "claude-opus-5-5",
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: EFFORT[body.modelTier ?? "default"] ?? "medium" },
      messages,
    };
    // deno-lint-ignore no-explicit-any
    const msg = await client.beta.messages.create(params as any);
    if (msg.stop_reason === "refusal") {
      return reply(422, { code: "refused", message: "Claude couldn't help with that one." });
    }
    const text = msg.content
      .filter((b: { type: string }) => b.type === "text")
      .map((b: { type: string; text?: string }) => b.text ?? "")
      .join("");
    return reply(200, { text, truncated: msg.stop_reason === "max_tokens" });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return reply(429, { code: "rate_limited", message: "Busy right now. Try again in a minute." });
    if (e instanceof Anthropic.AuthenticationError) return reply(503, { code: "not_granted", message: "The Claude API key in Supabase isn't working." });
    if (e instanceof Anthropic.APIError) return reply(502, { code: "unavailable", message: e.message });
    return reply(500, { code: "unavailable", message: "Something went wrong." });
  }
});

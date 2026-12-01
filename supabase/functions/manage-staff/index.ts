// manage-staff: lets the bakery owner invite, list and remove team accounts from inside the app.
// Only accounts marked as owner (app_metadata.role = "owner") can use it. It runs with the
// project's service key, which Supabase provides to server functions and never sends to browsers.
import { createClient } from "npm:@supabase/supabase-js@2.119.1";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { code: "invalid_argument", message: "POST only" });

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: who } = await admin.auth.getUser(token);
  const me = who?.user;
  if (!me) return reply(401, { code: "not_granted", message: "Sign in again." });
  if (me.app_metadata?.role !== "owner") {
    return reply(403, { code: "permission_denied", message: "Only the owner can manage team accounts." });
  }

  let body: { action?: string; email?: string; id?: string; redirectTo?: string };
  try {
    body = await req.json();
  } catch {
    return reply(400, { code: "invalid_argument", message: "Bad request" });
  }

  if (body.action === "list") {
    const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 500 });
    if (error) return reply(502, { code: "unavailable", message: error.message });
    const ids = data.users.map((u) => u.id);
    const { data: profs } = await admin.from("profiles").select("id,name").in("id", ids);
    const names = new Map((profs ?? []).map((p: { id: string; name: string }) => [p.id, p.name]));
    const people = data.users.map((u) => ({
      id: u.id,
      email: u.email ?? "",
      name: names.get(u.id) || (u.user_metadata?.name as string) || "",
      owner: u.app_metadata?.role === "owner",
      joined: !!u.last_sign_in_at,
      invitedAt: u.invited_at ?? u.created_at,
      lastSignIn: u.last_sign_in_at ?? null,
      you: u.id === me.id,
    }));
    people.sort((a, b) => Number(b.owner) - Number(a.owner) || (a.name || a.email).localeCompare(b.name || b.email));
    return reply(200, { people });
  }

  if (body.action === "invite") {
    const email = String(body.email ?? "").trim().toLowerCase();
    if (!EMAIL.test(email)) return reply(400, { code: "invalid_argument", message: "That doesn't look like an email address." });
    const { data: list } = await admin.auth.admin.listUsers({ page: 1, perPage: 500 });
    const existing = list?.users.find((u) => (u.email ?? "").toLowerCase() === email);
    if (existing?.last_sign_in_at) {
      return reply(409, { code: "already_exists", message: "That person already has an account." });
    }
    const { error } = await admin.auth.admin.inviteUserByEmail(email, { redirectTo: body.redirectTo });
    if (error && /not authorized|authorized address/i.test(error.message)) {
      return reply(422, {
        code: "email_not_set_up",
        message: "Supabase's built-in email only sends to your own address. Set up email sending in Supabase (Authentication → Emails → SMTP), then try again.",
      });
    }
    if (error) {
      const rate = /rate|too many|limit/i.test(error.message);
      return reply(rate ? 429 : 502, {
        code: rate ? "rate_limited" : "unavailable",
        message: rate ? "Too many emails sent recently. Wait an hour and try again." : error.message,
      });
    }
    return reply(200, { ok: true, resent: !!existing });
  }

  if (body.action === "remove") {
    const id = String(body.id ?? "");
    if (!id) return reply(400, { code: "invalid_argument", message: "Missing account." });
    if (id === me.id) return reply(400, { code: "invalid_argument", message: "You can't remove your own account." });
    const { data: target } = await admin.auth.admin.getUserById(id);
    if (target?.user?.app_metadata?.role === "owner") {
      return reply(400, { code: "invalid_argument", message: "Owner accounts can't be removed here." });
    }
    const { error } = await admin.auth.admin.deleteUser(id);
    if (error) return reply(502, { code: "unavailable", message: error.message });
    return reply(200, { ok: true });
  }

  return reply(400, { code: "invalid_argument", message: "Unknown action." });
});

import type { Config, Context } from "@netlify/server";
import Anthropic from "@anthropic-ai/sdk";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db/index.ts";
import { chats, settings, visitors } from "../../db/schema.ts";

const anthropic = new Anthropic();

const CHAT_MODEL = "claude-sonnet-5-5";
const ILLUSTRATION_MODEL = "claude-opus-5-5";

const MAX_HISTORY = 20;
const MAX_TEXT = 8_000;
const MAX_IMAGE_CHARS = 4_000_000; // ~3 MB base64 photo
const MAX_CHAT_JSON = 1_500_000; // stored transcript size cap per chat
const MAX_CHATS_LISTED = 200;

type AuthUser = { id: string; email: string; name: string; admin: boolean };

// ---------- helpers ----------

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

const fail = (status: number, error: string) => json({ error }, status);

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

const identityUrl = (req: Request) => `${new URL(req.url).origin}/.netlify/identity`;

// Short-lived cache so every request doesn't round-trip to Identity.
const authCache = new Map<string, { user: AuthUser; until: number }>();

// Validates the signed-in visitor's token with Netlify Identity and returns who they are.
async function getAuthUser(req: Request): Promise<AuthUser | null> {
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || null;
  const token = bearer || readCookie(req, "nf_jwt");
  if (!token) return null;

  const cached = authCache.get(token);
  if (cached && cached.until > Date.now()) return cached.user;

  try {
    const res = await fetch(`${identityUrl(req)}/user`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const u = await res.json();
    const roles: string[] = u?.app_metadata?.roles ?? [];
    const user: AuthUser = {
      id: String(u.id),
      email: String(u.email ?? ""),
      name: String(u.user_metadata?.full_name || u.user_metadata?.name || u.email || "User"),
      admin: roles.includes("admin"),
    };
    if (authCache.size > 1000) authCache.clear();
    authCache.set(token, { user, until: Date.now() + 60_000 });
    return user;
  } catch {
    return null;
  }
}

async function getConfig() {
  const [row] = await db.select().from(settings).where(eq(settings.id, "config"));
  return { prompt: row?.prompt ?? "", banner: row?.banner ?? "", paused: row?.paused ?? false };
}

const clip = (s: unknown, n: number) => (typeof s === "string" ? s.slice(0, n) : "");

// ---------- route handlers ----------

async function me(user: AuthUser) {
  const cfg = await getConfig();
  await db
    .insert(visitors)
    .values({ userId: user.id, email: user.email, name: user.name, visits: 1 })
    .onConflictDoUpdate({
      target: visitors.userId,
      set: { visits: sql`${visitors.visits} + 1`, lastSeen: new Date(), email: user.email, name: user.name },
    });
  return json({
    user: { id: user.id, email: user.email, name: user.name },
    admin: user.admin,
    config: { banner: cfg.banner, paused: cfg.paused, ...(user.admin ? { prompt: cfg.prompt } : {}) },
  });
}

async function listChats(user: AuthUser) {
  const rows = await db
    .select()
    .from(chats)
    .where(eq(chats.userId, user.id))
    .orderBy(desc(chats.updatedAt))
    .limit(MAX_CHATS_LISTED);
  return json(
    rows.map((r) => ({ id: r.id, title: r.title, ts: r.updatedAt.getTime(), m: r.messages })),
  );
}

async function saveChat(user: AuthUser, id: string, req: Request) {
  if (!/^[\w-]{6,64}$/.test(id)) return fail(400, "Invalid chat id");
  const raw = await req.text();
  if (raw.length > MAX_CHAT_JSON + 10_000) return fail(413, "Chat too large");
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(400, "Invalid JSON");
  }
  if (!Array.isArray(body?.messages)) return fail(400, "Missing messages");
  const messages = body.messages
    .filter((m: any) => m && (m.r === "user" || m.r === "assistant"))
    .map((m: any) => ({
      r: m.r,
      t: clip(m.t, 40_000),
      ...(typeof m.th === "string" && m.th.startsWith("data:image/") ? { th: m.th } : {}),
      ...(typeof m.svg === "string" && /^\s*<svg/i.test(m.svg) ? { svg: m.svg } : {}),
    }));
  const title = clip(body.title, 80) || "New chat";

  await db
    .insert(chats)
    .values({ id, userId: user.id, title, messages, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: chats.id,
      set: { title, messages, updatedAt: new Date() },
      setWhere: eq(chats.userId, user.id),
    });
  return json({ ok: true });
}

async function deleteChat(user: AuthUser, id: string) {
  await db.delete(chats).where(and(eq(chats.id, id), eq(chats.userId, user.id)));
  return json({ ok: true });
}

async function deleteAllChats(user: AuthUser) {
  await db.delete(chats).where(eq(chats.userId, user.id));
  return json({ ok: true });
}

const ILLUSTRATION_INSTRUCTIONS =
  "Return ONLY one complete SVG document (no markdown, no explanation). Use viewBox=\"0 0 1024 1024\", " +
  "rich layered composition, gradients, soft lighting, depth and fine detail. No scripts, no external links, " +
  "no text unless requested.";

async function chat(user: AuthUser, req: Request) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return fail(400, "Invalid JSON");
  }
  const cfg = await getConfig();
  if (cfg.paused && !user.admin) return fail(503, "paused");

  const mode = body?.mode === "img" ? "img" : "chat";
  const history: any[] = Array.isArray(body?.messages) ? body.messages.slice(-MAX_HISTORY) : [];
  const turns = history
    .map((m) => ({
      role: m?.role === "assistant" ? ("assistant" as const) : ("user" as const),
      content: clip(m?.content, MAX_TEXT) || "…",
    }));
  // Anthropic requires the conversation to start with a user turn.
  while (turns.length && turns[0].role === "assistant") turns.shift();
  if (!turns.length || turns[turns.length - 1].role !== "user") return fail(400, "Missing message");

  let system =
    "You are Tilor IA, a helpful, friendly AI assistant. Answer in the language the user writes in. " +
    "Use emojis from time to time, naturally and sparingly.";
  if (cfg.prompt) system += "\n\nAdditional instructions from the site owner:\n" + cfg.prompt;

  let messages: Anthropic.MessageParam[];
  let model = CHAT_MODEL;
  let maxTokens = 4096;

  if (mode === "img") {
    model = ILLUSTRATION_MODEL;
    maxTokens = 20_000;
    system = "You are an expert vector illustrator who writes clean, valid, detailed SVG.";
    messages = [
      {
        role: "user",
        content: `Create a stunning, high-quality illustration of: ${turns[turns.length - 1].content}\n${ILLUSTRATION_INSTRUCTIONS}`,
      },
    ];
  } else {
    // Merge consecutive same-role turns so the API accepts the conversation.
    messages = [];
    for (const t of turns) {
      const prev = messages[messages.length - 1];
      if (prev && prev.role === t.role) prev.content = `${prev.content}\n\n${t.content}`;
      else messages.push({ role: t.role, content: t.content });
    }
    const image = typeof body?.image === "string" ? body.image : null;
    if (image) {
      const match = image.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/);
      if (!match || image.length > MAX_IMAGE_CHARS) return fail(400, "Invalid photo");
      const last = messages[messages.length - 1];
      last.content = [
        { type: "image", source: { type: "base64", media_type: match[1] as "image/jpeg", data: match[2] } },
        { type: "text", text: String(last.content) },
      ];
    }
  }

  let stream: Awaited<ReturnType<typeof anthropic.messages.create>> & AsyncIterable<any>;
  try {
    stream = (await anthropic.messages.create({
      model,
      max_tokens: maxTokens,
      system,
      messages,
      stream: true,
    })) as any;
  } catch (e: any) {
    console.error("AI request failed", e?.status, e?.message);
    return fail(e?.status === 429 ? 429 : 502, e?.status === 429 ? "rate_limited" : "ai_error");
  }

  const enc = new TextEncoder();
  const line = (o: unknown) => enc.encode(JSON.stringify(o) + "\n");
  return new Response(
    new ReadableStream({
      async start(controller) {
        try {
          for await (const event of stream) {
            if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
              controller.enqueue(line({ d: event.delta.text }));
            }
          }
          controller.enqueue(line({ done: true }));
        } catch (e: any) {
          console.error("AI stream failed", e?.message);
          try {
            controller.enqueue(line({ error: "ai_error" }));
          } catch {}
        }
        try {
          controller.close();
        } catch {}
      },
      cancel() {
        (stream as any)?.controller?.abort?.();
      },
    }),
    { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

async function getAdminSettings() {
  return json(await getConfig());
}

async function saveAdminSettings(req: Request) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return fail(400, "Invalid JSON");
  }
  const values = {
    prompt: clip(body?.prompt, 4000),
    banner: clip(body?.banner, 300),
    paused: !!body?.paused,
    updatedAt: new Date(),
  };
  await db
    .insert(settings)
    .values({ id: "config", ...values })
    .onConflictDoUpdate({ target: settings.id, set: values });
  return json(values);
}

async function listVisitors() {
  const rows = await db.select().from(visitors).orderBy(desc(visitors.lastSeen)).limit(500);
  return json(rows.map((r) => ({ name: r.name, email: r.email, visits: r.visits, lastSeen: r.lastSeen })));
}

// ---------- router ----------

export default async (req: Request, _context: Context) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method;

  // Basic CSRF protection for state-changing requests: must come from this site.
  if (method !== "GET" && method !== "HEAD") {
    const origin = req.headers.get("origin");
    if (origin && origin !== url.origin) return fail(403, "Forbidden");
  }

  const user = await getAuthUser(req);
  if (!user) return fail(401, "Please sign in");

  try {
    if (path === "/api/me" && method === "GET") return await me(user);
    if (path === "/api/chats" && method === "GET") return await listChats(user);
    if (path === "/api/chats" && method === "DELETE") return await deleteAllChats(user);

    const chatMatch = path.match(/^\/api\/chats\/([^/]+)$/);
    if (chatMatch && method === "PUT") return await saveChat(user, decodeURIComponent(chatMatch[1]), req);
    if (chatMatch && method === "DELETE") return await deleteChat(user, decodeURIComponent(chatMatch[1]));

    if (path === "/api/chat" && method === "POST") return await chat(user, req);

    if (path.startsWith("/api/admin/")) {
      if (!user.admin) return fail(403, "Admins only");
      if (path === "/api/admin/settings" && method === "GET") return await getAdminSettings();
      if (path === "/api/admin/settings" && method === "PUT") return await saveAdminSettings(req);
      if (path === "/api/admin/users" && method === "GET") return await listVisitors();
    }

    return fail(404, "Not found");
  } catch (e: any) {
    console.error("Request failed", path, e?.message);
    return fail(500, "Server error");
  }
};

export const config: Config = {
  path: "/api/*",
};

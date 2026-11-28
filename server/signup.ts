// POST /auth/signup { username, password } -> 201 { email }
//
// Creates a username-only account (no email given at sign up). Supabase Auth
// needs an email on every account, so it gets a placeholder address
// (PLACEHOLDER_EMAIL_DOMAIN, same as src/online/authApi.ts) that's marked as
// already confirmed. That's why this runs here with the service-role key and
// not in the browser: the project keeps "Confirm email" on, so a browser
// sign up would try to send a confirmation email to the placeholder. Keeping
// confirmation on is what makes an email added later in Account settings
// need its confirmation link.
//
// The browser then logs in with the returned (placeholder) email. Sign ups
// that include a real email still go straight to Supabase from the browser.
//
// Usernames must be free (case-insensitive): the guard_new_username trigger
// (supabase/migrations/*_username_login.sql) refuses a taken one.

import type { IncomingMessage, ServerResponse } from "node:http";
import { admin } from "./supabase.ts";

const PLACEHOLDER_EMAIL_DOMAIN = "players.zenkake.invalid";
const USERNAME_MIN = 2; // same limits as src/online/profileApi.ts
const USERNAME_MAX = 20;
const PASSWORD_MIN = 6; // Supabase Auth's default minimum
const PASSWORD_MAX = 72; // bcrypt ignores anything longer
const MAX_BODY_BYTES = 4096;

// Accounts made through here skip Supabase's own sign-up rate limit, so this
// keeps one: at most SIGNUPS_PER_WINDOW new accounts per IP per window.
const SIGNUPS_PER_WINDOW = 5;
const WINDOW_MS = 60 * 60 * 1000;
const recentSignups = new Map<string, number[]>(); // ip -> times (ms)

function clientIp(req: IncomingMessage): string {
  // Railway sits in front of the server, so the real address is the first
  // hop in X-Forwarded-For.
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

function allowSignup(ip: string, now: number): boolean {
  const times = (recentSignups.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (times.length >= SIGNUPS_PER_WINDOW) {
    recentSignups.set(ip, times);
    return false;
  }
  times.push(now);
  recentSignups.set(ip, times);
  return true;
}

// Forget old entries now and then so the map doesn't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of recentSignups) {
    const kept = times.filter((t) => now - t < WINDOW_MS);
    if (kept.length) recentSignups.set(ip, kept);
    else recentSignups.delete(ip);
  }
}, WINDOW_MS).unref();

function readJson(req: IncomingMessage): Promise<unknown> {
  // Colyseus may already have parsed it.
  const parsed = (req as IncomingMessage & { body?: unknown }).body;
  if (parsed !== undefined) return Promise.resolve(typeof parsed === "string" ? JSON.parse(parsed || "{}") : parsed);
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (err) {
        reject(err as Error);
      }
    });
    req.on("error", reject);
  });
}

function cors(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin ?? "*");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function send(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

export function signupOptions(req: IncomingMessage, res: ServerResponse): void {
  cors(req, res);
  res.statusCode = 204;
  res.end();
}

export async function signup(req: IncomingMessage, res: ServerResponse): Promise<void> {
  cors(req, res);
  let body: unknown;
  try {
    body = await readJson(req);
  } catch {
    return send(res, 400, { error: "Bad request." });
  }
  const { username, password } = (body ?? {}) as { username?: unknown; password?: unknown };
  const name = typeof username === "string" ? username.trim() : "";
  if (name.length < USERNAME_MIN || name.length > USERNAME_MAX) {
    return send(res, 400, { error: `Pick a username of ${USERNAME_MIN} to ${USERNAME_MAX} characters.` });
  }
  if (typeof password !== "string" || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    return send(res, 400, { error: `The password needs ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.` });
  }
  if (!allowSignup(clientIp(req), Date.now())) {
    return send(res, 429, { error: "Too many new accounts from this network. Try again in an hour." });
  }

  const email = `${crypto.randomUUID()}@${PLACEHOLDER_EMAIL_DOMAIN}`;
  const { error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { username: name, tutorial_seen: false },
  });
  if (error) {
    // The taken-name trigger surfaces as a generic database error.
    if (/database error/i.test(error.message)) return send(res, 409, { error: "That username is taken. Pick another one." });
    console.error("signup failed:", error.message);
    return send(res, 400, { error: error.message });
  }
  send(res, 201, { email });
}

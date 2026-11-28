// Player accounts: sign up / log in / log out with a username + password
// (Supabase Auth). The username is kept in the user's metadata; it's both the
// display name and the login name (unique, case-insensitive). An email is
// optional: Supabase Auth needs one, so an account made without one gets a
// placeholder address (see PLACEHOLDER_EMAIL_DOMAIN) that the app never shows
// and never mails; the game server creates those accounts (server/signup.ts). Logging in with a username goes through the resolve_login
// database function (supabase/migrations/*_username_login.sql), which returns
// the account's login email only for the right password. The metadata also carries `tutorial_seen`: false on a
// fresh account until the player picks "Start tutorial" or "Skip" (absent on
// accounts made before the tutorial existed, which aren't asked), and
// `avatar_url`: the player's profile picture, if they've set one
// (profileApi.ts).

import type { User } from "@supabase/supabase-js";
import { supabase } from "./supabaseClient.ts";

// Must match the domain in supabase/migrations/*_username_login.sql.
export const PLACEHOLDER_EMAIL_DOMAIN = "players.zenkake.invalid";

const isPlaceholderEmail = (email: string): boolean => email.toLowerCase().endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`);

export interface Account {
  id: string;
  email: string; // the player's real email; "" when they haven't added one
  loginEmail: string; // the address Supabase Auth logs in with (may be the placeholder)
  pendingEmail: string | null; // an email added but not confirmed yet
  username: string;
  needsTutorialPrompt: boolean; // new account that hasn't answered the tutorial prompt yet
  avatarUrl: string | null; // profile picture; null = the default silhouette
  createdAt: string | null; // ISO time the account was made
}

export function toAccount(user: User | null | undefined): Account | null {
  if (!user || user.is_anonymous) return null;
  const loginEmail = user.email ?? "";
  const email = isPlaceholderEmail(loginEmail) ? "" : loginEmail;
  const pendingEmail = user.new_email && !isPlaceholderEmail(user.new_email) ? user.new_email : null;
  const username = (user.user_metadata?.["username"] as string | undefined) || email.split("@")[0] || "Player";
  const needsTutorialPrompt = user.user_metadata?.["tutorial_seen"] === false;
  const avatarUrl = (user.user_metadata?.["avatar_url"] as string | undefined) || null;
  return { id: user.id, email, loginEmail, pendingEmail, username, needsTutorialPrompt, avatarUrl, createdAt: user.created_at ?? null };
}

// Supabase's messages are fine as-is except for a couple of common ones.
function friendly(message: string): string {
  if (/invalid login credentials/i.test(message)) return "Wrong username or password.";
  if (/email not confirmed/i.test(message)) return "Confirm your email first (check your inbox), then log in.";
  if (/already registered|already been registered/i.test(message)) return "An account with that email already exists.";
  if (/username is taken/i.test(message)) return "That username is taken. Pick another one.";
  if (/could not find the function|does not exist/i.test(message)) {
    return "Username log in isn't set up on the server yet (missing the username login migration).";
  }
  return message;
}

// Is this username free? (Case-insensitive; the database has the final say.)
async function usernameAvailable(username: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("username_available", { name: username });
  if (error) throw new Error(friendly(error.message));
  return data === true;
}

// The game server (server/signup.ts) makes username-only accounts.
const GAME_SERVER_HTTP = (import.meta.env.VITE_COLYSEUS_URL ?? "ws://localhost:2567").replace(/^ws/, "http");

// email: optional ("" = none). Without one, the game server creates the
// account (with a placeholder email, already confirmed) and we log straight
// in. With one, it's a normal Supabase sign up; needsConfirmation = true when
// the project requires email confirmation: the account exists but there's no
// session until the link in the email is clicked.
export async function signUp(username: string, password: string, email: string): Promise<{ needsConfirmation: boolean }> {
  if (!(await usernameAvailable(username))) throw new Error(friendly("username is taken"));
  if (!email) {
    let res: Response;
    try {
      res = await fetch(`${GAME_SERVER_HTTP}/auth/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
    } catch {
      throw new Error("Couldn't reach the game server. Try again in a moment.");
    }
    const body = (await res.json().catch(() => ({}))) as { email?: string; error?: string };
    if (!res.ok || !body.email) throw new Error(body.error ?? "Couldn't create the account. Try again.");
    const { error } = await supabase.auth.signInWithPassword({ email: body.email, password });
    if (error) throw new Error(friendly(error.message));
    return { needsConfirmation: false };
  }
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { username, tutorial_seen: false }, emailRedirectTo: window.location.origin },
  });
  if (error) {
    // The taken-name trigger surfaces as a generic database error.
    if (/database error saving new user/i.test(error.message)) throw new Error(friendly("username is taken"));
    throw new Error(friendly(error.message));
  }
  // With confirmation on, signing up an already-registered email "succeeds"
  // but returns a user with no identities.
  if (data.user && data.user.identities?.length === 0) throw new Error(friendly("already registered"));
  return { needsConfirmation: !data.session };
}

// login: a username, or (for accounts that have one) an email.
export async function logIn(login: string, password: string): Promise<void> {
  let email = login;
  if (!login.includes("@")) {
    const { data, error } = await supabase.rpc("resolve_login", { login, password });
    if (error) throw new Error(friendly(error.message));
    if (typeof data !== "string" || !data) throw new Error(friendly("invalid login credentials"));
    email = data;
  }
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw new Error(friendly(error.message));
}

/**
 * Add (or change) the account's email. Supabase Auth sends a confirmation
 * link to the new address and the email only counts once it's clicked
 * (returns pending = true). Needs "Confirm email" on and "Secure email
 * change" off in the Supabase dashboard: with secure change on, Supabase
 * would also want a confirmation from the old address, which for a
 * username-only account is the placeholder nobody can open. If "Confirm
 * email" is off, Supabase saves it right away (pending = false).
 */
export async function setEmail(email: string): Promise<{ pending: boolean }> {
  const { data, error } = await supabase.auth.updateUser({ email }, { emailRedirectTo: window.location.origin });
  if (error) {
    if (/already|registered|exists/i.test(error.message)) throw new Error("That email is already used by another account.");
    throw new Error(friendly(error.message));
  }
  const pending = Boolean(data.user?.new_email);
  // Make useAuth pick up the change right away.
  await supabase.auth.refreshSession();
  return { pending };
}

export async function logOut(): Promise<void> {
  // "local": only this tab/browser. The default ("global") would also end
  // the account's remembered logins on every other device.
  const { error } = await supabase.auth.signOut({ scope: "local" });
  if (error) throw new Error(error.message);
}

// Called once the player has answered the new-account tutorial prompt, so it
// isn't shown again (on any device).
export async function markTutorialSeen(): Promise<void> {
  const { error } = await supabase.auth.updateUser({ data: { tutorial_seen: true } });
  if (error) throw new Error(error.message);
}

// Change the logged-in player's password. The current password is checked
// first by logging in with it again (Supabase's updateUser alone doesn't ask
// for it), which also counts as a fresh login for projects that require one
// before a password change.
// loginEmail: Account.loginEmail.
export async function changePassword(loginEmail: string, currentPassword: string, newPassword: string): Promise<void> {
  const { error: checkError } = await supabase.auth.signInWithPassword({ email: loginEmail, password: currentPassword });
  if (checkError) {
    throw new Error(/invalid login credentials/i.test(checkError.message) ? "Your current password is wrong." : checkError.message);
  }
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) {
    if (/should be different/i.test(error.message)) throw new Error("The new password must be different from the current one.");
    throw new Error(error.message);
  }
}

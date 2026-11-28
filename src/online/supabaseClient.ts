// The browser's one Supabase client, shared by online PvP (matchApi.ts) and
// the game-catalog load (main entry).
//
// Where the login is kept depends on the "Remember me" box (AuthScreen):
// - unchecked: sessionStorage, so every browser tab is its own player -- two
//   tabs on one machine can log in to two different accounts and play each
//   other for testing. A reload keeps you logged in; closing the tab logs
//   you out.
// - checked: localStorage, so this browser stays logged in after the tab or
//   browser is closed, until Log out (or the refresh token expires). New tabs
//   open already logged in to that account.
// Supabase keeps the session itself (a JWT access token plus a refresh token
// it renews automatically); this only picks the storage.

import { createClient, type SupabaseClient, type SupportedStorage } from "@supabase/supabase-js";

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;

export const onlineAvailable = Boolean(SUPABASE_URL && SUPABASE_KEY);

// supabase-js's default storage key: sb-<project ref>-auth-token.
const SESSION_KEY = SUPABASE_URL ? `sb-${new URL(SUPABASE_URL).hostname.split(".")[0]}-auth-token` : "";

// Per tab: is this tab's login the remembered one? A tab that already has
// its own login keeps it; otherwise it picks up a remembered one if there is.
let remembered = (() => {
  try {
    return !window.sessionStorage.getItem(SESSION_KEY) && Boolean(window.localStorage.getItem(SESSION_KEY));
  } catch {
    return false;
  }
})();

const active = (): Storage => (remembered ? window.localStorage : window.sessionStorage);

const authStorage: SupportedStorage = {
  getItem: (key) => active().getItem(key),
  setItem: (key, value) => active().setItem(key, value),
  removeItem: (key) => active().removeItem(key),
};

/**
 * Call right before logging in or signing up: true keeps the login in this
 * browser after the tab is closed ("Remember me"), false keeps it to this tab.
 */
export function setRememberMe(remember: boolean): void {
  remembered = remember;
}

export const supabase: SupabaseClient = onlineAvailable
  ? createClient(SUPABASE_URL!, SUPABASE_KEY!, { auth: { storage: authStorage, storageKey: SESSION_KEY } })
  : (null as unknown as SupabaseClient);

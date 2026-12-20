export type NavDashRole = "bridge" | "ecr";

type Account = NavDashRole | "crew";

export const SESSION_COOKIE = "__Host-navdash-session";
export const SESSION_MAX_AGE = 30 * 24 * 60 * 60;

export function passwordHash(role: Account) {
  if (role === "crew") return process.env.NAVDASH_CREW_PASSWORD_HASH;
  return role === "bridge" ? process.env.NAVDASH_BRIDGE_PASSWORD_HASH : process.env.NAVDASH_ECR_PASSWORD_HASH;
}

export function sessionIsConfigured() {
  return (process.env.NAVDASH_SESSION_SECRET?.length ?? 0) >= 32 &&
    [passwordHash("bridge"), passwordHash("ecr")].every((hash) =>
      typeof hash === "string" && /^[a-f0-9]{32}:[a-f0-9]{128}$/.test(hash));
}

async function sessionKey(role: Account) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`${process.env.NAVDASH_SESSION_SECRET}:${passwordHash(role)}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function secondsNow() {
  return Math.floor(Date.now() / 1000);
}

export async function issueSession(role: Account) {
  if (!sessionIsConfigured()) throw new Error("NavDash sign-in is unavailable.");
  const payload = `${role}.${secondsNow() + SESSION_MAX_AGE}.${crypto.randomUUID()}`;
  const signature = await crypto.subtle.sign("HMAC", await sessionKey(role), new TextEncoder().encode(payload));
  const hex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${payload}.${hex}`;
}

export async function sessionRole(cookie: string | undefined): Promise<NavDashRole | null> {
  if (!cookie || !sessionIsConfigured()) return null;
  const match = /^(bridge|ecr|crew)\.(\d{10})\.([a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(cookie);
  if (!match) return null;

  const [, account, expires, nonce, signature] = match;
  if (Number(expires) <= secondsNow()) return null;

  const role = account as Account;
  if (role === "crew" && !/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(passwordHash(role) ?? "")) return null;
  const bytes = Uint8Array.from(signature.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  const payload = new TextEncoder().encode(`${role}.${expires}.${nonce}`);
  return await crypto.subtle.verify("HMAC", await sessionKey(role), bytes, payload) ? (role === "crew" ? "ecr" : role) : null;
}

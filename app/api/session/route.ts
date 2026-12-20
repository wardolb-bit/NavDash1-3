import { scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { NextRequest, NextResponse } from "next/server";
import { accountLanding, privateHeaders as headers, sameOrigin, signInRedirect } from "../../../lib/navdashRequest";
import {
  issueSession,
  passwordHash,
  SESSION_COOKIE,
  SESSION_MAX_AGE,
  sessionIsConfigured,
  type NavDashRole,
} from "../../../lib/navdashSession";

const deriveKey = promisify(scrypt);
const cookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;
export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) {
    return NextResponse.json({ error: "Invalid request origin." }, { status: 403, headers });
  }
  if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
    return NextResponse.json({ error: "Invalid sign-in request." }, { status: 415, headers });
  }

  const form = new URLSearchParams(await request.text());
  if (form.get("action") === "logout") {
    const response = signInRedirect(request, "/login");
    response.cookies.set(SESSION_COOKIE, "", { ...cookieOptions, maxAge: 0 });
    return response;
  }
  if (!sessionIsConfigured()) return signInRedirect(request, "/login?error=unavailable");

  const account = form.get("account")?.trim().toLowerCase();
  const password = form.get("password") ?? "";
  if ((account !== "bridge" && account !== "ecr" && account !== "crew") || !password || password.length > 256) {
    return signInRedirect(request, "/login?error=credentials");
  }

  const role: NavDashRole = account === "crew" ? "ecr" : account;
  const hash = passwordHash(account);
  if (!hash || !/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(hash)) return signInRedirect(request, "/login?error=unavailable");
  const [salt, storedHash] = hash.split(":");
  const expected = Buffer.from(storedHash, "hex");
  const provided = await deriveKey(password, Buffer.from(salt, "hex"), expected.length) as Buffer;
  if (!timingSafeEqual(expected, provided)) return signInRedirect(request, "/login?error=credentials");

  const response = signInRedirect(request, accountLanding(role, request.headers.get("host")));
  response.cookies.set(SESSION_COOKIE, await issueSession(account), { ...cookieOptions, maxAge: SESSION_MAX_AGE });
  return response;
}

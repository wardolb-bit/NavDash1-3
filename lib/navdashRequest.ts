import { NextResponse, type NextRequest } from "next/server";

export const privateHeaders = { "Cache-Control": "private, no-store" };

export function accountLanding(role: "bridge" | "ecr", host: string | null) {
  if (role === "ecr") return "/phone";
  return host?.split(":")[0].toLowerCase() === "wx.wardlab.dev" ? "/" : "/bridge";
}

export function sameOrigin(request: NextRequest) {
  const origin = request.headers.get("origin");
  if (!origin) return false;

  try {
    const url = new URL(origin);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return url.host === request.headers.get("host") &&
      (url.protocol === "https:" || (local && url.protocol === "http:"));
  } catch {
    return false;
  }
}

export function signInRedirect(request: NextRequest, path: string) {
  const url = new URL(path, request.url);
  const incomingHost = request.headers.get("host");
  if (incomingHost) url.host = incomingHost;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) url.protocol = "https:";
  return NextResponse.redirect(url, { status: 303, headers: privateHeaders });
}

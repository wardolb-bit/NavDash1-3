import { NextRequest, NextResponse } from "next/server";
import { privateHeaders, sameOrigin, signInRedirect } from "./lib/navdashRequest";
import { SESSION_COOKIE, sessionRole } from "./lib/navdashSession";

const ECR_READ_PATHS = new Set([
  "/phone",
  "/api/route-state",
  "/api/weather-plan-state",
  "/api/noaa-charts/wms",
  "/api/tides",
]);

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname === "/login" || pathname === "/api/session") return NextResponse.next();

  const role = await sessionRole(request.cookies.get(SESSION_COOKIE)?.value);
  const headers = privateHeaders;

  if (!role) {
    if (pathname.startsWith("/api/") || pathname === "/api") {
      return NextResponse.json({ error: "Sign in to NavDash." }, { status: 401, headers });
    }
    return signInRedirect(request, "/login");
  }

  if (role === "ecr") {
    const canRead = (request.method === "GET" || request.method === "HEAD") && ECR_READ_PATHS.has(pathname);
    const canLoadWeather = request.method === "POST" && pathname === "/api/crew-route-weather";
    if (!canRead && !canLoadWeather) {
      if (pathname.startsWith("/api/") || pathname === "/api") {
        return NextResponse.json({ error: "Bridge access required." }, { status: 403, headers });
      }
      return signInRedirect(request, "/phone");
    }
  }

  if (pathname.startsWith("/api/") && request.method !== "GET" && request.method !== "HEAD" &&
      !sameOrigin(request)) {
    return NextResponse.json({ error: "Invalid request origin." }, { status: 403, headers });
  }

  const host = (request.headers.get("host") || "").split(":")[0].toLowerCase();
  if (host === "wx.wardlab.dev" && pathname === "/") {
    return NextResponse.rewrite(new URL("/route-weather-lab", request.url), { headers });
  }

  return NextResponse.next({ headers });
}

export const config = {
  matcher: ["/((?!_next/static/).*)"],
};

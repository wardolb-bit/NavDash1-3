export const NAVDASH_DATA_API = "https://uujlsvgromzapubtinfg.supabase.co/rest/v1";

export function navDashDataHeaders(extra: Record<string, string> = {}) {
  const key = process.env.NAVDASH_SUPABASE_SECRET_KEY;
  if (!key?.startsWith("sb_secret_")) throw new Error("NavDash database access is unavailable.");

  return {
    apikey: key,
    "Content-Type": "application/json",
    ...extra,
  };
}

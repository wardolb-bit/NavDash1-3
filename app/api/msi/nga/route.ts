import { NextRequest, NextResponse } from "next/server";

import { NAVDASH_DATA_API, navDashDataHeaders } from "../../../../lib/navdashDataApi";

const TABLE = `${NAVDASH_DATA_API}/navdash_msi_source_snapshots`;
const ALLOWED = new Set("I II III IV V VI VII VIII IX X XI XII XIII XIV XV XVI XVII XVIII XIX XX XXI HYDROPAC HYDROLANT".split(" "));
const NGA = new Set(["IV","XII","HYDROPAC","HYDROLANT"]);
export const dynamic = "force-dynamic";

const SOURCE_BASE = "https://msi.nga.mil/api/publications/broadcast-warn";


const REGIONAL: Record<string, {url:string; authority:string}> = {
  XI: {url:"https://www1.kaiho.mlit.go.jp/TUHO/keiho/navarea11_en.html",authority:"Japan Coast Guard"},
  XIV: {url:"https://www.maritimenz.govt.nz/navigational-warnings/",authority:"Maritime New Zealand"},
  XVII: {url:"https://nis.ccg-gcc.gc.ca/public/rest/messages/en/search-navareas?onlyInForce=true&maxHits=100&navareas=2&page=1",authority:"Canadian Coast Guard"},
  XVIII: {url:"https://nis.ccg-gcc.gc.ca/public/rest/messages/en/search-navareas?onlyInForce=true&maxHits=100&navareas=4&page=1",authority:"Canadian Coast Guard"},
};
function plainHtml(html: string) {
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,"")
    .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6]|pre)>/gi,"\n")
    .replace(/<[^>]*>/g,"").replace(/&nbsp;|&#160;/gi," ")
    .replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">")
    .replace(/&#(\d+);/g,(_,n)=>{const x=Number(n);return x>=0&&x<=65535?String.fromCharCode(x):"";})
    .replace(/&quot;/g,'"').replace(/&apos;|&#39;/g,"'").replace(/\r/g,"");
}
async function regional(area: string) {
  const {url,authority}=REGIONAL[area];
  const response=await fetch(url,{cache:"no-store",signal:AbortSignal.timeout(20000),headers:{Accept:"text/html","User-Agent":"NavDash MSI supplemental reader"}});
  if(!response.ok) throw new Error(authority+" returned HTTP "+response.status);
  const html=await response.text();
  const text=plainHtml(html);
  // Import only individually delimited broadcast messages, never navigation links or in-force number lists as full warnings.
  const pattern=area==="XI"?/\bNAVAREA\s+XI\s+(?:NO\.\s*)?(\d{2}-\d{3,5}|\d{1,5}\/\d{2,4})\b[\s\S]*?\bNNNN\b/gi:
    area==="XIV"?/\bNAVAREA\s+XIV\s+WARNING\s+(\d{1,5}\/\d{2,4})\b[\s\S]*?\bNNNN\b/gi:
    null;
  const warnings=[];
  if(pattern) {
    for(const m of text.matchAll(pattern)) {
      const body=m[0].trim();
      if(body.length<35||body.length>30000||/\bNAVAREA\s+(?:XI|XIV)\s+(?:WARNING\s+|NO\.\s*)?(?:\d{2}-\d{3,5}|\d{1,5}\/\d{2,4})\b/i.test(body.slice(body.indexOf(m[1])+m[1].length).split(/\n/).filter(line=>!/\bCANCEL\b/i.test(line)).join("\n"))) continue;
      warnings.push({id:area+"-"+m[1],area:"NAVAREA "+area,number:m[1],body,authority});
    }
  } else {
    for(const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells=Array.from(row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi),m=>plainHtml(m[1]).trim());
      if(cells.length<6)continue;
      const id=cells[0].match(new RegExp("^NAVAREA\\s+"+area+"\\s+(\\d+/\\d{4})\\b","i"));
      const body=cells.slice(5).join("\n").trim();
      if(id&&body.length>=20)warnings.push({id:area+"-"+id[1],area:"NAVAREA "+area,number:id[1],body,issueDate:cells[1],authority});
    }
  }
  const unique=Array.from(new Map(warnings.map(w=>[w.id,w])).values());
  if(!unique.length)throw new Error(authority+": no recognizable complete warning messages; coverage unavailable, not zero warnings");
  return NextResponse.json({ok:true,partial:true,source:url,area,fetchedAt:new Date().toISOString(),warnings:unique});
}

function normalizeYear(value: unknown) {
  const text = String(value ?? "").trim();
  return text.length === 4 ? text.slice(-2) : text;
}

function normalizeArea(area: string) {
  if (area === "XII" || area === "IV") return `NAVAREA ${area}`;
  return area;
}

function extractWarnings(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  if (!data || typeof data !== "object") return [];

  const record = data as Record<string, unknown>;
  const known = [record.broadcast_warn, record.broadcastWarn, record.broadcastWarnings, record.warnings, record.results, record.data];
  for (const value of known) {
    if (Array.isArray(value)) return value as Record<string, unknown>[];
  }

  for (const value of Object.values(record)) {
    if (Array.isArray(value)) return value as Record<string, unknown>[];
  }

  return [];
}

async function retrieve(request: NextRequest) {
  try {
    const area = (request.nextUrl.searchParams.get("area") || "XII").trim().toUpperCase();
    if (REGIONAL[area]) return await regional(area);
    if (!NGA.has(area)) return NextResponse.json({ok:false,area,source:"https://iho.int/en/navigation-warnings-on-the-web",error:"Official online adapter not connected; use shipboard MSI and coordinator website."},{status:503});
    const ngaArea = normalizeArea(area);
    const sourceUrl = `${SOURCE_BASE}?output=json&status=active&navArea=${encodeURIComponent(ngaArea)}`;

    const response = await fetch(sourceUrl, {
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
      headers: {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 NavDash/1.3 MSI supplemental display",
      },
    });

    if (!response.ok) {
      return NextResponse.json(
        { ok: false, source: sourceUrl, area, error: `NGA returned HTTP ${response.status}` },
        { status: 502 }
      );
    }

    const data = await response.json();
    const rawWarnings = extractWarnings(data);
    if (!rawWarnings.length) throw new Error("NGA returned no recognizable warning records; coverage unverified");

    const warnings = rawWarnings
      .map((warning) => {
        const navArea = String(warning.navArea ?? warning.navarea ?? ngaArea).trim() || ngaArea;
        const number = String(warning.msgNumber ?? warning.messageNumber ?? warning.number ?? "").trim();
        const year = normalizeYear(warning.msgYear ?? warning.messageYear ?? warning.year);
        const body = String(warning.text ?? warning.message ?? warning.warningText ?? warning.body ?? "").trim();
        return {
          id: `${navArea}-${year}-${number || body.slice(0, 24)}`,
          area: navArea,
          number: number && year ? `${number}/${year}` : number || "UNNUMBERED",
          body,
          issueDate: String(warning.issueDate ?? warning.issue_date ?? warning.date ?? "").trim(),
          authority: String(warning.authority ?? "NGA").trim() || "NGA",
          subregion: String(warning.subregion ?? warning.subRegion ?? "").trim(),
        };
      })
      .filter((warning) => warning.body.length > 0);

    if (!warnings.length) throw new Error("NGA returned no recognizable warning text");
    return NextResponse.json({
      ok: true,
      source: sourceUrl,
      area,
      fetchedAt: new Date().toISOString(),
      warnings,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        source: SOURCE_BASE,
        error: error instanceof Error ? error.message : "Unable to retrieve NGA warnings",
      },
      { status: 502 }
    );
  }
}

export async function GET(request: NextRequest) {
  const area = (request.nextUrl.searchParams.get("area") || "XII").trim().toUpperCase();
  if (!ALLOWED.has(area)) return NextResponse.json({ok:false,error:"Unknown NAVAREA"},{status:400});
  const response = await retrieve(request);
  const data = await response.json();
  if (response.ok && data.ok && Array.isArray(data.warnings) && data.fetchedAt) {
    try {
      const saved = await fetch(TABLE,{method:"POST",headers:navDashDataHeaders({Prefer:"resolution=merge-duplicates,return=minimal"}),body:JSON.stringify({area,fetched_at:data.fetchedAt,payload:data}),cache:"no-store",signal:AbortSignal.timeout(4000)});
      return NextResponse.json({...data,persisted:saved.ok},{headers:{"Cache-Control":"no-store"}});
    } catch { return NextResponse.json({...data,persisted:false}); }
  }
  try {
    const cached = await fetch(TABLE+"?area=eq."+encodeURIComponent(area)+"&select=payload&limit=1",{headers:navDashDataHeaders(),cache:"no-store",signal:AbortSignal.timeout(4000)});
    if(cached.ok){
      const rows = await cached.json();
      const last = rows[0]?.payload;
      if(last?.ok && last.area===area && Array.isArray(last.warnings) && last.fetchedAt)
        return NextResponse.json({...last,ok:false,stale:true,partial:true,error:data.error||"Source unavailable",persisted:true},{headers:{"Cache-Control":"no-store"}});
    }
  } catch {}
  return NextResponse.json({...data,area},{status:response.status});
}

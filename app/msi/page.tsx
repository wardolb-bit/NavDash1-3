"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { getEgcWebSocketUrl } from "../../lib/aisWebSocket";

type WarningItem = {
  id: string;
  area: string;
  number: string;
  body: string;
  issueDate?: string;
  authority?: string;
  subregion?: string;
};

type FeedResponse = {
  ok: boolean;
  source?: string;
  area?: string;
  fetchedAt?: string;
  warnings?: WarningItem[];
  error?: string;
  stale?: boolean;
  partial?: boolean;
};

type EgcMessage = {
  id: string;
  filename: string;
  type: string;
  sequence: string;
  les: string;
  priority: string;
  size: string;
  receiveText: string;
  receivedAt: string | null;
  navarea: string;
  warningNumber: string;
  cancelledNavarea: string;
  cancelledWarningNumber: string;
  isCancellation: boolean;
  body: string;
  modifiedAt: string;
};

type EgcSnapshot = {
  type: "egc-snapshot";
  connected: boolean;
  directory: string;
  scannedAt: string | null;
  lastError: string | null;
  messages: EgcMessage[];
};

const NGA_URL = "https://msi.nga.mil/NavWarnings";
const IHO_URL = "https://iho.int/en/navigation-warnings-on-the-web";
const MNZ_URL = "https://www.maritimenz.govt.nz/navigational-warnings/";
const REGIONAL_SOURCES = [
  { label: "NAVAREA XI", authority: "Japan Coast Guard", href: "https://www1.kaiho.mlit.go.jp/TUHO/keiho/navarea11_en.html", detail: "Offshore regional warnings in English." },
  { label: "JAPAN NAVTEX", authority: "Japan Coast Guard", href: "https://www1.kaiho.mlit.go.jp/TUHO/keiho/navtex_en.html", detail: "Coastal broadcast warnings in English." },
  { label: "JAPAN LOCAL WARNINGS", authority: "Japan Coast Guard", href: "https://www1.kaiho.mlit.go.jp/TUHO/keiho/local_nw_en.html", detail: "Regional coast guard and port warnings." },
  { label: "KOREA WARNINGS", authority: "Korea Hydrographic and Oceanographic Agency", href: "https://www.khoa.go.kr/nwb", detail: "Official Korean navigational warning board; availability not verified." },
] as const;
const AREAS = ["I","II","III","IV","V","VI","VII","VIII","IX","X","XI","XII","XIII","XIV","XV","XVI","XVII","XVIII","XIX","XX","XXI","HYDROPAC","HYDROLANT"] as const;
const NGA_AREAS = new Set<string>(["IV","XI","XII","XIV","XVII","XVIII","HYDROPAC","HYDROLANT"]);
const areaLabel = (value: string) => value.startsWith("HYDRO") ? value : `NAVAREA ${value}`;
function normalizedArea(value: string) {
  const clean = value.trim().toUpperCase().replace(/^NAVAREA\s*/, "");
  const n = Number(clean);
  return Number.isInteger(n) && n >= 1 && n <= 21 ? AREAS[n-1] : clean;
}
type Area = (typeof AREAS)[number];
type SourceMode = "FELCOM" | "NGA";

function formatUtc(value?: string | null) {
  if (!value) return "NOT YET UPDATED";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "UNKNOWN";
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)} UTC`;
}

function priorityClasses(priority: string) {
  const normalized = priority.toUpperCase();
  if (normalized.includes("DISTRESS")) return "border-rose-400/40 bg-rose-400/15 text-rose-200";
  if (normalized.includes("URGENCY")) return "border-orange-400/40 bg-orange-400/15 text-orange-200";
  if (normalized.includes("SAFETY")) return "border-amber-400/40 bg-amber-400/15 text-amber-200";
  return "border-slate-400/30 bg-slate-400/10 text-slate-300";
}

function printWarning(title: string, body: string, source: string) {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;right:0;bottom:0";
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  const win = frame.contentWindow;
  if (!doc || !win) { frame.remove(); return; }
  doc.title = title;
  doc.body.style.cssText = "font:14px Arial,sans-serif;color:#111;margin:24px";
  for (const [tag, text] of [["h1", title], ["p", source], ["pre", body], ["p", "Supplemental copy. Verify with approved GMDSS broadcasts."]]) {
    const node = doc.createElement(tag);
    node.textContent = text;
    if (tag === "pre") node.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;font:13px monospace";
    doc.body.appendChild(node);
  }
  win.addEventListener("afterprint", () => frame.remove(), { once: true });
  win.focus();
  win.print();
}

export default function MsiPage() {
  const [sourceMode, setSourceMode] = useState<SourceMode>("FELCOM");
  const [area, setArea] = useState<Area>("XII");
  const [feed, setFeed] = useState<FeedResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [egcTypeFilter, setEgcTypeFilter] = useState("");
  const [egcSort, setEgcSort] = useState<"received" | "type">("received");
  const [selected, setSelected] = useState<WarningItem | null>(null);

  const [egcSnapshot, setEgcSnapshot] = useState<EgcSnapshot | null>(null);
  const [egcSelected, setEgcSelected] = useState<EgcMessage | null>(null);
  const [egcSocketStatus, setEgcSocketStatus] = useState("CONNECTING");
  const egcWsRef = useRef<WebSocket | null>(null);

  const requestSequence = useRef(0);
  async function refreshNga(targetArea: Area = area) {
    const sequence = ++requestSequence.current;
    const cacheKey = `navdash-msi-last-good-v1:${targetArea}`;
    setFeed(null);
    setSelected(null);
    setLoading(true);
    try {
      const response = await fetch(`/api/msi/nga?area=${encodeURIComponent(targetArea)}`, { cache: "no-store" });
      const data = (await response.json()) as FeedResponse;
      if (data.stale && Array.isArray(data.warnings) && data.fetchedAt) {
        if (sequence !== requestSequence.current) return;
        setFeed(data); setSelected(data.warnings[0] ?? null); return;
      }
      if (!response.ok || data.ok !== true || !Array.isArray(data.warnings) || !data.fetchedAt) throw new Error(data.error || "Invalid warning feed");
      if (sequence !== requestSequence.current) return;
      try { localStorage.setItem(cacheKey, JSON.stringify(data)); } catch {}
      setFeed(data);
      setSelected(data.warnings[0] ?? null);
    } catch (error) {
      if (sequence !== requestSequence.current) return;
      const message = error instanceof Error ? error.message : "Unable to load feed";
      let cached: FeedResponse | null = null;
      try { cached = JSON.parse(localStorage.getItem(cacheKey) || "null"); } catch {}
      if (cached?.ok && cached.area === targetArea && Array.isArray(cached.warnings) && cached.fetchedAt) {
        setFeed({ ...cached, ok: false, stale: true, error: message });
        setSelected(cached.warnings[0] ?? null);
      } else {
        setFeed({ ok: false, error: message });
        setSelected(null);
      }
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }

  function refreshEgc() {
    const ws = egcWsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "egc-refresh" }));
    }
  }

  useEffect(() => {
    if (sourceMode !== "NGA") { requestSequence.current++; setLoading(false); return; }
    void refreshNga(area);
    const timer = window.setInterval(() => void refreshNga(area), 300000);
    return () => { window.clearInterval(timer); requestSequence.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [area, sourceMode]);

  useEffect(() => {
    let closedByPage = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      setEgcSocketStatus("CONNECTING");
      const ws = new WebSocket(getEgcWebSocketUrl());
      egcWsRef.current = ws;

      ws.onopen = () => {
        setEgcSocketStatus("LIVE");
        ws.send(JSON.stringify({ type: "egc-refresh" }));
      };
      ws.onerror = () => setEgcSocketStatus("ERROR");
      ws.onclose = () => {
        setEgcSocketStatus("OFFLINE");
        if (!closedByPage) retryTimer = setTimeout(connect, 5000);
      };
      ws.onmessage = event => {
        try {
          const payload = JSON.parse(String(event.data)) as EgcSnapshot;
          if (payload?.type !== "egc-snapshot") return;
          setEgcSnapshot(payload);
          setEgcSelected(current => {
            if (current) {
              const updated = payload.messages.find(item => item.id === current.id);
              if (updated) return updated;
            }
            return payload.messages[0] ?? null;
          });
        } catch {
          // Ignore unrelated or malformed local feed messages.
        }
      };
    };

    connect();

    return () => {
      closedByPage = true;
      if (retryTimer) clearTimeout(retryTimer);
      egcWsRef.current?.close();
    };
  }, []);

  const receiverFallback = useMemo<WarningItem[]>(() => (egcSnapshot?.messages ?? []).filter(message => normalizedArea(message.navarea || "") === area || (message.isCancellation && normalizedArea(message.cancelledNavarea || "") === area)).map(message => ({ id: "egc:" + message.id, area: areaLabel(area), number: message.warningNumber || message.sequence || "EGC", body: message.body, issueDate: message.receivedAt || undefined, authority: "FELCOM 19 RECEIVED MESSAGE", subregion: message.isCancellation ? "CANCELLATION" : "ACTIVE STATUS NOT VERIFIED" })), [egcSnapshot?.messages, area]);
  const warnings = useMemo(() => {
    const source = [...(feed?.warnings ?? []), ...receiverFallback];
    const needle = query.trim().toLowerCase();
    if (!needle) return source;
    return source.filter(warning =>
      `${warning.number} ${warning.area} ${warning.subregion ?? ""} ${warning.body}`.toLowerCase().includes(needle)
    );
  }, [feed, receiverFallback, query]);

  const egcType = (message: EgcMessage) => message.type?.trim().toUpperCase() || "UNKNOWN";
  const egcTypes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const message of egcSnapshot?.messages ?? []) {
      const type = egcType(message);
      counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [egcSnapshot?.messages]);

  const egcMessages = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = (egcSnapshot?.messages ?? []).filter(message =>
      (!egcTypeFilter || egcType(message) === egcTypeFilter) &&
      (!needle || `${message.filename} ${message.type} ${message.sequence} ${message.priority} ${message.navarea} ${message.warningNumber} ${message.body}`
        .toLowerCase().includes(needle))
    );
    if (egcSort === "type") filtered.sort((a, b) => egcType(a).localeCompare(egcType(b)) ||
      (Date.parse(b.receivedAt || b.modifiedAt) || 0) - (Date.parse(a.receivedAt || a.modifiedAt) || 0));
    return filtered;
  }, [egcSnapshot?.messages, query, egcTypeFilter, egcSort]);

  useEffect(() => {
    if (sourceMode === "FELCOM") setEgcSelected(current => egcMessages.find(message => message.id === current?.id) ?? egcMessages[0] ?? null);
  }, [sourceMode, egcMessages]);

  useEffect(() => {
    if (sourceMode === "NGA") setSelected(current => warnings.find(warning => warning.id === current?.id) ?? warnings[0] ?? null);
  }, [sourceMode, warnings]);
  const isFelcom = sourceMode === "FELCOM";
  const displayedCount = isFelcom ? egcMessages.length : warnings.length;
  const updatedAt = isFelcom ? egcSnapshot?.scannedAt : feed?.fetchedAt;

  return (
    <main className="min-h-screen bg-[#071019] px-4 py-5 text-slate-100 md:px-6">
      <div className="mx-auto max-w-[1600px] space-y-4">
        <section className="rounded-2xl border border-white/10 bg-white/[0.045] p-5 shadow-2xl shadow-black/25">
          <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
            <div>
              <div className="text-xs font-black uppercase tracking-[0.18em] text-[#c9a227]">GMDSS SUPPORT</div>
              <h1 className="mt-1 text-2xl font-black uppercase tracking-tight md:text-3xl">EGC / Maritime Safety Information</h1>
              <p className="mt-2 max-w-4xl text-sm font-semibold text-slate-400">
                Live shipboard FELCOM 19 EGC messages, supplemental official NGA navigational warnings and regional government source links.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link href="/bridge" className="rounded-xl border border-white/10 bg-white/[0.06] px-4 py-2.5 text-sm font-black text-slate-200 transition hover:bg-white/10">
                MAIN PAGE
              </Link>
              <button
                type="button"
                onClick={() => (isFelcom ? refreshEgc() : void refreshNga())}
                className="rounded-xl border border-[#c9a227]/50 bg-[#c9a227]/15 px-4 py-2.5 text-sm font-black text-[#f6d66d] transition hover:bg-[#c9a227]/25"
              >
                {loading && !isFelcom ? "REFRESHING..." : "REFRESH"}
              </button>
              <a href={IHO_URL} target="_blank" rel="noreferrer" className="rounded-xl border border-white/10 bg-white/[0.06] px-4 py-2.5 text-sm font-black text-slate-200 transition hover:bg-white/10">
                IHO NAVAREA INDEX
              </a>
            </div>
          </div>
        </section>

        <section className="rounded-2xl border border-white/10 bg-white/[0.045] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSourceMode("FELCOM")}
              className={`rounded-xl border px-4 py-2 text-sm font-black transition ${
                isFelcom ? "border-[#22d3ee] bg-[#22d3ee] text-slate-950" : "border-white/10 bg-white/[0.05] text-slate-300 hover:bg-white/10"
              }`}
            >
              FELCOM 19 EGC
            </button>
            {AREAS.map(item => (
              <button
                key={item}
                type="button"
                onClick={() => {
                  setSourceMode("NGA");
                  setArea(item);
                }}
                className={`rounded-xl border px-4 py-2 text-sm font-black transition ${
                  !isFelcom && area === item
                    ? "border-[#c9a227] bg-[#c9a227] text-slate-950"
                    : "border-white/10 bg-white/[0.05] text-slate-300 hover:bg-white/10"
                }`}
              >
                {areaLabel(item)}
              </button>
            ))}
            <a href={MNZ_URL} target="_blank" rel="noreferrer" className="rounded-xl border border-white/10 bg-white/[0.05] px-4 py-2 text-sm font-black text-slate-300 transition hover:bg-white/10">
              NAVAREA XIV ↗
            </a>
          </div>
        </section>

        <section className="rounded-2xl border border-white/10 bg-white/[0.045] p-4">
          <div className="text-xs font-black uppercase tracking-[0.16em] text-[#c9a227]">WESTERN PACIFIC • OFFICIAL REGIONAL SOURCES</div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
            {REGIONAL_SOURCES.map(source => (
              <a key={source.label} href={source.href} target="_blank" rel="noopener noreferrer" className="rounded-xl border border-white/10 bg-black/15 p-3 transition hover:border-[#c9a227]/60 hover:bg-white/[0.06]">
                <div className="text-sm font-black text-slate-100">{source.label} ↗</div>
                <div className="mt-1 text-xs font-bold text-[#c9a227]">{source.authority}</div>
                <p className="mt-1 text-xs text-slate-400">{source.detail}</p>
              </a>
            ))}
          </div>
          <p className="mt-3 text-xs font-semibold leading-5 text-amber-200/80">Direct official website links only. Some regional sources are imported through the online adapters; direct links alone do not imply automated coverage. Check all active years and verify against shipboard broadcasts. No route clearance is implied.</p>
        </section>

        <section className="grid gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
          <div className="space-y-4">
            <div className="rounded-2xl border border-white/10 bg-white/[0.045] p-4">
              <div className="text-xs font-black uppercase tracking-[0.16em] text-slate-500">SOURCE STATUS</div>

              {isFelcom ? (
                <div className="mt-3 rounded-xl border border-[#22d3ee]/35 bg-[#22d3ee]/10 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-black">FELCOM 19 EGC</span>
                    <span className={`h-2.5 w-2.5 rounded-full ${egcSocketStatus === "LIVE" && !egcSnapshot?.lastError ? "bg-emerald-400" : "bg-rose-400"}`} />
                  </div>
                  <p className="mt-1 text-xs font-semibold leading-5 text-slate-400">
                    Wheelhouse file feed · {egcSocketStatus}
                  </p>
                  {egcSnapshot?.lastError && (
                    <p className="mt-2 break-words text-xs font-bold leading-5 text-rose-200">{egcSnapshot.lastError}</p>
                  )}
                </div>
              ) : (
                <a href={feed?.source || (area === "XI" ? REGIONAL_SOURCES[0].href : area === "XIV" ? MNZ_URL : area === "XVII" || area === "XVIII" ? "https://nis.ccg-gcc.gc.ca/public/rest/messages/en/search-navareas?onlyInForce=true" : NGA_URL)} target="_blank" rel="noreferrer" className="mt-3 block rounded-xl border border-[#22d3ee]/35 bg-[#22d3ee]/10 p-3 transition hover:bg-[#22d3ee]/15">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-black">{NGA_AREAS.has(area) ? "ONLINE MSI" : "REGIONAL COVERAGE"}</span>
                    <span className={`h-2.5 w-2.5 rounded-full ${feed?.ok ? "bg-emerald-400" : feed?.stale ? "bg-amber-400" : "bg-rose-400"}`} />
                  </div>
                  <p className="mt-1 text-xs font-semibold leading-5 text-slate-400">
                    {NGA_AREAS.has(area) ? "Official online source with receiver fallback when unavailable." : "Online feed not connected; received shipboard messages only."} {areaLabel(area)}.
                  </p>
                </a>
              )}
            </div>

            <div className="rounded-2xl border border-white/10 bg-white/[0.045] p-4">
              <label className="text-xs font-black uppercase tracking-[0.16em] text-slate-500" htmlFor="msi-search">
                Search messages
              </label>
              <input
                id="msi-search"
                value={query}
                onChange={event => setQuery(event.target.value)}
                placeholder="warning no., NAVAREA, cable, debris..."
                className="mt-2 w-full rounded-xl border border-white/10 bg-black/20 px-3 py-2.5 text-sm font-bold text-slate-100 outline-none placeholder:text-slate-600 focus:border-[#c9a227]/60"
              />
              {isFelcom && (
                <div className="mt-3 space-y-2">
                  <label className="block text-xs font-black uppercase tracking-wider text-slate-500" htmlFor="egc-type-filter">Message type</label>
                  <select id="egc-type-filter" value={egcTypeFilter} onChange={event => setEgcTypeFilter(event.target.value)} className="w-full rounded-xl border border-white/10 bg-[#071019] px-3 py-2 text-sm font-bold text-slate-100">
                    <option value="">ALL TYPES ({egcSnapshot?.messages.length ?? 0})</option>
                    {egcTypes.map(([type, count]) => <option key={type} value={type}>{type} ({count})</option>)}
                    {egcTypeFilter && !egcTypes.some(([type]) => type === egcTypeFilter) && <option value={egcTypeFilter}>{egcTypeFilter} (0)</option>}
                  </select>
                  <label className="block text-xs font-black uppercase tracking-wider text-slate-500" htmlFor="egc-sort">Sort by</label>
                  <select id="egc-sort" value={egcSort} onChange={event => setEgcSort(event.target.value === "type" ? "type" : "received")} className="w-full rounded-xl border border-white/10 bg-[#071019] px-3 py-2 text-sm font-bold text-slate-100">
                    <option value="received">RECEIVER ORDER (DEFAULT)</option>
                    <option value="type">MESSAGE TYPE (A–Z)</option>
                  </select>
                </div>
              )}
              <div className="mt-3 space-y-1 text-xs font-black uppercase tracking-wider text-slate-500">
                <div className="flex items-center justify-between"><span>Messages</span><span>{!isFelcom && !feed?.ok ? `${displayedCount} RECEIVED/CACHED` : displayedCount}</span></div>
                <div className="flex items-center justify-between"><span>Updated</span><span>{formatUtc(updatedAt)}</span></div>
              </div>
            </div>
          </div>

          {isFelcom ? (
            <div className="grid min-h-[620px] gap-4 xl:grid-cols-[420px_minmax(0,1fr)]">
              <div className="rounded-2xl border border-white/10 bg-white/[0.045] p-3">
                <div className="mb-3 px-1">
                  <div className="text-xs font-black uppercase tracking-[0.16em] text-[#22d3ee]">SHIPBOARD RECEIVER</div>
                  <div className="text-sm font-black text-slate-200">FELCOM 19 EGC INBOX</div>
                </div>
                <div className="max-h-[570px] space-y-2 overflow-y-auto pr-1">
                  {egcSocketStatus !== "LIVE" && !egcSnapshot && (
                    <div className="rounded-xl border border-white/10 bg-black/20 p-4 text-sm font-bold text-slate-400">Connecting to wheelhouse EGC feed...</div>
                  )}
                  {egcSnapshot && egcMessages.length === 0 && (
                    <div className="rounded-xl border border-white/10 bg-black/20 p-4 text-sm font-bold text-slate-400">No saved FELCOM EGC messages matched this filter.</div>
                  )}
                  {egcMessages.map(message => {
                    const active = egcSelected?.id === message.id;
                    const preview = message.body.replace(/\s+/g, " ").slice(0, 180);
                    const title = message.navarea && message.warningNumber ? `NAVAREA ${message.navarea} ${message.warningNumber}` : message.type;
                    return (
                      <button
                        key={message.id}
                        type="button"
                        onClick={() => setEgcSelected(message)}
                        className={`w-full rounded-xl border p-3 text-left transition ${
                          active ? "border-[#22d3ee] bg-[#22d3ee]/10" : "border-white/10 bg-black/15 hover:bg-white/[0.06]"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <span className="font-black text-slate-100">{title}</span>
                          <span className={`shrink-0 rounded-md border px-2 py-0.5 text-[10px] font-black uppercase tracking-wider ${priorityClasses(message.priority)}`}>
                            {message.priority || "EGC"}
                          </span>
                        </div>
                        <div className="mt-1 text-[10px] font-black uppercase tracking-wider text-slate-500">
                          {formatUtc(message.receivedAt)} · SEQ {message.sequence || "--"}
                        </div>
                        <p className="mt-1 text-xs font-semibold leading-5 text-slate-400">
                          {preview}{message.body.length > 180 ? "…" : ""}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              <article className="rounded-2xl border border-white/10 bg-white/[0.045] p-5">
                {egcSelected ? (
                  <>
                    <div className="flex flex-col gap-3 border-b border-white/10 pb-4 sm:flex-row sm:items-start sm:justify-between">
                      <div>
                        <div className="text-xs font-black uppercase tracking-[0.16em] text-[#22d3ee]">{egcSelected.type}</div>
                        <h2 className="mt-1 text-2xl font-black">
                          {egcSelected.navarea && egcSelected.warningNumber
                            ? `NAVAREA ${egcSelected.navarea} ${egcSelected.warningNumber}`
                            : `EGC SEQ ${egcSelected.sequence || "--"}`}
                        </h2>
                        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs font-bold text-slate-500">
                          <span>RECEIVED {formatUtc(egcSelected.receivedAt)}</span>
                          <span>LES {egcSelected.les || "--"}</span>
                          <span>FILE {egcSelected.filename}</span>
                        </div>
                      </div>
                      <span className={`w-fit rounded-lg border px-3 py-1.5 text-xs font-black uppercase tracking-wider ${priorityClasses(egcSelected.priority)}`}>
                        {egcSelected.priority || "EGC"}
                      </span>
                    </div>

                    <button type="button" className="mt-3 rounded-lg border border-white/20 px-3 py-2 text-xs font-black" onClick={() => printWarning(`FELCOM EGC ${egcSelected.sequence}`, egcSelected.body, `FELCOM 19 | Received ${formatUtc(egcSelected.receivedAt)}${egcSelected.isCancellation ? " | CANCELLATION" : ""}`)}>PRINT WARNING</button>
                    {egcSelected.isCancellation && (
                      <div className="mt-4 rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-xs font-black uppercase tracking-wider text-amber-200">
                        Cancellation message · cancels NAVAREA {egcSelected.cancelledNavarea} {egcSelected.cancelledWarningNumber}
                      </div>
                    )}

                    <pre className="mt-5 whitespace-pre-wrap break-words font-mono text-[13px] font-semibold leading-6 text-slate-200">
                      {egcSelected.body}
                    </pre>
                  </>
                ) : (
                  <div className="grid h-full min-h-[420px] place-items-center text-center">
                    <div>
                      <div className="text-3xl">◫</div>
                      <div className="mt-3 text-sm font-black uppercase tracking-[0.14em] text-slate-400">No EGC selected</div>
                      <p className="mt-2 text-sm font-semibold text-slate-600">Saved FELCOM messages will appear here automatically.</p>
                    </div>
                  </div>
                )}
              </article>
            </div>
          ) : (
            <div className="grid min-h-[620px] gap-4 xl:grid-cols-[390px_minmax(0,1fr)]">
              <div className="rounded-2xl border border-white/10 bg-white/[0.045] p-3">
                <div className="mb-3 px-1">
                  <div className="text-xs font-black uppercase tracking-[0.16em] text-[#c9a227]">{areaLabel(area)}</div>
                  <div className="text-sm font-black text-slate-200">{feed?.ok ? "ONLINE WARNINGS" : "RECEIVED / CACHED WARNINGS"}</div>
                </div>
                <div className="max-h-[570px] space-y-2 overflow-y-auto pr-1">
                  {feed?.partial && <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 p-3 text-xs font-bold text-amber-200">Partial website import. Completeness and active status not independently verified. Check official broadcasts.</div>}
                  {loading && <div className="rounded-xl border border-white/10 bg-black/20 p-4 text-sm font-bold text-slate-400">Retrieving official warnings...</div>}
                  {!loading && !feed?.ok && <div className="rounded-xl border border-rose-400/30 bg-rose-400/10 p-4 text-sm font-bold text-rose-200">{feed?.stale ? `STALE CACHE ONLY • Last successful retrieval ${formatUtc(feed.fetchedAt)} • May include cancelled warnings or omit new warnings. ` : "Feed unavailable: "}{feed?.error ?? "Unknown error"}</div>}
                  {!loading && feed?.ok && warnings.length === 0 && <div className="rounded-xl border border-white/10 bg-black/20 p-4 text-sm font-bold text-slate-400">No active warnings matched this area/filter.</div>}
                  {warnings.map(warning => {
                    const active = selected?.id === warning.id;
                    const preview = warning.body.replace(/\s+/g, " ").slice(0, 190);
                    return (
                      <button key={warning.id} type="button" onClick={() => setSelected(warning)} className={`w-full rounded-xl border p-3 text-left transition ${active ? "border-[#c9a227] bg-[#c9a227]/15" : "border-white/10 bg-black/15 hover:bg-white/[0.06]"}`}>
                        <div className="flex items-center justify-between gap-3"><span className="font-black text-slate-100">{warning.area} {warning.number}</span><span className="text-[10px] font-black uppercase tracking-wider text-slate-500">{warning.id.startsWith("egc:") ? "RECEIVED" : feed?.stale ? "STALE" : feed?.partial ? "ONLINE COPY" : "ACTIVE"}</span></div>
                        <p className="mt-1 text-xs font-semibold leading-5 text-slate-400">{preview}{warning.body.length > 190 ? "…" : ""}</p>
                      </button>
                    );
                  })}
                </div>
              </div>

              <article className="rounded-2xl border border-white/10 bg-white/[0.045] p-5">
                {selected ? (
                  <>
                    <div className="flex flex-col gap-3 border-b border-white/10 pb-4 sm:flex-row sm:items-center sm:justify-between">
                      <div><div className="text-xs font-black uppercase tracking-[0.16em] text-[#c9a227]">{selected.area} WARNING</div><h2 className="mt-1 text-2xl font-black">{selected.number}</h2>{selected.issueDate && <div className="mt-1 text-xs font-bold text-slate-500">ISSUED {selected.issueDate}</div>}</div>
                      <span className="w-fit rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-3 py-1.5 text-xs font-black uppercase tracking-wider text-emerald-300">{selected.id.startsWith("egc:") ? "RECEIVED • NOT VERIFIED ACTIVE" : feed?.stale ? "STALE • NOT VERIFIED ACTIVE" : feed?.partial ? "ONLINE COPY • COVERAGE NOT VERIFIED" : "Active on NGA source"}</span>
                    </div>
                    <button type="button" className="mt-3 rounded-lg border border-white/20 px-3 py-2 text-xs font-black" onClick={() => printWarning(`${selected.area} ${selected.number}`, selected.body, selected.id.startsWith("egc:") ? `FELCOM 19 | Received ${formatUtc(selected.issueDate)} | Active status not verified` : `${feed?.source || NGA_URL} | Retrieved ${formatUtc(feed?.fetchedAt)}${feed?.stale ? " | STALE - VERIFY AGAINST BROADCASTS" : ""}`)}>PRINT WARNING</button>
                    <pre className="mt-5 whitespace-pre-wrap break-words font-mono text-[13px] font-semibold leading-6 text-slate-200">{selected.body}</pre>
                  </>
                ) : (
                  <div className="grid h-full min-h-[420px] place-items-center text-center"><div><div className="text-3xl">◫</div><div className="mt-3 text-sm font-black uppercase tracking-[0.14em] text-slate-400">Select a warning</div><p className="mt-2 text-sm font-semibold text-slate-600">The original warning text will appear here.</p></div></div>
                )}
              </article>
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3 text-xs font-bold leading-5 text-amber-100/80">
          SUPPLEMENTAL MSI DISPLAY • NOT A REPLACEMENT FOR APPROVED GMDSS EQUIPMENT • VERIFY SAFETY-CRITICAL INFORMATION USING REQUIRED SHIPBOARD GMDSS RECEIVERS AND OFFICIAL BROADCAST SERVICES
        </section>
      </div>
    </main>
  );
}

"use client";

import { ClockButton, useClock, utc, type Clock } from "../components/BridgeClock";
import Link from "next/link";
import { ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import { getAisWebSocketUrl, getEgcWebSocketUrl } from "../lib/aisWebSocket";
import { calculateNavigationSolution, logicalRouteLegIndex } from "../lib/navigationSolution";
import { useBridgeTheme } from "../lib/useBridgeTheme";
import { BridgeWaypointEtaList } from "../components/BridgeWaypointEtaList";
import {
  normalizeRouteWaypoints,
  routeGeometryPoints,
  parseRtzRouteXml,
  type RouteWaypoint,
} from "../lib/routeNavigation";

const ROUTE_STORAGE_KEY = "navconsole-saved-route";
const FULLSCREEN_PREF_KEY = "navconsole-fullscreen";
const WAYPOINT_ETA_FIX_MAX_AGE_MS = 45_000;

type Waypoint = RouteWaypoint & { id: string; name: string };
type OwnShip = { lat: number; lon: number; sog: number; cog: number; heading: number | null; lastSeen: number };
type Multipart = { total: number; parts: string[]; fillBits: number };

const multipartCache = new Map<string, Multipart>();

function sixBit(char: string) { let value = char.charCodeAt(0) - 48; if (value > 40) value -= 8; return value; }
function bitsFromPayload(payload: string) { return payload.split("").map((c) => sixBit(c).toString(2).padStart(6, "0")).join(""); }
function unsigned(bits: string, start: number, length: number) { return parseInt(bits.slice(start, start + length), 2); }
function signed(bits: string, start: number, length: number) { const raw = bits.slice(start, start + length); const value = parseInt(raw, 2); const sign = 2 ** (length - 1); return value >= sign ? value - 2 ** length : value; }

function getAisBits(sentence: string) {
  const parts = sentence.split(",");
  if (parts.length < 7) return null;
  const total = Number(parts[1]);
  const number = Number(parts[2]);
  const seq = parts[3] || "0";
  const channel = parts[4] || "0";
  const payload = parts[5];
  const fillBits = Number(parts[6]?.split("*")[0] || 0);
  if (!payload) return null;
  if (total <= 1) {
    let bits = bitsFromPayload(payload);
    if (fillBits > 0) bits = bits.slice(0, -fillBits);
    return bits;
  }
  const key = `${parts[0]}-${seq}-${channel}`;
  const cached = multipartCache.get(key) || { total, parts: [], fillBits: 0 };
  cached.parts[number - 1] = payload;
  cached.fillBits = fillBits;
  multipartCache.set(key, cached);
  if (cached.parts.filter(Boolean).length !== total) return null;
  multipartCache.delete(key);
  let bits = bitsFromPayload(cached.parts.join(""));
  if (cached.fillBits > 0) bits = bits.slice(0, -cached.fillBits);
  return bits;
}

function decodeOwnShip(sentence: string): OwnShip | null {
  try {
    if (!sentence.startsWith("!AIVDO")) return null;
    const bits = getAisBits(sentence);
    if (!bits) return null;
    const type = unsigned(bits, 0, 6);
    let sogRaw: number;
    let lonRaw: number;
    let latRaw: number;
    let cogRaw: number;
    let headingRaw: number;
    if ([1, 2, 3].includes(type)) {
      sogRaw = unsigned(bits, 50, 10);
      lonRaw = signed(bits, 61, 28);
      latRaw = signed(bits, 89, 27);
      cogRaw = unsigned(bits, 116, 12);
      headingRaw = unsigned(bits, 128, 9);
    } else if ([18, 19].includes(type)) {
      sogRaw = unsigned(bits, 46, 10);
      lonRaw = signed(bits, 57, 28);
      latRaw = signed(bits, 85, 27);
      cogRaw = unsigned(bits, 112, 12);
      headingRaw = unsigned(bits, 124, 9);
    } else {
      return null;
    }
    const lon = lonRaw / 600000;
    const lat = latRaw / 600000;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return {
      lat,
      lon,
      sog: sogRaw === 1023 ? 0 : sogRaw / 10,
      cog: cogRaw / 10,
      heading: headingRaw === 511 ? null : headingRaw,
      lastSeen: Date.now(),
    };
  } catch { return null; }
}

function extractNmea(msg: any) {
  const values = [msg?.line, msg?.sentence, msg?.nmea, msg?.raw, msg?.data, msg?.payload, msg];
  return values.find((value) => typeof value === "string" && value.trim().startsWith("!AIVDO"))?.trim() || "";
}

function parseRtz(xml: string) {
  const parsed = parseRtzRouteXml(xml);
  const waypoints: Waypoint[] = parsed.waypoints.map((waypoint, index) => ({
    ...waypoint,
    id: waypoint.id?.trim() || `WP${String(index + 1).padStart(2, "0")}`,
    name: waypoint.name?.trim() || `Waypoint ${index + 1}`,
  }));
  return { routeName: parsed.routeName, waypoints };
}

function normalizeRoute(data: any) {
  const waypoints: Waypoint[] = normalizeRouteWaypoints(data?.waypoints).map((waypoint, index) => ({
    ...waypoint,
    id: waypoint.id?.trim() || `WP${String(index + 1).padStart(2, "0")}`,
    name: waypoint.name?.trim() || `Waypoint ${index + 1}`,
  }));
  if (waypoints.length < 2) return null;
  const rawIndex = Number(data?.activeWaypointIndex);
  return {
    routeName: typeof data?.routeName === "string" && data.routeName.trim() ? data.routeName : "Loaded RTZ Route",
    waypoints,
    activeWaypointIndex: Number.isFinite(rawIndex) ? Math.max(1, Math.min(waypoints.length - 1, Math.trunc(rawIndex))) : 1,
  };
}

function saveRoute(routeName: string, waypoints: Waypoint[], activeWaypointIndex: number) {
  if (waypoints.length < 2) return;
  const body = JSON.stringify({ routeName, waypoints, activeWaypointIndex, savedAt: new Date().toISOString() });
  try { localStorage.setItem(ROUTE_STORAGE_KEY, body); } catch {}
  try { sessionStorage.setItem(ROUTE_STORAGE_KEY, body); } catch {}
  fetch("/api/route-state", { method: "POST", headers: { "Content-Type": "application/json" }, body }).catch(() => {});
}

function clearRouteStorage() {
  try { localStorage.removeItem(ROUTE_STORAGE_KEY); } catch {}
  try { sessionStorage.removeItem(ROUTE_STORAGE_KEY); } catch {}
  fetch("/api/route-state", { method: "DELETE" }).catch(() => {});
}

function ddm(value: number, lat: boolean) {
  const hemi = lat ? (value >= 0 ? "N" : "S") : value >= 0 ? "E" : "W";
  const abs = Math.abs(value), degrees = Math.floor(abs), minutes = (abs - degrees) * 60;
  return `${String(degrees).padStart(lat ? 2 : 3, "0")}° ${minutes.toFixed(3).padStart(6, "0")}' ${hemi}`;
}

function destinationZone(position: Waypoint) {
  if (position.lat >= 18 && position.lat <= 23 && position.lon >= -161 && position.lon <= -154) return { timeZone: "Pacific/Honolulu", label: "HST" };
  if (position.lat >= 10 && position.lat <= 22 && position.lon >= 138 && position.lon <= 150) return { timeZone: "Pacific/Guam", label: "ChST" };
  if (position.lat >= 24 && position.lat <= 46 && position.lon >= 129 && position.lon <= 146) return { timeZone: "Asia/Tokyo", label: "JST" };
  return null;
}

function etaText(hours: number | null, waypoint: Waypoint | undefined, from = Date.now(), clock?: Clock, index = 0) {
  if (hours === null || !waypoint || !Number.isFinite(hours)) return "--";
  const date = new Date(from + hours * 3600000);
  if (clock) {
    const hoursEast = clock.at(index, date.getTime(), waypoint.lon);
    const local = new Date(date.getTime() + (hoursEast ?? 0) * 3600000);
    return local.toLocaleString("en-US", { timeZone:"UTC", month:"short", day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23" }) + " " + (hoursEast === null ? "UTC" : utc(hoursEast));
  }
  const zone = destinationZone(waypoint);
  if (zone) return `${new Intl.DateTimeFormat("en-US", { timeZone: zone.timeZone, month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(date)} ${zone.label}`;
  const offset = Math.max(-12, Math.min(14, Math.round(waypoint.lon / 15)));
  const local = new Date(date.getTime() + offset * 3600000);
  const sign = offset >= 0 ? "+" : "";
  return `${local.toLocaleString("en-US", { timeZone: "UTC", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })} UTC${sign}${offset}`;
}

function mapInstance() {
  const host = document.getElementById("v12-map");
  if (!host) return null;
  const nodes = [host, ...Array.from(host.querySelectorAll<HTMLElement>("*"))];
  for (const node of nodes) if ((node as any).__navdashLeafletMap) return (node as any).__navdashLeafletMap;
  return null;
}


type MsiWarning = { id: string; area: string; number: string; body: string; provenance?: string };
type MsiPoint = [number, number];
const MSI_AREAS = ["I","II","III","IV","V","VI","VII","VIII","IX","X","XI","XII","XIII","XIV","XV","XVI","XVII","XVIII","XIX","XX","XXI","HYDROPAC","HYDROLANT"];
function msiCoordinates(text: string): MsiPoint[] {
  const pattern = /(?<![\d.])(\d{1,2})[°º\-\s]+(\d{1,2}(?:\.\d+)?)['′\s]*([NS])[\s,;/]+(\d{1,3})[°º\-\s]+(\d{1,2}(?:\.\d+)?)['′\s]*([EW])/gi;
  const points: MsiPoint[] = [];
  for (const m of text.matchAll(pattern)) {
    const lat = (Number(m[1]) + Number(m[2])/60)*(m[3].toUpperCase()==="S"?-1:1);
    const lon = (Number(m[4]) + Number(m[5])/60)*(m[6].toUpperCase()==="W"?-1:1);
    if(Number(m[2])<60 && Number(m[5])<60 && Math.abs(lat)<=90 && Math.abs(lon)<=180) points.push([lat,lon]);
  }
  return points;
}
function msiCross(a:MsiPoint,b:MsiPoint,c:MsiPoint) {
  return (b[1]-a[1])*(c[0]-a[0])-(b[0]-a[0])*(c[1]-a[1]);
}
function msiOnSegment(a:MsiPoint,b:MsiPoint,c:MsiPoint) {
  return Math.abs(msiCross(a,b,c))<1e-9 && c[0]>=Math.min(a[0],b[0])-1e-9 && c[0]<=Math.max(a[0],b[0])+1e-9 && c[1]>=Math.min(a[1],b[1])-1e-9 && c[1]<=Math.max(a[1],b[1])+1e-9;
}
function msiIntersects(a:MsiPoint,b:MsiPoint,c:MsiPoint,d:MsiPoint) {
  const x=msiCross(a,b,c),y=msiCross(a,b,d),z=msiCross(c,d,a),w=msiCross(c,d,b);
  return (x*y<0 && z*w<0)||msiOnSegment(a,b,c)||msiOnSegment(a,b,d)||msiOnSegment(c,d,a)||msiOnSegment(c,d,b);
}
function msiInside(p:MsiPoint,poly:MsiPoint[]) {
  let inside=false;
  for(let i=0,j=poly.length-1;i<poly.length;j=i++) {
    const a=poly[i],b=poly[j];
    if(msiOnSegment(a,b,p))return true;
    if((a[0]>p[0])!==(b[0]>p[0]) && p[1]<(b[1]-a[1])*(p[0]-a[0])/(b[0]-a[0])+a[1])inside=!inside;
  }
  return inside;
}
function msiBoundary(body:string,points:MsiPoint[]): MsiPoint[] | null {
  // Only a single expressly bounded polygon with a pure coordinate list; other shapes remain reference markers.
  const declarations=Array.from(body.matchAll(/\b(?:AREA BOUNDED BY(?: THE FOLLOWING (?:POINTS|POSITIONS))?|AREA ENCLOSED BY(?: LINES JOINING)?(?: THE FOLLOWING (?:POINTS|POSITIONS))?)\s*[:\n]/gi));
  if(declarations.length!==1 || /\b(?:RADIUS|CIRCLE|ARC|SECTOR|EXCLUDING|EXCEPT|CANCELLED)\b/i.test(body))return null;
  const tail=body.slice((declarations[0].index??0)+declarations[0][0].length);
  const lines=tail.trimStart().split(/\r?\n/);
  const coords:string[]=[];
  for(const line of lines) {
    if(!line.trim()) {if(coords.length)break;continue;}
    if(!/^\s*(?:\(?[A-Z]\)?[.)]?\s+)?\d{1,2}[°º\-\s]+\d{1,2}(?:\.\d+)?['′\s]*[NS][\s,;/]+\d{1,3}[°º\-\s]+\d{1,2}(?:\.\d+)?['′\s]*[EW]\s*[,;.]?\s*$/i.test(line))break;
    coords.push(line);
  }
  let poly=msiCoordinates(coords.join("\n"));
  if(poly.length!==points.length || poly.length<3 || poly.length>100)return null;
  if(poly[0][0]===poly[poly.length-1][0]&&poly[0][1]===poly[poly.length-1][1])poly=poly.slice(0,-1);
  if(poly.length<3||new Set(poly.map(p=>p.join(","))).size!==poly.length)return null;
  if(Math.max(...poly.map(p=>p[1]))-Math.min(...poly.map(p=>p[1]))>=180 || poly.some(p=>Math.abs(p[0])>=85))return null;
  if(!poly.some((p,i)=>Math.abs(msiCross(poly[0],poly[1],p))>1e-9))return null;
  for(let i=0;i<poly.length;i++)for(let j=i+2;j<poly.length;j++){
    if(i===0&&j===poly.length-1)continue;
    if(msiIntersects(poly[i],poly[(i+1)%poly.length],poly[j],poly[(j+1)%poly.length]))return null;
  }
  return poly;
}
function MsiOverlay({ enabled, route }: { enabled: boolean; route: Waypoint[] }) {
  const [status,setStatus]=useState("");
  const [showList,setShowList]=useState(false);
  const [manual,setManual]=useState<MsiWarning[]>([]);
  const [manualText,setManualText]=useState("");
  useEffect(()=>{try{const data=JSON.parse(localStorage.getItem("navdash-msi-manual-v1")||"[]");if(Array.isArray(data))setManual(data.filter(w=>typeof w?.body==="string"&&typeof w?.id==="string"));}catch{}},[]);
  const saveManual=(items:MsiWarning[])=>{setManual(items);try{localStorage.setItem("navdash-msi-manual-v1",JSON.stringify(items));}catch{}};
  const [received,setReceived]=useState<MsiWarning[]>([]);
  const [receiverStatus,setReceiverStatus]=useState("OFFLINE");
  useEffect(()=>{
    if(!enabled){setReceived([]);setReceiverStatus("OFFLINE");return;}
    let stopped=false, timer:number|undefined, ws:WebSocket|undefined;
    const connect=()=>{
      if(stopped)return;
      try{ws=new WebSocket(getEgcWebSocketUrl());}catch{setReceiverStatus("OFFLINE");timer=window.setTimeout(connect,5000);return;}
      ws.onopen=()=>{setReceiverStatus("CONNECTED");ws?.send(JSON.stringify({type:"egc-refresh"}));};
      ws.onerror=()=>setReceiverStatus("ERROR");
      ws.onclose=()=>{if(!stopped){setReceiverStatus("OFFLINE • last received retained");timer=window.setTimeout(connect,5000);}};
      ws.onmessage=event=>{try{
        const data=JSON.parse(String(event.data));
        if(data.type!=="egc-snapshot"||!Array.isArray(data.messages))return;
        setReceiverStatus(data.lastError?"RECEIVER ERROR • unverified":"SNAPSHOT • active status unverified");
        const normalized=(v:unknown)=>String(v??"").trim().toUpperCase().replace(/^NAVAREA\s*/,"");
        const key=(a:unknown,n:unknown)=>normalized(a)+":"+String(n??"").trim().replace(/^0+/,"").replace(/\/20(\d{2})$/,"/$1");
        const cancelled=new Set(data.messages.filter((m:any)=>m?.isCancellation&&m.cancelledNavarea&&m.cancelledWarningNumber).map((m:any)=>key(m.cancelledNavarea,m.cancelledWarningNumber)));
        setReceived(data.messages.filter((m:any)=>m&&typeof m.body==="string"&&m.body.trim()&&!m.isCancellation&&!cancelled.has(key(m.navarea,m.warningNumber))).map((m:any)=>({id:"egc:"+String(m.id),area:"NAVAREA "+(normalized(m.navarea)||"UNKNOWN"),number:String(m.warningNumber||m.sequence||"EGC"),body:m.body,provenance:"FELCOM received • active status unverified"})));
      }catch{}};
    };
    connect();return()=>{stopped=true;if(timer!==undefined)window.clearTimeout(timer);ws?.close();};
  },[enabled]);
  const [areas,setAreas]=useState<{id:string;label:string;location:string;points:MsiPoint[]}[]>([]);
  const fitRef=useRef<(id?:string)=>void>(()=>{});
  const [feed,setFeed]=useState<{warnings:MsiWarning[];failed:number;partial:number;receivedAt:string}|null>(null);
  useEffect(()=>{
    if(!enabled){setFeed(null);setAreas([]);setShowList(false);return;}
    let stopped=false;
    let abort:AbortController|null=null;
    const refresh=async()=>{
      abort?.abort();
      const controller=new AbortController();abort=controller;
      setStatus("MSI refreshing • previous display may be stale");
      const results=await Promise.allSettled(MSI_AREAS.map(async area=>{
        const key="navdash-msi-last-good-v1:"+area;
        try{
          const response=await fetch("/api/msi/nga?area="+area,{cache:"no-store",signal:controller.signal});
          const data=await response.json();
          if(data.stale&&Array.isArray(data.warnings)&&data.fetchedAt)return {warnings:(data.warnings as MsiWarning[]).map(w=>({...w,provenance:"STALE SHARED CACHE • "+data.fetchedAt+" • active status unverified"})),partial:true,stale:true};
          if(!response.ok||data.ok!==true||!Array.isArray(data.warnings))throw new Error(area);
          try{localStorage.setItem(key,JSON.stringify(data));}catch{}
          return {warnings:(data.warnings as MsiWarning[]).map(w=>({...w,provenance:(data.partial?"Partial online copy":"Online copy")+" • "+String(data.fetchedAt||"time unknown")})),partial:!!data.partial,stale:false};
        }catch(error){
          if(controller.signal.aborted)throw error;
          try{const data=JSON.parse(localStorage.getItem(key)||"null");if(data?.ok&&data.area===area&&Array.isArray(data.warnings)&&data.fetchedAt)return {warnings:(data.warnings as MsiWarning[]).map(w=>({...w,provenance:"STALE CACHE • "+data.fetchedAt+" • active status unverified"})),partial:true,stale:true};}catch{}
          throw error;
        }
      }));
      if(stopped||controller.signal.aborted)return;
      const good=results.flatMap(r=>r.status==="fulfilled"?[r.value]:[]);
      setFeed({warnings:good.flatMap(r=>r.warnings),failed:results.length-good.length+good.filter(r=>r.stale).length,partial:good.filter(r=>r.partial).length,receivedAt:new Date().toISOString()});
    };
    void refresh();
    const interval=window.setInterval(()=>void refresh(),300000);
    return()=>{stopped=true;abort?.abort();window.clearInterval(interval);};
  },[enabled]);
  useEffect(()=>{
    if(!enabled)return;
    let stopped=false;
    let timer:number|undefined;
    let cleanup=()=>{};
    const draw=async()=>{
      const map=mapInstance();
      if(!map){timer=window.setTimeout(draw,500);return;}
      try{
        const L=await import("leaflet");
        if(stopped)return;
        const paneName="navdash-msi-warning-v1";
        const pane=map.getPane(paneName)||map.createPane(paneName);
        pane.style.zIndex="710";
        const popupPaneName="navdash-msi-popup-v1";
        const popupPane=map.getPane(popupPaneName)||map.createPane(popupPaneName);
        popupPane.style.zIndex="770";
        const layer=L.layerGroup().addTo(map);
        const plotted:{id:string;label:string;location:string;points:MsiPoint[]}[]=[];
        const polygonsById=new Map<string,import("leaflet").Path>();
        cleanup=()=>{layer.remove();fitRef.current=()=>{};};
        const seen=new Set<string>(),legs=new Set<number>();
        let markers=0,polygons=0,review=0;
        const samples=routeGeometryPoints(route,1);
        const popup=(warning:MsiWarning,label:string)=>{
          const node=document.createElement("div"),title=document.createElement("strong"),body=document.createElement("pre");
          title.textContent=warning.area+" "+warning.number+" • "+label+" • "+(warning.provenance||"Active status unverified");
          body.style.cssText="white-space:pre-wrap;max-height:240px;overflow:auto;font-size:12px";
          body.textContent=warning.body;node.append(title,body);return node;
        };
        for(const warning of [...(feed?.warnings??[]),...received,...manual]){
          if(!warning.body||seen.has(warning.id))continue;seen.add(warning.id);
          const points=msiCoordinates(warning.body);
          const poly=msiBoundary(warning.body,points);
          const color=/\b(?:FIRING|BOMBING|GUNNERY|RESTRICTED|MISSILE|LIVE FIRE)\b/i.test(warning.body)?"#ef4444":"#f59e0b";
          if(poly){
            polygons++;
            const polygon=L.polygon(poly,{pane:paneName,color,weight:3,dashArray:"6 4",fillOpacity:.23}).bindPopup(popup(warning,"Parsed boundary • verify original"),{maxWidth:360,pane:popupPaneName}).addTo(layer);
            polygonsById.set(warning.id,polygon);
            const center=polygon.getBounds().getCenter();
            const location=`${Math.abs(center.lat).toFixed(3)}°${center.lat<0?"S":"N"} ${Math.abs(center.lng).toFixed(3)}°${center.lng<0?"W":"E"}`;
            plotted.push({id:warning.id,label:warning.area+" "+warning.number,location,points:poly});
            for(let i=1;i<samples.length;i++){
              const a:MsiPoint=[samples[i-1].lat,samples[i-1].lon],b:MsiPoint=[samples[i].lat,samples[i].lon];
              if(Math.abs(a[1]-b[1])>=180||Math.abs(a[0])>=85||Math.abs(b[0])>=85)continue;
              if(msiInside(a,poly)||msiInside(b,poly)||poly.some((p,j)=>msiIntersects(a,b,p,poly[(j+1)%poly.length])))legs.add(samples[i].legIndex);
            }
          }else{
            review++;
            for(const point of points){
              const marker=L.circleMarker(point,{pane:paneName,radius:7,color,weight:2,fillOpacity:.5}).bindPopup(popup(warning,"Coordinate reference only • boundary unverified"),{maxWidth:360,pane:popupPaneName}).addTo(layer);if(!polygonsById.has(warning.id))polygonsById.set(warning.id,marker);markers++;
            }
            if(points.length)plotted.push({id:warning.id,label:warning.area+" "+warning.number+" • reference",location:points.length+" coordinate(s)",points});
          }
        }
        for(const leg of legs){
          const path=samples.filter((p,i)=>p.legIndex===leg||(i+1<samples.length&&samples[i+1].legIndex===leg)).map(p=>[p.lat,p.lon] as MsiPoint);
          if(path.length>1)L.polyline(path,{pane:paneName,color:"#ef4444",weight:5,opacity:.85,dashArray:"8 6"}).bindTooltip("Potential MSI intersection: leg "+leg+" • verify original warning").addTo(layer);
        }
        fitRef.current=(id?:string)=>{
          const points=id?plotted.find(item=>item.id===id)?.points??[]:plotted.flatMap(item=>item.points);
          if(!points.length)return;
          map.fitBounds(L.latLngBounds(points),{padding:[65,65],maxZoom:12,animate:false});
          if(id)polygonsById.get(id)?.openPopup();
        };
        setAreas(plotted);
        setStatus("MSI • "+polygons+" parsed areas • "+markers+" references • "+review+" warnings need geometry review • "+legs.size+" potential leg conflicts • "+(feed?.failed??MSI_AREAS.length)+"/"+MSI_AREAS.length+" online feeds unavailable • "+(feed?.partial??0)+" partial/stale • "+(feed?.receivedAt.slice(11,16)??"--:--")+" UTC • NOT route clearance");
      }catch{if(!stopped){setAreas([]);setStatus("MSI map unavailable • verify broadcasts");}}
    };
    void draw();
    return()=>{stopped=true;if(timer!==undefined)window.clearTimeout(timer);cleanup();};
  },[enabled,feed,route,received,manual]);
  if(!enabled)return null;
  return <div className="absolute left-2 top-12 z-[1000] max-w-[80%] border border-amber-400/50 bg-[#071019]/95 px-2 py-1 text-[10px] font-bold text-amber-200">{status||"MSI loading"} <Link href="/msi" className="underline">Open MSI</Link><details className="mt-1"><summary>MANUAL MSI ({manual.length})</summary><textarea className="mt-1 w-full bg-slate-900 text-white" rows={3} value={manualText} onChange={e=>setManualText(e.target.value)} placeholder="Paste original warning including coordinates"/><button type="button" disabled={!manualText.trim()} onClick={()=>{saveManual([...manual,{id:"manual:"+crypto.randomUUID(),area:"MANUAL",number:new Date().toISOString().slice(0,16),body:manualText.trim(),provenance:"Manual entry • validity unverified"}]);setManualText("");}}>ADD WARNING</button>{manual.map(w=><div key={w.id}>{w.number} <button type="button" onClick={()=>saveManual(manual.filter(x=>x.id!==w.id))}>REMOVE</button></div>)}</details><div>FELCOM: {receiverStatus}. Online coverage incomplete. Approximate centerline screen only, no XTD, timing, or cancellation validation.</div><div className="mt-1 flex gap-2"><button type="button" disabled={!areas.length} onClick={()=>fitRef.current()} className="border border-amber-400/60 px-2 py-1 disabled:opacity-40">MSI FIT</button><button type="button" aria-expanded={showList} onClick={()=>setShowList(v=>!v)} className="border border-amber-400/60 px-2 py-1">{showList?"HIDE":"SHOW"} OBJECTS ({areas.length})</button></div>{showList&&<div className="mt-1 max-h-40 overflow-auto">{areas.length?areas.map(item=><button key={item.id} type="button" onClick={()=>fitRef.current(item.id)} className="block w-full border-t border-amber-400/20 px-2 py-1 text-left hover:bg-white/10">{item.label} · {item.location} ↗</button>):<div className="p-1">No geographic objects plotted. Coverage may be unavailable.</div>}</div>}</div>;
}

function HeadingRose({ heading, cog, day }: { heading: number | null; cog: number | null; day: boolean }) {
  const valid = heading !== null && Number.isFinite(heading) && heading >= 0 && heading < 360;
  const value = valid ? heading : null;
  const course = cog !== null && Number.isFinite(cog) && cog >= 0 && cog < 360 ? cog : null;
  const courseColor = day ? "#16723d" : "#55c991";
  const ink = day ? "#40566a" : "#a0b1bf";
  const ring = day ? "#a4b3bf" : "#344957";
  const gold = day ? "#805b16" : "#e6bb6e";
  const cyan = day ? "#08758c" : "#69d6ed";
  return (
    <div className="pointer-events-none absolute bottom-8 right-3 z-[700] w-[160px] max-[1100px]:w-[132px] rounded-full" role="img" aria-label={`${value === null ? "True heading unavailable" : `True heading ${Math.round(value) % 360} degrees`}; ${course === null ? "Course over ground unavailable" : `Course over ground ${Math.round(course) % 360} degrees`}`}>
      <svg viewBox="0 0 260 291" className="block w-full h-auto" aria-hidden="true">
        <circle cx="130" cy="121" r="118" fill={day ? "#f7fafc" : "#0b1520"} fillOpacity=".94" stroke={ring} />
        <circle cx="130" cy="121" r="98" fill="none" stroke={ring} />
        {Array.from({ length: 72 }, (_, i) => {
          const a = i * 5;
          return <line key={a} x1="130" y1={a % 30 === 0 ? 7 : a % 10 === 0 ? 12 : 16} x2="130" y2="23" transform={`rotate(${a} 130 121)`} stroke={ink} strokeWidth={a % 30 === 0 ? 1.6 : .8} />;
        })}
        {["N", "NE", "E", "SE", "S", "SW", "W", "NW"].map((label, i) => {
          const a = i * Math.PI / 4;
          return <text key={label} x={130 + 80 * Math.sin(a)} y={125 - 80 * Math.cos(a)} textAnchor="middle" fill={i === 0 ? gold : ink} fontSize={i % 2 === 0 ? 15 : 11} fontWeight="600">{label}</text>;
        })}
        <circle cx="130" cy="121" r="58" fill="none" stroke={ring} strokeDasharray="2 5" />
        {value !== null && <g transform={`rotate(${value} 130 121)`}>
          <path d="M130 8 L124 20 L136 20 Z" fill={gold} />
          <line x1="130" y1="25" x2="130" y2="77" stroke={gold} strokeWidth="1.5" strokeDasharray="5 4" />
          <path d="M130 73 Q148 88 149 109 L149 155 Q130 165 111 155 L111 109 Q112 88 130 73 Z" fill={day ? "#dce8ef" : "#1b3544"} stroke={cyan} strokeWidth="1.8" />
          <rect x="118" y="95" width="24" height="19" rx="2" fill={cyan} fillOpacity=".45" stroke={cyan} />
          <rect x="118" y="121" width="24" height="29" rx="1" fill={day ? "#edf4f7" : "#10212c"} stroke={ring} />
          <circle cx="111" cy="114" r="2.5" fill="#ef6666" />
          <circle cx="149" cy="114" r="2.5" fill="#55c991" />
        </g>}
        {course !== null && <g transform={`rotate(${course} 130 121)`}>
          <line x1="130" y1="121" x2="130" y2="15" stroke={courseColor} strokeWidth="2.5" strokeDasharray="7 4" />
          <path d="M124 23 L130 12 L136 23" fill="none" stroke={courseColor} strokeWidth="2.5" strokeLinejoin="round" />
        </g>}
        <rect x="65" y="224" width="130" height="63" rx="8" fill={day ? "#f7fafc" : "#0b1520"} fillOpacity=".94" stroke={ring} />
        <text x="130" y="250" textAnchor="middle" fill={gold} fontSize="24" fontWeight="700">{value === null ? "---" : `${String(Math.round(value) % 360).padStart(3, "0")}° T`}</text>
        <text x="130" y="269" textAnchor="middle" fill={ink} fontSize="11" fontWeight="600">{value === null ? "HDG UNAVAILABLE" : "TRUE HEADING"}</text>
        <text x="130" y="283" textAnchor="middle" fill={courseColor} fontSize="13" fontWeight="700">{course === null ? "COG ---" : `COG ${String(Math.round(course) % 360).padStart(3, "0")}° T`}</text>
      </svg>
    </div>
  );
}


type BridgeWeather = {
  windKt?: number | null; windDirectionDeg?: number | null; gustKt?: number | null;
  waveHeightFt?: number | null; wavePeriodSec?: number | null;
  pressureHpa?: number | null; airTempF?: number | null;
};

function WeatherInstrument({ ship, day }: { ship: OwnShip | null; day: boolean }) {
  const shipRef = useRef(ship);
  useEffect(() => { shipRef.current = ship; }, [ship]);
  const hasFix = ship !== null;
  const [weather, setWeather] = useState<BridgeWeather | null>(null);
  const [status, setStatus] = useState("WAITING FOR GPS");
  const [validAt, setValidAt] = useState("");
  useEffect(() => {
    setWeather(null);
    setValidAt("");
    if (!hasFix) { setStatus("WAITING FOR GPS"); return; }
    let stopped = false;
    let controller: AbortController | null = null;
    const load = async () => {
      const fix = shipRef.current;
      if (!fix || Date.now() - fix.lastSeen > WAYPOINT_ETA_FIX_MAX_AGE_MS || controller) return;
      controller = new AbortController();
      const active = controller;
      const timeout = window.setTimeout(() => active.abort(), 65000);
      setStatus("UPDATING MODEL");
      // Existing samplers require two points. The second point is only a nearby
      // support sample; the instrument always reads the first (own-ship) point.
      const points = [{ lat: fix.lat, lon: fix.lon, distanceNm: 0 },
        { lat: fix.lat > 89.99 ? fix.lat - .01 : fix.lat + .01, lon: fix.lon, distanceNm: .6 }];
      const valid = new Date(Math.round(Date.now() / 3600000) * 3600000).toISOString();
      const read = async (url: string): Promise<BridgeWeather> => {
        try {
          const response = await fetch(url, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ points, validTimes: [valid] }), signal: active.signal,
            cache: "no-store",
          });
          if (!response.ok) return {};
          const data = await response.json();
          return data?.frames?.[0]?.points?.[0] ?? {};
        } catch { return {}; }
      };
      try {
        const [atmos, wave] = await Promise.all([read("/api/gfs-atmos-route"), read("/api/gfs-wave-route")]);
        if (stopped) return;
        const merged = { ...atmos, waveHeightFt: wave.waveHeightFt, wavePeriodSec: wave.wavePeriodSec };
        const available = [merged.windKt, merged.waveHeightFt, merged.airTempF, merged.pressureHpa].some(v => typeof v === "number" && Number.isFinite(v));
        setWeather(available ? merged : null);
        setValidAt(available ? valid : "");
        setStatus(available ? "NOAA MODEL" : "WX UNAVAILABLE");
      } finally { window.clearTimeout(timeout); controller = null; }
    };
    void load();
    const timer = window.setInterval(load, 10 * 60 * 1000);
    return () => { stopped = true; window.clearInterval(timer); controller?.abort(); };
  }, [hasFix]);
  const data = hasFix ? weather : null;
  const fmt = (value: number | null | undefined, digits = 0) => typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "--";
  const windDir = data?.windDirectionDeg;
  const direction = typeof windDir === "number" && Number.isFinite(windDir)
    ? ["N","NE","E","SE","S","SW","W","NW"][Math.round(((windDir % 360 + 360) % 360) / 45) % 8] : "--";
  const ink = day ? "#40566a" : "#a0b1bf";
  const green = day ? "#08754c" : "#65dba3";
  const ring = day ? "#a4b3bf" : "#344957";
  const label = !hasFix ? "WAITING FOR GPS" : status;
  return (
    <Link href="/route-weather-lab" className="absolute bottom-8 left-3 z-[700] w-[160px] max-[1100px]:w-[132px] rounded-lg" aria-label="Open weather dashboard" title="NOAA model guidance sampled at own-ship GPS position, not onboard observations">
      <svg viewBox="0 0 260 285" className="block w-full h-auto" role="img" aria-label={label}>
        <rect x="3" y="3" width="254" height="278" rx="16" fill={day ? "#f7fafc" : "#0b1520"} fillOpacity=".94" stroke={ring}/>
        <text x="130" y="26" textAnchor="middle" fill={green} fontSize="15" fontWeight="700">WEATHER CONDITIONS</text>
        <circle cx="68" cy="86" r="39" fill="none" stroke={ring}/>
        {Array.from({length:36}, (_, i) => <line key={i} x1="68" y1="47" x2="68" y2={i % 9 === 0 ? 56 : 51} transform={`rotate(${i * 10} 68 86)`} stroke={ink}/>)}
        {["N","E","S","W"].map((d,i) => <text key={d} x={68+49*Math.sin(i*Math.PI/2)} y={90-49*Math.cos(i*Math.PI/2)} textAnchor="middle" fill={ink} fontSize="11">{d}</text>)}
        {typeof windDir === "number" && Number.isFinite(windDir) && <g transform={`rotate(${windDir} 68 86)`}><path d="M68 57 L68 113 M59 103 L68 113 L77 103" fill="none" stroke={green} strokeWidth="3"/><circle cx="68" cy="86" r="3" fill={green}/></g>}
        <text x="137" y="62" fill={ink} fontSize="13">WIND FROM {direction}</text>
        <text x="137" y="92" fill={green} fontSize="29" fontWeight="700">{fmt(data?.windKt)} kt</text>
        <text x="137" y="112" fill={ink} fontSize="14">GUST {fmt(data?.gustKt)} kt</text>
        <line x1="15" x2="245" y1="139" y2="139" stroke={ring}/>
        {[
          ["SEAS", fmt(data?.waveHeightFt, 1) + " ft"],
          ["PERIOD", fmt(data?.wavePeriodSec) + " s"],
          ["PRESSURE", fmt(data?.pressureHpa) + " hPa"],
          ["AIR TEMP", fmt(data?.airTempF) + " °F"],
        ].map(([name, value], i) => <g key={name}><text x="18" y={159+i*24} fill={ink} fontSize="15">{name}</text><text x="242" y={159+i*24} textAnchor="end" fill={green} fontSize="16" fontWeight="600">{value}</text></g>)}
        <line x1="15" x2="245" y1="237" y2="237" stroke={ring}/>
        <text x="130" y="253" textAnchor="middle" fill={ink} fontSize="12" fontWeight="600">{label}</text>
        <text x="130" y="269" textAnchor="middle" fill={ink} fontSize="11">{hasFix && validAt ? `VALID ${validAt.slice(5,10)} ${validAt.slice(11,16)}Z` : "MODEL · NOT OBSERVED"}</text>
      </svg>
    </Link>
  );
}

export default function NavDashConsole({ bridgeLayout = false }: { bridgeLayout?: boolean }) {
  const { nightMode, toggleTheme } = useBridgeTheme();
  const day = !nightMode;
  const routeSocketRef = useRef<WebSocket | null>(null);
  const [routeName, setRouteName] = useState("No route loaded");
  const [route, setRoute] = useState<Waypoint[]>([]);
  const [activeIndex, setActiveIndex] = useState(1);
  const [ownShip, setOwnShip] = useState<OwnShip | null>(null);
  const [aisStatus, setAisStatus] = useState("GPS CHECK");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [vectorOn, setVectorOn] = useState(true);
  const [msiOn, setMsiOn] = useState(false);
  const [aisOn, setAisOn] = useState(true);
  const [waypointEtaFixExpired, setWaypointEtaFixExpired] = useState(false);
  const ownShipLastSeen = ownShip?.lastSeen;

  useEffect(() => {
    if (!bridgeLayout || ownShipLastSeen === undefined) return;
    const remaining = WAYPOINT_ETA_FIX_MAX_AGE_MS - (Date.now() - ownShipLastSeen);
    setWaypointEtaFixExpired(remaining <= 0);
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setWaypointEtaFixExpired(true), remaining);
    return () => window.clearTimeout(timer);
  }, [bridgeLayout, ownShipLastSeen]);

  useEffect(() => {
    const sync = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", sync);
    sync();
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const restore = async () => {
      let restored: any = null;
      try { const local = localStorage.getItem(ROUTE_STORAGE_KEY); if (local) restored = normalizeRoute(JSON.parse(local)); } catch {}
      if (!restored) {
        try { const response = await fetch("/api/route-state", { cache: "no-store" }); if (response.ok) restored = normalizeRoute(await response.json()); } catch {}
      }
      if (!cancelled && restored) {
        setRouteName(restored.routeName);
        setRoute(restored.waypoints);
        setActiveIndex(restored.activeWaypointIndex);
      }
    };
    restore();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let disposed = false;
    let reconnectTimer = 0;
    let ws: WebSocket | null = null;

    const connect = () => {
      if (disposed) return;
      const next = new WebSocket(getAisWebSocketUrl());
      ws = next;
      routeSocketRef.current = next;
      next.onopen = () => setAisStatus("GPS CHECK");
      next.onerror = () => setAisStatus("GPS CHECK");
      next.onclose = () => {
        setAisStatus("GPS CHECK");
        if (routeSocketRef.current === next) routeSocketRef.current = null;
        if (!disposed) reconnectTimer = window.setTimeout(connect, 2000);
      };
      next.onmessage = (event) => {
        let msg: any = event.data;
        try { msg = JSON.parse(event.data); } catch {}
        if (msg?.type === "route-state") {
          const nextRoute = normalizeRoute(msg);
          if (nextRoute) { setRouteName(nextRoute.routeName); setRoute(nextRoute.waypoints); setActiveIndex(nextRoute.activeWaypointIndex); }
          return;
        }
        const line = extractNmea(msg);
        if (!line) return;
        const decoded = decodeOwnShip(line);
        if (decoded) { setOwnShip(decoded); setAisStatus("GPS LIVE"); }
      };
    };

    connect();
    return () => {
      disposed = true;
      window.clearTimeout(reconnectTimer);
      if (routeSocketRef.current === ws) routeSocketRef.current = null;
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
    };
  }, []);

  useEffect(() => {
    if (!ownShip || route.length < 2) return;
    setActiveIndex((current) => logicalRouteLegIndex(route, ownShip, current) ?? current);
  }, [ownShip?.lat, ownShip?.lon, route]);

  useEffect(() => {
    if (route.length >= 2) saveRoute(routeName, route, activeIndex);
  }, [routeName, route, activeIndex]);

  useEffect(() => {
    const host = document.getElementById("v12-map");
    if (!host) return;
    host.querySelectorAll<SVGElement>("path, circle").forEach((el) => {
      if ((el.getAttribute("stroke") || "").toLowerCase() !== "#22d3ee") return;
      const isVector = Boolean((el.getAttribute("stroke-dasharray") || "").trim());
      el.style.display = aisOn && (!isVector || vectorOn) ? "" : "none";
    });
  }, [aisOn, vectorOn, ownShip]);

  const navigation = useMemo(
    () => calculateNavigationSolution(route, ownShip, activeIndex),
    [route, ownShip, activeIndex],
  );
  const destination = navigation?.destination ?? route[route.length - 1];
  const start = navigation?.start ?? route[Math.max(0, activeIndex - 1)];
  const next = navigation?.next ?? route[activeIndex];
  const metrics = navigation?.metrics ?? null;
  const dtg = navigation?.dtg ?? null;
  const etaHours = navigation?.etaHours ?? null;
  const brg = navigation?.bearing ?? null;
  const legText = start && next ? `${start.id} → ${next.id}` : "--";
  const routeLoaded = route.length >= 2;

  async function loadRtz(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const parsed = parseRtz(await file.text());
      setRouteName(parsed.routeName || file.name.replace(/\.(rtz|xml)$/i, ""));
      setRoute(parsed.waypoints);
      setActiveIndex(1);
      const payload = { type: "route-state", routeName: parsed.routeName, waypoints: parsed.waypoints, activeWaypointIndex: 1, savedAt: new Date().toISOString() };
      if (routeSocketRef.current?.readyState === WebSocket.OPEN) routeSocketRef.current.send(JSON.stringify(payload));
    } catch (error) { window.alert(error instanceof Error ? error.message : "Could not load RTZ route."); }
  }

  function clearRoute() {
    clearRouteStorage();
    setRouteName("No route loaded");
    setRoute([]);
    setActiveIndex(1);
    if (routeSocketRef.current?.readyState === WebSocket.OPEN) routeSocketRef.current.send(JSON.stringify({ type: "route-clear" }));
  }

  async function toggleFullscreen() {
    try {
      if (!document.fullscreenElement) { localStorage.setItem(FULLSCREEN_PREF_KEY, "true"); await document.documentElement.requestFullscreen(); }
      else { localStorage.setItem(FULLSCREEN_PREF_KEY, "false"); await document.exitFullscreen(); }
    } catch {}
  }

  function centerOwnShip() {
    const map = mapInstance();
    if (map && ownShip) map.panTo([ownShip.lat, ownShip.lon], { animate: true, duration: 0.5 });
  }

  function fitRoute() {
    const map = mapInstance();
    if (map && route.length >= 2) map.fitBounds(route.map((wp) => [wp.lat, wp.lon]), { padding: [40, 40], animate: false });
  }

  const control = day ? "border-slate-300 bg-white text-slate-900" : "border-white/15 bg-[#071019] text-slate-100";
  const panel = day ? "border-slate-300 bg-white" : "border-white/15 bg-[#071019]";

  const xte = metrics ? `${metrics.xte.toFixed(2)} NM ${metrics.side}` : "--";
  const clock = useClock(route, navigation?.activeIndex ?? activeIndex, ownShip, etaHours);
  const eta = etaText(etaHours, destination, Date.now(), bridgeLayout ? clock : undefined, route.length-1);
  const nextWaypointEta = bridgeLayout && navigation && navigation.etaHours !== null
    && ownShip && aisStatus === "GPS LIVE" && !waypointEtaFixExpired
    ? etaText(navigation.nextDistance / ownShip.sog, navigation.next, ownShip.lastSeen, clock, navigation.activeIndex)
    : "--";

  return (
    <main className={day ? "min-h-screen bg-[#eef2f5] text-slate-900" : "min-h-screen bg-[#04080c] text-slate-100"}>
      <div className={`navdash-current-console ${bridgeLayout ? "bridge-watch-layout" : ""} ${day ? "navdash-v12-day" : "navdash-v12-night"} min-h-screen p-[6px]`}>
        <div id="bc-v2-topbar" className={`grid h-[46px] grid-cols-[260px_1fr_180px] items-center border px-3 ${day ? "border-amber-800/30 bg-white" : "border-wardGold/30 bg-[#071019]"}`}>
          <div className="bc2-brand flex items-center gap-2.5">
            <span className="bc2-logo grid h-7 w-7 place-items-center border border-wardGold text-[15px] font-black text-wardGold">N</span>
            <span className="flex flex-col leading-none"><b className="tracking-[.08em]">NAVDASH</b><small className="mt-1 text-[8px] tracking-[.14em] text-slate-500">M/V MB480 · BRIDGE CONSOLE</small></span>
          </div>
          <div className="bc2-center flex justify-center gap-2 text-[9px] font-bold tracking-[.08em]">
            <span className={`live border px-2 py-1 ${control}`}><i className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${aisStatus === "GPS LIVE" ? "bg-emerald-400" : "bg-amber-400"}`} />{aisStatus}</span>
            <span id="bc2-top-route" className={`border px-2 py-1 ${control}`}>{routeLoaded ? routeName : "NO ROUTE"}</span>
            <span id="bc2-top-leg" className={`border px-2 py-1 ${control}`}>{legText === "--" ? "LEG --" : `LEG ${legText}`}</span>
            <span id="bc2-top-dtg" className={`border px-2 py-1 ${control}`}>{dtg === null ? "DTG --" : `DTG ${dtg.toFixed(0)} NM`}</span>
            {bridgeLayout && <ClockButton key={clock.key} clock={clock} control={control} />}
          </div>
          <div className="bc2-clock flex items-center justify-end gap-3 text-right text-[9px] font-black tracking-[.16em] text-wardGold">
            <span>NAVIGATION</span>
            <form action="/api/session" method="post">
              <button type="submit" name="action" value="logout" className={`h-[30px] border px-3 text-[10px] font-black ${control}`}>SIGN OUT</button>
            </form>
          </div>
        </div>

        <header className={`mt-[5px] border p-1.5 ${panel}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="sr-only">NavDash bridge controls</div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <label className="inline-flex h-[30px] min-w-[108px] cursor-pointer items-center justify-center border border-wardGold/60 bg-wardGold px-2 text-[10px] font-black text-black">LOAD RTZ<input type="file" accept=".rtz,.xml" onChange={loadRtz} className="hidden" /></label>
              <button onClick={clearRoute} disabled={!routeLoaded} className={`h-[30px] min-w-[108px] border px-2 text-[10px] font-black ${routeLoaded ? "border-red-400/50 text-red-400" : "border-slate-400/20 text-slate-500"}`}>CLEAR ROUTE</button>
              <button onClick={toggleFullscreen} className={`h-[30px] min-w-[108px] border px-2 text-[10px] font-black ${control}`}>{isFullscreen ? "EXIT FULLSCREEN" : "FULLSCREEN"}</button>
              {bridgeLayout ? (
                <Link href="/storm-map" className={`bc-header-nav border font-black ${control}`}>Storm Map</Link>
              ) : (
                <button onClick={() => { window.location.href = "/storm-map"; }} className={`h-[30px] min-w-[108px] border px-2 text-[10px] font-black ${control}`}>STORM MAP</button>
              )}
              <Link href="/navbrief" className={`h-[30px] min-w-[108px] border px-2 text-[10px] font-black inline-flex items-center justify-center ${control}`}>NAV BRIEF</Link>
              <button onClick={toggleTheme} className={`h-[30px] min-w-[108px] border px-2 text-[10px] font-black ${control}`}>{day ? "NIGHT MODE" : "DAY MODE"}</button>
            </div>
          </div>
        </header>

        <div className="bc2-workspace mt-[5px] grid grid-cols-[minmax(0,1fr)_330px] gap-[5px] max-[900px]:grid-cols-1">
          <section id="v12-section-chart" className={`relative min-w-0 border ${panel}`}>
            <div id="bc-chart-tools" className={`absolute left-2 top-2 z-[1100] flex gap-1 border p-1 ${day ? "border-slate-300 bg-white/95" : "border-white/20 bg-[#04080c]/90"}`}>
              <button onClick={centerOwnShip} className={`h-7 border px-2.5 text-[9px] font-black tracking-[.08em] ${control}`}>OWN SHIP</button>
              <button onClick={fitRoute} className={`h-7 border px-2.5 text-[9px] font-black tracking-[.08em] ${control}`}>ROUTE FIT</button>
              <button onClick={() => setVectorOn((v) => !v)} className={`h-7 border px-2.5 text-[9px] font-black tracking-[.08em] ${vectorOn ? "border-wardGold/60 text-wardGold" : control}`}>VECTOR {vectorOn ? "ON" : "OFF"}</button>
              <button onClick={() => setAisOn((v) => !v)} className={`h-7 border px-2.5 text-[9px] font-black tracking-[.08em] ${aisOn ? "border-cyan-400/60 text-cyan-400" : control}`}>AIS {aisOn ? "ON" : "OFF"}</button>
              {bridgeLayout && <button onClick={() => setMsiOn(v => !v)} aria-pressed={msiOn} className={`h-7 border px-2.5 text-[9px] font-black tracking-[.08em] ${msiOn ? "border-amber-400/60 text-amber-400" : control}`}>MSI {msiOn ? "ON" : "OFF"}</button>}
            </div>
            {bridgeLayout && <MsiOverlay enabled={msiOn} route={route} />}
            <div id="v12-map" className="relative h-[calc(100vh-122px)] min-h-[650px] w-full overflow-hidden bg-[#0a141d] max-[900px]:min-h-[420px]" />
            {bridgeLayout && <HeadingRose day={day} heading={aisStatus === "GPS LIVE" && !waypointEtaFixExpired ? ownShip?.heading ?? null : null} cog={aisStatus === "GPS LIVE" && !waypointEtaFixExpired ? ownShip?.cog ?? null : null} />}
            {bridgeLayout && <WeatherInstrument day={day} ship={aisStatus === "GPS LIVE" && !waypointEtaFixExpired ? ownShip : null} />}
          </section>

          <aside className="min-w-[330px] max-[900px]:min-w-0">
            <section id="bc-v2-instruments" className={`flex min-h-[650px] h-full flex-col border ${panel}`}>
              <div className="bc2-rail-title relative border-b border-white/10 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className={`block text-[8px] font-black tracking-[.16em] ${day ? "text-[#52606d]" : "text-wardGold"}`}>VOYAGE</span>
                  <BridgeWaypointEtaList clock={clock} day={day} />
                </div>
                <b id="bc2-route" className={`mt-2 block truncate text-lg font-black ${day ? "text-[#1f3a56]" : "text-wardGold"}`}>{routeName}</b>
                <small id="bc2-dest" className="mt-1.5 block truncate text-[11px] text-slate-400">{destination?.name || "--"}</small>
              </div>
              {bridgeLayout && (
                <div className="bc2-watch-readouts">
                  <div className="bc2-next-waypoint">
                    <span className="bc2-readout-label">Next waypoint</span>
                    <strong>{next?.name || next?.id || "--"}</strong>
                    <div id="bc2-next-eta" className="mt-1.5 text-sm font-semibold tabular-nums text-[color:var(--bc-watch-value)]">
                      ETA {nextWaypointEta}
                    </div>
                  </div>
                  <div>
                    <span className="bc2-readout-label">XTE</span>
                    <strong id="bc2-xte">{xte}</strong>
                  </div>
                  <div>
                    <span className="bc2-readout-label">Destination ETA</span>
                    <strong id="bc2-eta">{eta}</strong>
                  </div>
                </div>
              )}
              <div className="bc2-pos border-b border-white/10 p-3.5"><label className="block text-[8px] font-black tracking-[.16em] text-slate-500">OWN SHIP</label><strong id="bc2-lat" className="mt-1 block whitespace-nowrap text-[23px] font-black text-cyan-400">{ownShip ? `LAT ${ddm(ownShip.lat, true)}` : "--"}</strong><strong id="bc2-lon" className="block whitespace-nowrap text-[23px] font-black text-cyan-400">{ownShip ? `LON ${ddm(ownShip.lon, false)}` : "--"}</strong></div>
              <div className="bc2-big-grid grid grid-cols-2 border-b border-white/10">
                <div className="border-b border-r border-white/10 p-3"><label>COG</label><strong id="bc2-cog">{ownShip && ownShip.cog >= 0 && ownShip.cog < 360 ? `${ownShip.cog.toFixed(1)}°` : "--"}</strong></div>
                <div className="border-b border-white/10 p-3"><label>SOG</label><strong id="bc2-sog">{ownShip ? `${ownShip.sog.toFixed(1)} KT` : "--"}</strong></div>
                <div className="border-r border-white/10 p-3"><label>HDG</label><strong id="bc2-hdg">{ownShip?.heading == null ? "--" : `${ownShip.heading.toFixed(0)}°`}</strong></div>
                {!bridgeLayout && <div className="p-3"><label>XTE</label><strong id="bc2-xte">{xte}</strong></div>}
              </div>
              <div className="bc2-leg border-b border-white/10 p-3.5"><label>ACTIVE LEG</label><strong id="bc2-leg" className={`block text-2xl font-black ${day ? "text-[#1f3a56]" : "text-wardGold"}`}>{legText}</strong><small id="bc2-legname" className="hidden">{start && next ? `${start.name} → ${next.name}` : "--"}</small></div>
              <div className="bc2-small-grid grid grid-cols-2 border-b border-white/10">
                <div className="border-b border-r border-white/10 p-3"><label>DTG</label><strong id="bc2-dtg">{dtg === null ? "--" : `${dtg.toFixed(0)} NM`}</strong></div>
                {!bridgeLayout && <div className="border-b border-white/10 p-3"><label>ETA</label><strong id="bc2-eta">{eta}</strong></div>}
                <div className="border-r border-white/10 p-3"><label>BRG</label><strong id="bc2-brg">{brg === null ? "--" : `${brg.toFixed(1)}°T`}</strong></div>
                <div className="p-3"><label>CORRIDOR</label><strong>2.0 NM</strong></div>
              </div>
              <div id="bc2-system-strip" className="mt-auto grid grid-cols-2 gap-px border-t border-white/10"><span id="bc2-status-ais" className="p-2 text-center text-[8px] font-black">{aisStatus === "GPS LIVE" ? "● GPS LIVE" : "◆ GPS CHECK"}</span><span id="bc2-status-route" className="p-2 text-center text-[8px] font-black">{routeLoaded ? "● ROUTE LOADED" : "◆ NO ROUTE"}</span></div>
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}

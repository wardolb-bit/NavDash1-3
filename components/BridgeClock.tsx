"use client";

import { useEffect, useRef, useState } from "react";
import { geodesicDistanceNm, normalizeLongitude, routeSignature, type RouteWaypoint } from "../lib/routeNavigation";

type Position = {lat:number; lon:number; cog?:number};
type Plan = {mode:"Observed"|"Geographic"|"Ship"; start:string; end:string; fixed:number; change:number};
export type Clock = ReturnType<typeof useClock>;

function zoneIndex(lon: number) {
  return -Math.floor((lon + 7.5) / 15);
}

function zoneLabel(index: number) {
  const hours = Math.max(-12, Math.min(12, -index));
  return `UTC${hours >= 0 ? "+" : ""}${hours}`;
}

function nextZoneFromMotion(position: Position) {
  if (!Number.isFinite(position.cog)) return null;
  const cog = position.cog as number;
  const eastComponent = Math.sin(cog * Math.PI / 180);
  if (Math.abs(eastComponent) < 0.05) return null;
  const eastbound = eastComponent > 0;
  const currentLon = position.lon;
  let boundary: number;
  if (eastbound) {
    boundary = 7.5 + 15 * Math.floor((currentLon - 7.5) / 15 + 1);
    if (boundary > 180) boundary = 180;
  } else {
    boundary = 7.5 + 15 * Math.ceil((currentLon - 7.5) / 15 - 1);
    if (boundary < -180) boundary = -180;
  }
  const deltaLon = Math.abs(boundary - currentLon);
  const distance = deltaLon * 60 * Math.max(0, Math.cos(position.lat * Math.PI / 180));
  const probeLon = normalizeLongitude(boundary + (eastbound ? 0.001 : -0.001));
  const nextZone = zoneIndex(probeLon);
  const idl = Math.abs(boundary) === 180;
  return { distance, label: `${zoneLabel(zoneIndex(currentLon))} → ${zoneLabel(nextZone)}${idl ? " / IDL" : ""}` };
}


// Suggest nearby port zones only. Offshore legs retain departure time until the selected waypoint.
const ports: [number,number,string][] = [
  [26.25,127.8,"Asia/Tokyo"],[35.45,139.65,"Asia/Tokyo"],[33.95,130.93,"Asia/Tokyo"],
  [35.1,129.05,"Asia/Seoul"],[37.45,126.6,"Asia/Seoul"],[33.5,126.5,"Asia/Seoul"],
  [13.45,144.65,"Pacific/Guam"],[21.35,-157.96,"Pacific/Honolulu"],
  [20.85,106.75,"Asia/Ho_Chi_Minh"],[13.6,100.6,"Asia/Bangkok"],
  [22.3,114.17,"Asia/Hong_Kong"],[25.15,121.75,"Asia/Taipei"],[14.6,120.95,"Asia/Manila"],
  [1.28,103.85,"Asia/Singapore"],[31.3,121.6,"Asia/Shanghai"]
];
function suggest(point?:Position) {
  let best=1.5, result="";
  if(point) for(const [lat,lon,name] of ports){
    const distance=Math.hypot(point.lat-lat,normalizeLongitude(point.lon-lon)*Math.cos(lat*Math.PI/180));
    if(distance<best){best=distance;result=name;}
  }
  return result;
}

const formats=new Map<string,Intl.DateTimeFormat>();
function civil(zone:string, at:number){
  if(!zone || !Number.isFinite(at)) return null;
  try {
    let fmt=formats.get(zone);
    if(!fmt){
      fmt=new Intl.DateTimeFormat("en-GB",{timeZone:zone,year:"numeric",month:"numeric",day:"numeric",hour:"numeric",minute:"numeric",hourCycle:"h23"});
      formats.set(zone,fmt);
    }
    const parts=Object.fromEntries(fmt.formatToParts(at).map(x=>[x.type,Number(x.value)]));
    return (Date.UTC(parts.year,parts.month-1,parts.day,parts.hour,parts.minute)-Math.floor(at/60000)*60000)/3600000;
  } catch {return null;}
}
export function utc(h:number){
  const m=Math.round(Math.abs(h)*60);
  return "UTC"+(h<0?"−":"+")+Math.floor(m/60)+(m%60?":"+String(m%60).padStart(2,"0"):"");
}

function offset(plan:Plan,index:number,at:number,lon:number){
  if(plan.mode==="Ship") return plan.fixed;
  if(plan.mode==="Geographic") return -zoneIndex(lon);
  return civil(index>=plan.change?plan.end:plan.start,at);
}

export function useClock(route:RouteWaypoint[],active:number,ship:Position|null,etaHours:number|null){
  const key="navdash-clock-v1:"+routeSignature(route);
  const defaults:Plan={mode:"Observed",start:suggest(route[0]),end:suggest(route[route.length-1]),fixed:9,change:Math.max(1,route.length-1)};
  const [saved,setSaved]=useState<{key:string;plan:Plan}>();
  const [now,tick]=useState(0);
  useEffect(()=>{
    const read=()=>{
      try{setSaved({key,plan:JSON.parse(localStorage.getItem(key)||"null")});}catch{setSaved(undefined);}
    };
    read();
    tick(Date.now());
    const timer=setInterval(()=>tick(Date.now()),30000);
    window.addEventListener("storage",read);
    return ()=>{clearInterval(timer);window.removeEventListener("storage",read);};
  },[key]);
  const plan=(saved?.key===key && saved.plan)||defaults;
  // The navigation solution keeps the last waypoint active even at arrival.
  const atEnd=ship && active===route.length-1 && plan.change===active &&
    geodesicDistanceNm(ship,route[active])<=0.1;
  const current=atEnd?active:active-1;
  let label="Set time zones";
  const h=offset(plan,current,now,ship?.lon??0);
  if(plan.mode==="Geographic"){
    const next=ship && nextZoneFromMotion(ship);
    label=next?next.label+" • "+next.distance.toFixed(0)+" NM":ship?zoneLabel(zoneIndex(ship.lon)):"UTC --";
  }else if(h!==null){
    label=utc(h);
    if(plan.mode==="Ship") label+=" · HOLD";
    else if(current>=plan.change) label+=" · "+plan.end.split("/").pop();
    else {
      const arrival=now+(etaHours??0)*3600000;
      const dest=civil(plan.end,arrival);
      label+=dest===null?" → Set arrival":civil(plan.start,arrival)!==h?" · DST by arrival":dest!==h?" → "+utc(dest)+" · WP"+(plan.change+1): " · No change";
    }
  }
  return {key,plan,label:now?label:"UTC --",route,active,
    at:(index:number,time:number,lon:number)=>offset(plan,index,time,lon),
    save:(value:Plan)=>{localStorage.setItem(key,JSON.stringify(value));setSaved({key,plan:value});}};
}

export function ClockButton({clock,control}:{clock:Clock;control:string}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [draft,set]=useState(clock.plan);
  const [opened,open]=useState(false);
  const [error,report]=useState("");
  const zones=opened?(Intl as typeof Intl & {supportedValuesOf?:(key:string)=>string[]}).supportedValuesOf?.("timeZone")??[]:[];
  const options=Array.from(new Set([...zones,...ports.map(p=>p[2]),"UTC"])).sort();
  return <>
    <button type="button" id="bc2-top-zone" className={control+" border px-2 py-1"} style={{pointerEvents:"auto",cursor:"pointer"}} title="Ship clock settings"
      onClick={()=>{open(true);set(clock.plan);report("");dialog.current?.showModal();}}>{clock.label} ▾</button>
    <dialog onClose={()=>open(false)} ref={dialog} className={control+" rounded-lg border p-5"} style={{margin:"auto",width:380,maxWidth:"94vw",fontSize:14,textAlign:"left",letterSpacing:0,pointerEvents:"auto",whiteSpace:"normal"}}>
      {opened && <form style={{display:"grid",gap:14}} onSubmit={e=>{
        e.preventDefault();
        try{clock.save(draft);dialog.current?.close();}catch{report("Unable to save on this device.");}
      }}>
        <strong>Bridge clock · this route and browser</strong>
        <label>Mode<select className={control+" block w-full border p-2"} value={draft.mode} onChange={e=>set({...draft,mode:e.target.value as Plan["mode"]})}>
          <option>Observed</option><option>Geographic</option><option value="Ship">Ship’s time</option>
        </select></label>
        {draft.mode==="Observed" && <>
          {(["start","end"] as const).map(k=><label key={k}>{k==="start"?"Departure":"Arrival"} time zone
            <select required className={control+" block w-full border p-2"} value={draft[k]} onChange={e=>set({...draft,[k]:e.target.value})}>
              <option value="">Select zone</option>{options.map(z=><option key={z}>{z}</option>)}
            </select></label>)}
          <label>Use arrival time from
            <select required className={control+" block w-full border p-2"} value={draft.change} onChange={e=>set({...draft,change:Number(e.target.value)})}>
              {clock.route.slice(1).map((w,i)=><option key={i} value={i+1}>WP{i+2} {w.name}</option>)}
            </select></label>
          <small>Verify suggested port zones. ETAs use local daylight rules. The header switches on waypoint advance, or within 0.1 NM of the final waypoint if selected.</small>
        </>}
        {draft.mode==="Ship" && <label>Hold fixed offset<select className={control+" block w-full border p-2"} value={draft.fixed} onChange={e=>set({...draft,fixed:Number(e.target.value)})}>
          {Array.from({length:105},(_,i)=>i/4-12).map(h=><option key={h} value={h}>{utc(h)}</option>)}
        </select></label>}
        {draft.mode==="Geographic" && <small>Longitude bands and course determine the next boundary.</small>}
        {error}
        <div className="flex justify-between"><button type="button" onClick={()=>dialog.current?.close()}>Cancel</button><button className="border px-4 py-2">Save</button></div>
      </form>}
    </dialog>
  </>;
}

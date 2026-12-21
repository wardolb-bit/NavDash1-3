"use client";

import {useState, useEffect, useRef} from "react";
import {parseRtzRouteXml,routeLegDistanceNm,interpolateRouteLeg} from "../../lib/routeNavigation";

const hour=3600000, step=6*hour;
const iso=t=>new Date(t).toISOString().slice(0,16);
const display=(t,z)=>iso(Math.round(t/60000)*60000+z*60000).replace("T"," ");
const zone=z=>"UTC"+(z<0?"−":"+")+String(Math.floor(Math.abs(z)/60)).padStart(2,"0")+":"+String(Math.abs(z)%60).padStart(2,"0");
const value=(x,s="")=>Number.isFinite(x)?x+s:"—";

function readRoute(xml){
  const doc=new DOMParser().parseFromString(xml,"application/xml");
  const nodes=Array.from(doc.querySelectorAll("waypoint,Waypoint,wp,WP"));
  if(nodes.length<2 || nodes.length>3000) throw Error("Select an RTZ with 2–3000 waypoints.");
  const {routeName,waypoints}=parseRtzRouteXml(xml);
  if(nodes.length!==waypoints.length || waypoints.some(p=>!Number.isFinite(p.lat+p.lon)||Math.abs(p.lat)>=90||Math.abs(p.lon)>180))
    throw Error("Invalid waypoint position. Check the RTZ file.");
  let total=0;
  const rows=[];
  waypoints.forEach((p,i)=>{
    const a=waypoints[i-1], leg=i?routeLegDistanceNm(a,p):0;
    if(!Number.isFinite(leg)) throw Error("Invalid leg distance.");
    const count=Math.ceil(leg/60);
    for(let j=1;j<count;j++) rows.push({...interpolateRouteLeg(a,p,j/count),distanceNm:total+leg*j/count});
    total+=leg;
    rows.push({...p,distanceNm:total,leg,num:i+1});
  });
  if(!total || rows.length>5000) throw Error("Check route length and waypoint positions.");
  return {routeName,rows,total,count:waypoints.length};
}

export default function Plan(){
  const [plan,setPlan]=useState(null), [speed,setSpeed]=useState("9");
  const [date,setDate]=useState(""),[z,setZ]=useState(0),[day,setDay]=useState(false);
  const [wx,setWx]=useState({}),[status,setStatus]=useState(""),[busy,setBusy]=useState(false);
  const [samples,setSamples]=useState(false),request=useRef(null);
  useEffect(()=>{
    document.title="Voyage Planner | WardLab";
    const offset=-new Date().getTimezoneOffset();
    setZ(offset);setDate(iso(Date.now()+offset*60000));
    setDay(document.documentElement.dataset.navdashTheme==="day");
    return ()=>request.current?.abort();
  },[]);
  const start=Date.parse(date+"Z")-z*60000;
  const ready=plan && Number.isFinite(start) && +speed>=0.1 && +speed<=100;
  const duration=ready?plan.total/+speed*hour:0;
  const mins=Math.round(duration/60000);
  const eta=p=>start+p.distanceNm/+speed*hour;
  const frame=p=>Math.round(eta(p)/step)*step;
  function reset(){
    request.current?.abort();setBusy(false);setWx({});setStatus("");
  }
  async function openFile(e){
    const file=e.target.files?.[0];e.target.value="";
    if(!file)return;
    reset();setPlan(null);
    const token=request.current=new AbortController();
    try{
      if(file.size>8000000)throw Error("RTZ exceeds 8 MB.");
      const data=readRoute(await file.text());
      if(!token.signal.aborted)setPlan(data);
    }catch(err){if(!token.signal.aborted)setStatus(err.message)}
  }
  async function forecast(){
    reset();
    const now=Date.now(), limit=now+96*hour;
    const points=plan.rows.map(({lat,lon,distanceNm})=>({lat,lon,distanceNm}));
    const times=[...new Set(points.filter(p=>eta(p)>=now-hour/60 && eta(p)<=limit).map(frame))];
    setWx({now,limit});
    if(!times.length){setStatus("No planned positions in the next 96 hours.");return}
    const token=request.current=new AbortController();
    setBusy(true);setStatus("Requesting NOAA wind and sea forecasts…");
    await Promise.all(["atmos","wave"].map(async key=>{
      const wave=key==="wave";
      const size=wave?4:times.length;
      for(let i=0;i<times.length && !token.signal.aborted;i+=size){
        const batch=times.slice(i,i+size);
        const body=JSON.stringify({points,planner:wave,validTimes:batch.map(t=>new Date(t).toISOString())});
        try{
          const res=await fetch("/api/gfs-"+key+"-route",{method:"POST",headers:{"Content-Type":"application/json"},body,signal:token.signal});
          if(!res.ok)throw Error(res.status===504?"Wave request timed out.":"Wave request failed (HTTP "+res.status+").");
          const {frames,gribFailures}=await res.json();
          const result={};
          for(const f of frames){
            result[Date.parse(f.validAt)]=new Map(f.points.map(p=>[p.distanceNm,p]));
          }
          if(!token.signal.aborted)setWx(old=>({...old,[key]:{...old[key],...result},
            waveError:wave&&gribFailures?"Some NOAA wave files could not be read.":old.waveError}));
        }catch(err){
          if(wave&&!token.signal.aborted)setWx(old=>({...old,waveError:err.message?.startsWith("Wave request")?err.message:"Wave service unavailable."}));
        }
      }
    }));
    if(!token.signal.aborted){setBusy(false);setStatus("")}
  }
  const rows=ready?plan.rows.map(p=>{
    const time=eta(p), t=frame(p), covered=wx.now && time>=wx.now-hour/60 && time<=wx.limit;
    const wind=covered?wx.atmos?.[t]?.get(p.distanceNm):null;
    const sea=covered?wx.wave?.[t]?.get(p.distanceNm):null;
    return {...p,time,t,covered,wind,sea};
  }):[];
  const winds=rows.filter(p=>Number.isFinite(p.wind?.windKt)), seas=rows.filter(p=>Number.isFinite(p.sea?.waveHeightFt));
  const peak=(items,get,unit)=>items.length?Math.max(...items.map(get))+unit:"—";
  return <main className="vp">
    <style>{styles}</style>
    <header><div><small>WARDLAB / PASSAGE PLANNING</small><h1>Voyage Planner</h1></div>
      <button onClick={()=>{document.documentElement.dataset.navdashTheme=day?"bridge-night":"day";setDay(!day)}}>{day?"Bridge Night":"Day mode"}</button>
    </header>
    <section className="controls">
      <label className="upload">{plan?"Replace RTZ":"Import RTZ"}<input type="file" accept=".rtz,.xml" onChange={openFile}/></label>
      <label>Departure<input type="datetime-local" value={date} onChange={e=>{reset();setDate(e.target.value)}}/></label>
      <label>Ship time<select value={z} onChange={e=>{reset();setZ(+e.target.value)}}>{Array.from({length:105},(_,i)=>(i-48)*15).map(n=><option key={n} value={n}>{zone(n)}</option>)}</select></label>
      <label>Speed · kt<input type="number" min=".1" max="100" step=".1" value={speed} onChange={e=>{reset();setSpeed(e.target.value)}}/></label>
      <button disabled={!ready||busy} onClick={forecast}>{busy?"Loading NOAA…":"Load forecast"}</button>
    </section>
    <div className="stats">{[
      ["Distance",plan?plan.total.toFixed(1)+" NM":"—"],
      ["Underway",ready?Math.floor(mins/1440)+"d "+Math.floor(mins%1440/60)+"h "+mins%60+"m":"—"],
      ["Arrival · "+zone(z),ready?display(start+duration,z):"—"],
      ["Peak wind",peak(winds,p=>p.wind.windKt," kt")],
      ["Peak seas",peak(seas,p=>p.sea.waveHeightFt," ft")]
    ].map(([label,v])=><section key={label}><small>{label}</small><strong>{v}</strong></section>)}</div>
    <section>
      <header><h2>{plan?plan.routeName+" · "+plan.count+" WPT":"Waypoint schedule"}</h2>
      {ready&&<button onClick={()=>setSamples(!samples)}>{samples?"Waypoints only":"Show offshore samples"}</button>}</header>
      <p role="status">{status || (!plan?"Import an RTZ to calculate the passage. Your active bridge route stays unchanged.":!ready?"Enter a departure and speed between 0.1 and 100 kt.":wx.now?"NOAA requested "+display(wx.now,0)+" UTC · "+winds.length+"/"+rows.length+" wind samples · "+seas.length+"/"+rows.length+" sea samples. Peaks use available samples only.":"Load forecast for the current departure and speed.")}</p>
      {wx.now&&!busy&&!status&&(wx.waveError||!seas.length)&&<p role="alert">{wx.waveError||"No sea heights returned for these positions and times."} Select Load forecast to retry.</p>}
      {ready&&<div className="scroll"><table><thead><tr>{["WPT","Waypoint","Leg NM","Total NM","ETA "+zone(z),"ETA UTC","WX UTC","Wind ° / kt","Gust kt","Seas ft","Period s","Swell ft"].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.map((p,i)=>!samples&&!p.num?null:<tr key={i} className={p.num?"":"sample"}>
        <td>{p.num||"·"}</td><td>{p.name|| (p.num?"WP "+p.num:"En route")}<div>{p.lat.toFixed(4)}, {p.lon.toFixed(4)}</div></td>
        <td>{p.leg?.toFixed(1)??"—"}</td><td>{p.distanceNm.toFixed(1)}</td>
        <td>{display(p.time,z)}</td><td>{display(p.time,0)}</td>
        <td>{!wx.now?"—":!p.covered?"Outside window":!p.wind&&!p.sea?(busy?"Loading":"Unavailable"):display(p.t,0)}</td>
        <td title={p.wind?.source}>{value(p.wind?.windDirectionDeg,"°")} / {value(p.wind?.windKt)}</td><td>{value(p.wind?.gustKt)}</td>
        <td title={p.sea?.source}>{value(p.sea?.waveHeightFt)}</td><td>{value(p.sea?.wavePeriodSec)}</td><td>{value(p.sea?.swellHeightFt)}</td>
      </tr>)}</tbody></table></div>}
    </section>
    <p>Constant speed, waypoint to waypoint. Ship time uses one fixed UTC offset throughout. NOAA GFS and GFS Wave with NWS fallback where available. Nearest 6-hour forecast within a 96-hour planning window. Extra samples on legs over 60 NM. A dash means no data. Verify against official forecasts and ECDIS.</p>
  </main>
}
const styles=`
.vp{background:var(--nd-bg);color:var(--nd-text);min-height:100vh;padding:clamp(12px,2vw,36px);font:14px system-ui;font-variant-numeric:tabular-nums}
.vp header,.vp .controls{display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap}
.vp h1{font-size:28px;font-weight:700}.vp h2{font-size:18px;font-weight:600;overflow-wrap:anywhere}
.vp small,.vp label,.vp th{color:var(--nd-muted);font-size:11px;text-transform:uppercase;font-weight:700;letter-spacing:1px}
.vp header small,.vp th{color:var(--nd-gold)}
.vp section{padding:16px;background:var(--nd-panel);border:1px solid var(--nd-border);border-radius:13px;margin-top:16px}
.vp .controls{align-items:end}.vp label{flex:1}.vp button,.vp input,.vp select,.vp .upload{background:var(--nd-control-bg);border:1px solid var(--nd-border);border-radius:8px;padding:0 14px;height:44px;font:600 14px system-ui;color:var(--nd-text);cursor:pointer}
.vp input,.vp select{display:block;margin-top:6px;width:100%;min-width:110px;color-scheme:dark}
html[data-navdash-theme=day] .vp input,html[data-navdash-theme=day] .vp select{color-scheme:light}
.vp .upload{position:relative;display:grid;place-items:center;background:var(--nd-teal);color:var(--nd-bg);white-space:nowrap;letter-spacing:0;text-transform:none}
.vp .upload input{position:absolute;inset:0;opacity:0;margin:0}.vp .upload:focus-within{outline:2px solid var(--nd-gold)}
.vp button:hover,.vp .controls button{border-color:var(--nd-gold);color:var(--nd-gold)}.vp button:disabled{opacity:.45}
.vp .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-top:16px}.vp .stats section{margin:0}
.vp strong{display:block;color:var(--nd-teal);font-size:22px;margin-top:6px}.vp p,.vp td div{color:var(--nd-muted);font-size:13px;line-height:1.6;margin-top:12px}
.vp .scroll{overflow:auto;max-height:60vh;margin-top:14px}.vp table{width:100%;border-collapse:separate;border-spacing:0;white-space:nowrap}
.vp td,.vp th{padding:12px;text-align:right;border-bottom:1px solid var(--nd-border)}
.vp th{position:sticky;top:0;background:var(--nd-panel-alt);z-index:1}.vp td:nth-child(2),.vp th:nth-child(2){text-align:left;position:sticky;left:0;background:var(--nd-panel);max-width:32vw;white-space:normal;overflow-wrap:anywhere}
.vp th:nth-child(2){z-index:2}.vp td div{margin:0;font-size:11px}.vp td:nth-child(5),.vp td:nth-child(10){color:var(--nd-teal);font-weight:bold}
.vp tr:hover,.vp .sample{background:var(--nd-panel-alt)}
`;

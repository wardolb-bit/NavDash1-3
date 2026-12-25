"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  geodesicInitialBearingDeg,
  normalizeRouteWaypoints,
  parseRtzRouteXml,
  pointAtRouteDistanceNm,
  routeDistanceNm,
  routeGeometryPoints,
  routeLegDistanceNm,
  routeSliceBetweenDistances as canonicalRouteSliceBetweenDistances,
  type LegGeometry,
} from "../../lib/routeNavigation";
import { projectPositionOntoRouteGeometry } from "../../lib/routeProgress";
import { useOwnShipAis } from "../../lib/useOwnShipAis";

type GeoPoint = { lat: number; lon: number };
type Waypoint = GeoPoint & { name: string; geometryType?: LegGeometry };
type ForecastPoint = {
  lat: number;
  lon: number;
  distanceNm: number;
  windKt: number | null;
  windDirectionDeg: number | null;
  gustKt: number | null;
  waveHeightFt: number | null;
  wavePeriodSec: number | null;
  waveDirectionDeg?: number | null;
  swellHeightFt?: number | null;
  swellPeriodSec?: number | null;
  swellDirectionDeg?: number | null;
  windWaveHeightFt?: number | null;
  windWavePeriodSec?: number | null;
  windWaveDirectionDeg?: number | null;
  source: string;
  waveSource?: string;
};
type Frame = { validAt: string; points: ForecastPoint[] };
type WeatherResponse = {
  provider: string;
  product: string;
  generatedAt: string;
  sampleCount: number;
  coveredSampleCount: number;
  windCoverageByFrame?: number[];
  windError?: string | null;
  frames: Frame[];
  note?: string | null;
};
type WaveResponse = {
  provider: string;
  product: string;
  frames: Array<{
    validAt: string;
    points: Array<{
      lat: number;
      lon: number;
      distanceNm: number;
      waveHeightFt: number | null;
      wavePeriodSec: number | null;
      waveDirectionDeg: number | null;
      swellHeightFt: number | null;
      swellPeriodSec: number | null;
      swellDirectionDeg: number | null;
      windWaveHeightFt: number | null;
      windWavePeriodSec: number | null;
      windWaveDirectionDeg: number | null;
      source: string;
    }>;
  }>;
};
type EncounterPoint = ForecastPoint & { eta: Date; validAt: Date; deltaHours: number; leadHours: number; confidenceLabel: string; beyondHorizon: boolean };

const ENC_BRIGHTNESS_KEY = "navdash-enc-brightness";
const ROUTE_WEATHER_DEPARTURE_KEY = "navdash-route-weather-departure";
const ROUTE_WEATHER_SPEED_KEY = "navdash-route-weather-speed-kt";
const ENC_BRIGHTNESS_MIN = 40;
const ENC_BRIGHTNESS_MAX = 140;
const ENC_BRIGHTNESS_STEP = 10;
const ROUTE_GEOMETRY_STEP_NM = 50;
const LIVE_ROUTE_GEOMETRY_STEP_NM = 2;
const LIVE_ROUTE_ANCHOR_MAX_XTE_NM = 50;

function clampEncBrightness(value: number) {
  return Math.max(ENC_BRIGHTNESS_MIN, Math.min(ENC_BRIGHTNESS_MAX, Math.round(value / ENC_BRIGHTNESS_STEP) * ENC_BRIGHTNESS_STEP));
}

function readEncBrightness() {
  try {
    const stored = Number(window.localStorage.getItem(ENC_BRIGHTNESS_KEY));
    return Number.isFinite(stored) ? clampEncBrightness(stored) : 100;
  } catch {
    return 100;
  }
}

function longitudeNearReference(lon: number, referenceLon: number) {
  let adjusted = lon;
  while (adjusted - referenceLon > 180) adjusted -= 360;
  while (adjusted - referenceLon < -180) adjusted += 360;
  return adjusted;
}

function unwrapRouteForDisplay(route: Waypoint[]) {
  if (!route.length) return [] as Waypoint[];
  const unwrapped: Waypoint[] = [{ ...route[0] }];
  for (let i = 1; i < route.length; i += 1) {
    const previous = unwrapped[i - 1];
    unwrapped.push({ ...route[i], lon: longitudeNearReference(route[i].lon, previous.lon) });
  }
  return unwrapped;
}

function routeDisplayPoints(route: Waypoint[]) {
  const geometry = routeGeometryPoints(route, ROUTE_GEOMETRY_STEP_NM);
  if (!geometry.length) return [] as Array<[number, number]>;
  const result: Array<[number, number]> = [];
  let previousLon = geometry[0].lon;
  result.push([geometry[0].lat, previousLon]);
  for (let index = 1; index < geometry.length; index += 1) {
    const point = geometry[index];
    const lon = longitudeNearReference(point.lon, previousLon);
    result.push([point.lat, lon]);
    previousLon = lon;
  }
  return result;
}

function pointAtDistance(route: Waypoint[], targetNm: number, referenceLon?: number) {
  const point = pointAtRouteDistanceNm(route, targetNm, ROUTE_GEOMETRY_STEP_NM);
  if (!point) return null;
  const lon = referenceLon === undefined ? point.lon : longitudeNearReference(point.lon, referenceLon);
  return { name: "Expected vessel position", lat: point.lat, lon };
}

function routeSliceBetweenDistances(route: Waypoint[], startNm: number, endNm: number, referenceLon?: number) {
  const geometry = canonicalRouteSliceBetweenDistances(route, startNm, endNm, ROUTE_GEOMETRY_STEP_NM);
  if (!geometry.length) return [] as Array<[number, number]>;
  const points: Array<[number, number]> = [];
  let previousLon = referenceLon === undefined ? geometry[0].lon : longitudeNearReference(geometry[0].lon, referenceLon);
  points.push([geometry[0].lat, previousLon]);
  for (let index = 1; index < geometry.length; index += 1) {
    const point = geometry[index];
    const lon = longitudeNearReference(point.lon, previousLon);
    points.push([point.lat, lon]);
    previousLon = lon;
  }
  return points;
}

function parseRtz(text: string): Waypoint[] {
  const parsed = parseRtzRouteXml(text);
  return parsed.waypoints.map((waypoint, index) => ({
    name: waypoint.name?.trim() || waypoint.id?.trim() || `WP${String(index + 1).padStart(2, "0")}`,
    lat: waypoint.lat,
    lon: waypoint.lon,
    geometryType: waypoint.geometryType,
  }));
}

function formatWhen(date: Date, showOffset = false) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: showOffset ? "shortOffset" : undefined,
  }).format(date);
}

function formatHours(hours: number) {
  if (!Number.isFinite(hours) || hours < 0) return "--";
  const rounded = Math.round(hours);
  const days = Math.floor(rounded / 24);
  const remainder = rounded % 24;
  return days > 0 ? `${days}d ${remainder}h` : `${remainder}h`;
}

function forecastConfidence(leadHours: number) {
  if (leadHours <= 72) return "HIGHER CONFIDENCE";
  if (leadHours <= 168) return "LOWER CONFIDENCE";
  if (leadHours <= 240) return "OUTLOOK";
  return "LONG-RANGE GUIDANCE";
}

function compass(deg: number | null | undefined) {
  if (deg === null || deg === undefined || !Number.isFinite(deg)) return "--";
  const dirs = ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

function seaColor(wave: number | null | undefined) {
  if (wave === null || wave === undefined || !Number.isFinite(wave)) return "#64748b";
  if (wave >= 10) return "#ef4444";
  if (wave >= 7) return "#f59e0b";
  if (wave >= 5) return "#eab308";
  return "#22c55e";
}

function maxBy<T extends ForecastPoint>(points: T[], key: "waveHeightFt" | "windKt" | "gustKt") {
  return points.reduce<T | null>((best, p) => {
    const value = p[key];
    if (value === null || !Number.isFinite(value)) return best;
    if (!best || best[key] === null || (value as number) > (best[key] as number)) return p;
    return best;
  }, null);
}

function forecastRange(points: EncounterPoint[], key: "windKt" | "waveHeightFt", digits: number, unit: string) {
  const values = points.map((point) => point[key]).filter((value): value is number => value !== null && Number.isFinite(value));
  if (!values.length) return "Unavailable";
  const low = Math.min(...values).toFixed(digits);
  const high = Math.max(...values).toFixed(digits);
  return low === high ? `${high} ${unit}` : `${low}–${high} ${unit}`;
}

function nearestWaypoint(route: Waypoint[], distanceNm: number) {
  let waypoint = route[0];
  let closestNm = distanceNm;
  let cumulativeNm = 0;
  for (let index = 1; index < route.length; index += 1) {
    cumulativeNm += routeLegDistanceNm(route[index - 1], route[index]);
    const offsetNm = Math.abs(cumulativeNm - distanceNm);
    if (offsetNm < closestNm) {
      waypoint = route[index];
      closestNm = offsetNm;
    }
  }
  return waypoint?.name;
}

function waveRelativeToTrack(point: EncounterPoint, route: Waypoint[], totalNm: number) {
  const direction = point.waveDirectionDeg;
  if (direction == null || !Number.isFinite(direction) || totalNm <= 0) return null;
  const distance = Math.min(totalNm, Math.max(0, point.distanceNm));
  const startNm = distance < totalNm ? distance : Math.max(0, totalNm - 0.1);
  const start = pointAtDistance(route, startNm);
  const end = pointAtDistance(route, Math.min(totalNm, startNm + 0.1));
  if (!start || !end) return null;
  const course = geodesicInitialBearingDeg(start, end);
  const relative = (direction - course + 360) % 360;
  const sectors = ["ahead", "starboard bow", "starboard beam", "starboard quarter", "astern", "port quarter", "port beam", "port bow"];
  return sectors[Math.round(relative / 45) % sectors.length];
}

function mergeWave(base: WeatherResponse, wave: WaveResponse | null): WeatherResponse {
  if (!wave?.frames?.length) return base;
  return {
    ...base,
    product: `${base.product} + ${wave.product}`,
    frames: base.frames.map((frame) => {
      const target = new Date(frame.validAt).getTime();
      let bestWaveFrame = wave.frames[0];
      let bestDelta = Math.abs(new Date(bestWaveFrame.validAt).getTime() - target);
      for (const candidate of wave.frames) {
        const delta = Math.abs(new Date(candidate.validAt).getTime() - target);
        if (delta < bestDelta) {
          bestDelta = delta;
          bestWaveFrame = candidate;
        }
      }
      return {
        ...frame,
        points: frame.points.map((point) => {
          let nearest = bestWaveFrame?.points?.[0];
          let score = Number.POSITIVE_INFINITY;
          for (const wp of bestWaveFrame?.points || []) {
            const d = Math.abs(wp.distanceNm - point.distanceNm);
            if (d < score) {
              nearest = wp;
              score = d;
            }
          }
          if (!nearest) return point;
          return {
            ...point,
            waveHeightFt: nearest.waveHeightFt,
            wavePeriodSec: nearest.wavePeriodSec,
            waveDirectionDeg: nearest.waveDirectionDeg,
            swellHeightFt: nearest.swellHeightFt ?? null,
            swellPeriodSec: nearest.swellPeriodSec ?? null,
            swellDirectionDeg: nearest.swellDirectionDeg ?? null,
            windWaveHeightFt: nearest.windWaveHeightFt ?? null,
            windWavePeriodSec: nearest.windWavePeriodSec ?? null,
            windWaveDirectionDeg: nearest.windWaveDirectionDeg ?? null,
            waveSource: nearest.source,
          };
        }),
      };
    }),
  };
}


function printStamp(date: Date) {
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0,16).replace("T"," ") : "—";
}

function ForecastSheet({ weather, name, speed, start, hours, live, rows, clipped }: {
  weather: WeatherResponse; name: string; speed: number; start: number; hours: number;
  live: boolean; rows: EncounterPoint[]; clipped: boolean;
}) {
  const value = (n?: number | null, digits=0) => n != null && Number.isFinite(n) ? n.toFixed(digits) : "—";
  const peak = (key: "windKt" | "gustKt" | "waveHeightFt", unit: string) => {
    const p = maxBy(rows,key);
    return p ? value(p[key],key==="waveHeightFt"?1:0)+" "+unit+" at "+printStamp(p.eta).slice(5) : "—";
  };
  return <article id="wx-sheet">
    <header>NAVDASH &nbsp; / &nbsp; NOAA ROUTE FORECAST &nbsp; · &nbsp; {hours ? hours+" HOURS" : "ALL AVAILABLE"} &nbsp; · &nbsp; UTC</header>
    <h1>{name}</h1>
    <p>Outlook from {printStamp(new Date(start))} UTC · {live?"AIS position":"Planned passage"} · {speed.toFixed(1)} kt</p>
    <p>{weather.provider} · {weather.product} · Generated {printStamp(new Date(weather.generatedAt))} UTC</p>
    <p className="peaks">Peak wind {peak("windKt","kt")} &nbsp; / &nbsp; Gust {peak("gustKt","kt")} &nbsp; / &nbsp; Seas {peak("waveHeightFt","ft")}</p>
    {clipped && <p><b>Partial coverage.</b> Samples outside the available forecast period are omitted.</p>}
    {rows.some(p=>p.windKt==null || p.waveHeightFt==null) && <p><b>Incomplete data.</b> Wind or sea height unavailable at some positions.</p>}
    <p>Times in UTC (MM-DD HH:mm). NM measured from route origin. Positions in decimal degrees, north and east positive. A dash means unavailable.</p>
    <table>
      <thead><tr><th>Vessel ETA</th><th>Forecast valid</th><th>NM</th><th>Latitude / Longitude</th><th>Wind<br/>dir · kt</th><th>Gust<br/>kt</th><th>Seas<br/>dir · ft · s</th><th>Swell<br/>dir · ft · s</th></tr></thead>
      <tbody>{rows.map((p,i)=><tr key={i}>
        <td>{printStamp(p.eta).slice(5)}</td><td>{printStamp(p.validAt).slice(5)}</td>
        <td>{value(p.distanceNm,1)}</td><td>{value(p.lat,3)} / {value(p.lon,3)}</td>
        <td>{compass(p.windDirectionDeg)} {value(p.windKt)}</td><td>{value(p.gustKt)}</td>
        <td>{compass(p.waveDirectionDeg)} {value(p.waveHeightFt,1)} / {value(p.wavePeriodSec,1)}</td>
        <td>{compass(p.swellDirectionDeg)} {value(p.swellHeightFt,1)} / {value(p.swellPeriodSec,1)}</td>
      </tr>)}</tbody>
    </table>
    <p>NavDash route estimates use the nearest available forecast time for each predicted position. Review current official marine warnings separately.</p>
  </article>;
}

export default function RouteWeatherLabPage() {
  const mapEl = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<any>(null);
  const routeLayerRef = useRef<any>(null);
  const weatherLayerRef = useRef<any>(null);
  const weatherPopupRef = useRef<{ popup: import("leaflet").Popup; distanceNm: number; mode: string; route: Waypoint[] } | null>(null);
  const autoLoadStartedRef = useRef(false);
  const [route, setRoute] = useState<Waypoint[]>([]);
  const [routeName, setRouteName] = useState("No route loaded");
  const [weather, setWeather] = useState<WeatherResponse | null>(null);
  const [status, setStatus] = useState("Load an RTZ route or the current NavDash route to begin.");
  const [speedKt, setSpeedKt] = useState(9);
  const [loadingCurrentRoute, setLoadingCurrentRoute] = useState(false);
  const [departure, setDeparture] = useState(() => {
    const now = new Date();
    now.setMinutes(0, 0, 0);
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const hh = String(now.getHours()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}T${hh}:00`;
  });
  const [frameIndex, setFrameIndex] = useState(0);
  const [showWind, setShowWind] = useState(true);
  const [showSeas, setShowSeas] = useState(true);
  const [mode, setMode] = useState<"encounter" | "time">("encounter");
  const [timelineIndex, setTimelineIndex] = useState<number | null>(null);
  const [timelineHours, setTimelineHours] = useState<24 | 48 | 72 | 0>(72);
  const ownShip = useOwnShipAis();

  const totalNm = useMemo(() => routeDistanceNm(route), [route]);
  const liveRouteGeometry = useMemo(
    () => routeGeometryPoints(route, LIVE_ROUTE_GEOMETRY_STEP_NM),
    [route],
  );
  const liveRouteProjection = useMemo(
    () => ownShip ? projectPositionOntoRouteGeometry(ownShip, liveRouteGeometry) : null,
    [ownShip, liveRouteGeometry],
  );
  const nearbyShip = liveRouteProjection && liveRouteProjection.crossTrackNm <= LIVE_ROUTE_ANCHOR_MAX_XTE_NM
    ? liveRouteProjection
    : null;

  // Keep the AIS marker visible while planning from the route origin.
  const departureMs = new Date(departure).getTime();
  const nowMs = Date.now();
  const planningAhead = departureMs > nowMs;
  const liveRouteAnchor = planningAhead || (ownShip && ownShip.receivedAtMs < departureMs)
    ? null
    : nearbyShip;

  useEffect(() => {
    try {
      const savedDeparture = window.localStorage.getItem(ROUTE_WEATHER_DEPARTURE_KEY);
      if (savedDeparture) setDeparture(savedDeparture);
      const savedSpeed = Number(window.localStorage.getItem(ROUTE_WEATHER_SPEED_KEY));
      if (Number.isFinite(savedSpeed) && savedSpeed >= 1 && savedSpeed <= 30) setSpeedKt(savedSpeed);
    } catch {}
  }, []);

  useEffect(() => {
    if (autoLoadStartedRef.current) return;
    autoLoadStartedRef.current = true;
    void loadCurrentRoute(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let brightnessMenu: HTMLDivElement | null = null;
    let encLayer: any = null;
    let dayBaseLayer: any = null;
    let daySeamarkLayer: any = null;
    let nightBaseLayer: any = null;

    async function init() {
      if (!mapEl.current || mapRef.current) return;
      const L = await import("leaflet");
      if (cancelled || !mapEl.current) return;
      if (!document.querySelector('link[data-route-weather-leaflet="true"]')) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
        link.setAttribute("data-route-weather-leaflet", "true");
        document.head.appendChild(link);
      }

      const map = L.map(mapEl.current, { zoomControl: true, attributionControl: false, preferCanvas: false, worldCopyJump: true, minZoom: 3 }).setView([20, 0], 3);
      const encPane = map.createPane("routeWeatherEnc");
      encPane.style.zIndex = "250";

      const isNight = () => {
        try {
          return window.localStorage.getItem("navConsoleTheme") !== "day";
        } catch {
          return document.documentElement.dataset.navdashTheme !== "day";
        }
      };

      const encDisplayParams = () => JSON.stringify({
        ECDISParameters: {
          version: "10.9",
          DynamicParameters: {
            Parameter: [
              { name: "ColorScheme", value: 5 },
              { name: "DisplayFrames", value: 2 },
              { name: "DisplayFrameText", value: 0 },
            ],
          },
        },
      });

      const applyBrightness = (value = readEncBrightness()) => {
        encPane.style.filter = `brightness(${clampEncBrightness(value)}%)`;
      };

      const removeLayer = (layer: any) => {
        if (!layer) return;
        try { map.removeLayer(layer); } catch {}
      };

      const createMapLayers = (night: boolean) => {
        removeLayer(encLayer);
        removeLayer(dayBaseLayer);
        removeLayer(daySeamarkLayer);
        removeLayer(nightBaseLayer);
        encLayer = null;
        dayBaseLayer = null;
        daySeamarkLayer = null;
        nightBaseLayer = null;

        if (mapEl.current) mapEl.current.style.background = night ? "#071019" : "#dbe5e8";

        if (!night) {
          dayBaseLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(map);
          daySeamarkLayer = L.tileLayer("https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png", { maxZoom: 18 }).addTo(map);
        } else {
          nightBaseLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
            maxZoom: 19,
            className: "navdash-night-basemap",
          }).addTo(map);
          const applyNightBasemapFilter = () => {
            const container = nightBaseLayer?.getContainer?.();
            if (container) {
              container.style.filter = "grayscale(1) invert(1) brightness(0.48) contrast(0.9)";
            }
          };
          nightBaseLayer.on?.("load", applyNightBasemapFilter);
          applyNightBasemapFilter();
        }

        encLayer = L.tileLayer.wms("/api/noaa-charts/wms", {
          pane: "routeWeatherEnc",
          layers: night ? "1,2,3,4,5,6,7" : "0,1,2,3,4,5,6,7",
          format: "image/png",
          transparent: true,
          version: "1.1.1",
          opacity: night ? 1 : 0.9,
          tileSize: 512,
          maxZoom: 18,
          updateWhenZooming: false,
          keepBuffer: 2,
          ...(night ? { display_params: encDisplayParams() } : {}),
        } as any).addTo(map);

        if (night) {
          encLayer.on?.("load", () => applyBrightness());
          applyBrightness();
        } else encPane.style.filter = "";
      };

      const closeBrightnessMenu = () => {
        brightnessMenu?.remove();
        brightnessMenu = null;
      };

      const onDocumentPointerDown = (event: PointerEvent) => {
        if (!brightnessMenu) return;
        if (event.target instanceof Node && brightnessMenu.contains(event.target)) return;
        closeBrightnessMenu();
      };

      const adjustBrightness = (delta: number) => {
        const next = clampEncBrightness(readEncBrightness() + delta);
        try { window.localStorage.setItem(ENC_BRIGHTNESS_KEY, String(next)); } catch {}
        if (isNight()) applyBrightness(next);
        window.dispatchEvent(new CustomEvent("navdash-enc-brightness-change", { detail: next }));
        return next;
      };

      const openBrightnessMenu = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        closeBrightnessMenu();
        if (!mapEl.current) return;
        const day = !isNight();
        const menu = document.createElement("div");
        menu.style.cssText = "position:absolute;z-index:1700;min-width:205px;padding:6px;border-radius:7px;box-shadow:0 10px 28px rgba(0,0,0,.34);user-select:none;-webkit-user-select:none";
        menu.style.background = day ? "rgba(255,255,255,.98)" : "rgba(5,12,18,.98)";
        menu.style.border = day ? "1px solid rgba(15,23,42,.22)" : "1px solid rgba(241,213,107,.38)";
        const label = document.createElement("div");
        label.style.cssText = "padding:7px 12px 5px;font:700 10px/1.2 system-ui,sans-serif;letter-spacing:.07em";
        label.style.color = day ? "#586773" : "#91a0ad";
        const syncLabel = () => { label.textContent = `CHART BRIGHTNESS  ${readEncBrightness()}%`; };
        syncLabel();
        menu.appendChild(label);
        const addButton = (text: string, delta: number) => {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = text;
          button.style.cssText = "display:flex;width:100%;align-items:center;border:0;background:transparent;padding:10px 12px;text-align:left;font:700 11px/1.2 system-ui,sans-serif;letter-spacing:.07em;cursor:pointer;border-radius:4px";
          button.style.color = day ? "#17212b" : "#e7edf3";
          button.addEventListener("mouseenter", () => { button.style.background = day ? "#f3f6f8" : "#15212c"; });
          button.addEventListener("mouseleave", () => { button.style.background = "transparent"; });
          button.addEventListener("click", (clickEvent) => {
            clickEvent.preventDefault();
            clickEvent.stopPropagation();
            adjustBrightness(delta);
            syncLabel();
          });
          menu.appendChild(button);
        };
        addButton("CHART DIMMER  −", -ENC_BRIGHTNESS_STEP);
        addButton("CHART BRIGHTER  +", ENC_BRIGHTNESS_STEP);
        const rect = mapEl.current.getBoundingClientRect();
        mapEl.current.appendChild(menu);
        const menuRect = menu.getBoundingClientRect();
        const left = Math.max(6, Math.min(event.clientX - rect.left, rect.width - menuRect.width - 6));
        const top = Math.max(6, Math.min(event.clientY - rect.top, rect.height - menuRect.height - 6));
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        brightnessMenu = menu;
      };

      const onThemeChange = (event: Event) => {
        const next = (event as CustomEvent<"bridge-night" | "day">).detail;
        createMapLayers(next !== "day");
      };

      createMapLayers(isNight());
      mapEl.current.addEventListener("contextmenu", openBrightnessMenu);
      document.addEventListener("pointerdown", onDocumentPointerDown, true);
      window.addEventListener("navdash-theme-change", onThemeChange);
      routeLayerRef.current = L.layerGroup().addTo(map);
      weatherLayerRef.current = L.layerGroup().addTo(map);
      mapRef.current = map;
      (map as any).__routeWeatherCleanup = () => {
        mapEl.current?.removeEventListener("contextmenu", openBrightnessMenu);
        document.removeEventListener("pointerdown", onDocumentPointerDown, true);
        window.removeEventListener("navdash-theme-change", onThemeChange);
        closeBrightnessMenu();
      };
      setTimeout(() => map.invalidateSize(), 100);
    }

    init();
    return () => {
      cancelled = true;
      (mapRef.current as any)?.__routeWeatherCleanup?.();
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    async function drawRoute() {
      const map = mapRef.current;
      const layer = routeLayerRef.current;
      if (!map || !layer) return;
      const L = await import("leaflet");
      layer.clearLayers();
      if (route.length < 2) return;
      const markerRoute = unwrapRouteForDisplay(route);
      const latlngs = routeDisplayPoints(route);
      L.polyline(latlngs, { color: "#22d3ee", weight: weather ? 2 : 3, opacity: weather ? 0.4 : 0.95 }).addTo(layer);
      markerRoute.forEach((wp, i) => {
        L.circleMarker([wp.lat, wp.lon], {
          radius: 4,
          color: "#f1d56b",
          weight: 2,
          fillColor: "#071019",
          fillOpacity: 1,
        }).bindTooltip(`${i + 1}. ${wp.name}`, { direction: "top" }).addTo(layer);
      });
      map.fitBounds(L.latLngBounds(latlngs), { padding: [28, 28] });
    }
    drawRoute();
  }, [route, weather]);

  const encounter = useMemo<EncounterPoint[]>(() => {
    if (!weather?.frames?.length || !Number.isFinite(speedKt) || speedKt <= 0) return [];

    const dep = new Date(departure);
    const usingLiveAnchor = Boolean(liveRouteAnchor && ownShip);
    if (!usingLiveAnchor && !Number.isFinite(dep.getTime())) return [];

    const anchorDistanceNm = liveRouteAnchor?.distanceNm ?? 0;
    const anchorTimeMs = usingLiveAnchor ? ownShip!.receivedAtMs : dep.getTime();
    const generatedAt = new Date(weather.generatedAt).getTime();
    const validFrameTimes = weather.frames.map((frame) => new Date(frame.validAt).getTime()).filter(Number.isFinite);
    if (!validFrameTimes.length) return [];

    const latestValidMs = Math.max(...validFrameTimes);
    const latestFrame = weather.frames.reduce(
      (latest, frame) => new Date(frame.validAt).getTime() > new Date(latest.validAt).getTime() ? frame : latest,
      weather.frames[0],
    );
    const count = weather.frames[0]?.points?.length || 0;
    const rows: EncounterPoint[] = [];

    for (let i = 0; i < count; i += 1) {
      const first = weather.frames[0].points[i];
      if (!first) continue;
      if (usingLiveAnchor && first.distanceNm < anchorDistanceNm - 0.1) continue;

      const remainingToSampleNm = usingLiveAnchor
        ? Math.max(0, first.distanceNm - anchorDistanceNm)
        : first.distanceNm;
      const eta = new Date(anchorTimeMs + (remainingToSampleNm / speedKt) * 3600000);
      const leadHours = Number.isFinite(generatedAt)
        ? Math.max(0, (eta.getTime() - generatedAt) / 3600000)
        : Math.max(0, (eta.getTime() - anchorTimeMs) / 3600000);

      if (eta.getTime() > latestValidMs) {
        const latestPoint = latestFrame.points[i] || first;
        rows.push({
          ...latestPoint,
          distanceNm: first.distanceNm,
          lat: first.lat,
          lon: first.lon,
          windKt: null,
          windDirectionDeg: null,
          gustKt: null,
          waveHeightFt: null,
          wavePeriodSec: null,
          waveDirectionDeg: null,
          source: "Beyond forecast horizon",
          waveSource: undefined,
          eta,
          validAt: new Date(latestValidMs),
          deltaHours: (eta.getTime() - latestValidMs) / 3600000,
          leadHours,
          confidenceLabel: "BEYOND FORECAST HORIZON",
          beyondHorizon: true,
        });
        continue;
      }

      let bestFrame = weather.frames[0];
      let bestDelta = Math.abs(new Date(bestFrame.validAt).getTime() - eta.getTime());
      for (const frame of weather.frames) {
        const delta = Math.abs(new Date(frame.validAt).getTime() - eta.getTime());
        if (delta < bestDelta) {
          bestFrame = frame;
          bestDelta = delta;
        }
      }

      const point = bestFrame.points[i];
      if (!point) continue;
      rows.push({
        ...point,
        eta,
        validAt: new Date(bestFrame.validAt),
        deltaHours: bestDelta / 3600000,
        leadHours,
        confidenceLabel: forecastConfidence(leadHours),
        beyondHorizon: false,
      });
    }

    return rows;
  }, [weather, speedKt, departure, liveRouteAnchor, ownShip]);

  const routeWxCoverage = useMemo(() => {
    const usingLiveAnchor = Boolean(liveRouteAnchor && ownShip);
    const remainingNm = usingLiveAnchor ? Math.max(0, totalNm - liveRouteAnchor!.distanceNm) : totalNm;
    const voyageHours = Number.isFinite(speedKt) && speedKt > 0 ? remainingNm / speedKt : 0;
    if (!weather?.frames?.length || voyageHours <= 0) {
      return { voyageHours, coveredHours: 0, percent: 0, latestValid: null as Date | null };
    }

    const dep = new Date(departure);
    const anchorTimeMs = usingLiveAnchor ? ownShip!.receivedAtMs : dep.getTime();
    if (!Number.isFinite(anchorTimeMs)) {
      return { voyageHours, coveredHours: 0, percent: 0, latestValid: null as Date | null };
    }

    const latestMs = Math.max(...weather.frames.map((frame) => new Date(frame.validAt).getTime()).filter(Number.isFinite));
    if (!Number.isFinite(latestMs)) {
      return { voyageHours, coveredHours: 0, percent: 0, latestValid: null as Date | null };
    }

    const coveredHours = Math.max(0, Math.min(voyageHours, (latestMs - anchorTimeMs) / 3600000));
    return {
      voyageHours,
      coveredHours,
      percent: voyageHours > 0 ? (coveredHours / voyageHours) * 100 : 0,
      latestValid: new Date(latestMs),
    };
  }, [weather, departure, totalNm, speedKt, liveRouteAnchor, ownShip]);

  const displayedPoints = useMemo<ForecastPoint[]>(() => {
    if (!weather) return [];
    if (mode === "encounter") return encounter;
    return weather.frames[frameIndex]?.points || [];
  }, [weather, encounter, mode, frameIndex]);

  const outlookReferenceMs = liveRouteAnchor && ownShip ? ownShip.receivedAtMs : planningAhead ? departureMs : nowMs;
  const timelinePoints = useMemo(() => {
    const start = outlookReferenceMs;
    return encounter.map((point, index) => ({ point, index }))
      .filter(({ point }) => !point.beyondHorizon && point.eta.getTime() >= start &&
        (timelineHours === 0 || point.eta.getTime() <= start + timelineHours * 3600000));
  }, [encounter, outlookReferenceMs, timelineHours]);

  const activeTimelineIndex = timelineIndex !== null && timelineIndex >= 0 && timelineIndex < encounter.length ? timelineIndex : null;
  const selectedTimelinePoint = activeTimelineIndex === null ? null : encounter[activeTimelineIndex];

  function locateTimelineEncounter(point: EncounterPoint | null) {
    if (!point || !mapRef.current) return;
    const position = pointAtDistance(route, point.distanceNm, mapRef.current.getCenter().lng);
    if (position) mapRef.current.panTo([position.lat, position.lon], { animate: true });
  }

  function selectPassagePeak(point: EncounterPoint) {
    setMode("encounter");
    setTimelineIndex(encounter.indexOf(point));
    locateTimelineEncounter(point);
  }

  const next24Encounter = useMemo(
    () => encounter.filter((point) => !point.beyondHorizon && point.eta.getTime() >= outlookReferenceMs && point.eta.getTime() <= outlookReferenceMs + 24 * 3600000),
    [encounter, outlookReferenceMs],
  );
  const next48Encounter = useMemo(
    () => encounter.filter((point) => !point.beyondHorizon && point.eta.getTime() >= outlookReferenceMs && point.eta.getTime() <= outlookReferenceMs + 48 * 3600000),
    [encounter, outlookReferenceMs],
  );
  const maxSeas = useMemo(() => maxBy(next24Encounter, "waveHeightFt"), [next24Encounter]);
  const maxWind = useMemo(() => maxBy(next24Encounter, "windKt"), [next24Encounter]);
  const maxGust = useMemo(() => maxBy(next24Encounter, "gustKt"), [next24Encounter]);
  const maxSeas48 = useMemo(() => maxBy(next48Encounter, "waveHeightFt"), [next48Encounter]);
  const maxWind48 = useMemo(() => maxBy(next48Encounter, "windKt"), [next48Encounter]);
  const earliestForecastMs = useMemo(
    () => Math.min(...(weather?.frames ?? []).map((frame) => Date.parse(frame.validAt)).filter(Number.isFinite)),
    [weather],
  );
  const upcomingPassage = encounter.filter((point) => point.eta.getTime() >= outlookReferenceMs);
  const forecastPassage = upcomingPassage.filter((point) => !point.beyondHorizon && point.eta.getTime() >= earliestForecastMs);
  const passageNext24 = next24Encounter.filter((point) => point.eta.getTime() >= earliestForecastMs);
  const passageSeas = maxBy(forecastPassage, "waveHeightFt");
  const passageWind = maxBy(forecastPassage, "windKt");
  const passageGust24 = maxBy(passageNext24, "gustKt");
  const waveAspect = passageSeas && waveRelativeToTrack(passageSeas, route, totalNm);
  const coverageGap = upcomingPassage.some((point) => point.eta.getTime() < earliestForecastMs);
  const missingSamples = forecastPassage.some((point) => point.windKt == null || point.waveHeightFt == null);
  const beyondHorizon = routeWxCoverage.latestValid && routeWxCoverage.coveredHours < routeWxCoverage.voyageHours;
  const selectedFrame = weather?.frames?.[frameIndex];

  const expectedVesselNm = useMemo(() => {
    if (mode !== "time" || !selectedFrame || !route.length) return null;
    const valid = new Date(selectedFrame.validAt);
    if (!Number.isFinite(valid.getTime())) return null;

    if (liveRouteAnchor && ownShip) {
      const hoursAhead = Math.max(0, (valid.getTime() - ownShip.receivedAtMs) / 3600000);
      return Math.max(0, Math.min(totalNm, liveRouteAnchor.distanceNm + hoursAhead * speedKt));
    }

    const dep = new Date(departure);
    if (!Number.isFinite(dep.getTime())) return null;
    return Math.max(0, Math.min(totalNm, ((valid.getTime() - dep.getTime()) / 3600000) * speedKt));
  }, [mode, selectedFrame, departure, route.length, totalNm, speedKt, liveRouteAnchor, ownShip]);

  useEffect(() => {
    async function drawWeather() {
      const layer = weatherLayerRef.current;
      if (!mapRef.current || !layer) return;
      const L = await import("leaflet");
      // The popup belongs to the map, not the disposable forecast layer.
      const map = mapRef.current;
      const previous = weatherPopupRef.current;
      const activePopup = previous && map.hasLayer(previous.popup) ? previous : null;
      if (activePopup && (activePopup.route !== route || activePopup.mode !== mode || !displayedPoints.length)) {
        activePopup.popup.remove();
        weatherPopupRef.current = null;
      }
      let popupMatched = false;
      layer.clearLayers();
      if (!displayedPoints.length) return;
      const displayReferenceLon = mapRef.current.getCenter().lng;

      function forecastContent(p: ForecastPoint) {
        const enc = mode === "encounter" ? (p as EncounterPoint) : null;
        const wave = p.waveHeightFt;
        const wind = p.windKt;
        const details = [
          `<b>${mode === "encounter" ? "Route encounter" : "Weather time"}</b>`,
          enc ? `<b>Confidence:</b> ${enc.confidenceLabel}` : "",
          showSeas ? `<b>Seas:</b> ${wave === null ? "--" : `${wave.toFixed(1)} ft`}` : "",
          p.wavePeriodSec !== null && showSeas ? `<b>Period:</b> ${p.wavePeriodSec.toFixed(0)} s` : "",
          p.waveDirectionDeg !== null && p.waveDirectionDeg !== undefined && showSeas ? `<b>Wave dir:</b> ${compass(p.waveDirectionDeg)} ${p.waveDirectionDeg.toFixed(0)}°` : "",
          showWind ? `<b>Wind:</b> ${wind === null ? "--" : `${compass(p.windDirectionDeg)} ${wind.toFixed(0)} kt`}` : "",
          p.gustKt !== null && showWind ? `<b>Gust:</b> ${p.gustKt.toFixed(0)} kt` : "",
          `<b>Along route:</b> ${p.distanceNm.toFixed(0)} NM`,
        ].filter(Boolean).join("<br/>");
        return [
          details, `<b>Wind source:</b> ${p.source}`, p.waveSource ? `<b>Wave source:</b> ${p.waveSource}` : "",
        ].filter(Boolean).join("<br/>");
      }

      function openForecast(index: number) {
        const p = displayedPoints[index];
        if (!p) return;
        const pos = pointAtDistance(route, p.distanceNm, displayReferenceLon) || { ...p, lon: longitudeNearReference(p.lon, displayReferenceLon) };
        const latLng = L.latLng(pos.lat, pos.lon);
        const content = forecastContent(p);
        const current = weatherPopupRef.current;
        if (current && map.hasLayer(current.popup)) {
          current.popup.setLatLng(latLng);
          if (current.popup.getContent() !== content) current.popup.setContent(content);
          weatherPopupRef.current = { popup: current.popup, distanceNm: p.distanceNm, mode, route };
        } else {
          const popup = L.popup({ className: "navdash-route-forecast-popup", maxWidth: 280, minWidth: 150, closeButton: true }).setLatLng(latLng).setContent(content).openOn(map);
          weatherPopupRef.current = { popup, distanceNm: p.distanceNm, mode, route };
        }
        if (mode === "encounter") setTimelineIndex(index);
      }

      if (showSeas) {
        for (let i = 0; i < displayedPoints.length - 1; i += 1) {
          const a = displayedPoints[i];
          const b = displayedPoints[i + 1];
          const routeSlice = routeSliceBetweenDistances(route, a.distanceNm, b.distanceNm, displayReferenceLon);
          if (routeSlice.length < 2) continue;
          const enc = mode === "encounter" ? (a as EncounterPoint) : null;
          const color = enc?.beyondHorizon ? "#64748b" : seaColor(a.waveHeightFt);
          L.polyline(routeSlice, { color, weight: 9, opacity: enc?.beyondHorizon ? 0.4 : 0.7, lineCap: "round", lineJoin: "round", bubblingMouseEvents: false }).on("click", (event: import("leaflet").LeafletMouseEvent) => {
            const first = routeSlice[0];
            const last = routeSlice[routeSlice.length - 1];
            openForecast(map.distance(event.latlng, first) <= map.distance(event.latlng, last) ? i : i + 1);
          }).addTo(layer);
          L.polyline(routeSlice, { color: "#e2e8f0", weight: 1, opacity: 0.35, interactive: false }).addTo(layer);
        }
      }

      displayedPoints.forEach((p, index) => {
        const enc = mode === "encounter" ? (p as EncounterPoint) : null;
        const routePoint = pointAtDistance(route, p.distanceNm, displayReferenceLon) || { ...p, lon: longitudeNearReference(p.lon, displayReferenceLon) };
        const pointColor = enc?.beyondHorizon ? "#64748b" : seaColor(p.waveHeightFt);
        const popupContent = forecastContent(p);
        const marker = L.circleMarker([routePoint.lat, routePoint.lon], {
          bubblingMouseEvents: false,
          radius: (mode === "encounter" && activeTimelineIndex === index) ? 8 : 4,
          color: (mode === "encounter" && activeTimelineIndex === index) ? "#f8fafc" : pointColor,
          weight: (mode === "encounter" && activeTimelineIndex === index) ? 3 : 1,
          fillColor: pointColor,
          fillOpacity: (mode === "encounter" && activeTimelineIndex === index) ? 0.95 : 0.7,
        }).on("click", () => openForecast(index)).addTo(layer);
        if (activePopup && activePopup.route === route && activePopup.mode === mode && activePopup.distanceNm === p.distanceNm && map.hasLayer(activePopup.popup)) {
          popupMatched = true;
          if (activePopup.popup.getContent() !== popupContent) activePopup.popup.setContent(popupContent);
          if (!activePopup.popup.getLatLng()?.equals(marker.getLatLng())) activePopup.popup.setLatLng(marker.getLatLng());
        }
        if (mode === "encounter" && activeTimelineIndex === index) {
          L.circleMarker([routePoint.lat, routePoint.lon], { radius: 13, color: "#f1d56b", weight: 2, fillOpacity: 0, opacity: 0.95, interactive: false }).addTo(layer);
        }
      });

      if (activePopup && !popupMatched && map.hasLayer(activePopup.popup)) {
        activePopup.popup.remove();
        weatherPopupRef.current = null;
      }

      if (nearbyShip && ownShip) {
        L.circleMarker([ownShip.lat, longitudeNearReference(ownShip.lon, displayReferenceLon)], {
          radius: 7,
          color: "#071019",
          weight: 2,
          fillColor: "#f1d56b",
          fillOpacity: 1,
        }).bindTooltip(
          `<b>LIVE OWN SHIP</b><br/>${nearbyShip.distanceNm.toFixed(1)} NM along route<br/>XTE ${nearbyShip.crossTrackNm.toFixed(2)} NM`,
          { direction: "top", opacity: 0.98 },
        ).addTo(layer);
      }

      if (expectedVesselNm !== null) {
        const position = pointAtDistance(route, expectedVesselNm, displayReferenceLon);
        if (position && selectedFrame) {
          const label = liveRouteAnchor ? "AIS-ANCHORED EXPECTED POSITION" : "EXPECTED VESSEL POSITION";
          L.circleMarker([position.lat, position.lon], { radius: 9, color: "#f8fafc", weight: 2, fillColor: "#22d3ee", fillOpacity: 0.95 })
            .bindTooltip(`<b>${label}</b><br/>${expectedVesselNm.toFixed(0)} NM along route<br/>${formatWhen(new Date(selectedFrame.validAt))}`, { direction: "top", opacity: 0.98 }).addTo(layer);
          L.circleMarker([position.lat, position.lon], { radius: 15, color: "#22d3ee", weight: 1, fillOpacity: 0, opacity: 0.45, interactive: false }).addTo(layer);
        }
      }
    }
    drawWeather();
  }, [displayedPoints, showWind, showSeas, mode, selectedFrame, route, activeTimelineIndex, expectedVesselNm, liveRouteAnchor, nearbyShip, ownShip]);

  async function loadRouteFile(file: File) {
    try {
      const text = await file.text();
      const parsed = parseRtz(text);
      if (parsed.length < 2) throw new Error("No usable RTZ waypoints found.");
      setRoute(parsed); setRouteName(file.name); setWeather(null); setTimelineIndex(null); setFrameIndex(0);
      setStatus(`${parsed.length} waypoints loaded. Ready to analyze route weather.`);
    } catch (error) { setStatus(error instanceof Error ? error.message : "Could not read route."); }
  }

  async function analyzeWaypoints(waypoints: Waypoint[]) {
    if (waypoints.length < 2) return;
    setStatus("Sampling route weather…"); setWeather(null);
    try {
      const windResponse = await fetch("/api/noaa-route-weather", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ waypoints }) });
      const windJson = await windResponse.json();
      if (!windResponse.ok) throw new Error(windJson?.error || "Route weather request failed.");
      let merged = windJson as WeatherResponse;
      const basePoints = merged.frames?.[0]?.points || [];
      const validTimes = merged.frames?.map((frame) => frame.validAt) || [];
      let waveMessage = "";
      if (basePoints.length && validTimes.length) {
        try {
          const waveResponse = await fetch("/api/gfs-wave-route", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ points: basePoints.map((p) => ({ lat: p.lat, lon: p.lon, distanceNm: p.distanceNm })), validTimes }) });
          const waveJson = await waveResponse.json();
          if (waveResponse.ok) merged = mergeWave(merged, waveJson as WaveResponse);
          else waveMessage = ` Wave model unavailable: ${waveJson?.error || "unknown error"}`;
        } catch (waveError) { waveMessage = ` Wave model unavailable: ${waveError instanceof Error ? waveError.message : "request failed"}`; }
      }
      setWeather(merged); setTimelineIndex(null); setFrameIndex(0);
      if (!merged.frames.some((frame) => frame.points.some((point) => point.windKt !== null))) setStatus(`Wave forecast loaded, but NOAA wind data is unavailable for this route. ${windJson.windError || windJson.note || "No wind samples returned."}`);
      else if (merged.frames.some((frame) => frame.points.some((point) => point.waveHeightFt !== null))) setStatus(`Route weather loaded. Waves: GFS-forced WaveWatch III. Winds: ${windJson.product}.`);
      else setStatus((windJson.note || `Wind loaded from ${windJson.product}; no wave data returned.`) + waveMessage);
    } catch (error) { setStatus(error instanceof Error ? error.message : "Weather analysis failed."); }
  }

  async function loadCurrentRoute(autoAnalyze = false) {
    setLoadingCurrentRoute(true); setStatus("Loading current NavDash route…");
    try {
      const response = await fetch("/api/route-state", { cache: "no-store" });
      const json = await response.json();
      if (!response.ok) throw new Error(json?.error || "Could not read current NavDash route.");
      if (!json?.hasRoute) throw new Error("There is no current shared NavDash route loaded.");
      const parsed: Waypoint[] = normalizeRouteWaypoints(json?.waypoints).map((waypoint, index) => ({
        name: waypoint.name?.trim() || `WP${String(index + 1).padStart(2, "0")}`,
        lat: waypoint.lat,
        lon: waypoint.lon,
        geometryType: waypoint.geometryType,
      }));
      if (parsed.length < 2) throw new Error("The current NavDash route does not contain enough usable waypoints.");
      setRoute(parsed); setRouteName(typeof json?.routeName === "string" && json.routeName.trim() ? json.routeName.trim() : "Current NavDash Route"); setWeather(null); setTimelineIndex(null); setFrameIndex(0);
      if (autoAnalyze) await analyzeWaypoints(parsed); else setStatus(`${parsed.length} waypoints loaded from the current NavDash route. Ready to analyze route weather.`);
    } catch (error) { setStatus(error instanceof Error ? error.message : "Could not load current NavDash route."); }
    finally { setLoadingCurrentRoute(false); }
  }

  async function analyze() { await analyzeWaypoints(route); }
  function occurrence(point: EncounterPoint | null) { if (!point) return null; return `Occurs ${point.distanceNm.toFixed(0)} NM along route • ETA ${formatWhen(point.eta)}`; }

  function passageOccurrence(point: EncounterPoint) {
    const waypoint = nearestWaypoint(route, point.distanceNm);
    return (
      <span className="mt-1 block text-xs text-slate-400">
        {formatWhen(point.eta, true)} · {point.distanceNm.toFixed(0)} NM from start
        {waypoint && <span className="block">Nearest waypoint: {waypoint}</span>}
      </span>
    );
  }

  const printableRows = timelinePoints.map(({point})=>point).filter(p=>p.eta.getTime()>=earliestForecastMs);
  const printable = weather && printableRows.length > 0;
  const printGap = upcomingPassage.some(p=>(!timelineHours || p.eta.getTime()<=outlookReferenceMs+timelineHours*3600000)
    && (p.beyondHorizon || p.eta.getTime()<earliestForecastMs));

  return (
    <main className={`min-h-screen bg-[#04080c] p-2 text-slate-100 ${printable?"wx-printable":""}`}>
      <style>{`
        #wx-sheet { display:none }
        @media print {
          @page { size:landscape; margin:12mm }
          html, body, main.wx-printable { height:auto!important; overflow:visible!important; background:white!important; padding:0!important; margin:0!important; min-height:0!important }
          main.wx-printable > :not(#wx-sheet), body:has(#wx-sheet) > :not(:has(#wx-sheet)):not(main.wx-printable) { display:none!important }
          #wx-sheet { display:block; font:10pt/1.35 Arial,sans-serif; color:#111 }
          #wx-sheet * { color:#111!important; background:white!important; text-shadow:none!important }
          #wx-sheet header { border-bottom:2px solid; padding-bottom:5pt; font-weight:bold; letter-spacing:1pt }
          #wx-sheet h1 { font-size:17pt; font-weight:bold; margin:5pt 0; overflow-wrap:anywhere }
          #wx-sheet p { margin:4pt 0 }
          #wx-sheet .peaks { font-weight:bold; padding:5pt 0; border-block:1px solid #777 }
          #wx-sheet table { width:100%; border-collapse:collapse; font-size:9pt; font-variant-numeric:tabular-nums }
          #wx-sheet thead { display:table-header-group }
          #wx-sheet tr { break-inside:avoid }
          #wx-sheet th, #wx-sheet td { padding:4pt 2pt; text-align:left; border-bottom:1px solid #bbb; white-space:nowrap }
          #wx-sheet th { border-bottom:1.5pt solid }
        }
        .navdash-route-forecast-popup .leaflet-popup-content-wrapper,
        .navdash-route-forecast-popup .leaflet-popup-tip {
          background: #071019 !important;
          color: #e2e8f0 !important;
          border: 1px solid #475569;
          border-radius: 3px;
        }
        .navdash-route-forecast-popup .leaflet-popup-content {
          margin: 10px 24px 10px 12px;
          font-size: 12px;
          line-height: 1.5;
        }
        .navdash-route-forecast-popup .leaflet-popup-content b { color: #a5f3fc; }
        .navdash-route-forecast-popup a.leaflet-popup-close-button { color: #e2e8f0 !important; }
        html[data-navdash-theme="day"] .navdash-route-forecast-popup .leaflet-popup-content-wrapper,
        html[data-navdash-theme="day"] .navdash-route-forecast-popup .leaflet-popup-tip {
          background: #fff !important;
          color: #17252f !important;
          border-color: #94a3b8;
        }
        html[data-navdash-theme="day"] .navdash-route-forecast-popup .leaflet-popup-content b { color: #115e67; }
        html[data-navdash-theme="day"] .navdash-route-forecast-popup a.leaflet-popup-close-button { color: #334155 !important; }
      `}</style>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border border-amber-500/25 bg-[#071019] px-3 py-2"><div><div className="text-[10px] font-black uppercase tracking-[0.18em] text-[#c9a227]">NAVDASH ROUTE WEATHER</div><div className="text-sm font-black">Route encounter and Weather Time</div></div><Link href="/bridge" className="border border-[#c9a227]/50 bg-[#101820] px-3 py-2 text-[10px] font-black text-[#f1d56b]">MAIN</Link></div>
      <div className="mb-2 grid gap-2 xl:grid-cols-[minmax(0,1fr)_380px]">
        <section className="border border-slate-700/50 bg-[#071019] p-2">
          <div className="mb-2 flex flex-wrap items-center gap-2"><label className="cursor-pointer border border-cyan-400/40 bg-[#08131b] px-3 py-2 text-[10px] font-black text-cyan-200">LOAD RTZ<input type="file" accept=".rtz,.xml,text/xml" className="hidden" onChange={(e) => e.target.files?.[0] && loadRouteFile(e.target.files[0])} /></label><button type="button" onClick={() => loadCurrentRoute(false)} disabled={loadingCurrentRoute} className="border border-cyan-400/40 bg-[#08131b] px-3 py-2 text-[10px] font-black text-cyan-200 disabled:opacity-40">{loadingCurrentRoute ? "LOADING CURRENT ROUTE…" : "LOAD CURRENT ROUTE"}</button><button type="button" disabled={route.length < 2} onClick={analyze} className="border border-emerald-400/40 bg-[#08130f] px-3 py-2 text-[10px] font-black text-emerald-200 disabled:opacity-40">ANALYZE ROUTE</button><button type="button" onClick={() => setMode("encounter")} className={`border px-3 py-2 text-[10px] font-black ${mode === "encounter" ? "border-[#c9a227] bg-[#17130a] text-[#f1d56b]" : "border-slate-700 text-slate-400"}`}>ROUTE ENCOUNTER</button><button type="button" disabled={!weather} onClick={() => setMode("time")} className={`border px-3 py-2 text-[10px] font-black disabled:opacity-40 ${mode === "time" ? "border-[#c9a227] bg-[#17130a] text-[#f1d56b]" : "border-slate-700 text-slate-400"}`}>WEATHER TIME</button></div>
          {weather && <section aria-labelledby="passage-weather-title" className="mb-2 border border-slate-800 bg-[#050a0f] p-3">
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h2 id="passage-weather-title" className="text-sm font-black text-slate-100">Passage at a Glance</h2>
              <span className="text-xs text-slate-400">
                {mode === "time" && selectedFrame ? `Chart valid ${formatWhen(new Date(selectedFrame.validAt), true)}` : `${totalNm.toFixed(0)} NM route`}
              </span>
            </div>
            <div className="grid gap-2 md:grid-cols-3">
              <div className="border border-slate-800 bg-[#08131b] px-3 py-2">
                <h3 className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{planningAhead ? "First 24 hours after departure" : "Next 24 hours"}</h3>
                <div className="mt-1 text-sm font-bold text-cyan-200">Wind {forecastRange(passageNext24, "windKt", 0, "kt")}</div>
                <div className="text-sm font-bold text-slate-200">Seas {forecastRange(passageNext24, "waveHeightFt", 1, "ft")}</div>
                {passageGust24?.gustKt != null && <div className="mt-1 text-xs text-slate-400">Gusts to {passageGust24.gustKt.toFixed(0)} kt</div>}
              </div>
              <button type="button" disabled={!passageSeas} onClick={() => passageSeas && selectPassagePeak(passageSeas)} className="border border-slate-800 bg-[#08131b] px-3 py-2 text-left enabled:hover:border-cyan-400/60">
                <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-400">Highest seas on passage</span>
                <span className="mt-1 block text-sm font-black text-slate-100">
                  {passageSeas?.waveHeightFt == null ? "Unavailable" : `${passageSeas.waveHeightFt.toFixed(1)} ft${passageSeas.wavePeriodSec == null ? "" : ` · ${passageSeas.wavePeriodSec.toFixed(0)} s`}`}
                </span>
                {waveAspect && <span className="block text-xs text-slate-300">Waves from {waveAspect} relative to track</span>}
                {passageSeas && passageOccurrence(passageSeas)}
              </button>
              <button type="button" disabled={!passageWind} onClick={() => passageWind && selectPassagePeak(passageWind)} className="border border-slate-800 bg-[#08131b] px-3 py-2 text-left enabled:hover:border-cyan-400/60">
                <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-400">Strongest sustained wind on passage</span>
                <span className="mt-1 block text-sm font-black text-cyan-200">
                  {passageWind?.windKt == null ? "Unavailable" : `${passageWind.windDirectionDeg == null ? "" : `${compass(passageWind.windDirectionDeg)} `}${passageWind.windKt.toFixed(0)} kt`}
                </span>
                {passageWind?.gustKt != null && <span className="block text-xs text-slate-300">Gusts to {passageWind.gustKt.toFixed(0)} kt at this point</span>}
                {passageWind && passageOccurrence(passageWind)}
              </button>
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
              {routeWxCoverage.voyageHours > 0 && <span>Forecast horizon covers {formatHours(routeWxCoverage.coveredHours)} of {formatHours(routeWxCoverage.voyageHours)} {liveRouteAnchor ? "remaining" : "planned"}</span>}
              {beyondHorizon && <span className="font-bold text-slate-200">Part of the passage extends beyond the forecast horizon.</span>}
              {coverageGap && <span>Some passage ETAs precede the first available forecast.</span>}
              {missingSamples && <span>Wind or seas are missing at some forecast points.</span>}
              {routeWxCoverage.latestValid && <span>Forecast ends {formatWhen(routeWxCoverage.latestValid, true)}</span>}
              {(passageSeas || passageWind) && <span>Select a peak to locate it on the chart.</span>}
            </div>
          </section>}
          <div className="relative overflow-hidden border border-slate-800"><div id="route-weather-lab-map" ref={mapEl} style={{ width: "100%", height: "58vh", minHeight: 480, background: "#0a141d" }} />{weather && <div className="pointer-events-none absolute bottom-2 left-2 border border-slate-700/70 bg-[#050a0f]/90 px-2 py-1 text-[9px] font-bold text-slate-300">Sea-state ribbon follows loaded route • arrows = wind flow • tap for details</div>}</div>

          {weather && encounter.length > 0 && <section className="mt-2 border border-slate-800 bg-[#050a0f] p-3">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div><div className="text-[9px] font-black tracking-[0.14em] text-slate-500">ROUTE WEATHER TIMELINE</div><div className="text-[10px] text-slate-300">Forecast conditions at predicted vessel positions • select a card to highlight its chart marker</div></div>
              <div className="flex flex-wrap gap-1">
                <button type="button" disabled={!printable} onClick={()=>window.print()} className="border border-[#c9a227]/50 bg-[#101820] px-3 py-1 text-[10px] font-black text-[#f1d56b] disabled:opacity-40">PRINT FORECAST</button>
                {([24, 48, 72, 0] as const).map((hours) => <button key={hours} type="button" onClick={() => { setTimelineHours(hours); setMode("encounter"); }} className={`border px-2 py-1 text-[10px] font-bold ${timelineHours === hours ? "border-amber-400/70 bg-amber-400/10 text-amber-200" : "border-slate-700 text-slate-400"}`}>{hours === 0 ? "ALL" : `${hours}H`}</button>)}</div>
            </div>
            {timelinePoints.length > 0 && timelinePoints.every(({ point }) => point.windKt === null) && <div className="mb-2 border border-amber-500/40 bg-amber-500/10 p-2 text-[10px] font-bold text-amber-200">NOAA WIND UNAVAILABLE FOR THESE FORECAST POINTS. Sea heights are from a separate forecast source; no wind values are being estimated.</div>}
            {timelinePoints.length > 0 ? <div className="flex gap-2 overflow-x-auto pb-2">
              {timelinePoints.map(({ point, index }, cardIndex) => {
                const selected = activeTimelineIndex === index;
                const hours = (point.eta.getTime() - outlookReferenceMs) / 3600000;
                const previousPoint = cardIndex > 0 ? timelinePoints[cardIndex - 1].point : null;
                const seaDelta = previousPoint?.waveHeightFt != null && point.waveHeightFt != null ? point.waveHeightFt - previousPoint.waveHeightFt : null;
                const windDelta = previousPoint?.windKt != null && point.windKt != null ? point.windKt - previousPoint.windKt : null;
                return <button key={index} type="button" onClick={() => { setMode("encounter"); setTimelineIndex(index); }}
                  title={`ETA ${formatWhen(point.eta)} • ${point.distanceNm.toFixed(0)} NM along route`}
                  aria-pressed={selected}
                  className={`min-w-[190px] flex-none border p-2 text-left transition-colors ${selected ? "border-amber-300 bg-amber-300/10" : "border-slate-700 bg-[#08131b] hover:border-cyan-400/60"}`}>
                  <div className="flex items-center justify-between border-b border-slate-700/70 pb-2">
                    <span className="text-[11px] font-black text-slate-100">+{hours.toFixed(0)}H</span>
                    <span className="text-[9px] font-semibold text-slate-400">{point.distanceNm.toFixed(0)} NM</span>
                  </div>
                  <div className="mt-2 text-[9px] font-bold tracking-wide text-slate-400">TOTAL SEAS</div>
                  <div className="text-xl font-black text-amber-200">{point.waveHeightFt == null ? "--" : `${point.waveHeightFt.toFixed(1)} ft`}</div>
                  <div className="text-[10px] font-bold text-slate-400">{point.waveDirectionDeg == null ? "--" : compass(point.waveDirectionDeg)} · {point.wavePeriodSec == null ? "--" : `${point.wavePeriodSec.toFixed(0)} s`}</div>
                  <div className="mt-2 grid grid-cols-2 gap-x-2 gap-y-2 border-t border-slate-700/70 pt-2">
                    <div><div className="text-[9px] font-bold tracking-wide text-slate-400">WIND</div><div className="text-base font-black text-cyan-200">{point.windKt == null ? "N/A" : `${point.windKt.toFixed(0)} kt`}</div><div className="text-[10px] text-slate-400">{point.windDirectionDeg == null ? "--" : compass(point.windDirectionDeg)}</div></div>
                    <div><div className="text-[9px] font-bold tracking-wide text-slate-400">GUSTS</div><div className="text-base font-black text-slate-100">{point.gustKt == null ? "N/A" : `${point.gustKt.toFixed(0)} kt`}</div></div>
                    <div><div className="text-[9px] font-bold tracking-wide text-slate-400">WIND WAVES</div><div className="text-base font-black text-slate-100">{point.windWaveHeightFt == null ? "--" : `${point.windWaveHeightFt.toFixed(1)} ft`}</div><div className="text-[10px] text-slate-400">{point.windWaveDirectionDeg == null ? "--" : compass(point.windWaveDirectionDeg)} · {point.windWavePeriodSec == null ? "--" : `${point.windWavePeriodSec.toFixed(0)} s`}</div></div>
                    <div><div className="text-[9px] font-bold tracking-wide text-slate-400">SWELL 1</div><div className="text-base font-black text-indigo-200">{point.swellHeightFt == null ? "--" : `${point.swellHeightFt.toFixed(1)} ft`}</div><div className="text-[10px] text-slate-400">{point.swellDirectionDeg == null ? "--" : compass(point.swellDirectionDeg)} · {point.swellPeriodSec == null ? "--" : `${point.swellPeriodSec.toFixed(0)} s`}</div></div>
                  </div>
                </button>;
              })}
            </div> : <div className="text-xs text-slate-400">No forecast samples within this time window.</div>}
            {selectedTimelinePoint && <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 border-t border-slate-800 pt-2 text-[10px] text-slate-200">
              <span className="font-bold text-amber-200">SELECTED • {selectedTimelinePoint.distanceNm.toFixed(0)} NM</span>
              <span>ETA {formatWhen(selectedTimelinePoint.eta)}</span>
              <span>WIND {selectedTimelinePoint.windKt == null ? "--" : `${compass(selectedTimelinePoint.windDirectionDeg)} ${selectedTimelinePoint.windKt.toFixed(0)} kt`}</span>
              <span>GUST {selectedTimelinePoint.gustKt == null ? "--" : `${selectedTimelinePoint.gustKt.toFixed(0)} kt`}</span>
              <span>SEAS {selectedTimelinePoint.waveHeightFt == null ? "--" : `${selectedTimelinePoint.waveHeightFt.toFixed(1)} ft`}</span>
              <span>PERIOD {selectedTimelinePoint.wavePeriodSec == null ? "--" : `${selectedTimelinePoint.wavePeriodSec.toFixed(0)} s`}</span>
              <span>WIND WAVES {selectedTimelinePoint.windWaveHeightFt == null ? "--" : `${selectedTimelinePoint.windWaveHeightFt.toFixed(1)} ft`} · {selectedTimelinePoint.windWaveDirectionDeg == null ? "--" : compass(selectedTimelinePoint.windWaveDirectionDeg)} · {selectedTimelinePoint.windWavePeriodSec == null ? "--" : `${selectedTimelinePoint.windWavePeriodSec.toFixed(0)} s`}</span>
              <span>SWELL 1 {selectedTimelinePoint.swellHeightFt == null ? "--" : `${selectedTimelinePoint.swellHeightFt.toFixed(1)} ft`} · {selectedTimelinePoint.swellDirectionDeg == null ? "--" : compass(selectedTimelinePoint.swellDirectionDeg)} · {selectedTimelinePoint.swellPeriodSec == null ? "--" : `${selectedTimelinePoint.swellPeriodSec.toFixed(0)} s`}</span>
              <span>VALID {formatWhen(selectedTimelinePoint.validAt)}</span>
              <button type="button" onClick={() => locateTimelineEncounter(selectedTimelinePoint)} className="ml-auto border border-cyan-400/50 bg-[#08131b] px-3 py-1 text-[10px] font-black text-cyan-200 hover:border-cyan-300">LOCATE ON CHART</button>
            </div>}
          </section>}
          {weather && mode === "time" && <div className="mt-2 border border-slate-800 bg-[#050a0f] p-3"><div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[10px] font-black"><span className="text-slate-400">WEATHER TIME</span><span className="text-cyan-300">{selectedFrame ? formatWhen(new Date(selectedFrame.validAt)) : "--"}</span></div><input className="w-full accent-amber-400" type="range" min={0} max={Math.max(0, weather.frames.length - 1)} value={frameIndex} onChange={(e) => setFrameIndex(Number(e.target.value))} /><div className="mt-2 flex justify-between text-[9px] text-slate-500"><span>EARLIEST</span><span>{liveRouteAnchor ? `AIS ANCHORED • ${liveRouteAnchor.distanceNm.toFixed(0)} NM ALONG ROUTE` : "GHOST VESSEL USES DEPARTURE + SPEED"}</span><span>LATEST</span></div></div>}
        </section>
        <aside className="space-y-2">
          <section className="border border-slate-700/50 bg-[#071019] p-3"><div className="text-[9px] font-black uppercase tracking-[0.14em] text-slate-500">VOYAGE</div><div className="mt-1 truncate text-sm font-black text-cyan-200">{routeName}</div><div className="mt-3 grid grid-cols-2 gap-2"><label className="text-[9px] font-black text-slate-500">DEPARTURE (LOCAL)<input type="datetime-local" value={departure} onChange={(e) => { const next = e.target.value; setDeparture(next); try { window.localStorage.setItem(ROUTE_WEATHER_DEPARTURE_KEY, next); } catch {} }} className="mt-1 w-full border border-slate-700 bg-[#050a0f] px-2 py-2 text-sm text-slate-100" /></label><label className="text-[9px] font-black text-slate-500">SPEED KT<input type="number" min="1" max="30" step="0.1" value={speedKt} onChange={(e) => { const next = Math.max(1, Number(e.target.value) || 1); setSpeedKt(next); try { window.localStorage.setItem(ROUTE_WEATHER_SPEED_KEY, String(next)); } catch {} }} className="mt-1 w-full border border-slate-700 bg-[#050a0f] px-2 py-2 text-sm text-slate-100" /></label></div><div className="mt-3 grid grid-cols-3 gap-2 text-center"><div className="border border-slate-800 bg-[#050a0f] p-2"><div className="text-[8px] text-slate-500">WPTS</div><div className="font-black">{route.length || "--"}</div></div><div className="border border-slate-800 bg-[#050a0f] p-2"><div className="text-[8px] text-slate-500">NM</div><div className="font-black">{route.length ? totalNm.toFixed(0) : "--"}</div></div><div className="border border-slate-800 bg-[#050a0f] p-2"><div className="text-[8px] text-slate-500">HOURS</div><div className="font-black">{route.length ? (totalNm / speedKt).toFixed(1) : "--"}</div></div></div><div className="mt-2 text-[10px] font-bold text-slate-500">{liveRouteAnchor ? "ETAs from live AIS position" : "ETAs from departure at route start"}</div></section>
          <section className="border border-slate-700/50 bg-[#071019] p-3"><div className="flex items-center justify-between"><div className="text-[9px] font-black uppercase tracking-[0.14em] text-slate-500">MAX SEAS · NEXT 24 HOURS</div><span className="text-[9px] font-black text-cyan-300">WW3</span></div><div className="mt-2 text-4xl font-black text-[#f1d56b]">{maxSeas?.waveHeightFt == null ? "NO WAVE DATA" : `${maxSeas.waveHeightFt.toFixed(1)} ft`}</div>{maxSeas?.wavePeriodSec != null && <div className="mt-1 text-sm text-slate-300">{maxSeas.wavePeriodSec.toFixed(0)} s • {compass(maxSeas.waveDirectionDeg)}</div>}<div className="mt-2 text-[10px] font-bold text-slate-400">{occurrence(maxSeas) || "No wave sample in the next 24 hours."}</div><div className="mt-2 border-t border-slate-800 pt-2 text-[10px] font-bold text-slate-500">48h outlook: {maxSeas48?.waveHeightFt == null ? "--" : `${maxSeas48.waveHeightFt.toFixed(1)} ft`}</div></section>
          <section className="border border-slate-700/50 bg-[#071019] p-3"><div className="flex items-center justify-between"><div className="text-[9px] font-black uppercase tracking-[0.14em] text-slate-500">MAX WIND · NEXT 24 HOURS</div><span className="text-[9px] font-black text-cyan-300">NOAA</span></div><div className="mt-2 text-4xl font-black text-cyan-300">{maxWind?.windKt == null ? "NO WIND DATA" : `${maxWind.windKt.toFixed(0)} kt`}</div>{maxWind?.windDirectionDeg != null && <div className="mt-1 text-sm text-slate-300">{compass(maxWind.windDirectionDeg)} • GUST {maxGust?.gustKt == null ? "--" : `${maxGust.gustKt.toFixed(0)} kt`}</div>}<div className="mt-2 text-[10px] font-bold text-slate-400">{occurrence(maxWind) || "No wind sample in the next 24 hours."}</div><div className="mt-2 border-t border-slate-800 pt-2 text-[10px] font-bold text-slate-500">48h outlook: {maxWind48?.windKt == null ? "--" : `${maxWind48.windKt.toFixed(0)} kt`}</div></section>
          {weather && <section className="border border-slate-700/50 bg-[#071019] p-3"><div className="mb-2 flex items-center justify-between"><div className="text-[9px] font-black uppercase tracking-[0.14em] text-slate-500">DISPLAY</div><div className="text-[9px] text-slate-500">{weather.coveredSampleCount}/{weather.sampleCount} wind coverage</div></div><div className="flex flex-wrap gap-2"><label className="flex items-center gap-2 border border-slate-700 bg-[#050a0f] px-2 py-2 text-[10px] font-black"><input type="checkbox" checked={showWind} onChange={(e) => setShowWind(e.target.checked)} /> WIND</label><label className="flex items-center gap-2 border border-slate-700 bg-[#050a0f] px-2 py-2 text-[10px] font-black"><input type="checkbox" checked={showSeas} onChange={(e) => setShowSeas(e.target.checked)} /> SEAS</label></div></section>}
          <section className="border border-slate-700/50 bg-[#071019] p-3"><div className="text-[9px] font-black uppercase tracking-[0.14em] text-slate-500">STATUS</div><div className="mt-2 text-[11px] leading-relaxed text-slate-300">{status}</div></section>
        </aside>
      </div>
      {weather && printable && <ForecastSheet weather={weather} name={routeName} speed={speedKt} start={outlookReferenceMs}
        hours={timelineHours} live={Boolean(liveRouteAnchor && ownShip)} rows={printableRows} clipped={printGap} />}
    </main>
  );
}

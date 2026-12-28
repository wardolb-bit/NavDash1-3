"use client";

import { useEffect, useRef } from "react";

type Waypoint = { id: string; name: string; lat: number; lon: number };
type RouteState = { routeName: string; waypoints: Waypoint[]; activeWaypointIndex: number };
type OwnShip = { lat?: number; lon?: number; cog?: number | null; heading?: number | null } | null;

const GREAT_CIRCLE_THRESHOLD_NM = 250;
const GREAT_CIRCLE_STEP_NM = 50;

function rad(value: number) { return value * Math.PI / 180; }
function deg(value: number) { return value * 180 / Math.PI; }

function nearLon(lon: number, reference: number) {
  let value = lon;
  while (value - reference > 180) value -= 360;
  while (value - reference < -180) value += 360;
  return value;
}

function distanceNm(a: Waypoint, b: Waypoint) {
  const p1 = rad(a.lat), p2 = rad(b.lat);
  const dp = rad(b.lat - a.lat);
  let dlDeg = b.lon - a.lon;
  while (dlDeg > 180) dlDeg -= 360;
  while (dlDeg < -180) dlDeg += 360;
  const dl = rad(dlDeg);
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 3440.065 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function greatCirclePoint(a: Waypoint, b: Waypoint, fraction: number) {
  const p1 = rad(a.lat), l1 = rad(a.lon);
  const p2 = rad(b.lat), l2 = rad(b.lon);
  const v1 = [Math.cos(p1) * Math.cos(l1), Math.cos(p1) * Math.sin(l1), Math.sin(p1)];
  const v2 = [Math.cos(p2) * Math.cos(l2), Math.cos(p2) * Math.sin(l2), Math.sin(p2)];
  const dot = Math.max(-1, Math.min(1, v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]));
  const omega = Math.acos(dot);
  if (omega < 1e-12) return { lat: a.lat, lon: a.lon };
  const sinOmega = Math.sin(omega);
  const wa = Math.sin((1 - fraction) * omega) / sinOmega;
  const wb = Math.sin(fraction * omega) / sinOmega;
  const x = wa * v1[0] + wb * v2[0];
  const y = wa * v1[1] + wb * v2[1];
  const z = wa * v1[2] + wb * v2[2];
  return { lat: deg(Math.atan2(z, Math.hypot(x, y))), lon: deg(Math.atan2(y, x)) };
}

function displayRoute(route: Waypoint[], referenceLon: number) {
  if (!route.length) return [] as Array<[number, number]>;
  const result: Array<[number, number]> = [];
  let previousLon = nearLon(route[0].lon, referenceLon);
  result.push([route[0].lat, previousLon]);

  for (let index = 1; index < route.length; index += 1) {
    const start = route[index - 1];
    const end = route[index];
    const legNm = distanceNm(start, end);
    const segments = legNm >= GREAT_CIRCLE_THRESHOLD_NM
      ? Math.max(2, Math.ceil(legNm / GREAT_CIRCLE_STEP_NM))
      : 1;
    for (let step = 1; step <= segments; step += 1) {
      const point = segments === 1 ? end : greatCirclePoint(start, end, step / segments);
      const lon = nearLon(point.lon, previousLon);
      result.push([point.lat, lon]);
      previousLon = lon;
    }
  }
  return result;
}

function waypointDisplayPoints(route: Waypoint[], referenceLon: number) {
  const points: Array<[number, number]> = [];
  let previousLon = referenceLon;
  for (const wp of route) {
    const lon = nearLon(wp.lon, previousLon);
    points.push([wp.lat, lon]);
    previousLon = lon;
  }
  return points;
}

function s52NightDisplayParams() {
  return JSON.stringify({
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
}

export function CrewNoaaMap({ route, ship, nightMode: _nightMode }: { route: RouteState | null; ship: OwnShip; nightMode: boolean }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<any>(null);
  const chartLayerRef = useRef<any>(null);
  const baseLayerRef = useRef<any>(null);
  const routeLayerRef = useRef<any>(null);
  const shipLayerRef = useRef<any>(null);
  const fittedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;

    async function init() {
      if (!containerRef.current || mapRef.current) return;

      if (!document.querySelector('link[data-crew-leaflet="true"]')) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
        link.setAttribute("data-crew-leaflet", "true");
        document.head.appendChild(link);
      }

      const L = await import("leaflet");
      if (cancelled || !containerRef.current) return;

      const fallback: [number, number] = [21.35, -157.95];
      const first = route?.waypoints?.[0];
      const center: [number, number] = ship?.lat !== undefined && ship?.lon !== undefined
        ? [ship.lat, ship.lon]
        : first
          ? [first.lat, first.lon]
          : fallback;

      const map = L.map(containerRef.current, {
        zoomControl: true,
        attributionControl: true,
        preferCanvas: true,
        minZoom: 3,
        maxZoom: 15,
      }).setView(center, 10);

      mapRef.current = map;
      window.setTimeout(() => map.invalidateSize(), 50);
    }

    void init();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer = 0;

    async function updateChart() {
      const map = mapRef.current;
      if (!map) {
        timer = window.setTimeout(() => { if (!cancelled) void updateChart(); }, 100);
        return;
      }

      const L = await import("leaflet");
      if (cancelled) return;

      if (chartLayerRef.current) {
        try { map.removeLayer(chartLayerRef.current); } catch {}
        chartLayerRef.current = null;
      }
      if (baseLayerRef.current) {
        try { map.removeLayer(baseLayerRef.current); } catch {}
        baseLayerRef.current = null;
      }

      const baseLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "© OpenStreetMap contributors",
      });
      baseLayer.addTo(map);
      baseLayerRef.current = baseLayer;

      const chartLayer = L.tileLayer.wms("/api/noaa-charts/wms", {
        layers: "1,2,3,4,5,6,7,12",
        format: "image/png",
        transparent: true,
        version: "1.3.0",
        maxZoom: 15,
        keepBuffer: 6,
        updateWhenIdle: false,
        updateWhenZooming: false,
        attribution: "NOAA Office of Coast Survey ENC Online",
      } as any);

      chartLayer.addTo(map);
      chartLayerRef.current = chartLayer;
    }

    void updateChart();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let boundMap: any = null;
    const repositionShip = () => {
      if (ship?.lat === undefined || ship?.lon === undefined || !boundMap) return;
      const position: [number, number] = [ship.lat, nearLon(ship.lon, boundMap.getCenter().lng)];
      shipLayerRef.current?.eachLayer((marker: any) => marker.setLatLng(position));
    };

    async function redraw() {
      const map = mapRef.current;
      if (!map) {
        window.setTimeout(() => { if (!cancelled) void redraw(); }, 100);
        return;
      }
      const L = await import("leaflet");
      if (cancelled) return;

      if (routeLayerRef.current) {
        routeLayerRef.current.remove();
        routeLayerRef.current = null;
      }
      if (shipLayerRef.current) {
        shipLayerRef.current.remove();
        shipLayerRef.current = null;
      }

      const waypoints = route?.waypoints || [];
      const referenceLon = map.getCenter().lng;
      const routePoints = displayRoute(waypoints, referenceLon);
      const markerPoints = waypointDisplayPoints(waypoints, referenceLon);
      const routeGroup = L.layerGroup();

      if (route && routePoints.length > 1) {
        L.polyline(routePoints, { color: "#c9a227", weight: 3, opacity: 0.95 }).addTo(routeGroup);
        route.waypoints.forEach((wp, index) => {
          const isActive = index === route.activeWaypointIndex;
          const marker = L.circleMarker(markerPoints[index], {
            radius: isActive ? 6 : 4,
            weight: 2,
            color: isActive ? "#38bdf8" : "#c9a227",
            fillColor: "#ffffff",
            fillOpacity: 1,
          });
          marker.bindTooltip(`${index + 1} · ${wp.name}`, { direction: "top", opacity: 0.95 });
          marker.addTo(routeGroup);
        });
      }
      routeGroup.addTo(map);
      routeLayerRef.current = routeGroup;

      if (ship?.lat !== undefined && ship?.lon !== undefined) {
        const shipGroup = L.layerGroup();
        const orientation = ship.heading !== undefined && ship.heading !== null && Number.isFinite(ship.heading)
          ? ship.heading
          : (ship.cog !== undefined && ship.cog !== null && Number.isFinite(ship.cog) ? ship.cog : 0);

        const icon = L.divIcon({
          className: "navmap-main-ownship-icon",
          html: `<div style="width:30px;height:30px;transform:rotate(${orientation}deg);transform-origin:15px 15px;filter:drop-shadow(0 0 5px rgba(34,211,238,.35))"><svg width="30" height="30" viewBox="0 0 30 30" xmlns="http://www.w3.org/2000/svg"><path d="M15 1 L24 25 L15 20 L6 25 Z" fill="#071019" stroke="#22d3ee" stroke-width="2.2" stroke-linejoin="round"/><path d="M15 4 L15 20" stroke="#f1d56b" stroke-width="1.5"/><circle cx="15" cy="15" r="2.4" fill="#22d3ee"/></svg></div>`,
          iconSize: [30, 30],
          iconAnchor: [15, 15],
        });

        L.marker([ship.lat, nearLon(ship.lon, referenceLon)], { icon, interactive: false })
          .bindTooltip("M/V MB480", { permanent: false, direction: "top" })
          .addTo(shipGroup);

        shipGroup.addTo(map);
        shipLayerRef.current = shipGroup;
      }

      boundMap = map;
      map.on("moveend", repositionShip);

      if (!fittedRef.current) {
        const fitPoints = [...routePoints];
        if (ship?.lat !== undefined && ship?.lon !== undefined) fitPoints.push([ship.lat, nearLon(ship.lon, referenceLon)]);
        if (fitPoints.length > 1) {
          map.fitBounds(L.latLngBounds(fitPoints), { padding: [28, 28], maxZoom: 12 });
          fittedRef.current = true;
        } else if (fitPoints.length === 1) {
          map.setView(fitPoints[0], 11);
          fittedRef.current = true;
        }
      }

      map.invalidateSize();
    }

    void redraw();
    return () => {
      cancelled = true;
      boundMap?.off("moveend", repositionShip);
    };
  }, [route, ship?.lat, ship?.lon, ship?.cog, ship?.heading]);


  // Advisory coastline proximity only: not MARPOL baselines or discharge clearance.
  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    let timer = 0;
    async function setup() {
      const map = mapRef.current;
      if (!map) { timer = window.setTimeout(() => { if (!disposed) void setup(); }, 100); return; }
      const L = await import("leaflet");
      if (disposed) return;
      type CoastPoint = { lat: number; lon: number };
      let enabled = false;
      let controller: AbortController | null = null;
      let generation = 0;
      let debounce = 0;
      let ways: CoastPoint[][] = [];
      let loadedBounds: import("leaflet").LatLngBounds | null = null;
      const canvas = document.createElement("canvas");
      canvas.style.cssText = "position:absolute;pointer-events:none;";
      const pane = map.createPane("crewCoastalBuffer");
      pane.style.zIndex = "390";
      pane.style.pointerEvents = "none";
      pane.appendChild(canvas);
      const mask = document.createElement("canvas");
      const control = new L.Control({ position: "topright" });
      const wrapper = L.DomUtil.create("div", "leaflet-bar");
      wrapper.style.cssText = "background:#fff;color:#17212b;max-width:220px;padding:6px;font:11px/1.35 sans-serif;";
      const button = L.DomUtil.create("button", "", wrapper);
      button.type = "button";
      button.textContent = "12 NM: OFF";
      button.style.cssText = "font-weight:bold;padding:5px;cursor:pointer;";
      button.setAttribute("aria-pressed", "false");
      const status = L.DomUtil.create("div", "", wrapper);
      status.setAttribute("role", "status");
      status.textContent = "Coastline estimate only";
      L.DomEvent.disableClickPropagation(wrapper);
      L.DomEvent.disableScrollPropagation(wrapper);
      control.onAdd = () => wrapper;
      control.addTo(map);
      function draw() {
        const size = map.getSize();
        const origin = map.containerPointToLayerPoint([0, 0]);
        L.DomUtil.setPosition(canvas, origin);
        canvas.width = mask.width = size.x;
        canvas.height = mask.height = size.y;
        const ctx = canvas.getContext("2d"), m = mask.getContext("2d");
        if (!ctx || !m || !enabled || !loadedBounds) return;
        const center = map.getCenter().lng;
        // Draw a union of round-ended coastal segments. Scale each segment
        // locally using a northward 12 NM offset in spherical Mercator.
        function strokes(c: CanvasRenderingContext2D, extra: number) {
          c.lineCap = "round"; c.lineJoin = "round";
          for (const way of ways) {
            for (let i = 1; i < way.length; i++) {
              const a = way[i - 1], b = way[i];
              const lat = (a.lat + b.lat) / 2;
              const lon = nearLon(a.lon, center);
              const p = map.latLngToContainerPoint([a.lat, lon]);
              const q = map.latLngToContainerPoint([b.lat, nearLon(b.lon, lon)]);
              const delta = deg(12 / 3440.065);
              const mid = map.latLngToContainerPoint([lat, lon]);
              const edge = map.latLngToContainerPoint([Math.min(85, lat + delta), lon]);
              const radius = Math.abs(edge.y - mid.y);
              if (!Number.isFinite(radius) || radius <= 0) continue;
              if (Math.max(p.x,q.x)+radius < 0 || Math.min(p.x,q.x)-radius > size.x || Math.max(p.y,q.y)+radius < 0 || Math.min(p.y,q.y)-radius > size.y) continue;
              c.lineWidth = 2 * radius + extra;
              c.beginPath(); c.moveTo(p.x,p.y); c.lineTo(q.x,q.y); c.stroke();
            }
          }
        }
        m.strokeStyle = "#d99a17"; strokes(m, 0);
        ctx.globalAlpha = 0.12; ctx.drawImage(mask, 0, 0); ctx.globalAlpha = 1;
        // Use a second mask to outline the merged buffer, not individual ways.
        const outline = document.createElement("canvas");
        outline.width = size.x; outline.height = size.y;
        const o = outline.getContext("2d");
        if (o) {
          o.strokeStyle = "#d99a17"; strokes(o, 3);
          o.globalCompositeOperation = "destination-out"; o.drawImage(mask, 0, 0);
          ctx.drawImage(outline, 0, 0);
        }
      }
      async function load() {
        if (!enabled || disposed) return;
        const bounds = map.getBounds() as import("leaflet").LatLngBounds;
        const south = bounds.getSouth(), north = bounds.getNorth();
        const west = bounds.getWest(), east = bounds.getEast();
        if (map.getZoom() < 7 || north-south > 6 || east-west > 8 || Math.max(Math.abs(south),Math.abs(north)) > 78) {
          generation++; controller?.abort(); loadedBounds = null; ways = []; draw();
          status.textContent = "Zoom in for coastal data; unavailable at this scale.";
          return;
        }
        if (loadedBounds?.contains(bounds)) { draw(); return; }
        const id = ++generation;
        controller?.abort(); controller = new AbortController();
        loadedBounds = null; ways = []; draw();
        status.textContent = "Loading coastline…";
        const padLat = 0.35;
        const padLon = 0.35 / Math.cos(rad(Math.max(Math.abs(south),Math.abs(north))+padLat));
        const s = south-padLat, n = north+padLat, w = west-padLon, e = east+padLon;
        const wrap = (x: number) => ((x+180)%360+360)%360-180;
        const query = "[out:json][timeout:25];way[natural=coastline]("+[s,wrap(w),n,wrap(e)].join(",")+");out geom;";
        try {
          const response = await fetch("https://overpass-api.de/api/interpreter", { method:"POST", body:new URLSearchParams({data:query}), signal:controller.signal });
          if (!response.ok) throw new Error("Coastline unavailable");
          const data = await response.json();
          if (data.remark || !Array.isArray(data.elements)) throw new Error("Incomplete data");
          if (disposed || id !== generation || !enabled) return;
          ways = data.elements.filter((x: any) => Array.isArray(x.geometry)).map((x: any) => x.geometry.filter((p: any) => Number.isFinite(p.lat) && Number.isFinite(p.lon)));
          // Only reuse the inner coverage area, retaining padding for the buffer.
          loadedBounds = L.latLngBounds([south-padLat/4,west-padLon/4],[north+padLat/4,east+padLon/4]);
          status.textContent = ways.length ? "OSM coastline estimate • not discharge clearance" : "No coast returned • distance unknown";
          draw();
        } catch {
          if (disposed || id !== generation || !enabled) return;
          status.textContent = "Coastline unavailable • distance unknown";
        }
      }
      function moved() {
        if (!enabled) return;
        if (!loadedBounds?.contains(map.getBounds())) { loadedBounds = null; ways = []; generation++; controller?.abort(); status.textContent = "Updating coastline…"; }
        draw(); window.clearTimeout(debounce); debounce = window.setTimeout(() => void load(), 500);
      }
      button.onclick = () => {
        enabled = !enabled;
        button.textContent = enabled ? "12 NM: ON" : "12 NM: OFF";
        button.setAttribute("aria-pressed", String(enabled));
        if (enabled) void load();
        else { generation++; controller?.abort(); window.clearTimeout(debounce); draw(); status.textContent = "Coastline estimate only"; }
      };
      map.on("moveend zoomend resize", moved);
      cleanup = () => {
        controller?.abort(); generation++; window.clearTimeout(debounce);
        map.off("moveend zoomend resize", moved); control.remove(); canvas.remove();
      };
    }
    void setup();
    return () => { disposed = true; window.clearTimeout(timer); cleanup(); };
  }, []);

  useEffect(() => {
    return () => {
      mapRef.current?.remove();
      mapRef.current = null;
      chartLayerRef.current = null;
      baseLayerRef.current = null;
    };
  }, []);

  return (
    <div
      ref={containerRef}
      className="h-full min-h-[430px] w-full bg-[#d9e4ea] lg:min-h-[720px]"
      aria-label="NOAA ENC crew chart"
      suppressHydrationWarning
    />
  );
}

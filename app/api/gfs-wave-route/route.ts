import { POST as loadRouteWeather } from "../noaa-route-weather/route";
import { NextResponse } from "next/server";
import {
  decodeFieldValues,
  nearestGridpoint,
  parseFields,
  parseGrid,
  parseProduct,
  splitMessages,
} from "@azohra/meteo.grib";

export const runtime = "nodejs";
export const maxDuration = 60;

type Point = { lat: number; lon: number; distanceNm: number };
type WavePoint = {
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
};
type WaveFrame = { validAt: string; points: WavePoint[] };

type NoaaPoint = {
  lat: number;
  lon: number;
  distanceNm: number;
  waveHeightFt: number | null;
  wavePeriodSec: number | null;
};
type NoaaFrame = { validAt: string; points: NoaaPoint[] };

type ModelRun = { date: string; cycle: string; cycleTime: Date };
type Bounds = { left: number; right: number; top: number; bottom: number };
type DecodedField = {
  grid: ReturnType<typeof parseGrid>;
  values: Float64Array | number[];
};
type WaveFields = {
  height: DecodedField | null;
  period: DecodedField | null;
  direction: DecodedField | null;
  swellHeight: DecodedField | null;
  swellPeriod: DecodedField | null;
  swellDirection: DecodedField | null;
  windWaveHeight: DecodedField | null;
  windWavePeriod: DecodedField | null;
  windWaveDirection: DecodedField | null;
};

const NOMADS = "https://nomads.ncep.noaa.gov";
const USER_AGENT = "NavDash GFS Wave GRIB route sampler (wardmaritimegroup.com)";
const M_TO_FT = 3.28084;
const MAX_VALID_SIGNIFICANT_WAVE_HEIGHT_M = 40;
const MAX_VALID_WAVE_PERIOD_SEC = 60;

function nmBetween(aLat: number, aLon: number, bLat: number, bLon: number) {
  const r = 3440.065;
  const p1 = aLat * Math.PI / 180;
  const p2 = bLat * Math.PI / 180;
  const dp = (bLat - aLat) * Math.PI / 180;
  const dl = (bLon - aLon) * Math.PI / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function rounded(value: number | null, digits = 1) {
  return value === null || !Number.isFinite(value) ? null : Number(value.toFixed(digits));
}

function ymd(date: Date) {
  return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}`;
}

function candidateRuns(now = new Date()) {
  const anchor = new Date(now);
  anchor.setUTCMinutes(0, 0, 0);
  const hour = anchor.getUTCHours();
  anchor.setUTCHours(Math.floor(hour / 6) * 6);
  const runs: ModelRun[] = [];
  for (let i = 0; i < 8; i += 1) {
    const cycleTime = new Date(anchor.getTime() - i * 6 * 3600000);
    runs.push({
      date: ymd(cycleTime),
      cycle: String(cycleTime.getUTCHours()).padStart(2, "0"),
      cycleTime,
    });
  }
  return runs;
}

function gribFileName(run: ModelRun, forecastHour: number) {
  return `gfswave.t${run.cycle}z.global.0p25.f${String(forecastHour).padStart(3, "0")}.grib2`;
}

function gribDirectory(run: ModelRun) {
  return `/gfs.${run.date}/${run.cycle}/wave/gridded`;
}

function directGribUrl(run: ModelRun, forecastHour: number) {
  return `${NOMADS}/pub/data/nccf/com/gfs/prod${gribDirectory(run)}/${gribFileName(run, forecastHour)}`;
}

function forecastHourFor(run: ModelRun, validAt: Date) {
  const rawHour = Math.round((validAt.getTime() - run.cycleTime.getTime()) / 3600000);
  return Math.max(0, Math.min(120, rawHour));
}

async function modelRunFor(validTimes: Date[], planner = false) {
  for (const run of candidateRuns()) {
    if (planner && validTimes.some(t => t.getTime() < run.cycleTime.getTime() || t.getTime() - run.cycleTime.getTime() > 120 * 3600000)) continue;
    const forecastHours = Array.from(new Set(validTimes.map((validAt) => forecastHourFor(run, validAt))));
    try {
      const checks = await Promise.all(forecastHours.map(async (forecastHour) => {
        const response = await fetch(`${directGribUrl(run, forecastHour)}.idx`, {
          headers: { "User-Agent": USER_AGENT, Accept: "text/plain" },
          cache: "no-store",
        });
        if (!response.ok) return false;
        const text = await response.text();
        return text.includes(":HTSGW:") && (planner || (text.includes(":PERPW:") && text.includes(":DIRPW:")));
      }));
      if (checks.every(Boolean)) return run;
    } catch {
      // Try the previous completed cycle.
    }
  }
  throw new Error("No complete NOAA GFS Wave model cycle is available for all requested forecast hours.");
}

function routeBounds(points: Point[]): Bounds {
  const margin = 1.5;
  const lats = points.map((point) => point.lat);
  const signedLons = points.map((point) => point.lon);
  const lon360 = signedLons.map((lon) => ((lon % 360) + 360) % 360);
  const signedSpan = Math.max(...signedLons) - Math.min(...signedLons);
  const span360 = Math.max(...lon360) - Math.min(...lon360);
  const use360 = span360 < signedSpan;
  const chosen = use360 ? lon360 : signedLons;

  let left = Math.min(...chosen) - margin;
  let right = Math.max(...chosen) + margin;
  if (use360) {
    left = Math.max(0, left);
    right = Math.min(360, right);
  } else {
    left = Math.max(-180, left);
    right = Math.min(180, right);
  }

  return {
    left,
    right,
    top: Math.min(90, Math.max(...lats) + margin),
    bottom: Math.max(-90, Math.min(...lats) - margin),
  };
}

function filterUrl(run: ModelRun, forecastHour: number, bounds: Bounds) {
  const params = new URLSearchParams();
  params.set("file", gribFileName(run, forecastHour));
  params.set("var_HTSGW", "on");
  params.set("var_PERPW", "on");
  params.set("var_DIRPW", "on");
  params.set("var_WVHGT", "on");
  params.set("var_WVPER", "on");
  params.set("var_WVDIR", "on");
  params.set("var_SWELL", "on");
  params.set("var_SWPER", "on");
  params.set("var_SWDIR", "on");
  params.set("lev_1_in_sequence", "on");
  params.set("lev_surface", "on");
  params.set("subregion", "");
  params.set("leftlon", String(bounds.left));
  params.set("rightlon", String(bounds.right));
  params.set("toplat", String(bounds.top));
  params.set("bottomlat", String(bounds.bottom));
  params.set("dir", gribDirectory(run));
  return `${NOMADS}/cgi-bin/filter_gfswave.pl?${params.toString()}`;
}

async function fetchWaveFields(run: ModelRun, forecastHour: number, bounds: Bounds, heightOnly = false): Promise<WaveFields> {
  const url = new URL(filterUrl(run, forecastHour, bounds));
  if (heightOnly) {
    for (const key of Array.from(url.searchParams.keys())) {
      if ((key.startsWith("var_") && key !== "var_HTSGW") || key === "lev_1_in_sequence") url.searchParams.delete(key);
    }
  }
  const response = await fetch(url.toString(), {
    headers: { "User-Agent": USER_AGENT, Accept: "application/octet-stream" },
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`NOMADS GRIB download failed (${response.status}) for f${String(forecastHour).padStart(3, "0")}.`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length < 16 || String.fromCharCode(...bytes.slice(0, 4)) !== "GRIB") {
    throw new Error(`NOMADS returned a non-GRIB response for f${String(forecastHour).padStart(3, "0")}.`);
  }

  const result: WaveFields = { height: null, period: null, direction: null, swellHeight: null, swellPeriod: null, swellDirection: null, windWaveHeight: null, windWavePeriod: null, windWaveDirection: null };
  for (const message of splitMessages(bytes)) {
    for (const field of parseFields(message)) {
      if (field.discipline !== 10) continue;
      const product = parseProduct(field.section4);
      if (product.parameterCategory !== 0) continue;
      let target: keyof WaveFields | null = null;
      if (product.parameterNumber === 3) target = "height";
      else if (product.parameterNumber === 11) target = "period";
      else if (product.parameterNumber === 10) target = "direction";
      else if (product.parameterNumber === 8) target = "swellHeight";
      else if (product.parameterNumber === 9) target = "swellPeriod";
      else if (product.parameterNumber === 7) target = "swellDirection";
      else if (product.parameterNumber === 5) target = "windWaveHeight";
      else if (product.parameterNumber === 6) target = "windWavePeriod";
      else if (product.parameterNumber === 4) target = "windWaveDirection";
      if (!target || result[target]) continue;
      const grid = parseGrid(field.section3);
      const { values } = decodeFieldValues(field);
      result[target] = { grid, values };
    }
  }

  if (!result.height) throw new Error("Downloaded GFS Wave GRIB2 did not contain HTSGW.");
  return result;
}

const OFFSETS = [
  [0, 0],
  [0.25, 0], [-0.25, 0], [0, 0.25], [0, -0.25],
  [0.25, 0.25], [0.25, -0.25], [-0.25, 0.25], [-0.25, -0.25],
  [0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5],
] as const;

function sampleField(
  field: DecodedField | null,
  point: Point,
  valid: (value: number) => boolean,
) {
  if (!field) return null;
  let best: { value: number; distanceNm: number } | null = null;
  for (const [dLat, dLon] of OFFSETS) {
    const sample = nearestGridpoint(field.grid, point.lat + dLat, point.lon + dLon);
    const value = Number(field.values[sample.index]);
    if (!Number.isFinite(value) || !valid(value)) continue;
    const distanceNm = nmBetween(point.lat, point.lon, sample.latitude, sample.longitude);
    if (distanceNm > 35) continue;
    if (!best || distanceNm < best.distanceNm) best = { value, distanceNm };
  }
  return best;
}

function nearestNoaaFrame(frames: NoaaFrame[], validAt: Date) {
  let best: NoaaFrame | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const frame of frames) {
    const delta = Math.abs(new Date(frame.validAt).getTime() - validAt.getTime());
    if (delta < bestDelta) {
      best = frame;
      bestDelta = delta;
    }
  }
  return best;
}

function nearestNoaaPoint(frame: NoaaFrame | null, point: Point) {
  let best: { point: NoaaPoint; distanceNm: number } | null = null;
  for (const candidate of frame?.points || []) {
    if (candidate.waveHeightFt === null && candidate.wavePeriodSec === null) continue;
    const distanceNm = nmBetween(point.lat, point.lon, candidate.lat, candidate.lon);
    if (distanceNm <= 18 && (!best || distanceNm < best.distanceNm)) best = { point: candidate, distanceNm };
  }
  return best;
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const points: Point[] = (Array.isArray(body?.points) ? body.points : [])
      .map((p: any) => ({
        lat: Number(p?.lat),
        lon: Number(p?.lon),
        distanceNm: Number(p?.distanceNm),
      }))
      .filter((p: Point) =>
        Number.isFinite(p.lat) &&
        Number.isFinite(p.lon) &&
        Number.isFinite(p.distanceNm) &&
        Math.abs(p.lat) <= 90 &&
        Math.abs(p.lon) <= 180
      );

    const validTimes = (Array.isArray(body?.validTimes) ? body.validTimes : [])
      .map((value: unknown) => new Date(String(value)))
      .filter((date: Date) => Number.isFinite(date.getTime()));

    if (points.length < 2 || !validTimes.length) {
      return NextResponse.json({ error: "Wave request requires route points and forecast valid times." }, { status: 400 });
    }

    const [run, noaaResponse] = await Promise.all([
      modelRunFor(validTimes, body?.planner === true),
      loadRouteWeather(new Request(new URL("/api/noaa-route-weather", request.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          waypoints: points.map((point, index) => ({ lat: point.lat, lon: point.lon, name: `Route sample ${index + 1}` })),
        }),
      })),
    ]);

    let noaaFrames: NoaaFrame[] = [];
    try {
      const noaaJson = await noaaResponse.json();
      if (noaaResponse.ok && Array.isArray(noaaJson?.frames)) noaaFrames = noaaJson.frames;
    } catch {
      noaaFrames = [];
    }

    const bounds = routeBounds(points);
    const frames: WaveFrame[] = [];
    let gribFailures = 0;

    for (const validAt of validTimes) {
      const forecastHour = forecastHourFor(run, validAt);
      let waveFields: WaveFields | null = null;
      try {
        waveFields = await fetchWaveFields(run, forecastHour, bounds);
      } catch {
        if (body?.planner === true) waveFields = await fetchWaveFields(run, forecastHour, bounds, true).catch(() => null);
        if (!waveFields) gribFailures += 1;
      }

      const localFrame = nearestNoaaFrame(noaaFrames, validAt);
      const resultPoints = points.map((point): WavePoint => {
        const local = nearestNoaaPoint(localFrame, point);
        const height = sampleField(waveFields?.height ?? null, point, (value) => value >= 0 && value <= MAX_VALID_SIGNIFICANT_WAVE_HEIGHT_M);
        const period = sampleField(waveFields?.period ?? null, point, (value) => value > 0 && value <= MAX_VALID_WAVE_PERIOD_SEC);
        const direction = sampleField(waveFields?.direction ?? null, point, (value) => value >= 0 && value <= 360);
        const swellHeight = sampleField(waveFields?.swellHeight ?? null, point, (value) => value >= 0 && value <= MAX_VALID_SIGNIFICANT_WAVE_HEIGHT_M);
        const swellPeriod = sampleField(waveFields?.swellPeriod ?? null, point, (value) => value > 0 && value <= MAX_VALID_WAVE_PERIOD_SEC);
        const swellDirection = sampleField(waveFields?.swellDirection ?? null, point, (value) => value >= 0 && value <= 360);
        const windWaveHeight = sampleField(waveFields?.windWaveHeight ?? null, point, (value) => value >= 0 && value <= MAX_VALID_SIGNIFICANT_WAVE_HEIGHT_M);
        const windWavePeriod = sampleField(waveFields?.windWavePeriod ?? null, point, (value) => value > 0 && value <= MAX_VALID_WAVE_PERIOD_SEC);
        const windWaveDirection = sampleField(waveFields?.windWaveDirection ?? null, point, (value) => value >= 0 && value <= 360);
        const windWaves = { windWaveHeightFt: rounded(windWaveHeight?.value == null ? null : windWaveHeight.value * M_TO_FT, 1), windWavePeriodSec: rounded(windWavePeriod?.value ?? null, 0), windWaveDirectionDeg: rounded(windWaveDirection?.value ?? null, 0) };
        const swell = { swellHeightFt: rounded(swellHeight?.value == null ? null : swellHeight.value * M_TO_FT, 1), swellPeriodSec: rounded(swellPeriod?.value ?? null, 0), swellDirectionDeg: rounded(swellDirection?.value ?? null, 0) };

        if (height) {
          const distanceLabel = height.distanceNm <= 1
            ? "exact-grid sample"
            : `nearest-water sample (${height.distanceNm.toFixed(1)} nm)`;
          return {
            lat: point.lat,
            lon: point.lon,
            distanceNm: point.distanceNm,
            waveHeightFt: rounded(height.value * M_TO_FT, 1),
            wavePeriodSec: rounded(period?.value ?? local?.point.wavePeriodSec ?? null, 0),
            waveDirectionDeg: rounded(direction?.value ?? null, 0),
            ...swell,
            ...windWaves,
            source: `NOAA GFS Wave GRIB2 f${String(forecastHour).padStart(3, "0")} ${distanceLabel}`,
          };
        }

        if (local?.point.waveHeightFt !== null && local?.point.waveHeightFt !== undefined) {
          return {
            lat: point.lat,
            lon: point.lon,
            distanceNm: point.distanceNm,
            waveHeightFt: local.point.waveHeightFt,
            wavePeriodSec: local.point.wavePeriodSec,
            waveDirectionDeg: rounded(direction?.value ?? null, 0),
            ...swell,
            ...windWaves,
            source: `NOAA/NWS marine grid fallback (${local.distanceNm.toFixed(1)} nm source distance)`,
          };
        }

        return {
          lat: point.lat,
          lon: point.lon,
          distanceNm: point.distanceNm,
          waveHeightFt: null,
          wavePeriodSec: rounded(period?.value ?? local?.point.wavePeriodSec ?? null, 0),
          waveDirectionDeg: rounded(direction?.value ?? null, 0),
          ...swell,
          ...windWaves,
          source: "NOAA GFS Wave GRIB2 and local NWS wave guidance unavailable",
        };
      });

      frames.push({ validAt: validAt.toISOString(), points: resultPoints });
    }

    const populated = frames.reduce((count, frame) => count + frame.points.filter((point) => point.waveHeightFt !== null).length, 0);
    const periodPopulated = frames.reduce((count, frame) => count + frame.points.filter((point) => point.wavePeriodSec !== null).length, 0);
    const directionPopulated = frames.reduce((count, frame) => count + frame.points.filter((point) => point.waveDirectionDeg !== null).length, 0);
    const total = frames.reduce((count, frame) => count + frame.points.length, 0);

    return NextResponse.json({
      provider: "NOAA / NCEP GFS Wave GRIB2",
      product: "GFS Wave 0.25° HTSGW + PERPW + DIRPW with NWS marine-grid fallback",
      generatedAt: new Date().toISOString(),
      modelRun: run.cycleTime.toISOString(),
      modelCycle: `${run.date} ${run.cycle}Z`,
      gribFailures,
      populatedPointCount: populated,
      wavePeriodPointCount: periodPopulated,
      waveDirectionPointCount: directionPopulated,
      totalPointCount: total,
      coveragePercent: total ? Math.round((populated / total) * 100) : 0,
      periodCoveragePercent: total ? Math.round((periodPopulated / total) * 100) : 0,
      directionCoveragePercent: total ? Math.round((directionPopulated / total) * 100) : 0,
      frames,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "NOAA GFS Wave GRIB route sampling failed." },
      { status: 500 },
    );
  }
}

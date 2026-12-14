const MINUTE = 60000;
const PC_STAC_SEARCH = 'https://planetarycomputer.microsoft.com/api/stac/v1/search';
const PC_TITILER_BASE = 'https://planetarycomputer.microsoft.com/api/data/v1/item';
const EMIT_STAC_SEARCH = 'https://earth.gov/ghgcenter/api/stac/search';
const USER_AGENT = 'AITUECentral/0.2 (+https://github.com/Ukinaut/App-Aitue-Center)';

export const METHANE_SCOPES = {
  chubut: { label: 'Chubut', bbox: [-72.5, -46.5, -64.0, -41.5] },
  argentina: { label: 'Argentina', bbox: [-73.5, -55.0, -53.5, -21.5] },
};

const VALID_S2_ITEM = /^S2[A-Z]_MSIL2A_[A-Za-z0-9_]{10,90}$/;
const VALID_MODES = new Set(['rgb', 'ndvi', 'ndwi']);

function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }

export function wellBbox(lat, lon, halfDegLat = 0.014) {
  const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const halfDegLon = halfDegLat / cosLat;
  return [
    Number(clamp(lon - halfDegLon, -180, 180).toFixed(5)),
    Number(clamp(lat - halfDegLat, -85, 85).toFixed(5)),
    Number(clamp(lon + halfDegLon, -180, 180).toFixed(5)),
    Number(clamp(lat + halfDegLat, -85, 85).toFixed(5)),
  ];
}

function statsPolygon(lat, lon, halfDegLat = 0.0025) {
  const [w, s, e, n] = wellBbox(lat, lon, halfDegLat);
  return {
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
    properties: {},
  };
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const rad = v => (v * Math.PI) / 180;
  const x = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(x)));
}

function selectSpacedScenes(features, maxCount = 4, minGapDays = 40) {
  const valid = (features || [])
    .filter(f => VALID_S2_ITEM.test(String(f?.id || '')) && f?.properties?.datetime)
    .sort((a, b) => Date.parse(b.properties.datetime) - Date.parse(a.properties.datetime));
  const picked = [];
  for (const item of valid) {
    const t = Date.parse(item.properties.datetime);
    if (!Number.isFinite(t)) continue;
    if (!picked.length || Math.abs(Date.parse(picked.at(-1).properties.datetime) - t) >= minGapDays * 86400000) {
      picked.push(item);
      if (picked.length >= maxCount) break;
    }
  }
  if (picked.length < 2 && valid.length >= 2) {
    const oldest = valid.at(-1);
    if (oldest && !picked.some(p => p.id === oldest.id)) picked.push(oldest);
  }
  return picked;
}

function roundStat(v) {
  return Number.isFinite(Number(v)) ? Math.round(Number(v) * 1000) / 1000 : null;
}

function extractBandStats(json) {
  const statsObj = json?.properties?.statistics;
  if (!statsObj || typeof statsObj !== 'object') return null;
  const first = Object.values(statsObj)[0];
  if (!first || typeof first !== 'object') return null;
  return {
    mean: roundStat(first.mean),
    median: roundStat(first.median),
    min: roundStat(first.min),
    max: roundStat(first.max),
    valid_pixels: Number.isFinite(Number(first.valid_pixels)) ? Number(first.valid_pixels) : null,
  };
}

export function createRemoteSensingService({ fetcher = fetch, now = Date.now } = {}) {
  const jsonCache = new Map();
  const imgCache = new Map();

  function getCached(cache, key) {
    const entry = cache.get(key);
    if (entry && entry.until > now()) return entry.value;
    return null;
  }

  function setCached(cache, key, value, ttlMs, maxSize = 60) {
    const t = now();
    for (const [k, v] of cache) if (v.until <= t) cache.delete(k);
    cache.set(key, { value, until: t + ttlMs });
    while (cache.size > maxSize) cache.delete(cache.keys().next().value);
  }

  async function postJson(url, payload, timeoutMs = 15000) {
    const res = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw Object.assign(Error(`Servicio satelital respondió HTTP ${res.status}.`), { status: 502 });
    return await res.json();
  }

  async function searchMethanePlumes(scope = 'argentina') {
    const cfg = METHANE_SCOPES[scope];
    if (!cfg) throw Object.assign(Error('Ámbito de consulta de metano inválido.'), { status: 400 });
    const cacheKey = `methane:${scope}`;
    const cached = getCached(jsonCache, cacheKey);
    if (cached) return cached;

    const data = await postJson(EMIT_STAC_SEARCH, {
      collections: ['emit-ch4plume-v1'],
      bbox: cfg.bbox,
      limit: 100,
    });

    const plumes = (Array.isArray(data?.features) ? data.features : [])
      .map(f => {
        const b = Array.isArray(f.bbox) && f.bbox.length >= 4 ? f.bbox.map(Number) : null;
        if (!b || b.some(n => !Number.isFinite(n))) return null;
        const lat = Number(((b[1] + b[3]) / 2).toFixed(5));
        const lon = Number(((b[0] + b[2]) / 2).toFixed(5));
        return {
          id: String(f.id || ''),
          datetime: f.properties?.datetime || null,
          bbox: b,
          lat,
          lon,
          in_chubut: lat >= -46.5 && lat <= -41.5 && lon >= -72.5 && lon <= -64.0,
          geometry: f.geometry || null,
          source: 'NASA EMIT (U.S. GHG Center · emit-ch4plume-v1)',
        };
      })
      .filter(Boolean)
      .sort((a, b) => Date.parse(b.datetime || 0) - Date.parse(a.datetime || 0));

    const result = {
      scope,
      scope_label: cfg.label,
      checked_at: new Date(now()).toISOString(),
      source: 'NASA EMIT · U.S. GHG Center STAC (emit-ch4plume-v1)',
      source_url: 'https://earth.gov/ghgcenter',
      count: plumes.length,
      chubut_count: plumes.filter(p => p.in_chubut).length,
      plumes,
      note: 'Detecciones de complejos de plumas puntuales de metano (CH₄) publicadas por NASA EMIT (órbita ISS hasta 52° S). La ausencia de plumas en una zona no descarta fugas menores al umbral de detección del sensor.',
    };
    setCached(jsonCache, cacheKey, result, 60 * MINUTE);
    return result;
  }

  async function analyzeWellOptical({ wellId, lat, lon }) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw Object.assign(Error('Coordenadas del pozo inválidas.'), { status: 400 });
    }
    const cacheKey = `optical:${wellId}:${lat.toFixed(4)}:${lon.toFixed(4)}`;
    const cached = getCached(jsonCache, cacheKey);
    if (cached) return cached;

    const searchBbox = wellBbox(lat, lon, 0.014);
    const poly = statsPolygon(lat, lon, 0.0025);
    const twoYearsAgo = new Date(now() - 730 * 86400000).toISOString().slice(0, 10);
    const today = new Date(now()).toISOString().slice(0, 10);

    const searchData = await postJson(PC_STAC_SEARCH, {
      collections: ['sentinel-2-l2a'],
      bbox: searchBbox,
      datetime: `${twoYearsAgo}T00:00:00Z/${today}T23:59:59Z`,
      limit: 30,
      query: { 'eo:cloud_cover': { lt: 30 } },
    });

    const picked = selectSpacedScenes(searchData?.features || [], 4, 40);
    const scenes = await Promise.all(
      picked.map(async item => {
        const id = String(item.id);
        const ndviUrl = `${PC_TITILER_BASE}/statistics?collection=sentinel-2-l2a&item=${encodeURIComponent(id)}&expression=(B08-B04)/(B08%2BB04)&asset_as_band=true`;
        const ndwiUrl = `${PC_TITILER_BASE}/statistics?collection=sentinel-2-l2a&item=${encodeURIComponent(id)}&expression=(B03-B08)/(B03%2BB08)&asset_as_band=true`;
        const [ndviRes, ndwiRes] = await Promise.all([
          postJson(ndviUrl, poly, 15000).catch(() => null),
          postJson(ndwiUrl, poly, 15000).catch(() => null),
        ]);
        return {
          id,
          datetime: item.properties?.datetime || null,
          platform: item.properties?.platform || 'sentinel-2',
          cloud_cover: roundStat(item.properties?.['eo:cloud_cover']),
          ndvi: extractBandStats(ndviRes),
          ndwi: extractBandStats(ndwiRes),
        };
      })
    );

    let nearbyMethane = [];
    let methaneChecked = false;
    try {
      const m = await searchMethanePlumes('argentina');
      methaneChecked = true;
      nearbyMethane = m.plumes
        .map(p => ({ ...p, distance_km: Math.round(haversineKm(lat, lon, p.lat, p.lon) * 10) / 10 }))
        .filter(p => p.distance_km <= 50)
        .sort((a, b) => a.distance_km - b.distance_km)
        .slice(0, 5);
    } catch {}

    const latest = scenes[0] || null;
    const baseline = scenes.length > 1 ? scenes.at(-1) : null;
    const deltaNdvi = latest?.ndvi?.mean !== null && baseline?.ndvi?.mean !== null && latest?.ndvi && baseline?.ndvi
      ? roundStat(latest.ndvi.mean - baseline.ndvi.mean)
      : null;
    const deltaNdwi = latest?.ndwi?.mean !== null && baseline?.ndwi?.mean !== null && latest?.ndwi && baseline?.ndwi
      ? roundStat(latest.ndwi.mean - baseline.ndwi.mean)
      : null;

    const result = {
      well_id: String(wellId),
      lat,
      lon,
      bbox: searchBbox,
      checked_at: new Date(now()).toISOString(),
      source: 'Microsoft Planetary Computer · Sentinel-2 L2A (10 m)',
      source_url: 'https://planetarycomputer.microsoft.com/dataset/sentinel-2-l2a',
      total_catalog_matches: Array.isArray(searchData?.features) ? searchData.features.length : 0,
      scenes,
      latest,
      baseline,
      delta_ndvi: deltaNdvi,
      delta_ndwi: deltaNdwi,
      methane: {
        checked: methaneChecked,
        radius_km: 50,
        nearby_count: nearbyMethane.length,
        nearby: nearbyMethane,
      },
      note: 'Índices espectrales calculados en vivo sobre píxeles reales de Sentinel-2 L2A (resolución 10 m, área ~500×500 m centrada en el pozo). NDVI mide vigor vegetal (-1 a +1) y NDWI mide presencia de agua/humedad superficial. Sirven como alerta temprana de teledetección y no reemplazan el muestreo de campo.',
    };
    setCached(jsonCache, cacheKey, result, 60 * MINUTE);
    return result;
  }

  async function fetchWellOpticalImage({ lat, lon, itemId, mode }) {
    if (!VALID_S2_ITEM.test(String(itemId || ''))) {
      throw Object.assign(Error('Identificador de escena Sentinel-2 inválido.'), { status: 400 });
    }
    if (!VALID_MODES.has(mode)) {
      throw Object.assign(Error('Modo de imagen satelital inválido (usar rgb, ndvi o ndwi).'), { status: 400 });
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw Object.assign(Error('Coordenadas inválidas.'), { status: 400 });
    }
    const cacheKey = `img:${itemId}:${mode}:${lat.toFixed(4)}:${lon.toFixed(4)}`;
    const cached = getCached(imgCache, cacheKey);
    if (cached) return cached;

    const bboxStr = wellBbox(lat, lon, 0.014).join(',');
    let query;
    if (mode === 'rgb') {
      query = `collection=sentinel-2-l2a&item=${encodeURIComponent(itemId)}&assets=visual`;
    } else if (mode === 'ndvi') {
      query = `collection=sentinel-2-l2a&item=${encodeURIComponent(itemId)}&expression=(B08-B04)/(B08%2BB04)&asset_as_band=true&rescale=-0.2,0.8&colormap_name=rdylgn`;
    } else {
      query = `collection=sentinel-2-l2a&item=${encodeURIComponent(itemId)}&expression=(B03-B08)/(B03%2BB08)&asset_as_band=true&rescale=-0.5,0.5&colormap_name=rdbu`;
    }
    const url = `${PC_TITILER_BASE}/bbox/${bboxStr}/256x256.png?${query}`;
    const res = await fetcher(url, {
      headers: { Accept: 'image/png', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(18000),
    });
    if (!res.ok) throw Object.assign(Error('No se pudo generar el recorte satelital Sentinel-2.'), { status: 502 });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 100 || buf.length > 3 * 1024 * 1024) {
      throw Object.assign(Error('Recorte satelital inválido.'), { status: 502 });
    }
    setCached(imgCache, cacheKey, buf, 20 * MINUTE, 30);
    return buf;
  }

  return { searchMethanePlumes, analyzeWellOptical, fetchWellOpticalImage };
}

export const remoteSensingService = createRemoteSensingService();

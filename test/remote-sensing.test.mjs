import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRemoteSensingService, wellBbox } from '../remote-sensing.mjs';
import { handleIndustry } from '../industry.mjs';
import { SATELLITE_APP } from '../satellite.mjs';

test('Teledetección Fase 2B: NASA EMIT CH4, Sentinel-2 NDVI/NDWI multitemporal, caché y validación anti-SSRF', async () => {
  let calls = 0;
  const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(120, 1)]);
  const fetcher = async (url) => {
    calls++;
    const u = String(url);
    if (u.includes('earth.gov/ghgcenter/api/stac/search')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          features: [
            {
              id: 'EMIT_L2B_CH4PLM_001_20260901T150000_000001',
              bbox: [-67.55, -45.85, -67.51, -45.81],
              geometry: { type: 'Polygon', coordinates: [[[-67.55, -45.85], [-67.51, -45.85], [-67.51, -45.81], [-67.55, -45.81], [-67.55, -45.85]]] },
              properties: { datetime: '2026-09-01T15:00:00Z' },
            },
            {
              id: 'EMIT_L2B_CH4PLM_001_20251010T120000_000002',
              bbox: [-58.63, -34.54, -58.53, -34.51],
              geometry: { type: 'Polygon', coordinates: [[[-58.63, -34.54], [-58.53, -34.54], [-58.53, -34.51], [-58.63, -34.51], [-58.63, -34.54]]] },
              properties: { datetime: '2025-10-10T12:00:00Z' },
            },
          ],
        }),
      };
    }
    if (u.includes('planetarycomputer.microsoft.com/api/stac/v1/search')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          features: [
            { id: 'S2B_MSIL2A_20261204T140759_R110_T19GFK_20261204T173340', properties: { datetime: '2026-12-04T14:07:59Z', platform: 'sentinel-2b', 'eo:cloud_cover': 2.9 } },
            { id: 'S2A_MSIL2A_20260601T140759_R110_T19GFK_20260601T173340', properties: { datetime: '2026-06-01T14:07:59Z', platform: 'sentinel-2a', 'eo:cloud_cover': 8.4 } },
          ],
        }),
      };
    }
    if (u.includes('/statistics?') && u.includes('B08-B04')) {
      const mean = u.includes('20261204') ? 0.14 : 0.22;
      return { ok: true, status: 200, json: async () => ({ properties: { statistics: { ndvi: { mean, median: mean, min: 0.01, max: 0.45, valid_pixels: 2500 } } } }) };
    }
    if (u.includes('/statistics?') && u.includes('B03-B08')) {
      const mean = u.includes('20261204') ? -0.15 : -0.25;
      return { ok: true, status: 200, json: async () => ({ properties: { statistics: { ndwi: { mean, median: mean, min: -0.4, max: 0.1, valid_pixels: 2500 } } } }) };
    }
    if (u.includes('/bbox/') && u.includes('/256x256.png')) {
      return { ok: true, status: 200, arrayBuffer: async () => fakePng };
    }
    throw new Error('Unexpected URL: ' + u);
  };

  const svc = createRemoteSensingService({ fetcher, now: () => Date.parse('2026-12-12T00:00:00Z') });

  // 1) Methane search & cache
  const methane = await svc.searchMethanePlumes('argentina');
  assert.equal(methane.count, 2);
  assert.equal(methane.chubut_count, 1);
  const callsAfterMethane = calls;
  await svc.searchMethanePlumes('argentina');
  assert.equal(calls, callsAfterMethane, 'Debe reutilizar caché de metano');
  await assert.rejects(() => svc.searchMethanePlumes('invalid'), e => e.status === 400);

  // 2) Optical Sentinel-2 analysis + delta + nearby methane cross-check
  const optical = await svc.analyzeWellOptical({ wellId: '93098', lat: -45.8, lon: -67.5 });
  assert.equal(optical.scenes.length, 2);
  assert.equal(optical.latest.ndvi.mean, 0.14);
  assert.equal(optical.baseline.ndvi.mean, 0.22);
  assert.equal(optical.delta_ndvi, -0.08);
  assert.equal(optical.delta_ndwi, 0.1);
  assert.equal(optical.methane.nearby_count, 1);
  assert.ok(optical.methane.nearby[0].distance_km < 10);

  // 3) Image proxy & anti-SSRF validation
  const png = await svc.fetchWellOpticalImage({ lat: -45.8, lon: -67.5, itemId: 'S2B_MSIL2A_20261204T140759_R110_T19GFK_20261204T173340', mode: 'ndvi' });
  assert.equal(png.length, fakePng.length);
  await assert.rejects(() => svc.fetchWellOpticalImage({ lat: -45.8, lon: -67.5, itemId: '../../etc/passwd', mode: 'rgb' }), e => e.status === 400);
  await assert.rejects(() => svc.fetchWellOpticalImage({ lat: -45.8, lon: -67.5, itemId: 'S2B_MSIL2A_20261204T140759_R110_T19GFK_20261204T173340', mode: 'evil' }), e => e.status === 400);

  // 4) handleIndustry integration + RBAC
  const store = { detail: id => (id === '93098' ? { record: { id: '93098', lat: -45.8, lon: -67.5 } } : null) };
  const fail = (status, msg) => { throw Object.assign(Error(msg), { status }); };
  const send = (status, data) => ({ status, data });
  assert.throws(() => handleIndustry({ store, actor: { role: 'usuario', apps: [] }, url: new URL('http://localhost/api/industry/oil/AR/methane'), method: 'GET', send, fail, remote: svc }), e => e.status === 403);
  const mRes = await handleIndustry({ store, actor: { role: 'usuario', apps: [SATELLITE_APP] }, url: new URL('http://localhost/api/industry/oil/AR/methane?scope=argentina'), method: 'GET', send, fail, remote: svc });
  assert.equal(mRes.status, 200);
  assert.equal(mRes.data.count, 2);
  const wRes = await handleIndustry({ store, actor: { role: 'superadmin', apps: [] }, url: new URL('http://localhost/api/industry/oil/AR/wells/93098/remote'), method: 'GET', send, fail, remote: svc });
  assert.equal(wRes.status, 200);
  assert.equal(wRes.data.scenes.length, 2);
  assert.equal(wellBbox(-45.8, -67.5).length, 4);
});

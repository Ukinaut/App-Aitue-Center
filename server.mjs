import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { hashPassword, verifyPassword, roles, canManage, validateGrant } from './auth.mjs';
import { initializeGb, handleGb } from './gb.mjs';
import { initializeSatellite, handleSatellite } from './satellite.mjs';
import { createIndustryStore, handleIndustry } from './industry.mjs';
import { initializeStore } from './tracking.store.mjs';
import { handleTracking } from './tracking.controller.mjs';
import { createWialonClient } from './tracking-wialon.mjs';
import { createTrackingWorker } from './tracking-worker.mjs';
import { startTrackingReceiver } from './tracking-receiver.mjs';
import {ingestCameraMotion} from './tracking-video.mjs';
import { initializeAlerts, evaluateAlerts, handleAlerts } from './alerts.mjs';
import { handleExposure } from './exposure.mjs';
import { createBackupService } from './backups.mjs';
import { initializeInnova, handleInnova, createInnovaSync } from './innova.mjs';
import { createInnovaClient } from './innova-client.mjs';
import {initializeTelespazio,importTelespazio,handleTelespazio,authorizeTelespazio,createTelespazioSync} from './telespazio.mjs';
import {syncAllProviderInventory} from './gb-provider-inventory.mjs';
import {createTelespazioClient} from './telespazio-client.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
mkdirSync(dataDir, { recursive: true });
if(existsSync(path.join(dataDir,'.restore-incomplete')))throw Error('La carpeta contiene una restauración incompleta. Elegí una restauración verificada.');
const industryStore=createIndustryStore({dataDir});
const db = new DatabaseSync(path.join(dataDir, 'aitue.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-4000;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL, role TEXT NOT NULL, parent_id TEXT REFERENCES users(id), can_create INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS apps (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, url TEXT NOT NULL, color TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS grants (user_id TEXT REFERENCES users(id), app_id TEXT REFERENCES apps(id), PRIMARY KEY(user_id,app_id));
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit (id TEXT PRIMARY KEY, actor_id TEXT, actor_name TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, created_at TEXT NOT NULL);`);
initializeGb(db);
initializeInnova(db);
initializeTelespazio(db);
syncAllProviderInventory(db);
const telespazioConnection=createTelespazioSync({db,client:createTelespazioClient({dataDir}),intervalMinutes:Number(process.env.TELESPAZIO_SYNC_INTERVAL_MINUTES??5)});
const innovaConnection=createInnovaSync({db,client:createInnovaClient(),intervalMinutes:Number(process.env.INNOVA_SYNC_INTERVAL_MINUTES??5)});
initializeSatellite(db);
initializeStore(db);
initializeAlerts(db);
const backupService=createBackupService({db,dataDir,backupDir:path.resolve(process.env.BACKUP_DIR||path.join(dataDir,'backups')),intervalHours:Number(process.env.BACKUP_INTERVAL_HOURS??24)});
let stopping=false,lastManualBackup=0;
const evaluate=()=>{try{evaluateAlerts(db);}catch(error){console.error('No se pudieron evaluar las alertas.',error.message);}};
let trackingEvaluationTimer=null;
const scheduleTrackingEvaluation=()=>{if(trackingEvaluationTimer||stopping)return;trackingEvaluationTimer=setTimeout(()=>{trackingEvaluationTimer=null;if(!stopping)evaluate();},250);trackingEvaluationTimer.unref();};
const trackingReceiver=startTrackingReceiver({db,onPosition:scheduleTrackingEvaluation});
evaluate();const evaluationTimer=setInterval(evaluate,30000);evaluationTimer.unref();
const all = () => db.prepare('SELECT id,name,email,role,parent_id,can_create,active,created_at FROM users ORDER BY created_at').all().map(u => ({ ...u, can_create: !!u.can_create, active: !!u.active, apps: db.prepare('SELECT app_id FROM grants WHERE user_id=?').all(u.id).map(x => x.app_id) }));
const log = (actor, action, target) => db.prepare('INSERT INTO audit VALUES (?,?,?,?,?,?)').run(randomUUID(), actor?.id ?? null, actor?.name || 'Configuración inicial', action, target, new Date().toISOString());
const wialonClient=createWialonClient();
const trackingWorker=createTrackingWorker({db,client:wialonClient,intervalMinutes:Number(process.env.WIALON_SYNC_INTERVAL_MINUTES??5),log,onPositions:scheduleTrackingEvaluation});
const digest = token => createHash('sha256').update(token).digest('hex');
const attempts = new Map();
const usedSsoNonces = new Map();
setInterval(() => { const now = Date.now(); for (const [key, v] of attempts) if (v.until < now) attempts.delete(key); for (const [n, exp] of usedSsoNonces) if (exp < now) usedSsoNonces.delete(n); db.prepare('DELETE FROM sessions WHERE expires<?').run(now); }, 60000).unref();
function limit(key,max=15,windowMs=15*60000) { const now = Date.now(); let v = attempts.get(key); if (!v || v.until < now) { v = { count: 0, until: now + windowMs }; attempts.set(key, v); } return ++v.count <= max; }
function transaction(fn) { db.exec('BEGIN IMMEDIATE'); try { const value = fn(); db.exec('COMMIT'); return value; } catch (e) { db.exec('ROLLBACK'); throw e; } }
function fail(status, message) { throw Object.assign(new Error(message), { status }); }
async function body(req,maxBytes=32768) { let raw = ''; for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > maxBytes) fail(413, 'Solicitud demasiado grande.'); } try { return JSON.parse(raw || '{}'); } catch { fail(400, 'Solicitud inválida.'); } }
function details(b) {
  if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 100) fail(400, 'Ingresá un nombre de hasta 100 caracteres.');
  if (typeof b.email !== 'string' || b.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)) fail(400, 'Ingresá un correo válido.');
  if (typeof b.password !== 'string' || b.password.length < 12 || b.password.length > 128) fail(400, 'La contraseña debe tener entre 12 y 128 caracteres.');
}
const embedOrigins = (process.env.EMBED_ALLOWED_ORIGINS || '').split(/[\s,]+/).map((s) => s.trim()).filter((s) => /^https?:\/\/[^/\s]+$/i.test(s));
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options','nosniff');
  if (embedOrigins.length === 0) res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');
  const frameAncestors = embedOrigins.length > 0 ? `'self' ${embedOrigins.join(' ')}` : "'none'";
  res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://tile.openstreetmap.org https://gibs.earthdata.nasa.gov https://server.arcgisonline.com https://a.tile.opentopomap.org https://b.tile.opentopomap.org https://c.tile.opentopomap.org https://a.basemaps.cartocdn.com https://b.basemaps.cartocdn.com https://c.basemaps.cartocdn.com https://d.basemaps.cartocdn.com; base-uri 'none'; frame-ancestors ${frameAncestors}; form-action 'self'`);
  const url = new URL(req.url, 'http://localhost');
  if(url.pathname==='/'&&url.searchParams.get('app')==='trackeo-video')res.setHeader('Content-Security-Policy',res.getHeader('Content-Security-Policy')+"; media-src 'self' blob: https: http:; connect-src 'self' https: http:; worker-src 'self' blob:");
  const secure = process.env.COOKIE_SECURE === 'true';
  const sameSite = embedOrigins.length > 0 ? (secure ? 'None' : 'Lax') : 'Strict';
  const cookie = (value, age) => `aitue_session=${value}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${age}${secure ? '; Secure' : ''}`;
  const send = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(payload)); };
  try {
    if(['/healthz','/readyz'].includes(url.pathname)){
      if(!['GET','HEAD'].includes(req.method))fail(405,'Método no permitido.');
      let ready=!stopping;try{db.prepare('SELECT 1 FROM users LIMIT 1').get();if(trackingReceiver.status.enabled&&!trackingReceiver.status.ready)ready=false;}catch{ready=false;}
      return send(ready?200:503,{status:ready?'ok':'unavailable'});
    }
    if (!url.pathname.startsWith('/api/')) {
      if (!['GET','HEAD'].includes(req.method)) fail(405, 'Método no permitido.');
      const assets = { '/': ['index.html','text/html'], '/app.js': ['app.js','text/javascript'], '/theme.css': ['theme.css','text/css'], '/favicon.svg': ['favicon.svg','image/svg+xml'], '/fonts/manrope.ttf': ['fonts/manrope.ttf','font/ttf'], '/fonts/syne.ttf': ['fonts/syne.ttf','font/ttf'] };
      Object.assign(assets, {
        '/chrome.js': ['chrome.js','text/javascript'], '/brand.css': ['brand.css','text/css'], '/particles.js': ['particles.js','text/javascript'],
        '/gb.js': ['gb.js','text/javascript'], '/gb-billing.js': ['gb-billing.js','text/javascript'], '/gb-provider-dashboard.js': ['gb-provider-dashboard.js','text/javascript'], '/gb.css': ['gb.css','text/css'],
        '/industry.js': ['industry.js','text/javascript'], '/industry.css': ['industry.css','text/css'],
        '/vendor/hls/hls.min.js': ['vendor/hls/hls.min.js','text/javascript'],
        '/vendor/leaflet-markercluster/leaflet.markercluster.js': ['vendor/leaflet-markercluster/leaflet.markercluster.js','text/javascript'],
        '/vendor/leaflet-markercluster/MarkerCluster.css': ['vendor/leaflet-markercluster/MarkerCluster.css','text/css'],
        '/reports.js': ['reports.js','text/javascript'], '/reports.css': ['reports.css','text/css'],
        '/geofence-geometry.js': ['geofence-geometry.js','text/javascript'],
        '/alerts.js': ['alerts.js','text/javascript'], '/alerts.css': ['alerts.css','text/css'],
        '/tracking.js': ['tracking.js','text/javascript'], '/tracking.css': ['tracking.css','text/css'],
        '/exposure.js': ['exposure.js','text/javascript'], '/exposure.css': ['exposure.css','text/css'],
        '/operations.js': ['operations.js','text/javascript'], '/operations.css': ['operations.css','text/css'],
        '/telespazio.js': ['telespazio.js','text/javascript'], '/innova.js': ['innova.js','text/javascript'], '/innova.css': ['innova.css','text/css'],
        '/satellite.js': ['satellite.js','text/javascript'], '/satellite-geometry.js': ['satellite-geometry.js','text/javascript'], '/satellite.css': ['satellite.css','text/css'],
        '/vendor/leaflet/leaflet.js': ['vendor/leaflet/leaflet.js','text/javascript'], '/vendor/leaflet/leaflet.css': ['vendor/leaflet/leaflet.css','text/css'],
        ...Object.fromEntries(['layers.png','layers-2x.png','marker-icon.png','marker-icon-2x.png','marker-shadow.png'].map(name=>['/vendor/leaflet/images/'+name,['vendor/leaflet/images/'+name,'image/png']])),
        '/brand/logo-nav.png': ['brand/logo-nav.png','image/png'], '/brand/logo-footer.png': ['brand/logo-footer.png','image/png'], '/brand/favicon.jpg': ['brand/favicon.jpg','image/jpeg'],
        '/fonts/outfit.ttf': ['fonts/outfit.ttf','font/ttf'], '/fonts/inter.ttf': ['fonts/inter.ttf','font/ttf'], '/fonts/share-tech-mono.ttf': ['fonts/share-tech-mono.ttf','font/ttf']
      });
      const asset = assets[url.pathname]; if (!asset) fail(404, 'No encontrado.');
      res.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8`, 'Cache-Control': 'no-cache' }); res.end(req.method === 'HEAD' ? undefined : readFileSync(path.join(root,'public',asset[0]))); return;
    }
    if (!['GET','POST','PATCH','DELETE'].includes(req.method)) fail(405, 'Método no permitido.');
    const cameraEventRoute=url.pathname.match(/^\/api\/video-events\/([a-z0-9-]+)\/motion$/i);
    if(cameraEventRoute){
      if(req.method!=='POST')fail(405,'Solo se aceptan eventos por POST.');
      if(!limit('camera-events:'+req.socket.remoteAddress,120,60000)){res.setHeader('Retry-After','60');fail(429,'Demasiados eventos de cámara. Reintentá en un minuto.');}
      if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)fail(403,'Origen no permitido.');
      const result=ingestCameraMotion({db,cameraId:cameraEventRoute[1],authorization:req.headers.authorization,b:await body(req,4096)});
      return send(result.created?201:200,{ok:true,id:result.id,duplicate:!result.created});
    }
    if (req.method !== 'GET') {
      if (req.headers['x-aitue-request'] !== '1') fail(403, 'Solicitud no permitida.');
      if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) fail(403, 'Origen no permitido.');
    }
    const b = req.method === 'GET' ? {} : await body(req,url.pathname==='/api/gb/telespazio/import'?7*1024*1024:32768);
    const users = all();
    const rawToken = req.headers.cookie?.match(/(?:^|;\s*)aitue_session=([^;]+)/)?.[1];
    const session = rawToken ? db.prepare('SELECT user_id FROM sessions WHERE token=? AND expires>?').get(digest(rawToken), Date.now()) : null;
    const actor = users.find(u => u.id === session?.user_id && u.active);
    const newSession = id => { const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(digest(token), id, Date.now()+8*3600000); res.setHeader('Set-Cookie', cookie(token, 8*3600)); };
    if (url.pathname === '/api/sso/synfa' && req.method === 'GET') {
      const secret = (process.env.SYNFA_SSO_SECRET || '').trim();
      if (!secret) fail(404, 'SSO no habilitado.');
      const rawNext = url.searchParams.get('next') || '/';
      const safeNext = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/';
      const tok = url.searchParams.get('token') || '';
      const dot = tok.indexOf('.');
      if (dot > 0) {
        const p64 = tok.slice(0, dot), sig = tok.slice(dot + 1);
        const expected = createHmac('sha256', secret).update(p64).digest('base64url');
        const a = Buffer.from(sig), bSig = Buffer.from(expected);
        if (a.length === bSig.length && timingSafeEqual(a, bSig)) {
          try {
            const data = JSON.parse(Buffer.from(p64, 'base64url').toString('utf8'));
            const now = Date.now();
            if (data && typeof data.email === 'string' && typeof data.nonce === 'string' && Number(data.exp) > now && !usedSsoNonces.has(data.nonce)) {
              usedSsoNonces.set(data.nonce, Number(data.exp));
              const row = db.prepare('SELECT * FROM users WHERE lower(email)=? AND active=1').get(data.email.trim().toLowerCase());
              if (row) {
                if (rawToken) db.prepare('DELETE FROM sessions WHERE token=?').run(digest(rawToken));
                newSession(row.id);
                log(row, 'Inició sesión vía SSO SYNFA', row.name);
              }
            }
          } catch {}
        }
      }
      res.writeHead(302, { Location: safeNext, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (url.pathname === '/api/internal/gb-summary' && req.method === 'GET') {
      const secret = (process.env.SYNFA_SSO_SECRET || '').trim();
      const supplied = String(req.headers['x-synfa-sso-secret'] || '').trim();
      if (!secret || !supplied) fail(401, 'No autorizado.');
      const a = Buffer.from(supplied), bSec = Buffer.from(secret);
      if (a.length !== bSec.length || !timingSafeEqual(a, bSec)) fail(401, 'No autorizado.');

      const rawQ = (url.searchParams.get('q') || '').trim().toLowerCase();
      const kitList = (url.searchParams.get('kits') || '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean);
      const qTokens = rawQ.split(/\s+/).filter((t) => t.length >= 4 && !['s.a.', 's.r.l.', 'srl', 'sociedad', 'anonima', 'nacional'].includes(t));

      const allDevices = db.prepare(`
        SELECT d.id, d.kit, d.name, d.internal_number, d.provider, d.active,
               d.allocated, d.satellite_allocated, d.sim_allocated,
               COALESCE((SELECT SUM(u.amount) FROM gb_usage u WHERE u.device_id = d.id), 0) AS raw_used,
               COALESCE((SELECT SUM(c.delta) FROM gb_corrections c JOIN gb_usage u2 ON u2.id = c.usage_id WHERE u2.device_id = d.id), 0) AS raw_corr
        FROM gb_devices d
        WHERE d.active = 1
      `).all();

      const matched = allDevices.filter((d) => {
        const kitL = String(d.kit || '').toLowerCase();
        const intL = String(d.internal_number || '').toLowerCase();
        const nameL = String(d.name || '').toLowerCase();
        if (kitList.length > 0 && kitList.some((k) => k === kitL || k === intL || (k.length >= 5 && (kitL.includes(k) || nameL.includes(k))))) {
          return true;
        }
        if (qTokens.length > 0 && qTokens.some((tok) => nameL.includes(tok) || kitL.includes(tok))) {
          return true;
        }
        return false;
      }).slice(0, 20);

      const devices = matched.map((d) => {
        const allocRaw = (Number(d.satellite_allocated || 0) + Number(d.sim_allocated || 0)) || Number(d.allocated || 0);
        const usedRaw = Math.max(0, Number(d.raw_used || 0) + Number(d.raw_corr || 0));
        const assignedGb = Math.round((allocRaw / 1000) * 100) / 100;
        const consumedGb = Math.round((usedRaw / 1000) * 100) / 100;
        const balanceGb = Math.max(0, Math.round((assignedGb - consumedGb) * 100) / 100);
        const usagePct = assignedGb > 0 ? Math.min(100, Math.round((consumedGb / assignedGb) * 100)) : 0;
        return {
          id: d.id,
          kit: d.kit,
          internalNumber: d.internal_number || null,
          name: d.name,
          provider: d.provider || 'manual',
          assignedGb,
          consumedGb,
          balanceGb,
          usagePct,
          alert80: usagePct >= 80,
        };
      });

      return send(200, { ok: true, count: devices.length, devices });
    }
    if (url.pathname === '/api/status' && req.method === 'GET') return send(200, { needsSetup: users.length === 0, user: actor || null });
    if (url.pathname === '/api/setup' && req.method === 'POST') {
      if (users.length) fail(403, 'La configuración inicial ya fue realizada.');
      if (!limit(`setup:${req.socket.remoteAddress}`)) fail(429, 'Demasiados intentos. Esperá 15 minutos.');
      details(b); const id = randomUUID();
      transaction(() => { if (db.prepare('SELECT count(*) n FROM users').get().n) fail(403,'La configuración inicial ya fue realizada.'); db.prepare('INSERT INTO users VALUES (?,?,?,?,?,NULL,1,1,?)').run(id,b.name.trim(),b.email.trim().toLowerCase(),hashPassword(b.password),'superadmin',new Date().toISOString()); log(null,'Creó la cuenta principal',b.name.trim()); });
      newSession(id); return send(201, { ok: true });
    }
    if (url.pathname === '/api/login' && req.method === 'POST') {
      if (!limit(`login:${req.socket.remoteAddress}`)) fail(429, 'Demasiados intentos. Esperá 15 minutos.');
      const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
      const row = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      const valid = verifyPassword(typeof b.password === 'string' ? b.password.slice(0,129) : '', row?.password || hashPassword('dummy-account-password'));
      if (!row || !valid || !row.active) fail(401, 'Correo o contraseña incorrectos.');
      if (rawToken) db.prepare('DELETE FROM sessions WHERE token=?').run(digest(rawToken));
      newSession(row.id); log(row,'Inició sesión',row.name); return send(200, { ok: true });
    }
    if (!actor) fail(401, 'Iniciá sesión para continuar.');
    if(url.pathname.startsWith('/api/operations/')){
      if(actor.role!=='superadmin')fail(403,'Solo el superadministrador puede consultar la operación del sistema.');
      if(url.pathname==='/api/operations/status'&&req.method==='GET')return send(200,{checked_at:new Date().toISOString(),uptime_seconds:Math.floor(process.uptime()),database:{ready:!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='users'").get(),bytes:statSync(path.join(dataDir,'aitue.sqlite')).size},receiver:{...trackingReceiver.status},secure_cookies:secure,synced_data_folder:/onedrive/i.test(path.resolve(dataDir)),backups:await backupService.status()});
      if(url.pathname==='/api/operations/backups'&&req.method==='POST'){
        if(stopping)fail(503,'El servidor se está deteniendo.');if(Date.now()-lastManualBackup<60000)fail(429,'Esperá un minuto antes de solicitar otro respaldo.');
        lastManualBackup=Date.now();try{const result=await backupService.run();log(actor,'Creó respaldo verificado',result.id);return send(201,result);}catch(error){if(error.status)throw error;console.error('No se pudo completar el respaldo.',error.code||'verification_failed');fail(503,'No se pudo completar el respaldo. Revisá el almacenamiento y la configuración del servidor.');}
      }
      fail(404,'Consulta de operación no encontrada.');
    }
    if (url.pathname.startsWith('/api/alerts/')) return handleAlerts({db,actor,url,method:req.method,b,send,fail,transaction,log});
    if (['/api/exposure/report','/api/exposure/access'].includes(url.pathname)) return await handleExposure({db,actor,url,method:req.method,send,fail,currentActor:()=>db.prepare('SELECT 1 FROM sessions WHERE token=? AND expires>?').get(digest(rawToken),Date.now())?all().find(u=>u.id===actor.id&&u.active):null});
    if(url.pathname==='/api/gb/innova/sync'&&req.method==='POST')return send(200,await innovaConnection.run(actor,()=>db.prepare('SELECT 1 FROM sessions WHERE token=? AND expires>?').get(digest(rawToken),Date.now())?all().find(u=>u.id===actor.id&&u.active):null));
    if(url.pathname==='/api/gb/telespazio/sync'&&req.method==='POST')return send(200,await telespazioConnection.run(actor,()=>db.prepare('SELECT 1 FROM sessions WHERE token=? AND expires>?').get(digest(rawToken),Date.now())?all().find(u=>u.id===actor.id&&u.active):null));
    if(url.pathname==='/api/gb/telespazio/import'&&req.method==='POST'){
      authorizeTelespazio(actor);if(typeof b.csv!=='string')fail(400,'Seleccioná una exportación CSV de Telespazio.');
      return send(201,importTelespazio({db,actor,sourceFile:Buffer.from(b.csv,'utf8'),capturedAt:b.captured_at}));
    }
    if(url.pathname.startsWith('/api/gb/telespazio/'))return handleTelespazio({db,actor,url,method:req.method,send,connection:telespazioConnection});
    if (url.pathname.startsWith('/api/gb/innova/')) return handleInnova({db,actor,url,method:req.method,send,fail,connection:innovaConnection});
    if (url.pathname.startsWith('/api/tracking/')) return await handleTracking({db,actor,users,url,method:req.method,b,send,fail,transaction,log,receiver:trackingReceiver,service:wialonClient,sync:trackingWorker,currentActor:()=>db.prepare('SELECT 1 FROM sessions WHERE token=? AND expires>?').get(digest(rawToken),Date.now())?all().find(u=>u.id===actor.id&&u.active):null});
    if (url.pathname.startsWith('/api/industry/')) return await handleIndustry({store:industryStore,actor,url,method:req.method,send,fail,res});
    if (url.pathname.startsWith('/api/satellite/')) return await handleSatellite({actor,url,method:req.method,send,fail,res});
    if (url.pathname.startsWith('/api/gb/')) return handleGb({db,actor,users,url,method:req.method,b,send,fail,transaction,log});
    if (url.pathname === '/api/logout' && req.method === 'POST') { if (rawToken) db.prepare('DELETE FROM sessions WHERE token=?').run(digest(rawToken)); res.setHeader('Set-Cookie',cookie('',0)); return send(200,{ok:true}); }
    if (url.pathname === '/api/dashboard' && req.method === 'GET') {
      const visible = users.filter(u => u.id === actor.id || canManage(actor,u,users));
      const apps = db.prepare('SELECT * FROM apps ORDER BY name').all().filter(a => actor.role === 'superadmin' || actor.apps.includes(a.id));
      const ids = new Set(visible.map(u => u.id));
      const privateGbActions=new Set(['Asignó un equipo a un controlador','Actualizó una SIM','Registró una SIM','Actualizó un dispositivo','Registró un dispositivo','Registró consumo de GB']);
      const privateTrackingActions=new Set(['Registró unidad de trackeo','Editó unidad de trackeo','Registró posición manual','Reactivó unidad de trackeo','Archivó unidad de trackeo','Registró dispositivo GPS','Editó dispositivo GPS','Vinculó cámara a dispositivo','Editó cámara vinculada','Configuró clave de recepción GPS','Asignó accesos de trackeo']);
      const audit = db.prepare('SELECT * FROM audit ORDER BY created_at DESC LIMIT 500').all().filter(a => actor.role === 'superadmin' || ids.has(a.actor_id)).slice(0,30).map(a=>!['superadmin','admin'].includes(actor.role)&&privateGbActions.has(a.action)?{...a,target:'Gestión de GB · Identidad reservada'}:!['superadmin','admin'].includes(actor.role)&&privateTrackingActions.has(a.action)?{...a,target:'Trackeo · Identidad reservada'}:a);
      return send(200,{user:actor,users:visible,apps,audit});
    }
    if (url.pathname === '/api/users' && req.method === 'POST') {
      details(b); const grant = {role:b.role,apps:b.apps,can_create:b.role === 'superadmin' || !!b.can_create};
      const error = validateGrant(actor,grant); if (error) fail(403,error);
      if (grant.apps.some(id => !db.prepare('SELECT id FROM apps WHERE id=?').get(id))) fail(400,'Una aplicación no existe.');
      if (users.some(u => u.email === b.email.trim().toLowerCase())) fail(409,'Ese correo ya está registrado.');
      const id = randomUUID();
      transaction(() => { db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?,1,?)').run(id,b.name.trim(),b.email.trim().toLowerCase(),hashPassword(b.password),b.role,b.role === 'superadmin' ? null : actor.id,Number(grant.can_create),new Date().toISOString()); for (const app of new Set(b.apps)) db.prepare('INSERT INTO grants VALUES (?,?)').run(id,app); log(actor,'Creó un usuario',b.name.trim()); });
      return send(201,{ok:true});
    }
    if (url.pathname === '/api/account/password' && req.method === 'POST') {
      if (!limit(`pwd:${actor.id}`, 10, 15 * 60000)) fail(429, 'Demasiados intentos. Esperá 15 minutos.');
      const cur = typeof b.currentPassword === 'string' ? b.currentPassword.slice(0, 129) : '';
      const nextPwd = typeof b.newPassword === 'string' ? b.newPassword : '';
      const row = db.prepare('SELECT password FROM users WHERE id=?').get(actor.id);
      if (!row || !verifyPassword(cur, row.password)) fail(401, 'La contraseña actual es incorrecta.');
      if (nextPwd.length < 8 || nextPwd.length > 128) fail(400, 'La nueva contraseña debe tener entre 8 y 128 caracteres.');
      const currentTokenHash = rawToken ? digest(rawToken) : '';
      transaction(() => {
        db.prepare('UPDATE users SET password=? WHERE id=?').run(hashPassword(nextPwd), actor.id);
        db.prepare('DELETE FROM sessions WHERE user_id=? AND token!=?').run(actor.id, currentTokenHash);
        log(actor, 'Cambió su contraseña', actor.name);
      });
      return send(200, { ok: true });
    }
    if (/^\/api\/users\/[^/]+$/.test(url.pathname) && req.method === 'PATCH') {
      const target = users.find(u => u.id === url.pathname.split('/').at(-1));
      if (!target || !canManage(actor,target,users)) fail(403,'No podés administrar este usuario.');
      if (b.active !== undefined && typeof b.active !== 'boolean') fail(400,'Estado inválido.');
      const nextName = b.name !== undefined ? (typeof b.name === 'string' ? b.name.trim() : '') : target.name;
      if (!nextName || nextName.length > 100) fail(400,'Ingresá un nombre de hasta 100 caracteres.');
      const nextEmail = b.email !== undefined ? (typeof b.email === 'string' ? b.email.trim().toLowerCase() : '') : target.email;
      if (!nextEmail || nextEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) fail(400,'Ingresá un correo válido.');
      if (nextEmail !== target.email && users.some(u => u.id !== target.id && u.email === nextEmail)) fail(409,'Ese correo ya está registrado.');
      const nextRole = b.role !== undefined ? b.role : target.role;
      if (nextRole !== target.role && actor.role !== 'superadmin' && roles.indexOf(nextRole) <= roles.indexOf(actor.role)) fail(403,'Solo podés asignar roles inferiores al tuyo.');
      const nextCanCreate = nextRole === 'superadmin' ? true : nextRole === 'usuario' ? (b.can_create === true ? true : false) : (b.can_create ?? target.can_create);
      const grant = {role:nextRole, apps:b.apps ?? target.apps, can_create:nextCanCreate};
      if (typeof grant.can_create !== 'boolean') fail(400,'Permiso inválido.');
      const error = validateGrant(actor,grant,false); if (error) fail(403,error);
      const resetPwd = typeof b.password === 'string' && b.password.length > 0 ? b.password : null;
      if (resetPwd !== null && (resetPwd.length < 8 || resetPwd.length > 128)) fail(400,'La nueva contraseña debe tener entre 8 y 128 caracteres.');
      if (b.active === true) {
        let parent = users.find(u => u.id === target.parent_id);
        while (parent) { if (!parent.active) fail(400,'Reactivá primero la cuenta superior de esta rama.'); parent = users.find(u => u.id === parent.parent_id); }
      }
      if (grant.apps.some(id => !db.prepare('SELECT id FROM apps WHERE id=?').get(id))) fail(400,'Una aplicación no existe.');
      const nextParentId = nextRole === 'superadmin' ? null : target.parent_id;
      transaction(() => {
        if (resetPwd !== null) {
          db.prepare('UPDATE users SET name=?,email=?,role=?,parent_id=?,active=?,can_create=?,password=? WHERE id=?').run(nextName,nextEmail,nextRole,nextParentId,Number(b.active ?? target.active),Number(grant.can_create),hashPassword(resetPwd),target.id);
        } else {
          db.prepare('UPDATE users SET name=?,email=?,role=?,parent_id=?,active=?,can_create=? WHERE id=?').run(nextName,nextEmail,nextRole,nextParentId,Number(b.active ?? target.active),Number(grant.can_create),target.id);
        }
        db.prepare('DELETE FROM grants WHERE user_id=?').run(target.id);
        for (const app of new Set(grant.apps)) db.prepare('INSERT INTO grants VALUES (?,?)').run(target.id,app);
        // Revocar permisos de una rama nunca deja permisos huérfanos en sus descendientes.
        const cascade = (parentId, allowedApps, disable) => { for (const child of users.filter(u => u.parent_id === parentId)) { const apps = child.apps.filter(id => allowedApps.includes(id)); for (const id of child.apps.filter(id => !apps.includes(id))) db.prepare('DELETE FROM grants WHERE user_id=? AND app_id=?').run(child.id,id); if (disable) db.prepare('UPDATE users SET active=0 WHERE id=?').run(child.id); if (!grant.can_create) db.prepare('UPDATE users SET can_create=0 WHERE id=?').run(child.id); db.prepare('DELETE FROM sessions WHERE user_id=?').run(child.id); cascade(child.id,apps,disable); } };
        const inheritedApps = nextRole === 'superadmin' ? db.prepare('SELECT id FROM apps').all().map(app => app.id) : grant.apps;
        cascade(target.id,inheritedApps,b.active === false); db.prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
        log(actor, resetPwd !== null ? 'Actualizó usuario y restableció contraseña' : 'Actualizó permisos y estado', nextName);
      });
      return send(200,{ok:true});
    }
    if (/^\/api\/users\/[^/]+$/.test(url.pathname) && req.method === 'DELETE') {
      if (actor.role !== 'superadmin') fail(403,'Solo el superadministrador puede eliminar usuarios.');
      const target = users.find(u => u.id === url.pathname.split('/').at(-1));
      if (!target || target.id === actor.id) fail(403,'No podés eliminar este usuario.');
      if (users.some(u => u.parent_id === target.id)) fail(409,'Este usuario tiene subusuarios a cargo. Reasigná o eliminá sus subusuarios primero, o desactivá la cuenta.');
      try {
        transaction(() => {
          db.prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
          db.prepare('DELETE FROM grants WHERE user_id=?').run(target.id);
          db.prepare('DELETE FROM tracking_unit_access WHERE user_id=?').run(target.id);
          db.prepare('UPDATE gb_devices SET controller_id=NULL WHERE controller_id=?').run(target.id);
          db.prepare('DELETE FROM users WHERE id=?').run(target.id);
          log(actor, 'Eliminó un usuario', `${target.name} (${target.email})`);
        });
      } catch (err) {
        if (/FOREIGN KEY/i.test(String(err?.message || ''))) {
          fail(409,'Este usuario tiene registros históricos asociados (equipos, consumos o alertas). Desactivalo en lugar de eliminarlo para conservar la trazabilidad.');
        }
        throw err;
      }
      return send(200,{ok:true});
    }
    if (url.pathname === '/api/apps' && req.method === 'POST') {
      if (actor.role !== 'superadmin') fail(403,'Solo el superadministrador puede registrar aplicaciones.');
      if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 80 || typeof b.description !== 'string' || b.description.length > 250) fail(400,'Revisá el nombre y la descripción.');
      let target; try { target = new URL(b.url); } catch { fail(400,'Ingresá una URL válida.'); }
      if (!['http:','https:'].includes(target.protocol) || target.username || target.password) fail(400,'La dirección debe ser HTTP o HTTPS, sin credenciales.');
      const id=randomUUID(); transaction(() => { db.prepare('INSERT INTO apps VALUES (?,?,?,?,?)').run(id,b.name.trim(),b.description.trim(),target.href,'teal'); log(actor,'Registró una aplicación',b.name.trim()); }); return send(201,{ok:true});
    }
    if (/^\/api\/apps\/[^/]+\/launch$/.test(url.pathname) && req.method === 'GET') {
      const id=url.pathname.split('/')[3]; const app=db.prepare('SELECT * FROM apps WHERE id=?').get(id);
      if (!app || (actor.role !== 'superadmin' && !actor.apps.includes(id))) fail(403,'No tenés acceso a esta aplicación.');
      log(actor,'Abrió una aplicación',app.name); return send(200,{url:app.url});
    }
    fail(404,'No encontrado.');
  } catch (e) { if (!e.status) console.error(e); send(e.status || 500, {error:e.status ? e.message : 'No se pudo completar la operación.'}); }
});
const host=process.env.HOST || '0.0.0.0';
let backupStartup=Promise.resolve();
server.listen(Number(process.env.PORT || 3100),host,() => {console.log(`AITUE disponible en http://${host}:${server.address().port}`);backupStartup=backupService.start();innovaConnection.start();telespazioConnection.start();trackingWorker.start();});
async function shutdown(){
  if(stopping)return;stopping=true;clearInterval(evaluationTimer);clearTimeout(trackingEvaluationTimer);
  const deadline=setTimeout(()=>process.exit(1),30000);deadline.unref();
  try{const innovaClosed=innovaConnection.stop(),telespazioClosed=telespazioConnection.stop(),trackingClosed=trackingWorker.stop();const httpClosed=new Promise(resolve=>server.close(resolve));await trackingReceiver.close();await httpClosed;await backupStartup;await backupService.stop();await innovaClosed;await telespazioClosed;await trackingClosed;db.close();clearTimeout(deadline);process.exit(0);}catch{process.exit(1);}
}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);

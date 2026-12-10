import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initializeStore,TRACKING_APP,importWialonUnits,Store} from '../tracking.store.mjs';
import {createTrackingWorker} from '../tracking-worker.mjs';

const actor={id:'root',role:'superadmin',active:true,apps:[]};
const position={lat:-45,lon:-68,speed:12,altitude:100,heading:90,recorded_at:'2026-10-30T10:00:00.000Z'};
const item={external_id:'123',name:'Unidad de prueba',imei:'001234567890123',position};
function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,active INTEGER,created_at TEXT);CREATE TABLE apps(id TEXT PRIMARY KEY,name TEXT,description TEXT,url TEXT,color TEXT);CREATE TABLE grants(user_id TEXT,app_id TEXT);INSERT INTO users VALUES('root','superadmin',1,'2026-01-01');`);
  initializeStore(db);return db;
}

test('Tracking store: migra una base anterior conservando posiciones e internos únicos',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);INSERT INTO users VALUES('root');CREATE TABLE apps(id TEXT PRIMARY KEY,name TEXT,description TEXT,url TEXT,color TEXT);
    CREATE TABLE tracking_units(id TEXT PRIMARY KEY,name TEXT NOT NULL,identifier TEXT NOT NULL UNIQUE,kind TEXT NOT NULL,notes TEXT NOT NULL DEFAULT '',active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE tracking_positions(id INTEGER PRIMARY KEY,unit_id TEXT NOT NULL REFERENCES tracking_units(id),lat REAL NOT NULL,lon REAL NOT NULL,source TEXT NOT NULL,recorded_at TEXT NOT NULL,actor_id TEXT NOT NULL REFERENCES users(id));
    INSERT INTO tracking_units VALUES('old','Unidad anterior','KIT-OLD','equipment','Nota',1,'2026-01-01','2026-01-01');INSERT INTO tracking_positions VALUES(1,'old',-45,-68,'manual','2026-01-01','root');`);
  initializeStore(db);initializeStore(db);
  assert.equal(db.prepare('SELECT internal_number FROM tracking_units').get().internal_number,'TRK-000001');
  assert.equal(db.prepare('SELECT count(*) n FROM tracking_positions').get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM tracking_sync_state WHERE provider='wialon'").get().n,1);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
});

test('Worker Wialon: programación persistida, idempotencia y errores con espera progresiva',async t=>{
  const db=fixture(t);let clock=Date.parse('2026-10-30T12:00:00Z'),calls=0,fail=false;const audit=[];
  const client={configured:()=>true,async units(){calls++;if(fail)throw Object.assign(Error('Conexión no disponible.'),{status:502});return [item];}};
  let worker=createTrackingWorker({db,client,now:()=>clock,log:(...entry)=>audit.push(entry)});
  await worker.tick();assert.equal(calls,1);assert.equal(audit[0][0].name,'Sistema · Wialon');
  const row=db.prepare('SELECT * FROM tracking_positions').get();assert.equal(row.lon,-68);assert.equal(row.speed,12);assert.equal(row.actor_id,'root');
  const success=worker.status().last_success_at;await worker.tick();assert.equal(calls,1);
  await worker.stop();worker=createTrackingWorker({db,client,now:()=>clock});await worker.tick();assert.equal(calls,1);
  clock+=300000;await worker.tick();assert.equal(calls,2);assert.equal(db.prepare('SELECT count(*) n FROM tracking_positions').get().n,1);
  fail=true;clock+=300000;await worker.tick();assert.equal(calls,3);assert.equal(worker.status().last_error,'Conexión no disponible.');
  assert.ok(worker.status().last_success_at>=success);clock+=300000;await worker.tick();assert.equal(calls,3);
  clock+=300000;fail=false;await worker.tick();assert.equal(calls,4);assert.equal(worker.status().last_error,null);
  await worker.stop();
});

test('Worker Wialon: exclusión entre consultas, espera mínima y permisos revalidados',async t=>{
  const db=fixture(t);let resolve,calls=0;const client={configured:()=>true,units(){calls++;return new Promise(r=>{resolve=r;});}};
  const worker=createTrackingWorker({db,client});
  await assert.rejects(worker.run({...actor,role:'usuario',apps:[TRACKING_APP]}),e=>e.status===403);assert.equal(calls,0);
  const pending=worker.run(actor,()=>null);
  await assert.rejects(worker.run(actor),e=>e.status===409);resolve([item]);await assert.rejects(pending,e=>e.status===403);
  assert.equal(db.prepare('SELECT count(*) n FROM tracking_units').get().n,0);
  await assert.rejects(worker.run(actor),e=>e.status===429);await worker.stop();
});

test('Worker Wialon: no consulta sin credenciales y no importa con autorización revocada',async t=>{
  const db=fixture(t);let calls=0;
  const worker=createTrackingWorker({db,client:{configured:()=>false,units(){calls++;}}});
  await worker.tick();assert.equal(worker.status().automatic,false);assert.equal(calls,0);
  await assert.rejects(worker.run(actor),e=>e.status===409);await worker.stop();
  db.exec('UPDATE users SET active=0');
  const enabled=createTrackingWorker({db,client:{configured:()=>true,units(){calls++;return [];}}});
  await enabled.tick();assert.equal(calls,0);assert.match(enabled.status().last_error,/administrador activo/);await enabled.stop();
});

test('Tracking store: revierte una importación incompleta sin perder la información anterior',t=>{
  const db=fixture(t);
  assert.throws(()=>importWialonUnits({db,actor,items:[item],log(){throw Error('Fallo de auditoría');}}));
  assert.equal(db.prepare('SELECT count(*) n FROM tracking_units').get().n,0);assert.equal(db.prepare('SELECT count(*) n FROM tracking_positions').get().n,0);
});

test('Wialon: conserva la ubicación manual reciente o simultánea y cuenta duplicados e historial',t=>{
  const db=fixture(t);importWialonUnits({db,actor,items:[item]});const unit=db.prepare('SELECT id FROM tracking_units').get().id;
  const sameTime='2026-10-30T12:00:00.000Z';db.prepare('INSERT INTO tracking_positions(unit_id,lat,lon,source,recorded_at,actor_id) VALUES(?,?,?,?,?,?)').run(unit,-46,-69,'manual',sameTime,'root');
  const incoming={...item,position:{...position,recorded_at:sameTime}};assert.equal(importWialonUnits({db,actor,items:[incoming]}).positions,1);
  let latest=Store.getUnits(db,{sql:'1=1',values:[]})[0];assert.equal(latest.source,'manual');assert.equal(latest.lat,-46);
  const old={...item,position:{...position,recorded_at:'2026-10-30T11:00:00.000Z'}};let stats=importWialonUnits({db,actor,items:[old]});assert.equal(stats.historical_positions,1);assert.equal(stats.positions,1);
  stats=importWialonUnits({db,actor,items:[old,old]});assert.equal(stats.duplicates,2);assert.equal(stats.positions,0);assert.equal(stats.created,0);
  latest=Store.getUnits(db,{sql:'1=1',values:[]})[0];assert.equal(latest.source,'manual');assert.equal(db.prepare('SELECT COUNT(*) n FROM tracking_units').get().n,1);assert.equal(db.prepare('SELECT COUNT(*) n FROM tracking_positions').get().n,4);
});

test('Worker Wialon: la sincronización manual respeta la espera progresiva y se recupera',async t=>{
  const db=fixture(t);let clock=Date.parse('2026-10-30T12:00:00Z'),fail=true,calls=0;
  const worker=createTrackingWorker({db,intervalMinutes:0,now:()=>clock,client:{configured:()=>true,async units(){calls++;if(fail)throw Object.assign(Error('API temporalmente no disponible'),{status:502});return [item];}}});
  await assert.rejects(worker.run(actor),e=>e.status===502);assert.equal(worker.status().failures,1);clock+=60000;await assert.rejects(worker.run(actor),e=>e.status===429);assert.equal(calls,1);
  clock+=60000;await assert.rejects(worker.run(actor),e=>e.status===502);assert.equal(worker.status().failures,2);clock+=120000;await assert.rejects(worker.run(actor),e=>e.status===429);assert.equal(calls,2);
  clock+=120000;fail=false;await worker.run(actor);assert.equal(calls,3);assert.equal(worker.status().failures,0);assert.equal(worker.status().retry_after_at,null);assert.equal(worker.status().last_error,null);await worker.stop();
});

test('Worker Wialon: la primera consulta se ejecuta aunque avance el reloj entre comprobaciones',async t=>{
  const db=fixture(t);let clock=Date.parse('2026-10-30T12:00:00Z'),calls=0;
  const worker=createTrackingWorker({db,now:()=>clock++,client:{configured:()=>true,async units(){calls++;return [item];}}});
  await worker.tick();assert.equal(calls,1);assert.ok(worker.status().last_success_at);await worker.stop();
});

test('Worker Wialon: notifica posiciones nuevas para alertas después de persistir',async t=>{
  const db=fixture(t);let clock=Date.parse('2026-10-30T12:00:00Z'),notifications=0;
  const worker=createTrackingWorker({db,now:()=>clock,client:{configured:()=>true,async units(){return [item];}},onPositions(){assert.equal(db.prepare('SELECT COUNT(*) n FROM tracking_positions').get().n,1);notifications++;}});
  await worker.run(actor);assert.equal(notifications,1);clock+=60000;await worker.run(actor);assert.equal(notifications,1);await worker.stop();
});

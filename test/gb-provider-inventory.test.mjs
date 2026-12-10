import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {initializeGb,handleGb} from '../gb.mjs';
import {initializeInnova,importInnova} from '../innova.mjs';
import {initializeTelespazio} from '../telespazio.mjs';
import {syncProviderInventory,syncAllProviderInventory,providerReadings} from '../gb-provider-inventory.mjs';
const stamp='2026-10-22T12:00:00Z';
const root={id:'root',name:'Root',role:'superadmin',active:true,apps:[]};
const controller={id:'controller',name:'Controlador',role:'controlador',active:true,apps:['aitue-gestion-gb']};
function fixture(t){const db=new DatabaseSync(':memory:');db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT,active INTEGER,created_at TEXT);CREATE TABLE apps(id TEXT PRIMARY KEY,name TEXT,description TEXT,url TEXT,color TEXT);CREATE TABLE audit(id TEXT PRIMARY KEY,actor_id TEXT,actor_name TEXT,action TEXT,target TEXT,created_at TEXT);INSERT INTO users VALUES('root','Root','superadmin',1,'2026-01-01'),('controller','Controlador','controlador',1,'2026-01-01');`);initializeGb(db);initializeInnova(db);initializeTelespazio(db);t.after(()=>db.close());return db;}
const innova=(kit='KITREAL1',line='SL-REAL-1',used=12.34)=>({line_number:line,name:'Nombre físico privado',kit,active:true,paused:false,static_limit_gb:100,static_unlimited:false,dynamic_limit_gb:null,dynamic_unlimited:true,additional_gb:null,used_gb:used});
const telespazio=(kit='KITREAL1',line='SL-TP-1',used=14.123456)=>({line_number:line,name:'Otro nombre privado',kit,service_status:'Active',device_status:'Online',allocated_gb:50,used_gb:used,customer:'Cliente',customer_number:'123',partner:'Partner',plan:'Plan',top_up:'Manual Top Up',terminal_id:'TERMINAL-PRIVADO',alerts:''});
function snapshot(db,provider,rows){const id=randomUUID(),payload={source:provider,retrieval:provider==='innova'?'innova_api':'browser_api',precision:'provider_decimal',rows};if(provider==='innova')db.prepare('INSERT INTO innova_snapshots VALUES(?,?,?,?,?,?,?,?)').run(id,id,'test.json',stamp,stamp,'root',JSON.stringify(payload),Buffer.from('test'));else db.prepare('INSERT INTO telespazio_snapshots VALUES(?,?,?,?,?,?,?)').run(id,id,stamp,stamp,'root',JSON.stringify(payload),Buffer.from('test'));db.prepare('UPDATE '+provider+'_sync_state SET snapshot_id=?,last_success_at=?').run(id,stamp);return id;}
function manual(db,id='manual',kit='KITREAL1',number='001'){db.prepare(`INSERT INTO gb_devices(id,kit,name,capacity,allocated,owner_id,active,created_at,satellite_enabled,satellite_allocated,sim_allocated,internal_number,controller_id) VALUES(?,?,?,100000,50000,'root',1,?,1,50000,0,?,'controller')`).run(id,kit,'Mi nombre conservado',stamp,number);}
const sync=(db,provider,id)=>syncProviderInventory({db,provider,snapshotId:id,checkedAt:stamp});
function dashboard(db,actor){return handleGb({db,actor,users:[root,controller],url:new URL('http://test/api/gb/dashboard'),method:'GET',b:{},send:(_,data)=>data,fail:(status,message)=>{throw Object.assign(Error(message),{status});}});}

test('Inventario unificado: vincula un KIT existente y conserva interno, asignación, SIM, planes y consumos',t=>{
  const db=fixture(t);manual(db);db.prepare("INSERT INTO gb_sims VALUES('sim','SIM-PRIVADA','Operador',20000,'root',?)").run(stamp);db.exec("UPDATE gb_devices SET sim_id='sim',sim_allocated=10000 WHERE id='manual'");
  db.prepare("INSERT INTO gb_usage(id,device_id,amount,date,note,actor_id,created_at,source) VALUES('usage','manual',1000,'2026-10-22','Nota privada','root',?,'satellite')").run(stamp);
  const before={...db.prepare('SELECT * FROM gb_devices').get()},id=snapshot(db,'innova',[innova()]);
  assert.equal(sync(db,'innova',id).created,0);assert.equal(sync(db,'innova',id).linked,0);
  assert.deepEqual({...db.prepare('SELECT * FROM gb_devices').get()},before);assert.equal(db.prepare('SELECT count(*) n FROM gb_usage').get().n,1);
  const device=dashboard(db,root).devices[0];assert.equal(device.provider_label,'Innova');assert.equal(device.provider_readings[0].used_gb,12.34);assert.equal(device.satellite.used,1);assert.equal(device.satellite.allocated,50);assert.equal(device.sim.allocated,10);
});
test('Inventario unificado: crea una sola identidad entre proveedores y mantiene el equipo si desaparece una línea',t=>{
  const db=fixture(t);const a=snapshot(db,'innova',[innova()]),b=snapshot(db,'telespazio',[telespazio()]);
  assert.equal(sync(db,'innova',a).created,1);assert.equal(sync(db,'telespazio',b).created,0);assert.equal(db.prepare('SELECT count(*) n FROM gb_devices').get().n,1);
  const device=dashboard(db,root).devices[0];assert.deepEqual(device.providers,['innova','telespazio']);assert.equal(device.provider_readings.length,2);assert.equal(device.controller_id,null);assert.equal(device.provider_imported,true);assert.equal(device.manual_gb_configured,false);
  db.prepare("UPDATE gb_devices SET internal_number='EQUIPO-77',name='Nombre propio',controller_id='controller',active=0 WHERE id=?").run(device.id);
  const next=snapshot(db,'innova',[innova('KITREAL2','SL-REAL-2',20)]);sync(db,'innova',next);
  const preserved=db.prepare('SELECT * FROM gb_devices WHERE id=?').get(device.id);assert.equal(preserved.internal_number,'EQUIPO-77');assert.equal(preserved.active,0);assert.equal(preserved.controller_id,'controller');assert.equal(preserved.name,'Nombre propio');assert.equal(providerReadings(db).get(device.id).find(r=>r.provider==='innova').present,false);
});
test('Inventario unificado: permisos por asignación y lecturas sin identidades reales para controladores',t=>{
  const db=fixture(t);const id=snapshot(db,'telespazio',[telespazio()]);sync(db,'telespazio',id);assert.equal(dashboard(db,controller).devices.length,0);
  db.exec("UPDATE gb_devices SET controller_id='controller'");const data=dashboard(db,controller);assert.equal(data.devices.length,1);assert.equal(data.devices[0].provider_label,'Telespazio');assert.equal(data.devices[0].provider_readings[0].used_gb,14.123456);
  const json=JSON.stringify(data);for(const hidden of ['KITREAL1','SL-TP-1','Otro nombre privado','TERMINAL-PRIVADO'])assert.ok(!json.includes(hidden),hidden);
  db.exec('UPDATE gb_devices SET controller_id=NULL');assert.equal(dashboard(db,controller).devices.length,0);
});
test('Inventario unificado: completa un KIT faltante y revierte ante coincidencias ambiguas',t=>{
  const db=fixture(t);const first=snapshot(db,'innova',[innova(null)]);sync(db,'innova',first);const initial=db.prepare('SELECT * FROM gb_devices').get();
  const second=snapshot(db,'innova',[innova()]);sync(db,'innova',second);const updated=db.prepare('SELECT * FROM gb_devices').get();assert.equal(updated.id,initial.id);assert.equal(updated.internal_number,initial.internal_number);assert.equal(updated.kit,'KITREAL1');
  const third=snapshot(db,'innova',[innova(null)]);sync(db,'innova',third);assert.equal(db.prepare('SELECT count(*) n FROM gb_devices').get().n,1);
  manual(db,'duplicate','kitreal1','OTRO-001');assert.throws(()=>sync(db,'innova',second),e=>e.status===409);assert.equal(db.prepare('SELECT present FROM gb_provider_devices').get().present,1);
  db.prepare('UPDATE innova_sync_state SET snapshot_id=?').run(second);assert.ok(syncAllProviderInventory(db).innova.error);assert.ok(db.prepare('SELECT last_error FROM innova_sync_state').get().last_error);
});
test('Inventario unificado: guarda el proveedor elegido y protege la identidad de un KIT vinculado',t=>{
  const db=fixture(t),body={kit:'KITMANUAL',name:'Equipo manual',provider:'telespazio',sim_id:'',satellite_enabled:true,capacity:0,satellite_allocated:0,sim_allocated:0,active:true};
  const call=(path,b,method='POST')=>handleGb({db,actor:root,users:[root,controller],url:new URL('http://test/api/gb/'+path),method,b,send:(status,data)=>({status,data}),fail:(status,message)=>{throw Object.assign(Error(message),{status});},transaction:fn=>{db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}},log:()=>{}});
  assert.equal(call('devices',body).status,201);assert.equal(dashboard(db,root).devices[0].provider_label,'Telespazio');assert.throws(()=>call('devices',{...body,kit:'KITOTRO',provider:'inventado'}),e=>e.status===400);
  const snapshotId=snapshot(db,'telespazio',[telespazio('KITMANUAL')]);sync(db,'telespazio',snapshotId);const device=db.prepare('SELECT id FROM gb_devices').get();assert.throws(()=>call('devices/'+device.id,{...body,kit:'KITCAMBIADO'},'PATCH'),e=>e.status===400);assert.equal(db.prepare('SELECT kit FROM gb_devices').get().kit,'KITMANUAL');
});
test('Inventario unificado: la importación y sus duplicados actualizan lecturas sin crear movimientos contables',t=>{
  const db=fixture(t);const row=innova(),input={schema_version:1,source:'innova',retrieval:'innova_api',period_label:'Mes actual informado por Innova',reported_count:1,reported_used_gb:row.used_gb,rows:[row]},args={db,actor:root,input,sourceFile:Buffer.from('test-source'),sourceName:'test.json',capturedAt:stamp};
  importInnova(args);importInnova({...args,capturedAt:'2026-10-22T12:05:00Z'});assert.equal(db.prepare('SELECT count(*) n FROM gb_devices').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM gb_usage').get().n,0);assert.equal(db.prepare('SELECT count(*) n FROM gb_cycles').get().n,0);assert.equal(db.prepare('SELECT checked_at FROM gb_provider_devices').get().checked_at,'2026-10-22T12:05:00Z');
  syncAllProviderInventory(db);assert.equal(db.prepare('SELECT count(*) n FROM gb_devices').get().n,1);
});

test('Dashboard: agrega consumos decimales de todos los proveedores sin alterar los saldos internos',t=>{
  const db=fixture(t);manual(db,'local','KITLOCAL','LOCAL-1');
  sync(db,'innova',snapshot(db,'innova',[innova('KITINNOVA')]));
  sync(db,'telespazio',snapshot(db,'telespazio',[telespazio('KITTELESPAZIO')]));
  const data=dashboard(db,root),s=data.provider_dashboard;
  assert.equal(s.devices,3);assert.equal(s.linked_devices,2);assert.equal(s.with_current_readings,2);
  assert.equal(s.without_current_readings,1);assert.equal(s.used_gb,26.463456);assert.equal(s.reported_devices,2);
  assert.equal(s.providers[0].used_gb,12.34);assert.equal(s.providers[1].used_gb,14.123456);
  assert.equal(s.providers[1].allocated_gb,50);assert.equal(s.providers[0].allocated_gb,null);
  assert.equal(s.top_devices[0].provider,'telespazio');assert.equal(data.totals.used,0);assert.equal(data.totals.allocated,50);
  assert.equal(db.prepare('SELECT count(*) n FROM gb_usage').get().n,0);
  const scoped=dashboard(db,controller).provider_dashboard;
  assert.equal(scoped.devices,1);assert.equal(scoped.linked_devices,0);assert.equal(scoped.used_gb,null);assert.deepEqual(scoped.top_devices,[]);
  db.exec("UPDATE gb_devices SET controller_id='controller' WHERE kit='KITTELESPAZIO'");
  const assigned=dashboard(db,controller).provider_dashboard;assert.equal(assigned.used_gb,14.123456);
  assert.ok(!JSON.stringify(assigned).includes('KITTELESPAZIO'));assert.ok(!JSON.stringify(assigned).includes('Otro nombre privado'));
});

test('Dashboard: distingue consumos desconocidos, lecturas ausentes y un consumo real de cero',t=>{
  const db=fixture(t);
  sync(db,'innova',snapshot(db,'innova',[innova('KITUNKNOWN','SL-UNKNOWN',null),innova('KITOLD','SL-OLD',70)]));
  sync(db,'innova',snapshot(db,'innova',[innova('KITUNKNOWN','SL-UNKNOWN',null)]));
  sync(db,'telespazio',snapshot(db,'telespazio',[telespazio('KITZERO','SL-ZERO',0)]));
  const s=dashboard(db,root).provider_dashboard;
  assert.equal(s.devices,3);assert.equal(s.without_current_readings,1);assert.equal(s.missing_consumption,1);
  assert.equal(s.used_gb,0);assert.equal(s.reported_devices,1);assert.equal(s.top_devices.length,1);
  assert.equal(s.providers[0].used_gb,null);assert.equal(s.providers[0].missing_consumption,1);assert.equal(s.providers[0].absent_readings,1);
  assert.equal(s.providers[1].used_gb,0);
});

test('Dashboard: no duplica el consumo de un KIT con dos lecturas de proveedor',t=>{
  const db=fixture(t);
  sync(db,'innova',snapshot(db,'innova',[innova()]));sync(db,'telespazio',snapshot(db,'telespazio',[telespazio()]));
  const s=dashboard(db,root).provider_dashboard;
  assert.equal(s.devices,1);assert.equal(s.with_current_readings,1);assert.equal(s.multiple_readings,1);
  assert.equal(s.used_gb,null);assert.equal(s.reported_devices,0);assert.deepEqual(s.top_devices,[]);
  assert.equal(s.providers[0].used_gb,12.34);assert.equal(s.providers[1].used_gb,14.123456);
  assert.deepEqual(s.inventory,{innova:0,telespazio:0,multiple:1,without:0});
});

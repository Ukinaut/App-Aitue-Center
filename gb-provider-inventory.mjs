import {randomUUID} from 'node:crypto';
export const PROVIDERS={manual:'Manual / Otro',innova:'Innova',telespazio:'Telespazio'};
const exists=(db,table)=>!!db.prepare('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?').get(table);
export function initializeProviderInventory(db){
  if(!exists(db,'gb_devices'))return false;
  const columns=db.prepare('PRAGMA table_info(gb_devices)').all().map(c=>c.name);
  if(!columns.includes('provider'))db.exec("ALTER TABLE gb_devices ADD COLUMN provider TEXT NOT NULL DEFAULT 'manual'");
  if(!columns.includes('provider_imported'))db.exec('ALTER TABLE gb_devices ADD COLUMN provider_imported INTEGER NOT NULL DEFAULT 0');
  db.exec(`CREATE TABLE IF NOT EXISTS gb_provider_devices(provider TEXT NOT NULL CHECK(provider IN ('innova','telespazio')),line_number TEXT NOT NULL,device_id TEXT NOT NULL REFERENCES gb_devices(id),snapshot_id TEXT NOT NULL,captured_at TEXT NOT NULL,checked_at TEXT NOT NULL,present INTEGER NOT NULL DEFAULT 1,payload_json TEXT NOT NULL,PRIMARY KEY(provider,line_number));CREATE INDEX IF NOT EXISTS gb_provider_devices_device ON gb_provider_devices(device_id);`);
  return true;
}
const canonical=value=>value.trim().toUpperCase();
function internalNumber(db){let n=1;while(db.prepare('SELECT 1 FROM gb_devices WHERE internal_number=? COLLATE NOCASE').get('GB-'+String(n).padStart(6,'0')))n++;return 'GB-'+String(n).padStart(6,'0');}
export function syncProviderInventory({db,provider,snapshotId,checkedAt,actor=null}){
  if(!['innova','telespazio'].includes(provider))throw Error('Proveedor inválido.');
  if(!initializeProviderInventory(db)||!exists(db,provider+'_snapshots'))return {skipped:true};
  const snapshot=db.prepare('SELECT id,captured_at,payload_json FROM '+provider+'_snapshots WHERE id=?').get(snapshotId);
  if(!snapshot)throw Error('Lectura de proveedor no encontrada.');
  const payload=JSON.parse(snapshot.payload_json),rows=payload.rows;
  if(!Array.isArray(rows)||!rows.length||rows.length>5000)throw Error('Inventario de proveedor no compatible.');
  const validOwner=id=>id?db.prepare("SELECT id FROM users WHERE id=? AND active=1 AND role IN ('superadmin','admin')").get(id):null;
  const owner=validOwner(actor?.id)||db.prepare("SELECT id FROM users WHERE active=1 AND role='superadmin' ORDER BY created_at,id LIMIT 1").get();
  if(!owner)throw Object.assign(Error('Se requiere una cuenta superadministradora activa para incorporar equipos.'),{status:409});
  let created=0,linked=0;const stamp=checkedAt||snapshot.captured_at;
  db.exec('BEGIN IMMEDIATE');
  try{
    db.prepare('UPDATE gb_provider_devices SET present=0 WHERE provider=?').run(provider);
    for(const row of rows){
      const key=canonical(row.kit||row.line_number),previous=db.prepare('SELECT p.*,d.kit FROM gb_provider_devices p JOIN gb_devices d ON d.id=p.device_id WHERE p.provider=? AND p.line_number=?').get(provider,row.line_number);
      const matches=db.prepare('SELECT id FROM gb_devices WHERE UPPER(TRIM(kit))=?').all(key);
      if(matches.length>1)throw Object.assign(Error('Hay kits duplicados en el inventario. Revisalos antes de sincronizar.'),{status:409});
      let deviceId=matches[0]?.id;if(!row.kit&&previous)deviceId=previous.device_id;
      // Una línea inicialmente sin KIT puede recibir su identidad completa sin perder el interno.
      if(!deviceId&&row.kit&&previous&&canonical(previous.kit)===canonical(row.line_number)){
        deviceId=previous.device_id;db.prepare('UPDATE gb_devices SET kit=? WHERE id=?').run(key,deviceId);
      }
      if(!deviceId){
        deviceId=randomUUID();const active=provider==='innova'?row.active:row.service_status==='Active'||row.service_status==='Ending';
        db.prepare(`INSERT INTO gb_devices(id,kit,name,sim_id,capacity,allocated,owner_id,active,created_at,satellite_enabled,satellite_allocated,sim_allocated,controller_id,internal_number,provider,provider_imported) VALUES(?,?,?,NULL,0,0,?,?,?,1,0,0,NULL,?,?,1)`).run(deviceId,key,(row.name||key).slice(0,100),owner.id,Number(active),stamp,internalNumber(db),provider);created++;
      }
      if(!previous||previous.device_id!==deviceId)linked++;
      db.prepare(`INSERT INTO gb_provider_devices(provider,line_number,device_id,snapshot_id,captured_at,checked_at,present,payload_json) VALUES(?,?,?,?,?,?,1,?) ON CONFLICT(provider,line_number) DO UPDATE SET device_id=excluded.device_id,snapshot_id=excluded.snapshot_id,captured_at=excluded.captured_at,checked_at=excluded.checked_at,present=1,payload_json=excluded.payload_json`).run(provider,row.line_number,deviceId,snapshot.id,snapshot.captured_at,stamp,JSON.stringify({precision:payload.precision||null,...row}));
    }
    if(created||linked)db.prepare('INSERT INTO audit VALUES(?,?,?,?,?,?)').run(randomUUID(),actor?.id||null,actor?.name||'Sistema · Inventario de proveedores','Unificó equipos de proveedor',`${PROVIDERS[provider]} · ${created} nuevos · ${linked} vínculos`,stamp);
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  return {created,linked,lines:rows.length};
}
export function syncAllProviderInventory(db){
  const result={};
  for(const provider of ['innova','telespazio']){
    if(!exists(db,provider+'_snapshots'))continue;
    const state=exists(db,provider+'_sync_state')?db.prepare('SELECT snapshot_id,last_success_at FROM '+provider+'_sync_state WHERE id=1').get():null;
    const latest=state?.snapshot_id?db.prepare('SELECT id FROM '+provider+'_snapshots WHERE id=?').get(state.snapshot_id):db.prepare('SELECT id FROM '+provider+'_snapshots ORDER BY imported_at DESC,rowid DESC LIMIT 1').get();
    if(latest){try{result[provider]=syncProviderInventory({db,provider,snapshotId:latest.id,checkedAt:state?.last_success_at||undefined});}catch(error){const message=error.status===409?error.message:'No se pudo actualizar el inventario de '+PROVIDERS[provider]+'.';result[provider]={error:message};if(exists(db,provider+'_sync_state'))db.prepare('UPDATE '+provider+'_sync_state SET last_error=? WHERE id=1').run(message);}}
  }
  return result;
}
export function providerReadings(db){
  const grouped=new Map();
  for(const row of db.prepare('SELECT * FROM gb_provider_devices ORDER BY provider,line_number').all()){
    const payload=JSON.parse(row.payload_json);const reading={provider:row.provider,provider_name:PROVIDERS[row.provider],present:!!row.present,captured_at:row.captured_at,checked_at:row.checked_at,
      used_gb:payload.used_gb,allocated_gb:row.provider==='telespazio'?payload.allocated_gb:null,
      static_limit_gb:row.provider==='innova'?payload.static_limit_gb:null,dynamic_limit_gb:row.provider==='innova'?payload.dynamic_limit_gb:null,dynamic_unlimited:row.provider==='innova'?payload.dynamic_unlimited:false,
      precision:payload.precision,service_status:row.provider==='innova'?(payload.active?'Activo':'Inactivo'):payload.service_status,
      line_number:row.line_number,kit:payload.kit};
    if(!grouped.has(row.device_id))grouped.set(row.device_id,[]);grouped.get(row.device_id).push(reading);
  }
  return grouped;
}

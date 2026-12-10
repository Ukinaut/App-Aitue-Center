import {syncProviderInventory} from './gb-provider-inventory.mjs';
import {createHash,randomUUID} from 'node:crypto';
const GB_APP='aitue-gestion-gb';
const SYSTEM_ACTOR=Object.freeze({id:null,name:'Sistema · Innova',active:true,role:'superadmin',apps:[]});
const invalid=message=>{throw Object.assign(Error(message),{status:400});};
export function initializeInnova(db){
  db.exec(`CREATE TABLE IF NOT EXISTS innova_snapshots(id TEXT PRIMARY KEY,file_sha256 TEXT NOT NULL UNIQUE,source_name TEXT NOT NULL,captured_at TEXT NOT NULL,imported_at TEXT NOT NULL,actor_id TEXT REFERENCES users(id),payload_json TEXT NOT NULL,source_file BLOB NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS innova_sync_state(id INTEGER PRIMARY KEY CHECK(id=1),last_attempt_at TEXT,last_success_at TEXT,last_error TEXT,snapshot_id TEXT REFERENCES innova_snapshots(id));INSERT OR IGNORE INTO innova_sync_state(id) VALUES(1);`);
  // Las tareas del servidor se atribuyen al sistema, sin crear cuentas de acceso.
  if(db.prepare('PRAGMA table_info(innova_snapshots)').all().find(c=>c.name==='actor_id').notnull){
    const foreignKeys=db.prepare('PRAGMA foreign_keys').get().foreign_keys;
    db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;');
    try{
      db.exec(`CREATE TABLE innova_snapshots_migration(id TEXT PRIMARY KEY,file_sha256 TEXT NOT NULL UNIQUE,source_name TEXT NOT NULL,captured_at TEXT NOT NULL,imported_at TEXT NOT NULL,actor_id TEXT REFERENCES users(id),payload_json TEXT NOT NULL,source_file BLOB NOT NULL);
        INSERT INTO innova_snapshots_migration SELECT * FROM innova_snapshots;
        DROP TABLE innova_snapshots; ALTER TABLE innova_snapshots_migration RENAME TO innova_snapshots;`);
      if(db.prepare('PRAGMA foreign_key_check').all().length)throw Error('No se pudo validar la migración de Innova.');
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}finally{db.exec('PRAGMA foreign_keys='+foreignKeys);}
  }
  const columns=db.prepare('PRAGMA table_info(innova_sync_state)').all().map(c=>c.name);
  if(!columns.includes('failures'))db.exec('ALTER TABLE innova_sync_state ADD COLUMN failures INTEGER NOT NULL DEFAULT 0');
}
export function validateInnova(input){
  if(input?.schema_version!==1||input.source!=='innova'||!['xlsx_export','innova_api'].includes(input.retrieval)||input.period_label!==(input.retrieval==='xlsx_export'?'Mes actual al exportar':'Mes actual informado por Innova')||!Array.isArray(input.rows)||!input.rows.length||input.rows.length>5000||input.reported_count!==input.rows.length)invalid('Datos de Innova incompletos o no compatibles.');
  const amount=n=>{if(n===null)return null;if(typeof n!=='number'||!Number.isFinite(n)||n<0||n>10000000||Math.abs(n*1000-Math.round(n*1000))>.00001)invalid('Cantidad de Innova inválida.');return n;};
  const bool=n=>{if(typeof n!=='boolean')invalid('Estado de Innova inválido.');return n;},seen=new Set();
  const rows=input.rows.map(r=>{
    if(typeof r.line_number!=='string'||!/^SL-[A-Z0-9-]{1,80}$/.test(r.line_number)||seen.has(r.line_number))invalid('Línea de Innova inválida o repetida.');seen.add(r.line_number);
    if(typeof r.name!=='string'||!r.name.trim()||r.name.length>300||r.kit!==null&&(typeof r.kit!=='string'||!/^KIT[A-Z0-9]{1,80}$/.test(r.kit)))invalid('Identidad de Innova inválida.');
    const row={line_number:r.line_number,name:r.name.trim(),kit:r.kit,active:bool(r.active),paused:bool(r.paused),static_limit_gb:amount(r.static_limit_gb),static_unlimited:bool(r.static_unlimited),dynamic_limit_gb:amount(r.dynamic_limit_gb),dynamic_unlimited:bool(r.dynamic_unlimited),additional_gb:amount(r.additional_gb),used_gb:amount(r.used_gb)};
    if(row.static_unlimited&&row.static_limit_gb!==null||row.dynamic_unlimited&&row.dynamic_limit_gb!==null)invalid('Límite de Innova contradictorio.');return row;
  });
  const reported=amount(input.reported_used_gb);if(reported===null)invalid('Falta el total reportado por Innova.');
  const known=rows.filter(r=>r.used_gb!==null),sum=known.reduce((n,r)=>n+Math.round(r.used_gb*1000),0);
  if(sum>Math.round(reported*1000))invalid('El consumo conocido supera el total de la exportación.');
  if(known.length===rows.length&&Math.round(reported*1000)!==sum)invalid('Los consumos por línea no coinciden con el total de la exportación.');
  return {schema_version:1,source:'innova',retrieval:input.retrieval,total_origin:input.retrieval==='xlsx_export'?'export_summary':'sum_available_lines',period_label:input.period_label,reported_count:rows.length,reported_used_gb:reported,known_used_gb:sum/1000,missing_usage:rows.length-known.length,rows};
}
export function importInnova({db,actor,input,sourceFile,sourceName,capturedAt,now=Date.now()}){
  if(!actor?.active||!['admin','superadmin'].includes(actor.role)||actor.role!=='superadmin'&&!actor.apps.includes(GB_APP))throw Object.assign(Error('La cuenta debe ser administradora activa con acceso a Gestión de GB.'),{status:403});
  const payload=validateInnova(input);
  if(!Buffer.isBuffer(sourceFile)||sourceFile.length<1||sourceFile.length>5*1024*1024||typeof sourceName!=='string'||!sourceName.length||sourceName.length>200||!Number.isFinite(Date.parse(capturedAt))||Date.parse(capturedAt)>now+300000)invalid('Archivo o fecha de origen inválidos.');
  const hash=createHash('sha256').update(sourceFile).digest('hex'),existing=db.prepare('SELECT id FROM innova_snapshots WHERE file_sha256=?').get(hash);
  if(existing){syncProviderInventory({db,provider:'innova',snapshotId:existing.id,checkedAt:capturedAt,actor});return {id:existing.id,duplicate:true,lines:payload.rows.length};}
  const id=randomUUID(),stamp=new Date(now).toISOString();
  db.exec('BEGIN IMMEDIATE');try{
    db.prepare('INSERT INTO innova_snapshots(id,file_sha256,source_name,captured_at,imported_at,actor_id,payload_json,source_file) VALUES (?,?,?,?,?,?,?,?)').run(id,hash,sourceName,new Date(capturedAt).toISOString(),stamp,actor.id,JSON.stringify(payload),sourceFile);
    db.prepare('INSERT INTO audit VALUES (?,?,?,?,?,?)').run(randomUUID(),actor.id,actor.name,payload.retrieval==='innova_api'?(actor===SYSTEM_ACTOR?'Sincronizó Innova automáticamente':'Sincronizó consumos de Innova'):'Importó exportación de Innova (herramienta local)',payload.rows.length+' líneas · '+id,stamp);db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  syncProviderInventory({db,provider:'innova',snapshotId:id,checkedAt:capturedAt,actor});
  return {id,duplicate:false,lines:payload.rows.length,reported_used_gb:payload.reported_used_gb,missing_usage:payload.missing_usage};
}
export function handleInnova({db,actor,url,method,send,fail,connection={configured:()=>false}}){
  if(actor.role!=='superadmin'&&(!['admin'].includes(actor.role)||!actor.apps.includes(GB_APP)))fail(403,'Solo administradores con acceso a Gestión de GB pueden consultar Innova.');
  if(method!=='GET')fail(405,'La conexión actual de Innova permite consultar exportaciones importadas.');
  const route=url.pathname.slice('/api/gb/innova/'.length);
  if(route==='snapshots'){
    const rows=db.prepare('SELECT s.id,s.source_name,s.captured_at,s.imported_at,COALESCE(a.name,\'Sistema · Innova\') actor_name,json_extract(s.payload_json,\'$.reported_count\') lines,json_extract(s.payload_json,\'$.retrieval\') retrieval FROM innova_snapshots s LEFT JOIN users a ON a.id=s.actor_id ORDER BY s.imported_at DESC,s.rowid DESC').all();return send(200,{connection:{configured:connection.configured(),...connection.status?.(),...db.prepare('SELECT last_attempt_at,last_success_at,last_error,snapshot_id FROM innova_sync_state WHERE id=1').get()},snapshots:rows});
  }
  const match=route.match(/^snapshots\/([a-f0-9-]{36})$/i);
  if(match){const row=db.prepare('SELECT s.id,s.file_sha256,s.source_name,s.captured_at,s.imported_at,s.payload_json,COALESCE(a.name,\'Sistema · Innova\') actor_name FROM innova_snapshots s LEFT JOIN users a ON a.id=s.actor_id WHERE s.id=?').get(match[1]);if(!row)fail(404,'Importación no encontrada.');const {payload_json,...metadata}=row;return send(200,{...metadata,...JSON.parse(payload_json)});}
  fail(404,'Consulta de Innova no encontrada.');
}
export function createInnovaSync({db,client,now=Date.now,intervalMinutes=5,setTimer=setInterval,clearTimer=clearInterval}){
  if(!Number.isFinite(intervalMinutes)||intervalMinutes!==0&&(intervalMinutes<1||intervalMinutes>1440))throw Error('INNOVA_SYNC_INTERVAL_MINUTES debe ser 0 o estar entre 1 y 1440.');
  let running=false,timer=null,stopped=false,flight=null;
  const intervalMs=intervalMinutes*60000;
  const state=()=>db.prepare('SELECT last_attempt_at,failures FROM innova_sync_state WHERE id=1').get();
  const dueAt=()=>{const prior=state();return prior.last_attempt_at?Date.parse(prior.last_attempt_at)+Math.max(60000,Math.min(Math.max(intervalMs,3600000),intervalMs*2**Math.min(prior.failures,10))):now();};
  const status=()=>({automatic:!!intervalMs&&client.configured(),interval_minutes:intervalMinutes,running,next_attempt_at:intervalMs&&client.configured()?new Date(dueAt()).toISOString():null});
  const authorize=actor=>{if(!actor?.active||!['admin','superadmin'].includes(actor.role)||actor.role!=='superadmin'&&!actor.apps.includes(GB_APP))throw Object.assign(Error('Solo administradores con acceso a Gestión de GB pueden sincronizar Innova.'),{status:403});};
  async function run(actor,currentActor=()=>actor){
    authorize(actor);if(!client.configured())throw Object.assign(Error('Falta configurar el acceso a Innova en el servidor.'),{status:503});
    if(running)throw Object.assign(Error('Hay una sincronización de Innova en curso.'),{status:409});
    const prior=db.prepare('SELECT last_attempt_at FROM innova_sync_state WHERE id=1').get();if(prior.last_attempt_at&&now()-Date.parse(prior.last_attempt_at)<60000)throw Object.assign(Error('Esperá un minuto entre consultas a Innova.'),{status:429});
    running=true;db.prepare('UPDATE innova_sync_state SET last_attempt_at=? WHERE id=1').run(new Date(now()).toISOString());
    try{const payload=validateInnova(await client.consumption());actor=currentActor();authorize(actor);const capturedAt=new Date(now()).toISOString(),sourceFile=Buffer.from(JSON.stringify(payload));
      const result=importInnova({db,actor,input:payload,sourceFile,sourceName:'innova-api.json',capturedAt,now:now()});db.prepare('UPDATE innova_sync_state SET last_success_at=?,last_error=NULL,failures=0,snapshot_id=? WHERE id=1').run(capturedAt,result.id);return {...result,checked_at:capturedAt};
    }catch(e){const message=[400,401,403,502,503].includes(e.status)?e.message:'No se pudo sincronizar Innova.';db.prepare('UPDATE innova_sync_state SET last_error=?,failures=failures+1 WHERE id=1').run(message);throw Object.assign(Error(message),{status:e.status===401?502:e.status||503});}finally{running=false;}
  }
  function tick(){
    if(stopped||!intervalMs||!client.configured()||running||now()<dueAt())return Promise.resolve();
    flight=run(SYSTEM_ACTOR).catch(()=>{}).finally(()=>{flight=null;});return flight;
  }
  return {configured:client.configured,status,run,tick,start(){
    if(timer!==null||stopped)return;
    if(intervalMs&&client.configured()){timer=setTimer(()=>{void tick();},15000);timer?.unref?.();void tick();}
  },async stop(){stopped=true;if(timer!==null)clearTimer(timer);timer=null;await flight;}};
}

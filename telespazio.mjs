import {syncProviderInventory} from './gb-provider-inventory.mjs';
import {createHash,randomUUID} from 'node:crypto';
const SYSTEM_ACTOR=Object.freeze({id:null,name:'Sistema · Telespazio',role:'superadmin',active:true,apps:[]});
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
export function authorizeTelespazio(actor){if(!actor?.active||!['superadmin','admin'].includes(actor.role)||actor.role!=='superadmin'&&!actor.apps?.includes('aitue-gestion-gb'))fail(403,'Solo administradores con acceso a Gestión de GB pueden consultar Telespazio.');}
export function initializeTelespazio(db){db.exec(`CREATE TABLE IF NOT EXISTS telespazio_snapshots(id TEXT PRIMARY KEY,sha256 TEXT UNIQUE NOT NULL,captured_at TEXT NOT NULL,imported_at TEXT NOT NULL,actor_id TEXT REFERENCES users(id),payload_json TEXT NOT NULL,source_file BLOB NOT NULL);CREATE TABLE IF NOT EXISTS telespazio_sync_state(id INTEGER PRIMARY KEY CHECK(id=1),last_attempt_at TEXT,last_success_at TEXT,last_error TEXT,snapshot_id TEXT REFERENCES telespazio_snapshots(id),failures INTEGER NOT NULL DEFAULT 0);INSERT OR IGNORE INTO telespazio_sync_state(id) VALUES(1);`);}
const headers=['Service Nickname','Service Line Number','Service Line Status','Partner Name','Customer Name','Customer Account Number','Service Plan','Service Allocation GB','Consumption GB','Usage (Used / Limit)','Top Up','User Terminal','User Terminal ID','Device Status','Active Alerts'];
export function readTelespazioCsv(source){
  if(!Buffer.isBuffer(source)||!source.length||source.length>5*1024*1024)fail(400,'Exportación de Telespazio demasiado grande o vacía.');
  let text;try{text=new TextDecoder('utf-8',{fatal:true}).decode(source).replace(/^\uFEFF/,'');}catch{fail(400,'El CSV debe usar codificación UTF-8.');}const records=[];
  let row=[],value='',quoted=false,closed=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];if(quoted){if(c==='"'){if(text[i+1]==='"'){value+='"';i++;}else{quoted=false;closed=true;}}else value+=c;continue;}
    if(c==='"'){if(value||closed)fail(400,'CSV de Telespazio inválido.');quoted=true;}
    else if(c===','||c==='\n'||c==='\r'){row.push(value);value='';closed=false;if(c!==','){if(c==='\r'&&text[i+1]==='\n')i++;if(row.some(v=>v!==''))records.push(row);row=[];if(records.length>5001)fail(400,'Demasiados kits en la exportación.');}}
    else{if(closed)fail(400,'CSV de Telespazio inválido.');value+=c;}
  }
  if(quoted)fail(400,'CSV de Telespazio incompleto.');if(value||row.length){row.push(value);records.push(row);}
  if(JSON.stringify(records.shift())!==JSON.stringify(headers)||!records.length)fail(400,'Las columnas no corresponden a Service Summary de Telespazio.');
  const amount=v=>{if(v==='')return null;if(!/^\d+(?:\.\d{1,6})?$/.test(v)||Number(v)>1e7)fail(400,'Cantidad inválida en Telespazio.');return Number(v);};
  const rows=records.map(r=>{if(r.length!==headers.length)fail(400,'Fila incompleta en Telespazio.');return {name:r[0],line_number:r[1],service_status:r[2],partner:r[3],customer:r[4],customer_number:r[5],plan:r[6],allocated_gb:amount(r[7]),used_gb:amount(r[8]),top_up:r[10],kit:r[11],terminal_id:r[12],device_status:r[13],alerts:r[14]};});
  return validateTelespazio({source:'telespazio',retrieval:'csv_export',precision:'whole_gb_truncated',rows});
}
export function validateTelespazio(input){
  if(input?.source!=='telespazio'||!['csv_export','browser_api'].includes(input.retrieval)||input.precision!==(input.retrieval==='csv_export'?'whole_gb_truncated':'provider_decimal')||!Array.isArray(input.rows)||!input.rows.length||input.rows.length>5000)fail(400,'Datos de Telespazio no compatibles.');
  const seen=new Set();const rows=input.rows.map(row=>{
    const result={};for(const key of ['name','line_number','service_status','partner','customer','customer_number','plan','top_up','kit','terminal_id','device_status','alerts']){if(typeof row[key]!=='string'||row[key].length>(key==='alerts'?4000:300))fail(400,'Campo de Telespazio inválido.');result[key]=row[key];}
    if(!/^SL-[A-Z0-9-]{1,80}$/.test(result.line_number)||seen.has(result.line_number)||result.kit&&!/^KIT[A-Z0-9]{1,80}$/.test(result.kit))fail(400,'Línea o kit inválidos o duplicados.');seen.add(result.line_number);
    for(const key of ['allocated_gb','used_gb']){const n=row[key];if(n!==null&&(typeof n!=='number'||!Number.isFinite(n)||n<0||n>1e7||input.retrieval==='csv_export'&&!Number.isInteger(n)||Math.abs(n*1e6-Math.round(n*1e6))>.001))fail(400,'La exportación debe informar GB enteros.');result[key]=n;}
    return result;
  });return {schema_version:1,source:'telespazio',retrieval:input.retrieval,precision:input.precision,period_label:input.retrieval==='csv_export'?'Período mostrado por Telespazio al exportar':'Período informado por Telespazio',rows};
}
export function importTelespazio({db,actor,sourceFile,input,capturedAt,now=Date.now()}){
  authorizeTelespazio(actor);const payload=input?validateTelespazio(input):readTelespazioCsv(sourceFile);
  if(input)sourceFile=Buffer.from(JSON.stringify(payload));
  if(!Number.isFinite(Date.parse(capturedAt))||Date.parse(capturedAt)>now+300000)fail(400,'Fecha de exportación inválida.');
  const hash=createHash('sha256').update(sourceFile).digest('hex'),prior=db.prepare('SELECT id FROM telespazio_snapshots WHERE sha256=?').get(hash);if(prior){syncProviderInventory({db,provider:'telespazio',snapshotId:prior.id,checkedAt:capturedAt,actor});return {id:prior.id,duplicate:true,lines:payload.rows.length};}
  const id=randomUUID(),stamp=new Date(now).toISOString();db.exec('BEGIN IMMEDIATE');try{
    db.prepare('INSERT INTO telespazio_snapshots VALUES(?,?,?,?,?,?,?)').run(id,hash,new Date(capturedAt).toISOString(),stamp,actor.id,JSON.stringify(payload),sourceFile);
    db.prepare('INSERT INTO audit VALUES(?,?,?,?,?,?)').run(randomUUID(),actor.id,actor.name,payload.retrieval==='browser_api'?(actor===SYSTEM_ACTOR?'Sincronizó Telespazio automáticamente':'Sincronizó kits de Telespazio'):'Importó kits de Telespazio',payload.rows.length+' kits · '+id,stamp);db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}syncProviderInventory({db,provider:'telespazio',snapshotId:id,checkedAt:capturedAt,actor});return {id,duplicate:false,lines:payload.rows.length};
}
export function handleTelespazio({db,actor,url,method,send,connection={configured:()=>false,status:()=>({automatic:false})}}){
  authorizeTelespazio(actor);if(method!=='GET')fail(405,'Telespazio permite consultar las exportaciones importadas.');
  if(url.pathname==='/api/gb/telespazio/snapshots')return send(200,{connection:{configured:connection.configured(),...connection.status?.(),...db.prepare('SELECT last_attempt_at,last_success_at,last_error,snapshot_id FROM telespazio_sync_state').get()},snapshots:db.prepare('SELECT id,captured_at,imported_at,json_array_length(payload_json,\'$.rows\') lines,json_extract(payload_json,\'$.retrieval\') retrieval FROM telespazio_snapshots ORDER BY imported_at DESC,rowid DESC').all()});
  if(url.pathname==='/api/gb/telespazio/kits'){
    const state=db.prepare('SELECT snapshot_id,last_success_at FROM telespazio_sync_state WHERE id=1').get();
    const row=state.snapshot_id?db.prepare('SELECT id,captured_at,imported_at,payload_json FROM telespazio_snapshots WHERE id=?').get(state.snapshot_id):db.prepare('SELECT id,captured_at,imported_at,payload_json FROM telespazio_snapshots ORDER BY imported_at DESC,rowid DESC LIMIT 1').get();
    if(!row)fail(404,'Todavía no hay kits de Telespazio guardados.');const {payload_json,...metadata}=row;
    return send(200,{...metadata,...JSON.parse(payload_json),last_checked_at:state.last_success_at,live:false});
  }
  const match=url.pathname.match(/^\/api\/gb\/telespazio\/snapshots\/([a-f0-9-]{36})$/i);
  if(match){const snapshot=db.prepare('SELECT id,sha256,captured_at,imported_at,payload_json FROM telespazio_snapshots WHERE id=?').get(match[1]);if(!snapshot)fail(404,'Exportación de Telespazio no encontrada.');const {payload_json,...metadata}=snapshot;return send(200,{...metadata,...JSON.parse(payload_json)});}
  fail(404,'Consulta de Telespazio no encontrada.');
}

export function createTelespazioSync({db,client,now=Date.now,intervalMinutes=5,setTimer=setInterval,clearTimer=clearInterval}){
  if(!Number.isFinite(intervalMinutes)||intervalMinutes!==0&&(intervalMinutes<1||intervalMinutes>1440))throw Error('TELESPAZIO_SYNC_INTERVAL_MINUTES debe ser 0 o estar entre 1 y 1440.');
  let running=false,timer=null,stopped=false,flight=null;
  const intervalMs=intervalMinutes*60000;
  const state=()=>db.prepare('SELECT last_attempt_at,failures FROM telespazio_sync_state WHERE id=1').get();
  const dueAt=()=>{const prior=state();return prior.last_attempt_at?Date.parse(prior.last_attempt_at)+Math.max(60000,Math.min(Math.max(intervalMs,3600000),intervalMs*2**Math.min(prior.failures,10))):now();};
  const status=()=>({automatic:!!intervalMs&&client.configured(),interval_minutes:intervalMinutes,running,next_attempt_at:intervalMs&&client.configured()?new Date(dueAt()).toISOString():null});
  const authorize=actor=>{if(!actor?.active||!['admin','superadmin'].includes(actor.role)||actor.role!=='superadmin'&&!actor.apps.includes('aitue-gestion-gb'))throw Object.assign(Error('Solo administradores con acceso a Gestión de GB pueden sincronizar Telespazio.'),{status:403});};
  async function run(actor,currentActor=()=>actor){
    authorize(actor);if(!client.configured())throw Object.assign(Error('Falta configurar el acceso a Telespazio en el servidor.'),{status:503});
    if(running)throw Object.assign(Error('Hay una sincronización de Telespazio en curso.'),{status:409});
    const prior=db.prepare('SELECT last_attempt_at FROM telespazio_sync_state WHERE id=1').get();if(prior.last_attempt_at&&now()-Date.parse(prior.last_attempt_at)<60000)throw Object.assign(Error('Esperá un minuto entre consultas a Telespazio.'),{status:429});
    running=true;db.prepare('UPDATE telespazio_sync_state SET last_attempt_at=? WHERE id=1').run(new Date(now()).toISOString());
    try{const payload=validateTelespazio(await client.consumption());actor=currentActor();authorize(actor);const capturedAt=new Date(now()).toISOString(),sourceFile=Buffer.from(JSON.stringify(payload));
      const result=importTelespazio({db,actor,input:payload,sourceFile,capturedAt,now:now()});db.prepare('UPDATE telespazio_sync_state SET last_success_at=?,last_error=NULL,failures=0,snapshot_id=? WHERE id=1').run(capturedAt,result.id);return {...result,checked_at:capturedAt};
    }catch(e){const message=[400,401,403,502,503].includes(e.status)?e.message:'No se pudo sincronizar Telespazio.';db.prepare('UPDATE telespazio_sync_state SET last_error=?,failures=failures+1 WHERE id=1').run(message);throw Object.assign(Error(message),{status:e.status===401?502:e.status||503});}finally{running=false;}
  }
  function tick(){
    if(stopped||!intervalMs||!client.configured()||running||now()<dueAt())return Promise.resolve();
    flight=run(SYSTEM_ACTOR).catch(()=>{}).finally(()=>{flight=null;});return flight;
  }
  return {configured:client.configured,status,run,tick,start(){
    if(timer!==null||stopped)return;
    if(intervalMs&&client.configured()){timer=setTimer(()=>{void tick();},15000);timer?.unref?.();void tick();}
  },async stop(){stopped=true;if(timer!==null)clearTimer(timer);timer=null;client.close?.();await flight;}};
}

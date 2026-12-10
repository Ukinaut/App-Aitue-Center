import {randomUUID,randomBytes,createHash,timingSafeEqual} from 'node:crypto';
const APP='aitue-trackeo-video';
const bad=(status,message)=>{throw Object.assign(Error(message),{status});};
export function initializeVideoStore(db){
  db.exec(`CREATE TABLE IF NOT EXISTS tracking_recordings(id TEXT PRIMARY KEY,camera_id TEXT NOT NULL REFERENCES tracking_cameras(id),unit_id TEXT NOT NULL REFERENCES tracking_units(id),start_at TEXT NOT NULL,end_at TEXT NOT NULL,format TEXT NOT NULL,url TEXT NOT NULL,private_identifiers TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,actor_id TEXT NOT NULL REFERENCES users(id),UNIQUE(camera_id,unit_id,start_at,end_at,url));
    CREATE INDEX IF NOT EXISTS tracking_recordings_time ON tracking_recordings(camera_id,unit_id,start_at,end_at);
    CREATE TABLE IF NOT EXISTS tracking_camera_event_keys(camera_id TEXT PRIMARY KEY REFERENCES tracking_cameras(id),token_hash TEXT NOT NULL,actor_id TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tracking_camera_events(id INTEGER PRIMARY KEY,camera_id TEXT NOT NULL REFERENCES tracking_cameras(id),unit_id TEXT NOT NULL REFERENCES tracking_units(id),external_id TEXT NOT NULL,type TEXT NOT NULL,occurred_at TEXT NOT NULL,received_at TEXT NOT NULL,UNIQUE(camera_id,external_id));
    CREATE INDEX IF NOT EXISTS tracking_camera_events_time ON tracking_camera_events(camera_id,unit_id,occurred_at DESC,id DESC);`);
}
export function videoTimestamp(value){
  if(typeof value!=='string'||value.length>40||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)||!Number.isFinite(Date.parse(value)))bad(400,'Ingresá una fecha y hora ISO con zona horaria.');
  const y=Number(value.slice(0,4)),m=Number(value.slice(5,7)),d=Number(value.slice(8,10)),calendar=new Date(0);calendar.setUTCFullYear(y,m-1,d);if(calendar.getUTCFullYear()!==y||calendar.getUTCMonth()!==m-1||calendar.getUTCDate()!==d||Number(value.slice(11,13))>23||Number(value.slice(14,16))>59||Number(value.slice(17,19))>59)bad(400,'Fecha u hora de video inválida.');
  return new Date(value).toISOString();
}
export function videoUrl(value,format){
  if(typeof value!=='string'||!value||value.length>2048)bad(400,'Ingresá la URL de la grabación.');
  let url;try{url=new URL(value);}catch{bad(400,'URL de video inválida.');}
  if(!['hls','mp4'].includes(format)||!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash)bad(400,'La grabación necesita HLS VOD o MP4 por HTTP/HTTPS, sin credenciales incrustadas.');
  return url.href;
}
export function motionForUnits(db,ids,now=Date.now()){
  const allowed=new Set(ids),units=new Map(),cameras=new Map();
  const rows=db.prepare(`SELECT camera_id,unit_id,type,occurred_at FROM (SELECT e.*,ROW_NUMBER() OVER(PARTITION BY e.camera_id ORDER BY e.occurred_at DESC,e.id DESC) n FROM tracking_camera_events e JOIN tracking_cameras c ON c.id=e.camera_id JOIN tracking_devices d ON d.id=c.device_id AND d.unit_id=e.unit_id JOIN tracking_units u ON u.id=d.unit_id AND u.active=1 WHERE e.occurred_at<=?) WHERE n=1`).all(new Date(now).toISOString());
  for(const e of rows){if(!allowed.has(e.unit_id))continue;const motion={active:e.type==='motion_start'&&now-Date.parse(e.occurred_at)<300000,last_event_at:e.occurred_at,type:e.type};cameras.set(e.camera_id,motion);const prior=units.get(e.unit_id);if(!prior||motion.active&&!prior.active||motion.active===prior.active&&motion.last_event_at>prior.last_event_at)units.set(e.unit_id,motion);}
  return {units,cameras};
}
const cameraRow=(db,id)=>db.prepare('SELECT c.*,d.unit_id,d.imei,d.psn,d.external_id,u.identifier,u.active unit_active FROM tracking_cameras c JOIN tracking_devices d ON d.id=c.device_id LEFT JOIN tracking_units u ON u.id=d.unit_id WHERE c.id=?').get(id);
export function handleVideo({db,actor,manager,route,url,method,b,send,fail,visible,transaction,log,unitIds,now=Date.now()}){
  const empty={active:false,last_event_at:null,type:null};
  const recordingStatus=route.match(/^recordings\/([a-z0-9-]+)\/status$/i);
  if(recordingStatus&&method==='PATCH'){
    if(!manager)fail(403,'Solo los administradores gestionan grabaciones.');
    const r=db.prepare('SELECT id FROM tracking_recordings WHERE id=?').get(recordingStatus[1]);if(!r)fail(404,'Grabación no encontrada.');if(typeof b.active!=='boolean')fail(400,'Estado de grabación inválido.');
    transaction(()=>{db.prepare('UPDATE tracking_recordings SET active=? WHERE id=?').run(Number(b.active),r.id);log(actor,b.active?'Activó referencia de grabación':'Desactivó referencia de grabación',r.id);});return send(200,{ok:true});
  }
  if(route==='video-status'&&method==='GET'){
    const ids=unitIds(),motion=motionForUnits(db,ids,now),allowed=new Set(ids),cameras=db.prepare('SELECT c.id,d.unit_id FROM tracking_cameras c JOIN tracking_devices d ON d.id=c.device_id').all().filter(c=>manager||allowed.has(c.unit_id));
    return send(200,{checked_at:new Date(now).toISOString(),canManage:manager,units:ids.map(id=>({id,motion:motion.units.get(id)||empty})),cameras:cameras.map(c=>({id:c.id,motion:motion.cameras.get(c.id)||empty}))});
  }
  const match=route.match(/^cameras\/([a-z0-9-]+)\/(recordings|event-key|event-key\/revoke|motion-events)$/i);
  if(!match)return null;
  const camera=cameraRow(db,match[1]);if(!camera||!manager&&!visible(camera.unit_id))fail(404,'Cámara no encontrada en tu alcance.');
  if(match[2]==='recordings'&&method==='GET'){
    const all=db.prepare('SELECT id,camera_id,unit_id,start_at,end_at,format,active FROM tracking_recordings WHERE camera_id=? AND unit_id=? AND (?=1 OR active=1) ORDER BY start_at DESC,id LIMIT 201').all(camera.id,camera.unit_id,Number(manager&&url.searchParams.get('include_inactive')==='1'));
    return send(200,{items:all.slice(0,200).map(({unit_id,...r})=>r),truncated:all.length>200});
  }
  if(match[2]==='motion-events'&&method==='GET')return send(200,{items:db.prepare('SELECT id,type,occurred_at,received_at FROM tracking_camera_events WHERE camera_id=? AND unit_id=? ORDER BY occurred_at DESC,id DESC LIMIT 100').all(camera.id,camera.unit_id)});
  if(!manager)fail(403,'Solo los administradores configuran video y eventos.');
  if(match[2]==='event-key'&&method==='POST'){
    if(!camera.unit_active)fail(400,'Vinculá la cámara a una unidad habilitada.');
    const key=randomBytes(32).toString('hex'),hash=createHash('sha256').update(key).digest('hex');
    transaction(()=>{db.prepare('INSERT INTO tracking_camera_event_keys VALUES(?,?,?,?) ON CONFLICT(camera_id) DO UPDATE SET token_hash=excluded.token_hash,actor_id=excluded.actor_id,created_at=excluded.created_at').run(camera.id,hash,actor.id,new Date(now).toISOString());log(actor,'Renovó clave de eventos de cámara',camera.id);});
    return send(200,{key,endpoint:'/api/video-events/'+camera.id+'/motion',authorization:'Bearer',types:['motion_start','motion_end']});
  }
  if(match[2]==='event-key/revoke'&&method==='POST'){transaction(()=>{db.prepare('DELETE FROM tracking_camera_event_keys WHERE camera_id=?').run(camera.id);log(actor,'Revocó clave de eventos de cámara',camera.id);});return send(200,{ok:true});}
  if(match[2]==='recordings'&&method==='POST'){
    if(!camera.unit_active)fail(400,'Vinculá la cámara a una unidad habilitada.');
    const start=videoTimestamp(b.start_at),end=videoTimestamp(b.end_at),address=videoUrl(b.url,b.format),duration=Date.parse(end)-Date.parse(start);
    if(duration<=0||duration>7*86400000||Date.parse(end)>now+60000)fail(400,'La grabación debe ser pasada, tener inicio anterior al fin y durar como máximo 7 días.');
    const existing=db.prepare('SELECT id FROM tracking_recordings WHERE camera_id=? AND unit_id=? AND start_at=? AND end_at=? AND url=?').get(camera.id,camera.unit_id,start,end,address);
    if(existing)return send(200,{id:existing.id,duplicate:true});
    const id=randomUUID(),privateIds=[camera.imei,camera.psn,camera.external_id,camera.identifier].filter(Boolean);
    transaction(()=>{db.prepare('INSERT INTO tracking_recordings(id,camera_id,unit_id,start_at,end_at,format,url,private_identifiers,created_at,actor_id) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,camera.id,camera.unit_id,start,end,b.format,address,JSON.stringify(privateIds),new Date(now).toISOString(),actor.id);log(actor,'Registró referencia de grabación',id);});
    return send(201,{id});
  }
  fail(405,'Método de video no permitido.');
}
export function recordingPlayback(db,camera,at,recording=null){
  if(recording!==null&&(typeof recording!=='string'||recording.length>80||!/^[a-z0-9-]+$/i.test(recording)))bad(400,'Identificador de grabación inválido.');
  const stamp=videoTimestamp(at),r=db.prepare('SELECT * FROM tracking_recordings WHERE camera_id=? AND unit_id=? AND active=1 AND start_at<=? AND end_at>? AND (? IS NULL OR id=?) ORDER BY start_at DESC,id LIMIT 1').get(camera.id,camera.unit_id,stamp,stamp,recording,recording);
  if(!r)bad(409,'No hay una grabación registrada que cubra ese instante para esta cámara.');
  return {url:r.url,format:r.format,mode:'recording',recording_id:r.id,offset_seconds:(Date.parse(stamp)-Date.parse(r.start_at))/1000,requested_at:stamp,available_from:r.start_at,available_to:r.end_at,privateIds:JSON.parse(r.private_identifiers)};
}
export function ingestCameraMotion({db,cameraId,authorization,b,now=Date.now()}){
  const supplied=typeof authorization==='string'?authorization.match(/^Bearer ([a-f0-9]{64})$/i)?.[1]:null;
  if(!supplied)bad(401,'Credencial de cámara inválida.');
  const key=db.prepare('SELECT * FROM tracking_camera_event_keys WHERE camera_id=?').get(cameraId),camera=cameraRow(db,cameraId);
  const hash=createHash('sha256').update(supplied).digest('hex');
  if(!key||!camera?.unit_active||!/^([a-f0-9]{64})$/.test(key.token_hash)||!timingSafeEqual(Buffer.from(hash,'hex'),Buffer.from(key.token_hash,'hex')))bad(401,'Credencial de cámara inválida.');
  const issuer=db.prepare('SELECT role,active FROM users WHERE id=?').get(key.actor_id);
  if(!issuer?.active||!['superadmin','admin'].includes(issuer.role)||issuer.role==='admin'&&!db.prepare('SELECT 1 FROM grants WHERE user_id=? AND app_id=?').get(key.actor_id,APP))bad(401,'Credencial de cámara inválida.');
  if(!['motion_start','motion_end'].includes(b.type)||typeof b.event_id!=='string'||!b.event_id.trim()||b.event_id.length>100)bad(400,'Indicá event_id y type (motion_start o motion_end).');
  const occurred=videoTimestamp(b.occurred_at),age=now-Date.parse(occurred);if(age< -60000||age>30*86400000)bad(400,'La fecha del evento está fuera del intervalo admitido.');
  const old=db.prepare('SELECT * FROM tracking_camera_events WHERE camera_id=? AND external_id=?').get(camera.id,b.event_id);
  if(old){if(old.type!==b.type||old.occurred_at!==occurred||old.unit_id!==camera.unit_id)bad(409,'Ese event_id ya existe con otros datos.');return {created:false,id:old.id};}
  const result=db.prepare('INSERT INTO tracking_camera_events(camera_id,unit_id,external_id,type,occurred_at,received_at) VALUES(?,?,?,?,?,?)').run(camera.id,camera.unit_id,b.event_id,b.type,occurred,new Date(now).toISOString());
  return {created:true,id:Number(result.lastInsertRowid)};
}

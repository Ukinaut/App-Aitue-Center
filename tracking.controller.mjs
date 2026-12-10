import { randomUUID, randomBytes } from 'node:crypto';
import { hashPassword } from './auth.mjs';
import { networkInterfaces } from 'node:os';
import { buildTrackingReport } from './reports.mjs';
import { createWialonClient } from './tracking-wialon.mjs';
import { trackingScope, trackingIdentity, nextTrackingNumber } from './tracking-access.mjs';
import {telemetryForUnits} from './tracking-telemetry.mjs';
import {handleVideo,motionForUnits,recordingPlayback} from './tracking-video.mjs';
const wialon=createWialonClient();

import {Store, TRACKING_APP, importWialonUnits} from './tracking.store.mjs';

export function handleTracking({db,actor,users=[],url,method,b,send,fail,transaction,log,service=wialon,sync=null,currentActor=()=>actor,receiver={status:{enabled:false,ready:false,port:5101,protocol:'Wialon IPS 1.x / TCP'}}}){
  if(actor.role!=='superadmin'&&!actor.apps.includes(TRACKING_APP))fail(403,'No tenés acceso a Trackeo / Streaming de video.');
  const manager=['superadmin','admin'].includes(actor.role),route=url.pathname.slice('/api/tracking/'.length);
  const scope=trackingScope(actor);
  const visible=id=>!!db.prepare(`SELECT u.id FROM tracking_units u WHERE u.id=? AND ${scope.sql}`).get(id,...scope.values);
  const assignees=manager?users.filter(u=>u.active&&['controlador','usuario'].includes(u.role)&&u.apps.includes(TRACKING_APP)).map(({id,name,role})=>({id,name,role})):[];
  const assignments=ids=>{
    if(!Array.isArray(ids)||ids.length>500||ids.some(id=>typeof id!=='string'||!assignees.some(u=>u.id===id)))fail(400,'Seleccioná controladores o usuarios finales activos con acceso a Trackeo.');
    return [...new Set(ids)];
  };
  const saveAccess=(id,ids)=>Store.saveAccess(db,id,ids);
  const internalNumber=(old=null)=>{
    const value=b.internal_number===undefined?(old?.internal_number||nextTrackingNumber(db)):b.internal_number;
    if(typeof value!=='string'||!/^[a-z0-9][a-z0-9._/-]{0,39}$/i.test(value.trim()))fail(400,'El número interno admite hasta 40 letras, números, puntos, guiones, barras o guiones bajos.');
    const number=value.trim();
    if(db.prepare('SELECT id FROM tracking_units WHERE internal_number=? COLLATE NOCASE AND id<>?').get(number,old?.id||''))fail(409,'Ese número interno ya está registrado.');
    return number;
  };
  if(route==='report'&&method==='GET')return send(200,buildTrackingReport(db,url.searchParams,Date.now(),actor));
  const units=()=>Store.getUnits(db,scope);
  const communication=id=>receiver.communication?.(id)||{connected:false,last_login_at:null,last_message_at:null,last_position_at:null,accepted_count:0,position_count:0};
  const destination=()=>({receiver_ready:receiver.status.ready,protocol:'Wialon IPS 1.x (texto)',transport:'TCP',port:receiver.status.port,bind_host:receiver.status.host||'127.0.0.1',lan_hosts:[...new Set(Object.values(networkInterfaces()).flat().filter(n=>n&&n.family==='IPv4'&&!n.internal).map(n=>n.address))],public_host:process.env.TRACKING_PUBLIC_HOST||'',public_reachability:'unverified'});
  const connection=d=>{const unit=db.prepare('SELECT internal_number,name,active FROM tracking_units WHERE id=?').get(d.unit_id);return {...destination(),imei:d.imei,psn:d.psn,unit_id:d.unit_id,unit_name:unit?.name||'',internal_number:unit?.internal_number||'',unit_active:!!unit?.active,configured:!!d.ingest_hash,communication:communication(d.id)};};
  if(route==='video-status'||/^cameras\/[a-z0-9-]+\/(recordings|event-key|event-key\/revoke|motion-events)$/i.test(route)||/^recordings\/[a-z0-9-]+\/status$/i.test(route))return handleVideo({db,actor,manager,route,url,method,b,send,fail,visible,transaction,log,unitIds:()=>units().map(u=>u.id)});
  if(route==='dashboard'&&method==='GET'){
    const unitRows=units().map(u=>({...trackingIdentity(u,actor),...(manager?{assigned_users:db.prepare('SELECT user_id FROM tracking_unit_access WHERE unit_id=? ORDER BY user_id').all(u.id).map(a=>({id:a.user_id,name:users.find(x=>x.id===a.user_id)?.name||'Cuenta no disponible',role:users.find(x=>x.id===a.user_id)?.role||'',eligible:assignees.some(x=>x.id===a.user_id)}))}:{})}));
    const telemetry=telemetryForUnits(db,unitRows);for(const u of unitRows)u.telemetry=telemetry.get(u.id);
    const ids=new Set(unitRows.map(u=>u.id));
    const motion=motionForUnits(db,[...ids]);for(const u of unitRows)u.motion=motion.units.get(u.id)||{active:false,last_event_at:null,type:null};
    const zonesReady=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='alert_zones'").get();
    const zones=zonesReady?db.prepare('SELECT * FROM alert_zones WHERE active=1 ORDER BY created_at,id').all().filter(z=>ids.has(z.unit_id)).map((z,i)=>({id:z.id,unit_id:z.unit_id,name:manager?z.name:'Zona '+(i+1),shape:z.shape||'circle',lat:z.lat,lon:z.lon,radius:z.radius,geometry:z.geometry_json?JSON.parse(z.geometry_json):null})):[];
    const deviceRows=db.prepare('SELECT id,unit_id,name,imei,psn,manufacturer,model,provider,external_id,created_at,CASE WHEN ingest_hash IS NULL THEN 0 ELSE 1 END ingest_configured FROM tracking_devices ORDER BY name,id').all().filter(d=>manager||ids.has(d.unit_id)).map(d=>manager?{...d,communication:communication(d.id)}:{id:d.id,unit_id:d.unit_id,name:'GPS · '+unitRows.find(u=>u.id===d.unit_id).internal_number,created_at:d.created_at});
    const deviceIds=new Set(deviceRows.map(d=>d.id));
    const cameraRows=db.prepare(`SELECT c.*,EXISTS(SELECT 1 FROM tracking_recordings r JOIN tracking_devices d ON d.id=c.device_id WHERE r.camera_id=c.id AND r.unit_id=d.unit_id AND r.active=1) has_recordings,EXISTS(SELECT 1 FROM tracking_camera_event_keys k WHERE k.camera_id=c.id) motion_events_configured FROM tracking_cameras c ORDER BY device_id,created_at,id`).all().filter(c=>manager||deviceIds.has(c.device_id)).map((c,i)=>manager?{...c,has_source:!!c.url,motion:motion.cameras.get(c.id)||{active:false,last_event_at:null,type:null}}:{id:c.id,device_id:c.device_id,name:'Cámara '+(i+1),channel:String(i+1),format:c.format,has_source:!!c.url,has_recordings:!!c.has_recordings,motion:motion.cameras.get(c.id)||{active:false,last_event_at:null,type:null}});
    return send(200,{units:unitRows,zones,telemetry_summary:Object.fromEntries(['recent','stale','never','no_gps'].map(state=>[state,unitRows.filter(u=>u.active&&u.telemetry.state===state).length])),devices:deviceRows,cameras:cameraRows,assignees,canManage:manager,gpsConnected:deviceRows.some(d=>d.communication?.connected),videoConnected:false,integrations:manager?{wialon:{configured:service.configured(),edition:service.edition||'hosting',...sync?.status()},direct:{...destination(),receiver:receiver.status,devices:deviceRows.filter(d=>['direct','rinho'].includes(d.provider)).length},rinho_api:{configured:false,status:'pending_documentation'},rinho:{configured:receiver.status.ready,status:'ips_receiver',receiver:receiver.status,public_host:process.env.TRACKING_PUBLIC_HOST||''}}:null});
  }
  const playback=route.match(/^cameras\/([a-z0-9-]+)\/playback$/i);
  if(playback&&method==='GET'){
    const c=db.prepare('SELECT c.*,d.unit_id,d.imei,d.psn,d.external_id FROM tracking_cameras c JOIN tracking_devices d ON d.id=c.device_id WHERE c.id=?').get(playback[1]);
    if(!c||!manager&&!visible(c.unit_id))fail(404,'Cámara no encontrada en tu alcance.');
    const source=url.searchParams.has('at')?recordingPlayback(db,c,url.searchParams.get('at'),url.searchParams.get('recording')):{url:c.url,format:c.format,mode:'live',privateIds:[]};
    if(!source.url)fail(409,'La cámara todavía no tiene fuente configurada.');
    // El navegador reproduce directamente. No entregar URLs con identidades reales incrustadas.
    if(!manager){const u=db.prepare('SELECT identifier FROM tracking_units WHERE id=?').get(c.unit_id);let decoded=source.url;try{decoded=decodeURIComponent(source.url);}catch{}
      if([c.imei,c.psn,c.external_id,u.identifier,...source.privateIds].filter(v=>v&&v.length>=4).some(v=>decoded.toLowerCase().includes(v.toLowerCase())))fail(409,'Un administrador debe configurar un enlace de video sin identificadores reales del equipo.');}
    const {privateIds,...playbackSource}=source;return send(200,playbackSource);
  }
  const history=route.match(/^units\/([a-z0-9-]+)\/history$/i);
  if(history&&method==='GET'){
    if(!visible(history[1]))fail(404,'Unidad no encontrada en tu alcance.');
    const hours=Number(url.searchParams.get('hours')||24);if(!Number.isInteger(hours)||hours<1||hours>168)fail(400,'Intervalo inválido.');
    const rows=db.prepare('SELECT lat,lon,recorded_at,source,speed,altitude,heading,device_id FROM tracking_positions WHERE unit_id=? AND recorded_at>=? ORDER BY recorded_at DESC,id DESC LIMIT 2001').all(history[1],new Date(Date.now()-hours*3600000).toISOString());
    return send(200,{positions:rows.slice(0,2000).reverse(),truncated:rows.length>2000,hours});
  }
  if(!manager)fail(403,'Solo los administradores pueden registrar unidades y posiciones.');
  const setupMatch=route.match(/^devices\/([a-z0-9-]+)\/connection$/i);
  if(setupMatch&&method==='GET'){
    const device=db.prepare('SELECT * FROM tracking_devices WHERE id=?').get(setupMatch[1]);if(!device)fail(404,'Dispositivo no encontrado.');
    if(!['direct','rinho'].includes(device.provider))fail(409,'Este GPS no usa recepción directa.');
    return send(200,connection(device));
  }
  const assignment=route.match(/^units\/([a-z0-9-]+)\/assignment$/i);
  if(assignment&&method==='PATCH'){
    if(!visible(assignment[1]))fail(404,'Unidad no encontrada.');
    const ids=assignments(b.user_ids);
    transaction(()=>{saveAccess(assignment[1],ids);log(actor,'Asignó accesos de trackeo',assignment[1]);});
    return send(200,{ok:true});
  }
  const text=(key,max,required=false)=>{const value=b[key]??'';if(typeof value!=='string'||value.trim().length>max||(required&&!value.trim()))fail(400,'Revisá el campo '+key+'.');return value.trim();};
  if(route==='units'&&method==='POST'){
    const name=text('name',100,true),identifier=text('identifier',80,true),kind=text('kind',20,true),notes=text('notes',1000);
    if(!['vehicle','aircraft','person','equipment','camera','other'].includes(kind))fail(400,'Tipo de unidad inválido.');
    if(db.prepare('SELECT id FROM tracking_units WHERE identifier=?').get(identifier))fail(409,'Ya existe una unidad con ese identificador.');
    const id=randomUUID(),now=new Date().toISOString(),number=internalNumber(),ids=assignments(b.user_ids??[]);
    transaction(()=>{db.prepare('INSERT INTO tracking_units(id,name,identifier,kind,notes,active,created_at,updated_at,internal_number) VALUES (?,?,?,?,?,1,?,?,?)').run(id,name,identifier,kind,notes,now,now,number);saveAccess(id,ids);log(actor,'Registró unidad de trackeo',name);});
    return send(201,{id});
  }
  if(route==='integrations/wialon/sync'&&method==='POST'){
    if(sync)return sync.run(actor,currentActor).then(result=>send(200,result));
    return service.units().then(items=>{
      const current=currentActor();
      if(!current||current.active===false||!['superadmin','admin'].includes(current.role)||current.role!=='superadmin'&&!current.apps.includes(TRACKING_APP))fail(403,'Tu acceso cambió durante la sincronización.');
      return send(200,importWialonUnits({db,items,actor:current,log}));
    });
  }
  const keyMatch=route.match(/^devices\/([a-z0-9-]+)\/ingest-key$/i);
  if(keyMatch&&method==='POST'){
    const device=db.prepare('SELECT * FROM tracking_devices WHERE id=?').get(keyMatch[1]);if(!device)fail(404,'Dispositivo no encontrado.');
    if(!['direct','rinho'].includes(device.provider)||!device.imei||!device.unit_id||!db.prepare('SELECT id FROM tracking_units WHERE id=? AND active=1').get(device.unit_id))fail(400,'Asigná el GPS directo a una unidad habilitada y cargá su IMEI antes de generar la clave.');
    const key=randomBytes(8).toString('hex'),hash=hashPassword(key);
    transaction(()=>{db.prepare('UPDATE tracking_devices SET ingest_hash=?,ingest_actor_id=? WHERE id=?').run(hash,actor.id,device.id);log(actor,'Configuró clave de recepción GPS',device.name);});receiver.disconnectDevice?.(device.id);return send(200,{key,connection:connection({...device,ingest_hash:hash})});
  }
  const deviceMatch=route.match(/^devices(?:\/([a-z0-9-]+))?$/i);
  if(deviceMatch&&['POST','PATCH'].includes(method)&&!!deviceMatch[1]===(method==='PATCH')){
    const old=deviceMatch[1]?db.prepare('SELECT * FROM tracking_devices WHERE id=?').get(deviceMatch[1]):null;if(deviceMatch[1]&&!old)fail(404,'Dispositivo no encontrado.');
    const name=text('name',100,true),imei=text('imei',15)||null,psn=text('psn',64)||null,unit_id=text('unit_id',80)||null,manufacturer=text('manufacturer',80),model=text('model',80),provider=text('provider',20,true),external_id=text('external_id',80)||null;
    if(imei&&!/^\d{15}$/.test(imei))fail(400,'El IMEI debe contener exactamente 15 dígitos.');
    if(psn&&!/^[a-zA-Z0-9_-]+$/.test(psn))fail(400,'El PSN solo admite letras, dígitos, guion y guion bajo.');
    if(!imei&&!psn&&!external_id)fail(400,'Ingresá al menos IMEI, PSN o ID del proveedor.');
    if(!['manual','wialon','rinho','direct'].includes(provider))fail(400,'Proveedor inválido.');
    if(unit_id&&!db.prepare('SELECT id FROM tracking_units WHERE id=? AND active=1').get(unit_id))fail(400,'Elegí una unidad habilitada.');
    for(const [column,value] of [['imei',imei],['psn',psn]])if(value&&db.prepare(`SELECT id FROM tracking_devices WHERE ${column}=? AND id<>?`).get(value,old?.id||''))fail(409,'Ya existe un dispositivo con ese '+column.toUpperCase()+'.');
    if(external_id&&db.prepare('SELECT id FROM tracking_devices WHERE provider=? AND external_id=? AND id<>?').get(provider,external_id,old?.id||''))fail(409,'Ese ID del proveedor ya está vinculado.');
    const id=old?.id||randomUUID();transaction(()=>{if(old)db.prepare('UPDATE tracking_devices SET name=?,imei=?,psn=?,manufacturer=?,model=?,provider=?,external_id=?,unit_id=? WHERE id=?').run(name,imei,psn,manufacturer,model,provider,external_id,unit_id,id);else db.prepare('INSERT INTO tracking_devices(id,unit_id,name,imei,psn,manufacturer,model,provider,external_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id,unit_id,name,imei,psn,manufacturer,model,provider,external_id,new Date().toISOString());if(old&&(old.imei!==imei||old.provider!==provider))db.prepare('UPDATE tracking_devices SET ingest_hash=NULL,ingest_actor_id=NULL WHERE id=?').run(id);log(actor,old?'Editó dispositivo GPS':'Registró dispositivo GPS',name);});if(old&&(old.imei!==imei||old.provider!==provider||old.unit_id!==unit_id))receiver.disconnectDevice?.(id);return send(old?200:201,{id});
  }
  const cameraMatch=route.match(/^cameras(?:\/([a-z0-9-]+))?$/i);
  if(cameraMatch&&['POST','PATCH'].includes(method)&&!!cameraMatch[1]===(method==='PATCH')){
    const old=cameraMatch[1]?db.prepare('SELECT * FROM tracking_cameras WHERE id=?').get(cameraMatch[1]):null;if(cameraMatch[1]&&!old)fail(404,'Cámara no encontrada.');
    const device_id=text('device_id',80,true),name=text('name',100,true),channel=text('channel',30,true),format=text('format',20,true),address=text('url',2048);
    if(!db.prepare('SELECT id FROM tracking_devices WHERE id=?').get(device_id))fail(400,'Elegí un dispositivo registrado.');
    if(!['hls','mp4','rtsp'].includes(format))fail(400,'Formato de video inválido.');
    if(address){let parsed;try{parsed=new URL(address);}catch{fail(400,'URL de video inválida.');}if(parsed.username||parsed.password||parsed.hash||!(format==='rtsp'?['rtsp:','rtsps:']:['https:','http:']).includes(parsed.protocol))fail(400,'Usá una URL de video sin usuario ni contraseña incrustados.');}
    if(db.prepare('SELECT id FROM tracking_cameras WHERE device_id=? AND channel=? AND id<>?').get(device_id,channel,old?.id||''))fail(409,'Ya existe ese canal en el dispositivo.');
    if(old&&old.device_id!==device_id)fail(400,'No se puede cambiar el dispositivo de una cámara existente.');
    const id=old?.id||randomUUID();transaction(()=>{if(old)db.prepare('UPDATE tracking_cameras SET name=?,channel=?,format=?,url=? WHERE id=?').run(name,channel,format,address,id);else db.prepare('INSERT INTO tracking_cameras VALUES (?,?,?,?,?,?,?)').run(id,device_id,name,channel,format,address,new Date().toISOString());log(actor,old?'Editó cámara vinculada':'Vinculó cámara a dispositivo',name);});return send(old?200:201,{id});
  }
  const match=route.match(/^units\/([a-z0-9-]+)(?:\/(position|status))?$/i);
  if(!match)fail(404,'Consulta de trackeo no encontrada.');
  const unit=db.prepare('SELECT * FROM tracking_units WHERE id=?').get(match[1]);if(!unit)fail(404,'Unidad no encontrada.');
  if(!match[2]&&method==='PATCH'){
    const name=text('name',100,true),kind=text('kind',20,true),notes=text('notes',1000);if(!['vehicle','aircraft','person','equipment','camera','other'].includes(kind))fail(400,'Tipo inválido.');
    const number=internalNumber(unit),ids=b.user_ids===undefined?null:assignments(b.user_ids);
    transaction(()=>{db.prepare('UPDATE tracking_units SET name=?,kind=?,notes=?,internal_number=?,updated_at=? WHERE id=?').run(name,kind,notes,number,new Date().toISOString(),unit.id);if(ids!==null)saveAccess(unit.id,ids);log(actor,'Editó unidad de trackeo',name);});return send(200,{ok:true});
  }
  if(match[2]==='position'&&method==='POST'){
    if(!unit.active)fail(400,'Reactivá la unidad antes de registrar una posición.');
    if(typeof b.lat!=='number'||!Number.isFinite(b.lat)||Math.abs(b.lat)>90||typeof b.lon!=='number'||!Number.isFinite(b.lon)||Math.abs(b.lon)>180)fail(400,'Ingresá una latitud y una longitud válidas.');
    const now=new Date().toISOString();transaction(()=>{db.prepare('INSERT INTO tracking_positions(unit_id,lat,lon,source,recorded_at,actor_id) VALUES (?,?,?,?,?,?)').run(unit.id,b.lat,b.lon,'manual',now,actor.id);log(actor,'Registró posición manual',unit.name);});return send(201,{ok:true});
  }
  if(match[2]==='status'&&method==='PATCH'){
    if(typeof b.active!=='boolean')fail(400,'Estado inválido.');
    transaction(()=>{db.prepare('UPDATE tracking_units SET active=?,updated_at=? WHERE id=?').run(b.active?1:0,new Date().toISOString(),unit.id);log(actor,b.active?'Reactivó unidad de trackeo':'Archivó unidad de trackeo',unit.name);});if(!b.active)for(const d of db.prepare('SELECT id FROM tracking_devices WHERE unit_id=?').all(unit.id))receiver.disconnectDevice?.(d.id);return send(200,{ok:true});
  }
  fail(405,'Método no permitido.');
}

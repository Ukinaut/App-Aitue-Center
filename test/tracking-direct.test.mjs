import {test} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {DatabaseSync} from 'node:sqlite';
import {initializeStore,TRACKING_APP} from '../tracking.store.mjs';
import {handleTracking} from '../tracking.controller.mjs';
import {startTrackingReceiver} from '../tracking-receiver.mjs';
import {createWialonClient} from '../tracking-wialon.mjs';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

function frame(ms){const d=new Date(ms),pad=n=>String(n).padStart(2,'0');return pad(d.getUTCDate())+pad(d.getUTCMonth()+1)+String(d.getUTCFullYear()).slice(-2)+';'+pad(d.getUTCHours())+pad(d.getUTCMinutes())+pad(d.getUTCSeconds())+';3436.0000;S;05824.0000;W;42;180;120;8';}
async function client(port,t){
  const socket=net.createConnection({host:'127.0.0.1',port});t.after(()=>socket.destroy());
  await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('error',reject);});
  let buffer='',lines=[],pending=[];socket.on('data',chunk=>{buffer+=chunk;while(buffer.includes('\r\n')){const end=buffer.indexOf('\r\n'),line=buffer.slice(0,end);buffer=buffer.slice(end+2);if(pending.length)pending.shift()(line);else lines.push(line);}});
  return {socket,async send(value){socket.write(value+'\r\n');if(lines.length)return lines.shift();return new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('No llegó ACK TCP')),3000);pending.push(line=>{clearTimeout(timer);resolve(line);});});}};
}
test('GPS directo: alta, TCP, persistencia, reportes, alcance y rotación de clave',async t=>{
  const db=new DatabaseSync(':memory:');db.exec("PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY,active INTEGER);INSERT INTO users VALUES('root',1),('operator',1),('other',1);CREATE TABLE apps(id TEXT PRIMARY KEY,name TEXT,description TEXT,url TEXT,color TEXT);");initializeStore(db);
  const receiver=startTrackingReceiver({db,enabled:true,host:'127.0.0.1',port:0});assert.equal(await receiver.ready,true);t.after(async()=>{await receiver.close();db.close();});
  const users=[{id:'operator',name:'Operador',role:'controlador',active:true,apps:[TRACKING_APP]},{id:'other',name:'Otra cuenta',role:'usuario',active:true,apps:[TRACKING_APP]}];
  const call=(route,method='GET',b={},actor={id:'root',role:'superadmin',apps:[]})=>handleTracking({db,receiver,users,actor,service:{configured:()=>false},url:new URL('http://local/api/tracking/'+route),method,b,send:(status,data)=>({status,data}),fail(status,message){throw Object.assign(Error(message),{status});},log(){},transaction(fn){db.exec('BEGIN IMMEDIATE');try{fn();db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}}});
  const unit=call('units','POST',{name:'Vehículo real reservado',identifier:'PATENTE-RESERVADA',kind:'vehicle',user_ids:['operator']}).data.id;
  const device=call('devices','POST',{unit_id:unit,name:'GPS directo',imei:'001234567890123',provider:'direct'}).data.id;
  const settings=call('devices/'+device+'/connection').data;assert.equal(settings.transport,'TCP');assert.equal(settings.receiver_ready,true);assert.equal(settings.configured,false);assert.equal(settings.public_reachability,'unverified');
  const first=call('devices/'+device+'/ingest-key','POST').data;assert.equal(first.connection.configured,true);
  const c=await client(receiver.status.port,t);assert.equal(await c.send('#L#001234567890123;'+first.key),'#AL#1');assert.equal(receiver.communication(device).connected,true);assert.equal(receiver.status.connected_devices,1);
  const sample=frame(Date.now()-2000);assert.equal(await c.send('#SD#'+sample),'#ASD#1');assert.equal(await c.send('#SD#'+sample),'#ASD#1');
  const newest=receiver.communication(device).last_position_at;assert.equal(await c.send('#SD#'+frame(Date.now()-60000)),'#ASD#1');
  assert.equal(receiver.communication(device).last_position_at,newest);assert.equal(receiver.communication(device).accepted_count,3);assert.equal(receiver.communication(device).position_count,2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tracking_positions').get().n,2);assert.equal(call('dashboard').data.units[0].source,'direct');assert.equal(call('dashboard').data.devices[0].communication.connected,true);
  const report=call('report?source=direct').data;assert.equal(report.table.rows[0].direct,2);assert.equal(report.charts.find(c=>c.title==='Posiciones por fuente').rows.find(r=>r.label==='GPS directo AITUE').value,2);
  const operator={id:'operator',role:'controlador',apps:[TRACKING_APP]},other={id:'other',role:'usuario',apps:[TRACKING_APP]};
  const limited=JSON.stringify(call('dashboard','GET',{},operator).data);for(const hidden of [first.key,'001234567890123','PATENTE-RESERVADA','Vehículo real reservado','lan_hosts','ingest_hash'])assert.equal(limited.includes(hidden),false);
  assert.equal(call('dashboard','GET',{},other).data.units.length,0);assert.throws(()=>call('devices/'+device+'/connection','GET',{},operator),e=>e.status===403);assert.throws(()=>call('devices/'+device+'/ingest-key','POST',{},operator),e=>e.status===403);
  const disconnected=new Promise(resolve=>c.socket.once('close',resolve));const second=call('devices/'+device+'/ingest-key','POST').data;await disconnected;assert.equal(receiver.communication(device).connected,false);assert.equal(receiver.status.connected_devices,0);
  const old=await client(receiver.status.port,t);assert.equal(await old.send('#L#001234567890123;'+first.key),'#AL#01');
  const valid=await client(receiver.status.port,t);assert.equal(await valid.send('#L#001234567890123;'+second.key),'#AL#1');
  const archived=new Promise(resolve=>valid.socket.once('close',resolve));call('units/'+unit+'/status','PATCH',{active:false});await archived;assert.equal(receiver.communication(device).connected,false);
  assert.throws(()=>call('devices/'+device+'/ingest-key','POST'),e=>e.status===400);
  initializeStore(db);const offline=startTrackingReceiver({db,enabled:false});assert.equal(offline.communication(device).position_count,2);assert.equal(offline.communication(device).connected,false);
  assert.equal(JSON.stringify(call('dashboard').data).includes(second.key),false);
});

test('Wialon Local: destino HTTPS explícito y credenciales solo en POST',async()=>{
  const calls=[];const fetcher=async(url,options)=>{const body=new URLSearchParams(options.body);calls.push({url,options,body});const svc=body.get('svc');return new Response(JSON.stringify(svc==='token/login'?{eid:'private-session'}:svc==='core/search_items'?{items:[],totalItemsCount:0}:{}));};
  const local=createWialonClient({edition:'local',endpoint:'https://tracking.example.test:8443/wialon/ajax.html',token:'private-token',fetcher});assert.deepEqual(await local.units(),[]);assert.equal(calls.length,3);for(const c of calls){assert.equal(c.url.includes('private'),false);assert.equal(c.options.method,'POST');assert.equal(c.options.redirect,'error');}assert.equal(calls[0].body.get('params').includes('private-token'),true);
  for(const endpoint of ['http://tracking.example.test/wialon/ajax.html','https://user:secret@tracking.example.test/wialon/ajax.html','https://tracking.example.test/wialon/ajax.html?token=secret'])await assert.rejects(createWialonClient({edition:'local',endpoint,token:'private-token',fetcher}).units(),e=>e.status===502);
  await assert.rejects(createWialonClient({edition:'hosting',endpoint:'https://tracking.example.test/wialon/ajax.html',token:'private-token',fetcher}).units(),e=>e.status===502);assert.equal(calls.length,3);
});

test('Servidor: una posición TCP genera alerta de velocidad sin consultar la bandeja',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'aitue-gps-alert-')),project=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const child=spawn(process.execPath,['server.mjs'],{cwd:project,env:{...process.env,HOST:'127.0.0.1',PORT:'0',DATA_DIR:dir,BACKUP_DIR:path.join(dir,'backups'),BACKUP_INTERVAL_HOURS:'0',TRACKING_INGEST_ENABLED:'true',TRACKING_INGEST_HOST:'127.0.0.1',TRACKING_INGEST_PORT:'0',WIALON_TOKEN:'',INNOVA_SYNC_INTERVAL_MINUTES:'0',TELESPAZIO_SYNC_INTERVAL_MINUTES:'0'},stdio:['ignore','pipe','pipe']});
  const stopped=new Promise(resolve=>child.once('exit',resolve));let reader;
  t.after(async()=>{reader?.close();child.kill();await stopped;if(path.dirname(dir)===tmpdir()&&path.basename(dir).startsWith('aitue-gps-alert-'))await rm(dir,{recursive:true,force:true});});
  let errors='';child.stderr.on('data',d=>errors+=d);
  const origin=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('No arrancó el servidor: '+errors)),10000);child.stdout.on('data',d=>{const m=d.toString().match(/http:\/\/[^\s]+/);if(m){clearTimeout(timer);resolve(m[0]);}});child.once('error',reject);});
  let cookie='';const call=async(route,method='GET',body)=>{const r=await fetch(origin+route,{method,headers:{'Content-Type':'application/json','X-Aitue-Request':'1',Cookie:cookie},...(body?{body:JSON.stringify(body)}:{})});if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];assert.ok(r.ok,'Falló '+route);return r.json();};
  await call('/api/setup','POST',{name:'QA',email:'qa@alerts.test',password:'Test-alert-stream-2026'});
  const unit=await call('/api/tracking/units','POST',{name:'Prueba',identifier:'TEST-ALERT',kind:'vehicle'});
  const device=await call('/api/tracking/devices','POST',{name:'GPS',unit_id:unit.id,provider:'direct',imei:'001234567890123'});
  const key=await call('/api/tracking/devices/'+device.id+'/ingest-key','POST',{}),status=await call('/api/operations/status');
  await new Promise(resolve=>setTimeout(resolve,1100));const tcp=await client(status.receiver.port,t);assert.equal(await tcp.send('#L#001234567890123;'+key.key),'#AL#1');
  assert.equal(await tcp.send('#SD#'+frame(Date.now()).replace(';42;180;', ';120;180;')),'#ASD#1');
  reader=new DatabaseSync(path.join(dir,'aitue.sqlite'),{readOnly:true});let alert;const deadline=Date.now()+4000;
  while(Date.now()<deadline){alert=reader.prepare("SELECT * FROM alert_events WHERE source='tracking' AND type='speed' AND entity_id=?").get(unit.id);if(alert)break;await new Promise(resolve=>setTimeout(resolve,50));}
  assert.ok(alert,'La recepción debe evaluar alertas sin esperar la consulta de la bandeja ni el ciclo de 30 segundos');assert.equal(JSON.parse(alert.details).limit,110);assert.equal(JSON.parse(alert.details).speed,120);
  const dashboard=await call('/api/tracking/dashboard');assert.equal(dashboard.telemetry_summary.recent,1);assert.equal(dashboard.units[0].telemetry.state,'recent');assert.equal((await fetch(origin+'/geofence-geometry.js')).status,200);
  const camera=await call('/api/tracking/cameras','POST',{device_id:device.id,name:'Cámara de prueba',channel:'1',format:'mp4',url:'https://video.test/live.mp4'}),eventKey=await call('/api/tracking/cameras/'+camera.id+'/event-key','POST',{});
  const eventUrl=origin+eventKey.endpoint,event={event_id:'http-motion-1',type:'motion_start',occurred_at:new Date().toISOString()},payload=JSON.stringify(event);
  assert.equal((await fetch(eventUrl,{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json'},body:payload})).status,401);
  const eventHeaders={'Content-Type':'application/json',Authorization:'Bearer '+eventKey.key};
  assert.equal((await fetch(eventUrl,{method:'POST',headers:eventHeaders,body:payload})).status,201);assert.equal((await fetch(eventUrl,{method:'POST',headers:eventHeaders,body:payload})).status,200);assert.equal((await fetch(eventUrl)).status,405);
  assert.equal((await fetch(eventUrl,{method:'POST',headers:{...eventHeaders,Origin:'https://other.test'},body:payload})).status,403);
  assert.equal((await fetch(eventUrl,{method:'POST',headers:eventHeaders,body:JSON.stringify({...event,extra:'x'.repeat(5000)})})).status,413);
  assert.equal((await call('/api/tracking/video-status')).units[0].motion.active,true);await call('/api/tracking/cameras/'+camera.id+'/event-key/revoke','POST',{});assert.equal((await fetch(eventUrl,{method:'POST',headers:eventHeaders,body:payload})).status,401);
});

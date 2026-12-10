import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initializeStore,TRACKING_APP} from '../tracking.store.mjs';
import {handleTracking} from '../tracking.controller.mjs';
import {ingestCameraMotion,motionForUnits,videoTimestamp} from '../tracking-video.mjs';

function fixture(t){
  const db=new DatabaseSync(':memory:');db.exec("PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,active INTEGER);CREATE TABLE apps(id TEXT PRIMARY KEY,name TEXT,description TEXT,url TEXT,color TEXT);CREATE TABLE grants(user_id TEXT,app_id TEXT);INSERT INTO users VALUES('root','superadmin',1),('c1','controlador',1),('c2','controlador',1);");initializeStore(db);
  const users=[{id:'c1',name:'Cuenta 1',role:'controlador',active:true,apps:[TRACKING_APP]},{id:'c2',name:'Cuenta 2',role:'controlador',active:true,apps:[TRACKING_APP]}];
  const call=(route,method='GET',b={},who='root')=>handleTracking({db,users,actor:{id:who,role:who==='root'?'superadmin':'controlador',apps:[TRACKING_APP]},url:new URL('http://local/api/tracking/'+route),method,b,service:{configured:()=>false},send:(status,data)=>({status,data}),fail(status,message){throw Object.assign(Error(message),{status});},transaction(fn){db.exec('BEGIN');try{fn();db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}},log(){}});
  const unit=call('units','POST',{name:'Unidad reservada',identifier:'PATENTE-RESERVADA',kind:'vehicle',user_ids:['c1']}).data.id,other=call('units','POST',{name:'Otra unidad',identifier:'OTRA',kind:'vehicle',user_ids:['c2']}).data.id;
  const body={name:'GPS privado',unit_id:unit,provider:'direct',imei:'001234567890123'};const device=call('devices','POST',body).data.id;
  const camera=call('cameras','POST',{name:'Cámara privada',device_id:device,channel:'CANAL-PRIVADO',format:'mp4',url:'https://video.test/live.mp4'}).data.id;
  t.after(()=>db.close());return {db,call,unit,other,device,camera,body};
}
test('Video histórico: referencias idempotentes, búsqueda por tiempo, permisos y desactivación reversible',t=>{
  const f=fixture(t),now=Date.now(),start=new Date(now-600000).toISOString(),end=new Date(now-1000).toISOString(),at=new Date(now-480000).toISOString();
  const clip={start_at:start,end_at:end,format:'mp4',url:'https://video.test/private-clip.mp4'};
  const r=f.call('cameras/'+f.camera+'/recordings','POST',clip);assert.equal(r.status,201);assert.equal(f.call('cameras/'+f.camera+'/recordings','POST',clip).data.id,r.data.id);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM tracking_recordings').get().n,1);
  const items=f.call('cameras/'+f.camera+'/recordings','GET',{},'c1').data.items;assert.equal(items.length,1);assert.equal(JSON.stringify(items).includes(clip.url),false);assert.equal(JSON.stringify(items).includes('private_identifiers'),false);
  const playback=f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(at),'GET',{},'c1').data;assert.equal(playback.offset_seconds,120);assert.equal(playback.url,clip.url);assert.equal(playback.mode,'recording');assert.equal(JSON.stringify(playback).includes('privateIds'),false);
  assert.throws(()=>f.call('cameras/'+f.camera+'/recordings','GET',{},'c2'),e=>e.status===404);assert.throws(()=>f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(end)),e=>e.status===409);assert.throws(()=>f.call('cameras/'+f.camera+'/recordings','POST',clip,'c1'),e=>e.status===403);
  for(const b of [{...clip,start_at:end,end_at:start},{...clip,url:'https://user:secret@video.test/clip.mp4'},{...clip,format:'rtsp'},{...clip,start_at:'2026-02-30T12:00:00Z'}])assert.throws(()=>f.call('cameras/'+f.camera+'/recordings','POST',b),e=>e.status===400);
  f.call('recordings/'+r.data.id+'/status','PATCH',{active:false});assert.equal(f.call('cameras/'+f.camera+'/recordings','GET',{},'c1').data.items.length,0);assert.throws(()=>f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(at)),e=>e.status===409);assert.equal(f.call('cameras/'+f.camera+'/recordings?include_inactive=1').data.items[0].active,0);
  f.call('recordings/'+r.data.id+'/status','PATCH',{active:true});assert.equal(f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(at)).data.recording_id,r.data.id);
  const newer=f.call('cameras/'+f.camera+'/recordings','POST',{...clip,start_at:at,url:'https://video.test/another.mp4'}).data.id;assert.equal(f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(at)+'&recording='+r.data.id).data.recording_id,r.data.id);assert.equal(f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(at)).data.recording_id,newer);
  f.call('devices/'+f.device,'PATCH',{...f.body,unit_id:f.other});assert.throws(()=>f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(at),'GET',{},'c1'),e=>e.status===404);assert.throws(()=>f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(at),'GET',{},'c2'),e=>e.status===409);assert.equal(f.call('cameras/'+f.camera+'/recordings','GET',{},'c2').data.items.length,0);
  initializeStore(f.db);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM tracking_recordings').get().n,2);
});

test('Video histórico: protege identidades históricas incrustadas aunque cambie el IMEI actual',t=>{
  const f=fixture(t),now=Date.now(),start=new Date(now-60000).toISOString(),end=new Date(now-1000).toISOString();
  f.call('cameras/'+f.camera+'/recordings','POST',{start_at:start,end_at:end,format:'mp4',url:'https://video.test/001234567890123/recording.mp4'});f.call('devices/'+f.device,'PATCH',{...f.body,imei:'991234567890123'});
  assert.throws(()=>f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(start),'GET',{},'c1'),e=>e.status===409);assert.equal(f.call('cameras/'+f.camera+'/playback?at='+encodeURIComponent(start)).data.mode,'recording');
});

test('Eventos de cámara: clave individual, duplicados, orden temporal, expiración, rotación y alcance',t=>{
  const f=fixture(t),now=Date.now(),first=f.call('cameras/'+f.camera+'/event-key','POST').data;
  assert.equal(first.key.length,64);assert.equal(f.db.prepare('SELECT token_hash FROM tracking_camera_event_keys').get().token_hash.includes(first.key),false);
  const ingest=(key,b,clock=now)=>ingestCameraMotion({db:f.db,cameraId:f.camera,authorization:'Bearer '+key,b,now:clock});
  const event={event_id:'motion-1',type:'motion_start',occurred_at:new Date(now-2000).toISOString()};assert.throws(()=>ingest('wrong',event),e=>e.status===401);assert.equal(ingest(first.key,event).created,true);assert.equal(ingest(first.key,event).created,false);
  assert.throws(()=>ingest(first.key,{...event,type:'motion_end'}),e=>e.status===409);assert.equal(motionForUnits(f.db,[f.unit],now).units.get(f.unit).active,true);assert.equal(motionForUnits(f.db,[f.unit],now+300000).units.get(f.unit).active,false);assert.equal(motionForUnits(f.db,[f.other],now).units.size,0);
  const panel=f.call('dashboard','GET',{},'c1').data;assert.equal(panel.units[0].motion.active,true);assert.equal(JSON.stringify(panel).includes(first.key),false);assert.equal(JSON.stringify(panel).includes('token_hash'),false);assert.equal(f.call('video-status','GET',{},'c2').data.units[0].motion.active,false);
  ingest(first.key,{event_id:'motion-2',type:'motion_end',occurred_at:new Date(now-1000).toISOString()});ingest(first.key,{event_id:'late-motion',type:'motion_start',occurred_at:new Date(now-1500).toISOString()});assert.equal(motionForUnits(f.db,[f.unit],now).units.get(f.unit).active,false);
  const second=f.call('cameras/'+f.camera+'/event-key','POST').data;assert.throws(()=>ingest(first.key,event),e=>e.status===401);assert.throws(()=>f.call('cameras/'+f.camera+'/event-key','POST',{},'c1'),e=>e.status===403);
  f.db.exec("UPDATE users SET active=0 WHERE id='root'");assert.throws(()=>ingest(second.key,event),e=>e.status===401);f.db.exec("UPDATE users SET active=1 WHERE id='root'");
  for(const b of [{...event,event_id:'future',occurred_at:new Date(now+120000).toISOString()},{...event,event_id:'bad',type:'command'},{...event,event_id:''}])assert.throws(()=>ingest(second.key,b),e=>e.status===400);
  f.call('cameras/'+f.camera+'/event-key/revoke','POST');assert.throws(()=>ingest(second.key,event),e=>e.status===401);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM tracking_camera_events').get().n,3);
});
test('Fechas de video: normaliza zona horaria y rechaza calendario inválido',()=>{assert.equal(videoTimestamp('2026-10-30T12:00:00-03:00'),'2026-10-30T15:00:00.000Z');for(const s of ['2026-02-30T12:00:00Z','2026-10-30T24:00:00Z','2026-10-30','now'])assert.throws(()=>videoTimestamp(s),e=>e.status===400);});

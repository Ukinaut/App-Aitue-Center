import net from 'node:net';
import { verifyPassword } from './auth.mjs';

// Uncompressed IPS 1.x text frames. Rinho IoT calls this mode IPS 1.0.
// Native Rinho CY/BP and IPS 2.x/CRC are deliberately not acknowledged.
export function parseIpsPosition(body,now=Date.now()){
  if(typeof body!=='string'||body.length>4096||/[^\x20-\x7e]/.test(body))return {error:'-1'};
  const f=body.split(';');if(![8,10,16].includes(f.length))return {error:'-1'};
  if(!/^\d{6}$/.test(f[0])||!/^\d{6}$/.test(f[1]))return {error:'0'};
  const d=f[0],t=f[1],year=2000+Number(d.slice(4)),month=Number(d.slice(2,4)),day=Number(d.slice(0,2)),hour=Number(t.slice(0,2)),minute=Number(t.slice(2,4)),second=Number(t.slice(4));
  const ms=Date.UTC(year,month-1,day,hour,minute,second),instant=new Date(ms);
  if(instant.getUTCFullYear()!==year||instant.getUTCMonth()!==month-1||instant.getUTCDate()!==day||hour>23||minute>59||second>59||ms>now+60000)return {error:'0'};
  function coordinate(value,hemisphere,isLat){
    const digits=isLat?2:3;if(!(new RegExp('^\\d{'+(digits+2)+'}(?:\\.\\d{1,8})?$')).test(value)||!(isLat?['N','S']:['E','W']).includes(hemisphere))return null;
    const degrees=Number(value.slice(0,digits)),minutes=Number(value.slice(digits)),n=degrees+minutes/60;
    return minutes<60&&n<=(isLat?90:180)?n*(['S','W'].includes(hemisphere)?-1:1):null;
  }
  const lat=coordinate(f[2],f[3],true),lon=coordinate(f[4],f[5],false);if(lat===null||lon===null)return {error:'10'};
  const number=(value,min,max)=>value==='NA'||value===undefined?null:/^-?\d+$/.test(value)&&Number(value)>=min&&Number(value)<=max?Number(value):NaN;
  const speed=number(f[6],0,2000),heading=number(f[7],0,359),altitude=number(f[8],-15000,100000),sats=number(f[9],0,255);
  if([speed,heading,altitude].some(Number.isNaN))return {error:'11'};if(Number.isNaN(sats)||sats===0)return {error:'12'};
  return {position:{lat,lon,speed,heading,altitude,recorded_at:instant.toISOString()}};
}

export function startTrackingReceiver({db,enabled=process.env.TRACKING_INGEST_ENABLED==='true',host=process.env.TRACKING_INGEST_HOST||'127.0.0.1',port=Number(process.env.TRACKING_INGEST_PORT||5101),onPosition=()=>{}}={}){
  const sessions=new Map();
  function allowed(deviceId){return db.prepare(`SELECT d.*,u.active unit_active,a.active actor_active FROM tracking_devices d
    LEFT JOIN tracking_units u ON u.id=d.unit_id LEFT JOIN users a ON a.id=d.ingest_actor_id WHERE d.id=?`).get(deviceId);}
  const authorized=(id,hash)=>{const d=allowed(id);return d?.unit_active&&d.actor_active&&['rinho','direct'].includes(d.provider)&&d.ingest_hash===hash?d:null;};
  const communication=id=>{
    const saved=db.prepare('SELECT last_login_at,last_message_at,last_position_at,accepted_count,position_count FROM tracking_ingest_state WHERE device_id=?').get(id);
    return {connected:[...sessions.values()].some(s=>s.deviceId===id&&authorized(id,s.hash)),...(saved||{last_login_at:null,last_message_at:null,last_position_at:null,accepted_count:0,position_count:0})};
  };
  const status={enabled,ready:false,host,port,protocol:'Wialon IPS 1.x / TCP',accepted:0,rejected:0,last_received_at:null,last_rejection_at:null,rejected_counts:{authentication:0,format:0,limits:0,storage:0}};
  const reject=(reason,count=1)=>{status.rejected+=count;status.rejected_counts[reason]+=count;status.last_rejection_at=new Date().toISOString();};
  Object.defineProperty(status,'connected_devices',{enumerable:true,get:()=>new Set([...sessions.values()].filter(s=>authorized(s.deviceId,s.hash)).map(s=>s.deviceId)).size});
  if(!enabled)return {status,communication,disconnectDevice(){},ready:Promise.resolve(false),close:async()=>{}};
  if(!Number.isInteger(port)||port<0||port>65535)throw Error('Puerto de recepción GPS inválido.');
  const sockets=new Set(),failures=new Map();let resolveReady;const ready=new Promise(resolve=>{resolveReady=resolve;});
  function save(deviceId,hash,p){
    const d=authorized(deviceId,hash);if(!d)return false;
    const source=d.provider==='rinho'?'rinho':'direct',stamp=new Date().toISOString();let inserted=false;
    db.exec('BEGIN IMMEDIATE');
    try{
      const duplicate=db.prepare('SELECT id FROM tracking_positions WHERE device_id=? AND source=? AND recorded_at=? AND lat=? AND lon=?').get(d.id,source,p.recorded_at,p.lat,p.lon);
      if(!duplicate){db.prepare('INSERT INTO tracking_positions(unit_id,lat,lon,source,recorded_at,actor_id,device_id,speed,altitude,heading) VALUES (?,?,?,?,?,?,?,?,?,?)').run(d.unit_id,p.lat,p.lon,source,p.recorded_at,d.ingest_actor_id,d.id,p.speed,p.altitude,p.heading);inserted=true;}
      db.prepare('UPDATE tracking_ingest_state SET last_message_at=?,last_position_at=CASE WHEN last_position_at IS NULL OR last_position_at<? THEN ? ELSE last_position_at END,accepted_count=accepted_count+1,position_count=position_count+? WHERE device_id=?').run(stamp,p.recorded_at,p.recorded_at,duplicate?0:1,d.id);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    status.accepted++;status.last_received_at=new Date().toISOString();if(inserted)try{onPosition();}catch{}return true;
  }
  const server=net.createServer(socket=>{
    const ip=socket.remoteAddress;const count=[...sockets].filter(s=>s.remoteAddress===ip).length;if(count>=10){reject('limits');socket.destroy();return;}sockets.add(socket);
    socket.setTimeout(10000,()=>socket.destroy());socket.on('error',()=>{});socket.on('close',()=>{sockets.delete(socket);sessions.delete(socket);});
    let buffer='',deviceId=null,hash=null,windowStart=Date.now(),messages=0,positions=0;
    const deny=(reason,reply)=>{reject(reason);socket.pause();if(reply)socket.end(reply,()=>socket.destroy());else socket.destroy();};
    socket.on('data',chunk=>{
      if(chunk.some(byte=>byte!==10&&byte!==13&&(byte>126||byte<32))){deny('format');return;}buffer+=chunk.toString('ascii');if(buffer.length>65536){deny('limits');return;}
      while(buffer.includes('\r\n')){const end=buffer.indexOf('\r\n'),frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
        if(Date.now()-windowStart>=1000){windowStart=Date.now();messages=0;positions=0;}if(++messages>100){deny('limits');return;}
        try{
          const match=frame.match(/^#(L|D|SD|P|B)#(.*)$/);if(!match){deny('format');return;}const [,type,body]=match;
          if(type==='L'){
            if(deviceId){deny('authentication');return;}const parts=body.split(';'),blocked=failures.get(ip);
            if(parts.length!==2||!/^\d{15}$/.test(parts[0])||parts[1].length<1||parts[1].length>64||blocked?.until>Date.now()&&blocked.count>=10){deny('authentication','#AL#0\r\n');return;}
            const raw=db.prepare("SELECT id FROM tracking_devices WHERE imei=? AND provider IN ('rinho','direct')").get(parts[0]),d=raw&&allowed(raw.id);
            let valid=false;if(d?.ingest_hash&&d.unit_active&&d.actor_active)try{valid=verifyPassword(parts[1],d.ingest_hash);}catch{}
            if(!valid){
              const prior=blocked?.until>Date.now()?blocked.count:0;if(failures.size>=1024&&!failures.has(ip))failures.delete(failures.keys().next().value);failures.set(ip,{count:prior+1,until:Date.now()+300000});deny('authentication','#AL#01\r\n');return;
            }
            deviceId=d.id;hash=d.ingest_hash;
            const stamp=new Date().toISOString();
            db.prepare('INSERT INTO tracking_ingest_state(device_id,last_login_at,last_message_at) VALUES(?,?,?) ON CONFLICT(device_id) DO UPDATE SET last_login_at=excluded.last_login_at,last_message_at=excluded.last_message_at').run(deviceId,stamp,stamp);
            sessions.set(socket,{deviceId,hash});socket.setTimeout(120000);socket.write('#AL#1\r\n');continue;
          }
          if(!deviceId){deny('authentication');return;}
          if(!authorized(deviceId,hash)){deny('authentication',type==='B'?'#AB#0\r\n':type==='P'?null:'#A'+type+'#-1\r\n');return;}
          if(type==='P'){if(body){deny('format');return;}if(!authorized(deviceId,hash)){deny('authentication');return;}db.prepare('UPDATE tracking_ingest_state SET last_message_at=? WHERE device_id=?').run(new Date().toISOString(),deviceId);socket.write('#AP#\r\n');continue;}
          if(type==='B'){
            const records=body.split('|');if(records.length>200||positions+records.length>200){reject('limits',records.length);socket.write('#AB#0\r\n');continue;}positions+=records.length;let accepted=0,reason='format';
            // Acknowledge only the accepted prefix so a failed record cannot erase later buffered positions.
            for(const record of records){const result=parseIpsPosition(record);if(!result.position)break;if(!save(deviceId,hash,result.position)){reason='authentication';break;}accepted++;}
            if(records.length>accepted)reject(reason,records.length-accepted);socket.write('#AB#'+accepted+'\r\n');if(reason==='authentication'){socket.pause();socket.end(()=>socket.destroy());return;}continue;
          }
          if(++positions>200){deny('limits');return;}
          const result=parseIpsPosition(body);if(!result.error&&!authorized(deviceId,hash)){deny('authentication','#A'+type+'#-1\r\n');return;}
          const code=result.error||(save(deviceId,hash,result.position)?'1':'-1');if(code!=='1')reject('format');
          socket.write('#A'+type+'#'+code+'\r\n');
        }catch{deny('storage');return;}
      }
    });
  });
  server.maxConnections=100;server.on('drop',()=>reject('limits'));server.on('error',()=>{status.ready=false;status.error='No se pudo abrir el receptor TCP. Revisá el puerto y la configuración.';resolveReady(false);});
  server.listen(port,host,()=>{status.ready=true;status.port=server.address().port;resolveReady(true);});
  return {status,ready,communication,disconnectDevice(id){for(const [socket,s] of sessions)if(s.deviceId===id)socket.destroy();},async close(){for(const s of sockets)s.destroy();await new Promise(resolve=>server.close(resolve));status.ready=false;}};
}

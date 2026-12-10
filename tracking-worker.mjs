import {TRACKING_APP,importWialonUnits} from './tracking.store.mjs';

export function createTrackingWorker({db,client,intervalMinutes=5,now=Date.now,setTimer=setInterval,clearTimer=clearInterval,log=()=>{},onPositions=()=>{}}){
  if(!Number.isInteger(intervalMinutes)||intervalMinutes<0||intervalMinutes>1440)throw Error('WIALON_SYNC_INTERVAL_MINUTES debe estar entre 0 y 1440.');
  const intervalMs=intervalMinutes*60000;
  let running=false,timer=null,stopped=false,flight=null;
  const state=()=>db.prepare("SELECT * FROM tracking_sync_state WHERE provider='wialon'").get();
  const dueAt=()=>{const s=state(),base=intervalMs||60000;return s.last_attempt_at?Date.parse(s.last_attempt_at)+Math.max(60000,Math.min(Math.max(base,3600000),base*2**Math.min(s.failures,10))):0;};
  const allowed=actor=>actor&&actor.active!==false&&['admin','superadmin'].includes(actor.role)&&(actor.role==='superadmin'||actor.apps?.includes(TRACKING_APP));
  const status=()=>{
    const s=state();return {automatic:!!intervalMs&&client.configured(),interval_minutes:intervalMinutes,running,
      last_attempt_at:s.last_attempt_at,last_success_at:s.last_success_at,last_error:s.last_error,
      last_stats:s.last_stats_json?JSON.parse(s.last_stats_json):null,failures:s.failures,
      retry_after_at:s.failures&&client.configured()?new Date(dueAt()).toISOString():null,
      next_attempt_at:intervalMs&&client.configured()?new Date(s.last_attempt_at?dueAt():now()).toISOString():null};
  };
  function run(actor,currentActor=()=>actor,{automatic=false}={}){
    if(stopped)return Promise.reject(Object.assign(Error('La sincronización está detenida.'),{status:503}));
    if(!allowed(actor))return Promise.reject(Object.assign(Error('Solo administradores con acceso a Trackeo pueden sincronizar Wialon.'),{status:403}));
    if(!client.configured())return Promise.reject(Object.assign(Error('Falta configurar WIALON_TOKEN en el servidor.'),{status:409}));
    if(running)return Promise.reject(Object.assign(Error('Hay una sincronización de Wialon en curso.'),{status:409}));
    const s=state();if(s.last_attempt_at&&now()-Date.parse(s.last_attempt_at)<60000)return Promise.reject(Object.assign(Error('Esperá un minuto entre consultas a Wialon.'),{status:429}));
    if(s.failures&&now()<dueAt())return Promise.reject(Object.assign(Error('Wialon está en espera progresiva por un error anterior. Podés reintentar desde '+new Date(dueAt()).toISOString()+'.'),{status:429}));
    running=true;db.prepare("UPDATE tracking_sync_state SET last_attempt_at=? WHERE provider='wialon'").run(new Date(now()).toISOString());
    flight=(async()=>{
      try{
        const items=await client.units(),current=currentActor();
        if(!allowed(current))throw Object.assign(Error('Tu acceso cambió durante la sincronización.'),{status:403});
        const stats=importWialonUnits({db,items,actor:current,now:now(),log:(a,action,target)=>log(automatic?{id:null,name:'Sistema · Wialon'}:a,action,target)});
        const checkedAt=new Date(now()).toISOString();
        db.prepare("UPDATE tracking_sync_state SET last_success_at=?,last_error=NULL,failures=0,last_stats_json=? WHERE provider='wialon'").run(checkedAt,JSON.stringify(stats));
        if(stats.positions)try{onPositions();}catch{}
        return {...stats,checked_at:checkedAt};
      }catch(error){
        const message=[403,409,502,503].includes(error.status)?error.message:'No se pudo sincronizar Wialon.';
        db.prepare("UPDATE tracking_sync_state SET last_error=?,failures=failures+1 WHERE provider='wialon'").run(message);
        throw Object.assign(Error(message),{status:error.status||503});
      }finally{running=false;flight=null;}
    })();return flight;
  }
  const systemActor=()=>{
    const row=db.prepare("SELECT id,role,active FROM users WHERE active=1 AND (role='superadmin' OR (role='admin' AND EXISTS(SELECT 1 FROM grants WHERE user_id=users.id AND app_id=?))) ORDER BY CASE role WHEN 'superadmin' THEN 0 ELSE 1 END,created_at,id LIMIT 1").get(TRACKING_APP);
    return row?{...row,active:!!row.active,apps:row.role==='superadmin'?[]:[TRACKING_APP]}:null;
  };
  async function tick(){
    if(stopped||!intervalMs||!client.configured()||running||now()<dueAt())return;
    const actor=systemActor();
    if(!actor){db.prepare("UPDATE tracking_sync_state SET last_attempt_at=?,last_error=?,failures=failures+1 WHERE provider='wialon'").run(new Date(now()).toISOString(),'Se requiere un administrador activo con acceso a Trackeo.');return;}
    await run(actor,()=>{const current=systemActor();return current?.id===actor.id?current:null;},{automatic:true}).catch(()=>{});
  }
  return {status,run,tick,start(){if(timer!==null||stopped)return;timer=setTimer(()=>void tick(),30000);timer.unref?.();void tick();},async stop(){stopped=true;if(timer!==null)clearTimer(timer);timer=null;client.close?.();if(flight)await flight.catch(()=>{});}};
}

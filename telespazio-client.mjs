import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const root=path.dirname(fileURLToPath(import.meta.url));
const failure=message=>Object.assign(Error(message),{status:503});
export function normalizeTelespazioApi(input){
  const bad=()=>{throw failure('Telespazio devolvió datos incompletos o un formato no compatible.');};
  if(!Array.isArray(input?.pages)||!input.pages.length||input.pages.length>50||!Number.isFinite(Date.parse(input.captured_at))||Date.parse(input.captured_at)>Date.now()+300000)bad();
  const first=input.pages[0];if(!first||typeof first!=='object')bad();const total=first.totalNbHits;
  if(!Number.isInteger(total)||total<1||total>5000||first.nbPages!==input.pages.length)bad();
  const records=input.pages.flatMap(p=>{if(!p||p.nbPages!==first.nbPages||p.totalNbHits!==total||!Array.isArray(p.kits))bad();return p.kits;});if(records.length!==total)bad();
  const amount=v=>{if(v===null||v===undefined)return null;if(typeof v!=='number'||!Number.isFinite(v)||v<0||v>1e7)bad();return Math.round(v*1e6)/1e6;};
  const text=v=>v===null||v===undefined?'':typeof v==='string'?v:bad();
  const sum=(blocks,key)=>{const values=blocks.map(b=>amount(b[key]));return values.some(v=>v===null)?null:amount(values.reduce((n,v)=>n+v,0));};
  const status={ONLINE:'Online',OFFLINE:'Offline',ALERTS:'Online (Alerts)',OFFLINE_ALERTS:'Offline (Alerts)'};
  const seen=new Set(),rows=records.map(r=>{
    if(!r||typeof r.active!=='boolean'||!Object.hasOwn(status,r.status)||seen.has(r.serviceLineNumber))bad();seen.add(r.serviceLineNumber);
    if(r.dataBlocks!==null&&r.dataBlocks!==undefined&&!Array.isArray(r.dataBlocks))bad();
    if(r.activeAlerts!==null&&r.activeAlerts!==undefined&&(!Array.isArray(r.activeAlerts)||r.activeAlerts.some(a=>typeof a!=='string')))bad();
    const blocks=r.dataBlocks?.length?r.dataBlocks:null;if(blocks?.some(b=>!b||typeof b!=='object'))bad();
    const pool=[r.allocation?.planType,r.sfh?.planType,r.servicePlanType,r.productType].includes('data_pool_plan');
    return {name:text(r.serviceLineNickname),line_number:text(r.serviceLineNumber),kit:text(r.objectID),terminal_id:text(r.userTerminalId),partner:text(r.partnerName),customer:text(r.customerName),customer_number:text(r.customerId),plan:text(r.servicePlan),
      service_status:r.serviceLineEndDate?(r.active?'Ending':'Paused'):(r.active?'Active':'Inactive'),device_status:status[r.status],top_up:pool||!r.optInProductId?'Manual Top Up':'Auto Top Up',
      allocated_gb:blocks?sum(blocks,'totalAmountGB'):amount(r.usageLimit),used_gb:blocks?sum(blocks,'consumedAmountGB'):amount(r.consumption),alerts:(r.activeAlerts||[]).join('; ')};
  }).sort((a,b)=>a.line_number.localeCompare(b.line_number));
  return {source:'telespazio',retrieval:'browser_api',precision:'provider_decimal',rows};
}
export function createTelespazioClient({dataDir,email=process.env.TELESPAZIO_EMAIL||'',password=process.env.TELESPAZIO_PASSWORD||'',python=process.env.TELESPAZIO_PYTHON||'',runner=runCapture}={}){
  const pending=new Set();
  return {configured:()=>!!python&&!!email&&!!password,close(){for(const controller of pending)controller.abort();},async consumption(){
    if(!python||!email||!password)throw failure('Falta configurar el acceso y el capturador de Telespazio en el servidor.');
    const controller=new AbortController();pending.add(controller);
    try{const input=await runner({python,signal:controller.signal,config:{email,password,profile:path.join(dataDir,'integrations/telespazio/browser'),capture_dir:path.join(dataDir,'integrations/telespazio/capture')}});return normalizeTelespazioApi(input);}finally{pending.delete(controller);}
  }};
}
function runCapture({python,config,signal}){return new Promise((resolve,reject)=>{
  const child=spawn(python,[path.join(root,'scripts/telespazio-capture.py')],{cwd:root,stdio:['pipe','pipe','pipe'],windowsHide:true});let output='',done=false;
  const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
  const terminate=()=>{if(!child.pid)return;if(process.platform==='win32'){const killer=spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});killer.on('error',()=>child.kill());}else child.kill();};
  const abort=()=>{terminate();finish(failure('El servidor detuvo la consulta de Telespazio.'));};
  const timer=setTimeout(()=>{terminate();finish(failure('La consulta de Telespazio excedió el tiempo disponible.'));},120000);timer.unref();
  signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  child.stdin.on('error',()=>{});child.on('error',()=>finish(failure('No se pudo iniciar el capturador de Telespazio.')));
  child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>{output+=chunk;if(Buffer.byteLength(output)>5*1024*1024){child.kill();finish(failure('La respuesta de Telespazio supera el tamaño permitido.'));}});
  child.stderr.resume(); // Never forward browser diagnostics, credentials, or responses to HTTP/logs.
  child.on('close',code=>{if(done)return;try{const result=JSON.parse(output);if(code!==0||result.error)finish(failure('Telespazio requiere revisar la sesión, la validación del navegador o el capturador.'));else finish(null,result);}catch{finish(failure('El capturador de Telespazio no entregó una respuesta compatible.'));}});
  child.stdin.end(JSON.stringify(config));
});}

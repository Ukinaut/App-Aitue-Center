const BASE='https://starlinkbk.megatech.la';
const error=(status,message)=>Object.assign(Error(message),{status});
export function normalizeInnovaApi(records){
  if(!Array.isArray(records)||!records.length||records.length>5000)throw error(502,'Innova devolvió un inventario vacío o con un formato no compatible.');
  const amount=value=>{if(value===null)return null;if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>10000000||Math.abs(value*1000-Math.round(value*1000))>.00001)throw error(502,'Innova devolvió una cantidad no compatible.');return value;};
  const rows=records.map(r=>{
    if(typeof r.service_line_number!=='string'||typeof r.nickname!=='string'||typeof r.active!=='boolean'||typeof r.paused!=='boolean'||!Object.hasOwn(r,'monthly_quota_gb_dynamic'))throw error(502,'Cambió el formato de las líneas de Innova.');
    const kit=r.nickname.toUpperCase().match(/\bKIT[A-Z0-9]+\b/);
    return {line_number:r.service_line_number,name:r.nickname,kit:kit?.[0]||null,active:r.active,paused:r.paused,static_limit_gb:amount(r.monthly_quota_gb_static),static_unlimited:false,dynamic_limit_gb:amount(r.monthly_quota_gb_dynamic),dynamic_unlimited:r.monthly_quota_gb_dynamic===null,additional_gb:amount(r.monthly_purchased_gb),used_gb:amount(r.current_month_usage_gb)};
  });
  const total=rows.reduce((n,r)=>n+(r.used_gb===null?0:Math.round(r.used_gb*1000)),0)/1000;
  return {schema_version:1,source:'innova',retrieval:'innova_api',period_label:'Mes actual informado por Innova',reported_count:rows.length,reported_used_gb:total,rows};
}
export function createInnovaClient({email=process.env.INNOVA_EMAIL||'',password=process.env.INNOVA_PASSWORD||'',fetcher=fetch,now=Date.now}={}){
  let token=null,until=0,loginFlight=null;
  const configured=()=>!!email.trim()&&!!password;
  async function request(route,options={}){
    let response;try{response=await fetcher(BASE+route,{...options,redirect:'error',signal:AbortSignal.timeout(20000)});}catch{throw error(503,'No se pudo conectar con Innova.');}
    if(response.status===401)throw error(401,'Innova rechazó la autenticación.');
    if(!response.ok)throw error(503,'Innova no pudo completar la consulta.');
    try{const reader=response.body.getReader();let size=0;const chunks=[];while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>5*1024*1024){await reader.cancel();throw Error('size');}chunks.push(value);}return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw error(502,'Innova devolvió una respuesta no compatible.');}
  }
  async function login(){
    if(!configured())throw error(503,'Configurá las credenciales de Innova en el servidor.');
    if(token&&now()<until)return token;if(loginFlight)return loginFlight;
    loginFlight=(async()=>{const response=await request('/users/login',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({email,password})});
      if(typeof response.token!=='string'||response.token.length<10||response.token.length>16384)throw error(502,'Innova no entregó una sesión compatible.');
      token=response.token;until=now()+15*60000;try{const exp=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString()).exp;if(Number.isFinite(exp))until=Math.min(until,exp*1000-60000);}catch{}return token;
    })();try{return await loginFlight;}finally{loginFlight=null;}
  }
  async function consumption(){
    let credential=await login(),response;
    try{response=await request('/starlink/companyservicelines',{method:'GET',headers:{Authorization:'Bearer '+credential,Accept:'application/json'}});}
    catch(e){if(e.status!==401)throw e;token=null;until=0;credential=await login();response=await request('/starlink/companyservicelines',{method:'GET',headers:{Authorization:'Bearer '+credential,Accept:'application/json'}});}
    return normalizeInnovaApi(response);
  }
  return {configured,consumption};
}

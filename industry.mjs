import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import polygonClipping from 'polygon-clipping';
import { SATELLITE_APP } from './satellite.mjs';
import { remoteSensingService } from './remote-sensing.mjs';

export const sectors={oil:'Petrolera',mining:'Mineras',agriculture:'Agrícola',nuclear:'Nuclear',renewable:'Renovable'};
export function mergeSectorZones(features){
  const groups=new Map();
  for(const feature of features){const sector=feature.properties.sector;if(!groups.has(sector))groups.set(sector,[]);groups.get(sector).push(feature);}
  return [...groups].map(([sector,items])=>({type:'Feature',properties:{
    sector,name:items.length===1?items[0].properties.name:'Zonas '+(sectors[sector]||sector).toLowerCase()+' combinadas',
    areas:items.map(f=>f.properties.name),wells:items.reduce((sum,f)=>sum+f.properties.wells,0),
    boundary:'Contorno orientativo de ubicaciones; no es un límite de concesión'
  },geometry:{type:'MultiPolygon',coordinates:polygonClipping.union(...items.map(f=>f.geometry.coordinates))}}));
}
// Convex envelope of recorded locations, never a concession or administrative boundary.
export function locationEnvelope(coordinates){
  const sorted=[...new Map(coordinates.map(p=>[p.join(','),p])).values()].sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  if(sorted.length<3)return null;
  const cross=(o,a,b)=>(a[0]-o[0])*(b[1]-o[1])-(a[1]-o[1])*(b[0]-o[0]);
  const half=points=>{const h=[];for(const p of points){while(h.length>=2&&cross(h.at(-2),h.at(-1),p)<=0)h.pop();h.push(p);}return h;};
  const lower=half(sorted),upper=half([...sorted].reverse());lower.pop();upper.pop();const ring=[...lower,...upper];
  return ring.length>=3?[...ring,ring[0]]:null;
}
const invalid=message=>{throw Object.assign(Error(message),{status:400});};
const integer=(value,fallback,min,max)=>{if(value===null)return fallback;const n=Number(value);if(!Number.isInteger(n)||n<min||n>max)invalid('Parámetro numérico inválido.');return n;};
export function industryFilter(params){
  const terms=[],values=[];
  for(const [param,column] of [['state','state'],['company','company'],['basin','basin'],['area','area']]){
    const value=(params.get(param)||'').trim();if(value.length>250)invalid('Filtro demasiado largo.');if(value){terms.push(column+'=?');values.push(value);}
  }
  const q=(params.get('q')||'').trim();if(q.length>120)invalid('Búsqueda demasiado larga.');
  if(q){terms.push("(id LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR field LIKE ? ESCAPE '\\')");const search='%'+q.replace(/[\\%_]/g,c=>'\\'+c)+'%';values.push(search,search,search);}
  const followup=params.get('followup')||'';if(followup&&!['yes','no'].includes(followup))invalid('Filtro de seguimiento inválido.');if(followup){terms.push('followup=?');values.push(followup==='yes'?1:0);}
  return {where:terms.length?'WHERE '+terms.join(' AND '):'',values};
}
const INACTIVE_RE=/abandon|inactiv|parado|espera|reserva|sin produc/i;
export const ENVIRONMENTAL_MATRIX=[
  {id:'water',vector:'Acuíferos y Ríos',mechanism:'Migración de salmueras, crudo y metales pesados (Pb, Hg, As, Cd, Ba, Cr) y BTEX por corrosión del revestimiento o falla de cementación.',consequence:'Salinización de napas de agua dulce, pérdida de fuentes potables y afectación de humedales y cuencas.',indicator:'Turbidez hídrica, anomalías espectrales en agua (NDWI Sentinel-2) e iridiscencias (Radar SAR) + proximidad a cuerpos de agua.',phase:'Activo (Fase 1 + 2B: cruce hídrico + NDWI Sentinel-2 en vivo)'},
  {id:'atmosphere',vector:'Atmósfera',mechanism:'Fugas continuas a través de válvulas deterioradas, cabezales envejecidos o tapones de cemento fisurados.',consequence:'Emisión crónica de metano (CH₄, >80× potencial de calentamiento que CO₂ a 20 años), H₂S y compuestos orgánicos volátiles.',indicator:'Plumas de metano por espectrometría e infrarrojo de onda corta (NASA EMIT SWIR / Carbon Mapper / Sentinel-5P).',phase:'Activo (Fase 2B: capa NASA EMIT CH₄ en vivo)'},
  {id:'soil',vector:'Suelo y Flora',mechanism:'Afloramiento superficial de hidrocarburos, piletas de lodos antiguas e infiltración de aguas de formación salinas en zona radicular.',consequence:'Esterilización química del suelo, estrés hídrico/osmótico, pérdida de flora nativa y bioacumulación en fauna.',indicator:'Estrés vegetal temprano (índices NDVI / NDWI 10 m Sentinel-2) y comparativa multitemporal pre/post remediación.',phase:'Activo (Fase 2B: mapas y series NDVI/NDWI Sentinel-2 en vivo)'},
  {id:'terrain',vector:'Subsuelo / Terreno',mechanism:'Despresurización y lavado de estratos geológicos someros alrededor de anulares mal cementados.',consequence:'Subsidencia localizada, colapso superficial alrededor del cabezal y riesgo sobre ductos cercanos.',indicator:'Deformación milimétrica del suelo mediante interferometría radar (InSAR / Sentinel-1 vía ASF HyP3).',phase:'Preparado (Fase 2C: integración ASF HyP3 InSAR)'}
];
export function createIndustryStore({dataDir}){
  let cache;
  const evictTimer=setInterval(()=>{if(cache?.lookupExpires&&cache.lookupExpires<=Date.now()){cache.territoryMap=null;cache.followupMap=null;cache.lookupExpires=0;}},120000);
  evictTimer.unref();
  function dataset(){
    const pointer=path.join(dataDir,'industries','catalog.json');if(!existsSync(pointer))return null;
    const {directory}=JSON.parse(readFileSync(pointer,'utf8'));if(!/^argentina-petrolera-chubut-[a-f0-9]{16}$/.test(directory))throw Error('Catálogo de datos inválido.');
    if(cache?.directory===directory)return cache;
    cache?.index.close();cache?.source.close();
    const root=path.join(dataDir,'industries',directory),manifest=JSON.parse(readFileSync(path.join(root,'manifest.json'),'utf8'));
    const index=new DatabaseSync(path.join(root,'index.sqlite'),{readOnly:true}),source=new DatabaseSync(path.join(root,'source.sqlite'),{readOnly:true});
    index.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-4000;');source.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-4000;');
    cache={directory,root,manifest,index,source,territoryMap:null,followupMap:null,lookupExpires:0};return cache;
  }
  function loadTerritoryLookup(d){
    const now=Date.now();
    if(d.territoryMap&&d.followupMap&&d.lookupExpires>now)return {territoryMap:d.territoryMap,followupMap:d.followupMap};
    const territoryMap=new Map(),followupMap=new Map();
    const pickCols=(table,wanted)=>{
      try{
        const cols=new Set(all(d.source,`PRAGMA table_info(${table})`).map(c=>c.name));
        return wanted.filter(c=>cols.has(c));
      }catch{return [];}
    };
    const tCols=pickCols('relaciones_territoriales_chubut',['id_pozo','cuenca_hidrica_provincial','cuerpo_agua_nombre','dist_cuerpo_agua_m','urbana_nombre','dist_urbana_m','localidad_nombre','dist_localidad_m']);
    if(tCols.includes('id_pozo')){
      try{
        // Intern repeated strings (basin/city names) to keep V8 heap tiny across 22k+ wells.
        const internMap=new Map();
        const intern=v=>{if(!v)return null;const s=String(v);let r=internMap.get(s);if(r===undefined){r=s;internMap.set(s,r);}return r;};
        const round=v=>v!==null&&v!==undefined&&Number.isFinite(Number(v))?Math.round(Number(v)):null;
        for(const r of all(d.source,`SELECT ${tCols.join(',')} FROM relaciones_territoriales_chubut`)){
          territoryMap.set(String(r.id_pozo),{
            cuenca_hidrica_provincial:intern(r.cuenca_hidrica_provincial),
            cuerpo_agua_nombre:intern(r.cuerpo_agua_nombre),
            dist_cuerpo_agua_m:round(r.dist_cuerpo_agua_m),
            urbana_nombre:intern(r.urbana_nombre),
            dist_urbana_m:round(r.dist_urbana_m),
            localidad_nombre:intern(r.localidad_nombre),
            dist_localidad_m:round(r.dist_localidad_m)
          });
        }
      }catch{}
    }
    const fCols=pickCols('seguimiento_inactivos',['id_pozo','prioridad_revision','estado_relevamiento_campo','danio_ambiental_documentado','causa_judicial_documentada']);
    if(fCols.includes('id_pozo')){
      try{
        for(const r of all(d.source,`SELECT ${fCols.join(',')} FROM seguimiento_inactivos`)){
          followupMap.set(String(r.id_pozo),{
            prioridad_revision:r.prioridad_revision||null,
            estado_relevamiento_campo:r.estado_relevamiento_campo||null,
            danio_ambiental_documentado:r.danio_ambiental_documentado||null,
            causa_judicial_documentada:r.causa_judicial_documentada||null
          });
        }
      }catch{}
    }
    d.territoryMap=territoryMap;d.followupMap=followupMap;d.lookupExpires=now+10*60000;
    return {territoryMap,followupMap};
  }
  function liabilities(params){
    const d=requireData(),{where,values}=industryFilter(params);
    const radiusParam=params.get('radius')||'1000';
    const radius=radiusParam==='all'?null:integer(radiusParam,1000,100,50000);
    const focus=params.get('focus')||'all';
    if(!['all','water','urban','priority1','inactive'].includes(focus))invalid('Enfoque de auditoría inválido.');
    const page=integer(params.get('page'),1,1,1000000),limit=integer(params.get('limit'),30,1,100);
    const {territoryMap,followupMap}=loadTerritoryLookup(d);
    const wellsRows=all(d.index,`SELECT id,name,lat,lon,company,basin,area,field,state,period,followup,priority,has_image,has_fracture FROM wells ${where}`,...values);
    let inactiveTotal=0,priority1Count=0,nearWater500=0,nearWater1000=0,nearUrban1000=0,withSatRef=0;
    const basinStats=new Map();
    const ranked=[];
    for(const w of wellsRows){
      const id=String(w.id);
      const t=territoryMap.get(id)||null;
      const f=followupMap.get(id)||null;
      const isInactive=Boolean(w.followup)||INACTIVE_RE.test(w.state||'');
      if(!isInactive)continue;
      inactiveTotal++;
      const prioText=f?.prioridad_revision||w.priority||'';
      const isPrio1=/^1\b/i.test(prioText);
      if(isPrio1)priority1Count++;
      if(w.has_image)withSatRef++;
      const distWater=Number.isFinite(Number(t?.dist_cuerpo_agua_m))&&t?.dist_cuerpo_agua_m!==null?Math.round(Number(t.dist_cuerpo_agua_m)):null;
      const distUrban=Number.isFinite(Number(t?.dist_urbana_m))&&t?.dist_urbana_m!==null?Math.round(Number(t.dist_urbana_m)):null;
      const distLocality=Number.isFinite(Number(t?.dist_localidad_m))&&t?.dist_localidad_m!==null?Math.round(Number(t.dist_localidad_m)):null;
      if(distWater!==null&&distWater<=500)nearWater500++;
      if(distWater!==null&&distWater<=1000)nearWater1000++;
      if(distUrban!==null&&distUrban<=1000)nearUrban1000++;
      const waterBasin=(t?.cuenca_hidrica_provincial||'Sin cuenca asignada').trim()||'Sin cuenca asignada';
      const bStat=basinStats.get(waterBasin)||{basin:waterBasin,inactive:0,priority1:0,near_water_1000:0,near_urban_1000:0};
      bStat.inactive++;
      if(isPrio1)bStat.priority1++;
      if(distWater!==null&&distWater<=1000)bStat.near_water_1000++;
      if(distUrban!==null&&distUrban<=1000)bStat.near_urban_1000++;
      basinStats.set(waterBasin,bStat);
      const minDist=Math.min(distWater??Infinity,distUrban??Infinity);
      if(focus==='priority1'&&!isPrio1)continue;
      if(focus==='water'&&(distWater===null||(radius!==null&&distWater>radius)))continue;
      if(focus==='urban'&&(distUrban===null||(radius!==null&&distUrban>radius)))continue;
      if(focus==='all'&&radius!==null&&!( (distWater!==null&&distWater<=radius) || (distUrban!==null&&distUrban<=radius) ))continue;
      const exposure=(distWater!==null&&distWater<=500)||(distUrban!==null&&distUrban<=300)||(isPrio1&&minDist<=750)?'alta':minDist<=1000||isPrio1?'media':'base';
      ranked.push({
        id:w.id,name:w.name,lat:w.lat,lon:w.lon,company:w.company||'Sin informar',area:w.area||'Sin informar',basin:w.basin||'Sin informar',state:w.state||'Sin informar',period:w.period||null,
        followup:!!w.followup,has_image:!!w.has_image,has_fracture:!!w.has_fracture,
        priority:prioText||'Sin prioridad asignada',is_priority1:isPrio1,
        field_survey:f?.estado_relevamiento_campo||null,documented_damage:f?.danio_ambiental_documentado||null,legal_case:f?.causa_judicial_documentada||null,
        water_basin:waterBasin,water_body:t?.cuerpo_agua_nombre||null,dist_water_m:distWater,
        urban_name:t?.urbana_nombre||null,dist_urban_m:distUrban,locality_name:t?.localidad_nombre||null,dist_locality_m:distLocality,
        exposure,score:(exposure==='alta'?0:exposure==='media'?1:2)*1e7+(isPrio1?0:1e6)+Math.min(minDist,999999)
      });
    }
    ranked.sort((a,b)=>a.score-b.score||String(a.name).localeCompare(String(b.name)));
    const total=ranked.length,rows=ranked.slice((page-1)*limit,page*limit).map(({score,...rest})=>rest);
    const basins=[...basinStats.values()].sort((a,b)=>b.near_water_1000-a.near_water_1000||b.inactive-a.inactive).slice(0,12);
    return {
      generated_at:new Date().toISOString(),
      prepared_at:d.manifest.prepared_at,
      radius,focus,page,limit,total,
      kpis:{total_wells_scope:wellsRows.length,inactive_total:inactiveTotal,priority_1:priority1Count,near_water_500:nearWater500,near_water_1000:nearWater1000,near_urban_1000:nearUrban1000,with_satellite_ref:withSatRef},
      basins,
      rows,
      matrix:ENVIRONMENTAL_MATRIX,
      scope_note:'Priorización cartográfica y documental basada en el inventario aportado y distancias a capas hídricas/urbanas. Orienta inspecciones y teledetección dirigida; no acredita daño ambiental ni sustituye verificaciones de campo.'
    };
  }
  const all=(db,sql,...args)=>db.prepare(sql).all(...args),one=(db,sql,...args)=>db.prepare(sql).get(...args)||null;
  function catalog(){const d=dataset();return {countries:[{id:'AR',name:'Argentina'}],sectors:Object.entries(sectors).map(([id,name])=>({id,name,countries:[{id:'AR',name:'Argentina',available:id==='oil'&&!!d,provinces:id==='oil'&&d?['Chubut']:[]}]}))};}
  function summary(sector,country,params){
    if(!sectors[sector]||country!=='AR')invalid('País o sector no disponible.');
    const d=sector==='oil'?dataset():null;if(!d)return {available:false,sector,country:'Argentina'};
    const {where,values}=industryFilter(params);
    const totals=one(d.index,`SELECT COUNT(*) wells,COALESCE(SUM(followup),0) followup,COALESCE(SUM(has_image),0) images,COALESCE(SUM(has_fracture),0) fractured FROM wells ${where}`,...values);
    const options=column=>all(d.index,`SELECT DISTINCT ${column} value FROM wells WHERE ${column} IS NOT NULL AND ${column}<>'' ORDER BY ${column}`).map(r=>r.value);
    return {available:true,sector,country:'Argentina',province:'Chubut',totals,dataset_totals:d.manifest.stats,prepared_at:d.manifest.prepared_at,imported_at:d.manifest.imported_at,options:{states:options('state'),companies:options('company'),basins:options('basin'),areas:options('area')},states:all(d.index,`SELECT state,COUNT(*) n FROM wells ${where} GROUP BY state ORDER BY n DESC`,...values),periods:all(d.source,'SELECT anio year,mes month,COUNT(*) n FROM declaraciones_mensuales_2026 GROUP BY anio,mes ORDER BY CAST(anio AS INTEGER),CAST(mes AS INTEGER)'),files:d.manifest.files.map(({kind,name,bytes,sha256,original_sha256,preservation})=>({kind,name,bytes,sha256,original_sha256,preservation}))};
  }
  function requireData(){const d=dataset();if(!d)throw Object.assign(Error('Todavía no hay un conjunto de datos importado.'),{status:404});return d;}
  function wells(params){const d=requireData(),{where,values}=industryFilter(params),page=integer(params.get('page'),1,1,1000000),limit=integer(params.get('limit'),50,1,100);const total=one(d.index,`SELECT COUNT(*) n FROM wells ${where}`,...values).n;return {rows:all(d.index,`SELECT * FROM wells ${where} ORDER BY name,id LIMIT ? OFFSET ?`,...values,limit,(page-1)*limit),page,limit,total};}
  function map(params){
    const d=requireData(),filter=industryFilter(params),zoom=integer(params.get('zoom'),6,1,19);
    let bounds=[d.manifest.stats.west,d.manifest.stats.south,d.manifest.stats.east,d.manifest.stats.north];
    if(params.has('bbox')){bounds=params.get('bbox').split(',').map(Number);if(bounds.length!==4||bounds.some(n=>!Number.isFinite(n))||bounds[0]<-180||bounds[2]>180||bounds[1]<-90||bounds[3]>90||bounds[0]>=bounds[2]||bounds[1]>=bounds[3])invalid('Extensión de mapa inválida.');}
    const where=filter.where+(filter.where?' AND ':'WHERE ')+'lon>=? AND lat>=? AND lon<=? AND lat<=?',values=[...filter.values,...bounds];
    const total=one(d.index,`SELECT COUNT(*) n FROM wells ${where}`,...values).n;
    if(total<=1000)return {type:'points',total,features:all(d.index,`SELECT id,name,lat,lon,state,company,period,followup,has_image FROM wells ${where}`,...values)};
    let cell=360/(2**Math.min(zoom,16)*16),groups;
    for(let i=0;i<12;i++){
      groups=all(d.index,`SELECT CAST((lon+180)/? AS INTEGER) gx,CAST((lat+90)/? AS INTEGER) gy,COUNT(*) n,AVG(lat) lat,AVG(lon) lon,SUM(followup) followup,MIN(id) id,MIN(name) name FROM wells ${where} GROUP BY gx,gy`,cell,cell,...values);
      if(groups.length<=1000)break;cell*=2;
    }
    return {type:'clusters',total,features:groups};
  }
  function detail(id){
    const d=requireData(),record=one(d.index,'SELECT * FROM wells WHERE id=?',id);if(!record)return null;
    const latest=one(d.source,'SELECT * FROM ultima_declaracion_chubut WHERE idpozo=? LIMIT 1',id);if(latest)delete latest.idusuario;
    return {record,inventory:one(d.source,'SELECT * FROM pozos WHERE id_pozo=?',id),latest,geography:one(d.source,'SELECT * FROM atributos_geograficos WHERE id_pozo=?',id),territory:one(d.source,'SELECT * FROM relaciones_territoriales_chubut WHERE id_pozo=?',id),followup:one(d.source,'SELECT * FROM seguimiento_inactivos WHERE id_pozo=?',id),image:one(d.source,'SELECT escena_id,fecha_adquisicion,resolucion_m,ancho_pixeles,alto_pixeles,nubosidad_recorte_pct,control_calidad FROM imagenes_iniciales_satelitales WHERE id_pozo=?',id),history:all(d.source,'SELECT fecha,tipo_evento,descripcion,fuente_url,calidad FROM historial WHERE id_pozo=? ORDER BY fecha DESC LIMIT 200',id),fractures:all(d.source,'SELECT fecha_inicio,fecha_fin,cantidad_fracturas,agua_inyectada_m3,arena_nacional_t,arena_importada_t,control_fechas,empresa_informante FROM fracturas_declaradas WHERE id_pozo=? ORDER BY fecha_inicio DESC LIMIT 100',id),area_history:all(d.source,'SELECT * FROM responsabilidades_areas WHERE area_inventario=? ORDER BY fecha_hecho DESC',record.area)};
  }
  function zones(params){
    const d=requireData(),{where,values}=industryFilter(params),groups=new Map();
    for(const r of all(d.index,`SELECT area,lon,lat FROM wells ${where}`,...values)){
      if(!r.area||!Number.isFinite(r.lon)||!Number.isFinite(r.lat))continue;
      if(!groups.has(r.area))groups.set(r.area,[]);groups.get(r.area).push([r.lon,r.lat]);
    }
    const features=[...groups].sort(([a],[b])=>a.localeCompare(b)).flatMap(([name,coords])=>{
      const ring=locationEnvelope(coords);return ring?[{type:'Feature',properties:{name,sector:'oil',wells:coords.length,boundary:'Contorno orientativo de ubicaciones; no es un límite de concesión'},geometry:{type:'Polygon',coordinates:[ring]}}]:[];
    });
    return {type:'FeatureCollection',features:mergeSectorZones(features)};
  }
  function sources(){const d=requireData();return {summary:all(d.source,'SELECT * FROM resumen_actualizacion'),sources:all(d.source,'SELECT * FROM vista_fuentes_chubut'),notes:all(d.source,'SELECT * FROM pendientes_documentales'),metadata:d.manifest.metadata,layers:all(d.source,'SELECT capa,COUNT(*) n FROM capas_territoriales_chubut GROUP BY capa')};}
  function layer(name){const d=requireData();if(!['spia_cuencas','urbanas','spia_aguas','localidades','rios'].includes(name))invalid('Capa no disponible.');return {type:'FeatureCollection',features:all(d.source,'SELECT gid,nombre,geometria_geojson,fuente_id FROM capas_territoriales_chubut WHERE capa=?',name).flatMap(r=>{try{const g=JSON.parse(r.geometria_geojson);return [{type:'Feature',geometry:g.type==='Feature'?g.geometry:g,properties:{id:r.gid,name:r.nombre,source:r.fuente_id,layer:name}}];}catch{return [];}})};}
  function image(id){const d=requireData(),r=one(d.source,'SELECT imagen_jpeg FROM imagenes_iniciales_satelitales WHERE id_pozo=?',id);if(!r)return null;const bytes=Buffer.from(r.imagen_jpeg);return bytes[0]===255&&bytes[1]===216&&bytes.length<2*1024*1024?bytes:null;}
  function report(params){
    const d=requireData(),s=summary('oil','AR',params),{where,values}=industryFilter(params);
    const grouped=column=>all(d.index,`SELECT COALESCE(NULLIF(${column},''),'Sin informar') label,COUNT(*) value FROM wells ${where} GROUP BY ${column} ORDER BY value DESC,label`,...values);
    return {title:'Inventario petrolero · Argentina / Chubut',generated_at:new Date().toISOString(),period:{label:'Actualización declarada: '+(s.prepared_at||'Sin informar')},scope:[params.get('company')||'Todas las empresas',params.get('area')||'Todas las áreas'].join(' · '),options:{companies:s.options.companies,areas:s.options.areas},
      notes:['Reporte del inventario aportado de Chubut; no representa todo el territorio argentino ni una serie en tiempo real. No se aplica un período móvil a este conjunto.','Seguimiento documental, imágenes y fracturas declaradas no acreditan daño ambiental, titularidad ni inspección actual. Se mantienen los alcances de la base aportada.'],
      metrics:[{label:'Pozos',value:s.totals.wells,hint:'Inventario de la selección'},{label:'Con seguimiento',value:s.totals.followup,hint:'Ficha documental'},{label:'Referencias satelitales',value:s.totals.images,hint:'Imágenes aportadas'},{label:'Con fractura declarada',value:s.totals.fractured,hint:'Pozos con antecedentes aportados'}],
      charts:[{title:'Estados declarados',rows:grouped('state')},{title:'Empresas informantes',rows:grouped('company')},{title:'Cuencas petroleras',rows:grouped('basin')},{title:'Áreas con más pozos',rows:grouped('area').slice(0,10)}],
      table:{columns:[['area','Área'],['wells','Pozos'],['followup','Con seguimiento'],['images','Con imagen'],['fractured','Con fractura declarada']],rows:all(d.index,`SELECT COALESCE(NULLIF(area,''),'Sin informar') area,COUNT(*) wells,SUM(followup) followup,SUM(has_image) images,SUM(has_fracture) fractured FROM wells ${where} GROUP BY area ORDER BY wells DESC,area`,...values)}};
  }
  function original(kind){const d=requireData(),file=d.manifest.files.find(f=>f.kind===kind);return file?{path:path.join(d.root,kind==='database'?'source.sqlite':'original-map.html'),name:file.name}:null;}
  return {catalog,summary,wells,map,zones,detail,sources,layer,image,original,report,liabilities,close(){clearInterval(evictTimer);cache?.index.close();cache?.source.close();cache=null;}};
}
export function handleIndustry({store,actor,url,method,send,fail,res,remote=remoteSensingService}){
  if(actor.role!=='superadmin'&&!actor.apps.includes(SATELLITE_APP))fail(403,'No tenés acceso a los paneles sectoriales de Reporte satelital.');
  if(method!=='GET')fail(405,'Los paneles sectoriales permiten consultar los datos aportados.');
  const route=url.pathname.slice('/api/industry/'.length),canDownloadOriginal=['superadmin','admin'].includes(actor.role);
  if(route==='catalog')return send(200,{...store.catalog(),canDownloadOriginal});
  const parts=route.split('/'),[sector,country,action,id,last]=parts;
  if(!sectors[sector]||country!=='AR')fail(404,'País o sector no disponible.');
  if(action==='summary'&&parts.length===3)return send(200,{...store.summary(sector,country,url.searchParams),canDownloadOriginal});
  if(sector!=='oil')fail(404,'Todavía no hay datos cargados para este sector.');
  if(action==='report'&&parts.length===3)return send(200,store.report(url.searchParams));
  if(action==='liabilities'&&parts.length===3)return send(200,store.liabilities(url.searchParams));
  if(action==='methane'&&parts.length===3){
    const scope=url.searchParams.get('scope')||'argentina';
    return remote.searchMethanePlumes(scope).then(data=>send(200,data));
  }
  if(action==='wells'&&!id)return send(200,store.wells(url.searchParams));
  if(action==='map'&&parts.length===3)return send(200,store.map(url.searchParams));
  if(action==='zones'&&parts.length===3)return send(200,store.zones(url.searchParams));
  if(action==='sources'&&parts.length===3)return send(200,store.sources());
  if(action==='layers'&&id&&parts.length===4)return send(200,store.layer(id));
  if(action==='wells'&&id){
    if(id.length>80)fail(400,'Identificador inválido.');
    if(last==='image'&&parts.length===5){const image=store.image(id);if(!image)fail(404,'El pozo no tiene una referencia satelital disponible.');res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'private, no-store'});return res.end(image);}
    if(last==='remote'&&parts.length===5){
      const detail=store.detail(id);if(!detail)fail(404,'Pozo no encontrado.');
      return remote.analyzeWellOptical({wellId:detail.record.id,lat:detail.record.lat,lon:detail.record.lon}).then(data=>send(200,data));
    }
    if(last==='remote-image'&&parts.length===5){
      const detail=store.detail(id);if(!detail)fail(404,'Pozo no encontrado.');
      const itemId=url.searchParams.get('item')||'',mode=url.searchParams.get('mode')||'rgb';
      return remote.fetchWellOpticalImage({lat:detail.record.lat,lon:detail.record.lon,itemId,mode}).then(buf=>{res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'private, max-age=3600'});return res.end(buf);});
    }
    if(parts.length===4){const detail=store.detail(id);if(!detail)fail(404,'Pozo no encontrado.');return send(200,detail);}
  }
  if(action==='files'&&parts.length===4){
    if(!canDownloadOriginal)fail(403,'Solo un administrador puede descargar los archivos originales.');
    if(!['database','map'].includes(id))fail(404,'Archivo no encontrado.');
    const file=store.original(id);if(!file)fail(404,'Archivo no disponible.');
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="AITUE-Chubut.${id==='database'?'sqlite':'html'}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,'Content-Length':statSync(file.path).size,'Cache-Control':'private, no-store','Content-Security-Policy':"sandbox; default-src 'none'"});
    const stream=createReadStream(file.path);stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());return stream.pipe(res);
  }
  fail(404,'Consulta sectorial no encontrada.');
}

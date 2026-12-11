import { mountReports } from './reports.js';
import { mountExposure } from './exposure.js';
import { mountIndustry } from './industry.js';
import { mapAreaCopies } from './satellite-geometry.js';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=v=>Number.isFinite(Number(v))&&v!==null?new Intl.NumberFormat('es-AR',{maximumFractionDigits:2}).format(Number(v)):'—';
const date=v=>v?new Date(v).toLocaleString('es-AR',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}):'Sin datos';
const shortDate=v=>v?String(v).slice(0,10).split('-').reverse().join('/'):'—';
const fmtSigned=v=>Number.isFinite(Number(v))&&v!==null?`${Number(v)>0?'+':''}${num(v)}`:'—';
const types={fire:['Incendios','#dc5a32'],storm:['Tormentas y ciclones','#7262bc'],flood:['Inundaciones','#228eae'],earthquake:['Sismos','#bc8b32'],volcano:['Volcanes','#ba4966'],drought:['Sequías','#8d773a'],other:['Otros fenómenos','#647b91']};
const levels={red:'Roja',orange:'Naranja',green:'Verde',unknown:'Sin clasificación'};
const weatherText=s=>{const id=s?.split('_')[0]||'';return ({clearsky:'Despejado',fair:'Mayormente despejado',partlycloudy:'Parcialmente nublado',cloudy:'Nublado',fog:'Niebla'})[id]||(id.includes('thunder')?'Tormentas':id.includes('snow')?'Nieve':id.includes('sleet')?'Aguanieve':id.includes('rain')?'Lluvias':'Pronóstico disponible');};
const compass=d=>Number.isFinite(d)?['N','NE','E','SE','S','SO','O','NO'][Math.round(d/45)%8]:'—';
const distance=(a,b)=>{const rad=v=>v*Math.PI/180;const x=Math.sin(rad(b.lat-a.lat)/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(rad(b.lon-a.lon)/2)**2;return 6371*2*Math.asin(Math.min(1,Math.sqrt(x)));};
const REGIONS={
  world:{label:'Mundo',center:[12,-20],zoom:2.5},
  argentina:{label:'Argentina',center:[-38.5,-65.0],zoom:4.5},
  chubut:{label:'Chubut',center:[-44.5,-68.2],zoom:7},
  vacamuerta:{label:'Vaca Muerta',center:[-38.4,-68.8],zoom:8},
  espana:{label:'España',center:[40.2,-3.7],zoom:6},
};
export function mountSatellite(container,{api,toast}){
  let alive=true,map,basemaps={},activeBasemap='satellite',markers,resizeObserver,selectedMarker,selected=null,data=null,busy=false,weatherVersion=0,remoteVersion=0,searchVersion=0,shown=24;
  let inspectTab='weather',measureMode=false,measurePoints=[],measureLayer=null,eventsVisible=true;
  const overlayCache=new Map(),overlayLayers=new Map();
  const filters={category:'',level:'',source:'',text:'',nearby:false};
  const eventLayers=new Map();let mapMode='areas',referenceKm=50,section='world',industryDispose=()=>{},mapStarting=false;
  const sectorNames={world:'Mapa interactivo',dashboard:'Dashboard y reportes',exposure:'Eventos y unidades',oil:'Petrolera',mining:'Mineras',agriculture:'Agrícola',nuclear:'Nuclear',renewable:'Renovable'};
  const $=s=>container.querySelector(s);
  container.classList.add('satellite-app');
  container.innerHTML=`<div class="page-head sat-heading"><div><div class="eyebrow">AITUE CENTRAL / OBSERVACIÓN GLOBAL</div><h1>Reporte satelital</h1><p class="muted">Mapa interactivo multi-capa con eventos naturales, clima, Sentinel-2 (NDVI/NDWI), plumas de metano NASA EMIT y zonas petroleras.</p></div><div class="sat-head-actions"><span class="sat-auto"><i></i>Consulta automática · 5 min</span><button class="btn secondary" id="sat-refresh">↻ Actualizar</button></div></div>
  <nav class="sat-sector-tabs" aria-label="Paneles de Reporte satelital">${Object.entries(sectorNames).map(([id,name])=>`<button type="button" data-sat-sector="${id}" aria-pressed="${id==='world'}">${name}</button>`).join('')}</nav><div id="sat-monitoring" class="sat-monitoring">
  <section class="sat-metrics" id="sat-metrics" aria-label="Resumen mundial"><div>Conectando con las fuentes de información…</div></section>
  <div class="sat-workspace"><section class="card sat-map-card"><div class="sat-map-head"><div><span class="eyebrow">VISOR GEOESPACIAL INTERACTIVO</span><h2>Mapa satelital</h2></div><div class="sat-map-buttons"><button type="button" class="small-btn" id="sat-locate">◎ Mi ubicación</button><button type="button" class="small-btn" id="sat-fit-events">Encuadrar eventos</button><button type="button" class="small-btn" id="sat-measure" aria-pressed="false">Medir distancia</button><button type="button" class="small-btn" id="sat-expand" aria-pressed="false">Ampliar mapa</button></div></div>
  <div class="sat-map-toolbar" aria-label="Controles de mapa base y regiones">
    <div class="sat-basemap-group" role="group" aria-label="Mapa base">
      <button type="button" class="sat-chip-btn" data-basemap="satellite" aria-pressed="true">Satélite HD</button>
      <button type="button" class="sat-chip-btn" data-basemap="streets" aria-pressed="false">Calles</button>
      <button type="button" class="sat-chip-btn" data-basemap="topo" aria-pressed="false">Topográfico</button>
      <button type="button" class="sat-chip-btn" data-basemap="dark" aria-pressed="false">Oscuro / Radar</button>
    </div>
    <div class="sat-region-group" role="group" aria-label="Saltos rápidos">
      ${Object.entries(REGIONS).map(([k,r])=>`<button type="button" class="sat-chip-btn" data-region="${k}">${r.label}</button>`).join('')}
    </div>
  </div>
  <div class="sat-gis-layers" aria-label="Capas interactivas">
    <span>Capas activas:</span>
    <label><input type="checkbox" id="sat-layer-events" checked>Eventos naturales</label>
    <label style="color:#b45309"><input type="checkbox" data-gis-layer="oil_zones">Zonas petroleras (Chubut)</label>
    <label style="color:#7e22ce"><input type="checkbox" data-gis-layer="methane">Plumas CH₄ (NASA EMIT)</label>
    <label style="color:#0369a1"><input type="checkbox" data-gis-layer="spia_cuencas">Cuencas hídricas</label>
    <label style="color:#0284c7"><input type="checkbox" data-gis-layer="spia_aguas">Cuerpos de agua</label>
  </div>
  <div class="sat-map-filters" aria-label="Filtros de eventos"><span class="sat-filter-title">FILTRO DE EVENTOS NATURALES</span><div class="sat-map-chips"><button type="button" class="sat-filter-chip" data-map-category="" aria-pressed="true">Todos</button>${Object.entries(types).map(([key,[label]])=>`<button type="button" class="sat-filter-chip" data-map-category="${key}" aria-pressed="false"><i class="sat-dot sat-${key}"></i>${label}</button>`).join('')}</div><div class="sat-map-options"><div><label for="sat-map-mode">Visualización</label><select id="sat-map-mode"><option value="areas">Zonas demarcadas</option><option value="points">Solo centros</option></select></div><div><label for="sat-reference-radius">Radio de referencia</label><select id="sat-reference-radius"><option value="10">10 km</option><option value="25">25 km</option><option value="50" selected>50 km</option><option value="100">100 km</option><option value="250">250 km</option></select></div><span id="sat-map-count" role="status">Consultando eventos…</span></div></div>
  <div class="sat-measure-banner" id="sat-measure-banner" hidden><span id="sat-measure-text">Modo medición activo: hacé clic en dos o más puntos del mapa para calcular la distancia.</span><div class="sat-tool-group"><button type="button" class="small-btn" id="sat-measure-clear">Limpiar puntos</button><button type="button" class="small-btn" id="sat-measure-exit">Salir de medición</button></div></div>
  <div class="sat-map-wrap"><div id="sat-map" role="region" aria-label="Mapa satelital interactivo"><div class="sat-map-loading">Preparando mapa interactivo…</div></div><div class="sat-hud-coords" id="sat-hud-coords">Mové el cursor sobre el mapa · Zoom —</div></div>
  <div class="sat-map-note" id="sat-map-note">Rueda del mouse o pellizco para zoom · Arrastrá para explorar · Hacé clic en cualquier punto para consultar Clima y Sentinel-2 (NDVI / NDWI) en vivo.</div><div class="sat-map-area-legend"><span><i class="sat-area-key"></i>Área publicada por la fuente</span><span><i class="sat-reference-key"></i>Radio de referencia · no es un área afectada medida</span></div><div id="sat-area-status" class="sat-area-status" role="status"></div><div class="sat-map-legend">${Object.entries(types).map(([key,[label]])=>`<span><i class="sat-dot sat-${key}"></i>${label}</span>`).join('')}</div></section>
  <aside class="card sat-weather"><div class="card-heading"><h2>Inspector de punto</h2><span class="sat-mini">CLIMA + SENTINEL-2</span></div><form id="sat-search-form" class="sat-search-form"><label for="sat-place">Buscar ciudad, yacimiento o zona</label><div><input id="sat-place" name="place" required minlength="3" maxlength="120" placeholder="Ej. Comodoro Rivadavia, Chubut" autocomplete="off"><button class="btn" type="submit">Buscar</button></div></form><div id="sat-search-results" aria-live="polite"></div>
  <div class="sat-inspect-tabs" role="tablist"><button type="button" role="tab" data-inspect="weather" aria-selected="true">Clima y vientos</button><button type="button" role="tab" data-inspect="remote" aria-selected="false">Sentinel-2 (NDVI/NDWI)</button></div>
  <div id="sat-weather" aria-live="polite"><div class="sat-weather-empty"><div class="sat-compass" aria-hidden="true">◎</div><h3>Tocá cualquier punto del mapa</h3><p>Consultá clima, viento, lluvia y análisis satelital Sentinel-2 (NDVI / NDWI) + plumas NASA EMIT en tiempo real.</p></div></div>
  <div id="sat-remote" class="sat-point-remote" aria-live="polite" hidden><div class="sat-weather-empty" style="padding:24px 8px"><div class="sat-compass" aria-hidden="true">◈</div><h3>Análisis Sentinel-2 (10 m)</h3><p>Hacé clic en cualquier punto del mapa o buscá una ubicación para calcular mapas reales RGB, NDVI (estrés vegetal) y NDWI (agua/humedad).</p></div></div></aside></div>
  <section class="sat-events-section"><div class="sat-section-title"><div><div class="eyebrow">SEGUIMIENTO DE FENÓMENOS</div><h2>Eventos y alertas reportados</h2><p>Últimos 7 días · Reportes de distintas fuentes; un fenómeno puede tener más de un registro.</p></div><button class="small-btn" id="sat-nearby" disabled aria-pressed="false">A 500 km del punto seleccionado</button></div><div class="sat-filters"><div><label for="sat-category">Fenómeno</label><select id="sat-category"><option value="">Todos los fenómenos</option>${Object.entries(types).map(([key,[label]])=>`<option value="${key}">${label}</option>`).join('')}</select></div><div><label for="sat-level">Nivel de la fuente</label><select id="sat-level"><option value="">Todos los niveles</option>${Object.entries(levels).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></div><div><label for="sat-source">Fuente</label><select id="sat-source"><option value="">Todas las fuentes</option><option value="gdacs">GDACS</option><option value="eonet">NASA EONET</option><option value="usgs">USGS</option></select></div><div><label for="sat-event-search">Buscar reporte</label><input id="sat-event-search" placeholder="Nombre, país o descripción…"></div></div><div id="sat-events" aria-live="polite"><div class="empty">Consultando reportes…</div></div><button class="btn secondary sat-more" id="sat-more" hidden>Ver más reportes</button></section>
  <section class="card sat-sources"><div class="card-heading"><h2>Fuentes y actualización</h2><small id="sat-last-check">Esperando primera consulta</small></div><div id="sat-source-status"></div><div class="sat-disclaimer">Las fuentes tienen distintas frecuencias y demoras. EONET cataloga eventos; no es una detección exhaustiva de focos de calor. USGS muestra sismos de magnitud 2,5 o superior. Los índices Sentinel-2 (Planetary Computer) y plumas NASA EMIT son herramientas de teledetección y no reemplazan inspecciones de campo ni alertas oficiales.</div></section></div><section id="sat-industry" class="sat-industry-panel" hidden></section>`;

  function matches(){return (data?.events||[]).filter(e=>(!filters.category||e.category===filters.category)&&(!filters.level||e.level===filters.level)&&(!filters.source||e.source_id===filters.source)&&(!filters.text||`${e.title} ${e.country||''} ${e.description}`.toLowerCase().includes(filters.text))&&(!filters.nearby||selected&&distance(selected,e)<=500));}
  function setInspectTab(tab){
    inspectTab=tab;
    container.querySelectorAll('[data-inspect]').forEach(b=>b.setAttribute('aria-selected',String(b.dataset.inspect===tab)));
    $('#sat-weather').hidden=tab!=='weather';
    $('#sat-remote').hidden=tab!=='remote';
    if(tab==='remote'&&selected&&!$('#sat-remote').dataset.loadedFor?.startsWith(`${selected.lat.toFixed(3)},${selected.lon.toFixed(3)}`)){
      renderPointRemotePrompt(selected);
    }
  }
  container.querySelectorAll('[data-inspect]').forEach(b=>b.onclick=()=>setInspectTab(b.dataset.inspect));

  function renderPointRemotePrompt(place){
    $('#sat-remote').dataset.loadedFor='';
    $('#sat-remote').innerHTML=`<div class="sat-weather-place" style="padding:0 0 12px"><span>PUNTO SELECCIONADO</span><h3>${esc(place.name||'Ubicación del mapa')}</h3><small>${num(place.lat)}°, ${num(place.lon)}°</small></div><p class="hint" style="margin:0 0 14px">Consultá escenas despejadas de Sentinel-2 L2A (10 m) de los últimos 24 meses, mapas reales RGB / NDVI / NDWI y cruce con plumas NASA EMIT CH₄.</p><button type="button" class="btn" id="sat-run-point-remote" style="width:100%">Analizar este punto con Sentinel-2</button><div id="sat-point-remote-body"></div>`;
    $('#sat-run-point-remote').onclick=()=>analyzeSelectedPoint(place);
  }

  async function analyzeSelectedPoint(place){
    const version=++remoteVersion;
    const btn=$('#sat-run-point-remote');
    const body=$('#sat-point-remote-body');
    if(btn){btn.disabled=true;btn.textContent='Consultando Sentinel-2 y NASA EMIT…';}
    if(body)body.innerHTML='<div class="sat-weather-loading" style="padding:16px 0">Calculando NDVI, NDWI y escenas despejadas…</div>';
    try{
      const r=await api(`satellite/point-remote?lat=${place.lat}&lon=${place.lon}`);
      if(!alive||version!==remoteVersion)return;
      $('#sat-remote').dataset.loadedFor=`${place.lat.toFixed(3)},${place.lon.toFixed(3)}`;
      if(!r.scenes.length){body.innerHTML='<p class="hint">No se encontraron escenas Sentinel-2 despejadas (&lt;30% nubes) para estas coordenadas.</p>';return;}
      let idx=0;
      const draw=()=>{
        const sc=r.scenes[idx];
        const imgUrl=mode=>`/api/satellite/point-remote-image?lat=${place.lat}&lon=${place.lon}&item=${encodeURIComponent(sc.id)}&mode=${mode}`;
        const dNdviCls=r.delta_ndvi!==null?(r.delta_ndvi<=-0.04?'neg':r.delta_ndvi>=0.04?'pos':''):'';
        const dNdwiCls=r.delta_ndwi!==null?(r.delta_ndwi>=0.04?'pos':r.delta_ndwi<=-0.04?'neg':''):'';
        body.innerHTML=`
          <div style="margin-top:12px"><label for="sat-pt-scene" style="font-size:10px;color:#52687e">Escena Sentinel-2 (${r.scenes.length} disponibles)</label><select id="sat-pt-scene" style="font-size:11px;height:36px">${r.scenes.map((s,i)=>`<option value="${i}" ${i===idx?'selected':''}>${shortDate(s.datetime)} · ${esc(s.platform)} · ${num(s.cloud_cover)}% nubes</option>`).join('')}</select></div>
          <div class="sat-point-kpis">
            <span class="sat-point-pill">NDVI: ${sc.ndvi?num(sc.ndvi.mean):'—'}</span>
            <span class="sat-point-pill">NDWI: ${sc.ndwi?num(sc.ndwi.mean):'—'}</span>
            ${r.delta_ndvi!==null?`<span class="sat-point-pill ${dNdviCls}">Δ NDVI: ${fmtSigned(r.delta_ndvi)}</span>`:''}
            ${r.delta_ndwi!==null?`<span class="sat-point-pill ${dNdwiCls}">Δ NDWI: ${fmtSigned(r.delta_ndwi)}</span>`:''}
            <span class="sat-point-pill ${r.methane.nearby_count?'neg':''}">CH₄ (50 km): ${r.methane.checked?r.methane.nearby_count:'—'}</span>
          </div>
          <div class="sat-point-remote-grid">
            <article class="sat-point-remote-card"><header><strong>Color real (RGB 10 m)</strong><span>${shortDate(sc.datetime)}</span></header><img src="${imgUrl('rgb')}" alt="Sentinel-2 RGB" loading="lazy"><small>Recorte ~3×3 km centrado en el punto seleccionado.</small></article>
            <article class="sat-point-remote-card"><header><strong>Estrés vegetal (NDVI)</strong><span>${sc.ndvi?num(sc.ndvi.mean):'—'}</span></header><img src="${imgUrl('ndvi')}" alt="Sentinel-2 NDVI" loading="lazy"><small>Rojo = suelo desnudo/estrés · Verde = vegetación activa.</small></article>
            <article class="sat-point-remote-card"><header><strong>Agua / Humedad (NDWI)</strong><span>${sc.ndwi?num(sc.ndwi.mean):'—'}</span></header><img src="${imgUrl('ndwi')}" alt="Sentinel-2 NDWI" loading="lazy"><small>Azul = agua superficial / humedad.</small></article>
          </div>
          <p class="sat-weather-credit" style="padding:10px 0 0">${esc(r.note)}</p>`;
        body.querySelector('#sat-pt-scene').onchange=e=>{idx=Number(e.target.value);draw();};
      };
      draw();
    }catch(err){
      if(alive&&version===remoteVersion&&body)body.innerHTML=`<p class="error" style="margin-top:10px">${esc(err.message)}</p>`;
    }finally{
      if(alive&&btn){btn.disabled=false;btn.textContent='Actualizar análisis Sentinel-2';}
    }
  }

  function updateMeasureUi(){
    const banner=$('#sat-measure-banner');
    if(!banner)return;
    banner.hidden=!measureMode;
    $('#sat-measure')?.setAttribute('aria-pressed',String(measureMode));
    $('#sat-measure')?.classList.toggle('measure-on',measureMode);
    $('#sat-map')?.classList.toggle('sat-measuring',measureMode);
    measureLayer?.clearLayers();
    if(!measurePoints.length){
      $('#sat-measure-text').textContent='Modo medición activo: hacé clic en dos o más puntos del mapa para calcular la distancia.';
      return;
    }
    let totalKm=0;
    for(let i=0;i<measurePoints.length;i++){
      const p=measurePoints[i];
      if(i>0)totalKm+=distance(measurePoints[i-1],p);
      L.circleMarker([p.lat,p.lon],{radius:5,color:'#fff',weight:2,fillColor:'#ea580c',fillOpacity:1}).bindTooltip(`Punto ${i+1}`).addTo(measureLayer);
    }
    if(measurePoints.length>1){
      L.polyline(measurePoints.map(p=>[p.lat,p.lon]),{color:'#ea580c',weight:3,dashArray:'6 4'}).addTo(measureLayer);
      const label=totalKm<1?`${Math.round(totalKm*1000)} m`:`${num(totalKm)} km`;
      $('#sat-measure-text').textContent=`Distancia medida (${measurePoints.length} puntos): ${label}`;
    }else{
      $('#sat-measure-text').textContent='Punto 1 fijado. Hacé clic en un segundo punto para medir la distancia.';
    }
  }

  function worldView(){if(!map||!$('#sat-map').clientWidth)return;map.flyTo([12,-20],2.5,{duration:.6});}
  function fitEvents(){if(!map||!eventLayers.size)return;const bounds=L.latLngBounds([]);for(const layer of eventLayers.values()){const b=layer.getBounds();if(b.isValid())bounds.extend(b);}if(bounds.isValid())map.fitBounds(bounds,{padding:[28,28],maxZoom:8,animate:true});}
  function selectEvent(e){const layer=eventLayers.get(e.id);if(map&&layer?.getBounds().isValid())map.fitBounds(layer.getBounds(),{padding:[28,28],maxZoom:8,animate:true});else map?.flyTo([e.lat,e.lon],6,{duration:.6});inspectPoint({lat:e.lat,lon:e.lon,name:'Punto de referencia del suceso',event_title:e.title});}
  function popup(e,detail){const box=document.createElement('div');box.className='sat-popup';box.innerHTML=`<small>${esc(e.source)} · ${esc(types[e.category][0])}</small><strong>${esc(e.title)}</strong><span>${date(e.updated)} · ${levels[e.level]}</span><p class="sat-area-detail">${esc(detail)}</p><button type="button" class="small-btn">Inspeccionar clima y Sentinel-2</button>${e.url?`<a href="${esc(e.url)}" target="_blank" rel="noopener noreferrer">Ver reporte de origen ↗</a>`:''}`;box.querySelector('button').onclick=()=>selectEvent(e);return box;}
  function updateMarkers(){if(!map||!markers)return;markers.clearLayers();eventLayers.clear();const list=matches();let published=0,references=0,unavailable=0;
    if(eventsVisible){
      for(const e of list){
        const group=L.featureGroup(),color=types[e.category][1];
        const hasArea=!!e.area?.features?.length;if(hasArea)published++;else references++;if(e.area_status==='unavailable')unavailable++;
        if(mapMode==='areas'&&hasArea){
          for(const feature of e.area.features)for(const geometry of mapAreaCopies(feature.geometry)){
            const detail=`${feature.properties?.label||'Área publicada por la fuente'} · ${date(feature.properties?.time||e.updated)}${e.area_status==='stale'?' · Geometría de una consulta anterior.':''}`;
            const layer=L.geoJSON({type:'Feature',properties:{},geometry},{style:{color,weight:2,fillColor:color,fillOpacity:.18,bubblingMouseEvents:false}});
            layer.bindTooltip(esc(e.title));layer.bindPopup(()=>popup(e,detail));group.addLayer(layer);
          }
        }else if(mapMode==='areas'){
          const layer=L.circle([e.lat,e.lon],{radius:referenceKm*1000,color,weight:1.8,dashArray:'5 4',fillColor:color,fillOpacity:.1,bubblingMouseEvents:false});
          layer.bindTooltip(esc(e.title)+' · Radio de referencia');layer.bindPopup(()=>popup(e,`Radio de referencia de ${referenceKm} km alrededor de la ubicación informada. No representa la extensión afectada; la fuente no publicó un perímetro disponible.`));group.addLayer(layer);
        }
        const center=L.circleMarker([e.lat,e.lon],{radius:mapMode==='points'?(e.level==='red'?7:4.5):3,color:'#fff',weight:1.2,fillColor:color,fillOpacity:1,bubblingMouseEvents:false});
        center.bindTooltip(esc(e.title));center.bindPopup(()=>popup(e,hasArea?'La fuente también publica un área; seleccioná «Zonas demarcadas» para verla.':`Solo ubicación informada. En «Zonas demarcadas» se muestra un radio de referencia configurable.`));group.addLayer(center);
        group.addTo(markers);eventLayers.set(e.id,group);
      }
    }
    $('#sat-map-count').textContent=eventsVisible?`${list.length} reportes en el mapa`:'Capa de eventos oculta';
    $('#sat-area-status').textContent=!eventsVisible?'Activá «Eventos naturales» arriba para ver los fenómenos en el mapa.':mapMode==='points'?'Mostrando centros de referencia. Cambiá a «Zonas demarcadas» para ver los perímetros disponibles.':`${published} reportes con área publicada · ${references} con radio de referencia de ${referenceKm} km.${unavailable?' Algunas geometrías de la fuente no están disponibles.':''}`;
    container.querySelectorAll('[data-map-category]').forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.mapCategory===filters.category)));
    $('#sat-category').value=filters.category;
  }
  function renderEvents(){if(!alive||!data)return;const list=matches();$('#sat-events').innerHTML=`<div class="sat-result-count">${list.length} reportes en esta selección${filters.nearby&&selected?' · Radio de referencia: 500 km':''}</div><div class="sat-event-grid">${list.length?list.slice(0,shown).map(e=>`<article class="sat-event"><div class="sat-event-top"><span class="sat-event-type"><i class="sat-dot sat-${e.category}"></i>${types[e.category][0]}</span><span class="sat-level sat-level-${e.level}">${levels[e.level]}</span></div><h3>${esc(e.title)}</h3><p>${esc(e.description||e.country||e.status)}</p><div class="sat-event-meta"><span>${esc(e.source)}${e.magnitude?' · '+esc(e.magnitude):''}</span><time datetime="${e.updated}">${date(e.updated)}</time></div><div class="sat-event-links"><button class="text-button" data-event="${esc(e.id)}">Ver en mapa ↗</button>${e.url?`<a href="${esc(e.url)}" target="_blank" rel="noopener noreferrer">Fuente ↗</a>`:''}</div><small class="sat-card-area">${e.area?.features?.length?'Área publicada disponible':'Ubicación con radio de referencia'}</small></article>`).join(''):`<div class="empty">${data.sources.every(s=>s.status==='unavailable')?'Las fuentes no están disponibles. Volvé a consultar más tarde.':'No hay reportes que coincidan con los filtros. Esto no implica ausencia de peligro.'}</div>`}</div>`;
    $('#sat-more').hidden=list.length<=shown;$('#sat-events').querySelectorAll('[data-event]').forEach(btn=>btn.onclick=()=>{selectEvent(data.events.find(e=>e.id===btn.dataset.event));$('#sat-map').scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth',block:'center'});});updateMarkers();
  }
  async function loadEvents(manual=false){if(!alive||section!=='world'||busy)return;busy=true;$('#sat-refresh').disabled=true;$('#sat-refresh').textContent='Consultando…';try{
    const result=await api('satellite/events');if(!alive)return;data=result;
    const values=[['Reportes mundiales',data.events.length,'Ventana de los últimos 7 días'],['Incendios reportados',data.events.filter(e=>e.category==='fire').length,'Registros publicados por las fuentes'],['Nivel naranja / rojo',data.events.filter(e=>['orange','red'].includes(e.level)).length,'Clasificación de la fuente de origen'],['Fuentes disponibles',`${data.sources.filter(s=>s.status==='ok').length} / ${data.sources.length}`,'NASA EONET · GDACS · USGS']];
    $('#sat-metrics').innerHTML=values.map(([label,value,hint])=>`<article><span>${label}</span><strong>${value}</strong><small>${hint}</small></article>`).join('');
    $('#sat-source-status').innerHTML=data.sources.map(s=>`<div class="sat-source"><div><a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.name)} ↗</a><span>${s.count} reportes · Consulta: ${date(s.fetched_at)}</span></div><strong class="sat-source-${s.status}">${({ok:'Disponible',stale:'Datos anteriores · sin conexión',unavailable:'No disponible'})[s.status]}</strong></div>`).join('');
    $('#sat-last-check').textContent='Panel consultado: '+date(data.checked_at);renderEvents();if(manual)toast(data.partial?'Panel actualizado con disponibilidad parcial.':'Panel actualizado.');
  }catch(error){if(alive){$('#sat-events').textContent=error.message;if(manual)toast(error.message);}}finally{busy=false;if(alive){$('#sat-refresh').disabled=false;$('#sat-refresh').textContent='↻ Actualizar';}}
  }
  function inspectPoint(place){
    selected=place;
    if(map){
      if(selectedMarker)selectedMarker.remove();
      selectedMarker=L.circleMarker([place.lat,place.lon],{radius:10,color:'#0c234a',weight:2.5,fillColor:'#00cbb7',fillOpacity:.6}).addTo(map);
      const pop=document.createElement('div');
      pop.className='sat-popup';
      pop.innerHTML=`<small>PUNTO SELECCIONADO</small><strong>${esc(place.name||'Coordenada del mapa')}</strong><span>${Number(place.lat).toFixed(4)}°, ${Number(place.lon).toFixed(4)}°</span><button type="button" class="small-btn" data-pop-s2>Analizar Sentinel-2 (NDVI/NDWI)</button><button type="button" class="small-btn" data-pop-copy>Copiar coordenadas</button>`;
      pop.querySelector('[data-pop-s2]').onclick=()=>{setInspectTab('remote');analyzeSelectedPoint(place);};
      pop.querySelector('[data-pop-copy]').onclick=()=>{navigator.clipboard?.writeText(`${place.lat}, ${place.lon}`).then(()=>toast('Coordenadas copiadas.')).catch(()=>{});};
      selectedMarker.bindPopup(pop).openPopup();
    }
    showWeather(place);
    renderPointRemotePrompt(place);
  }
  async function showWeather(place){
    if(!alive)return;const version=++weatherVersion;
    $('#sat-nearby').disabled=false;$('#sat-weather').innerHTML=`<div class="sat-weather-loading">Consultando clima de ${esc(place.name||'este punto')}…</div>`;renderEvents();
    try{const w=await api(`satellite/weather?lat=${place.lat}&lon=${place.lon}`);if(!alive||version!==weatherVersion)return;
      const c=w.current,fields=[['Viento',num(c.wind)+' km/h',`Desde ${compass(c.direction)} · ${num(c.direction)}°`],['Ráfagas',c.gust===null?'Sin datos':num(c.gust)+' km/h','Según disponibilidad regional'],['Humedad',num(c.humidity)+'%','Humedad relativa'],['Precipitación',num(c.precipitation)+' mm',`Acumulado previsto · ${c.precipitation_hours} h`],['Presión',num(c.pressure)+' hPa','Al nivel del mar'],['Nubosidad',num(c.cloud)+'%','Cobertura prevista']];
      $('#sat-weather').innerHTML=`<div class="sat-weather-place"><span>PUNTO SELECCIONADO</span><h3>${esc(place.name||'Ubicación del mapa')}</h3>${place.event_title?`<p class="sat-weather-event" title="${esc(place.event_title)}">${esc(place.event_title)}</p>`:''}<small>${Number(place.lat).toFixed(4).replace('.',',')}°, ${Number(place.lon).toFixed(4).replace('.',',')}°</small></div>${w.status==='stale'?'<div class="sat-stale">Fuente sin conexión. Se muestra la última consulta guardada.</div>':''}<div class="sat-temperature"><strong>${num(c.temperature)}<small>°C</small></strong><div>${weatherText(c.symbol)}<span>Pronóstico para ${date(c.time)}</span></div></div><div class="sat-weather-fields">${fields.map(([label,value,hint])=>`<div><span>${label}</span><strong>${value}</strong><small>${hint}</small></div>`).join('')}</div><div class="sat-wind-title"><h3>Viento · próximas 24 h</h3><small>km/h · horas UTC</small></div>${windChart(w.hourly)}<p class="sat-weather-credit">Pronóstico de <a href="${w.url}" target="_blank" rel="noopener noreferrer">MET Norway</a> · <a href="${w.license}" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>.</p>`;
    }catch(error){if(alive&&version===weatherVersion)$('#sat-weather').innerHTML=`<div class="sat-weather-loading">${esc(error.message)}<br><button class="small-btn" id="sat-weather-retry">Reintentar</button></div>`;$('#sat-weather-retry')?.addEventListener('click',()=>showWeather(place));}
  }
  function windChart(rows){const valid=rows.filter(r=>Number.isFinite(r.wind));if(!valid.length)return '<p class="hint">Sin pronóstico de viento disponible.</p>';const max=Math.max(10,...valid.map(r=>r.wind)),n=rows.length;return `<svg class="sat-wind-chart" viewBox="0 0 310 92" role="img" aria-label="${esc(valid.map(r=>new Date(r.time).getUTCHours()+' h UTC: '+num(r.wind)+' km/h').join('. '))}"><line x1="8" y1="64" x2="302" y2="64" stroke="#d7e3f2"/>${rows.map((r,i)=>Number.isFinite(r.wind)?`<rect x="${8+i*294/n}" y="${64-r.wind/max*53}" width="${Math.max(2,294/n-3)}" height="${r.wind/max*53}" rx="2" fill="#0284c7"><title>${new Date(r.time).getUTCHours()} h UTC · ${num(r.wind)} km/h</title></rect>${i%6===0?`<text x="${8+i*294/n}" y="83">${new Date(r.time).getUTCHours()}:00</text>`:''}`:'').join('')}</svg>`;}

  async function toggleGisLayer(input){
    const key=input.dataset.gisLayer;
    if(!input.checked){overlayLayers.get(key)?.remove();return;}
    try{
      if(!overlayLayers.has(key)){
        let layer;
        if(key==='oil_zones'){
          const geo=overlayCache.get(key)||await api('industry/oil/AR/zones');
          overlayCache.set(key,geo);
          layer=L.geoJSON(geo,{style:{color:'#b45309',weight:2,dashArray:'5 4',fillColor:'#f59e0b',fillOpacity:.18},onEachFeature:(f,l)=>l.bindTooltip(`${esc(f.properties.name)} · ${num(f.properties.wells)} pozos`)});
        }else if(key==='methane'){
          const m=overlayCache.get(key)||await api('industry/oil/AR/methane?scope=argentina');
          overlayCache.set(key,m);
          const group=L.featureGroup();
          for(const p of m.plumes||[]){
            const html=`<div class="sat-popup"><small>NASA EMIT · Pluma CH₄</small><strong>${esc(p.id)}</strong><span>${shortDate(p.datetime)} · ${num(p.lat)}°, ${num(p.lon)}°</span></div>`;
            if(p.geometry)L.geoJSON(p.geometry,{style:{color:'#9333ea',weight:2,fillColor:'#a855f7',fillOpacity:.38}}).bindPopup(html).addTo(group);
            L.circleMarker([p.lat,p.lon],{radius:6,color:'#fff',weight:1.5,fillColor:'#9333ea',fillOpacity:.95}).bindTooltip(`Pluma CH₄ · ${shortDate(p.datetime)}`).bindPopup(html).addTo(group);
          }
          layer=group;
          toast(`NASA EMIT: ${m.chubut_count} plumas en Chubut · ${m.count} en Argentina.`);
        }else{
          const geo=overlayCache.get(key)||await api('industry/oil/AR/layers/'+key);
          overlayCache.set(key,geo);
          layer=L.geoJSON(geo,{style:{color:key==='spia_cuencas'?'#0369a1':'#0284c7',weight:1.5,fillOpacity:.12},onEachFeature:(f,l)=>l.bindTooltip(esc(f.properties.name||'Capa territorial'))});
        }
        overlayLayers.set(key,layer);
      }
      if(input.checked){
        const l=overlayLayers.get(key).addTo(map);
        if(l.getBounds?.().isValid())map.fitBounds(l.getBounds(),{padding:[32,32],maxZoom:8});
      }
    }catch(err){
      input.checked=false;
      toast(err.message);
    }
  }

  function expandMap(expanded){
    const card=$('.sat-map-card');if(!card)return;
    card.classList.toggle('sat-map-expanded',expanded);
    document.body.classList.toggle('sat-map-open',expanded);
    $('#sat-expand').textContent=expanded?'Salir de pantalla completa':'Ampliar mapa';
    $('#sat-expand').setAttribute('aria-pressed',String(expanded));
    map?.invalidateSize({pan:false});
  }
  function onKey(ev){if(ev.key==='Escape')expandMap(false);}
  window.addEventListener('keydown',onKey);

  $('#sat-search-form').onsubmit=async event=>{event.preventDefault();const version=++searchVersion,q=$('#sat-place').value.trim(),btn=event.currentTarget.querySelector('button');btn.disabled=true;$('#sat-search-results').textContent='Buscando ubicación…';try{const result=await api('satellite/search?q='+encodeURIComponent(q));if(!alive||version!==searchVersion)return;$('#sat-search-results').innerHTML=result.results.length?result.results.map((p,i)=>`<button class="sat-search-result" data-place="${i}">${esc(p.name)}</button>`).join(''):'<p class="hint">Sin resultados. Probá con ciudad y país o tocá el mapa.</p>';$('#sat-search-results').querySelectorAll('[data-place]').forEach(el=>el.onclick=()=>{const place=result.results[Number(el.dataset.place)];$('#sat-search-results').replaceChildren();map?.flyTo([place.lat,place.lon],11,{duration:.7});inspectPoint(place);});}catch(error){if(alive)$('#sat-search-results').textContent=error.message;}finally{if(alive)btn.disabled=false;}};
  for(const [selector,key] of [['#sat-category','category'],['#sat-level','level'],['#sat-source','source']])$(selector).onchange=e=>{filters[key]=e.target.value;shown=24;renderEvents();};
  $('#sat-event-search').oninput=e=>{filters.text=e.target.value.toLowerCase().trim();shown=24;renderEvents();};
  $('#sat-nearby').onclick=()=>{filters.nearby=!filters.nearby;$('#sat-nearby').setAttribute('aria-pressed',String(filters.nearby));shown=24;renderEvents();};
  $('#sat-more').onclick=()=>{shown+=24;renderEvents();};
  $('#sat-refresh').onclick=()=>{loadEvents(true);if(selected)showWeather(selected);};
  $('#sat-fit-events').onclick=fitEvents;
  $('#sat-expand').onclick=()=>expandMap(!$('.sat-map-card').classList.contains('sat-map-expanded'));
  $('#sat-measure').onclick=()=>{measureMode=!measureMode;if(!measureMode)measurePoints=[];updateMeasureUi();};
  $('#sat-measure-clear').onclick=()=>{measurePoints=[];updateMeasureUi();};
  $('#sat-measure-exit').onclick=()=>{measureMode=false;measurePoints=[];updateMeasureUi();};
  $('#sat-locate').onclick=()=>{
    if(!navigator.geolocation){toast('Tu navegador no soporta geolocalización.');return;}
    navigator.geolocation.getCurrentPosition(pos=>{
      const place={lat:Number(pos.coords.latitude.toFixed(4)),lon:Number(pos.coords.longitude.toFixed(4)),name:'Tu ubicación actual'};
      map?.flyTo([place.lat,place.lon],12,{duration:.7});
      inspectPoint(place);
    },()=>toast('No se pudo obtener tu ubicación. Verificá los permisos del navegador.'));
  };
  $('#sat-layer-events').onchange=e=>{eventsVisible=e.target.checked;updateMarkers();};
  container.querySelectorAll('[data-gis-layer]').forEach(inp=>inp.onchange=()=>toggleGisLayer(inp));
  container.querySelectorAll('[data-region]').forEach(btn=>btn.onclick=()=>{
    const r=REGIONS[btn.dataset.region];if(!r||!map)return;
    if(btn.dataset.region==='world'){filters.nearby=false;$('#sat-nearby').setAttribute('aria-pressed','false');renderEvents();}
    map.flyTo(r.center,r.zoom,{duration:.7});
  });
  container.querySelectorAll('[data-map-category]').forEach(btn=>btn.onclick=()=>{filters.category=btn.dataset.mapCategory;shown=24;renderEvents();fitEvents();});
  $('#sat-map-mode').onchange=e=>{mapMode=e.target.value;$('#sat-reference-radius').disabled=mapMode==='points';updateMarkers();};
  $('#sat-reference-radius').onchange=e=>{referenceKm=Number(e.target.value);updateMarkers();};

  function setBasemap(id){
    if(!map||!basemaps[id])return;
    for(const [k,layer] of Object.entries(basemaps)){if(k===id)layer.addTo(map);else layer.remove();}
    activeBasemap=id;
    container.querySelectorAll('[data-basemap]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.basemap===id)));
  }
  container.querySelectorAll('[data-basemap]').forEach(btn=>btn.onclick=()=>setBasemap(btn.dataset.basemap));

  function initializeMap(){if(map||mapStarting)return;mapStarting=true;
  import('/vendor/leaflet/leaflet.js').then(()=>{if(!alive)return;$('#sat-map').replaceChildren();
    map=L.map($('#sat-map'),{worldCopyJump:false,scrollWheelZoom:true,touchZoom:true,zoomSnap:.5,zoomDelta:.5,minZoom:2,maxZoom:18,maxBounds:[[-85.05112878,-180],[85.05112878,180]],maxBoundsViscosity:1}).setView([-38.5,-65.0],4.5);
    L.control.scale({metric:true,imperial:false,position:'bottomright'}).addTo(map);
    basemaps={
      satellite:L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{maxZoom:18,noWrap:true,attribution:'© Esri, Maxar, Earthstar Geographics'}),
      streets:L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,noWrap:true,attribution:'© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>'}),
      topo:L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',{subdomains:'abc',maxZoom:17,noWrap:true,attribution:'© OpenTopoMap (CC-BY-SA)'}),
      dark:L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png',{subdomains:'abcd',maxZoom:19,noWrap:true,attribution:'© CARTO · OpenStreetMap'}),
    };
    setBasemap(activeBasemap);
    markers=L.featureGroup().addTo(map);
    measureLayer=L.featureGroup().addTo(map);
    const updateHud=(latlng)=>{
      const el=$('#sat-hud-coords');if(!el||!map)return;
      if(latlng)el.textContent=`Lat ${latlng.lat.toFixed(4)}° · Lon ${(((latlng.lng+180)%360+360)%360-180).toFixed(4)}° · Zoom ${map.getZoom().toFixed(1)}`;
      else el.textContent=`Zoom ${map.getZoom().toFixed(1)} · Hacé clic para inspeccionar`;
    };
    map.on('mousemove',e=>updateHud(e.latlng));
    map.on('zoomend',()=>updateHud(null));
    updateHud(null);
    let lastWidth=$('#sat-map').clientWidth;resizeObserver=new ResizeObserver(()=>{if(!alive||!map)return;const width=$('#sat-map').clientWidth;if(!width||width===lastWidth)return;lastWidth=width;map.invalidateSize({pan:false});});resizeObserver.observe($('#sat-map'));
    map.on('click',e=>{
      const lat=Number(e.latlng.lat.toFixed(4));
      const lon=Number((((e.latlng.lng+180)%360+360)%360-180).toFixed(4));
      if(measureMode){measurePoints.push({lat,lon});updateMeasureUi();return;}
      inspectPoint({lat,lon,name:'Coordenada seleccionada'});
    });
    updateMarkers();
  }).catch(()=>{mapStarting=false;if(alive)$('#sat-map').textContent='No se pudo iniciar el mapa. Podés usar el buscador de ubicaciones y los reportes.';});
  }
  function changeSection(id){
    if(!sectorNames[id])return;section=id;industryDispose();industryDispose=()=>{};
    $('#sat-monitoring').hidden=id!=='world';$('#sat-industry').hidden=id==='world';$('.sat-head-actions').hidden=id!=='world';
    container.querySelectorAll('[data-sat-sector]').forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.satSector===id)));
    $('.sat-heading .muted').textContent=id==='world'?'Mapa interactivo multi-capa con eventos naturales, clima, Sentinel-2 (NDVI/NDWI), plumas de metano NASA EMIT y zonas petroleras.':id==='exposure'?'Cruce de los eventos publicados con las últimas posiciones disponibles de tus unidades.':id==='dashboard'?'Indicadores y reportes de eventos mundiales y cobertura sectorial disponible.':'Información por sector y país. Primera cobertura disponible: Argentina · Chubut.';
    const url=new URL(location.href);if(id==='world'){url.searchParams.delete('sector');url.searchParams.delete('country');}else{url.searchParams.set('sector',id);if(['dashboard','exposure'].includes(id))url.searchParams.delete('country');else url.searchParams.set('country','AR');}history.replaceState(null,'',url);
    if(id==='world'){initializeMap();setTimeout(()=>map?.invalidateSize({pan:false}),50);loadEvents();}else if(id==='dashboard')industryDispose=mountReports($('#sat-industry'),{api,mode:'satellite'});else if(id==='exposure')industryDispose=mountExposure($('#sat-industry'),{api});else industryDispose=mountIndustry($('#sat-industry'),{api,sector:id,toast});
  }
  container.querySelectorAll('[data-sat-sector]').forEach(btn=>btn.onclick=()=>changeSection(btn.dataset.satSector));
  const requested=new URLSearchParams(location.search).get('sector');changeSection(sectorNames[requested]?requested:'world');
  const timer=setInterval(()=>{if(alive&&section==='world'&&!document.hidden){loadEvents();if(selected)showWeather(selected);}},300000);
  return ()=>{alive=false;window.removeEventListener('keydown',onKey);document.body.classList.remove('sat-map-open');industryDispose();clearInterval(timer);resizeObserver?.disconnect();map?.remove();container.classList.remove('satellite-app');};
}

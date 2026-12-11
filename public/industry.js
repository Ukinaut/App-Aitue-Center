const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const number=v=>Number.isFinite(Number(v))&&v!==null?new Intl.NumberFormat('es-AR',{maximumFractionDigits:3}).format(Number(v)):'—';
const date=v=>v?String(v).slice(0,10).split('-').reverse().join('/'):'Sin informar';
const fmtDist=m=>Number.isFinite(Number(m))&&m!==null?(Number(m)>=1000?`${number(Number(m)/1000)} km`:`${Math.round(Number(m))} m`):'Sin dato';
const fmtSigned=v=>Number.isFinite(Number(v))&&v!==null?`${Number(v)>0?'+':''}${number(Number(v))}`:'—';
const names={oil:'Petrolera',mining:'Mineras',agriculture:'Agrícola',nuclear:'Nuclear',renewable:'Renovable'};
const colors={oil:'#b45309',mining:'#7e22ce',agriculture:'#15803d',nuclear:'#b91c1c',renewable:'#0369a1'};
const sectorLegend=()=>'<div class="ind-sector-legend" aria-label="Colores por sector">'+Object.entries(names).map(([id,name])=>'<span data-sector-key="'+id+'"><i></i>'+name+'</span>').join('')+'</div>';
const link=url=>{try{const u=new URL(url);return ['https:','http:'].includes(u.protocol)&&!u.username&&!u.password?`<a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer">Consultar fuente ↗</a>`:'';}catch{return '';}};
const fields=rows=>`<dl class="ind-fields">${rows.map(([label,value])=>`<div><dt>${esc(label)}</dt><dd>${esc(value===null||value===undefined||value===''?'Sin informar':value)}</dd></div>`).join('')}</dl>`;
export function mountIndustry(container,{api,sector,toast}){
  let alive=true,map,streetsLayer,satelliteLayer,useSatellite=false,points,zonesLayer,methaneLayer,methaneData=null,selection,observer,summary,page=1,listVersion=0,mapVersion=0,zoneVersion=0,detailVersion=0,sourceLoaded=false,liabVersion=0,liabPage=1,liabRadius='1000',liabFocus='all';
  let filters={},display='inventory';const layers=new Map(),enabledLayers=new Set();
  const $=s=>container.querySelector(s),route=path=>'industry/'+sector+'/AR/'+path;
  container.dataset.industrySector=sector;
  container.innerHTML=`<div class="ind-country-row"><div><div class="eyebrow">SECTORES / ${names[sector].toUpperCase()}</div><h2>${names[sector]} · Argentina</h2><p>Información organizada por país y cobertura territorial.</p></div><div><label for="ind-country">País</label><select id="ind-country"><option value="AR">Argentina</option></select><small>Se agregarán países al incorporar nuevos datos.</small></div></div>${sectorLegend()}<div id="ind-body" aria-live="polite"><div class="empty">Consultando datos disponibles…</div></div>`;
  async function start(){try{
    summary=await api(route('summary'));if(!alive)return;
    if(!summary.available){$('#ind-body').innerHTML=`<section class="card ind-empty"><span class="eyebrow">ARGENTINA / ${names[sector].toUpperCase()}</span><h3>Panel preparado para incorporar información</h3><p>Todavía no hay un conjunto de datos cargado para ${names[sector].toLowerCase()} en Argentina.</p><span>La información disponible actualmente corresponde a Petrolera · Chubut.</span></section>`;return;}
    $('#ind-body').innerHTML=`<div class="ind-dataset-note"><strong>Argentina → Petrolera → Chubut</strong><span>Base aportada · Actualización declarada: ${date(summary.prepared_at)}. La cobertura cargada corresponde a Chubut, no a todo el país.</span></div><div class="ind-metrics" id="ind-metrics"></div><form id="ind-filters" class="card ind-filters"><div><label for="ind-query">Buscar pozo</label><input id="ind-query" name="q" maxlength="120" placeholder="ID, sigla o yacimiento…"></div><div><label for="ind-state">Estado declarado</label><select id="ind-state" name="state"><option value="">Todos los estados</option>${summary.options.states.map(v=>`<option>${esc(v)}</option>`).join('')}</select></div><div><label for="ind-company">Empresa informante</label><select id="ind-company" name="company"><option value="">Todas las empresas</option>${summary.options.companies.map(v=>`<option>${esc(v)}</option>`).join('')}</select></div><div><label for="ind-basin">Cuenca petrolera</label><select id="ind-basin" name="basin"><option value="">Todas las cuencas</option>${summary.options.basins.map(v=>`<option>${esc(v)}</option>`).join('')}</select></div><div><label for="ind-area">Zona / área petrolera</label><select id="ind-area" name="area"><option value="">Todas las zonas</option>${summary.options.areas.map(v=>`<option>${esc(v)}</option>`).join('')}</select></div><div><label for="ind-followup">Seguimiento documental</label><select id="ind-followup" name="followup"><option value="">Todos los pozos</option><option value="yes">Con ficha de seguimiento</option><option value="no">Sin ficha de seguimiento</option></select></div><div class="ind-filter-actions"><button class="btn" type="submit">Aplicar filtros</button><button class="text-button" type="button" id="ind-reset">Limpiar</button></div></form><div class="ind-view-tabs"><button class="selected" data-ind-view="inventory">Mapa e inventario</button><button data-ind-view="liabilities">Pasivos y matriz ambiental</button><button data-ind-view="sources">Fuentes y cobertura</button></div><div id="ind-inventory"><div class="ind-workspace"><section class="card ind-map-card"><div class="card-heading"><h3>Pozos de Chubut</h3><div class="ind-map-actions"><button class="small-btn" id="ind-basemap" aria-pressed="false">Vista satelital</button><button class="small-btn" id="ind-fit-methane" hidden>Ver plumas CH₄ (AR)</button><button class="small-btn" id="ind-fit">Encuadrar cobertura</button><button class="small-btn" id="ind-expand" aria-pressed="false">Ampliar mapa</button><button class="small-btn" id="ind-show-detail" hidden>Ver ficha seleccionada</button></div></div><div class="ind-map-layers"><label class="ind-zones-control"><input type="checkbox" id="ind-zones" checked>Zonas petroleras orientativas</label><label class="ind-methane-control"><input type="checkbox" id="ind-methane">Plumas CH₄ (NASA EMIT)</label><span>Contexto territorial:</span>${[['spia_cuencas','Cuencas hídricas'],['spia_aguas','Cuerpos de agua'],['localidades','Localidades']].map(([id,label])=>`<label><input type="checkbox" data-ind-layer="${id}">${label}</label>`).join('')}</div><p class="ind-map-help">Arrastrá para desplazarte · Rueda o pellizco para acercar y alejar · Activá «Vista satelital» o «Plumas CH₄ (NASA EMIT)» para inspección remota</p><div id="ind-map" role="region" aria-label="Mapa de pozos petroleros de Chubut"><div class="empty">Preparando mapa…</div></div><div class="ind-map-status" id="ind-map-status" role="status">Consultando ubicaciones…</div><div class="ind-map-legend"><span><i class="ind-oil-zone"></i>Zona petrolera orientativa</span><span><i class="ind-oil-point"></i>Pozo / grupo de pozos</span><span><i class="ind-followup-point"></i>Borde oscuro: con seguimiento</span><span>Contornos calculados a partir de los pozos de cada área en la selección actual. Las zonas superpuestas del mismo sector se muestran unidas, sin divisiones internas. No son límites de concesión.</span></div></section><aside class="card ind-detail" id="ind-detail"><div class="ind-detail-empty"><div class="eyebrow">FICHA DEL POZO</div><h3>Explorá el inventario</h3><p>Seleccioná un pozo en el mapa o en la tabla para consultar sus antecedentes, proximidad hídrica y análisis satelital Sentinel-2 (NDVI / NDWI) en vivo.</p></div></aside></div><section class="card ind-table-card"><div class="card-heading"><h3>Inventario de pozos</h3><small id="ind-list-count"></small></div><div class="table-scroll"><table><thead><tr><th>Pozo / ID</th><th>Empresa informante</th><th>Estado declarado</th><th>Último período</th><th>Seguimiento</th><th>Ficha</th></tr></thead><tbody id="ind-rows"></tbody></table></div><div class="ind-pagination"><button class="small-btn" id="ind-prev">Anterior</button><span id="ind-page"></span><button class="small-btn" id="ind-next">Siguiente</button></div></section><div class="ind-charts" id="ind-charts"></div></div><div id="ind-liabilities" hidden></div><div id="ind-sources" hidden></div><div class="ind-scope-note">Los estados y las empresas se muestran según la última declaración disponible por pozo, con el inventario como respaldo cuando falta una DDJJ. Los índices Sentinel-2 (NDVI/NDWI) y plumas NASA EMIT son señales de teledetección que orientan inspecciones y no reemplazan el muestreo de campo.</div>`;
    $('#ind-filters').onsubmit=async e=>{e.preventDefault();filters=Object.fromEntries(new FormData(e.currentTarget));page=1;liabPage=1;const btn=e.currentTarget.querySelector('[type="submit"]');btn.disabled=true;try{await reload(true);}catch(error){toast(error.message);}finally{if(alive)btn.disabled=false;}};
    $('#ind-reset').onclick=()=>{$('#ind-filters').reset();filters={};page=1;liabPage=1;reload(true).catch(e=>toast(e.message));};
    $('#ind-prev').onclick=()=>{page--;loadList().catch(e=>toast(e.message));};$('#ind-next').onclick=()=>{page++;loadList().catch(e=>toast(e.message));};
    const switchView=next=>{
      display=next;
      $('#ind-inventory').hidden=display!=='inventory';
      $('#ind-liabilities').hidden=display!=='liabilities';
      $('#ind-sources').hidden=display!=='sources';
      container.querySelectorAll('[data-ind-view]').forEach(b=>b.classList.toggle('selected',b.dataset.indView===display));
      if(display==='sources')loadSources();
      else if(display==='liabilities')loadLiabilities();
      else{map?.invalidateSize();refreshMap();}
    };
    container.querySelectorAll('[data-ind-view]').forEach(btn=>btn.onclick=()=>switchView(btn.dataset.indView));
    renderSummary();await loadList();if(!alive)return;
    await import('/vendor/leaflet/leaflet.js');if(!alive)return;$('#ind-map').replaceChildren();
    map=L.map($('#ind-map'),{preferCanvas:true,scrollWheelZoom:true,touchZoom:true,zoomSnap:.5,zoomDelta:.5,wheelPxPerZoomLevel:100,minZoom:3,maxZoom:18,maxBounds:[[-85,-180],[85,180]],maxBoundsViscosity:1});
    streetsLayer=L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,noWrap:true,attribution:'© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>'}).addTo(map);
    satelliteLayer=L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{maxZoom:18,noWrap:true,attribution:'Imágenes satelitales © Esri, Maxar, Earthstar Geographics'});
    const setBasemap=sat=>{
      useSatellite=sat;
      if(sat){streetsLayer.remove();satelliteLayer.addTo(map);}else{satelliteLayer.remove();streetsLayer.addTo(map);}
      const btn=$('#ind-basemap');
      if(btn){btn.setAttribute('aria-pressed',String(sat));btn.classList.toggle('ind-basemap-active',sat);btn.textContent=sat?'Mapa de calles':'Vista satelital';}
    };
    $('#ind-basemap').onclick=()=>setBasemap(!useSatellite);
    map.createPane('sectorZones');map.getPane('sectorZones').style.zIndex=350;
    points=L.featureGroup().addTo(map);fitCoverage();map.on('moveend',refreshMap);$('#ind-fit').onclick=fitCoverage;
    $('#ind-expand').onclick=()=>expandMap(!$('#ind-expand').closest('.ind-map-card').classList.contains('ind-map-expanded'));
    $('#ind-show-detail').onclick=()=>{expandMap(false);$('#ind-detail').scrollIntoView({behavior:'smooth',block:'start'});};
    window.addEventListener('keydown',onMapKey);
    observer=new ResizeObserver(()=>{if(alive&&map&&$('#ind-map').clientWidth)map.invalidateSize({pan:false});});observer.observe($('#ind-map'));
    container.querySelectorAll('[data-ind-layer]').forEach(input=>input.onchange=()=>toggleLayer(input));
    $('#ind-zones').onchange=()=>{zoneVersion++;if(!$('#ind-zones').checked)zonesLayer?.remove();else refreshZones();};
    $('#ind-methane').onchange=()=>toggleMethane($('#ind-methane').checked);
    $('#ind-fit-methane').onclick=()=>{if(methaneLayer?.getBounds().isValid())map.fitBounds(methaneLayer.getBounds(),{padding:[32,32],maxZoom:8});};
    container._switchToWell=wellId=>{switchView('inventory');if(!useSatellite)setBasemap(true);showDetail(wellId,true,16);$('#ind-map')?.scrollIntoView({behavior:'smooth',block:'center'});};
    container._showMethaneOnMap=async()=>{switchView('inventory');const cb=$('#ind-methane');if(cb&&!cb.checked){cb.checked=true;await toggleMethane(true);}if(methaneLayer?.getBounds().isValid())map.fitBounds(methaneLayer.getBounds(),{padding:[32,32],maxZoom:7});$('#ind-map')?.scrollIntoView({behavior:'smooth',block:'center'});};
    refreshMap();refreshZones();
  }catch(error){if(alive)$('#ind-body').innerHTML=`<div class="notice">${esc(error.message)}</div>`;}}
  async function toggleMethane(enabled){
    if(!enabled){methaneLayer?.remove();$('#ind-fit-methane').hidden=true;return;}
    try{
      if(!methaneData)methaneData=await api(route('methane?scope=argentina'));
      if(!alive||!$('#ind-methane')?.checked)return;
      methaneLayer?.remove();
      const group=L.featureGroup();
      for(const p of methaneData.plumes||[]){
        const popupHtml=`<div class="sat-popup"><small>NASA EMIT · Metano CH₄</small><strong>${esc(p.id)}</strong><span>Captura: ${date(p.datetime)} · ${number(p.lat)}°, ${number(p.lon)}°</span><p class="sat-area-detail">${p.in_chubut?'Ubicada en Chubut.':'Ubicada en Argentina (fuera de Chubut).'} Detección publicada en U.S. GHG Center (emit-ch4plume-v1).</p></div>`;
        if(p.geometry){
          const poly=L.geoJSON(p.geometry,{style:{color:'#9333ea',weight:2,fillColor:'#a855f7',fillOpacity:.35}});
          poly.bindTooltip(`Pluma CH₄ · ${date(p.datetime)}`);poly.bindPopup(popupHtml);group.addLayer(poly);
        }
        const dot=L.circleMarker([p.lat,p.lon],{radius:6,color:'#fff',weight:1.5,fillColor:'#9333ea',fillOpacity:.95});
        dot.bindTooltip(`NASA EMIT CH₄ · ${date(p.datetime)}`);dot.bindPopup(popupHtml);group.addLayer(dot);
      }
      methaneLayer=group.addTo(map);
      $('#ind-fit-methane').hidden=!(methaneData.plumes?.length);
      toast(`NASA EMIT: ${methaneData.chubut_count} plumas en Chubut · ${methaneData.count} detectadas en Argentina.`);
    }catch(error){
      if(alive){const cb=$('#ind-methane');if(cb)cb.checked=false;toast(error.message);}
    }
  }
  function expandMap(expanded){const card=$('.ind-map-card');if(!card)return;card.classList.toggle('ind-map-expanded',expanded);document.body.classList.toggle('ind-map-open',expanded);$('#ind-expand').textContent=expanded?'Salir de vista ampliada':'Ampliar mapa';$('#ind-expand').setAttribute('aria-pressed',String(expanded));map?.invalidateSize({pan:false});}
  function onMapKey(event){if(event.key==='Escape')expandMap(false);}
  const query=()=>new URLSearchParams(filters);
  function renderSummary(){const t=summary.totals;$('#ind-metrics').innerHTML=[['Pozos en esta selección',t.wells,`${number(summary.dataset_totals.wells)} en el conjunto cargado`],['Con seguimiento',t.followup,'Ficha documental; no indica daño'],['Referencias satelitales',t.images,'Imágenes con fecha y calidad'],['Antecedente de fractura',t.fractured,'Pozos con registros declarados']].map(([label,value,hint])=>`<article><span>${label}</span><strong>${number(value)}</strong><small>${hint}</small></article>`).join('');
    const max=Math.max(1,...summary.states.map(r=>r.n)),periodMax=Math.max(1,...summary.periods.map(p=>p.n));
    $('#ind-charts').innerHTML=`<section class="card"><div class="card-heading"><h3>Estados declarados</h3><small>Principales 6 · selección actual</small></div><div class="ind-state-chart">${summary.states.slice(0,6).map(r=>`<div><span>${esc(r.state)}</span><strong>${number(r.n)}</strong><progress max="${max}" value="${r.n}" aria-label="${esc(r.state)}: ${r.n} pozos"></progress></div>`).join('')||'<div class="empty">Sin pozos en esta selección.</div>'}</div></section><section class="card"><div class="card-heading"><h3>Declaraciones por período</h3><small>Conjunto completo · no son pozos únicos</small></div><svg viewBox="0 0 440 175" class="ind-period-chart" role="img" aria-label="${esc(summary.periods.map(p=>`${p.year}-${p.month}: ${p.n} declaraciones`).join('. '))}">${summary.periods.map((p,i)=>{const h=p.n/periodMax*105,x=20+i*44;return `<rect x="${x}" y="${130-h}" width="25" height="${Math.max(1,h)}" rx="3" fill="#0284c7"/><text x="${x+12}" y="${Math.max(15,123-h)}" text-anchor="middle">${number(p.n)}</text><text x="${x+12}" y="153" text-anchor="middle">${String(p.month).padStart(2,'0')}/${String(p.year).slice(-2)}</text>`;}).join('')}</svg><p class="ind-chart-note">La base informa enero–agosto de 2026 y septiembre parcial. Se cuentan registros mensuales, sin sumar volúmenes cuyas unidades aún deben validarse.</p></section>`;
  }
  async function reload(fit=false){const version=++listVersion;const result=await api(route('summary?'+query()));if(!alive||version!==listVersion)return;summary=result;renderSummary();await loadList();if(display==='liabilities')await loadLiabilities();if(fit)fitCoverage();refreshMap();refreshZones(fit);}
  async function loadList(){const version=++listVersion,q=query();q.set('page',page);q.set('limit','50');const list=await api(route('wells?'+q));if(!alive||version!==listVersion)return;
    $('#ind-list-count').textContent=number(list.total)+' pozos';$('#ind-rows').innerHTML=list.rows.length?list.rows.map(r=>`<tr><td><strong>${esc(r.name)}</strong><div class="hint">ID ${esc(r.id)}</div></td><td>${esc(r.company||'Sin informar')}</td><td>${esc(r.state||'Sin informar')}</td><td>${esc(r.period||'Sin DDJJ disponible')}</td><td>${r.followup?'Con ficha':'Sin ficha'}</td><td><button class="small-btn" data-well="${esc(r.id)}">Ver pozo</button></td></tr>`).join(''):'<tr><td colspan="6" class="empty">No hay pozos que coincidan con los filtros.</td></tr>';
    $('#ind-page').textContent=`Página ${list.total?page:0} de ${Math.ceil(list.total/list.limit)}`;$('#ind-prev').disabled=page<=1;$('#ind-next').disabled=page*list.limit>=list.total;container.querySelectorAll('[data-well]').forEach(btn=>btn.onclick=()=>showDetail(btn.dataset.well,true));
  }
  function fitCoverage(){if(!map||!summary)return;const b=summary.dataset_totals;map.fitBounds([[b.south,b.west],[b.north,b.east]],{padding:[25,25],maxZoom:9,animate:false});}
  async function refreshMap(){if(!alive||!map||display!=='inventory')return;const version=++mapVersion,q=query(),bounds=map.getBounds();q.set('bbox',[Math.max(-180,bounds.getWest()),Math.max(-90,bounds.getSouth()),Math.min(180,bounds.getEast()),Math.min(90,bounds.getNorth())].join(','));q.set('zoom',Math.max(1,Math.floor(map.getZoom())));
    try{const result=await api(route('map?'+q));if(!alive||version!==mapVersion)return;points.clearLayers();
      for(const p of result.features){const grouped=result.type==='clusters'&&p.n>1,n=grouped?p.n:1,marker=L.circleMarker([p.lat,p.lon],{radius:grouped?(result.features.length>35?7:Math.min(24,11+Math.log10(n)*4)):5,color:p.followup?'#422006':'#fff',weight:p.followup?2:1.5,fillColor:colors[sector],fillOpacity:.9});
        marker.bindTooltip(grouped?number(n)+' pozos':esc(p.name),grouped&&result.features.length<=35?{permanent:true,direction:'center',className:'ind-cluster-label'}:{});marker.on('click',()=>grouped?map.setView([p.lat,p.lon],Math.min(18,map.getZoom()+2)):showDetail(p.id));marker.addTo(points);
      }
      $('#ind-map-status').textContent=`${number(result.total)} pozos dentro del encuadre · ${result.type==='clusters'?'Ubicaciones agrupadas; acercá el mapa para ver cada pozo.':'Ubicaciones individuales.'}`;
    }catch(error){if(alive&&version===mapVersion)$('#ind-map-status').textContent=error.message;}
  }
  async function refreshZones(fit=false){
    const version=++zoneVersion;if(!alive||!map||!$('#ind-zones').checked)return;
    try{const geo=await api(route('zones?'+query()));if(!alive||version!==zoneVersion||!$('#ind-zones').checked)return;
      zonesLayer?.remove();zonesLayer=L.geoJSON(geo,{pane:'sectorZones',style:{color:colors[sector],weight:2,dashArray:'6 4',fillColor:colors[sector],fillOpacity:.12},onEachFeature:(f,layer)=>{layer.bindTooltip(esc(f.properties.name)+' · '+number(f.properties.wells)+' pozos<br>Zona petrolera orientativa');layer.on('click',()=>{map.fitBounds(layer.getBounds(),{padding:[24,24],maxZoom:13});});}}).addTo(map);
      if(fit&&filters.area&&geo.features.length)map.fitBounds(zonesLayer.getBounds(),{padding:[30,30],maxZoom:13});
    }catch(error){if(alive&&version===zoneVersion){$('#ind-zones').checked=false;zonesLayer?.remove();toast('No se pudieron cargar las zonas: '+error.message);}}
  }
  async function toggleLayer(input){const name=input.dataset.indLayer;if(!input.checked){enabledLayers.delete(name);layers.get(name)?.remove();return;}enabledLayers.add(name);
    try{if(!layers.has(name)){const geo=await api(route('layers/'+name));if(!alive)return;layers.set(name,L.geoJSON(geo,{style:{color:name==='spia_cuencas'?'#2399a3':'#0284c7',weight:1.5,fillOpacity:.08},pointToLayer:(f,ll)=>L.circleMarker(ll,{radius:4,color:'#334155',weight:1,fillOpacity:.6}),onEachFeature:(f,layer)=>layer.bindTooltip(esc(f.properties.name||'Contexto territorial'))}));}if(enabledLayers.has(name))layers.get(name).addTo(map);points.bringToFront?.();}catch(error){if(alive){input.checked=false;enabledLayers.delete(name);toast(error.message);}}
  }
  function renderRemoteChart(scenes){
    const ordered=[...scenes].reverse();
    if(ordered.length<2)return '<p class="hint">Se requieren al menos 2 escenas despejadas para graficar la evolución temporal.</p>';
    const y=v=>Math.max(12,Math.min(110,66-(Number(v)||0)*62));
    const x=i=>36+(i*(260/(ordered.length-1)));
    const pts=key=>ordered.map((s,i)=>s[key]?.mean!==null&&s[key]?.mean!==undefined?`${x(i)},${y(s[key].mean)}`:null).filter(Boolean).join(' ');
    return `<svg class="ind-remote-chart" viewBox="0 0 330 138" role="img" aria-label="Evolución temporal NDVI y NDWI"><line x1="32" y1="66" x2="306" y2="66" stroke="#cbd5e1" stroke-dasharray="3 3"/><text x="6" y="69">0,0</text><text x="6" y="20">+0,7</text><text x="6" y="114">-0,7</text>${pts('ndvi')?`<polyline fill="none" stroke="#15803d" stroke-width="2.2" points="${pts('ndvi')}"/>`:''}${pts('ndwi')?`<polyline fill="none" stroke="#0284c7" stroke-width="2.2" points="${pts('ndwi')}"/>`:''}${ordered.map((s,i)=>`${s.ndvi?.mean!==null&&s.ndvi?.mean!==undefined?`<circle cx="${x(i)}" cy="${y(s.ndvi.mean)}" r="3.5" fill="#15803d"><title>NDVI ${date(s.datetime)}: ${number(s.ndvi.mean)}</title></circle>`:''}${s.ndwi?.mean!==null&&s.ndwi?.mean!==undefined?`<circle cx="${x(i)}" cy="${y(s.ndwi.mean)}" r="3.5" fill="#0284c7"><title>NDWI ${date(s.datetime)}: ${number(s.ndwi.mean)}</title></circle>`:''}<text x="${x(i)}" y="129" text-anchor="middle">${date(s.datetime).slice(0,5)}/${String(s.datetime||'').slice(2,4)}</text>`).join('')}</svg>`;
  }
  async function loadWellRemote(wellId,box){
    box.innerHTML='<div class="empty">Consultando escenas Sentinel-2 L2A (Planetary Computer) y cruce NASA EMIT CH₄…</div>';
    try{
      const r=await api(route('wells/'+encodeURIComponent(wellId)+'/remote'));
      if(!alive)return;
      if(!r.scenes.length){box.innerHTML='<p class="hint">No se encontraron escenas Sentinel-2 despejadas (&lt;30% nubes) en los últimos 24 meses para este pozo.</p>';return;}
      let currentIdx=0;
      const drawScene=()=>{
        const sc=r.scenes[currentIdx];
        const imgUrl=mode=>`/api/${route('wells/'+encodeURIComponent(wellId)+'/remote-image')}?item=${encodeURIComponent(sc.id)}&mode=${mode}`;
        const dNdviCls=r.delta_ndvi!==null?(r.delta_ndvi<=-0.04?'neg':r.delta_ndvi>=0.04?'pos':''):'';
        const dNdwiCls=r.delta_ndwi!==null?(r.delta_ndwi>=0.04?'pos':r.delta_ndwi<=-0.04?'neg':''):'';
        box.innerHTML=`
          <div class="ind-remote-controls">
            <label for="ind-s2-scene" style="margin:0">Escena Sentinel-2:</label>
            <select id="ind-s2-scene">${r.scenes.map((s,i)=>`<option value="${i}" ${i===currentIdx?'selected':''}>${date(s.datetime)} · ${esc(s.platform)} · ${number(s.cloud_cover)}% nubes</option>`).join('')}</select>
            ${r.delta_ndvi!==null?`<span class="ind-remote-delta ${dNdviCls}">Δ NDVI vs base: ${fmtSigned(r.delta_ndvi)}</span>`:''}
            ${r.delta_ndwi!==null?`<span class="ind-remote-delta ${dNdwiCls}">Δ NDWI vs base: ${fmtSigned(r.delta_ndwi)}</span>`:''}
            <span class="ind-exp-pill ${r.methane.nearby_count?'ind-exp-alta':'ind-exp-base'}">NASA EMIT CH₄ (50 km): ${r.methane.checked?`${r.methane.nearby_count} plumas`:'sin conexión'}</span>
          </div>
          <div class="ind-remote-cards">
            <article class="ind-remote-card"><header><strong>Color real (RGB · 10 m)</strong><span class="ind-metric-num">${date(sc.datetime)}</span></header><img src="${imgUrl('rgb')}" alt="Sentinel-2 color real" loading="lazy"><small>Recorte ~3×3 km centrado en el pozo · Nubosidad escena: ${number(sc.cloud_cover)}%.</small></article>
            <article class="ind-remote-card"><header><strong>Estrés vegetal (NDVI)</strong><span class="ind-metric-num">${sc.ndvi?number(sc.ndvi.mean):'—'}</span></header><img src="${imgUrl('ndvi')}" alt="Mapa NDVI Sentinel-2" loading="lazy"><small>Rango ~500 m: mín ${sc.ndvi?number(sc.ndvi.min):'—'} / máx ${sc.ndvi?number(sc.ndvi.max):'—'}. Rojo = suelo desnudo o estrés · Verde = vigor vegetal.</small></article>
            <article class="ind-remote-card"><header><strong>Agua y humedad (NDWI)</strong><span class="ind-metric-num">${sc.ndwi?number(sc.ndwi.mean):'—'}</span></header><img src="${imgUrl('ndwi')}" alt="Mapa NDWI Sentinel-2" loading="lazy"><small>Rango ~500 m: mín ${sc.ndwi?number(sc.ndwi.min):'—'} / máx ${sc.ndwi?number(sc.ndwi.max):'—'}. Azul = mayor humedad / agua superficial.</small></article>
          </div>
          <div class="ind-remote-series">
            <div><strong style="font-size:11px;display:block;margin-bottom:6px;color:#0c234a">Serie multitemporal (Verde: NDVI · Azul: NDWI)</strong>${renderRemoteChart(r.scenes)}</div>
            <div class="table-scroll"><table><thead><tr><th>Fecha</th><th>Satélite</th><th>Nubes</th><th>NDVI</th><th>NDWI</th></tr></thead><tbody>${r.scenes.map(s=>`<tr><td>${date(s.datetime)}</td><td>${esc(s.platform)}</td><td>${number(s.cloud_cover)}%</td><td><strong>${s.ndvi?number(s.ndvi.mean):'—'}</strong></td><td><strong>${s.ndwi?number(s.ndwi.mean):'—'}</strong></td></tr>`).join('')}</tbody></table></div>
          </div>
          <p class="ind-image-note">${esc(r.note)} Fuente: <a href="${esc(r.source_url)}" target="_blank" rel="noopener noreferrer">${esc(r.source)} ↗</a>.</p>`;
        box.querySelector('#ind-s2-scene').onchange=e=>{currentIdx=Number(e.target.value);drawScene();};
      };
      drawScene();
    }catch(error){
      if(alive)box.innerHTML=`<p class="error">${esc(error.message)}</p>`;
    }
  }
  async function showDetail(id,locate=false,zoomLevel=14){const version=++detailVersion;$('#ind-detail').innerHTML='<div class="empty">Consultando ficha del pozo…</div>';try{const d=await api(route('wells/'+encodeURIComponent(id)));if(!alive||version!==detailVersion)return;const r=d.record,u=d.latest,g=d.geography,t=d.territory,s=d.followup;$('#ind-show-detail').hidden=false;
    if(map){selection?.remove();selection=L.circleMarker([r.lat,r.lon],{radius:10,color:'#0c234a',weight:3,fillColor:'#00cbb7',fillOpacity:.7}).addTo(map);if(locate)map.setView([r.lat,r.lon],zoomLevel);}
    const distWater=Number.isFinite(Number(t?.dist_cuerpo_agua_m))&&t?.dist_cuerpo_agua_m!==null?Math.round(Number(t.dist_cuerpo_agua_m)):null;
    const distUrban=Number.isFinite(Number(t?.dist_urbana_m))&&t?.dist_urbana_m!==null?Math.round(Number(t.dist_urbana_m)):null;
    const waterTone=distWater!==null&&distWater<=500?'alta':distWater!==null&&distWater<=1000?'media':'base';
    const urbanTone=distUrban!==null&&distUrban<=300?'alta':distUrban!==null&&distUrban<=1000?'media':'base';
    const prioTone=/^1\b/i.test(s?.prioridad_revision||'')?'alta':s?'media':'base';
    $('#ind-detail').innerHTML=`<div class="ind-detail-head"><div class="ind-detail-head-row"><div><span class="eyebrow">ARGENTINA / CHUBUT / ID ${esc(r.id)}</span><h3>${esc(r.name)}</h3><p>${number(r.lat)}°, ${number(r.lon)}°</p></div><button type="button" class="small-btn" id="ind-print-well">Imprimir ficha</button></div><div class="ind-detail-badges"><span class="ind-exp-pill ind-exp-${waterTone}">Agua: ${esc(fmtDist(distWater))}</span><span class="ind-exp-pill ind-exp-${urbanTone}">Urbana: ${esc(fmtDist(distUrban))}</span>${s?`<span class="ind-exp-pill ind-exp-${prioTone}">${esc(s.prioridad_revision||'En seguimiento')}</span>`:''}</div></div>
    <section class="ind-detail-section ind-remote-panel"><div class="ind-remote-bar"><div><h4 style="margin:0">Teledetección satelital en vivo · Sentinel-2 (10 m) + NASA EMIT (CH₄)</h4><p>Calculá mapas reales de Color real, Estrés vegetal (NDVI), Agua/Humedad (NDWI) y serie temporal directamente desde Microsoft Planetary Computer STAC y NASA GHG Center.</p></div><button type="button" class="btn" id="ind-run-remote">Analizar con Sentinel-2 en vivo</button></div><div id="ind-remote-result"></div></section>
    <section class="ind-detail-section"><h4>Último estado disponible</h4>${fields([['Estado declarado',r.state],['Empresa informante',r.company],['Período de la DDJJ',r.period],['Origen del estado',u?'Última declaración mensual':'Inventario aportado'],['Área',r.area],['Yacimiento',r.field],['Cuenca petrolera',r.basin]])}</section>${d.image?`<section class="ind-detail-section"><h4>Referencia satelital base</h4><img class="ind-satellite-image" src="/api/${route('wells/'+encodeURIComponent(id)+'/image')}" alt="Referencia satelital del pozo ${esc(r.name)}" width="192" height="192"><p class="ind-image-note">Captura: ${date(d.image.fecha_adquisicion)} · Resolución ${number(d.image.resolucion_m)} m · ${d.image.ancho_pixeles}×${d.image.alto_pixeles} píxeles originales.</p><p class="ind-image-note">${esc(d.image.control_calidad)}. Referencia inicial para comparar contra Sentinel-2 en vivo.</p></section>`:'<section class="ind-detail-section"><h4>Referencia satelital base</h4><p class="hint">No hay imagen inicial cargada para este pozo. Usá «Analizar con Sentinel-2 en vivo» arriba para obtener capturas actuales.</p></section>'}<section class="ind-detail-section"><h4>Vectores de vigilancia satelital</h4><div class="ind-vector-grid"><div class="ind-vector-item"><strong>1. Acuíferos y Ríos (Hídrico + NDWI)</strong><span>Cuenca: ${esc(t?.cuenca_hidrica_provincial||'Sin dato')} · Cuerpo de agua a ${esc(fmtDist(distWater))}${t?.cuerpo_agua_nombre?' ('+esc(t.cuerpo_agua_nombre)+')':''}. NDWI Sentinel-2 activo en vivo.</span></div><div class="ind-vector-item"><strong>2. Suelo y Flora (NDVI Sentinel-2)</strong><span>Activo en vivo (10 m · Planetary Computer STAC) con serie multitemporal de hasta 24 meses.</span></div><div class="ind-vector-item"><strong>3. Atmósfera (Metano CH₄)</strong><span>Activo en vivo vía NASA EMIT (U.S. GHG Center STAC · radio 50 km y capa nacional).</span></div><div class="ind-vector-item"><strong>4. Subsuelo / Terreno (InSAR)</strong><span>Preparado para integración ASF HyP3 InSAR bajo demanda (Fase 2C).</span></div></div></section><details class="ind-detail-section"><summary>Inventario y atributos</summary>${fields([['Empresa del inventario',d.inventory?.empresa_declarada],['Estado del inventario',d.inventory?.estado_declarado],['Tipo de pozo',r.well_type],['Tipo de recurso',r.resource],['Formación',g?.formacion],['Profundidad declarada (m)',g?.profundidad_declarada_m],['Sistema de extracción',g?.sistema_extraccion],['Cotejo',g?.resultado_cotejo]])}</details>${s?`<details class="ind-detail-section" open><summary>Seguimiento documental</summary>${fields([['Prioridad de revisión',s.prioridad_revision],['Criterios documentados',s.criterios_json],['Relevamiento de campo',s.estado_relevamiento_campo],['Daño ambiental',s.danio_ambiental_documentado],['Causa judicial',s.causa_judicial_documentada]])}<p class="ind-image-note">La prioridad ordena una revisión; no es una calificación de daño.</p></details>`:''}${t?`<details class="ind-detail-section"><summary>Contexto territorial</summary>${fields([['Cuenca hídrica provincial',t.cuenca_hidrica_provincial],['Control cartográfico',t.control_cuenca],['Localidad cercana',t.localidad_nombre],['Distancia a localidad (m)',number(t.dist_localidad_m)],['Cuerpo de agua cercano',t.cuerpo_agua_nombre],['Distancia a cuerpo de agua (m)',number(t.dist_cuerpo_agua_m)],['Distancia a zona urbana (m)',number(t.dist_urbana_m)]])}</details>`:''}${u?`<details class="ind-detail-section"><summary>Valores de la última DDJJ</summary>${fields([['Período',r.period],['Petróleo (valor publicado)',u.prod_pet],['Gas (valor publicado)',u.prod_gas],['Agua (valor publicado)',u.prod_agua],['Inyección de agua (valor publicado)',u.iny_agua]])}<p class="ind-image-note">Se conservan los valores originales. El archivo solicita validar sus unidades antes de sumar o convertir.</p></details>`:''}<details class="ind-detail-section"><summary>Historial (${d.history.length} movimientos recibidos)</summary>${d.history.map(h=>`<div class="ind-history"><strong>${esc(h.tipo_evento)} · ${date(h.fecha)}</strong><p>${esc(h.descripcion)}</p><small>${esc(h.calidad)}</small>${link(h.fuente_url)}</div>`).join('')||'<p class="hint">Sin movimientos cargados.</p>'}</details><details class="ind-detail-section"><summary>Fracturas declaradas (${d.fractures.length})</summary>${d.fractures.map(f=>`<div class="ind-history">${fields([['Inicio',f.fecha_inicio],['Fin',f.fecha_fin],['Agua inyectada (m³)',f.agua_inyectada_m3],['Arena nacional (t)',f.arena_nacional_t],['Arena importada (t)',f.arena_importada_t],['Control de fechas',f.control_fechas]])}</div>`).join('')||'<p class="hint">Sin registros aportados; esto no acredita ausencia de fractura.</p>'}</details>${d.area_history.length?`<details class="ind-detail-section"><summary>Antecedentes documentados del área</summary>${d.area_history.map(a=>`<div class="ind-history">${fields([['Fecha',a.fecha_hecho],['Hecho',a.tipo_hecho],['Empresa de destino documentada',a.empresa_destino],['Rol documentado',a.rol_documentado],['Alcance',a.alcance]])}${link(a.fuente_empresa)}</div>`).join('')}</details>`:''}`;
    $('#ind-print-well')?.addEventListener('click',()=>window.print());
    $('#ind-run-remote')?.addEventListener('click',e=>{
      const btn=e.currentTarget;btn.disabled=true;btn.textContent='Consultando satélites…';
      loadWellRemote(r.id,$('#ind-remote-result')).finally(()=>{if(alive){btn.disabled=false;btn.textContent='Actualizar análisis Sentinel-2';}});
    });
  }catch(error){if(alive&&version===detailVersion)$('#ind-detail').innerHTML=`<div class="empty">${esc(error.message)}</div>`;}}
  async function loadLiabilities(){
    const version=++liabVersion;
    const host=$('#ind-liabilities');
    host.innerHTML='<div class="empty">Analizando pasivos ambientales y proximidad hídrica…</div>';
    try{
      const q=query();q.set('radius',liabRadius);q.set('focus',liabFocus);q.set('page',liabPage);q.set('limit','30');
      const d=await api(route('liabilities?'+q));
      if(!alive||version!==liabVersion)return;
      const k=d.kpis;
      const totalPages=Math.max(1,Math.ceil(d.total/d.limit));
      host.innerHTML=`
        <section class="ind-liab-head">
          <div>
            <span class="eyebrow">VIGILANCIA SATELITAL DE PASIVOS HIDROCARBURÍFEROS · FASE 1 + 2B EN VIVO</span>
            <h3>Radar de Priorización Hídrica, Sensores Satelitales y Matriz de Impactos</h3>
            <p>Cruce real entre pozos inactivos/en seguimiento de Chubut, distancias a cuencas hídricas y zonas urbanas, análisis multiespectral Sentinel-2 (NDVI/NDWI 10 m) y capa de plumas de metano NASA EMIT (CH₄).</p>
          </div>
          <button type="button" class="btn" id="ind-print-dossier">Imprimir / Guardar Dossier PDF</button>
        </section>
        <section class="ind-liab-kpis" aria-label="Indicadores de pasivos">
          <article><span>Pozos inactivos / seguimiento</span><strong>${number(k.inactive_total)}</strong><small>Sobre ${number(k.total_wells_scope)} pozos filtrados</small></article>
          <article class="${k.priority_1?'kpi-alert':''}"><span>Prioridad 1 · Revisar primero</span><strong>${number(k.priority_1)}</strong><small>Ficha de seguimiento de inactivos</small></article>
          <article class="${k.near_water_500?'kpi-alert':''}"><span>A ≤ 500 m de agua</span><strong>${number(k.near_water_500)}</strong><small>${number(k.near_water_1000)} a ≤ 1 km de cuerpos de agua</small></article>
          <article><span>A ≤ 1 km de zonas urbanas</span><strong>${number(k.near_urban_1000)}</strong><small>Proximidad cartográfica a áreas pobladas</small></article>
          <article><span>Con referencia satelital</span><strong>${number(k.with_satellite_ref)}</strong><small>Más Sentinel-2 en vivo por pozo</small></article>
        </section>
        <div class="ind-methane-box">
          <div>
            <strong>Monitoreo de Plumas de Metano (CH₄) · NASA EMIT (U.S. GHG Center STAC)</strong>
            <p id="ind-methane-summary">Consultá en vivo las detecciones satelitales publicadas por NASA EMIT sobre Chubut y Argentina, o activá la capa «Plumas CH₄ (NASA EMIT)» directamente en el mapa.</p>
          </div>
          <div class="row-actions">
            <button type="button" class="small-btn" id="ind-check-methane">Consultar NASA EMIT en vivo</button>
            <button type="button" class="small-btn" id="ind-open-methane-map">Ver plumas en el mapa</button>
          </div>
        </div>
        <div class="card ind-liab-bar" style="margin-top:20px">
          <div><label for="liab-radius">Radio de proximidad (agua / zona urbana)</label><select id="liab-radius"><option value="500" ${liabRadius==='500'?'selected':''}>Hasta 500 m (crítico)</option><option value="1000" ${liabRadius==='1000'?'selected':''}>Hasta 1.000 m (1 km)</option><option value="2000" ${liabRadius==='2000'?'selected':''}>Hasta 2.000 m (2 km)</option><option value="5000" ${liabRadius==='5000'?'selected':''}>Hasta 5.000 m (5 km)</option><option value="all" ${liabRadius==='all'?'selected':''}>Sin límite de distancia</option></select></div>
          <div><label for="liab-focus">Enfoque de auditoría</label><select id="liab-focus"><option value="all" ${liabFocus==='all'?'selected':''}>Proximidad hídrica o urbana</option><option value="water" ${liabFocus==='water'?'selected':''}>Solo proximidad a cuerpos de agua</option><option value="urban" ${liabFocus==='urban'?'selected':''}>Solo proximidad a zonas urbanas</option><option value="priority1" ${liabFocus==='priority1'?'selected':''}>Solo Prioridad 1 (revisar primero)</option><option value="inactive" ${liabFocus==='inactive'?'selected':''}>Todos los pasivos inactivos</option></select></div>
        </div>
        <section class="card ind-table-card">
          <div class="card-heading"><h3>Ranking de priorización de auditoría</h3><small>${number(d.total)} pozos cumplen este criterio · ordenados por exposición cartográfica</small></div>
          <div class="table-scroll"><table><thead><tr><th>Exposición</th><th>Pozo / Área</th><th>Empresa / Estado</th><th>Cuenca y agua</th><th>Zona urbana</th><th>Ref. satelital</th><th>Acción</th></tr></thead><tbody>${d.rows.length?d.rows.map(r=>`<tr><td><span class="ind-exp-pill ind-exp-${esc(r.exposure)}">${r.exposure==='alta'?'Alta':r.exposure==='media'?'Media':'Base'}</span><div class="hint">${esc(r.priority)}</div></td><td><strong>${esc(r.name)}</strong><div class="hint">ID ${esc(r.id)} · ${esc(r.area)}</div></td><td><strong>${esc(r.company)}</strong><div class="hint">${esc(r.state)}</div></td><td><strong>${esc(fmtDist(r.dist_water_m))}</strong><div class="hint">${esc(r.water_basin)}${r.water_body?' · '+esc(r.water_body):''}</div></td><td><strong>${esc(fmtDist(r.dist_urban_m))}</strong><div class="hint">${esc(r.urban_name||r.locality_name||'Sin localidad cercana')}</div></td><td>${r.has_image?'<span class="ind-phase-tag">Base + S2</span>':'<span class="ind-phase-tag pending">S2 en vivo</span>'}</td><td><button type="button" class="small-btn" data-locate-well="${esc(r.id)}">Ubicar y analizar</button></td></tr>`).join(''):'<tr><td colspan="7" class="empty">No se encontraron pasivos con el radio y enfoque seleccionados. Probá ampliar el radio o limpiar los filtros superiores.</td></tr>'}</tbody></table></div>
          <div class="ind-pagination"><button class="small-btn" id="liab-prev" ${liabPage<=1?'disabled':''}>Anterior</button><span>Página ${d.total?liabPage:0} de ${d.total?totalPages:0}</span><button class="small-btn" id="liab-next" ${liabPage>=totalPages?'disabled':''}>Siguiente</button></div>
        </section>
        ${d.basins.length?`<section class="card ind-matrix-card"><div class="card-heading"><h3>Distribución de pasivos por cuenca hídrica provincial</h3><small>Top ${d.basins.length} cuencas con pozos inactivos</small></div><div class="table-scroll"><table><thead><tr><th>Cuenca hídrica</th><th>Pasivos inactivos</th><th>Prioridad 1</th><th>A ≤ 1 km de agua</th><th>A ≤ 1 km zona urbana</th></tr></thead><tbody>${d.basins.map(b=>`<tr><td><strong>${esc(b.basin)}</strong></td><td>${number(b.inactive)}</td><td>${number(b.priority1)}</td><td>${number(b.near_water_1000)}</td><td>${number(b.near_urban_1000)}</td></tr>`).join('')}</tbody></table></div></section>`:''}
        <section class="card ind-matrix-card">
          <div class="card-heading"><h3>Matriz Ejecutiva de Impactos y Daños Ambientales (Pozos Inactivos y Mal Sellados)</h3><small>4 vectores ambientales · Cuadro para presentaciones B2G / B2B</small></div>
          <div class="table-scroll"><table><thead><tr><th>Vector ambiental</th><th>Mecanismo de daño</th><th>Consecuencia crítica</th><th>Indicador satelital detectable</th><th>Estado en AITUE</th></tr></thead><tbody>${d.matrix.map(m=>`<tr><td><strong>${esc(m.vector)}</strong></td><td>${esc(m.mechanism)}</td><td>${esc(m.consequence)}</td><td>${esc(m.indicator)}</td><td><span class="ind-phase-tag ${m.phase.startsWith('Preparado')?'pending':''}">${esc(m.phase)}</span></td></tr>`).join('')}</tbody></table></div>
          <div class="ind-matrix-details">
            <article class="ind-matrix-axis"><h4>1. Contaminación de Recursos Hídricos</h4><ul><li><strong>Salinización de acuíferos:</strong> fallos de cementación o casing permiten la migración de salmueras hacia napas de agua dulce y riego.</li><li><strong>Metales pesados y BTEX:</strong> lixiviación de Pb, Hg, As, Cd, Ba, Cr y compuestos aromáticos hacia ríos y humedales.</li><li><strong>Afloramiento de crudo:</strong> películas superficiales que bloquean la oxigenación del agua (detectables por Radar SAR y anomalías NDWI).</li></ul></article>
            <article class="ind-matrix-axis"><h4>2. Emisiones Atmosféricas Fugitivas</h4><ul><li><strong>Gas metano (CH₄):</strong> pozos mal sellados actúan como chimeneas continuas con &gt;80× potencial de calentamiento que el CO₂ (20 años).</li><li><strong>Detección satelital activa:</strong> capa NASA EMIT (U.S. GHG Center) integrada al mapa + lista para Carbon Mapper / Sentinel-5P.</li></ul></article>
            <article class="ind-matrix-axis"><h4>3. Degradación de Suelos y Biodiversidad</h4><ul><li><strong>Esterilización química:</strong> derrames crónicos alteran el pH y destruyen la microbiota edáfica.</li><li><strong>Estrés hídrico y flora nativa:</strong> "calvas" de vegetación detectables mediante índices Sentinel-2 (NDVI / NDWI a 10 m) en vivo desde la ficha de cada pozo.</li></ul></article>
            <article class="ind-matrix-axis"><h4>4. Inestabilidad Geotécnica del Terreno</h4><ul><li><strong>Subsidencia y colapso:</strong> lavado de estratos someros alrededor de anulares mal cementados generando hundimientos o cráteres.</li><li><strong>Trazabilidad pre/post remediación:</strong> series temporales comparativas para certificar el cierre técnico definitivo ante reguladores y reportes ESG.</li></ul></article>
          </div>
          <p class="ind-chart-note">${esc(d.scope_note)}</p>
        </section>`;
      $('#liab-radius').onchange=e=>{liabRadius=e.target.value;liabPage=1;loadLiabilities();};
      $('#liab-focus').onchange=e=>{liabFocus=e.target.value;liabPage=1;loadLiabilities();};
      $('#liab-prev')?.addEventListener('click',()=>{if(liabPage>1){liabPage--;loadLiabilities();}});
      $('#liab-next')?.addEventListener('click',()=>{if(liabPage<totalPages){liabPage++;loadLiabilities();}});
      $('#ind-print-dossier')?.addEventListener('click',()=>window.print());
      $('#ind-open-methane-map')?.addEventListener('click',()=>container._showMethaneOnMap?.());
      $('#ind-check-methane')?.addEventListener('click',async e=>{
        const btn=e.currentTarget;btn.disabled=true;btn.textContent='Consultando…';
        try{
          methaneData=await api(route('methane?scope=argentina'));
          if(!alive)return;
          const latestDate=methaneData.plumes?.[0]?.datetime?date(methaneData.plumes[0].datetime):'—';
          $('#ind-methane-summary').textContent=`NASA EMIT (emit-ch4plume-v1): ${methaneData.chubut_count} plumas en Chubut · ${methaneData.count} plumas detectadas en Argentina (última captura publicada: ${latestDate}).`;
        }catch(err){if(alive)$('#ind-methane-summary').textContent=err.message;}
        finally{if(alive){btn.disabled=false;btn.textContent='Actualizar NASA EMIT';}}
      });
      host.querySelectorAll('[data-locate-well]').forEach(btn=>btn.onclick=()=>container._switchToWell?.(btn.dataset.locateWell));
    }catch(error){if(alive&&version===liabVersion)host.innerHTML=`<div class="notice">${esc(error.message)}</div>`;}
  }
  async function loadSources(){if(sourceLoaded)return;$('#ind-sources').innerHTML='<div class="empty">Consultando fuentes y cobertura…</div>';try{const d=await api(route('sources'));if(!alive)return;sourceLoaded=true;$('#ind-sources').innerHTML=`<section class="card ind-source-card"><h3>Archivos incorporados</h3><p>Los originales permanecen en su carpeta de origen. Se incorporó un respaldo SQLite consistente y una copia del mapa HTML, con un índice de consulta para el portal.</p>${summary.files.map(f=>`<div class="ind-file"><strong>${esc(f.name)}</strong><span>${number(f.bytes/1024/1024)} MB · SHA-256 ${esc(f.sha256)}</span>${f.original_sha256?`<span>SHA-256 del archivo de origen: ${esc(f.original_sha256)} · ${esc(f.preservation)}</span>`:''}${summary.canDownloadOriginal?`<a class="small-btn" href="/api/${route('files/'+f.kind)}" download>${f.kind==='database'?'Descargar base incorporada':'Descargar mapa original'}</a>`:''}</div>`).join('')}<p class="hint">Los archivos originales se descargan únicamente con una cuenta administradora. La base completa se mantiene fuera del repositorio Git.</p></section><section class="card ind-source-card"><h3>Cobertura del conjunto aportado</h3><div class="table-scroll"><table><thead><tr><th>Concepto</th><th>Cantidad</th><th>Alcance</th></tr></thead><tbody>${d.summary.map(r=>`<tr><td>${esc(r.concepto)}</td><td>${number(r.cantidad)}</td><td>${esc(r.observacion)}</td></tr>`).join('')}</tbody></table></div></section><section class="card ind-source-card"><h3>Fuentes documentadas en el archivo</h3>${d.sources.map(s=>`<div class="ind-source-row"><strong>${esc(s.nombre)}</strong><span>${esc(s.entidad||'')} · Consulta ${date(s.fecha_consulta)}</span><p>${esc(s.alcance||'')}</p>${link(s.url)}</div>`).join('')}</section><section class="card ind-source-card"><h3>Pendientes documentales</h3>${d.notes.map(n=>`<div class="ind-source-row"><strong>${esc(n.tema)}</strong><span>${esc(n.estado)}</span><p>${esc(n.informacion_necesaria)}</p><p class="hint">${esc(n.motivo)}</p></div>`).join('')}</section>`;}catch(error){if(alive)$('#ind-sources').textContent=error.message;}}
  start();return ()=>{alive=false;window.removeEventListener('keydown',onMapKey);document.body.classList.remove('ind-map-open');observer?.disconnect();map?.remove();};
}

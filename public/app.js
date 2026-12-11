import { header, footer, logo } from './chrome.js';
import { mountAlerts } from './alerts.js';
import { mountOperations } from './operations.js';
import { mountGb } from './gb.js';
import { mountSatellite } from './satellite.js';
import { mountTracking } from './tracking.js';
const $ = s => document.querySelector(s);
const app = $('#app');
const initEmbedMode = () => {
  try {
    const p = new URLSearchParams(location.search);
    if (p.get('embed') === '1') sessionStorage.setItem('aitue_embed', '1');
    else if (p.get('embed') === '0') sessionStorage.removeItem('aitue_embed');
    if (p.get('embed') === '1' || (window.self !== window.top && sessionStorage.getItem('aitue_embed') === '1')) {
      document.documentElement.classList.add('is-embedded');
    }
  } catch {}
};
initEmbedMode();
const initialView=()=>({'sistema':'sistema','gestion-gb':'gb','reporte-satelital':'satellite','trackeo-video':'tracking','centro-alertas':'alertas'})[new URLSearchParams(location.search).get('app')]||'inicio';
let state, view=initialView(), disposeModule=()=>{};
const roleNames = {superadmin:'Superadministrador',admin:'Administrador',controlador:'Controlador',usuario:'Usuario final'};
const roleOrder = Object.keys(roleNames);
const escape = v => String(v ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icons = {grid:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',users:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M16 3a4 4 0 0 1 0 8 M22 21v-2a4 4 0 0 0-3-3.87 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',shield:'M12 3 3 7v5c0 5 9 9 9 9s9-4 9-9V7z M8 12l3 3 5-6',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 7v5l3 2',plus:'M12 5v14 M5 12h14',arrow:'M5 12h14 M13 6l6 6-6 6',search:'M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',home:'m3 10 9-7 9 7v10H3z M9 20v-7h6v7',check:'m5 12 4 4L19 6',lock:'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3',branch:'M6 3v12a3 3 0 0 0 3 3h8 M6 8h11 M17 5v6 M17 15v6',external:'M14 3h7v7 M21 3 11 13 M10 3H3v18h18v-7'};
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name] || icons.grid}"/></svg>`;
const initials = name => name.split(' ').filter(Boolean).slice(0,2).map(x=>x[0]).join('').toUpperCase();
const accessMap = `<div class="access-map" aria-hidden="true"><div class="map-line vertical"></div><div class="map-line horizontal"></div><div class="map-node hub">${icon("lock")} AITUE CENTRAL</div><div class="map-node left">${icon("grid")} Aplicaciones</div><div class="map-node center">${icon("users")} Equipo</div><div class="map-node right">${icon("shield")} Permisos</div><span class="map-note">Un ecosistema conectado</span></div>`;
const brand = `<div class="brand">${logo()}</div>`;
async function api(url, options={}) { const res=await fetch('/api/'+url,{...options,headers:{'Content-Type':'application/json','X-Aitue-Request':'1',...options.headers}}); const data=await res.json(); if(!res.ok) { if(res.status===401 && state){state=null;await boot();} throw Object.assign(new Error(data.error || 'No se pudo completar la operación.'),{status:res.status});} return data; }
const post=(url,data)=>api(url,{method:'POST',body:JSON.stringify(data)});
function toast(text){$('#toast').textContent=text;$('#toast').className='visible';clearTimeout(toast.timer);toast.timer=setTimeout(()=>$('#toast').className='',4500);}
function badge(role){return `<span class="badge ${role}">${escape(roleNames[role])}</span>`;}
function since(date){return new Date(date).toLocaleString('es-AR',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'});}
async function boot(){try{const status=await api('status');if(!status.user)return authScreen(status.needsSetup);await refresh();}catch(e){app.innerHTML=`<div class="loading">${escape(e.message)}<br>Recargá la página para volver a intentar.</div>`;}}
function openAccessDialog(setup){
  const original=$('#auth-form');
  if(!original)return;
  const modal=$('#modal');
  if(modal.open)return;
  const form=original.cloneNode(true);
  form.id='access-form';
  form.reset();
  form.querySelector('.error').textContent='';
  form.querySelector('[type="submit"]').disabled=false;
  // Evitar IDs duplicados y mantener cada etiqueta asociada a su campo.
  form.querySelectorAll('[id]').forEach(field=>field.id='access-'+field.id);
  form.querySelectorAll('label[for]').forEach(label=>label.htmlFor='access-'+label.htmlFor);
  const title=form.querySelector('h2');
  title.id='access-title';
  if(setup){
    title.textContent='Crear cuenta principal';
    form.querySelector('.intro').textContent='El portal todavía no tiene cuentas. Creá el primer superadministrador para activar el acceso de AITUE.';
  }
  const close=document.createElement('button');
  close.type='button';close.className='close access-close';close.textContent='×';
  close.setAttribute('aria-label','Cerrar acceso');close.onclick=()=>modal.close();
  modal.classList.add('access-dialog');
  modal.setAttribute('aria-labelledby','access-title');
  modal.replaceChildren(close,form);
  const submit=original.onsubmit;
  form.onsubmit=async event=>{await submit(event);if(state?.user)modal.close();};
  modal.addEventListener('close',()=>{
    modal.classList.remove('access-dialog');
    modal.removeAttribute('aria-labelledby');
    modal.replaceChildren();
  },{once:true});
  modal.showModal();
  form.querySelector('input')?.focus({preventScroll:true});
}
function authScreen(setup){disposeModule();disposeModule=()=>{};app.dataset.screen="auth";app.innerHTML=`${header()}<main class="login" id="inicio"><section class="login-story">${brand}<div class="login-copy"><span class="eyebrow">Tu ecosistema de trabajo</span><h1>Tu equipo.<br> Tus apps.<br> Un solo lugar.</h1><p>El punto de encuentro para trabajar, organizar tu equipo y acceder a las herramientas de AITUE.</p>${accessMap}<div class="login-roles" id="estructura"><span>ACCESO POR ROLES</span><p>Superadministrador <b>→</b> Administrador <b>→</b> Controlador <b>→</b> Usuario final</p></div><div class="login-feature">${icon('shield')} Acceso centralizado, permisos a tu medida</div></div><div class="login-foot"><span>AITUE · Portal de aplicaciones</span><span>Creado para conectar.</span></div></section><section class="login-form-area" id="acceso"><form id="auth-form" class="login-form"><span class="eyebrow">${setup?'Comencemos':'Bienvenido a AITUE'}</span><h2>${setup?'Creá tu espacio':'Iniciar sesión'}</h2><p class="intro">${setup?'Configurá la primera cuenta de superadministrador para comenzar a organizar tus aplicaciones y usuarios.':'Ingresá con tu cuenta para acceder a tus aplicaciones.'}</p><div class="error" role="alert"></div>${setup?'<div class="field"><label for="name">Nombre completo</label><input id="name" name="name" autocomplete="name" required maxlength="100" placeholder="Tu nombre y apellido"></div>':''}<div class="field"><label for="email">Correo electrónico</label><input id="email" name="email" type="email" autocomplete="username" required maxlength="254" placeholder="nombre@tuempresa.com"></div><div class="field"><label for="password">Contraseña</label><input id="password" name="password" type="password" autocomplete="${setup?'new-password':'current-password'}" required ${setup?'minlength="12"':''} maxlength="128" placeholder="${setup?'Al menos 12 caracteres':'Ingresá tu contraseña'}"></div>${setup?'<div class="field"><label for="confirm">Confirmar contraseña</label><input id="confirm" name="confirm" type="password" autocomplete="new-password" required minlength="12" maxlength="128"></div>':''}<button class="btn" type="submit">${setup?'Crear cuenta principal':'Ingresar al portal'} ${icon('arrow')}</button><p class="security">${icon('lock')} ${setup?'Esta configuración se realiza una sola vez.':'El acceso está sujeto a los permisos de tu cuenta.'}</p></form></section></main>${footer()}`;
$('#auth-form').onsubmit=async e=>{e.preventDefault();const form=e.currentTarget;const b=Object.fromEntries(new FormData(form));const error=form.querySelector('.error');error.textContent='';if(setup&&b.password!==b.confirm){error.textContent='Las contraseñas no coinciden.';return;}const btn=form.querySelector('button');btn.disabled=true;try{await post(setup?'setup':'login',b);view=initialView();await refresh();}catch(e){error.textContent=e.message;btn.disabled=false;}};
document.querySelectorAll('[data-open-access], a[href="#acceso"]').forEach(trigger=>{
  trigger.onclick=event=>{event.preventDefault();openAccessDialog(setup);};
});
}
async function refresh(){state=await api('dashboard');render();}
const canCreate=()=>state.user.role==='superadmin'||state.user.can_create;
function render(){
  disposeModule();disposeModule=()=>{};
  const u=state.user;if(view==='sistema'&&u.role!=='superadmin')view='inicio';const labels={sistema:'Estado del sistema',alertas:'Centro de alertas',tracking:'Trackeo / Streaming de video',satellite:'Reporte satelital',gb:'Gestión de GB',inicio:'Resumen general',apps:'Aplicaciones',usuarios:'Usuarios y accesos',roles:'Roles y permisos',actividad:'Actividad'};
  app.dataset.screen='dashboard';
  app.innerHTML=header(u,['gb','satellite','tracking'].includes(view)?'apps':view)+`<div class="shell" id="inicio"><div class="topbar"><div class="breadcrumb">Portal AITUE <span>/</span> <strong>${labels[view]}</strong></div><div class="topright"><span>${new Date().toLocaleDateString('es-AR',{day:'numeric',month:'long',year:'numeric'})}</span>${badge(u.role)}</div></div><main class="main" id="main"></main></div>`+footer(u,view);
  if(view==='sistema')disposeModule=mountOperations($('#main'),{api});if(view==='alertas')disposeModule=mountAlerts($('#main'),{api,toast});if(view==='tracking')disposeModule=mountTracking($('#main'),{api,toast});if(view==='satellite')disposeModule=mountSatellite($('#main'),{api,toast});if(view==='gb')mountGb($('#main'),{api,user:u,toast});if(view==='inicio')overview();if(view==='usuarios')usersScreen();if(view==='apps')appsScreen();if(view==='roles')rolesScreen();if(view==='actividad')activityScreen();
  document.querySelectorAll('[data-view]').forEach(btn=>btn.onclick=()=>{view=btn.dataset.view;render();window.scrollTo({top:0,behavior:'instant'});});
  $('#logout').onclick=async()=>{try{await post('logout',{});state=null;view='inicio';await boot();window.scrollTo({top:0,behavior:'instant'});}catch(e){toast(e.message);}};
  document.querySelectorAll('[data-action="new-user"]').forEach(el=>el.onclick=()=>userDialog());document.querySelectorAll('[data-action="change-pwd"]').forEach(el=>el.onclick=()=>passwordDialog());document.querySelectorAll('[data-action="new-app"]').forEach(el=>el.onclick=()=>appDialog());document.querySelectorAll('[data-goto]').forEach(el=>el.onclick=()=>{view=el.dataset.goto;render();window.scrollTo({top:0,behavior:'instant'});});
}
function heading(eyebrow,title,desc,action=''){return `<div class="page-head"><div><div class="eyebrow">${eyebrow}</div><h1>${title}</h1><p class="muted">${desc}</p></div>${action}</div>`;}
const newUser=()=>canCreate()?`<button class="btn" data-action="new-user">${icon('plus')} Crear usuario</button>`:'';
function roleRows(){const desc={superadmin:'Control total del ecosistema AITUE.',admin:'Administra usuarios y accesos de su equipo.',controlador:'Opera las aplicaciones que tiene asignadas.',usuario:'Accede a las aplicaciones autorizadas.'};return roleOrder.map((r,i)=>`<div class="role-row"><div class="role-symbol">${icon(i===0?'shield':i===1?'branch':i===2?'users':'lock')}</div><div><strong>${roleNames[r]}</strong><p>${desc[r]}</p></div><span class="level">NIVEL ${i+1}</span></div>`).join('');}
function activityList(){return state.audit.length?state.audit.slice(0,5).map(a=>`<div class="activity"><div class="activity-icon">${icon(a.action.includes('sesión')?'lock':'check')}</div><div><strong>${escape(a.action)}</strong><p>${escape(a.actor_name)} · ${escape(a.target)}<br>${since(a.created_at)}</p></div></div>`).join(''):'<div class="empty">La actividad de tu equipo aparecerá acá.</div>';}
function overview(){const count=state.users.length;$('#main').innerHTML=heading('Panel de control',`Hola, ${escape(state.user.name.split(' ')[0])} `,'Tu equipo, tus aplicaciones y sus accesos. Todo en un mismo lugar.',newUser())+`<section class="hero"><div><span class="eyebrow">Un espacio compartido</span><h2>Tu equipo, bien conectado.</h2><p>Administrá quién puede ingresar, qué puede hacer y cómo se conecta cada persona con las aplicaciones de AITUE.</p></div><div class="hero-art" aria-hidden="true"><div class="orb"></div><div class="orb two"></div><div class="tile a">${icon('users')}</div><div class="tile b">${icon('shield')}</div><div class="tile c">${icon('grid')}</div></div></section><section class="stats" aria-label="Resumen">${[['Aplicaciones disponibles',state.apps.length,'Accesibles desde tu cuenta','grid'],['Usuarios en tu alcance',count,'Incluye tu cuenta','users'],['Usuarios activos',state.users.filter(u=>u.active).length,'Acceso habilitado','check'],['Niveles de acceso',4,'Jerarquía de permisos','shield']].map(([label,n,sub,i])=>`<article class="stat"><div class="stat-top">${label}${icon(i)}</div><strong>${n}</strong><small>${sub}</small></article>`).join('')}</section><div class="grid-bottom"><section class="card"><div class="card-heading"><h2>Una estructura, permisos claros</h2><small>4 niveles</small></div>${roleRows()}</section><section class="card"><div class="card-heading"><h2>Actividad reciente</h2><button class="text-button" data-goto="actividad">Ver todo ↗</button></div>${activityList()}</section></div>`;}
function usersScreen(){
  const headerActions=`<div class="page-actions"><button class="btn secondary" data-action="change-pwd">${icon('lock')} Mi contraseña</button>${newUser()}</div>`;
  const appMap=new Map(state.apps.map(a=>[a.id,a.name]));
  const activeCount=state.users.filter(u=>u.active).length;
  const inactiveCount=state.users.length-activeCount;
  $('#main').innerHTML=heading('Administración','Usuarios y accesos',`${state.users.length} cuentas en tu alcance · ${activeCount} activas · ${inactiveCount} inactivas.`,headerActions)+`<div class="toolbar"><div class="search">${icon('search')}<input id="user-search" aria-label="Buscar usuarios" placeholder="Buscar por nombre o correo…"></div><select id="role-filter" aria-label="Filtrar por rol" style="max-width:210px"><option value="">Todos los roles</option>${roleOrder.map(r=>`<option value="${r}">${roleNames[r]}</option>`).join('')}</select><select id="status-filter" aria-label="Filtrar por estado" style="max-width:170px"><option value="">Todos los estados</option><option value="active">Activos (${activeCount})</option><option value="inactive">Inactivos (${inactiveCount})</option></select></div><div class="card table-scroll"><table><thead><tr><th>Persona</th><th>Rol</th><th>Aplicaciones</th><th>Estado</th><th>Acciones</th></tr></thead><tbody id="user-rows"></tbody></table></div><p class="hint">El superadministrador administra todas las cuentas excepto la propia (nombre, correo, rol, contraseña, accesos y eliminación). Los demás administran roles inferiores de su rama.</p>`;
  const draw=()=>{
    const query=$('#user-search').value.toLowerCase();
    const role=$('#role-filter').value;
    const status=$('#status-filter').value;
    const list=state.users.filter(u=>(!role||u.role===role)&&(!status||(status==='active'?u.active:!u.active))&&`${u.name} ${u.email}`.toLowerCase().includes(query));
    $('#user-rows').innerHTML=list.length?list.map(u=>{
      const appsHtml=u.role==='superadmin'?'<span class="app-chip">Todas</span>':u.apps.length?`<div class="app-chips">${u.apps.map(id=>`<span class="app-chip">${escape(appMap.get(id)||id)}</span>`).join('')}</div>`:'<span class="hint">Sin apps</span>';
      const actionHtml=u.id!==state.user.id?`<button class="small-btn" data-edit="${u.id}">Administrar</button>`:`<button class="small-btn" data-action="change-pwd">Cambiar contraseña</button>`;
      return `<tr><td><div class="user-cell"><div class="avatar">${escape(initials(u.name))}</div><div><strong>${escape(u.name)}${u.id===state.user.id?' <span class="hint">(vos)</span>':''}</strong><small>${escape(u.email)}</small></div></div></td><td>${badge(u.role)}</td><td>${appsHtml}</td><td><span class="badge ${u.active?'':'off'}"><span class="dot"></span>${u.active?'Activo':'Inactivo'}</span></td><td><div class="row-actions">${actionHtml}</div></td></tr>`;
    }).join(''):'<tr><td colspan="5" class="empty">No se encontraron usuarios.</td></tr>';
    document.querySelectorAll('[data-edit]').forEach(el=>el.onclick=()=>userDialog(state.users.find(u=>u.id===el.dataset.edit)));
    document.querySelectorAll('#user-rows [data-action="change-pwd"]').forEach(el=>el.onclick=()=>passwordDialog());
  };
  $('#user-search').oninput=draw;$('#role-filter').onchange=draw;$('#status-filter').onchange=draw;draw();
}
function appsScreen(){$('#main').innerHTML=heading('Tu ecosistema','Aplicaciones','Un solo lugar para entrar a las herramientas de AITUE.',state.user.role==='superadmin'?`<button class="btn" data-action="new-app">${icon('plus')} Agregar aplicación</button>`:'')+`<div class="notice">Gestión de GB, Reporte satelital y Trackeo / Streaming de video están integradas al login y los permisos de AITUE CENTRAL. Las aplicaciones externas requieren conectar su autenticación antes de proteger el acceso directo.</div>`+(state.apps.length?`<div class="app-grid">${state.apps.map(a=>`<article class="app-card"><div class="app-logo">${icon('grid')}</div><h3>${escape(a.name)}</h3><p>${escape(a.description||'Aplicación del ecosistema AITUE.')}</p><button class="btn secondary" data-launch="${a.id}">Ingresar ${icon('external')}</button></article>`).join('')}</div>`:`<section class="empty-apps"><div><div class="app-logo">${icon('grid')}</div><h3>${state.user.role==='superadmin'?'Tu ecosistema empieza acá':'Todavía no tenés aplicaciones asignadas'}</h3><p>${state.user.role==='superadmin'?'Agregá la primera aplicación de AITUE. Después podrás habilitar el acceso para cada persona de tu equipo.':'Cuando tu administrador habilite tus accesos, vas a encontrar tus aplicaciones en este espacio.'}</p>${state.user.role==='superadmin'?'<button class="btn" data-action="new-app">Agregar primera aplicación</button>':''}</div></section>`);document.querySelectorAll('[data-launch]').forEach(el=>el.onclick=async()=>{try{const {url}=await api(`apps/${el.dataset.launch}/launch`);window.location.assign(url);}catch(e){toast(e.message);}});}
function rolesScreen(){$('#main').innerHTML=heading('Control de acceso','Roles y permisos','Una jerarquía clara para trabajar con autonomía.')+`<section class="card">${roleRows()}</section><div class="notice" style="margin-top:20px"><strong>Cómo se heredan los permisos</strong><br>Los administradores y controladores solo pueden crear roles inferiores y asignar sus propios accesos. Los superadministradores pueden crear otros superadministradores. El permiso para crear subusuarios se habilita por cuenta. El usuario final es el último nivel y no puede crear cuentas. El superadministrador administra todo el portal; los demás administran su propia rama.<br><br>Cuando se retira el acceso a una aplicación, también se retira de los descendientes. Reactivar una cuenta no reactiva automáticamente a sus subusuarios.</div>`;}
function activityScreen(){$('#main').innerHTML=heading('Seguimiento','Actividad del equipo','Los últimos movimientos dentro de tu alcance de administración.')+`<div class="card table-scroll"><table><thead><tr><th>Fecha</th><th>Persona</th><th>Acción</th><th>Detalle</th></tr></thead><tbody>${state.audit.length?state.audit.map(a=>`<tr><td>${since(a.created_at)}</td><td>${escape(a.actor_name)}</td><td>${escape(a.action)}</td><td>${escape(a.target)}</td></tr>`).join(''):'<tr><td colspan="4" class="empty">Todavía no hay movimientos.</td></tr>'}</tbody></table></div><p class="hint">Se muestran hasta 30 movimientos recientes de tu equipo.</p>`;}
function openDialog(title,intro,fields,onSubmit,extraLeft=''){const modal=$('#modal');modal.innerHTML=`<form id="dialog-form"><div class="dialog-head"><h2>${title}</h2><button type="button" class="close" aria-label="Cerrar">×</button></div><p class="dialog-intro">${intro}</p><div class="error" role="alert"></div>${fields}<div class="dialog-actions ${extraLeft?'dialog-actions-split':''}">${extraLeft}<div class="dialog-actions-right"><button type="button" class="btn secondary cancel">Cancelar</button><button type="submit" class="btn">Guardar ${icon('check')}</button></div></div></form>`;modal.querySelector('.close').onclick=()=>modal.close();modal.querySelector('.cancel').onclick=()=>modal.close();modal.showModal();modal.querySelector('form').onsubmit=async e=>{e.preventDefault();const form=e.currentTarget;const btn=form.querySelector('[type="submit"]');btn.disabled=true;try{await onSubmit(form);modal.close();await refresh();toast('Cambios guardados correctamente.');}catch(e){form.querySelector('.error').textContent=e.message;}finally{btn.disabled=false;}};}
function passwordDialog(){
  openDialog('Cambiar mi contraseña','Actualizá la contraseña de tu cuenta actual. Tus otras sesiones abiertas se cerrarán automáticamente.',`<div class="field"><label for="cur-pwd">Contraseña actual</label><input id="cur-pwd" name="currentPassword" type="password" required autocomplete="current-password" maxlength="128"></div><div class="field"><label for="new-pwd">Nueva contraseña</label><input id="new-pwd" name="newPassword" type="password" required minlength="8" maxlength="128" autocomplete="new-password"><div class="hint">Entre 8 y 128 caracteres.</div></div><div class="field"><label for="cfm-pwd">Confirmar nueva contraseña</label><input id="cfm-pwd" name="confirmPassword" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></div>`,async form=>{
    const b=Object.fromEntries(new FormData(form));
    if(b.newPassword!==b.confirmPassword)throw new Error('Las contraseñas nuevas no coinciden.');
    await post('account/password',{currentPassword:b.currentPassword,newPassword:b.newPassword});
  });
}
function userDialog(target){
  const allowed=state.user.role==='superadmin'?['admin','controlador','usuario','superadmin']:roleOrder.filter(r=>roleOrder.indexOf(r)>roleOrder.indexOf(state.user.role));
  const roleOptions=target&&!allowed.includes(target.role)?[target.role,...allowed]:allowed;
  const canDelete=!!target&&state.user.role==='superadmin'&&target.id!==state.user.id;
  const deleteBtn=canDelete?`<button type="button" class="btn danger" id="delete-user-btn">Eliminar usuario</button>`:'';
  openDialog(
    target?'Administrar usuario':'Crear usuario',
    target?escape(target.name)+' · Editá datos, rol, contraseña, accesos o estado.':'La cuenta dependerá de vos y tendrá los permisos que le asignes.',
    `<div class="field"><label for="new-name">Nombre completo</label><input id="new-name" name="name" required maxlength="100" autocomplete="name" value="${target?escape(target.name):''}"></div>
    <div class="field"><label for="new-email">Correo electrónico</label><input id="new-email" name="email" type="email" required maxlength="254" autocomplete="off" value="${target?escape(target.email):''}"></div>
    <div class="field"><label for="new-password">${target?'Restablecer contraseña (opcional)':'Contraseña inicial'}</label><input id="new-password" name="password" type="password" ${target?'minlength="8" placeholder="Dejar vacío para mantener la actual"':'required minlength="12"'} maxlength="128" autocomplete="new-password"><div class="hint">${target?'Entre 8 y 128 caracteres. Si la cambiás, se cerrarán las sesiones activas de este usuario.':'Al menos 12 caracteres. Compartila por un canal privado.'}</div></div>
    <div class="field"><label for="new-role">Rol</label><select id="new-role" name="role">${roleOptions.map(r=>`<option value="${r}" ${(target?.role===r)?'selected':''}>${roleNames[r]}</option>`).join('')}</select></div>
    <div class="field" id="apps-field"><label>Aplicaciones habilitadas</label>${state.apps.length?state.apps.map(a=>`<label class="check"><input type="checkbox" name="apps" value="${a.id}" ${target?.apps.includes(a.id)?'checked':''}>${escape(a.name)}</label>`).join(''):'<p class="hint">Aún no hay aplicaciones para asignar.</p>'}</div>
    <label class="check"><input id="can-create" type="checkbox" name="can_create" ${target?.can_create?'checked':''}>Puede crear subusuarios</label>
    <p class="hint" id="grant-hint">Solo podrá crear roles inferiores y otorgar sus propios accesos.</p>
    ${target?`<label class="check"><input type="checkbox" name="active" ${target.active?'checked':''}>Cuenta activa</label><p class="hint">Desactivar esta cuenta también desactiva sus descendientes y cierra sus sesiones.</p>`:''}`,
    async form=>{
      const b=Object.fromEntries(new FormData(form));
      b.apps=new FormData(form).getAll('apps');
      b.can_create=form.elements.can_create.checked;
      if(target){
        b.active=form.elements.active.checked;
        if(!b.password)delete b.password;
        await api(`users/${target.id}`,{method:'PATCH',body:JSON.stringify(b)});
      }else await post('users',b);
    },
    deleteBtn
  );
  const update=()=>{
    const role=$('#new-role').value;
    $('#can-create').disabled=role==='usuario'||role==='superadmin';
    if(role==='usuario')$('#can-create').checked=false;
    if(role==='superadmin')$('#can-create').checked=true;
    $('#grant-hint').textContent=role==='usuario'?'El usuario final es el último nivel y no puede crear cuentas.':role==='superadmin'?'El superadministrador tiene control total y puede crear otros superadministradores.':'Solo podrá crear roles inferiores y otorgar sus propios accesos.';
  };
  $('#new-role').onchange=update;
  update();
  if(canDelete){
    let armed=false;
    const btn=$('#delete-user-btn');
    btn.onclick=async()=>{
      if(!armed){armed=true;btn.textContent='¿Seguro? Confirmar eliminación';return;}
      btn.disabled=true;
      const errBox=$('#modal .error');
      errBox.textContent='';
      try{
        await api(`users/${target.id}`,{method:'DELETE'});
        $('#modal').close();
        await refresh();
        toast('Usuario eliminado correctamente.');
      }catch(e){
        errBox.textContent=e.message;
        armed=false;
        btn.textContent='Eliminar usuario';
        btn.disabled=false;
      }
    };
  }
}
function appDialog(){openDialog('Agregar aplicación','Registrá una herramienta para incorporarla al portal AITUE.',`<div class="field"><label for="app-name">Nombre de la aplicación</label><input id="app-name" name="name" required maxlength="80" placeholder="Ej. AITUE Gestión"></div><div class="field"><label for="app-description">Descripción</label><textarea id="app-description" name="description" maxlength="250" placeholder="¿Para qué sirve esta aplicación?"></textarea></div><div class="field"><label for="app-url">Dirección de acceso</label><input id="app-url" name="url" type="url" required placeholder="https://…"></div><p class="hint">Registrar una URL no conecta automáticamente su autenticación. La integración se realiza en cada aplicación.</p>`,form=>post('apps',Object.fromEntries(new FormData(form))));}
boot();

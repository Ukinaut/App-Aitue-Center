import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {initializeInnova,validateInnova,importInnova,handleInnova,createInnovaSync} from '../innova.mjs';
import {createInnovaClient,normalizeInnovaApi} from '../innova-client.mjs';
import {innovaCsv} from '../public/innova.js';
const now=Date.parse('2026-10-22T12:00:00Z');
const row={line_number:'SL-TEST-1',name:'Equipo de prueba KIT00001',kit:'KIT00001',active:true,paused:false,static_limit_gb:100,static_unlimited:false,dynamic_limit_gb:null,dynamic_unlimited:true,additional_gb:null,used_gb:12.34};
const input={schema_version:1,source:'innova',retrieval:'xlsx_export',period_label:'Mes actual al exportar',reported_count:1,reported_used_gb:12.34,rows:[row]};
const root={id:'root',name:'Root',active:true,role:'superadmin',apps:[]};
function fixture(t){const db=new DatabaseSync(':memory:');db.exec("PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT);INSERT INTO users VALUES ('root','Root');CREATE TABLE audit(id TEXT,actor_id TEXT,actor_name TEXT,action TEXT,target TEXT,created_at TEXT);CREATE TABLE gb_usage(id TEXT,amount INTEGER);INSERT INTO gb_usage VALUES ('manual',5000);");initializeInnova(db);t.after(()=>db.close());return db;}
const importData=db=>({db,actor:root,input,sourceFile:Buffer.from('Libro de prueba'),sourceName:'export-test.xlsx',capturedAt:new Date(now-1000).toISOString(),now});
test('Innova: importación inmutable, duplicados, libro original y sin alterar consumos manuales',t=>{
  const db=fixture(t),first=importInnova(importData(db));assert.equal(first.lines,1);assert.equal(first.duplicate,false);
  const second=importInnova(importData(db));assert.equal(second.duplicate,true);assert.equal(second.id,first.id);assert.equal(db.prepare('SELECT count(*) n FROM innova_snapshots').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM audit').get().n,1);
  assert.equal(db.prepare('SELECT amount FROM gb_usage').get().amount,5000);
  assert.equal(Buffer.from(db.prepare('SELECT source_file FROM innova_snapshots').get().source_file).toString(),'Libro de prueba');
  const data=JSON.parse(db.prepare('SELECT payload_json FROM innova_snapshots').get().payload_json);assert.equal(data.rows[0].dynamic_unlimited,true);assert.equal(data.rows[0].dynamic_limit_gb,null);assert.equal(data.rows[0].additional_gb,null);
});
test('Innova: faltantes distintos de cero, conciliación y validación antes de persistir',t=>{
  const db=fixture(t),partial={...input,reported_count:2,rows:[row,{...row,line_number:'SL-TEST-2',used_gb:null}]};
  const result=validateInnova(partial);assert.equal(result.missing_usage,1);assert.equal(result.known_used_gb,12.34);
  for(const invalid of [{...input,reported_used_gb:1},{...input,rows:[{...row,used_gb:-1}]},{...input,rows:[{...row,dynamic_limit_gb:1}]},{...input,reported_count:2,rows:[row,row]},{...input,rows:[{...row,used_gb:12.3456}]}])assert.throws(()=>importInnova({...importData(db),input:invalid}),e=>e.status===400);
  assert.equal(db.prepare('SELECT count(*) n FROM innova_snapshots').get().n,0);
  assert.throws(()=>importInnova({...importData(db),capturedAt:new Date(now+3600000).toISOString()}),e=>e.status===400);
});
test('Innova: acceso reservado a administradores, lecturas sin credenciales y CSV protegido',t=>{
  const db=fixture(t),snapshot=importInnova(importData(db));
  const call=(actor,route,method='GET')=>handleInnova({db,actor,url:new URL('http://test/api/gb/innova/'+route),method,send:(status,data)=>({status,data}),fail:(status,message)=>{throw Object.assign(Error(message),{status});}});
  for(const role of ['controlador','usuario'])for(const route of ['snapshots','snapshots/'+snapshot.id])assert.throws(()=>call({role,apps:['aitue-gestion-gb']},route),e=>e.status===403);
  assert.throws(()=>call({role:'admin',apps:[]},'snapshots'),e=>e.status===403);
  const admin={role:'admin',apps:['aitue-gestion-gb']};assert.equal(call(admin,'snapshots').data.snapshots.length,1);const report=call(admin,'snapshots/'+snapshot.id).data;
  assert.equal(report.rows[0].used_gb,12.34);assert.ok(!('source_file' in report));assert.ok(!JSON.stringify(report).includes('password'));
  assert.throws(()=>call(root,'snapshots','POST'),e=>e.status===405);
  const csv=innovaCsv({...report,rows:[{...row,name:'  =HYPERLINK("test")'}]});assert.ok(csv.includes('"\'  =HYPERLINK'));assert.ok(csv.includes('Sin informar')===false);assert.ok(csv.includes('"KIT00001"'));
});
test('Innova: lector XLSX valida columnas, estados, decimales y resumen, y rechaza fórmulas',()=>{
  const python=process.env.INNOVA_IMPORT_PYTHON||'python';
  const result=spawnSync(python,['-c',String.raw`
import importlib.util, tempfile, zipfile
from pathlib import Path
from xml.sax.saxutils import escape
s=importlib.util.spec_from_file_location('reader','scripts/read-innova-export.py');m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
assert m.quantity('1,234.56 GB') == (1234.56,False)
assert m.quantity('Sin límite',True) == (None,True)
assert m.quantity('') == (None,False)
assert m.boolean('Sí') is True and m.boolean('false') is False
for bad in ['1.234,56 GB','-1 GB','NaN GB']:
 try: m.quantity(bad); raise AssertionError('aceptó formato inválido')
 except ValueError: pass
headers=['Número de Línea','Apodo / Nombre','Activa','Límite estático mensual (GB)','Límite dinámico mensual (GB)','Adicionales este mes (GB)','Pausada','Consumo mes actual (GB)']
values=[headers,['SL-TEST-1','PRUEBA KIT00001','Sí','100 GB','Sin límite','','false','12.34 GB'],['#  1','','','','','','','12.34 GB']]
rows=''.join('<row>'+''.join('<c r="'+chr(65+c)+str(i+1)+'" t="inlineStr"><is><t>'+escape(v)+'</t></is></c>' for c,v in enumerate(row))+'</row>' for i,row in enumerate(values))
xml='<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'+rows+'</sheetData></worksheet>'
with tempfile.TemporaryDirectory(prefix='aitue-innova-') as temporary:
 file=Path(temporary)/'test.xlsx'
 def write(contents):
  with zipfile.ZipFile(file,'w') as z:
   z.writestr('xl/sharedStrings.xml','<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>');z.writestr('xl/worksheets/sheet1.xml',contents)
 write(xml);data=m.read_export(file);assert data['reported_count']==1 and data['rows'][0]['used_gb']==12.34
 write(xml.replace('<is>','<f>1+1</f><is>',1))
 try: m.read_export(file); raise AssertionError('aceptó fórmula')
 except ValueError: pass
`],{encoding:'utf8',windowsHide:true});assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
});
const providerRow={service_line_number:'SL-TEST-1',nickname:'Equipo KIT00001',active:true,paused:false,monthly_quota_gb_static:100,monthly_quota_gb_dynamic:null,monthly_purchased_gb:null,current_month_usage_gb:12.34,usage_history:[{private:'no-importar'}]};
test('Innova API: autenticación, consultas fijas, sesión en memoria, renovación y errores sin secretos',async()=>{
  let logins=0,reads=0,expired=true;
  const client=createInnovaClient({email:'test@innova.test',password:'PRUEBA-SOLO-TEST',fetcher:async(url,options)=>{
    assert.equal(options.redirect,'error');assert.ok(options.signal);
    if(url.endsWith('/users/login')){logins++;assert.equal(options.method,'POST');assert.equal(JSON.parse(options.body).password,'PRUEBA-SOLO-TEST');return Response.json({token:'SESSION-SECRETA-DE-PRUEBA'});}
    assert.equal(url,'https://starlinkbk.megatech.la/starlink/companyservicelines');assert.equal(options.method,'GET');assert.equal(options.headers.Authorization,'Bearer SESSION-SECRETA-DE-PRUEBA');reads++;
    if(expired){expired=false;return new Response('',{status:401});}return Response.json([providerRow]);
  }});
  const first=await client.consumption();await client.consumption();assert.equal(logins,2);assert.equal(reads,3);assert.equal(first.retrieval,'innova_api');assert.equal(first.rows[0].dynamic_unlimited,true);assert.ok(!JSON.stringify(first).includes('no-importar'));assert.ok(!JSON.stringify(first).includes('SESSION'));
  const failed=createInnovaClient({email:'test',password:'secret',fetcher:async()=>Response.json({password:'NO-MOSTRAR'},{status:500})});await assert.rejects(()=>failed.consumption(),e=>e.status===503&&!e.message.includes('NO-MOSTRAR'));
  assert.throws(()=>normalizeInnovaApi([{...providerRow,active:undefined}]),e=>e.status===502);assert.throws(()=>normalizeInnovaApi([]),e=>e.status===502);
});
test('Innova API: sincronización auditada, revocación durante consulta, faltantes y protección de saldos',async t=>{
  const db=fixture(t);let clock=now,resolve;const client={configured:()=>true,consumption:()=>new Promise(r=>resolve=r)},service=createInnovaSync({db,client,now:()=>clock});
  let allowed=root;const pending=service.run(root,()=>allowed);await assert.rejects(()=>service.run(root),e=>e.status===409);allowed={...root,active:false};resolve(normalizeInnovaApi([providerRow]));await assert.rejects(()=>pending,e=>e.status===403);assert.equal(db.prepare('SELECT COUNT(*) n FROM innova_snapshots').get().n,0);
  clock+=61000;allowed=root;const next=service.run(root,()=>allowed);resolve({...normalizeInnovaApi([providerRow]),password:'NO-GUARDAR'});const result=await next;assert.equal(result.lines,1);assert.equal(db.prepare('SELECT amount FROM gb_usage').get().amount,5000);
  assert.ok(!Buffer.from(db.prepare('SELECT source_file FROM innova_snapshots').get().source_file).toString().includes('NO-GUARDAR'));
  assert.equal(db.prepare('SELECT last_error FROM innova_sync_state').get().last_error,null);await assert.rejects(()=>service.run(root),e=>e.status===429);
});


test('Innova automática: programación persistida, cambios sin duplicados, autor de sistema y reintento gradual',async t=>{
  const db=fixture(t);let clock=now,reads=0,failed=false,used=12.34;
  const client={configured:()=>true,async consumption(){reads++;if(failed)throw Object.assign(Error('Proveedor no disponible'),{status:503});return normalizeInnovaApi([{...providerRow,current_month_usage_gb:used}]);}};
  const service=createInnovaSync({db,client,now:()=>clock});
  await service.tick();assert.equal(reads,1);assert.equal(service.status().automatic,true);
  const first=db.prepare('SELECT * FROM innova_snapshots').get();assert.equal(first.actor_id,null);
  assert.equal(db.prepare('SELECT actor_name FROM audit').get().actor_name,'Sistema · Innova');
  const result=handleInnova({db,actor:root,url:new URL('http://test/api/gb/innova/snapshots'),method:'GET',connection:service,send:(_,data)=>data,fail:()=>assert.fail()});
  assert.equal(result.snapshots.length,1);assert.equal(result.snapshots[0].actor_name,'Sistema · Innova');assert.equal(result.connection.interval_minutes,5);
  clock+=299999;await service.tick();assert.equal(reads,1);
  clock++;await service.tick();assert.equal(reads,2);assert.equal(db.prepare('SELECT COUNT(*) n FROM innova_snapshots').get().n,1);
  assert.equal(db.prepare('SELECT last_success_at FROM innova_sync_state').get().last_success_at,new Date(clock).toISOString());
  // Un reinicio respeta el último intento registrado.
  await service.stop();const restarted=createInnovaSync({db,client,now:()=>clock});await restarted.tick();assert.equal(reads,2);
  clock+=300000;failed=true;await restarted.tick();assert.equal(reads,3);assert.equal(db.prepare('SELECT snapshot_id FROM innova_sync_state').get().snapshot_id,first.id);
  assert.equal(Date.parse(restarted.status().next_attempt_at)-clock,600000);
  clock+=599999;await restarted.tick();assert.equal(reads,3);
  clock++;failed=false;used=13;await restarted.tick();assert.equal(reads,4);assert.equal(db.prepare('SELECT COUNT(*) n FROM innova_snapshots').get().n,2);
  assert.equal(db.prepare('SELECT failures FROM innova_sync_state').get().failures,0);assert.equal(db.prepare('SELECT amount FROM gb_usage').get().amount,5000);
  await restarted.stop();clock+=3600000;await restarted.tick();assert.equal(reads,4);
});

test('Innova automática: sin credenciales o deshabilitada no consulta; detención espera y no superpone tareas',async t=>{
  const db=fixture(t);let reads=0,resolve,cleared=false;
  const client={configured:()=>true,consumption:()=>{reads++;return new Promise(r=>resolve=r);}};
  for(const options of [{intervalMinutes:0},{client:{...client,configured:()=>false}}]){
    const idle=createInnovaSync({db,client,...options});idle.start();await idle.tick();await idle.stop();assert.equal(reads,0);
  }
  assert.throws(()=>createInnovaSync({db,client,intervalMinutes:NaN}));
  const service=createInnovaSync({db,client,now:()=>now,setTimer:()=>1,clearTimer:()=>{cleared=true;}});
  service.start();assert.equal(reads,1);await service.tick();assert.equal(reads,1);
  await assert.rejects(()=>service.run(root),e=>e.status===409);
  let stopped=false;const stopping=service.stop().then(()=>{stopped=true;});await Promise.resolve();assert.equal(stopped,false);assert.equal(cleared,true);
  resolve(normalizeInnovaApi([providerRow]));await stopping;assert.equal(stopped,true);assert.equal(db.prepare('SELECT COUNT(*) n FROM innova_snapshots').get().n,1);
});


test('Innova: migración conserva exportaciones y referencias; intervalos largos se respetan',async t=>{
  const db=fixture(t);const original=importInnova(importData(db));
  db.prepare('UPDATE innova_sync_state SET snapshot_id=?').run(original.id);
  db.exec(`PRAGMA foreign_keys=OFF;
    CREATE TABLE old_innova(id TEXT PRIMARY KEY,file_sha256 TEXT NOT NULL UNIQUE,source_name TEXT NOT NULL,captured_at TEXT NOT NULL,imported_at TEXT NOT NULL,actor_id TEXT NOT NULL REFERENCES users(id),payload_json TEXT NOT NULL,source_file BLOB NOT NULL);
    INSERT INTO old_innova SELECT * FROM innova_snapshots;DROP TABLE innova_snapshots;ALTER TABLE old_innova RENAME TO innova_snapshots;
    PRAGMA foreign_keys=ON;`);
  initializeInnova(db);initializeInnova(db);
  assert.equal(db.prepare('SELECT id FROM innova_snapshots').get().id,original.id);
  assert.equal(db.prepare('SELECT snapshot_id FROM innova_sync_state').get().snapshot_id,original.id);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
  const service=createInnovaSync({db,client:{configured:()=>true,consumption:async()=>normalizeInnovaApi([providerRow])},now:()=>now,intervalMinutes:1440});
  await service.tick();assert.equal(Date.parse(service.status().next_attempt_at)-now,86400000);await service.stop();
});

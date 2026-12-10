import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initializeTelespazio,readTelespazioCsv,importTelespazio,handleTelespazio,createTelespazioSync,validateTelespazio} from '../telespazio.mjs';
import {normalizeTelespazioApi,createTelespazioClient} from '../telespazio-client.mjs';
import {telespazioCsv} from '../public/telespazio.js';
const headers='Service Nickname,Service Line Number,Service Line Status,Partner Name,Customer Name,Customer Account Number,Service Plan,Service Allocation GB,Consumption GB,Usage (Used / Limit),Top Up,User Terminal,User Terminal ID,Device Status,Active Alerts';
const csv=Buffer.from(headers+'\r\n"Nombre, prueba",SL-TEST-1,Active,Partner,Cliente,001,Plan,50,0,0 / 50,Manual Top Up,KIT0001,000000000000000001,Offline,"Alerta, de prueba"\r\n');
const actor={id:'root',name:'Administrador',role:'superadmin',active:true,apps:[]};
function fixture(t){const db=new DatabaseSync(':memory:');db.exec("PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY);INSERT INTO users VALUES('root');CREATE TABLE audit(id TEXT,actor_id TEXT,actor_name TEXT,action TEXT,target TEXT,created_at TEXT);CREATE TABLE gb_usage(amount INTEGER);INSERT INTO gb_usage VALUES(1000);");initializeTelespazio(db);t.after(()=>db.close());return db;}
test('Telespazio CSV: comillas, faltantes, precisión truncada y filas corruptas',()=>{
  const data=readTelespazioCsv(csv);assert.equal(data.rows.length,1);assert.equal(data.precision,'whole_gb_truncated');assert.equal(data.rows[0].name,'Nombre, prueba');assert.equal(data.rows[0].used_gb,0);assert.equal(data.rows[0].customer_number,'001');
  const empty=readTelespazioCsv(Buffer.from(csv.toString().replace(',50,0,',',50,,')));assert.equal(empty.rows[0].used_gb,null);
  for(const bad of [csv.toString().replace(',50,0,',',50,0.5,'),csv.toString().replace('Service Nickname','Otro encabezado'),csv.toString().replace('SL-TEST-1','<script>'),csv.toString()+'"incompleto',csv.toString()+csv.toString().split('\r\n')[1]+'\r\n'])assert.throws(()=>readTelespazioCsv(Buffer.from(bad)),e=>e.status===400);
});
const apiRow={serviceLineNumber:'SL-TEST-1',serviceLineNickname:'Nombre de prueba',active:true,status:'ONLINE',objectID:'KIT0001',userTerminalId:'terminal-001',partnerName:'Partner',customerName:'Cliente',customerId:'001',servicePlan:'Plan',consumption:12.3456,usageLimit:50,activeAlerts:['TEST_ALERT'],optInProductId:'plan',sfh:{planType:'data_pool_plan'},latitude:-34,longitude:-58,password:'NO-PERSISTIR'};
const envelope=(rows=[apiRow])=>({captured_at:new Date().toISOString(),pages:[{kits:rows,totalNbHits:rows.length,nbHits:rows.length,nbPages:1}]});
test('Telespazio API: cobertura de páginas, decimales y mínimos campos sin posiciones ni secretos',()=>{
  const result=validateTelespazio(normalizeTelespazioApi(envelope()));assert.equal(result.rows[0].used_gb,12.3456);assert.equal(result.rows[0].top_up,'Manual Top Up');assert.equal(result.precision,'provider_decimal');assert.ok(!JSON.stringify(result).includes('latitude'));assert.ok(!JSON.stringify(result).includes('NO-PERSISTIR'));
  const blocks=normalizeTelespazioApi(envelope([{...apiRow,dataBlocks:[{consumedAmountGB:1.11,totalAmountGB:10},{consumedAmountGB:2.22,totalAmountGB:20}]}]));assert.equal(blocks.rows[0].used_gb,3.33);assert.equal(blocks.rows[0].allocated_gb,30);
  assert.equal(normalizeTelespazioApi(envelope([{...apiRow,consumption:null}])).rows[0].used_gb,null);
  for(const bad of [{...envelope(),pages:[null]},{...envelope(),pages:[{kits:[apiRow],totalNbHits:2,nbPages:1}]},envelope([apiRow,apiRow]),envelope([{...apiRow,consumption:-1}])])assert.throws(()=>normalizeTelespazioApi(bad),e=>e.status===503);
  const two={captured_at:new Date().toISOString(),pages:[{kits:[apiRow],totalNbHits:2,nbPages:2},{kits:[{...apiRow,serviceLineNumber:'SL-TEST-2'}],totalNbHits:2,nbPages:2}]};assert.equal(normalizeTelespazioApi(two).rows.length,2);
});
test('Telespazio automática: autor de sistema, sin duplicados, respaldo de última lectura y API local',async t=>{
  const db=fixture(t);let clock=Date.now(),failed=false,reads=0;
  const client={configured:()=>true,async consumption(){reads++;if(failed)throw Object.assign(Error('Proveedor no disponible'),{status:503});return normalizeTelespazioApi(envelope());}};
  const service=createTelespazioSync({db,client,now:()=>clock});await service.tick();assert.equal(reads,1);assert.equal(db.prepare('SELECT actor_id FROM telespazio_snapshots').get().actor_id,null);
  const call=()=>handleTelespazio({db,actor,url:new URL('http://test/api/gb/telespazio/kits'),method:'GET',send:(_,data)=>data,connection:service});
  assert.equal(call().rows[0].used_gb,12.3456);assert.equal(call().live,false);assert.ok(call().last_checked_at);assert.ok(!JSON.stringify(call()).includes('source_file'));
  clock+=300000;await service.tick();assert.equal(reads,2);assert.equal(db.prepare('SELECT count(*) n FROM telespazio_snapshots').get().n,1);
  clock+=300000;failed=true;await service.tick();assert.equal(call().rows.length,1);assert.equal(Date.parse(service.status().next_attempt_at)-clock,600000);
  const restarted=createTelespazioSync({db,client,now:()=>clock});await restarted.tick();assert.equal(reads,3);await restarted.stop();await service.stop();
});
test('Telespazio automática: exclusión manual y revocación durante la consulta del navegador',async t=>{
  const db=fixture(t);let resolve,allowed=actor,closed=false;
  const service=createTelespazioSync({db,client:{configured:()=>true,close(){closed=true;},consumption:()=>new Promise(r=>resolve=r)}});
  const run=service.run(actor,()=>allowed);await assert.rejects(()=>service.run(actor),e=>e.status===409);allowed={...actor,active:false};resolve(normalizeTelespazioApi(envelope()));await assert.rejects(()=>run,e=>e.status===403);assert.equal(db.prepare('SELECT count(*) n FROM telespazio_snapshots').get().n,0);
  await service.stop();assert.equal(closed,true);
});
test('Telespazio capturador: credenciales por entrada privada y cancelación al detener',async()=>{
  let signal,resolve;const client=createTelespazioClient({dataDir:'/private/test',email:'prueba@example.test',password:'PRUEBA-LOCAL',python:'python',runner:async options=>{signal=options.signal;assert.equal(options.config.password,'PRUEBA-LOCAL');return new Promise(r=>resolve=r);}});
  const request=client.consumption();client.close();assert.equal(signal.aborted,true);resolve(envelope());const result=await request;assert.ok(!JSON.stringify(result).includes('PRUEBA-LOCAL'));
  const empty=createTelespazioClient({dataDir:'/private/test',email:'',password:'',python:''});assert.equal(empty.configured(),false);await assert.rejects(()=>empty.consumption(),e=>e.status===503);
});
test('Telespazio: importación auditada, original conservado, sin duplicados ni cambios de saldo',t=>{
  const db=fixture(t),args={db,actor,sourceFile:csv,capturedAt:'2026-10-22T12:00:00Z',now:Date.parse('2026-10-22T13:00:00Z')};const first=importTelespazio(args),second=importTelespazio(args);assert.equal(second.id,first.id);assert.equal(second.duplicate,true);assert.equal(db.prepare('SELECT count(*) n FROM audit').get().n,1);assert.equal(db.prepare('SELECT amount FROM gb_usage').get().amount,1000);assert.deepEqual(Buffer.from(db.prepare('SELECT source_file FROM telespazio_snapshots').get().source_file),csv);
  assert.throws(()=>importTelespazio({...args,capturedAt:'2099-01-01'}),e=>e.status===400);
});
test('Telespazio: identidades restringidas, exportación sin originales y CSV protegido',t=>{
  const db=fixture(t),snapshot=importTelespazio({db,actor,sourceFile:csv,capturedAt:'2026-10-22'});
  const call=(user,route='snapshots',method='GET')=>handleTelespazio({db,actor:user,url:new URL('http://test/api/gb/telespazio/'+route),method,send:(_,data)=>data});
  for(const role of ['controlador','usuario','admin'])assert.throws(()=>call({...actor,role,apps:[]}),e=>e.status===403);
  assert.equal(call(actor).snapshots.length,1);assert.equal(call(actor).connection.automatic,false);
  const report=call(actor,'snapshots/'+snapshot.id);assert.ok(!('source_file' in report));assert.equal(report.rows[0].terminal_id,'000000000000000001');assert.throws(()=>call(actor,'snapshots','POST'),e=>e.status===405);
  const result=telespazioCsv({...report,rows:[{...report.rows[0],name:'=HYPERLINK("test")'}]});assert.ok(result.includes('"\'=HYPERLINK'));assert.ok(result.includes('"\'001"'));assert.ok(result.includes('GB enteros truncados'));
});

import {DatabaseSync} from 'node:sqlite';
import {readFileSync,statSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {initializeInnova,importInnova} from '../innova.mjs';
import {createBackup} from '../backups.mjs';
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),args=process.argv.slice(2);
const option=name=>{const i=args.indexOf(name);if(i<0||!args[i+1])return null;const value=args[i+1];args.splice(i,2);return value;};
let db;
try{
  const filename=option('--file'),email=option('--actor');if(!filename||!email||args.length)throw Error('Uso: npm run import:innova -- --file EXPORT.xlsx --actor CORREO_ADMINISTRADOR');
  const file=path.resolve(filename),before=readFileSync(file);if(before.length>5*1024*1024)throw Error('Archivo demasiado grande.');
  const parser=spawnSync(process.env.INNOVA_IMPORT_PYTHON||'python',[path.join(root,'scripts','read-innova-export.py'),file],{encoding:'utf8',maxBuffer:4*1024*1024,windowsHide:true});
  if(parser.error)throw Error('No se pudo ejecutar Python 3 para leer el libro. Configurá INNOVA_IMPORT_PYTHON.');
  if(parser.status!==0)throw Error(parser.stderr.trim()||'No se pudo validar el libro.');
  const sourceFile=readFileSync(file),hash=b=>createHash('sha256').update(b).digest('hex');if(hash(before)!==hash(sourceFile))throw Error('El archivo cambió durante la lectura.');
  const input=JSON.parse(parser.stdout),dataDir=path.resolve(process.env.DATA_DIR||path.join(root,'data'));
  db=new DatabaseSync(path.join(dataDir,'aitue.sqlite'));db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const user=db.prepare('SELECT id,name,role,active FROM users WHERE email=? COLLATE NOCASE').get(email),actor=user&&{...user,active:!!user.active,apps:db.prepare('SELECT app_id FROM grants WHERE user_id=?').all(user.id).map(r=>r.app_id)};
  if(!actor?.active||!['superadmin','admin'].includes(actor.role)||actor.role!=='superadmin'&&!actor.apps.includes('aitue-gestion-gb'))throw Error('Elegí una cuenta administradora activa con acceso a Gestión de GB.');
  await createBackup({db,dataDir,backupDir:path.resolve(process.env.BACKUP_DIR||path.join(dataDir,'backups'))});
  initializeInnova(db);
  const result=importInnova({db,actor,input,sourceFile,sourceName:path.basename(file),capturedAt:statSync(file).mtime.toISOString()});
  console.log(JSON.stringify(result));
}catch(error){console.error(error.message);process.exitCode=1;}finally{db?.close();}

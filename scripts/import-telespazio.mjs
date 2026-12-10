import {DatabaseSync} from 'node:sqlite';
import {readFileSync,statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {initializeTelespazio,importTelespazio,authorizeTelespazio} from '../telespazio.mjs';
import {createBackup} from '../backups.mjs';
let db;
try{
  const args=process.argv.slice(2),option=name=>{const i=args.indexOf(name);if(i<0||!args[i+1])return null;const value=args[i+1];args.splice(i,2);return value;},file=option('--file'),email=option('--actor');
  if(!file||!email||args.length)throw Error('Uso: npm run import:telespazio -- --file EXPORT.csv --actor CORREO_ADMINISTRADOR');
  const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),dataDir=path.resolve(process.env.DATA_DIR||path.join(root,'data')),filename=path.resolve(file);
  const sourceFile=readFileSync(filename),capturedAt=statSync(filename).mtime.toISOString();
  db=new DatabaseSync(path.join(dataDir,'aitue.sqlite'));db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const user=db.prepare('SELECT id,name,role,active FROM users WHERE email=? COLLATE NOCASE').get(email),actor=user&&{...user,active:!!user.active,apps:db.prepare('SELECT app_id FROM grants WHERE user_id=?').all(user.id).map(r=>r.app_id)};
  authorizeTelespazio(actor);await createBackup({db,dataDir,backupDir:path.resolve(process.env.BACKUP_DIR||path.join(dataDir,'backups'))});initializeTelespazio(db);
  console.log(JSON.stringify(importTelespazio({db,actor,sourceFile,capturedAt})));
}catch(error){console.error(error.message);process.exitCode=1;}finally{db?.close();}

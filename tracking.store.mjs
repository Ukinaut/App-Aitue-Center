import {randomUUID} from 'node:crypto';
import {nextTrackingNumber} from './tracking-access.mjs';
import {initializeVideoStore} from './tracking-video.mjs';
export const TRACKING_APP='aitue-trackeo-video';
export function initializeStore(db){
  db.exec(`CREATE TABLE IF NOT EXISTS tracking_units (
    id TEXT PRIMARY KEY,name TEXT NOT NULL,identifier TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,notes TEXT NOT NULL DEFAULT '',active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tracking_positions (
    id INTEGER PRIMARY KEY,unit_id TEXT NOT NULL REFERENCES tracking_units(id),
    lat REAL NOT NULL,lon REAL NOT NULL,source TEXT NOT NULL,recorded_at TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES users(id));
    CREATE INDEX IF NOT EXISTS tracking_positions_unit ON tracking_positions(unit_id,id DESC);`);
  const columns=new Set(db.prepare('PRAGMA table_info(tracking_positions)').all().map(r=>r.name));
  for(const [name,type] of [['device_id','TEXT'],['speed','REAL'],['altitude','REAL'],['heading','REAL']])if(!columns.has(name))db.exec(`ALTER TABLE tracking_positions ADD COLUMN ${name} ${type}`);
  db.exec(`CREATE TABLE IF NOT EXISTS tracking_devices (
    id TEXT PRIMARY KEY,unit_id TEXT REFERENCES tracking_units(id),name TEXT NOT NULL,
    imei TEXT UNIQUE,psn TEXT UNIQUE,manufacturer TEXT NOT NULL DEFAULT '',model TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT 'manual',external_id TEXT,created_at TEXT NOT NULL,UNIQUE(provider,external_id));
    CREATE TABLE IF NOT EXISTS tracking_cameras (
    id TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES tracking_devices(id),name TEXT NOT NULL,
    channel TEXT NOT NULL,format TEXT NOT NULL,url TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,UNIQUE(device_id,channel));
    CREATE INDEX IF NOT EXISTS tracking_positions_time ON tracking_positions(unit_id,recorded_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS tracking_positions_recorded ON tracking_positions(recorded_at,unit_id);
    CREATE INDEX IF NOT EXISTS tracking_devices_unit ON tracking_devices(unit_id);`);
  const deviceColumns=new Set(db.prepare('PRAGMA table_info(tracking_devices)').all().map(r=>r.name));
  for(const name of ['ingest_hash','ingest_actor_id'])if(!deviceColumns.has(name))db.exec(`ALTER TABLE tracking_devices ADD COLUMN ${name} TEXT`);
  db.exec('BEGIN IMMEDIATE');
  try{
    if(!db.prepare('PRAGMA table_info(tracking_units)').all().some(c=>c.name==='internal_number'))db.exec('ALTER TABLE tracking_units ADD COLUMN internal_number TEXT');
    for(const u of db.prepare('SELECT id FROM tracking_units WHERE internal_number IS NULL ORDER BY rowid').all())db.prepare('UPDATE tracking_units SET internal_number=? WHERE id=?').run(nextTrackingNumber(db),u.id);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS tracking_internal_number ON tracking_units(internal_number COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS tracking_unit_access(unit_id TEXT NOT NULL REFERENCES tracking_units(id),user_id TEXT NOT NULL REFERENCES users(id),PRIMARY KEY(unit_id,user_id));
      CREATE INDEX IF NOT EXISTS tracking_access_user ON tracking_unit_access(user_id,unit_id);`);
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  db.exec(`CREATE TABLE IF NOT EXISTS tracking_sync_state(provider TEXT PRIMARY KEY,last_attempt_at TEXT,last_success_at TEXT,last_error TEXT,failures INTEGER NOT NULL DEFAULT 0,last_stats_json TEXT);INSERT OR IGNORE INTO tracking_sync_state(provider) VALUES('wialon');`);
  db.exec(`CREATE TABLE IF NOT EXISTS tracking_ingest_state(device_id TEXT PRIMARY KEY REFERENCES tracking_devices(id),last_login_at TEXT,last_message_at TEXT,last_position_at TEXT,accepted_count INTEGER NOT NULL DEFAULT 0,position_count INTEGER NOT NULL DEFAULT 0);`);
  db.exec('CREATE INDEX IF NOT EXISTS tracking_positions_device_sample ON tracking_positions(device_id,source,recorded_at,lat,lon)');
  initializeVideoStore(db);
  db.prepare('INSERT OR IGNORE INTO apps VALUES (?,?,?,?,?)').run(TRACKING_APP,'Trackeo / Streaming de video','Seguimiento de unidades, ubicaciones y centro de video.','/?app=trackeo-video','teal');
}
export const Store = {
  getUnits: (db, scope) => {
    return db.prepare(`
      SELECT u.*, p.lat, p.lon, p.source, p.recorded_at, p.speed, p.altitude, p.heading, p.device_id
      FROM tracking_units u
      LEFT JOIN tracking_positions p ON p.id = (
        SELECT id FROM tracking_positions
        WHERE unit_id = u.id
        ORDER BY recorded_at DESC, CASE WHEN source='manual' THEN 1 ELSE 0 END DESC, id DESC LIMIT 1
      )
      WHERE ${scope.sql}
      ORDER BY u.active DESC, u.name, u.id
    `).all(...scope.values);
  },

  createUnit: (db, unitData, internalNumber) => {
    const { id, name, identifier, kind, notes, created_at, updated_at } = unitData;
    db.prepare(`
      INSERT INTO tracking_units(id, name, identifier, kind, notes, active, created_at, updated_at, internal_number)
      VALUES (?,?,?,?,?,1,?,?,?)
    `).run(id, name, identifier, kind, notes, created_at, updated_at, internalNumber);
  },

  updateUnit: (db, id, data) => {
    const { name, kind, notes, updated_at } = data;
    db.prepare(`
      UPDATE tracking_units
      SET name=?, kind=?, notes=?, updated_at=?
      WHERE id=?
    `).run(name, kind, notes, updated_at, id);
  },

  savePosition: (db, pos) => {
    db.prepare(`
      INSERT INTO tracking_positions(unit_id, lat, lon, source, recorded_at, actor_id, device_id, speed, altitude, heading)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(
      pos.unit_id, pos.lat, pos.lon, pos.source, pos.recorded_at,
      pos.actor_id, pos.device_id??null, pos.speed??null, pos.altitude??null, pos.heading??null
    );
  },

  syncDevice: (db, device) => {
    const { id, unit_id, name, imei, provider, external_id, created_at } = device;
    db.prepare(`
      INSERT INTO tracking_devices(id, unit_id, name, imei, provider, external_id, created_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(id, unit_id, name, imei, provider, external_id, created_at);
  },

  updateDeviceExternalId: (db, externalId, id) => {
    db.prepare('UPDATE tracking_devices SET external_id=? WHERE id=?').run(externalId, id);
  },

  getDeviceByExternalId: (db, provider, externalId) => {
    return db.prepare("SELECT * FROM tracking_devices WHERE provider=? AND external_id=?").get(provider, externalId);
  },

  getDeviceByImei: (db, imei) => {
    return db.prepare('SELECT * FROM tracking_devices WHERE imei=?').get(imei);
  },

  saveAccess: (db, unitId, userIds) => {
    db.prepare('DELETE FROM tracking_unit_access WHERE unit_id=?').run(unitId);
    for (const userId of userIds) {
      db.prepare('INSERT INTO tracking_unit_access VALUES (?,?)').run(unitId, userId);
    }
  }
};

export function importWialonUnits({db,items,actor,log=()=>{},now=Date.now()}){
  const stats={created:0,positions:0,conflicts:0,duplicates:0,historical_positions:0},stamp=new Date(now).toISOString();
  db.exec('BEGIN IMMEDIATE');
  try{
    for(const item of items){
      let device=Store.getDeviceByExternalId(db,'wialon',item.external_id);
      if(!device&&item.imei){
        const match=Store.getDeviceByImei(db,item.imei);
        if(match){
          if(match.provider!=='wialon'||match.external_id&&match.external_id!==item.external_id){stats.conflicts++;continue;}
          device=match;Store.updateDeviceExternalId(db,item.external_id,device.id);
        }
      }
      if(!device){
        const identifier='WIALON-'+item.external_id;
        if(db.prepare('SELECT id FROM tracking_units WHERE identifier=?').get(identifier)){stats.conflicts++;continue;}
        const unitId=randomUUID(),id=randomUUID();
        Store.createUnit(db,{id:unitId,name:item.name,identifier,kind:'equipment',notes:'Importada de Wialon; revisar tipo de unidad.',created_at:stamp,updated_at:stamp},nextTrackingNumber(db));
        Store.syncDevice(db,{id,unit_id:unitId,name:item.name,imei:item.imei,provider:'wialon',external_id:item.external_id,created_at:stamp});
        device={id,unit_id:unitId};stats.created++;
      }
      const unit=device.unit_id&&db.prepare('SELECT active FROM tracking_units WHERE id=?').get(device.unit_id);
      if(!unit?.active||!item.position)continue;
      const p=item.position;
      if(db.prepare("SELECT id FROM tracking_positions WHERE device_id=? AND source='wialon' AND recorded_at=?").get(device.id,p.recorded_at)){stats.duplicates++;continue;}
      const latest=db.prepare('SELECT recorded_at FROM tracking_positions WHERE unit_id=? ORDER BY recorded_at DESC,id DESC LIMIT 1').get(device.unit_id);
      if(latest&&Date.parse(p.recorded_at)<Date.parse(latest.recorded_at))stats.historical_positions++;
      Store.savePosition(db,{unit_id:device.unit_id,lat:p.lat,lon:p.lon,source:'wialon',recorded_at:p.recorded_at,actor_id:actor.id,device_id:device.id,speed:p.speed,altitude:p.altitude,heading:p.heading});
      stats.positions++;
    }
    log(actor,'Sincronizó Wialon',`${stats.created} altas; ${stats.positions} posiciones; ${stats.conflicts} conflictos`);
    db.exec('COMMIT');return stats;
  }catch(error){db.exec('ROLLBACK');throw error;}
}

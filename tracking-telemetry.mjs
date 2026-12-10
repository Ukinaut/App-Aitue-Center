export function telemetryForUnits(db,units,now=Date.now()){
  const stamp=new Date(now).toISOString(),rulesReady=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='alert_tracking_rules'").get();
  const latest=db.prepare(`SELECT p.recorded_at FROM tracking_positions p JOIN tracking_devices d ON d.id=p.device_id AND d.unit_id=p.unit_id
    WHERE p.unit_id=? AND p.source IN ('direct','rinho','wialon') AND p.recorded_at<=? ORDER BY p.recorded_at DESC,p.id DESC LIMIT 1`);
  const count=db.prepare('SELECT COUNT(*) n FROM tracking_devices WHERE unit_id=?'),rule=rulesReady?db.prepare('SELECT stale_minutes FROM alert_tracking_rules WHERE unit_id=?'):null;
  return new Map(units.map(u=>{const p=latest.get(u.id,stamp),threshold=rule?.get(u.id)?.stale_minutes??30,age=p?Math.max(0,(now-Date.parse(p.recorded_at))/60000):null;
    return [u.id,{state:!u.active?'archived':!count.get(u.id).n?'no_gps':!p?'never':age>=threshold?'stale':'recent',last_sample_at:p?.recorded_at||null,age_minutes:age===null?null:Math.floor(age),threshold_minutes:threshold}];
  }));
}

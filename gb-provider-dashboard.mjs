// Recibe exclusivamente los dispositivos ya filtrados y con su identidad protegida.
// Las instantáneas del proveedor nunca se convierten en movimientos del saldo AITUE.
export function summarizeProviderDevices(devices, now=Date.now()) {
  const valid=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
  const total=values=>values.length?Number(values.reduce((sum,n)=>sum+n,0).toFixed(6)):null;
  const groups=['innova','telespazio'].map(provider=>{
    const linked=devices.flatMap(device=>(device.provider_readings||[]).filter(r=>r.provider===provider).map(reading=>({device,reading})));
    const current=linked.filter(({reading})=>reading.present);
    const known=current.filter(({reading})=>valid(reading.used_gb));
    const times=current.map(({reading})=>reading.checked_at).filter(t=>Number.isFinite(Date.parse(t))).sort();
    return {provider,name:provider==='innova'?'Innova':'Telespazio',devices:new Set(current.map(({device})=>device.id)).size,
      readings:current.length,missing_consumption:current.length-known.length,absent_readings:linked.length-current.length,
      used_gb:total(known.map(({reading})=>reading.used_gb)),
      allocated_gb:provider==='telespazio'?total(current.map(({reading})=>reading.allocated_gb).filter(valid)):null,
      missing_allocation:provider==='telespazio'?current.filter(({reading})=>!valid(reading.allocated_gb)).length:0,
      oldest_check:times[0]||null,latest_check:times.at(-1)||null,
      truncated:current.some(({reading})=>reading.precision==='whole_gb_truncated')};
  });
  const unique=[],buckets={innova:0,telespazio:0,multiple:0,without:0};
  let linked=0,missing=0;
  for(const device of devices){
    const readings=device.provider_readings||[],current=readings.filter(r=>r.present);
    if(readings.length)linked++;
    if(!current.length){buckets.without++;continue;}
    // Dos fuentes de un mismo KIT pueden informar el mismo consumo o períodos distintos.
    // Se muestran en sus respectivos paneles; no se inventa un total combinado.
    if(current.length>1){buckets.multiple++;continue;}
    const r=current[0];buckets[r.provider]++;
    if(!valid(r.used_gb)){missing++;continue;}
    unique.push({id:device.id,internal_number:device.internal_number,kit:device.kit,name:device.name,
      provider:r.provider,provider_name:r.provider_name,used_gb:r.used_gb,checked_at:r.checked_at});
  }
  return {checked_at:new Date(now).toISOString(),devices:devices.length,linked_devices:linked,
    with_current_readings:devices.length-buckets.without,without_current_readings:buckets.without,
    missing_consumption:missing,multiple_readings:buckets.multiple,reported_devices:unique.length,
    used_gb:total(unique.map(r=>r.used_gb)),inventory:buckets,providers:groups,
    top_devices:unique.sort((a,b)=>b.used_gb-a.used_gb||a.internal_number.localeCompare(b.internal_number)).slice(0,6)};
}

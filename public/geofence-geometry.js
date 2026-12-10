const EPS=1e-10;
const same=(a,b)=>a[0]===b[0]&&a[1]===b[1];
export function unwrappedRing(ring){
  const result=[];for(const p of ring){let x=p[0];if(result.length){while(x-result.at(-1)[0]>180)x-=360;while(x-result.at(-1)[0]<-180)x+=360;}result.push([x,p[1]]);}return result;
}
const cross=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
const onSegment=(p,a,b)=>Math.abs(cross(a,b,p))<=EPS&&p[0]>=Math.min(a[0],b[0])-EPS&&p[0]<=Math.max(a[0],b[0])+EPS&&p[1]>=Math.min(a[1],b[1])-EPS&&p[1]<=Math.max(a[1],b[1])+EPS;
function intersects(a,b,c,d){
  const ab1=cross(a,b,c),ab2=cross(a,b,d),cd1=cross(c,d,a),cd2=cross(c,d,b);
  return ab1*ab2<0&&cd1*cd2<0||onSegment(c,a,b)||onSegment(d,a,b)||onSegment(a,c,d)||onSegment(b,c,d);
}
export function normalizeFencePolygon(geometry){
  const bad=message=>{throw Object.assign(Error(message),{status:400});};
  if(geometry?.type!=='Polygon'||!Array.isArray(geometry.coordinates)||geometry.coordinates.length!==1)bad('Usá un polígono simple, sin huecos.');
  let ring=geometry.coordinates[0];
  if(!Array.isArray(ring)||ring.length<3||ring.length>101||ring.some(p=>!Array.isArray(p)||p.length!==2||!Number.isFinite(p[0])||!Number.isFinite(p[1])||Math.abs(p[0])>180||Math.abs(p[1])>90))bad('Ingresá entre 3 y 100 vértices válidos [longitud, latitud].');
  ring=ring.map(p=>[...p]);if(!same(ring[0],ring.at(-1)))ring.push([...ring[0]]);
  if(ring.length>101||new Set(ring.slice(0,-1).map(p=>p.join(','))).size!==ring.length-1)bad('El polígono no puede repetir vértices.');
  const flat=unwrappedRing(ring),xs=flat.map(p=>p[0]);
  if(!same(flat[0],flat.at(-1))||Math.max(...xs)-Math.min(...xs)>=180)bad('Dibujá una zona local que abarque menos de 180° de longitud.');
  let area=0;for(let i=0;i<flat.length-1;i++)area+=flat[i][0]*flat[i+1][1]-flat[i+1][0]*flat[i][1];
  if(Math.abs(area)<EPS)bad('El polígono debe encerrar un área.');
  const n=flat.length-1;
  for(let i=0;i<n;i++)for(let j=i+1;j<n;j++)if(j!==i+1&&!(i===0&&j===n-1)&&intersects(flat[i],flat[i+1],flat[j],flat[j+1]))bad('Los lados del polígono no pueden cruzarse ni tocarse entre sí.');
  return {type:'Polygon',coordinates:[ring]};
}
export function pointInFencePolygon(lat,lon,geometry){
  const ring=unwrappedRing(geometry.coordinates[0]);let x=lon;const middle=(Math.min(...ring.map(p=>p[0]))+Math.max(...ring.map(p=>p[0])))/2;
  while(x-middle>180)x-=360;while(x-middle<-180)x+=360;
  const p=[x,lat];let inside=false;
  for(let i=1;i<ring.length;i++){const a=ring[i-1],b=ring[i];if(onSegment(p,a,b))return true;if((a[1]>lat)!==(b[1]>lat)&&x<(b[0]-a[0])*(lat-a[1])/(b[1]-a[1])+a[0])inside=!inside;}
  return inside;
}

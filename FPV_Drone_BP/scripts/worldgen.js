import { world, system } from "@minecraft/server";

function silentMessage(){}
const WIRE = "fpv:round_barbed_wire";
const buildQueue = [];
const processedVillages = new Set();
const scanStates = new Map();

function queueBlock(dim, x, y, z, type) {
  buildQueue.push({ dim, x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), type });
}
function queueCallback(callback) { buildQueue.push({ callback }); }
function setNow(dim, x, y, z, type) {
  try {
    const b = dim.getBlock({ x, y, z });
    if (b && b.typeId !== type) b.setType(type);
  } catch (_) {}
}
system.runInterval(() => {
  let budget = 420;
  while (budget-- > 0 && buildQueue.length) {
    const job = buildQueue.shift();
    if (job.callback) { try { job.callback(); } catch (_) {} continue; }
    setNow(job.dim, job.x, job.y, job.z, job.type);
  }
}, 1);

function mixWood(i) {
  return ["minecraft:oak_planks","minecraft:spruce_planks","minecraft:dark_oak_planks","minecraft:oak_log","minecraft:spruce_log"][Math.abs(i)%5];
}
function floorRect(dim,x,y,z,w,d,type) {
  for(let xx=0;xx<w;xx++) for(let zz=0;zz<d;zz++) queueBlock(dim,x+xx,y,z+zz,type);
}

function buildWatchtower(dim,x,y,z,height,wood="minecraft:oak_log") {
  const corners=[[0,0],[6,0],[0,6],[6,6]];
  for(const [dx,dz] of corners) for(let yy=0;yy<height;yy++) queueBlock(dim,x+dx,y+yy,z+dz,wood);
  for(let yy=4;yy<height;yy+=5) {
    for(let i=0;i<=6;i++) { queueBlock(dim,x+i,y+yy,z,"minecraft:spruce_planks"); queueBlock(dim,x+i,y+yy,z+6,"minecraft:spruce_planks"); queueBlock(dim,x,y+yy,z+i,"minecraft:spruce_planks"); queueBlock(dim,x+6,y+yy,z+i,"minecraft:spruce_planks"); }
    floorRect(dim,x,y+yy,z,7,7,"minecraft:oak_slab");
  }
  floorRect(dim,x-2,y+height,z-2,11,11,"minecraft:dark_oak_slab");
  for(let i=-2;i<=8;i++) { queueBlock(dim,x+i,y+height+1,z-2,"minecraft:oak_fence"); queueBlock(dim,x+i,y+height+1,z+8,"minecraft:oak_fence"); queueBlock(dim,x-2,y+height+1,z+i,"minecraft:oak_fence"); queueBlock(dim,x+8,y+height+1,z+i,"minecraft:oak_fence"); }
  for(let yy=1;yy<height;yy++) queueBlock(dim,x+1,y+yy,z,"minecraft:ladder");
  // Leaf camouflage gives the tower a rough timber/tree-built silhouette.
  for(const [dx,dz] of [[-2,-2],[8,-2],[-2,8],[8,8]]) queueBlock(dim,x+dx,y+height+2,z+dz,"minecraft:oak_leaves");
}

function worldFlag(name) { try { return world.getDynamicProperty(name); } catch (_) { return undefined; } }
function setWorldFlag(name,value) { try { world.setDynamicProperty(name,value); } catch (_) {} }

function surfaceY(dim,x,z,nearY) {
  for(let y=nearY+10;y>=nearY-14;y--) {
    try { const id=dim.getBlock({x,y,z})?.typeId; if(id && !["minecraft:air","minecraft:cave_air","minecraft:void_air","minecraft:water","minecraft:oak_leaves","minecraft:spruce_leaves"].includes(id)) return y+1; } catch (_) {}
  }
  return nearY;
}
function villageKey(dim,x,z) { return `${dim.id}:${Math.floor(x/16)}:${Math.floor(z/16)}`; }
function loadVillageFlags() {
  try { const a=JSON.parse(worldFlag("fpv:village_fences")||"[]"); for(const k of a) processedVillages.add(k); } catch (_) {}
}
function saveVillageFlags() { try { setWorldFlag("fpv:village_fences",JSON.stringify([...processedVillages].slice(-100))); } catch (_) {} }
loadVillageFlags();
function buildVillageFence(dim,cx,cy,cz) {
  const R=30; const south=cz-R;
  for(let x=cx-R;x<=cx+R;x++) {
    const entrance=(x===cx||x===cx+1);
    for(const z of [south,cz+R]) {
      const gy=surfaceY(dim,x,z,cy);
      for(let h=0;h<5;h++) if(!(z===south&&entrance)) queueBlock(dim,x,gy+h,z,mixWood(x+z+h));
      if(!(z===south&&entrance)) queueBlock(dim,x,gy+5,z,WIRE);
    }
  }
  for(let z=cz-R+1;z<cz+R;z++) for(const x of [cx-R,cx+R]) {
    const gy=surfaceY(dim,x,z,cy); for(let h=0;h<5;h++) queueBlock(dim,x,gy+h,z,mixWood(x+z+h)); queueBlock(dim,x,gy+5,z,WIRE);
  }
  const ty=surfaceY(dim,cx-R-8,cz-R-8,cy);
  buildWatchtower(dim,cx-R-8,ty,cz-R-8,40+Math.floor(Math.random()*31),"minecraft:spruce_log");
}
function beginScan(player) {
  scanStates.set(player.id,{x:Math.floor(player.location.x),y:Math.floor(player.location.y),z:Math.floor(player.location.z),i:0,dim:player.dimension});
}
system.runInterval(()=>{
  for(const p of world.getAllPlayers()) {
    let st=scanStates.get(p.id); if(!st) { beginScan(p); st=scanStates.get(p.id); }
    let budget=260;
    while(budget-- >0 && st.i<81*81*17) {
      const i=st.i++; const yi=i%17; const q=Math.floor(i/17); const zi=q%81; const xi=Math.floor(q/81);
      const x=st.x+xi-40, y=st.y+yi-8, z=st.z+zi-40;
      try {
        if(st.dim.getBlock({x,y,z})?.typeId==="minecraft:bell") {
          const key=villageKey(st.dim,x,z);
          if(!processedVillages.has(key)) { processedVillages.add(key); saveVillageFlags(); buildVillageFence(st.dim,x,y,z); try { silentMessage("§aVillage defenses are being constructed."); } catch (_) {} }
        }
      } catch (_) {}
    }
    if(st.i>=81*81*17 || Math.abs(p.location.x-st.x)>35 || Math.abs(p.location.z-st.z)>35) beginScan(p);
  }
},2);

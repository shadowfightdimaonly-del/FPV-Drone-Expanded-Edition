import "./worldgen.js";
import { world, system, ItemStack } from "@minecraft/server";
import { ModalFormData, ActionFormData } from "@minecraft/server-ui";

function silentMessage(){}
function silenceCommandFeedback(){try{const d=world.getDimension("overworld");d.runCommand("gamerule sendcommandfeedback false");d.runCommand("gamerule commandblockoutput false");}catch(_){}}
system.runTimeout(silenceCommandFeedback,1);
const CONFIGS = {
  "fpv:mini_scout_controller": { entity:"fpv:mini_scout_drone", label:"MINI SCOUT", range:2500, explosion:0, startSound:"fpv.drone_start", motorSound:"fpv.drone_motor", motorTicks:310, scout:true },
  "fpv:drone_controller": {
    entity: "fpv:drone", label: "FPV", range: 1500, explosion: 12, impactDamage: 25,
    startSound: "fpv.drone_start", motorSound: "fpv.drone_motor", motorTicks: 310
  },
  "fpv:shahed_controller": {
    entity: "fpv:shahed", label: "SHAHED", range: 6000, explosion: 22, impactDamage: 40,
    startSound: "fpv.shahed_start", motorSound: "fpv.shahed_engine", endSound: "fpv.shahed_end", motorTicks: 1230
  },
  "fpv:shahed_black_controller": {
    entity: "fpv:shahed_black", label: "BLACK SHAHED", range: 6000, explosion: 22, impactDamage: 40,
    startSound: "fpv.shahed_start", motorSound: "fpv.shahed_engine", endSound: "fpv.shahed_end", motorTicks: 1230
  }
};
const COMPONENTS = {
  "fpv:deploy_drone": "fpv:drone_controller",
  "fpv:deploy_mini_scout": "fpv:mini_scout_controller",
  "fpv:deploy_shahed": "fpv:shahed_controller",
  "fpv:deploy_shahed_black": "fpv:shahed_black_controller"
};
const NPC_TYPE = "fpv:pilot";
const EYE_HEIGHT = 1.62;
const CAMERA_TO_DRONE = 1.1;
const SPEED_LABEL = 10;
// How many ticks ahead the drone is placed along the camera's current velocity.
// Raises/lowers how much the drone "leads" the camera. 0 = old behaviour.
const CAMERA_LEAD_TICKS = 3;
const CAMERA_LEAD_MAX = 12;
const HUD_MARKER = "fpv_flight_hud_active";
const sessions = new Map();
const entityOwners = new Map();
const npcOwners = new Map();
const busy = new Set();
const lastUseTick = new Map();

function valid(entity) {
  try { return !!entity && entity.isValid; } catch (_) { return false; }
}
function safeCommand(player, command) {
  try { player.runCommand(command); return true; } catch (_) {}
  try { const p = player.runCommandAsync(command); if (p?.catch) p.catch(() => {}); return true; } catch (_) {}
  return false;
}
function setMode(player, mode) {
  try { player.setGameMode(mode); return true; } catch (_) {}
  return safeCommand(player, `gamemode ${String(mode).toLowerCase()} @s`);
}
function getMode(player) {
  try { return String(player.getGameMode()).toLowerCase(); } catch (_) { return "survival"; }
}
function formatTime(ticks) {
  const total = Math.max(0, Math.floor(ticks / 20));
  const minutes = Math.floor(total / 60).toString().padStart(2, "0");
  const seconds = (total % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}
function updateHud(player, s, flown) {
  const blinkOn = Math.floor((system.currentTick - s.launchTick) / 10) % 2 === 0;
  const weak = flown > (s.cfg.range - 50);
  const state = weak ? (blinkOn ? "fpv_hud_weak_on" : "fpv_hud_weak_off")
                     : (blinkOn ? "fpv_hud_normal_on" : "fpv_hud_normal_off");
  try {
    player.onScreenDisplay.setTitle(state, {
      fadeInDuration: 0, fadeOutDuration: 0, stayDuration: 20
    });
    player.onScreenDisplay.setActionBar(tr("fpv.hud.blocks",Math.floor(flown),s.cfg.range));
  } catch (_) {}
}
function hideHud(player) {
  try { player.onScreenDisplay.setTitle(""); } catch (_) {}
  try { player.onScreenDisplay.setActionBar(""); } catch (_) {}
}
function stopFlightSounds(player, cfg) {
  for (const sound of [cfg.startSound, cfg.motorSound]) {
    if (!sound) continue;
    try { player.stopSound(sound); } catch (_) {}
    safeCommand(player, `stopsound @s ${sound}`);
  }
}
function distance(a, b) {
  const x=a.x-b.x, y=a.y-b.y, z=a.z-b.z;
  return Math.sqrt(x*x+y*y+z*z);
}
function consumeSelected(player, expectedType) {
  try {
    const inv = player.getComponent("minecraft:inventory")?.container;
    if (!inv) return false;
    const slot = player.selectedSlotIndex;
    const stack = inv.getItem(slot);
    if (!stack || stack.typeId !== expectedType) return false;
    if (stack.amount > 1) { stack.amount -= 1; inv.setItem(slot, stack); }
    else inv.setItem(slot, undefined);
    return true;
  } catch (_) {
    return safeCommand(player, `clear @s ${expectedType} 0 1`);
  }
}

// ---- Drone swarm: wingmen fly in formation behind the piloted drone ----
const SWARM_SIZE={"fpv:drone":5};
// [back, right, up] offsets in blocks, relative to the leader's heading
const SLOTS_AVAILABLE=5;
const SWARM_SLOTS=[[2.5,0,0],[3.5,-2.5,0.8],[3.5,2.5,0.8],[5.5,-5,0],[5.5,5,0]];
function updateWingmen(s,pos,dir){
  if(!s.wingmen||!s.wingmen.length)return;
  const hl=Math.hypot(dir.x,dir.z)||1;
  const bx=-dir.x/hl,bz=-dir.z/hl;   // backward
  const rx=-bz,rz=bx;                // right
  s.wingmen=s.wingmen.filter(w=>{
    const e=world.getEntity(w.id);
    if(!valid(e))return false;
    const [back,right,up]=SWARM_SLOTS[w.slot]||SWARM_SLOTS[0];
    const at={x:pos.x+bx*back+rx*right,y:pos.y+up,z:pos.z+bz*back+rz*right};
    try{e.teleport(at,{dimension:s.dim??e.dimension,facingLocation:{x:pos.x+dir.x,y:pos.y+dir.y,z:pos.z+dir.z}});}catch(_){}
    return true;
  });
}
function releaseWingmen(s,blastLocation){
  for(const w of s.wingmen||[]){
    const e=world.getEntity(w.id);
    if(!valid(e))continue;
    try{
      if(!s.cfg.scout&&blastLocation){
        const r=Math.max(1,s.cfg.explosion*0.5);
        playExplosionFx(e.dimension,e.location,r);
        e.dimension.createExplosion(e.location,r,{breaksBlocks:true,causesFire:true});
      }
    }catch(_){}
    try{e.triggerEvent("fpv:despawn");}catch(_){try{e.remove();}catch(_){}}
  }
  s.wingmen=[];
}

function deploy(player, itemType) {
  if (!valid(player) || sessions.has(player.id)) return;
  const cfg = CONFIGS[itemType];
  if (!cfg) return;
  const now = system.currentTick;
  if ((lastUseTick.get(player.id) ?? -100) + 8 > now) return;
  lastUseTick.set(player.id, now);

  const dim = player.dimension;
  const launch = { x: player.location.x, y: player.location.y, z: player.location.z };
  const view = player.getViewDirection();
  const start = {
    x: launch.x + view.x * CAMERA_TO_DRONE,
    y: launch.y + EYE_HEIGHT,
    z: launch.z + view.z * CAMERA_TO_DRONE
  };
  let drone;
  let npc;
  const wingmen=[];
  const oldMode = getMode(player);
  try {
    npc = dim.spawnEntity(NPC_TYPE, launch);
    npc.nameTag = player.name;
    try { npc.addTag(`fpv_pilot_${player.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`); } catch (_) {}
    drone = dim.spawnEntity(cfg.entity, start);
    const swarmN=Math.min(SWARM_SIZE[cfg.entity]??0,SLOTS_AVAILABLE);
    for(let i=0;i<swarmN;i++){try{const w=dim.spawnEntity(cfg.entity,start);try{w.addTag("fpv_wingman");}catch(_){}wingmen.push({id:w.id,slot:i});}catch(_){}}
    if (!setMode(player, "spectator")) throw new Error("could not enter spectator mode");
    if (!consumeSelected(player, itemType)) throw new Error("launch item not found");

    sessions.set(player.id, {
      playerId: player.id, droneId: drone.id, npcId: npc.id, itemType, cfg, launch,
      dimensionId: dim.id, last: start, oldMode, launchTick: system.currentTick,
      armedTick: system.currentTick + 8,
      wingmen, dim,
      nextMotorSoundTick: system.currentTick + 8,
      nextHudTick: 0
    });
    entityOwners.set(drone.id, player.id);
    npcOwners.set(npc.id, player.id);
    try { player.teleport(launch, { dimension: dim, facingLocation: { x: launch.x + view.x, y: launch.y + EYE_HEIGHT + view.y, z: launch.z + view.z } }); } catch (_) {}
    try { player.playSound(cfg.startSound, { volume: 1.0, pitch: 1.0 }); } catch (_) {}   // loudness comes from sound_definitions.json
    updateHud(player, sessions.get(player.id), 0);
  } catch (e) {
    try { if (valid(drone)) drone.remove(); } catch (_) {}
    for (const w of wingmen) { try { const e=world.getEntity(w.id); if (valid(e)) e.remove(); } catch (_) {} }
    try { if (valid(npc)) npc.remove(); } catch (_) {}
    setMode(player, oldMode);
    hideHud(player);
    try { silentMessage(`§cLaunch failed: ${e}`); } catch (_) {}
  }
}

function playExplosionFx(dim, location, power) {
  if (!dim || !location) return;
  const bursts = power >= 5 ? 4 : 3;
  for (let i = 0; i < bursts; i++) {
    system.runTimeout(() => {
      try {
        dim.spawnParticle("fpv:explosion_smoke", {
          x: location.x + (Math.random() - 0.5) * 1.8,
          y: location.y + 0.3 + Math.random() * 1.2,
          z: location.z + (Math.random() - 0.5) * 1.8
        });
      } catch (_) {}
    }, i * 3);
  }
  try { dim.spawnParticle("fpv:explosion_debris", location); } catch (_) {}
  try { dim.spawnParticle("minecraft:huge_explosion_emitter", location); } catch (_) {}
}

const pendingNpcCleanup=[];
system.runInterval(()=>{
  for(let i=pendingNpcCleanup.length-1;i>=0;i--){
    const c=pendingNpcCleanup[i],e=world.getEntity(c.id);
    if(valid(e)){try{e.remove();}catch(_){}pendingNpcCleanup.splice(i,1);}
    else if(system.currentTick>c.until)pendingNpcCleanup.splice(i,1);
  }
},40);
function endFlight(ownerId, reason, blastLocation) {
  if (busy.has(ownerId)) return;
  const s = sessions.get(ownerId);
  if (!s) return;
  busy.add(ownerId);
  sessions.delete(ownerId);
  const player = world.getAllPlayers().find(p => p.id === ownerId);
  const drone = world.getEntity(s.droneId);
  const npc = world.getEntity(s.npcId);
  const dim = valid(drone) ? drone.dimension : player?.dimension;
  const boom = blastLocation ?? (valid(drone) ? drone.location : s.last);

  if (valid(player)) stopFlightSounds(player, s.cfg);
  if (!s.cfg.scout) {
    try { if (dim && boom) playExplosionFx(dim, boom, s.cfg.explosion); } catch (_) {}
    try { if (dim && boom) dim.createExplosion(boom, s.cfg.explosion, { breaksBlocks: true, causesFire: true, source: valid(drone) ? drone : undefined }); } catch (_) {}
  }
  releaseWingmen(s, boom);
  try { if (valid(drone)) drone.triggerEvent("fpv:despawn"); } catch (_) { try { drone.remove(); } catch (_) {} }
  try { if (valid(npc)) npc.remove(); } catch (_) {}
  if (!valid(npc)) pendingNpcCleanup.push({id:s.npcId,until:system.currentTick+12000});
  entityOwners.delete(s.droneId);
  npcOwners.delete(s.npcId);

  if (valid(player)) {
    if (s.cfg.scout) { try { player.playSound("random.click", { volume: 1.0, pitch: 1.2 }); } catch (_) {} }
    else if (s.cfg.endSound) { try { player.playSound(s.cfg.endSound, { volume: 5.0, pitch: 1.0 }); } catch (_) {} }
    else { try { player.playSound("random.explode", { volume: 5.0, pitch: 0.85 }); } catch (_) {} }
    hideHud(player);
    setMode(player, s.oldMode);
    system.runTimeout(() => {
      if (!valid(player)) { busy.delete(ownerId); return; }
      const returnDim = world.getDimension(s.dimensionId.replace("minecraft:", ""));
      try { player.teleport(s.launch, { dimension: returnDim }); } catch (_) { try { player.teleport(s.launch); } catch (_) {} }
      if (s.killOperatorOnReturn) {
        try { player.kill(); } catch (_) {}
      }
      try { silentMessage(s.cfg.scout ? `§a${s.cfg.label} safely ended: ${reason}` : `§c${s.cfg.label} destroyed: ${reason}`); } catch (_) {}
      system.runTimeout(() => busy.delete(ownerId), 10);
    }, 2);
  } else busy.delete(ownerId);
}

function passable(block) {
  if (!block) return true;
  const id = block.typeId;
  return id === "minecraft:air" || id === "minecraft:cave_air" || id === "minecraft:void_air" || id === "minecraft:water" || id === "minecraft:flowing_water";
}
function pathSamples(from, to) {
  const dx=to.x-from.x, dy=to.y-from.y, dz=to.z-from.z;
  const d=Math.sqrt(dx*dx+dy*dy+dz*dz), count=Math.max(1,Math.ceil(d/0.3)), out=[];
  for (let i=1;i<=count;i++) { const t=i/count; out.push({x:from.x+dx*t,y:from.y+dy*t,z:from.z+dz*t}); }
  return out;
}
function collidesWithBlock(dim, from, to, large, compact) {
  const r = large ? 1.65 : (compact ? 0.34 : 0.62);
  const h = large ? 0.55 : (compact ? 0.24 : 0.30);
  const offsets=[[0,0,0],[r,0,0],[-r,0,0],[0,0,r],[0,0,-r],[r*.7,0,r*.7],[-r*.7,0,r*.7],[r*.7,0,-r*.7],[-r*.7,0,-r*.7],[0,h,0],[0,-h,0]];
  for (const p of pathSamples(from,to)) for (const [x,y,z] of offsets) {
    try { if (!passable(dim.getBlock({x:Math.floor(p.x+x),y:Math.floor(p.y+y),z:Math.floor(p.z+z)}))) return true; } catch (_) {}
  }
  return false;
}
function collidesWithEntity(dim, from, to, ownerId, droneId, npcId, large, compact, impactDamage=0) {
  const radius = large ? 2.0 : (compact ? 0.46 : 1.1);
  for (const p of pathSamples(from,to)) {
    try {
      for (const entity of dim.getEntities({ location:p, maxDistance:radius })) {
        if (entity.id===ownerId || entity.id===droneId || entity.id===npcId) continue;
        if (entity.hasTag && (entity.hasTag("fpv_wingman")||entity.hasTag("fpv_auto"))) continue;
        if (["minecraft:item","minecraft:xp_orb","minecraft:area_effect_cloud"].includes(entity.typeId)) continue;
        if (impactDamage > 0) {
          try { entity.applyDamage(impactDamage, { cause: "entity_attack", damagingEntity: valid(world.getEntity(droneId)) ? world.getEntity(droneId) : undefined }); }
          catch (_) { try { entity.applyDamage(impactDamage); } catch (_) {} }
        }
        return true;
      }
    } catch (_) {}
  }
  return false;
}

system.runInterval(() => {
  for (const [ownerId,s] of sessions) {
    const player=world.getAllPlayers().find(p=>p.id===ownerId);
    let drone=world.getEntity(s.droneId);
    const npc=world.getEntity(s.npcId);
    if (!valid(player)) continue;
    const origin=s.launch;
    // The pilot body stays at the launch point. When the camera flies far away its chunk unloads and the
    // entity reads as invalid - that is NOT a reason to blow the aircraft up. Only treat it as lost when
    // its chunk is actually loaded (i.e. it really is gone).
    if (!valid(npc) && chunkLoadedAt(s.dim??player.dimension,origin)) { endFlight(ownerId,"pilot NPC lost",s.last); continue; }
    const droneLost=!valid(drone);
    if (droneLost && chunkLoadedAt(player.dimension,s.last)) { endFlight(ownerId,"aircraft lost",s.last); continue; }

    if (system.currentTick < s.armedTick) { updateHud(player,s,0); continue; }
    const direction=player.getViewDirection();
    const pl=player.location, pp=s.prevPlayer??pl;
    const rawV={x:pl.x-pp.x,y:pl.y-pp.y,z:pl.z-pp.z};
    const sv=s.camVel??{x:0,y:0,z:0};
    sv.x=sv.x*.4+rawV.x*.6; sv.y=sv.y*.4+rawV.y*.6; sv.z=sv.z*.4+rawV.z*.6;
    s.camVel=sv; s.prevPlayer={x:pl.x,y:pl.y,z:pl.z};
    let lx=sv.x*CAMERA_LEAD_TICKS, ly=sv.y*CAMERA_LEAD_TICKS, lz=sv.z*CAMERA_LEAD_TICKS;
    const lm=Math.sqrt(lx*lx+ly*ly+lz*lz);
    if(lm>CAMERA_LEAD_MAX){const k=CAMERA_LEAD_MAX/lm;lx*=k;ly*=k;lz*=k;}
    const pos={
      x:pl.x+lx+direction.x*CAMERA_TO_DRONE,
      y:pl.y+ly+EYE_HEIGHT+direction.y*CAMERA_TO_DRONE,
      z:pl.z+lz+direction.z*CAMERA_TO_DRONE
    };
    if (droneLost) {
      // The aircraft was left behind in an unloaded chunk (camera outran chunk loading): recreate it at the camera.
      try {
        const ne=player.dimension.spawnEntity(s.cfg.entity,pos);
        entityOwners.delete(s.droneId); s.droneId=ne.id; entityOwners.set(ne.id,ownerId);
        drone=ne; s.lostTicks=0;
      } catch (_) {
        if ((s.lostTicks=(s.lostTicks||0)+1)>200) endFlight(ownerId,"aircraft lost",s.last);
        continue;
      }
    }
    const previous=s.last;
    if (s.cfg.entity==="fpv:shahed"||s.cfg.entity==="fpv:shahed_black") {
      const requestedDy=pos.y-previous.y;
      const actualDy=requestedDy;
      const desiredPitch=actualDy>.055?-45:(actualDy<-.02?28:0);
      if (typeof s.shahedPitch!=="number") s.shahedPitch=0;
      const pitchStep=Math.max(-3,Math.min(3,desiredPitch-s.shahedPitch));
      s.shahedPitch+=pitchStep;
      try { drone.setProperty("fpv:flight_pitch",s.shahedPitch); } catch (_) {}
    }
    if (system.currentTick >= s.nextMotorSoundTick) {
      try { player.playSound(s.cfg.motorSound,{volume:1.0,pitch:1.0}); } catch (_) {}
      s.nextMotorSoundTick=system.currentTick+s.cfg.motorTicks;
    }
    try { drone.teleport(pos,{dimension:player.dimension,facingLocation:{x:pos.x+direction.x,y:pos.y+direction.y,z:pos.z+direction.z}}); } catch (_) {}
    updateWingmen(s,pos,direction);

    const flown=distance(origin,pos);
    updateHud(player,s,flown);
    if (flown > s.cfg.range) { endFlight(ownerId,`signal lost beyond ${s.cfg.range} blocks`,pos); continue; }
    const large=s.cfg.entity!=="fpv:drone" && !s.cfg.scout;
    const compact=s.cfg.entity==="fpv:drone";
    if (collidesWithBlock(player.dimension,previous,pos,large,compact)) { endFlight(ownerId,"impact",pos); continue; }
    if (collidesWithEntity(player.dimension,previous,pos,player.id,drone.id,s.npcId,large,compact,s.cfg.impactDamage ?? 0)) { endFlight(ownerId,"entity impact",pos); continue; }
    s.last=pos;
  }
},1);


const WIRE_BLOCK = "fpv:round_barbed_wire";
const WIRE_DAMAGE_INTERVAL = 10;
function touchingWire(entity) {
  const l = entity.location;
  const offsets = [-0.42, 0, 0.42];
  for (const dx of offsets) for (const dz of offsets) for (const dy of [0.05, 0.8, 1.45]) {
    try {
      const block = entity.dimension.getBlock({ x: Math.floor(l.x + dx), y: Math.floor(l.y + dy), z: Math.floor(l.z + dz) });
      if (block?.typeId === WIRE_BLOCK) return true;
    } catch (_) {}
  }
  return false;
}
system.runInterval(() => {
  const checked = new Set();
  for (const player of world.getAllPlayers()) {
    let nearby = [];
    try { nearby = player.dimension.getEntities({ location: player.location, maxDistance: 32 }); } catch (_) {}
    for (const entity of nearby) {
      if (checked.has(entity.id) || !valid(entity)) continue;
      checked.add(entity.id);
      if (!touchingWire(entity)) continue;
      try { entity.applyDamage(1, { cause: "contact" }); } catch (_) { try { entity.applyDamage(1); } catch (_) {} }
    }
  }
}, WIRE_DAMAGE_INTERVAL);

const fallingShaheds=[],fallingShahedSources=new Set();
function isShahedType(e){return e?.typeId==="fpv:shahed"||e?.typeId==="fpv:shahed_black";}
function beginBrokenShahedFall(source,ownerId){if(!source?.isValid||fallingShahedSources.has(source.id))return false;fallingShahedSources.add(source.id);const loc={...source.location},dim=source.dimension;let dir={x:0,z:1};try{const player=ownerId?world.getAllPlayers().find(p=>p.id===ownerId):undefined,v=player?.getViewDirection()??source.getViewDirection(),m=Math.sqrt(v.x*v.x+v.z*v.z)||1;dir={x:v.x/m,z:v.z/m};}catch(_){}try{playExplosionFx(dim,loc,2);}catch(_){}let wreck;try{wreck=dim.spawnEntity("fpv:broken_shahed",loc);}catch(_){return false;}const component=.25/Math.sqrt(2);fallingShaheds.push({e:wreck,velocity:{x:dir.x*component,y:-component,z:dir.z*component},age:0,last:loc});if(ownerId){const session=sessions.get(ownerId);if(session)session.cfg={...session.cfg,scout:true,explosion:0};endFlight(ownerId,"aircraft hit",loc);}else{try{source.triggerEvent("fpv:despawn");}catch(_){try{source.remove();}catch(_){}}}return true;}
system.runInterval(()=>{for(let i=fallingShaheds.length-1;i>=0;i--){const f=fallingShaheds[i];if(!f.e?.isValid){fallingShaheds.splice(i,1);continue;}f.age++;const from={...f.e.location},next={x:from.x+f.velocity.x,y:from.y+f.velocity.y,z:from.z+f.velocity.z},hit=rocketBlockImpact(f.e.dimension,from,next);if(hit||f.age>240){const loc=hit??next,dim=f.e.dimension;try{playExplosionFx(dim,loc,2);dim.createExplosion(loc,2,{breaksBlocks:false,causesFire:false});}catch(_){}try{f.e.remove();}catch(_){}fallingShaheds.splice(i,1);continue;}if(f.age%9===0){try{f.e.dimension.spawnParticle("fpv:explosion_smoke",from);}catch(_){}}try{f.e.teleport(next,{dimension:f.e.dimension,facingLocation:{x:next.x+f.velocity.x,y:next.y+f.velocity.y,z:next.z+f.velocity.z}});f.last=next;}catch(_){try{f.e.remove();}catch(_){}fallingShaheds.splice(i,1);}}},1);
world.afterEvents.entityHurt.subscribe(ev=>{
  const ownerId=entityOwners.get(ev.hurtEntity.id);
  if(isShahedType(ev.hurtEntity)){beginBrokenShahedFall(ev.hurtEntity,ownerId);return;}
  if(ownerId)endFlight(ownerId,"aircraft hit",ev.hurtEntity.location);
});
world.afterEvents.entityDie.subscribe(ev=>{
  const droneOwner=entityOwners.get(ev.deadEntity.id);
  if (droneOwner) { endFlight(droneOwner,"aircraft destroyed",ev.deadEntity.location); return; }
  const npcOwner=npcOwners.get(ev.deadEntity.id);
  if (npcOwner) {
    const session = sessions.get(npcOwner);
    if (session) session.killOperatorOnReturn = true;
    endFlight(npcOwner,"pilot NPC eliminated");
  }
});

try{world.afterEvents.entityDie.subscribe(ev=>{if(!["fpv:drone","fpv:shahed","fpv:shahed_black","fpv:launcher_rocket","fpv:air_defense_missile"].includes(ev.deadEntity?.typeId))return;try{ev.deadEntity.dimension.spawnParticle("fpv:explosion_smoke",ev.deadEntity.location);}catch(_){}});}catch(_){}
world.afterEvents.playerLeave.subscribe(ev=>{
  const s=sessions.get(ev.playerId); if (s) endFlight(ev.playerId,"operator disconnected",s.last);
});

function registerComponents(registry) {
  for (const [component,item] of Object.entries(COMPONENTS)) {
    try { registry.registerCustomComponent(component,{onUse:ev=>deploy(ev.source,item)}); } catch (_) {}
  }
}
try { system.beforeEvents.startup.subscribe(ev=>registerComponents(ev.itemComponentRegistry)); }
catch (_) { try { world.beforeEvents.worldInitialize.subscribe(ev=>registerComponents(ev.itemComponentRegistry)); } catch (_) {} }
try { world.afterEvents.itemUse.subscribe(ev=>{ if (CONFIGS[ev.itemStack?.typeId]) deploy(ev.source,ev.itemStack.typeId); }); } catch (_) {}
try { world.afterEvents.itemUseOn.subscribe(ev=>{ if (CONFIGS[ev.itemStack?.typeId]) deploy(ev.source,ev.itemStack.typeId); }); } catch (_) {}

world.afterEvents.playerSpawn.subscribe(ev=>{
  if (!ev.initialSpawn) return;
  system.runTimeout(()=>{ try { silentMessage("§bFPV 4.7 loaded: fixed zero-amount rocket transfer in the mobile launcher interface."); } catch (_) {} },40);
});

const V="fpv:shahed_launcher_vehicle";
const VI="fpv:shahed_launcher_vehicle";
const C="fpv:shahed_launch_console";
const ROCKET_TYPES={
  "fpv:rocket_mini_item":{key:"fpv.rocket.mini",power:3,fire:false},
  "fpv:rocket_light_item":{key:"fpv.rocket.light",power:5,fire:false},
  "fpv:launcher_rocket_item":{key:"fpv.rocket.medium",power:8,fire:true},
  "fpv:rocket_heavy_item":{key:"fpv.rocket.heavy",power:14,fire:true},
  "fpv:rocket_incendiary_item":{key:"fpv.rocket.incendiary",power:8,fire:true,napalm:true},
  "fpv:rocket_bunker_item":{key:"fpv.rocket.bunker",power:22,fire:true}
};
const DEFAULT_ROCKET="fpv:launcher_rocket_item";
const AMMO=new Set(Object.keys(ROCKET_TYPES));
const SILO_NUKE_SPEED=2.2;
const activeVehicles=new Set();
const firingVehicleAim=new Map();
const salvoFlights=[];
const MAX_ROCKETS=20;
function inventory(player){try{return player.getComponent("minecraft:inventory")?.container;}catch(_){return undefined;}}
function selectedStack(player){try{return inventory(player)?.getItem(player.selectedSlotIndex);}catch(_){return undefined;}}
function consumeVehicleSelected(player,type){try{const inv=inventory(player),slot=player.selectedSlotIndex,stack=inv?.getItem(slot);if(!stack||stack.typeId!==type)return false;if(stack.amount>1){stack.amount--;inv.setItem(slot,stack);}else inv.setItem(slot,undefined);return true;}catch(_){return false;}}
function rocketContainer(vehicle){try{return vehicle.getComponent("minecraft:inventory")?.container;}catch(_){return undefined;}}
function setLoaded(vehicle,n){n=Math.max(0,Math.min(MAX_ROCKETS,n));try{for(let i=0;i<=MAX_ROCKETS;i++)vehicle.removeTag(`fpv_loaded_${i}`);vehicle.nameTag=n?`§2§lROCKET SALVO §7[${n}/${MAX_ROCKETS}]`:"§8§lROCKET SALVO §7[EMPTY]";}catch(_){}return n;}
function fillRockets(vehicle,n){const box=rocketContainer(vehicle);if(!box)return 0;let added=0;for(let i=0;i<box.size&&added<n;i++){if(box.getItem(i))continue;box.setItem(i,new ItemStack("fpv:launcher_rocket_item",1));added++;}return added;}
function loaded(vehicle){try{const box=rocketContainer(vehicle);if(!box)return 0;let n=0;for(let i=0;i<box.size;i++){const stack=box.getItem(i);if(stack&&ROCKET_TYPES[stack.typeId])n+=stack.amount;}if(n===0){let legacy=0;for(let i=1;i<=MAX_ROCKETS;i++)if(vehicle.hasTag(`fpv_loaded_${i}`)){legacy=i;break;}if(legacy){fillRockets(vehicle,Math.min(MAX_ROCKETS,legacy));n=Math.min(MAX_ROCKETS,legacy);}}setLoaded(vehicle,n);return Math.min(MAX_ROCKETS,n);}catch(_){return 0;}}
function putRocket(vehicle,type){const box=rocketContainer(vehicle);if(!box)return false;for(let i=0;i<box.size;i++){if(box.getItem(i))continue;box.setItem(i,new ItemStack(type,1));return true;}return false;}
function takeOneRocket(vehicle){const box=rocketContainer(vehicle);if(!box)return undefined;for(let i=0;i<box.size;i++){const stack=box.getItem(i);if(!stack||!ROCKET_TYPES[stack.typeId])continue;const t=stack.typeId;if(stack.amount>1){stack.amount-=1;box.setItem(i,stack);}else box.setItem(i,undefined);setLoaded(vehicle,loaded(vehicle));return t;}return undefined;}
function loadedSummary(vehicle){const box=rocketContainer(vehicle),by={};if(!box)return {text:"-"};for(let i=0;i<box.size;i++){const st=box.getItem(i);if(st&&ROCKET_TYPES[st.typeId]){const k=ROCKET_TYPES[st.typeId].key;by[k]=(by[k]||0)+st.amount;}}const rt=[];Object.entries(by).forEach(([k,v],i)=>{if(i)rt.push({text:", "});rt.push({translate:k});rt.push({text:` x${v}`});});return rt.length?{rawtext:rt}:{text:"-"};}
function takeRockets(vehicle,n){let t=0;for(let i=0;i<n;i++){if(takeOneRocket(vehicle))t++;else break;}return t;}
function giveConsole(player){try{const inv=inventory(player);if(!inv)return;for(let i=0;i<inv.size;i++)if(inv.getItem(i)?.typeId===C)return;safeCommand(player,`give @s ${C} 1`);}catch(_){} }
function spawnVehicle(player,pos){try{const e=player.dimension.spawnEntity(V,pos);try{const r=player.getRotation();e.setRotation({x:0,y:r.y});}catch(_){}if(!consumeVehicleSelected(player,VI)){e.remove();return false;}fillRockets(e,MAX_ROCKETS);setLoaded(e,MAX_ROCKETS);giveConsole(player);silentMessage(`§aVehicle placed and pre-loaded: ${MAX_ROCKETS}/${MAX_ROCKETS}. Use the Coordinate Console to open the launcher interface and manage rockets.`);return true;}catch(err){try{silentMessage(`§cVehicle placement failed: ${err}`);}catch(_){}return false;}}
function placeVehicle(player,block){const l=block?.location;if(!l)return placeVehicleInFront(player);return spawnVehicle(player,{x:l.x+.5,y:l.y+1,z:l.z+.5});}
function placeVehicleInFront(player){try{const v=player.getViewDirection(),l=player.location;return spawnVehicle(player,{x:l.x+v.x*3,y:l.y+.2,z:l.z+v.z*3});}catch(err){try{silentMessage(`§cVehicle placement failed: ${err}`);}catch(_){}return false;}}
function riddenVehicle(player){try{return player.getComponent("minecraft:riding")?.entityRidingOn;}catch(_){return undefined;}}
function nearestVehicle(player,max=12){const riding=riddenVehicle(player);if(riding?.typeId===V)return riding;try{let best,dist=max+1;for(const e of player.dimension.getEntities({type:V,location:player.location,maxDistance:max})){const dx=e.location.x-player.location.x,dy=e.location.y-player.location.y,dz=e.location.z-player.location.z,d=Math.sqrt(dx*dx+dy*dy+dz*dz);if(d<dist){best=e;dist=d;}}return best;}catch(_){return undefined;}}
function mountPlayer(player,vehicle){try{const ride=vehicle.getComponent("minecraft:rideable");if(ride?.getRiders()?.some(r=>r.id===player.id))return true;return !!ride?.addRider(player);}catch(_){return false;}}
function loadRocket(player,vehicle,type){const n=loaded(vehicle),box=rocketContainer(vehicle);if(n>=MAX_ROCKETS){silentMessage(`§eLauncher is already full: ${MAX_ROCKETS}/${MAX_ROCKETS}.`);return;}if(!box){silentMessage("§cLauncher inventory is unavailable.");return;}let slot=-1;for(let i=0;i<box.size;i++)if(!box.getItem(i)){slot=i;break;}if(slot<0){silentMessage("§eLauncher inventory is full.");return;}if(!consumeVehicleSelected(player,type)){silentMessage("§cHold a Launcher Rocket in your hand.");return;}box.setItem(slot,new ItemStack(type,1));const next=loaded(vehicle);silentMessage(`§aRocket loaded: ${next}/${MAX_ROCKETS}.`);}
function loadAllRockets(player,vehicle){const box=rocketContainer(vehicle),inv=inventory(player);if(!box||!inv)return 0;let moved=0;for(let ps=0;ps<inv.size&&loaded(vehicle)<MAX_ROCKETS;ps++){const stack=inv.getItem(ps);if(!stack||!ROCKET_TYPES[stack.typeId])continue;let remaining=stack.amount;while(remaining>0&&loaded(vehicle)<MAX_ROCKETS){if(!putRocket(vehicle,stack.typeId))break;remaining--;moved++;}if(remaining>0){stack.amount=remaining;inv.setItem(ps,stack);}else inv.setItem(ps,undefined);}setLoaded(vehicle,loaded(vehicle));return moved;}
function unloadAllRockets(player,vehicle){const box=rocketContainer(vehicle),inv=inventory(player);if(!box||!inv)return 0;let moved=0;for(let i=0;i<box.size;i++){const stack=box.getItem(i);if(!stack||!ROCKET_TYPES[stack.typeId])continue;const leftover=inv.addItem(new ItemStack(stack.typeId,1));if(leftover){try{player.dimension.spawnItem(leftover,player.location);}catch(_){continue;}}box.setItem(i,undefined);moved++;}setLoaded(vehicle,loaded(vehicle));return moved;}
const launcherReloadQueues=new Map();
function removePlayerLauncherRockets(player,wanted){const inv=inventory(player),out=[];if(!inv)return out;for(let i=0;i<inv.size&&out.length<wanted;i++){const stack=inv.getItem(i);if(!stack||!ROCKET_TYPES[stack.typeId])continue;const use=Math.min(stack.amount,wanted-out.length);for(let k=0;k<use;k++)out.push(stack.typeId);const remaining=stack.amount-use;if(remaining>0){stack.amount=remaining;inv.setItem(i,stack);}else inv.setItem(i,undefined);}return out;}
function returnLauncherRockets(player,list){const inv=inventory(player);if(!inv)return;const by={};for(const t of list)by[t]=(by[t]||0)+1;for(const [t,n0] of Object.entries(by)){let n=n0;while(n>0){const amount=Math.min(64,n),left=inv.addItem(new ItemStack(t,amount));if(left)try{player.dimension.spawnItem(left,player.location);}catch(_){}n-=amount;}}}
function startLauncherBulkReload(player,vehicle){if(!vehicle?.isValid||launcherReloadQueues.has(vehicle.id))return 0;const need=MAX_ROCKETS-loaded(vehicle),types=removePlayerLauncherRockets(player,need);if(types.length<1)return 0;launcherReloadQueues.set(vehicle.id,{vehicle,player,types,remaining:types.length});vehicle.addTag("fpv_launcher_reloading");const finish=()=>{launcherReloadQueues.delete(vehicle.id);try{vehicle.removeTag("fpv_launcher_reloading");}catch(_){}};const step=()=>{const q=launcherReloadQueues.get(vehicle.id);if(!q||!vehicle?.isValid){launcherReloadQueues.delete(vehicle.id);return;}if(loaded(vehicle)>=MAX_ROCKETS){if(activeVehicles.has(vehicle.id)){system.runTimeout(step,20);return;}returnLauncherRockets(q.player,q.types);finish();return;}const t=q.types[0];if(t){if(putRocket(vehicle,t)){q.types.shift();q.remaining=q.types.length;setLoaded(vehicle,loaded(vehicle));try{vehicle.dimension.playSound("random.click",vehicle.location,{volume:.45,pitch:1.1});}catch(_){}}else{returnLauncherRockets(q.player,q.types);finish();return;}}if(q.types.length>0)system.runTimeout(step,20);else finish();};system.runTimeout(step,20);return types.length;}
const NUKE_ITEM="fpv:nuclear_warhead_item";
function takeNukeFromInventory(player){const inv=inventory(player);if(!inv)return false;for(let i=0;i<inv.size;i++){const stack=inv.getItem(i);if(stack?.typeId!==NUKE_ITEM)continue;if(stack.amount>1){stack.amount-=1;inv.setItem(i,stack);}else inv.setItem(i,undefined);return true;}return false;}
const NUKE_SCALE=2;   // 1 = the old size. Lower this if the explosion lags your device.
function nukeDetonate(dim,loc){
  if(!dim||!loc)return;
  const S=NUKE_SCALE;
  try{world.sendMessage(tr("fpv.nuke.boom"));}catch(_){}
  try{dim.playSound("random.explode",loc,{volume:10.0,pitch:0.5});dim.playSound("fpv.rocket_impact",loc,{volume:10.0,pitch:0.55});}catch(_){}
  // core blast
  try{dim.createExplosion(loc,Math.round(30*S),{breaksBlocks:true,causesFire:true});}catch(_){}
  try{dim.spawnParticle("minecraft:huge_explosion_emitter",loc);}catch(_){}
  // inner ring, then outer ring, spread over several ticks to avoid one huge lag spike
  const ringA=10,ringB=14,distA=Math.round(14*S+2),distB=Math.round(26*S),rA=Math.round(10*S),rB=Math.round(7*S);
  for(let i=0;i<ringA;i++){
    const a=i/ringA*Math.PI*2;
    system.runTimeout(()=>{try{dim.createExplosion({x:loc.x+Math.cos(a)*distA,y:loc.y,z:loc.z+Math.sin(a)*distA},rA,{breaksBlocks:true,causesFire:true});}catch(_){}},3+i*2);
  }
  for(let i=0;i<ringB;i++){
    const a=(i+.5)/ringB*Math.PI*2;
    system.runTimeout(()=>{try{dim.createExplosion({x:loc.x+Math.cos(a)*distB,y:loc.y,z:loc.z+Math.sin(a)*distB},rB,{breaksBlocks:true,causesFire:true});}catch(_){}},26+i*2);
  }
  // mushroom cloud: stalk rises, cap spreads
  const steps=62,capY=38*S,capR=18*S,hStep=(capY-2)/steps;
  for(let t=0;t<steps;t++){system.runTimeout(()=>{try{
    const h=2+t*hStep;
    for(let k=0;k<4;k++)dim.spawnParticle("fpv:explosion_smoke",{x:loc.x+(Math.random()-.5)*3*S,y:loc.y+h,z:loc.z+(Math.random()-.5)*3*S});
    if(t>=Math.round(steps/3)){const cy=loc.y+capY+Math.sin(t)*1.5;for(let k=0;k<8;k++){const a=Math.random()*Math.PI*2,r=Math.random()*capR;dim.spawnParticle("fpv:explosion_smoke",{x:loc.x+Math.cos(a)*r,y:cy,z:loc.z+Math.sin(a)*r});}}
    if(t%4===0)dim.spawnParticle("minecraft:huge_explosion_emitter",{x:loc.x+(Math.random()-.5)*10*S,y:loc.y+h,z:loc.z+(Math.random()-.5)*10*S});
  }catch(_){}},t*2);}
  // radiation zone for 2 minutes
  const start=system.currentTick;
  const rad=system.runInterval(()=>{
    if(system.currentTick-start>2400){system.clearRun(rad);return;}
    try{
      for(const p of world.getAllPlayers()){
        if(!p.isValid||p.dimension.id!==dim.id)continue;
        const dx=p.location.x-loc.x,dy=p.location.y-loc.y,dz=p.location.z-loc.z,d=Math.sqrt(dx*dx+dy*dy+dz*dz);
        if(d<=25*S){p.addEffect("wither",100,{amplifier:1});p.addEffect("poison",100,{amplifier:1});}
        else if(d<=60*S){p.addEffect("nausea",140,{amplifier:0});p.addEffect("weakness",140,{amplifier:0});}
      }
      for(let i=0;i<16;i++){const a=Math.random()*Math.PI*2,r=Math.random()*40*S;dim.spawnParticle("fpv:explosion_debris",{x:loc.x+Math.cos(a)*r,y:loc.y+0.5,z:loc.z+Math.sin(a)*r});}
    }catch(_){}
  },20);
}
async function launcherInterface(player,chosen){const vehicle=chosen?.typeId===V?chosen:nearestVehicle(player);if(!vehicle){silentMessage("§eSit in or stand within 12 blocks of the launch vehicle.");return;}try{const count=loaded(vehicle),queued=launcherReloadQueues.get(vehicle.id)?.remaining??0,r=await new ActionFormData().title(tr("fpv.launcher.title")).body(tr("fpv.launcher.body",count,MAX_ROCKETS,loadedSummary(vehicle),queued)).button(tr("fpv.launcher.btn_target")).button(tr("fpv.launcher.btn_load")).button(tr("fpv.launcher.btn_unload")).show(player);if(r.canceled)return;if(r.selection===0){coordinateForm(player,vehicle);return;}if(r.selection===1){startLauncherBulkReload(player,vehicle);return;}if(r.selection===2&&!launcherReloadQueues.has(vehicle.id)){const moved=unloadAllRockets(player,vehicle);silentMessage(moved?`§aReturned ${moved} rocket(s) to your inventory.`:"§eLauncher is already empty.");}}catch(err){silentMessage(`§cLauncher interface failed: ${err}`);}}
function addCoordinateTextField(form,label,placeholder,defaultValue){
  try{return form.textField(label,placeholder,{defaultValue});}catch(_){}
  try{return form.textField(label,{placeholderText:placeholder,defaultValue});}catch(_){}
  return form.textField(label,placeholder,defaultValue);
}
// One text field for "X Y Z" (spaces, commas or semicolons). Returns [x,y,z]; NaN if invalid.
function parseXYZ(text){
  const parts=String(text??"").trim().replace(/[,;]/g," ").split(/\s+/).filter(Boolean);
  if(parts.length!==3)return [NaN,NaN,NaN];
  return parts.map(v=>Number(v));
}
function addXyzField(form,defaultText){
  addCoordinateTextField(form,tr("fpv.common.target_xyz"),tr("fpv.common.example_xyz"),defaultText);
}
async function coordinateForm(player,chosen){const vehicle=chosen?.typeId===V?chosen:nearestVehicle(player);if(!vehicle){silentMessage("§eSit in or stand within 12 blocks of the launch vehicle.");return;}const count=loaded(vehicle);if(count<1){silentMessage("§cLauncher is empty. Use the Coordinate Console and select Load all rockets from inventory.");return;}try{const form=new ModalFormData().title(tr("fpv.launcher.coords_title",count,MAX_ROCKETS));addXyzField(form,"0 64 0");const r=await form.show(player);if(r.canceled||!r.formValues)return;const a=parseXYZ(r.formValues[0]);if(a.some(x=>!Number.isFinite(x))||a[1]<-64||a[1]>320){silentMessage(tr("fpv.common.invalid_coords"));return;}fireSalvo(vehicle,{x:a[0],y:a[1],z:a[2]},count);}catch(err){silentMessage(`§cCoordinate screen failed: ${err}`);}}
function normalizeYaw(v){while(v>180)v-=360;while(v<-180)v+=360;return v;}
function launcherRider(vehicle){try{return vehicle.getComponent("minecraft:rideable")?.getRiders()?.[0];}catch(_){return undefined;}}
function launcherAim(vehicle,target){const rider=launcherRider(vehicle);let d;try{if(rider?.isValid)d=rider.getViewDirection();}catch(_){}if(!d){const l=vehicle.location;d={x:target.x-l.x,y:0,z:target.z-l.z};}const m=Math.sqrt(d.x*d.x+d.z*d.z)||1;return{x:d.x/m,y:0,z:d.z/m};}
function targetDirection(vehicle,target){const l=vehicle.location,dx=target.x-l.x,dz=target.z-l.z,m=Math.sqrt(dx*dx+dz*dz)||1;return{x:dx/m,y:0,z:dz/m};}
function aimLauncherForShot(vehicle,target){try{const l=vehicle.location,dx=target.x-l.x,dy=target.y-(l.y+2.3),dz=target.z-l.z,h=Math.sqrt(dx*dx+dz*dz)||1,targetYaw=Math.atan2(-dx,dz)*180/Math.PI,vehicleYaw=vehicle.getRotation().y;vehicle.setProperty("fpv:tube_yaw",normalizeYaw(targetYaw-vehicleYaw));vehicle.setProperty("fpv:tube_pitch",45);}catch(_){}}
system.runInterval(()=>{for(const [id,a] of firingVehicleAim){if(system.currentTick>a.until||!a.vehicle?.isValid){firingVehicleAim.delete(id);continue;}aimLauncherForShot(a.vehicle,a.target);}for(const player of world.getAllPlayers()){const vehicle=riddenVehicle(player);if(vehicle?.typeId!==V||firingVehicleAim.has(vehicle.id))continue;try{const pr=player.getRotation(),vr=vehicle.getRotation(),yaw=normalizeYaw(pr.y-vr.y),pitch=Math.max(-10,Math.min(55,-pr.x));vehicle.setProperty("fpv:tube_yaw",yaw);vehicle.setProperty("fpv:tube_pitch",pitch);}catch(_){}}},1);
function salvoLaunchEffects(dim,start,aim){
  try{dim.playSound("fpv.rocket_launch",start,{volume:1.0,pitch:1.0});}catch(_){}
  for(let i=0;i<3;i++)system.runTimeout(()=>{try{dim.spawnParticle("fpv:launcher_smoke",{x:start.x-aim.x*i*.45,y:start.y-i*.08,z:start.z-aim.z*i*.45});}catch(_){}},i*3);
}
function salvoImpactEffects(dim,target){
  try{playExplosionFx(dim,target,4);}catch(_){}
  try{dim.playSound("fpv.rocket_impact",target,{volume:1.0,pitch:1.0});}catch(_){}
}
const LAUNCHER_ROCKET_SPEED=1.1,SALVO_BATCH_SIZE=10,SALVO_PAUSE_TICKS=100;
const launcherSalvos=new Map();
function beginBallistic(f,position){const dx=f.target.x-position.x,dy=f.target.y-position.y,dz=f.target.z-position.z,dist=Math.sqrt(dx*dx+dy*dy+dz*dz),horizontal=Math.sqrt(dx*dx+dz*dz),duration=Math.max(20,Math.ceil(dist/(f.nuke?SILO_NUKE_SPEED:LAUNCHER_ROCKET_SPEED))),arc=f.nuke?Math.min(120,Math.max(30,horizontal*.25)):Math.min(60,Math.max(8,horizontal*.12)),gravity=8*arc/(duration*duration);f.phase="ballistic";f.ballisticTick=0;f.duration=duration;f.gravity=gravity;f.velocity={x:dx/duration,y:(dy+gravity*duration*(duration-1)/2)/duration,z:dz/duration};}
function finishLauncherSalvo(id){const st=launcherSalvos.get(id),vehicle=st?.vehicle;launcherSalvos.delete(id);activeVehicles.delete(id);firingVehicleAim.delete(id);if(vehicle?.isValid)setLoaded(vehicle,loaded(vehicle));}
function spawnContinuousSalvoRocket(st,rtype){const vehicle=st.vehicle,target=st.target,precise=st.totalFired===0,radius=precise?0:8+Math.random()*12,angle=precise?0:Math.random()*Math.PI*2,T={x:target.x+Math.cos(angle)*radius,y:target.y,z:target.z+Math.sin(angle)*radius},aim=targetDirection(vehicle,T),start={x:vehicle.location.x+aim.x*3.5,y:vehicle.location.y+2.3,z:vehicle.location.z+aim.z*3.5},dim=vehicle.dimension,drone=dim.spawnEntity("fpv:launcher_rocket",start),boost=LAUNCHER_ROCKET_SPEED/Math.sqrt(2),velocity={x:aim.x*boost,y:boost,z:aim.z*boost};if((st.totalFired+1)%3===0)try{drone.addTag("fpv_pvo_priority");}catch(_){}firingVehicleAim.set(vehicle.id,{vehicle,target:T,until:system.currentTick+24});aimLauncherForShot(vehicle,T);salvoLaunchEffects(dim,start,aim);salvoFlights.push({drone,target:T,start,pos:start,phase:"boost",boostTicks:12,ballisticTick:0,velocity,gravity:0,tick:0,armedAfter:6,nextFlightSoundTick:234,flightSoundPeriod:93,failedMoves:0,duration:0,rtype});st.totalFired++;st.batchFired++;}
function continueLauncherSalvo(id){const st=launcherSalvos.get(id);if(!st||!st.vehicle?.isValid){finishLauncherSalvo(id);return;}const vehicle=st.vehicle;if(loaded(vehicle)<1){finishLauncherSalvo(id);return;}const rtype=takeOneRocket(vehicle);if(!rtype){finishLauncherSalvo(id);return;}try{spawnContinuousSalvoRocket(st,rtype);}catch(_){}vehicle.nameTag=`§6§l>> §7[${loaded(vehicle)}/${MAX_ROCKETS}]`;if(st.batchFired>=SALVO_BATCH_SIZE){st.batchFired=0;vehicle.nameTag=`§e§l|| §7[${loaded(vehicle)}/${MAX_ROCKETS}]`;firingVehicleAim.set(id,{vehicle,target:st.target,until:system.currentTick+SALVO_PAUSE_TICKS+5});system.runTimeout(()=>continueLauncherSalvo(id),SALVO_PAUSE_TICKS);return;}if(loaded(vehicle)<1){finishLauncherSalvo(id);return;}system.runTimeout(()=>continueLauncherSalvo(id),20);}
function fireSalvo(vehicle,target,count){if(activeVehicles.has(vehicle.id)||loaded(vehicle)<1)return;activeVehicles.add(vehicle.id);launcherSalvos.set(vehicle.id,{vehicle,target:{...target},batchFired:0,totalFired:0});firingVehicleAim.set(vehicle.id,{vehicle,target,until:system.currentTick+25});continueLauncherSalvo(vehicle.id);}
// Stable mobile input path: no additional custom component registration is required.
const vehicleUseTick=new Map();
try{world.afterEvents.itemUseOn.subscribe(ev=>{if(ev.itemStack?.typeId!==VI)return;const now=system.currentTick,last=vehicleUseTick.get(ev.source.id)??-100;if(now-last<8)return;vehicleUseTick.set(ev.source.id,now);system.run(()=>placeVehicle(ev.source,ev.block));});}catch(_){}
try{world.afterEvents.itemUse.subscribe(ev=>{const id=ev.itemStack?.typeId;if(id===C){system.run(()=>launcherInterface(ev.source));return;}if(id===VI){const now=system.currentTick,last=vehicleUseTick.get(ev.source.id)??-100;if(now-last<8)return;vehicleUseTick.set(ev.source.id,now);system.run(()=>placeVehicleInFront(ev.source));}});}catch(_){}
try{world.afterEvents.playerInteractWithEntity.subscribe(ev=>{if(ev.target?.typeId!==V)return;const held=selectedStack(ev.player)?.typeId;system.run(()=>{if(AMMO.has(held)){loadRocket(ev.player,ev.target,held);return;}if(held===C){launcherInterface(ev.player,ev.target);return;}const current=riddenVehicle(ev.player);if(current?.id===ev.target.id){giveConsole(ev.player);silentMessage(`§aLoaded: ${loaded(ev.target)}/${MAX_ROCKETS}. Use the Coordinate Console to open the launcher interface.`);return;}if(mountPlayer(ev.player,ev.target)){giveConsole(ev.player);silentMessage(`§aMounted. Loaded: ${loaded(ev.target)}/${MAX_ROCKETS}. Use the Coordinate Console to load rockets without dismounting.`);}});});}catch(_){}

function rocketPassable(block){
  if(!block)return true;
  const id=block.typeId;
  return id==="minecraft:air"||id==="minecraft:cave_air"||id==="minecraft:void_air";
}
function rocketPathSamples(from,to){
  const dx=to.x-from.x,dy=to.y-from.y,dz=to.z-from.z,d=Math.sqrt(dx*dx+dy*dy+dz*dz),count=Math.max(1,Math.ceil(d/.18)),out=[];
  for(let n=1;n<=count;n++){const t=n/count;out.push({x:from.x+dx*t,y:from.y+dy*t,z:from.z+dz*t});}
  return out;
}
function rocketBlockImpact(dim,from,to){
  const r=.30,h=.28,offsets=[[0,0,0],[r,0,0],[-r,0,0],[0,0,r],[0,0,-r],[0,h,0],[0,-h,0]];
  for(const p of rocketPathSamples(from,to))for(const [x,y,z] of offsets){
    try{if(!rocketPassable(dim.getBlock({x:Math.floor(p.x+x),y:Math.floor(p.y+y),z:Math.floor(p.z+z)})))return p;}catch(_){}
  }
  return undefined;
}
function rocketEntityImpact(f,from,to){
  if(f.tick<=f.armedAfter)return undefined;
  for(const p of rocketPathSamples(from,to)){
    try{for(const e of f.drone.dimension.getEntities({location:p,maxDistance:.52})){
      if(e.id===f.drone.id||e.typeId===V||e.typeId==="fpv:launcher_rocket"||e.typeId==="fpv:nuclear_missile")continue;
      if(["minecraft:item","minecraft:xp_orb","minecraft:area_effect_cloud"].includes(e.typeId))continue;
      return p;
    }}catch(_){}
  }
  return undefined;
}
function rocketBlast(dim,location,rtype,source){
  const t=ROCKET_TYPES[rtype]||ROCKET_TYPES[DEFAULT_ROCKET];
  try{salvoImpactEffects(dim,location);if(t.power>=14)dim.spawnParticle("minecraft:huge_explosion_emitter",location);}catch(_){}
  try{dim.createExplosion(location,t.power,{breaksBlocks:true,causesFire:t.fire,source:source?.isValid?source:undefined});}catch(_){}
  if(t.napalm){
    for(let i=0;i<40;i++){
      const a=Math.random()*Math.PI*2,r=Math.random()*8,x=Math.floor(location.x+Math.cos(a)*r),z=Math.floor(location.z+Math.sin(a)*r);
      for(let y=Math.floor(location.y)+3;y>=Math.floor(location.y)-4;y--){
        try{const b=dim.getBlock({x,y,z}),bb=dim.getBlock({x,y:y-1,z});if(b?.typeId==="minecraft:air"&&bb&&bb.typeId!=="minecraft:air"&&!bb.isLiquid){b.setType("minecraft:fire");break;}}catch(_){}
      }
    }
  }
}
function detonateRocket(index,location,source){
  const f=salvoFlights[index];if(!f)return;
  const dim=f.drone?.dimension;salvoFlights.splice(index,1);
  try{if(f.drone?.isValid)f.drone.teleport(location,{dimension:dim});}catch(_){}
  if(f.nuke){try{nukeDetonate(dim,location);}catch(_){}try{if(f.drone?.isValid)f.drone.remove();}catch(_){}return;}
  rocketBlast(dim,location,f.rtype,source);
  try{if(f.drone?.isValid)f.drone.remove();}catch(_){}
}
try{world.afterEvents.entityDie.subscribe(ev=>{if(ev.deadEntity?.typeId!=="fpv:launcher_rocket")return;const idx=salvoFlights.findIndex(f=>f.drone?.id===ev.deadEntity.id);if(idx<0)return;const f=salvoFlights[idx],loc=ev.deadEntity.location,dim=ev.deadEntity.dimension;salvoFlights.splice(idx,1);rocketBlast(dim,loc,f.rtype);});}catch(_){}
system.runInterval(()=>{for(let i=salvoFlights.length-1;i>=0;i--){const f=salvoFlights[i];if(!f.drone?.isValid){salvoFlights.splice(i,1);continue;}const previous={x:f.drone.location.x,y:f.drone.location.y,z:f.drone.location.z};f.tick++;const next={x:previous.x+f.velocity.x,y:previous.y+f.velocity.y,z:previous.z+f.velocity.z},gravityApplied=f.phase==="ballistic";if(gravityApplied)f.velocity.y-=f.gravity;const blockHit=rocketBlockImpact(f.drone.dimension,previous,next);if(blockHit){detonateRocket(i,blockHit,f.drone);continue;}const entityHit=rocketEntityImpact(f,previous,next);if(entityHit){detonateRocket(i,entityHit,f.drone);continue;}let moved=false;try{f.drone.teleport(next,{dimension:f.drone.dimension,facingLocation:{x:next.x+f.velocity.x,y:next.y+f.velocity.y,z:next.z+f.velocity.z}});moved=true;}catch(_){}if(!moved){f.tick--;if(gravityApplied)f.velocity.y+=f.gravity;f.failedMoves++;if(f.failedMoves>=40)detonateRocket(i,previous,f.drone);continue;}f.failedMoves=0;f.pos=next;if(f.tick>=f.nextFlightSoundTick){try{f.drone.dimension.playSound("fpv.rocket_flight",next,{volume:1.0,pitch:1.0});}catch(_){}f.nextFlightSoundTick+=f.flightSoundPeriod;}if(f.phase==="boost"){if(f.tick>=f.boostTicks)beginBallistic(f,next);}else{f.ballisticTick++;if(f.ballisticTick>=f.duration)detonateRocket(i,f.target,f.drone);}}},1);


// SKYGUARD-M4 AIR DEFENSE
const PVO="fpv:air_defense",PVO_ITEM="fpv:air_defense_item",PVO_AMMO_ITEM="fpv:air_defense_missile_item",PVO_MISSILE="fpv:air_defense_missile";
const PVO_MAX_AMMO=30,PVO_MAX_RANGE=100,PVO_MIN_RANGE=12,PVO_LOCK_TICKS=1,PVO_SHOT_DELAY=60;
const PVO_THREATS=new Set(["fpv:shahed","fpv:shahed_black","fpv:launcher_rocket","fpv:drone"]);
const pvoStates=new Map(),pvoFlights=[],pvoPlaceTick=new Map(),pvoTargetHistory=new Map(),pvoTargetClaims=new Map();
function pvoAmmo(e){try{for(let n=0;n<=PVO_MAX_AMMO;n++)if(e.hasTag(`fpv_pvo_ammo_${n}`))return n;setPvoAmmo(e,PVO_MAX_AMMO);return PVO_MAX_AMMO;}catch(_){return 0;}}
function setPvoAmmo(e,n){n=Math.max(0,Math.min(PVO_MAX_AMMO,n));try{for(let i=0;i<=PVO_MAX_AMMO;i++)e.removeTag(`fpv_pvo_ammo_${i}`);e.addTag(`fpv_pvo_ammo_${n}`);e.nameTag=`§2§lSKYGUARD-M4 §7[${n}/${PVO_MAX_AMMO}]`;}catch(_){}return n;}
function pvoDistance(a,b){const dx=a.x-b.x,dy=a.y-b.y,dz=a.z-b.z;return Math.sqrt(dx*dx+dy*dy+dz*dz);}
function pvoPassable(block){if(!block)return true;return ["minecraft:air","minecraft:cave_air","minecraft:void_air"].includes(block.typeId);}
function pvoLineOfSight(pvo,target){const a={x:pvo.location.x,y:pvo.location.y+2.1,z:pvo.location.z},b={x:target.location.x,y:target.location.y+.5,z:target.location.z},dx=b.x-a.x,dy=b.y-a.y,dz=b.z-a.z,d=Math.sqrt(dx*dx+dy*dy+dz*dz),steps=Math.max(1,Math.ceil(d/.35));for(let i=1;i<steps-1;i++){const t=i/steps;try{const block=pvo.dimension.getBlock({x:Math.floor(a.x+dx*t),y:Math.floor(a.y+dy*t),z:Math.floor(a.z+dz*t)});if(!pvoPassable(block))return false;}catch(_){return false;}}return true;}
function pvoThreatVelocity(e){const now=system.currentTick,l=e.location,old=pvoTargetHistory.get(e.id);if(!old||old.tick===now){if(!old)pvoTargetHistory.set(e.id,{tick:now,loc:{...l},v:{x:0,y:0,z:0}});return old?.v??{x:0,y:0,z:0};}const dt=Math.max(1,now-old.tick),v={x:(l.x-old.loc.x)/dt,y:(l.y-old.loc.y)/dt,z:(l.z-old.loc.z)/dt};pvoTargetHistory.set(e.id,{tick:now,loc:{...l},v});return v;}
function releasePvoTargetClaim(pvo,targetId){if(targetId&&pvoTargetClaims.get(targetId)===pvo.id)pvoTargetClaims.delete(targetId);}
function pvoTargetClaimedByOther(pvo,target){const ownerId=pvoTargetClaims.get(target.id);if(!ownerId)return false;if(ownerId===pvo.id)return false;const owner=world.getEntity(ownerId);if(!owner?.isValid||owner.typeId!==PVO){pvoTargetClaims.delete(target.id);return false;}return true;}
function findPvoThreat(pvo){let best,bestD=999;try{for(const e of pvo.dimension.getEntities({location:pvo.location,maxDistance:PVO_MAX_RANGE})){if(!PVO_THREATS.has(e.typeId)||!e.isValid||pvoTargetClaimedByOther(pvo,e))continue;if(e.typeId==="fpv:launcher_rocket"&&!e.hasTag("fpv_pvo_priority"))continue;const d=pvoDistance(pvo.location,e.location);if(d<PVO_MIN_RANGE||d>PVO_MAX_RANGE||d>=bestD||!pvoLineOfSight(pvo,e))continue;best=e;bestD=d;}}catch(_){}return best;}
function pvoImpactFx(dim,loc){try{playExplosionFx(dim,loc,2);}catch(_){}try{dim.playSound("random.explode",loc,{volume:1.2,pitch:1.35});}catch(_){} }
function neutralizePvoThreat(target){if(!target?.isValid)return;const owner=entityOwners.get(target.id);if(isShahedType(target)){beginBrokenShahedFall(target,owner);return;}if(owner){const s=sessions.get(owner);if(s)s.cfg={...s.cfg,scout:true,explosion:0};}const idx=salvoFlights.findIndex(f=>f.drone?.id===target.id);if(idx>=0)salvoFlights.splice(idx,1);try{target.dimension.spawnParticle("fpv:explosion_smoke",target.location);}catch(_){}try{target.triggerEvent("fpv:despawn");}catch(_){try{target.remove();}catch(_){}}}
function launchPvoMissile(pvo,target,lateral=0){if(!target?.isValid)return;const start={x:pvo.location.x+lateral,y:pvo.location.y+2.2,z:pvo.location.z},v=pvoThreatVelocity(target),lead=8,guaranteed=target.typeId==="fpv:launcher_rocket"&&target.hasTag("fpv_pvo_priority"),hit=guaranteed||Math.random()<.85,base={x:target.location.x+v.x*lead,y:target.location.y+v.y*lead,z:target.location.z+v.z*lead},miss=hit?base:{x:base.x+(Math.random()-.5)*8,y:base.y+(Math.random()-.5)*5,z:base.z+(Math.random()-.5)*8};try{const e=pvo.dimension.spawnEntity(PVO_MISSILE,start);pvoFlights.push({e,targetId:target.id,hit,guaranteed,point:miss,velocity:{x:0,y:.6,z:0},age:0,last:start});try{pvo.dimension.playSound("fpv.rocket_launch",start,{volume:.8,pitch:1.25});}catch(_){}try{pvo.dimension.spawnParticle("fpv:launcher_smoke",start);}catch(_){}}catch(_){} }
function explodePvoFlight(i,loc,target){const f=pvoFlights[i];if(!f)return;const dim=f.e?.dimension;pvoFlights.splice(i,1);if(target?.isValid)neutralizePvoThreat(target);if(dim)pvoImpactFx(dim,loc);try{if(f.e?.isValid)f.e.remove();}catch(_){} }
function updatePvo(pvo){const now=system.currentTick;let st=pvoStates.get(pvo.id);if(!st){st={targetId:undefined,lock:0,nextShot:0};pvoStates.set(pvo.id,st);}if(pvoAmmo(pvo)<1){releasePvoTargetClaim(pvo,st.targetId);st.targetId=undefined;st.lock=0;return;}let target=st.targetId?world.getEntity(st.targetId):undefined;const invalid=!target?.isValid||!PVO_THREATS.has(target.typeId)||pvoDistance(pvo.location,target.location)<PVO_MIN_RANGE||pvoDistance(pvo.location,target.location)>PVO_MAX_RANGE||!pvoLineOfSight(pvo,target)||pvoTargetClaimedByOther(pvo,target);if(invalid){releasePvoTargetClaim(pvo,st.targetId);target=findPvoThreat(pvo);st.targetId=target?.id;st.lock=0;if(target)pvoTargetClaims.set(target.id,pvo.id);}if(!target)return;if(!pvoTargetClaims.has(target.id))pvoTargetClaims.set(target.id,pvo.id);st.lock++;if(st.lock%4===0){try{pvo.dimension.spawnParticle("fpv:air_defense_lock",{x:target.location.x,y:target.location.y+1,z:target.location.z});}catch(_){}}if(st.lock>=PVO_LOCK_TICKS&&now>=st.nextShot&&pvoAmmo(pvo)>0){setPvoAmmo(pvo,pvoAmmo(pvo)-1);launchPvoMissile(pvo,target);st.nextShot=now+PVO_SHOT_DELAY;st.lock=0;}}
system.runInterval(()=>{for(const dimName of ["overworld","nether","the_end"]){let dim;try{dim=world.getDimension(dimName);}catch(_){continue;}let systems=[];try{systems=dim.getEntities({type:PVO});}catch(_){}for(const pvo of systems)if(pvo.isValid)updatePvo(pvo);}for(let i=pvoFlights.length-1;i>=0;i--){const f=pvoFlights[i];if(!f.e?.isValid){pvoFlights.splice(i,1);continue;}f.age++;const target=f.targetId?world.getEntity(f.targetId):undefined,from={...f.e.location};if(f.guaranteed&&target?.isValid&&f.age>=8){explodePvoFlight(i,target.location,target);continue;}let aim=f.point;if(f.hit&&target?.isValid){const v=pvoThreatVelocity(target);aim={x:target.location.x+v.x*8,y:target.location.y+v.y*8,z:target.location.z+v.z*8};}const dx=aim.x-from.x,dy=aim.y-from.y,dz=aim.z-from.z,d=Math.sqrt(dx*dx+dy*dy+dz*dz)||1,desired={x:dx/d*4.0,y:dy/d*4.0,z:dz/d*4.0};f.velocity={x:f.velocity.x*.55+desired.x*.45,y:f.velocity.y*.55+desired.y*.45,z:f.velocity.z*.55+desired.z*.45};const next={x:from.x+f.velocity.x,y:from.y+f.velocity.y,z:from.z+f.velocity.z},blockHit=rocketBlockImpact(f.e.dimension,from,next);if(blockHit){explodePvoFlight(i,blockHit);continue;}if(f.hit&&target?.isValid&&pvoDistance(next,target.location)<=2){explodePvoFlight(i,target.location,target);continue;}if((!f.hit&&d<=1.3)||f.age>160){explodePvoFlight(i,next);continue;}try{f.e.teleport(next,{dimension:f.e.dimension,facingLocation:{x:next.x+f.velocity.x,y:next.y+f.velocity.y,z:next.z+f.velocity.z}});f.last=next;}catch(_){explodePvoFlight(i,from);}}},1);
function spawnPvo(player,pos){try{const e=player.dimension.spawnEntity(PVO,pos);try{e.setRotation({x:0,y:player.getRotation().y});}catch(_){}if(!consumeVehicleSelected(player,PVO_ITEM)){e.remove();return;}setPvoAmmo(e,PVO_MAX_AMMO);}catch(_){} }
try{world.afterEvents.itemUseOn.subscribe(ev=>{if(ev.itemStack?.typeId!==PVO_ITEM)return;const now=system.currentTick,last=pvoPlaceTick.get(ev.source.id)??-100;if(now-last<8)return;pvoPlaceTick.set(ev.source.id,now);const l=ev.block.location;system.run(()=>spawnPvo(ev.source,{x:l.x+.5,y:l.y+1,z:l.z+.5}));});}catch(_){}
try{world.afterEvents.itemUse.subscribe(ev=>{if(ev.itemStack?.typeId!==PVO_ITEM)return;const now=system.currentTick,last=pvoPlaceTick.get(ev.source.id)??-100;if(now-last<8)return;pvoPlaceTick.set(ev.source.id,now);system.run(()=>{const v=ev.source.getViewDirection(),l=ev.source.location;spawnPvo(ev.source,{x:l.x+v.x*3,y:l.y+.2,z:l.z+v.z*3});});});}catch(_){}
const pvoReloadQueues=new Map();
function removePlayerPvoMissiles(player,wanted){const inv=inventory(player);if(!inv)return 0;let taken=0;for(let i=0;i<inv.size&&taken<wanted;i++){const stack=inv.getItem(i);if(stack?.typeId!==PVO_AMMO_ITEM)continue;const use=Math.min(stack.amount,wanted-taken),remaining=stack.amount-use;taken+=use;if(remaining>0){stack.amount=remaining;inv.setItem(i,stack);}else inv.setItem(i,undefined);}return taken;}
function returnPvoMissiles(player,count){const inv=inventory(player);if(!inv)return;for(let i=0;i<count;i++){const left=inv.addItem(new ItemStack(PVO_AMMO_ITEM,1));if(left)try{player.dimension.spawnItem(left,player.location);}catch(_){}}}
function startPvoBulkReload(player,pvo){if(!pvo?.isValid||pvoReloadQueues.has(pvo.id))return;const need=PVO_MAX_AMMO-pvoAmmo(pvo),taken=removePlayerPvoMissiles(player,need);if(taken<1)return;pvoReloadQueues.set(pvo.id,{pvo,remaining:taken});pvo.addTag("fpv_pvo_reloading");const step=()=>{const q=pvoReloadQueues.get(pvo.id);if(!q||!pvo?.isValid){pvoReloadQueues.delete(pvo.id);return;}setPvoAmmo(pvo,pvoAmmo(pvo)+1);q.remaining--;try{pvo.dimension.playSound("random.click",pvo.location,{volume:.55,pitch:1.15});}catch(_){}if(q.remaining>0&&pvoAmmo(pvo)<PVO_MAX_AMMO)system.runTimeout(step,20);else{pvoReloadQueues.delete(pvo.id);pvo.removeTag("fpv_pvo_reloading");}};system.runTimeout(step,20);}
async function pvoInterface(player,pvo){if(!pvo?.isValid)return;try{const queued=pvoReloadQueues.get(pvo.id)?.remaining??0,r=await new ActionFormData().title("Skyguard-M4").body(tr("fpv.pvo.body",pvoAmmo(pvo),PVO_MAX_AMMO,queued)).button(tr("fpv.pvo.btn_load")).button(tr("fpv.pvo.btn_unload")).show(player);if(r.canceled)return;if(r.selection===0)startPvoBulkReload(player,pvo);if(r.selection===1&&!pvoReloadQueues.has(pvo.id)){const amount=pvoAmmo(pvo);setPvoAmmo(pvo,0);returnPvoMissiles(player,amount);}}catch(_){} }
try{world.afterEvents.playerInteractWithEntity.subscribe(ev=>{if(ev.target?.typeId!==PVO)return;system.run(()=>pvoInterface(ev.player,ev.target));});}catch(_){}


// MILITARY MOTORCYCLE 1.21.131
const MOTORCYCLE="fpv:motorcycle";
const motorcyclePlaceTick=new Map();
const motorcycleRiderAudio=new Map();
function spawnMotorcycle(player,pos){
  try{
    const e=player.dimension.spawnEntity(MOTORCYCLE,pos);
    try{e.setRotation({x:0,y:player.getRotation().y});}catch(_){}
    if(!consumeVehicleSelected(player,MOTORCYCLE)){e.remove();return false;}
    try{player.dimension.playSound("fpv.motorcycle_ignition",e.location,{volume:1.0,pitch:1.0});}catch(_){}
    return true;
  }catch(_){return false;}
}
function placeMotorcycle(player,block){const l=block?.location;if(l)return spawnMotorcycle(player,{x:l.x+.5,y:l.y+1,z:l.z+.5});const v=player.getViewDirection(),p=player.location;return spawnMotorcycle(player,{x:p.x+v.x*2.4,y:p.y+.2,z:p.z+v.z*2.4});}
try{world.afterEvents.itemUseOn.subscribe(ev=>{if(ev.itemStack?.typeId!==MOTORCYCLE)return;const n=system.currentTick,l=motorcyclePlaceTick.get(ev.source.id)??-100;if(n-l<8)return;motorcyclePlaceTick.set(ev.source.id,n);system.run(()=>placeMotorcycle(ev.source,ev.block));});}catch(_){}
try{world.afterEvents.itemUse.subscribe(ev=>{if(ev.itemStack?.typeId!==MOTORCYCLE)return;const n=system.currentTick,l=motorcyclePlaceTick.get(ev.source.id)??-100;if(n-l<8)return;motorcyclePlaceTick.set(ev.source.id,n);system.run(()=>placeMotorcycle(ev.source));});}catch(_){}
try{world.afterEvents.playerInteractWithEntity.subscribe(ev=>{if(ev.target?.typeId!==MOTORCYCLE)return;system.run(()=>mountPlayer(ev.player,ev.target));});}catch(_){}
function stopMotorcycleAudio(player){for(const id of ["fpv.motorcycle_start","fpv.motorcycle_loop","fpv.motorcycle_engine_attached"]){try{player.stopSound(id);}catch(_){}safeCommand(player,`stopsound @s ${id}`);}}
system.runInterval(()=>{
  const seated=new Set();
  for(const dimName of ["overworld","nether","the_end"]){
    let dim;try{dim=world.getDimension(dimName);}catch(_){continue;}
    let bikes=[];try{bikes=dim.getEntities({type:MOTORCYCLE});}catch(_){}
    for(const bike of bikes){
      if(!bike?.isValid)continue;
      let riders=[];try{riders=bike.getComponent("minecraft:rideable")?.getRiders()??[];}catch(_){}
      if(riders.length){
        const yaw=(bike.getRotation?.().y??0)*Math.PI/180, rear=1.42, side=.32;
        const smoke={x:bike.location.x-Math.sin(yaw)*rear+Math.cos(yaw)*side,y:bike.location.y+.42,z:bike.location.z+Math.cos(yaw)*rear+Math.sin(yaw)*side};
        if(system.currentTick%12===0)try{dim.spawnParticle("fpv:motorcycle_exhaust",smoke);}catch(_){}
      }
      for(const rider of riders){
        if(rider.typeId!=="minecraft:player")continue;
        seated.add(rider.id);let a=motorcycleRiderAudio.get(rider.id);
        if(!a){a={next:system.currentTick+38};motorcycleRiderAudio.set(rider.id,a);try{rider.playSound("fpv.motorcycle_engine_attached",{volume:1.0,pitch:1.0});}catch(_){}}
        else if(system.currentTick>=a.next){try{rider.playSound("fpv.motorcycle_engine_attached",{volume:1.0,pitch:1.0});}catch(_){}a.next=system.currentTick+38;}
      }
    }
  }
  for(const [id] of motorcycleRiderAudio)if(!seated.has(id)){const p=world.getAllPlayers().find(x=>x.id===id);if(p)stopMotorcycleAudio(p);motorcycleRiderAudio.delete(id);}
},2);


// MOTORCYCLE ONE-BLOCK STEP ASSIST
function motorcyclePassable(block){return !block||["minecraft:air","minecraft:cave_air","minecraft:void_air","minecraft:tall_grass","minecraft:short_grass","minecraft:snow_layer"].includes(block.typeId);}
system.runInterval(()=>{
  for(const dimName of ["overworld","nether","the_end"]){
    let dim;try{dim=world.getDimension(dimName);}catch(_){continue;}
    let bikes=[];try{bikes=dim.getEntities({type:MOTORCYCLE});}catch(_){}
    for(const bike of bikes){
      if(!bike?.isValid)continue;
      let riders=[];try{riders=bike.getComponent("minecraft:rideable")?.getRiders()??[];}catch(_){}
      if(!riders.length)continue;
      let v;try{v=bike.getVelocity();}catch(_){continue;}
      const speed=Math.sqrt(v.x*v.x+v.z*v.z);if(speed<0.025)continue;
      const m=speed||1,dx=v.x/m,dz=v.z/m,l=bike.location;
      try{
        const low=dim.getBlock({x:Math.floor(l.x+dx*.72),y:Math.floor(l.y+.12),z:Math.floor(l.z+dz*.72)});
        const upper=dim.getBlock({x:Math.floor(l.x+dx*.72),y:Math.floor(l.y+1.12),z:Math.floor(l.z+dz*.72)});
        const head=dim.getBlock({x:Math.floor(l.x+dx*.72),y:Math.floor(l.y+2.05),z:Math.floor(l.z+dz*.72)});
        if(!motorcyclePassable(low)&&motorcyclePassable(upper)&&motorcyclePassable(head))bike.teleport({x:l.x+dx*.20,y:l.y+1.02,z:l.z+dz*.20},{dimension:dim,rotation:bike.getRotation()});
      }catch(_){}
    }
  }
},2);


// MOTORCYCLE FAST CAMERA STEERING
function motorcycleAngleDelta(target,current){let d=target-current;while(d>180)d-=360;while(d<-180)d+=360;return d;}
system.runInterval(()=>{
  for(const dimName of ["overworld","nether","the_end"]){
    let dim;try{dim=world.getDimension(dimName);}catch(_){continue;}
    let bikes=[];try{bikes=dim.getEntities({type:MOTORCYCLE});}catch(_){}
    for(const bike of bikes){
      if(!bike?.isValid)continue;
      let riders=[];try{riders=bike.getComponent("minecraft:rideable")?.getRiders()??[];}catch(_){}
      const driver=riders[0];if(!driver?.isValid||driver.typeId!=="minecraft:player")continue;
      try{
        const br=bike.getRotation(),pr=driver.getRotation();
        const delta=motorcycleAngleDelta(pr.y,br.y);
        const step=Math.max(-16,Math.min(16,delta));
        if(Math.abs(delta)>.35)bike.setRotation({x:0,y:br.y+step});
      }catch(_){}
    }
  }
},1);


// MOTORCYCLE AUTOMATIC GEAR SHIFT EFFECT
const motorcycleGearStates=new Map();
system.runInterval(()=>{
  const alive=new Set();
  for(const dimName of ["overworld","nether","the_end"]){
    let dim;try{dim=world.getDimension(dimName);}catch(_){continue;}
    let bikes=[];try{bikes=dim.getEntities({type:MOTORCYCLE});}catch(_){}
    for(const bike of bikes){
      if(!bike?.isValid)continue;alive.add(bike.id);
      let riders=[];try{riders=bike.getComponent("minecraft:rideable")?.getRiders()??[];}catch(_){}
      let v={x:0,y:0,z:0};try{v=bike.getVelocity();}catch(_){}
      const speed=Math.sqrt(v.x*v.x+v.z*v.z);
      let st=motorcycleGearStates.get(bike.id);if(!st){st={gear:1,moving:0,slow:0};motorcycleGearStates.set(bike.id,st);}
      if(!riders.length||speed<.018){st.slow++;if(st.slow>18){st.gear=1;st.moving=0;}continue;}
      st.slow=0;st.moving++;
      const thresholds=[0,30,78,140];
      if(st.gear<4&&st.moving>=thresholds[st.gear]){
        st.gear++;
        try{bike.applyImpulse({x:-v.x*.32,y:0,z:-v.z*.32});}catch(_){}
        try{dim.playSound("random.click",bike.location,{volume:.75,pitch:.62+st.gear*.08});}catch(_){}
        for(const rider of riders)try{rider.onScreenDisplay.setActionBar(tr("fpv.hud.gear",st.gear));}catch(_){}
      }
    }
  }
  for(const id of motorcycleGearStates.keys())if(!alive.has(id))motorcycleGearStates.delete(id);
},1);


const motorcycleAmbientNext=new Map();
system.runInterval(()=>{
  const alive=new Set();
  for(const dimName of ["overworld","nether","the_end"]){
    let dim;try{dim=world.getDimension(dimName);}catch(_){continue;}
    let bikes=[];try{bikes=dim.getEntities({type:MOTORCYCLE});}catch(_){}
    for(const bike of bikes){
      if(!bike?.isValid)continue;alive.add(bike.id);
      let riders=[];try{riders=bike.getComponent("minecraft:rideable")?.getRiders()??[];}catch(_){}
      if(riders.length){motorcycleAmbientNext.delete(bike.id);continue;}
      let next=motorcycleAmbientNext.get(bike.id);
      if(next===undefined){motorcycleAmbientNext.set(bike.id,system.currentTick+40);continue;}
      if(system.currentTick>=next){
        try{dim.playSound("fpv.motorcycle_engine_attached",bike.location,{volume:1.0,pitch:1.0});}catch(_){}
        motorcycleAmbientNext.set(bike.id,system.currentTick+38);
      }
    }
  }
  for(const id of motorcycleAmbientNext.keys())if(!alive.has(id))motorcycleAmbientNext.delete(id);
},2);





// ===================================================================
// MISSILE SILO: constructor block -> structure + control panel -> launch
// ===================================================================
const SILO_CTOR="fpv:silo_constructor",SILO_PANEL="fpv:silo_control_panel";
const SILO_MAX_DEPTH=26,SILO_MIN_RANGE=100,SILO_MAX_RANGE=300,SILO_COUNTDOWN=10;
const siloUseTick=new Map(),siloActive=new Set();
let siloAreaCounter=0;

// Localization: text is sent as translation keys, the client picks en_US or ru_RU from the resource pack.
function tr(key,...args){
  return args.length?{translate:key,with:{rawtext:args.map(a=>(a&&typeof a==="object")?a:{text:String(a)})}}:{translate:key};
}
function droneName(type){
  return tr({"fpv:drone_controller":"fpv.drone.fpv","fpv:shahed_controller":"fpv.drone.shahed","fpv:shahed_black_controller":"fpv.drone.shahed_black"}[type]||"fpv.drone.fpv");
}
async function showForm(form,player){
  for(let i=0;i<40;i++){
    const r=await form.show(player);
    if(r.canceled&&r.cancelationReason==="UserBusy"){await new Promise(res=>system.runTimeout(res,5));continue;}
    return r;
  }
  return {canceled:true};
}
function siloLoad(){try{return JSON.parse(world.getDynamicProperty("fpv_silos")||"{}")||{};}catch(_){return {};}}
function siloSave(db){try{world.setDynamicProperty("fpv_silos",JSON.stringify(db));}catch(_){}}
function siloKey(dimId,x,y,z){return `${dimId}|${x},${y},${z}`;}
function siloCmd(dim,c){try{dim.runCommand(c);return true;}catch(_){return false;}}
function siloNear(dim,loc,range,fn){
  for(const p of world.getAllPlayers()){
    try{if(p.dimension.id!==dim.id)continue;const dx=p.location.x-loc.x,dz=p.location.z-loc.z;if(dx*dx+dz*dz<=range*range)fn(p);}catch(_){}
  }
}
function siloMissilePresent(dim,s){try{return dim.getBlock({x:s.cx,y:s.fy+3,z:s.cz})?.typeId==="minecraft:white_concrete";}catch(_){return false;}}

function siloPlaceMissile(dim,s){
  const x=s.cx,z=s.cz,f=s.fy;
  const cmds=[
    `fill ${x} ${f+1} ${z} ${x} ${f+1} ${z} polished_blackstone`,
    `fill ${x} ${f+2} ${z} ${x} ${f+4} ${z} white_concrete`,
    `fill ${x} ${f+5} ${z} ${x} ${f+5} ${z} yellow_concrete`,
    `fill ${x} ${f+6} ${z} ${x} ${f+10} ${z} white_concrete`,
    `fill ${x} ${f+11} ${z} ${x} ${f+11} ${z} black_concrete`,
    `fill ${x} ${f+12} ${z} ${x} ${f+13} ${z} red_concrete`,
    `fill ${x} ${f+14} ${z} ${x} ${f+14} ${z} iron_bars`,
    `fill ${x-1} ${f+2} ${z} ${x-1} ${f+3} ${z} iron_bars`,
    `fill ${x+1} ${f+2} ${z} ${x+1} ${f+3} ${z} iron_bars`,
    `fill ${x} ${f+2} ${z-1} ${x} ${f+3} ${z-1} iron_bars`,
    `fill ${x} ${f+2} ${z+1} ${x} ${f+3} ${z+1} iron_bars`
  ];
  return cmds.map(c=>siloCmd(dim,c)).every(Boolean);
}

function buildSilo(player,dim,loc){
  const cx=loc.x,cy=loc.y,cz=loc.z;
  let minY=-64;try{minY=dim.heightRange.min;}catch(_){}
  const depth=Math.min(SILO_MAX_DEPTH,cy-1-(minY+2));
  if(depth<18){player.sendMessage(tr("fpv.silo.too_deep"));return;}
  const fy=cy-1-depth;
  const cmds=[
    `fill ${cx-5} ${cy} ${cz-5} ${cx+5} ${cy+8} ${cz+5} air`,
    `fill ${cx-5} ${cy-1} ${cz-5} ${cx+5} ${cy-1} ${cz+5} gray_concrete`,
    `fill ${cx-3} ${fy} ${cz-3} ${cx+3} ${cy-2} ${cz+3} gray_concrete`,
    `fill ${cx-2} ${fy+1} ${cz-2} ${cx+2} ${cy-2} ${cz+2} air`,
    `fill ${cx-3} ${cy-1} ${cz-3} ${cx+3} ${cy-1} ${cz+3} yellow_concrete`,
    `fill ${cx-2} ${cy-1} ${cz-2} ${cx+2} ${cy-1} ${cz+2} iron_block`,
    `fill ${cx+2} ${fy+1} ${cz+2} ${cx+2} ${cy-2} ${cz+2} ladder ["facing_direction"=4]`,
    `setblock ${cx+2} ${cy-1} ${cz+2} dark_oak_trapdoor`
  ];
  for(let y=fy+4;y<=cy-3;y+=6){
    cmds.push(`setblock ${cx+2} ${y} ${cz} sea_lantern`,`setblock ${cx-2} ${y} ${cz} sea_lantern`,`setblock ${cx} ${y} ${cz+2} sea_lantern`,`setblock ${cx} ${y} ${cz-2} sea_lantern`);
  }
  cmds.push(`setblock ${cx+4} ${cy} ${cz} ${SILO_PANEL}`);
  let ok=true,bad="";
  for(const c of cmds){if(!siloCmd(dim,c)){ok=false;bad=c;break;}}
  if(!ok)player.sendMessage(tr("fpv.silo.cmd_failed",bad));
  if(!ok){player.sendMessage(tr("fpv.silo.partial"));}
  const s={cx,cy,cz,fy,panel:{x:cx+4,y:cy,z:cz},state:"ready"};
  if(!siloPlaceMissile(dim,s)){player.sendMessage(tr("fpv.silo.no_missile"));s.state="empty";}
  const db=siloLoad();db[siloKey(dim.id,cx+4,cy,cz)]=s;siloSave(db);
  try{dim.playSound("random.explode",{x:cx,y:cy,z:cz},{volume:2.0,pitch:0.7});}catch(_){}
  try{dim.spawnParticle("minecraft:huge_explosion_emitter",{x:cx+.5,y:cy+1,z:cz+.5});}catch(_){}
  player.sendMessage(tr("fpv.silo.built",cx+4,cy,cz));
}

async function siloPanel(player,dim,loc){
  const key=siloKey(dim.id,loc.x,loc.y,loc.z);
  let db=siloLoad(),s=db[key];
  if(!s){player.sendMessage(tr("fpv.silo.not_linked"));return;}
  if(s.state==="launching"&&!siloActive.has(key)){s.state=siloMissilePresent(dim,s)?"ready":"empty";db[key]=s;siloSave(db);}
  const label={ready:tr("fpv.silo.state_ready"),empty:tr("fpv.silo.state_empty"),launching:tr("fpv.silo.state_launching")}[s.state]||s.state;
  const f=new ActionFormData().title(tr("fpv.silo.title")).body(tr("fpv.silo.body",label,SILO_MIN_RANGE,SILO_MAX_RANGE));
  if(s.state==="ready")f.button(tr("fpv.silo.btn_launch"));
  else if(s.state==="empty")f.button(tr("fpv.silo.btn_load"));
  else f.button(tr("fpv.common.close"));
  try{
    const r=await showForm(f,player);
    if(r.canceled||r.selection!==0)return;
    if(s.state==="ready")siloLaunchForm(player,dim,key);
    else if(s.state==="empty"){siloReload(player,dim,key);system.run(()=>siloPanel(player,dim,loc));}
  }catch(err){player.sendMessage(tr("fpv.silo.panel_error",String(err)));}
}

function addConfirmToggle(form,label){
  try{return form.toggle(label,{defaultValue:false});}catch(_){}
  return form.toggle(label,false);
}

async function siloLaunchForm(player,dim,key){
  const s=siloLoad()[key];if(!s||s.state!=="ready")return;
  try{
    const form=new ModalFormData().title(tr("fpv.silo.launch_title"));
    addXyzField(form,"0 64 0");
    addConfirmToggle(form,tr("fpv.silo.confirm"));
    const r=await showForm(form,player);
    if(r.canceled||!r.formValues)return;
    const a=parseXYZ(r.formValues[0]);
    if(a.some(x=>!Number.isFinite(x))){player.sendMessage(tr("fpv.common.invalid_coords"));return;}
    if(r.formValues[1]!==true){player.sendMessage(tr("fpv.silo.not_confirmed"));return;}
    const dx=a[0]-s.cx,dz=a[2]-s.cz,dist=Math.sqrt(dx*dx+dz*dz);
    if(dist<SILO_MIN_RANGE){player.sendMessage(tr("fpv.silo.too_close",Math.floor(dist),SILO_MIN_RANGE));return;}
    if(dist>SILO_MAX_RANGE){player.sendMessage(tr("fpv.silo.too_far",Math.floor(dist),SILO_MAX_RANGE));return;}
    let minY=-64,maxY=320;try{minY=dim.heightRange.min;maxY=dim.heightRange.max;}catch(_){}
    if(a[1]<minY||a[1]>maxY){player.sendMessage(tr("fpv.common.bad_y"));return;}
    siloStartLaunch(dim,key,{x:a[0],y:a[1],z:a[2]});
  }catch(err){player.sendMessage(tr("fpv.silo.form_error",String(err)));}
}

function siloReload(player,dim,key){
  const db=siloLoad(),s=db[key];if(!s||s.state!=="empty")return;
  if(!takeNukeFromInventory(player)){player.sendMessage(tr("fpv.silo.need_warhead"));return;}
  if(!siloPlaceMissile(dim,s)){
    try{inventory(player)?.addItem(new ItemStack(NUKE_ITEM,1));}catch(_){}
    player.sendMessage(tr("fpv.silo.reload_failed"));return;
  }
  s.state="ready";db[key]=s;siloSave(db);
  player.sendMessage(tr("fpv.silo.reloaded"));
}

function siloOpenHatch(dim,s){
  siloCmd(dim,`fill ${s.cx-2} ${s.cy-1} ${s.cz-2} ${s.cx+2} ${s.cy-1} ${s.cz+2} air`);
  siloCmd(dim,`fill ${s.cx-1} ${s.cy} ${s.cz-1} ${s.cx+1} ${Math.min(s.cy+100,300)} ${s.cz+1} air`); // clear the flight corridor
  try{dim.playSound("random.door_open",{x:s.cx,y:s.cy,z:s.cz},{volume:3.0,pitch:0.6});}catch(_){}
  try{dim.spawnParticle("fpv:launcher_smoke",{x:s.cx+.5,y:s.cy+.5,z:s.cz+.5});}catch(_){}
}

function siloStartLaunch(dim,key,T){
  const db=siloLoad(),s=db[key];if(!s||s.state!=="ready")return;
  s.state="launching";siloSave(db);siloActive.add(key);
  const area=`fpv_nuke_${++siloAreaCounter}`;
  siloCmd(dim,`tickingarea add circle ${Math.floor(T.x)} ${Math.floor(T.y)} ${Math.floor(T.z)} 4 ${area}`);
  const base=`${area}_b`;
  siloCmd(dim,`tickingarea add circle ${s.cx} ${s.cy} ${s.cz} 2 ${base}`);   // keeps the silo loaded if you walk away
  const top={x:s.cx+.5,y:s.cy,z:s.cz+.5};
  let n=SILO_COUNTDOWN;
  const step=()=>{
    if(n>0){
      siloNear(dim,top,250,p=>{try{p.onScreenDisplay.setActionBar(tr("fpv.silo.countdown",n));p.playSound("note.pling",{volume:1.0,pitch:n<=3?1.7:1.0});}catch(_){}});
      if(n===3)siloOpenHatch(dim,s);
      n--;system.runTimeout(step,20);return;
    }
    siloFire(dim,key,s,T,area,base);
  };
  step();
}

function siloFire(dim,key,s,T,area,baseArea){
  const base={x:s.cx+.5,y:s.fy+7,z:s.cz+.5};
  let e;
  try{e=dim.spawnEntity("fpv:nuclear_missile",base);}
  catch(err){
    const db=siloLoad();if(db[key]){db[key].state="ready";siloSave(db);}
    siloActive.delete(key);
    siloCmd(dim,`tickingarea remove ${area}`);siloCmd(dim,`tickingarea remove ${baseArea}`);
    siloNear(dim,base,250,p=>{try{p.sendMessage(tr("fpv.silo.aborted"));}catch(_){}});
    return;
  }
  siloCmd(dim,`fill ${s.cx-1} ${s.fy+1} ${s.cz-1} ${s.cx+1} ${s.fy+15} ${s.cz+1} air`);
  salvoFlights.push({drone:e,target:{x:T.x,y:T.y,z:T.z},start:base,pos:base,phase:"boost",boostTicks:70,ballisticTick:0,velocity:{x:0,y:1.6,z:0},gravity:0,tick:0,armedAfter:120,nextFlightSoundTick:90,flightSoundPeriod:93,failedMoves:0,duration:0,nuke:true});
  try{dim.playSound("fpv.rocket_launch",base,{volume:10.0,pitch:0.7});}catch(_){}
  for(let t=0;t<80;t++){
    system.runTimeout(()=>{try{
      const y=base.y+1.6*t;
      dim.spawnParticle("fpv:launcher_smoke",{x:base.x,y,z:base.z});
      dim.spawnParticle("minecraft:basic_flame_particle",{x:base.x,y:y-1,z:base.z});
    }catch(_){}},t);
  }
  const db=siloLoad();if(db[key]){db[key].state="empty";siloSave(db);}
  siloActive.delete(key);
  system.runTimeout(()=>siloCmd(dim,`fill ${s.cx-2} ${s.cy-1} ${s.cz-2} ${s.cx+2} ${s.cy-1} ${s.cz+2} iron_block`),160);
  system.runTimeout(()=>siloCmd(dim,`tickingarea remove ${area}`),3000);
  system.runTimeout(()=>siloCmd(dim,`tickingarea remove ${baseArea}`),400);
}

let siloComponentOk=false,siloEventOk=false,siloRegError="";
function siloClick(p,dim,loc,t){
  try{
    const now=system.currentTick,last=siloUseTick.get(p.id)??-100;
    if(now-last<10)return;
    siloUseTick.set(p.id,now);
    system.run(()=>{
      try{if(t===SILO_CTOR)buildSilo(p,dim,loc);else if(t===RACK_BLOCK)rackPanel(p,dim,loc);else siloPanel(p,dim,loc);}
      catch(err){try{p.sendMessage(tr("fpv.silo.error",String(err)));}catch(_){}}
    });
  }catch(_){}
}
// Primary hook: custom block component (official API for block interaction)
try{
  system.beforeEvents.startup.subscribe(ev=>{
    try{
      ev.blockComponentRegistry.registerCustomComponent("fpv:silo_interact",{
        onPlayerInteract:e=>{
          const b=e.block,p=e.player;if(!b||!p)return;
          siloClick(p,b.dimension,{x:b.location.x,y:b.location.y,z:b.location.z},b.typeId);
        }
      });
      siloComponentOk=true;
    }catch(err){siloRegError=String(err);}
  });
}catch(err){siloRegError=String(err);}
// Fallback hook: interaction event, if this API version has it
try{
  world.afterEvents.playerInteractWithBlock.subscribe(ev=>{
    const t=ev.block?.typeId;
    if(t!==SILO_CTOR&&t!==SILO_PANEL&&t!==RACK_BLOCK)return;
    siloClick(ev.player,ev.block.dimension,{x:ev.block.location.x,y:ev.block.location.y,z:ev.block.location.z},t);
  });
  siloEventOk=true;
}catch(_){}

// ===================================================================
// AUTONOMOUS DRONE RACK: load FPV / Shahed / Shahed Black, set target, they fly alone
// ===================================================================
const RACK_BLOCK="fpv:drone_rack";
const RACK_TYPES=["fpv:shahed_black_controller","fpv:shahed_controller","fpv:drone_controller"];
const RACK_SPEED_BY={"fpv:drone_controller":1.8};   // default 1.2
const RACK_CRUISE_BY={"fpv:drone_controller":30};    // default 45 blocks above the target
const RACK_MAX=30,RACK_INTERVAL=20,RACK_MIN_RANGE=50,RACK_MAX_RANGE=1500;
const rackUse=new Map(),rackBusy=new Set(),autoDrones=[];
let rackAreaCounter=0;

function rackLoad(){try{return JSON.parse(world.getDynamicProperty("fpv_racks")||"{}")||{};}catch(_){return {};}}
function rackSave(db){try{world.setDynamicProperty("fpv_racks",JSON.stringify(db));}catch(_){}}
function rackKey(dimId,x,y,z){return `${dimId}|${x},${y},${z}`;}
function rackGet(db,key){
  const r=db[key]??(db[key]={counts:{},target:null});
  if(!r.counts)r.counts={};
  if(typeof r.count==="number"){if(r.count>0)r.counts["fpv:shahed_black_controller"]=(r.counts["fpv:shahed_black_controller"]||0)+r.count;delete r.count;}  // old format
  return r;
}
function rackTotal(r){let n=0;for(const t of RACK_TYPES)n+=r.counts[t]||0;return n;}
function rackSummary(r){
  const have=RACK_TYPES.filter(t=>(r.counts[t]||0)>0);
  if(!have.length)return tr("fpv.rack.empty_summary");
  const rt=[];
  have.forEach((t,i)=>{if(i)rt.push({text:", "});rt.push(droneName(t));rt.push({text:` x${r.counts[t]}`});});
  return {rawtext:rt};
}
function takeItems(player,type,max){
  const inv=inventory(player);if(!inv)return 0;let got=0;
  for(let i=0;i<inv.size&&got<max;i++){
    const st=inv.getItem(i);if(!st||st.typeId!==type)continue;
    const use=Math.min(st.amount,max-got);got+=use;
    if(st.amount>use){st.amount-=use;inv.setItem(i,st);}else inv.setItem(i,undefined);
  }
  return got;
}
function norm3(v){const m=Math.sqrt(v.x*v.x+v.y*v.y+v.z*v.z)||1;return {x:v.x/m,y:v.y/m,z:v.z/m};}
function chunkLoadedAt(dim,pos){try{return !!dim.getBlock({x:Math.floor(pos.x),y:Math.floor(pos.y),z:Math.floor(pos.z)});}catch(_){return false;}}

async function rackPanel(player,dim,loc){
  const key=rackKey(dim.id,loc.x,loc.y,loc.z);
  const db=rackLoad(),r=rackGet(db,key),busy=rackBusy.has(key);
  const tgt=r.target?`${r.target.x} ${r.target.y} ${r.target.z}`:tr("fpv.rack.target_unset");
  const f=new ActionFormData().title(tr("fpv.rack.title"))
    .body(tr("fpv.rack.body",rackTotal(r),RACK_MAX,rackSummary(r),tgt,busy?tr("fpv.rack.status_busy"):tr("fpv.rack.status_ready"),RACK_MIN_RANGE,RACK_MAX_RANGE));
  if(busy){f.button(tr("fpv.common.close"));}
  else{f.button(tr("fpv.rack.btn_load")).button(tr("fpv.rack.btn_target")).button(tr("fpv.rack.btn_launch")).button(tr("fpv.rack.btn_unload"));}
  try{
    const res=await showForm(f,player);
    if(res.canceled||busy)return;
    if(res.selection===0){rackLoadDrones(player,key);system.run(()=>rackPanel(player,dim,loc));}
    else if(res.selection===1){await rackTargetForm(player,dim,loc,key);system.run(()=>rackPanel(player,dim,loc));}
    else if(res.selection===2)rackLaunchForm(player,dim,loc,key);
    else if(res.selection===3){rackUnload(player,dim,loc,key);system.run(()=>rackPanel(player,dim,loc));}
  }catch(err){try{player.sendMessage(tr("fpv.rack.panel_error",String(err)));}catch(_){}}
}
function rackLoadDrones(player,key){
  const db=rackLoad(),r=rackGet(db,key);
  let need=RACK_MAX-rackTotal(r);
  if(need<=0){player.sendMessage(tr("fpv.rack.full",RACK_MAX,RACK_MAX));return;}
  let total=0;
  for(const t of RACK_TYPES){
    if(need<=0)break;
    const got=takeItems(player,t,need);
    if(got>0){r.counts[t]=(r.counts[t]||0)+got;need-=got;total+=got;}
  }
  if(total<1){player.sendMessage(tr("fpv.rack.no_drones"));return;}
  rackSave(db);
  player.sendMessage(tr("fpv.rack.loaded_msg",total,rackTotal(r),RACK_MAX,rackSummary(r)));
}
function rackUnload(player,dim,loc,key){
  const db=rackLoad(),r=rackGet(db,key);
  const n=rackTotal(r);
  if(n<1){player.sendMessage(tr("fpv.rack.is_empty"));return;}
  for(const t of RACK_TYPES){
    for(let i=0;i<(r.counts[t]||0);i++){try{const left=inventory(player)?.addItem(new ItemStack(t,1));if(left)dim.spawnItem(left,player.location);}catch(_){}}
    r.counts[t]=0;
  }
  rackSave(db);
  player.sendMessage(tr("fpv.rack.unloaded",n));
}
async function rackTargetForm(player,dim,loc,key){
  try{
    const r=rackGet(rackLoad(),key),t=r.target;
    const form=new ModalFormData().title(tr("fpv.rack.target_title"));
    const cur=t?`${t.x} ${t.y} ${t.z}`:`${Math.floor(player.location.x)} ${Math.floor(player.location.y)} ${Math.floor(player.location.z)}`;
    addXyzField(form,cur);
    const res=await showForm(form,player);
    if(res.canceled||!res.formValues)return;
    const a=parseXYZ(res.formValues[0]);
    if(a.some(x=>!Number.isFinite(x))){player.sendMessage(tr("fpv.common.invalid_coords"));return;}
    const dx=a[0]-loc.x,dz=a[2]-loc.z,dist=Math.sqrt(dx*dx+dz*dz);
    if(dist<RACK_MIN_RANGE){player.sendMessage(tr("fpv.rack.too_close",Math.floor(dist),RACK_MIN_RANGE));return;}
    if(dist>RACK_MAX_RANGE){player.sendMessage(tr("fpv.rack.too_far",Math.floor(dist),RACK_MAX_RANGE));return;}
    let minY=-64,maxY=320;try{minY=dim.heightRange.min;maxY=dim.heightRange.max;}catch(_){}
    if(a[1]<minY||a[1]>maxY){player.sendMessage(tr("fpv.common.bad_y"));return;}
    const db=rackLoad(),rr=rackGet(db,key);rr.target={x:Math.floor(a[0]),y:Math.floor(a[1]),z:Math.floor(a[2])};rackSave(db);
    player.sendMessage(tr("fpv.rack.target_set",rr.target.x,rr.target.y,rr.target.z,Math.floor(dist)));
  }catch(err){try{player.sendMessage(tr("fpv.rack.target_error",String(err)));}catch(_){}}
}

const RACK_DELAYS=[1,2,3,5,8];   // seconds between drones, offered in the launch menu
async function rackLaunchForm(player,dim,loc,key){
  const r=rackGet(rackLoad(),key);
  if(!r.target){player.sendMessage(tr("fpv.rack.need_target"));return;}
  if(rackTotal(r)<1){player.sendMessage(tr("fpv.rack.need_drones"));return;}
  try{
    const form=new ModalFormData().title(tr("fpv.rack.launch_title"));
    try{form.dropdown(tr("fpv.rack.delay"),RACK_DELAYS.map(x=>tr("fpv.rack.seconds",x)),{defaultValueIndex:2});}
    catch(_){form.dropdown(tr("fpv.rack.delay"),RACK_DELAYS.map(x=>tr("fpv.rack.seconds",x)),2);}
    const res=await showForm(form,player);
    if(res.canceled||!res.formValues)return;
    const idx=Math.max(0,Math.min(RACK_DELAYS.length-1,Number(res.formValues[0])||0));
    rackLaunch(player,dim,loc,key,RACK_DELAYS[idx]*20);
  }catch(err){try{player.sendMessage(tr("fpv.rack.launch_error",String(err)));}catch(_){}}
}
function rackLaunch(player,dim,loc,key,interval=60){
  const db=rackLoad(),r=rackGet(db,key);
  if(rackBusy.has(key))return;
  if(!r.target){player.sendMessage(tr("fpv.rack.need_target"));return;}
  const total=rackTotal(r);
  if(total<1){player.sendMessage(tr("fpv.rack.need_drones"));return;}
  const T={...r.target},dx=T.x-loc.x,dz=T.z-loc.z,dist=Math.sqrt(dx*dx+dz*dz);
  rackBusy.add(key);
  const aid=++rackAreaCounter,area=`fpv_rack_${aid}`,baseArea=`fpv_rackbase_${aid}`;
  siloCmd(dim,`tickingarea add circle ${T.x} ${T.y} ${T.z} 4 ${area}`);
  siloCmd(dim,`tickingarea add circle ${loc.x} ${loc.y} ${loc.z} 2 ${baseArea}`);   // keeps the rack loaded if you walk away
  system.runTimeout(()=>siloCmd(dim,`tickingarea remove ${area}`),total*interval+Math.ceil(dist/1.2)+600);
  const start={x:loc.x+.5,y:loc.y+1.3,z:loc.z+.5};
  let i=0;
  if(!autoDrones.some(f=>f.owner===player.id)&&rackBusy.size<=1)droneStats.set(player.id,{total:0,launched:0,hit:0,lost:0});
  const st=droneStats.get(player.id)??{total:0,launched:0,hit:0,lost:0};st.total+=total;droneStats.set(player.id,st);
  giveMonitor(player);
  const finish=(msg)=>{rackBusy.delete(key);system.runTimeout(()=>siloCmd(dim,`tickingarea remove ${baseArea}`),600);try{player.sendMessage(msg);}catch(_){}};
  const next=()=>{
    const d2=rackLoad(),rr=rackGet(d2,key);
    const type=RACK_TYPES.find(t=>(rr.counts[t]||0)>0);
    if(!type){finish(tr("fpv.rack.done",i));return;}
    let stillRack=false;try{stillRack=dim.getBlock(loc)?.typeId===RACK_BLOCK;}catch(_){}
    if(!stillRack){finish(tr("fpv.rack.interrupted",i,total));return;}
    const ang=Math.random()*Math.PI*2,spr=i===0?0:Math.random()*8;
    const tgt={x:T.x+Math.cos(ang)*spr,y:T.y,z:T.z+Math.sin(ang)*spr};
    // each drone flies on its own altitude layer so they never share a flight path
    if(!launchAutoDrone(dim,start,tgt,type,(i%4)*8,player.id)){
      finish(tr("fpv.rack.spawn_failed",i,total));return;
    }
    rr.counts[type]--;rackSave(d2);i++;st.launched++;
    try{player.onScreenDisplay.setActionBar(tr("fpv.rack.actionbar",droneName(type),i,total));}catch(_){}
    system.runTimeout(next,interval);
  };
  next();
}

function launchAutoDrone(dim,start,T,type,layer=0,owner=null){
  const cfg=CONFIGS[type];if(!cfg)return false;
  let e;try{e=dim.spawnEntity(cfg.entity,start);}catch(_){return false;}
  try{e.addTag("fpv_auto");}catch(_){}
  let maxY=320;try{maxY=dim.heightRange.max;}catch(_){}
  const cruiseY=Math.min(maxY-5,Math.max(start.y,T.y)+(RACK_CRUISE_BY[type]??45)+layer);
  autoDrones.push({owner,e,dim,T,cfg,speed:RACK_SPEED_BY[type]??1.2,phase:"climb",cruiseY,tick:0,pos:{...start},last:{...start},failed:0,pitch:0,nextSound:0,virtual:false,wait:0});
  try{dim.playSound(cfg.startSound,start,{volume:6.0,pitch:1.0});}catch(_){}
  return true;
}

function markDrone(f,field){try{const st=f.owner&&droneStats.get(f.owner);if(st)st[field]++;}catch(_){}}
function detonateAuto(i,loc){
  const f=autoDrones[i];if(!f)return;autoDrones.splice(i,1);markDrone(f,"hit");
  const dim=f.dim;
  try{playExplosionFx(dim,loc,f.cfg.explosion);}catch(_){}
  try{dim.createExplosion(loc,f.cfg.explosion,{breaksBlocks:true,causesFire:true,source:f.e?.isValid?f.e:undefined});}catch(_){}
  try{if(f.e?.isValid)f.e.triggerEvent("fpv:despawn");}catch(_){try{f.e.remove();}catch(_){}}
}

system.runInterval(()=>{
  for(let i=autoDrones.length-1;i>=0;i--){
    const f=autoDrones[i];let e=f.e;
    if(!f.virtual&&(!e?.isValid||fallingShahedSources.has(e.id))){markDrone(f,"lost");autoDrones.splice(i,1);continue;}  // shot down or lost
    f.tick++;
    const isFpv=f.cfg.entity==="fpv:drone";
    const p=f.virtual?f.pos:e.location;
    const dx=f.T.x-p.x,dz=f.T.z-p.z,hd=Math.sqrt(dx*dx+dz*dz);
    if(f.phase==="climb"&&p.y>=f.cruiseY-1)f.phase="cruise";
    if(f.phase==="cruise"&&hd<=(f.cruiseY-f.T.y)*1.5+20)f.phase="dive";
    let dir;
    if(f.phase==="climb"){const hl=hd||1;dir=norm3({x:dx/hl*.35,y:1,z:dz/hl*.35});}
    else if(f.phase==="cruise")dir=norm3({x:dx,y:f.cruiseY-p.y,z:dz});
    else dir=norm3({x:dx,y:f.T.y-p.y,z:dz});
    const speed=f.speed*(f.phase==="dive"?1.25:1);
    const next={x:p.x+dir.x*speed,y:p.y+dir.y*speed,z:p.z+dir.z*speed};
    const toTarget=distance(p,f.T);

    if(f.virtual){
      // flying "off-screen": position is simulated, no entity exists
      f.pos=next;
      if(f.phase==="dive"&&toTarget<=speed*1.5){
        if(chunkLoadedAt(f.dim,f.T)){detonateAuto(i,f.T);continue;}
        if(++f.wait>400){markDrone(f,"lost");autoDrones.splice(i,1);continue;}   // target never loaded: give up
        f.pos={...p};continue;
      }
      if(chunkLoadedAt(f.dim,next)){                          // area loaded again -> drone reappears
        try{
          const ne=f.dim.spawnEntity(f.cfg.entity,next);
          try{ne.addTag("fpv_auto");}catch(_){}
          f.e=ne;f.virtual=false;f.last={...next};f.failed=0;
        }catch(_){}
      }
      continue;
    }

    if(f.phase==="dive"&&toTarget<=speed*1.5){detonateAuto(i,f.T);continue;}
    if(f.tick>15){
      if(collidesWithBlock(f.dim,f.last,next,!isFpv,isFpv)||collidesWithEntity(f.dim,f.last,next,"",e.id,"",!isFpv,isFpv,f.cfg.impactDamage??0)){detonateAuto(i,next);continue;}
    }
    if(!chunkLoadedAt(f.dim,next)){                           // leaving the loaded area -> go virtual
      try{e.triggerEvent("fpv:despawn");}catch(_){try{e.remove();}catch(_){}}
      f.virtual=true;f.pos=next;continue;
    }
    try{
      e.teleport(next,{dimension:f.dim,facingLocation:{x:next.x+dir.x,y:next.y+dir.y,z:next.z+dir.z}});
      f.last=next;f.failed=0;
    }catch(_){
      if(++f.failed>=20){detonateAuto(i,f.last);continue;}
    }
    if(!isFpv){
      const desired=dir.y>.05?-45:(dir.y<-.05?28:0);
      f.pitch+=Math.max(-3,Math.min(3,desired-f.pitch));
      try{e.setProperty("fpv:flight_pitch",f.pitch);}catch(_){}
    }
    if(f.tick>=f.nextSound){try{f.dim.playSound(f.cfg.motorSound,next,{volume:6.0,pitch:1.0});}catch(_){}f.nextSound=f.tick+f.cfg.motorTicks;}
  }
},1);

// clean up orphaned autonomous drones left over from a world reload
system.runTimeout(()=>{
  for(const dn of ["overworld","nether","the_end"]){
    try{for(const e of world.getDimension(dn).getEntities({tags:["fpv_auto"]})){try{e.remove();}catch(_){}}}catch(_){}
  }
},100);

// placing a fresh rack resets stale data; breaking one returns the loaded drones
try{
  world.afterEvents.playerPlaceBlock.subscribe(ev=>{
    if(ev.block?.typeId!==RACK_BLOCK)return;
    const l=ev.block.location,key=rackKey(ev.dimension.id,l.x,l.y,l.z),db=rackLoad();
    if(db[key]){delete db[key];rackSave(db);}
  });
}catch(_){}
try{
  world.afterEvents.playerBreakBlock.subscribe(ev=>{
    if(ev.brokenBlockPermutation?.type?.id!==RACK_BLOCK)return;
    const l=ev.block.location,key=rackKey(ev.dimension.id,l.x,l.y,l.z),db=rackLoad();
    if(!db[key])return;
    const r=rackGet(db,key);
    for(const t of RACK_TYPES)for(let i=0;i<(r.counts[t]||0);i++){try{ev.dimension.spawnItem(new ItemStack(t,1),{x:l.x+.5,y:l.y+.5,z:l.z+.5});}catch(_){}}
    delete db[key];rackSave(db);
  });
}catch(_){}


// ===================================================================
// DRONE MONITOR: hold it to see live telemetry of your autonomous drones
// ===================================================================
const MONITOR_ITEM="fpv:drone_monitor";
const droneStats=new Map();
function giveMonitor(player){
  try{
    const inv=inventory(player);if(!inv)return;
    for(let i=0;i<inv.size;i++){if(inv.getItem(i)?.typeId===MONITOR_ITEM)return;}
    const left=inv.addItem(new ItemStack(MONITOR_ITEM,1));
    if(left)player.dimension.spawnItem(left,player.location);
    player.sendMessage(tr("fpv.monitor.given"));
  }catch(_){}
}
system.runInterval(()=>{
  for(const p of world.getAllPlayers()){
    try{
      if(selectedStack(p)?.typeId!==MONITOR_ITEM)continue;
      const st=droneStats.get(p.id),mine=autoDrones.filter(f=>f.owner===p.id);
      let text;
      if(!st){text=tr("fpv.monitor.none");}
      else if(!mine.length&&rackBusy.size===0){text=tr("fpv.monitor.done",st.hit,st.lost,st.total);}
      else{
        let best=Infinity,hidden=0;
        for(const f of mine){
          let pos=f.pos;
          if(f.virtual)hidden++;
          else{try{pos=f.e.location;}catch(_){}}
          const d=distance(pos,f.T);if(d<best)best=d;
        }
        const near=Number.isFinite(best)?tr("fpv.monitor.dist",Math.floor(best)):"-";
        text=tr("fpv.monitor.live",mine.length,hidden?tr("fpv.monitor.hidden",hidden):"",near,st.hit,st.lost,st.launched,st.total);
      }
      p.onScreenDisplay.setActionBar(text);
    }catch(_){}
  }
},10);


// ===================================================================
// AIR DEFENSE RADAR: detects autonomous drones within 300 blocks
// ===================================================================
const RADAR_BLOCK="fpv:radar",RADAR_ITEM="fpv:radar_item";
const RADAR_RANGE=300,RADAR_ALARM=100,RADAR_SHOW=16,RADAR_TICKS=20;
const radarAlarmAt=new Map();

function radarLoad(){try{return JSON.parse(world.getDynamicProperty("fpv_radars")||"[]")||[];}catch(_){return [];}}
function radarSave(list){try{world.setDynamicProperty("fpv_radars",JSON.stringify(list));}catch(_){}}
function radarKey(dimId,x,y,z){return `${dimId}|${x},${y},${z}`;}

function radarTargets(loc,dimId,ownerId){
  const out=[];
  for(const f of autoDrones){
    if(f.dim.id!==dimId)continue;
    if(ownerId!==undefined&&f.owner===ownerId)continue;   // your own drones are not targets
    let pos=f.pos;
    if(!f.virtual){try{pos=f.e.location;}catch(_){continue;}}
    const d=distance(pos,loc);
    if(d<=RADAR_RANGE)out.push(d);
  }
  out.sort((a,b)=>a-b);
  return out;
}

function radarOwner(loc,dimId){const r=radarLoad().find(x=>x.id===radarKey(dimId,loc.x,loc.y,loc.z));return r?r.owner:undefined;}
function radarPanel(player,dim,loc){
  const targets=radarTargets(loc,dim.id,radarOwner(loc,dim.id));
  const nearest=targets.length?`${Math.floor(targets[0])}`:"-";
  try{
    new ActionFormData().title(tr("fpv.radar.title"))
      .body(tr("fpv.radar.body",RADAR_RANGE,targets.length,nearest))
      .button(tr("fpv.radar.btn_close")).show(player);
  }catch(_){}
}

// scan every second; the radar itself is kept loaded by the player who is near it
system.runInterval(()=>{
  const list=radarLoad();
  if(!list.length)return;
  const keep=[];
  for(const r of list){
    let dim;try{dim=world.getDimension(r.dim);}catch(_){keep.push(r);continue;}
    let still=false;try{still=dim.getBlock(r.loc)?.typeId===RADAR_BLOCK;}catch(_){}
    if(!still){continue;}           // radar is gone: drop it from the registry
    keep.push(r);
    const targets=radarTargets(r.loc,r.dim,r.owner);
    const nearest=targets[0];
    const viewers=world.getAllPlayers().filter(p=>{
      try{if(p.dimension.id!==r.dim)return false;const dx=p.location.x-r.loc.x,dy=p.location.y-r.loc.y,dz=p.location.z-r.loc.z;return dx*dx+dy*dy+dz*dz<=RADAR_SHOW*RADAR_SHOW;}catch(_){return false;}
    });
    if(!viewers.length)continue;
    const center={x:r.loc.x+.5,y:r.loc.y+1.2,z:r.loc.z+.5};
    if(nearest===undefined){
      try{dim.spawnParticle("minecraft:villager_happy",center);}catch(_){}
      for(const p of viewers)try{p.onScreenDisplay.setActionBar(tr("fpv.radar.clear",RADAR_RANGE));}catch(_){}
      continue;
    }
    try{dim.spawnParticle("minecraft:villager_angry",center);}catch(_){}
    for(const p of viewers)try{p.onScreenDisplay.setActionBar(tr("fpv.radar.status",targets.length,Math.floor(nearest)));}catch(_){}
    if(nearest<=RADAR_ALARM){
      const last=radarAlarmAt.get(r.id)??-100;
      if(system.currentTick-last>=60){
        radarAlarmAt.set(r.id,system.currentTick);
        try{dim.playSound("random.anvil_land",center,{volume:4.0,pitch:1.4});}catch(_){}
        for(const p of viewers)try{p.onScreenDisplay.setTitle(tr("fpv.radar.alarm",Math.floor(nearest)),{fadeInDuration:0,fadeOutDuration:10,stayDuration:30});}catch(_){}
      }
    }
  }
  if(keep.length!==list.length)radarSave(keep);
},RADAR_TICKS);

try{
  world.afterEvents.playerInteractWithBlock.subscribe(ev=>{
    if(ev.block?.typeId!==RADAR_BLOCK)return;
    const p=ev.player,dim=ev.block.dimension,loc={x:ev.block.location.x,y:ev.block.location.y,z:ev.block.location.z};
    system.run(()=>radarPanel(p,dim,loc));
  });
}catch(_){}
try{
  world.afterEvents.playerPlaceBlock.subscribe(ev=>{
    if(ev.block?.typeId!==RADAR_BLOCK)return;
    const l=ev.block.location,list=radarLoad().filter(r=>r.id!==radarKey(ev.dimension.id,l.x,l.y,l.z));
    list.push({id:radarKey(ev.dimension.id,l.x,l.y,l.z),dim:ev.dimension.id,loc:{x:l.x,y:l.y,z:l.z},owner:ev.player?.id});
    radarSave(list);
  });
}catch(_){}
try{
  world.afterEvents.playerBreakBlock.subscribe(ev=>{
    if(ev.brokenBlockPermutation?.type?.id!==RADAR_BLOCK)return;
    const l=ev.block.location,id=radarKey(ev.dimension.id,l.x,l.y,l.z);
    radarSave(radarLoad().filter(r=>r.id!==id));
  });
}catch(_){}


// ===================================================================
// CAMPAIGN BUNKER (fpv:camp_*): small underground chamber, 4 sequential stages
//   1) FPV drones  2) Black Shahed  3) Bunker-buster rockets  4) Nuclear warheads
// All four stages are loaded at once; the target is an AREA given by two corners,
// every drone / rocket / warhead gets its own point spread over that whole area.
// Own block ids, own save key (fpv_camps). The old missile silo is not touched.
// Everything below reuses existing machinery: autoDrones / launchAutoDrone (drones),
// salvoFlights / detonateRocket (rockets + nukes), takeItems, showForm, tr.
// ===================================================================
const CAMP_CTOR="fpv:camp_constructor",CAMP_PANEL="fpv:camp_panel";
const CAMP_MIN_RANGE=150,CAMP_MAX_SIDE=600,CAMP_TILE=128,CAMP_WAVE_TILES=5,CAMP_FAN_MAX=90,CAMP_COUNTDOWN=5,CAMP_TIMEOUT_TICKS=14400;
const CAMP_STAGES=[
  {item:"fpv:drone_controller",need:100,kind:"drone",interval:6,max:1500,name:"fpv.camp.s1"},
  {item:"fpv:shahed_black_controller",need:50,kind:"drone",interval:10,max:1500,name:"fpv.camp.s2"},
  {item:"fpv:rocket_bunker_item",need:25,kind:"rocket",interval:10,max:300,name:"fpv.camp.s3"},
  {item:"fpv:nuclear_warhead_item",need:4,kind:"nuke",interval:100,max:300,name:"fpv.camp.s4"}
];
const campUseTick=new Map(),campRuns=new Map(),campAreaNames=new Map();
let campAreaCounter=0;

function campLoad(){try{return JSON.parse(world.getDynamicProperty("fpv_camps")||"{}")||{};}catch(_){return {};}}
function campSave(db){try{world.setDynamicProperty("fpv_camps",JSON.stringify(db));}catch(_){}}
function campKey(dimId,x,y,z){return `${dimId}|${x},${y},${z}`;}
function campCmd(dim,c){try{dim.runCommand(c);return true;}catch(_){return false;}}
function campGet(db,key){
  const c=db[key];if(!c)return undefined;
  if(!Array.isArray(c.loaded))c.loaded=[0,0,0,0];
  if(!Array.isArray(c.done))c.done=[false,false,false,false];
  if(typeof c.stage!=="number")c.stage=0;
  if(typeof c.launched!=="number")c.launched=0;
  if(!c.status)c.status="idle";
  if(c.target&&!c.area){c.area={x1:c.target.x,y1:c.target.y,z1:c.target.z,x2:c.target.x,y2:c.target.y,z2:c.target.z};}   // save from the single-point version
  delete c.target;
  if(!c.area)c.area=null;
  return c;
}
function campDim(c){try{return world.getDimension(String(c.dim).replace("minecraft:",""));}catch(_){return undefined;}}

// ---------- target area helpers ----------
function campBounds(a){return {minX:Math.min(a.x1,a.x2),maxX:Math.max(a.x1,a.x2),minZ:Math.min(a.z1,a.z2),maxZ:Math.max(a.z1,a.z2),minY:Math.min(a.y1,a.y2),maxY:Math.max(a.y1,a.y2)};}
function campAreaStats(a,cx,cz){
  const b=campBounds(a);
  const nx=Math.min(Math.max(cx,b.minX),b.maxX),nz=Math.min(Math.max(cz,b.minZ),b.maxZ);
  const nearest=Math.sqrt((nx-cx)*(nx-cx)+(nz-cz)*(nz-cz));
  let farthest=0;
  for(const x of [b.minX,b.maxX])for(const z of [b.minZ,b.maxZ])farthest=Math.max(farthest,Math.sqrt((x-cx)*(x-cx)+(z-cz)*(z-cz)));
  return {nearest,farthest,w:b.maxX-b.minX,h:b.maxZ-b.minZ};
}
// n points spread evenly over the whole area: jittered grid, cells in random order.
// Points beyond the stage's range are moved into the part of the area that is in reach.
function campPlan(a,n,cx,cz,maxR){
  const b=campBounds(a),W=b.maxX-b.minX,H=b.maxZ-b.minZ;
  let cols,rows;
  if(H<1){cols=n;rows=1;}
  else if(W<1){cols=1;rows=n;}
  else{cols=Math.max(1,Math.min(n,Math.round(Math.sqrt(n*W/H))));rows=Math.ceil(n/cols);}
  const cells=[];
  for(let r=0;r<rows;r++)for(let c=0;c<cols;c++)cells.push([r,c]);
  for(let i=cells.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[cells[i],cells[j]]=[cells[j],cells[i]];}
  const pts=cells.slice(0,n).map(([r,c])=>({
    x:b.minX+(c+.15+Math.random()*.7)*W/cols,
    y:b.minY+(b.maxY-b.minY)*Math.random(),
    z:b.minZ+(r+.15+Math.random()*.7)*H/rows
  }));
  for(const q of pts){
    if(Math.hypot(q.x-cx,q.z-cz)<=maxR)continue;
    let done=false;
    for(let t=0;t<400&&!done;t++){
      const x=b.minX+Math.random()*W,z=b.minZ+Math.random()*H;
      if(Math.hypot(x-cx,z-cz)<=maxR){q.x=x;q.z=z;done=true;}
    }
    if(!done){q.x=Math.min(Math.max(cx,b.minX),b.maxX);q.z=Math.min(Math.max(cz,b.minZ),b.maxZ);}
  }
  return pts;
}
// Bedrock allows only ~10 ticking areas, so a huge area cannot be kept loaded at once.
// The points are split into "waves": every wave needs at most CAMP_WAVE_TILES tiles (128x128) loaded.
// Small areas are a single wave (no waiting); only tiles that really contain a target point are loaded.
function campBuildWaves(a,pts){
  const b=campBounds(a),used=new Map();
  for(const q of pts){
    const t={tx:Math.floor((q.x-b.minX)/CAMP_TILE),tz:Math.floor((q.z-b.minZ)/CAMP_TILE)};
    q.tile=`${t.tx},${t.tz}`;used.set(q.tile,t);
  }
  const order=[...used.entries()].sort((p,r)=>p[1].tz-r[1].tz||p[1].tx-r[1].tx);
  const waveOfTile=new Map(),waves=[];
  order.forEach(([k,t],idx)=>{
    const w=Math.floor(idx/CAMP_WAVE_TILES);
    if(!waves[w])waves[w]=[];
    const x1=b.minX+t.tx*CAMP_TILE,z1=b.minZ+t.tz*CAMP_TILE;
    waves[w].push({x1,z1,x2:x1+CAMP_TILE-1,z2:z1+CAMP_TILE-1});
    waveOfTile.set(k,w);
  });
  const sorted=pts.map((q,i)=>({q,i,w:waveOfTile.get(q.tile)})).sort((p,r)=>p.w-r.w||p.i-r.i);
  return {waves,points:sorted.map(x=>x.q),waveOf:sorted.map(x=>x.w)};
}
function campAddTiles(dim,key,tiles,y){
  const id=++campAreaCounter,tag=Math.floor(Math.random()*10000),names=[];
  tiles.forEach((t,n)=>{
    const name=`fpv_camp_${id}_${tag}_${n}`;
    if(campCmd(dim,`tickingarea add ${t.x1} ${y} ${t.z1} ${t.x2} ${y} ${t.z2} ${name}`))names.push(name);
  });
  campAreaNames.set(key,[...(campAreaNames.get(key)||[]),...names]);
}
function campClearAreas(dim,key){
  for(const nm of campAreaNames.get(key)||[])campCmd(dim,`tickingarea remove ${nm}`);
  campAreaNames.delete(key);
}

// ---------- construction: 5x5 interior, 4 blocks deep, concrete shell around it ----------
function buildCamp(player,dim,loc){
  const cx=loc.x,cy=loc.y,cz=loc.z;
  let minY=-64;try{minY=dim.heightRange.min;}catch(_){}
  if(cy-6<minY+1){player.sendMessage(tr("fpv.camp.too_deep"));return;}
  const cmds=[
    `fill ${cx-3} ${cy} ${cz-3} ${cx+3} ${cy+3} ${cz+3} air`,
    `fill ${cx-3} ${cy-6} ${cz-3} ${cx+3} ${cy-1} ${cz+3} gray_concrete`,
    `fill ${cx-2} ${cy-5} ${cz-2} ${cx+2} ${cy-2} ${cz+2} air`,
    `fill ${cx-2} ${cy-6} ${cz-2} ${cx+2} ${cy-6} ${cz+2} polished_blackstone`,
    `fill ${cx-2} ${cy-1} ${cz-2} ${cx+2} ${cy-1} ${cz+2} yellow_concrete`,
    `fill ${cx-1} ${cy-1} ${cz-1} ${cx+1} ${cy-1} ${cz+1} iron_block`,
    `fill ${cx+2} ${cy-5} ${cz+2} ${cx+2} ${cy-2} ${cz+2} ladder ["facing_direction"=4]`,
    `setblock ${cx+2} ${cy-1} ${cz+2} dark_oak_trapdoor`,
    `setblock ${cx-3} ${cy-3} ${cz} sea_lantern`,
    `setblock ${cx+3} ${cy-3} ${cz} sea_lantern`,
    `setblock ${cx-1} ${cy-3} ${cz+3} sea_lantern`,
    `setblock ${cx+1} ${cy-3} ${cz+3} sea_lantern`,
    `setblock ${cx} ${cy-5} ${cz-2} ${CAMP_PANEL}`
  ];
  for(const c of cmds){
    if(!campCmd(dim,c)){
      player.sendMessage(tr("fpv.camp.cmd_failed",c));
      player.sendMessage(tr("fpv.camp.partial"));
      return;
    }
  }
  const c={cx,cy,cz,dim:dim.id,panel:{x:cx,y:cy-5,z:cz-2},stage:0,done:[false,false,false,false],loaded:[0,0,0,0],launched:0,status:"idle",area:null};
  const db=campLoad();db[campKey(dim.id,c.panel.x,c.panel.y,c.panel.z)]=c;campSave(db);
  campIndicators(dim,c);
  try{dim.playSound("random.explode",{x:cx,y:cy,z:cz},{volume:1.5,pitch:0.8});}catch(_){}
  try{dim.spawnParticle("minecraft:huge_explosion_emitter",{x:cx+.5,y:cy+1,z:cz+.5});}catch(_){}
  player.sendMessage(tr("fpv.camp.built",c.panel.x,c.panel.y,c.panel.z));
}

// four stage lamps on the north wall: red = locked, yellow = current, green = done
function campIndicators(dim,c){
  for(let i=0;i<CAMP_STAGES.length;i++){
    const col=c.done[i]?"lime_concrete":(i===c.stage?"yellow_concrete":"red_concrete");
    campCmd(dim,`setblock ${c.cx-2+i} ${c.cy-3} ${c.cz-3} ${col}`);
  }
}
function campOpenHatch(dim,c,corridor){
  campCmd(dim,`fill ${c.cx-1} ${c.cy-1} ${c.cz-1} ${c.cx+1} ${c.cy-1} ${c.cz+1} air`);
  if(corridor){
    let maxY=320;try{maxY=dim.heightRange.max;}catch(_){}
    campCmd(dim,`fill ${c.cx-1} ${c.cy} ${c.cz-1} ${c.cx+1} ${Math.min(c.cy+115,maxY-1)} ${c.cz+1} air`);
  }
  try{dim.playSound("random.door_open",{x:c.cx,y:c.cy,z:c.cz},{volume:3.0,pitch:0.6});}catch(_){}
}
function campCloseHatch(dim,c){
  campCmd(dim,`fill ${c.cx-1} ${c.cy-1} ${c.cz-1} ${c.cx+1} ${c.cy-1} ${c.cz+1} iron_block`);
}

// ---------- control panel ----------
function campBody(c){
  const rt=[],nl={text:"\n"};
  const cur=CAMP_STAGES[c.stage];
  if(c.status==="complete")rt.push(tr("fpv.camp.all_done"));
  else rt.push(tr("fpv.camp.stage_line",c.stage+1,CAMP_STAGES.length,tr(cur.name)));
  rt.push(nl);
  if(c.status==="complete")rt.push(tr("fpv.camp.status_complete"));
  else if(c.status==="running")rt.push(tr("fpv.camp.status_running",c.launched,cur.need));
  else rt.push(tr("fpv.camp.status_idle"));
  rt.push(nl,nl);
  CAMP_STAGES.forEach((s,i)=>{
    if(c.done[i])rt.push(tr("fpv.camp.row_done",i+1,tr(s.name)));
    else if(i===c.stage)rt.push(tr("fpv.camp.row_cur",i+1,tr(s.name),c.loaded[i]+c.launched,s.need));
    else rt.push(tr("fpv.camp.row_lock",i+1,tr(s.name),c.loaded[i],s.need));
    rt.push(nl);
  });
  let areaText=tr("fpv.camp.target_unset");
  if(c.area){const a=c.area,st=campAreaStats(a,c.cx,c.cz);areaText=`${a.x1} ${a.y1} ${a.z1}  ->  ${a.x2} ${a.y2} ${a.z2}  (${st.w} x ${st.h})`;}
  rt.push(nl,tr("fpv.camp.target_line",areaText));
  return {rawtext:rt};
}

async function campPanel(player,dim,loc){
  const key=campKey(dim.id,loc.x,loc.y,loc.z);
  const db=campLoad(),c=campGet(db,key);
  if(!c){player.sendMessage(tr("fpv.camp.not_linked"));return;}
  if(c.status==="running"&&!campRuns.has(key)){   // run was cut off (world reload): stage can be resumed
    c.status="idle";campSave(db);campCloseHatch(dim,c);campIndicators(dim,c);
  }
  const acts=[];
  const f=new ActionFormData().title(tr("fpv.camp.title")).body(campBody(c));
  if(c.status==="running"){f.button(tr("fpv.camp.btn_refresh"));acts.push("refresh");}
  else if(c.status==="complete"){f.button(tr("fpv.camp.btn_reset"));acts.push("reset");}
  else{
    f.button(tr("fpv.camp.btn_load"));acts.push("load");
    f.button(tr("fpv.camp.btn_target"));acts.push("target");
    f.button(tr("fpv.camp.btn_launch",c.stage+1));acts.push("launch");
    f.button(tr("fpv.camp.btn_unload"));acts.push("unload");
  }
  f.button(tr("fpv.common.close"));acts.push("close");
  try{
    const r=await showForm(f,player);
    if(r.canceled)return;
    const a=acts[r.selection];
    const again=()=>system.run(()=>campPanel(player,dim,loc));
    if(a==="refresh")again();
    else if(a==="reset"){campReset(player,dim,key);again();}
    else if(a==="load"){campLoadAll(player,key);again();}
    else if(a==="target"){await campTargetForm(player,dim,key);again();}
    else if(a==="launch")campLaunchForm(player,dim,key);
    else if(a==="unload"){campUnloadAll(player,dim,key);again();}
  }catch(err){try{player.sendMessage(tr("fpv.camp.error",String(err)));}catch(_){}}
}

function campReturnItems(dim,loc,type,n,player){
  let m=1;try{m=new ItemStack(type,1).maxAmount||1;}catch(_){}
  while(n>0){
    const k=Math.min(m,n);let left;
    try{left=player?inventory(player)?.addItem(new ItemStack(type,k)):new ItemStack(type,k);}catch(_){left=new ItemStack(type,k);}
    if(left){try{dim.spawnItem(left,loc);}catch(_){}}
    n-=k;
  }
}
// one tap loads every stage that is still ahead (current + locked ones) as far as the inventory allows
function campLoadAll(player,key){
  const db=campLoad(),c=campGet(db,key);if(!c||c.status!=="idle")return;
  let total=0,wanted=0;
  for(let i=c.stage;i<CAMP_STAGES.length;i++){
    const st=CAMP_STAGES[i];
    const need=st.need-(i===c.stage?c.launched:0)-c.loaded[i];
    if(need<=0)continue;
    wanted+=need;
    const got=takeItems(player,st.item,need);
    if(got>0){c.loaded[i]+=got;total+=got;}
  }
  if(wanted<1){player.sendMessage(tr("fpv.camp.all_full"));return;}
  if(total<1){player.sendMessage(tr("fpv.camp.no_items_all"));return;}
  campSave(db);
  player.sendMessage(tr("fpv.camp.loaded_all",total));
}
function campUnloadAll(player,dim,key){
  const db=campLoad(),c=campGet(db,key);if(!c||c.status!=="idle")return;
  let total=0;
  for(let i=c.stage;i<CAMP_STAGES.length;i++){
    const n=c.loaded[i];if(n<1)continue;
    campReturnItems(dim,player.location,CAMP_STAGES[i].item,n,player);
    c.loaded[i]=0;total+=n;
  }
  if(total<1){player.sendMessage(tr("fpv.camp.nothing_to_unload"));return;}
  campSave(db);
  player.sendMessage(tr("fpv.camp.unloaded",total));
}
function campReset(player,dim,key){
  const db=campLoad(),c=campGet(db,key);if(!c||c.status!=="complete")return;
  c.done=[false,false,false,false];c.loaded=[0,0,0,0];c.launched=0;c.stage=0;c.status="idle";
  campSave(db);campIndicators(dim,c);
  player.sendMessage(tr("fpv.camp.reset_done"));
}
async function campTargetForm(player,dim,key){
  try{
    const c=campGet(campLoad(),key);if(!c)return;
    const here=`${Math.floor(player.location.x)} ${Math.floor(player.location.y)} ${Math.floor(player.location.z)}`,a0=c.area;
    const form=new ModalFormData().title(tr("fpv.camp.target_title"));
    addCoordinateTextField(form,tr("fpv.camp.corner_a"),tr("fpv.common.example_xyz"),a0?`${a0.x1} ${a0.y1} ${a0.z1}`:here);
    addCoordinateTextField(form,tr("fpv.camp.corner_b"),tr("fpv.common.example_xyz"),a0?`${a0.x2} ${a0.y2} ${a0.z2}`:here);
    const r=await showForm(form,player);
    if(r.canceled||!r.formValues)return;
    const A=parseXYZ(r.formValues[0]),B=parseXYZ(r.formValues[1]);
    if([...A,...B].some(x=>!Number.isFinite(x))){player.sendMessage(tr("fpv.common.invalid_coords"));return;}
    let minY=-64,maxY=320;try{minY=dim.heightRange.min;maxY=dim.heightRange.max;}catch(_){}
    if(A[1]<minY||A[1]>maxY||B[1]<minY||B[1]>maxY){player.sendMessage(tr("fpv.common.bad_y"));return;}
    const area={x1:Math.floor(A[0]),y1:Math.floor(A[1]),z1:Math.floor(A[2]),x2:Math.floor(B[0]),y2:Math.floor(B[1]),z2:Math.floor(B[2])};
    const st=campAreaStats(area,c.cx,c.cz);
    const maxRange=Math.max(...CAMP_STAGES.map(s=>s.max));
    if(st.w>CAMP_MAX_SIDE||st.h>CAMP_MAX_SIDE){player.sendMessage(tr("fpv.camp.too_big",st.w,st.h,CAMP_MAX_SIDE));return;}
    if(st.nearest<CAMP_MIN_RANGE){player.sendMessage(tr("fpv.camp.too_close",Math.floor(st.nearest),CAMP_MIN_RANGE));return;}
    if(st.nearest>maxRange){player.sendMessage(tr("fpv.camp.out_of_reach",Math.floor(st.nearest),maxRange));return;}
    const db=campLoad(),cc=campGet(db,key);if(!cc)return;
    cc.area=area;campSave(db);
    player.sendMessage(tr("fpv.camp.target_set",area.x1,area.y1,area.z1,area.x2,area.y2,area.z2,st.w,st.h));
  }catch(err){try{player.sendMessage(tr("fpv.camp.error",String(err)));}catch(_){}}
}
async function campLaunchForm(player,dim,key){
  const c=campGet(campLoad(),key);
  if(!c||c.status!=="idle"||c.stage>=CAMP_STAGES.length)return;
  const st=CAMP_STAGES[c.stage],remaining=st.need-c.launched;
  if(!c.area){player.sendMessage(tr("fpv.camp.need_target"));return;}
  if(c.loaded[c.stage]<remaining){player.sendMessage(tr("fpv.camp.not_enough",tr(st.name),c.loaded[c.stage]+c.launched,st.need));return;}
  const as=campAreaStats(c.area,c.cx,c.cz);
  if(as.nearest<CAMP_MIN_RANGE){player.sendMessage(tr("fpv.camp.too_close",Math.floor(as.nearest),CAMP_MIN_RANGE));return;}
  if(as.nearest>st.max){player.sendMessage(tr("fpv.camp.out_of_reach",Math.floor(as.nearest),st.max));return;}
  if(as.farthest>st.max)player.sendMessage(tr("fpv.camp.clipped",st.max));
  try{
    const form=new ModalFormData().title(tr("fpv.camp.launch_title",c.stage+1));
    addConfirmToggle(form,tr("fpv.camp.confirm",tr(st.name)));
    const r=await showForm(form,player);
    if(r.canceled||!r.formValues)return;
    if(r.formValues[0]!==true){player.sendMessage(tr("fpv.camp.not_confirmed"));return;}
    campStartStage(player,dim,key);
  }catch(err){try{player.sendMessage(tr("fpv.camp.error",String(err)));}catch(_){}}
}

// ---------- running a stage ----------
function campStartStage(player,dim,key){
  const db=campLoad(),c=campGet(db,key);
  if(!c||c.status!=="idle"||campRuns.has(key)||c.stage>=CAMP_STAGES.length||!c.area)return;
  const si=c.stage,st=CAMP_STAGES[si],remaining=st.need-c.launched;
  if(c.loaded[si]<remaining)return;
  c.status="running";campSave(db);
  campClearAreas(dim,key);                                   // drop leftovers of the previous stage
  const plan=campBuildWaves(c.area,campPlan(c.area,remaining,c.cx,c.cz,st.max));
  const ty=Math.floor((c.area.y1+c.area.y2)/2);
  campAddTiles(dim,key,plan.waves[0]||[],ty);                // keeps the first sector of the target area loaded
  const id=++campAreaCounter,tag=Math.floor(Math.random()*10000),baseArea=`fpv_campb_${id}_${tag}`;
  campCmd(dim,`tickingarea add circle ${c.cx} ${c.cy} ${c.cz} 2 ${baseArea}`);   // keeps the bunker loaded if you walk away
  const run={key,dim,stage:si,points:plan.points,waveOf:plan.waveOf,waves:plan.waves,curWave:0,ty,baseArea,starter:player.id,fired:0,total:remaining,doneLaunching:false,doneAt:0};
  campRuns.set(key,run);
  campIndicators(dim,c);
  if(st.kind==="drone"){
    if(!droneStats.get(player.id))droneStats.set(player.id,{total:0,launched:0,hit:0,lost:0});
    droneStats.get(player.id).total+=remaining;
    giveMonitor(player);
  }
  const top={x:c.cx+.5,y:c.cy,z:c.cz+.5};
  let n=CAMP_COUNTDOWN;
  const step=()=>{
    if(campRuns.get(key)!==run)return;
    if(n>0){
      siloNear(dim,top,250,p=>{try{p.onScreenDisplay.setActionBar(tr("fpv.camp.countdown",si+1,n));p.playSound("note.pling",{volume:1.0,pitch:n<=3?1.7:1.0});}catch(_){}});
      if(n===3)campOpenHatch(dim,c,st.kind==="nuke");
      n--;system.runTimeout(step,20);return;
    }
    campRunStep(run);
  };
  step();
}

function campAbort(run,msgKey){
  if(campRuns.get(run.key)!==run)return;
  campRuns.delete(run.key);
  const db=campLoad(),c=campGet(db,run.key);
  if(c){c.status="idle";campSave(db);campCloseHatch(run.dim,c);campIndicators(run.dim,c);}
  system.runTimeout(()=>{campClearAreas(run.dim,run.key);campCmd(run.dim,`tickingarea remove ${run.baseArea}`);},200);
  try{world.sendMessage(tr(msgKey,run.fired,run.total));}catch(_){}
}

function campRunStep(run){
  if(campRuns.get(run.key)!==run)return;
  const dim=run.dim,db=campLoad(),c=campGet(db,run.key);
  if(!c){campAbort(run,"fpv.camp.aborted");return;}
  try{const b=dim.getBlock(c.panel);if(b&&b.typeId!==CAMP_PANEL){campAbort(run,"fpv.camp.aborted");return;}}catch(_){}
  const si=run.stage,st=CAMP_STAGES[si];
  if(run.fired>=run.total||c.loaded[si]<1){run.doneLaunching=true;run.doneAt=system.currentTick;return;}
  const w=run.waveOf[run.fired];
  if(w!==run.curWave){                       // next sector of a very large area: wait for the current one to land, reload tiles
    const alive=autoDrones.some(f=>f.camp===run.key)||salvoFlights.some(f=>f.camp===run.key);
    if(alive){system.runTimeout(()=>campRunStep(run),20);return;}
    campClearAreas(dim,run.key);campAddTiles(dim,run.key,run.waves[w],run.ty);
    run.curWave=w;
    siloNear(dim,{x:c.cx+.5,y:c.cy,z:c.cz+.5},150,p=>{try{p.onScreenDisplay.setActionBar(tr("fpv.camp.wave_next",w+1,run.waves.length));}catch(_){}});
    system.runTimeout(()=>campRunStep(run),60);return;
  }
  let ok=false;
  try{
    if(st.kind==="drone")ok=campLaunchDrone(run,c,st);
    else if(st.kind==="rocket")ok=campLaunchRocket(run,c);
    else ok=campLaunchNuke(run,c);
  }catch(_){ok=false;}
  if(!ok){campAbort(run,"fpv.camp.aborted");return;}
  c.loaded[si]--;c.launched++;campSave(db);run.fired++;
  if(st.kind==="drone"){const s=droneStats.get(run.starter);if(s)s.launched++;}
  siloNear(dim,{x:c.cx+.5,y:c.cy,z:c.cz+.5},150,p=>{try{p.onScreenDisplay.setActionBar(tr("fpv.camp.actionbar",tr(st.name),run.fired,run.total));}catch(_){}});
  if(run.fired>=run.total){run.doneLaunching=true;run.doneAt=system.currentTick;return;}
  system.runTimeout(()=>campRunStep(run),st.interval);
}

// every shot takes the next point of the pre-planned spread over the target area
// Every drone gets its own flight path: it first flies towards a personal turning point far off the straight line
// (left or right, different distance, different altitude) and only then turns to its target.
// The old flight loop steers towards f.T, so we hand it a far-away "guide" point on the ray start -> turning point
// and swap f.T back to the real target once the drone reaches the turning point (see the interval below).
function campLaunchDrone(run,c,st){
  const i=run.fired,dim=run.dim,tgt=run.points[i];
  const start={x:c.cx+.5,y:c.cy+.3,z:c.cz+.5};
  const layer=Math.floor(Math.random()*8)*6;                      // 0..42 blocks of extra cruise altitude
  const before=autoDrones.length;
  if(!launchAutoDrone(dim,start,tgt,st.item,layer,run.starter))return false;
  if(autoDrones.length<=before)return true;
  const f=autoDrones[autoDrones.length-1];f.camp=run.key;f.origin={x:start.x,y:start.y,z:start.z};   // launch place (interceptors send drones back here)
  const dx=tgt.x-start.x,dz=tgt.z-start.z,dist=Math.sqrt(dx*dx+dz*dz)||1;
  const thr=(f.cruiseY-tgt.y)*1.5+20;                              // distance at which the old loop starts the dive
  if(dist>120){                                                    // very close targets simply fly straight
    const fan=Math.min(CAMP_FAN_MAX,dist*.3),frac=.35+Math.random()*.3,side=(Math.random()*2-1)*fan;
    const tp={x:start.x+dx*frac-dz/dist*side,z:start.z+dz*frac+dx/dist*side};     // turning point
    const tx=tp.x-start.x,tz=tp.z-start.z,tl=Math.sqrt(tx*tx+tz*tz)||1,ext=tl+thr+8;
    f.realT={x:tgt.x,y:tgt.y,z:tgt.z};
    f.T={x:start.x+tx/tl*ext,y:tgt.y,z:start.z+tz/tl*ext};         // guide point behind the turning point
    f.swapDist=thr+8;
  }
  return true;
}
function campLaunchRocket(run,c){
  const i=run.fired,dim=run.dim,tgt=run.points[i];
  const dx=tgt.x-(c.cx+.5),dz=tgt.z-(c.cz+.5),m=Math.sqrt(dx*dx+dz*dz)||1,aim={x:dx/m,y:0,z:dz/m};
  const start={x:c.cx+.5,y:c.cy+1.6,z:c.cz+.5};
  let drone;try{drone=dim.spawnEntity("fpv:launcher_rocket",start);}catch(_){return false;}
  const boost=LAUNCHER_ROCKET_SPEED/Math.sqrt(2),velocity={x:aim.x*boost,y:boost,z:aim.z*boost};
  salvoLaunchEffects(dim,start,aim);
  salvoFlights.push({drone,target:tgt,start,pos:start,phase:"boost",boostTicks:12,ballisticTick:0,velocity,gravity:0,tick:0,armedAfter:6,nextFlightSoundTick:234,flightSoundPeriod:93,failedMoves:0,duration:0,rtype:"fpv:rocket_bunker_item",camp:run.key});
  return true;
}
function campLaunchNuke(run,c){
  const i=run.fired,dim=run.dim,T=run.points[i];
  campOpenHatch(dim,c,true);
  const base={x:c.cx+.5,y:c.cy-3,z:c.cz+.5};
  let e;try{e=dim.spawnEntity("fpv:nuclear_missile",base);}catch(_){return false;}
  salvoFlights.push({drone:e,target:T,start:base,pos:base,phase:"boost",boostTicks:70,ballisticTick:0,velocity:{x:0,y:1.6,z:0},gravity:0,tick:0,armedAfter:120,nextFlightSoundTick:90,flightSoundPeriod:93,failedMoves:0,duration:0,nuke:true,camp:run.key});
  try{dim.playSound("fpv.rocket_launch",base,{volume:10.0,pitch:0.7});}catch(_){}
  for(let t=0;t<80;t++){
    system.runTimeout(()=>{try{
      const y=base.y+1.6*t;
      dim.spawnParticle("fpv:launcher_smoke",{x:base.x,y,z:base.z});
      dim.spawnParticle("minecraft:basic_flame_particle",{x:base.x,y:y-1,z:base.z});
    }catch(_){}},t);
  }
  return true;
}

system.runInterval(()=>{
  for(const f of autoDrones){
    if(!f.realT)continue;
    let p;try{p=f.virtual?f.pos:f.e.location;}catch(_){continue;}
    const hd=Math.hypot(f.T.x-p.x,f.T.z-p.z);
    if(hd<=f.swapDist||f.phase==="dive"){f.T=f.realT;delete f.realT;}
  }
},1);

// a stage is complete when everything has been launched AND every launched drone / rocket is gone (hit, shot down or lost)
function campCompleteStage(run){
  if(campRuns.get(run.key)!==run)return;
  campRuns.delete(run.key);
  const dim=run.dim,db=campLoad(),c=campGet(db,run.key);
  system.runTimeout(()=>campCmd(dim,`tickingarea remove ${run.baseArea}`),400);
  system.runTimeout(()=>campClearAreas(dim,run.key),3000);   // area stays loaded while blasts and fallout finish
  if(!c)return;
  const si=run.stage,last=si>=CAMP_STAGES.length-1;
  c.done[si]=true;c.launched=0;
  if(last){c.status="complete";c.stage=CAMP_STAGES.length;}
  else{c.status="idle";c.stage=si+1;}
  campSave(db);
  campCloseHatch(dim,c);campIndicators(dim,c);
  try{world.sendMessage(tr("fpv.camp.stage_done",si+1,CAMP_STAGES.length,tr(CAMP_STAGES[si].name)));}catch(_){}
  if(last){try{world.sendMessage(tr("fpv.camp.all_done_msg"));}catch(_){}}
  try{dim.playSound("random.levelup",{x:c.cx,y:c.cy,z:c.cz},{volume:3.0,pitch:last?0.8:1.0});}catch(_){}
}
system.runInterval(()=>{
  for(const [key,run] of [...campRuns]){
    if(!run.doneLaunching)continue;
    const alive=autoDrones.some(f=>f.camp===key)||salvoFlights.some(f=>f.camp===key);
    if(alive&&system.currentTick-run.doneAt<CAMP_TIMEOUT_TICKS)continue;
    campCompleteStage(run);
  }
},20);

// a run cut off by a world reload goes back to "idle" (progress is kept, the rest can be launched again)
system.runTimeout(()=>{
  try{
    const db=campLoad();let changed=false;
    for(const [k,c] of Object.entries(db)){
      if(c&&c.status==="running"&&!campRuns.has(k)){
        c.status="idle";changed=true;
        const d=campDim(c);if(d)campCloseHatch(d,c);
      }
    }
    if(changed)campSave(db);
  }catch(_){}
},120);

// ---------- interaction hooks (same two-path scheme as the silo, own component id) ----------
function campClick(p,dim,loc,t){
  try{
    const now=system.currentTick,last=campUseTick.get(p.id)??-100;
    if(now-last<10)return;
    campUseTick.set(p.id,now);
    system.run(()=>{
      try{if(t===CAMP_CTOR)buildCamp(p,dim,loc);else campPanel(p,dim,loc);}
      catch(err){try{p.sendMessage(tr("fpv.camp.error",String(err)));}catch(_){}}
    });
  }catch(_){}
}
try{
  system.beforeEvents.startup.subscribe(ev=>{
    try{
      ev.blockComponentRegistry.registerCustomComponent("fpv:camp_interact",{
        onPlayerInteract:e=>{
          const b=e.block,p=e.player;if(!b||!p)return;
          campClick(p,b.dimension,{x:b.location.x,y:b.location.y,z:b.location.z},b.typeId);
        }
      });
    }catch(_){}
  });
}catch(_){}
try{
  world.afterEvents.playerInteractWithBlock.subscribe(ev=>{
    const t=ev.block?.typeId;
    if(t!==CAMP_CTOR&&t!==CAMP_PANEL)return;
    campClick(ev.player,ev.block.dimension,{x:ev.block.location.x,y:ev.block.location.y,z:ev.block.location.z},t);
  });
}catch(_){}
// breaking the panel dismantles the installation state and drops whatever was loaded
try{
  world.afterEvents.playerBreakBlock.subscribe(ev=>{
    if(ev.brokenBlockPermutation?.type?.id!==CAMP_PANEL)return;
    const l=ev.block.location,key=campKey(ev.dimension.id,l.x,l.y,l.z);
    if(campRuns.has(key))campAbort(campRuns.get(key),"fpv.camp.aborted");
    const db=campLoad(),c=campGet(db,key);if(!c)return;
    c.loaded.forEach((n,i)=>{if(n>0)campReturnItems(ev.dimension,{x:l.x+.5,y:l.y+.5,z:l.z+.5},CAMP_STAGES[i].item,n);});
    delete db[key];campSave(db);
  });
}catch(_){}


// ===================================================================
// DEFENCE: silent-sky fix, Skyguard-M12 battery, EMP field, glass dome, interceptors
// Own ids (fpv:aa_*, fpv:air_defense_m12, fpv:emp_*, fpv:dome_*, fpv:interceptor), own save keys.
// Re-uses the old air-defence missile (fpv:air_defense_missile + pvoFlights loop), neutralizePvoThreat,
// autoDrones / salvoFlights. Old Skyguard-M4 is untouched.
// ===================================================================

// ---------- SILENT SKY: engine sounds of dead drones kept playing for a minute or more ----------
// Auto drones play a long positional clip (Shahed engine = 61 s) that does not follow the drone and
// cannot be cut per drone. Once NO drone (auto or piloted) uses a sound any more, stop it for everyone.
const defSoundsSeen=new Set();
function defStopSound(name){
  for(const p of world.getAllPlayers()){
    try{p.stopSound(name);}catch(_){}
    safeCommand(p,`stopsound @s ${name}`);
  }
}
system.runInterval(()=>{
  const active=new Set();
  for(const f of autoDrones){
    const c=f.cfg;if(!c)continue;
    for(const n of [c.motorSound,c.startSound])if(n){active.add(n);defSoundsSeen.add(n);}
  }
  try{for(const s of sessions.values()){const c=s.cfg;if(!c)continue;for(const n of [c.motorSound,c.startSound])if(n)active.add(n);}}catch(_){}
  for(const name of [...defSoundsSeen]){
    if(active.has(name))continue;
    defStopSound(name);defSoundsSeen.delete(name);
  }
},5);

// ---------- SKYGUARD-M12 (3x the old M4: range 300, a shot every 20 ticks, 40 missiles, 97% hit) ----------
const AA2="fpv:air_defense_m12",AA_BATTERY="fpv:aa_battery";
const AA2_MAX_AMMO=40,AA2_START_AMMO=40,AA2_RANGE=300,AA2_MIN_RANGE=12,AA2_SHOT_DELAY=20,AA2_HIT=.97,AA2_LOS_EVERY=8,AA2_BATTERY_SIZE=5;
const AA2_TYPES=["fpv:shahed","fpv:shahed_black","fpv:launcher_rocket","fpv:drone"];   // nuclear missiles can only be stopped by the EMP field
const aa2States=new Map(),aa2Claims=new Map(),aa2UseTick=new Map();
function aa2Ammo(e){try{for(let n=0;n<=AA2_MAX_AMMO;n++)if(e.hasTag(`fpv_aa2_ammo_${n}`))return n;setAa2Ammo(e,AA2_START_AMMO);return AA2_START_AMMO;}catch(_){return 0;}}
function setAa2Ammo(e,n){
  n=Math.max(0,Math.min(AA2_MAX_AMMO,n));
  try{for(let i=0;i<=AA2_MAX_AMMO;i++)e.removeTag(`fpv_aa2_ammo_${i}`);e.addTag(`fpv_aa2_ammo_${n}`);e.nameTag=`§6§lSKYGUARD-M12 §7[${n}/${AA2_MAX_AMMO}]`;}catch(_){}
  return n;
}
function aa2LineOfSight(aa,target){
  const a={x:aa.location.x,y:aa.location.y+2.1,z:aa.location.z},b={x:target.location.x,y:target.location.y+.5,z:target.location.z};
  const dx=b.x-a.x,dy=b.y-a.y,dz=b.z-a.z,d=Math.sqrt(dx*dx+dy*dy+dz*dz),steps=Math.max(1,Math.ceil(d/1.0));
  for(let i=1;i<steps-1;i++){
    const t=i/steps;
    try{if(!pvoPassable(aa.dimension.getBlock({x:Math.floor(a.x+dx*t),y:Math.floor(a.y+dy*t),z:Math.floor(a.z+dz*t)})))return false;}catch(_){}
  }
  return true;
}
function aa2Release(aa,targetId){if(targetId&&aa2Claims.get(targetId)===aa.id)aa2Claims.delete(targetId);}
function aa2Claimed(aa,target){
  const o=aa2Claims.get(target.id);if(!o||o===aa.id)return false;
  const owner=world.getEntity(o);if(!owner?.isValid){aa2Claims.delete(target.id);return false;}
  return true;
}
function aa2FindThreat(aa){
  const cands=[];
  for(const t of AA2_TYPES){
    let list=[];try{list=aa.dimension.getEntities({type:t,location:aa.location,maxDistance:AA2_RANGE});}catch(_){}
    for(const e of list){
      if(!e.isValid||aa2Claimed(aa,e))continue;
      const d=pvoDistance(aa.location,e.location);
      if(d<AA2_MIN_RANGE||d>AA2_RANGE)continue;
      cands.push({e,d});
    }
  }
  cands.sort((p,q)=>p.d-q.d);
  for(let i=0;i<Math.min(6,cands.length);i++)if(aa2LineOfSight(aa,cands[i].e))return cands[i].e;
  return undefined;
}
// M12 missiles have their own homing loop with a proximity fuse (the old M4 loop only explodes within 2 blocks at tick
// boundaries, so fast missiles often fly past): faster missile (6 blocks/tick) and a fuse that checks the whole step.
const AA2_MISSILE_SPEED=6,AA2_FUSE=5;
const aa2Flights=[];
const aa2Pending=id=>aa2Flights.some(f=>f.targetId===id&&f.hit);   // one homing missile per target at a time
function aa2SegDist(p,a,b){
  const abx=b.x-a.x,aby=b.y-a.y,abz=b.z-a.z,l2=abx*abx+aby*aby+abz*abz;
  let t=l2?((p.x-a.x)*abx+(p.y-a.y)*aby+(p.z-a.z)*abz)/l2:0;t=Math.max(0,Math.min(1,t));
  return pvoDistance(p,{x:a.x+abx*t,y:a.y+aby*t,z:a.z+abz*t});
}
function aa2Explode(i,loc,target){
  const f=aa2Flights[i];if(!f)return;
  const dim=f.e?.dimension;aa2Flights.splice(i,1);
  if(target?.isValid)neutralizePvoThreat(target);
  if(dim)pvoImpactFx(dim,loc);
  try{if(f.e?.isValid)f.e.remove();}catch(_){}
}
function launchAa2Missile(aa,target){
  if(!target?.isValid)return;
  const start={x:aa.location.x,y:aa.location.y+2.2,z:aa.location.z},hit=Math.random()<AA2_HIT;
  const miss={x:target.location.x+(Math.random()-.5)*30,y:target.location.y+(Math.random()-.5)*12,z:target.location.z+(Math.random()-.5)*30};
  try{
    const e=aa.dimension.spawnEntity(PVO_MISSILE,start);
    aa2Flights.push({e,targetId:target.id,hit,point:miss,velocity:{x:0,y:1.2,z:0},age:0});
    try{aa.dimension.playSound("fpv.rocket_launch",start,{volume:.9,pitch:1.35});}catch(_){}
    try{aa.dimension.spawnParticle("fpv:launcher_smoke",start);}catch(_){}
  }catch(_){}
}
system.runInterval(()=>{
  for(let i=aa2Flights.length-1;i>=0;i--){
    const f=aa2Flights[i];
    if(!f.e?.isValid){aa2Flights.splice(i,1);continue;}
    f.age++;
    const target=f.targetId?world.getEntity(f.targetId):undefined,from={...f.e.location};
    let aim=f.point;
    if(f.hit&&target?.isValid){
      const v=pvoThreatVelocity(target),lead=Math.min(6,pvoDistance(from,target.location)/AA2_MISSILE_SPEED);
      aim={x:target.location.x+v.x*lead,y:target.location.y+v.y*lead,z:target.location.z+v.z*lead};
    }
    const dx=aim.x-from.x,dy=aim.y-from.y,dz=aim.z-from.z,d=Math.sqrt(dx*dx+dy*dy+dz*dz)||1,sp=AA2_MISSILE_SPEED;
    f.velocity={x:f.velocity.x*.4+dx/d*sp*.6,y:f.velocity.y*.4+dy/d*sp*.6,z:f.velocity.z*.4+dz/d*sp*.6};
    const next={x:from.x+f.velocity.x,y:from.y+f.velocity.y,z:from.z+f.velocity.z};
    const blockHit=rocketBlockImpact(f.e.dimension,from,next);
    if(blockHit){aa2Explode(i,blockHit);continue;}
    if(f.hit&&target?.isValid&&aa2SegDist(target.location,from,next)<=AA2_FUSE){aa2Explode(i,next,target);continue;}   // proximity fuse
    if((!f.hit&&d<=1.5)||f.age>200){aa2Explode(i,next);continue;}
    try{f.e.teleport(next,{dimension:f.e.dimension,facingLocation:{x:next.x+f.velocity.x,y:next.y+f.velocity.y,z:next.z+f.velocity.z}});}catch(_){aa2Explode(i,from);}
  }
},1);
function updateAa2(aa){
  const now=system.currentTick;
  let st=aa2States.get(aa.id);if(!st){st={targetId:undefined,nextShot:0,los:0};aa2States.set(aa.id,st);}
  if(aa2Ammo(aa)<1){aa2Release(aa,st.targetId);st.targetId=undefined;return;}
  let target=st.targetId?world.getEntity(st.targetId):undefined;
  let bad=!target?.isValid||!AA2_TYPES.includes(target.typeId);
  if(!bad){
    const d=pvoDistance(aa.location,target.location);
    if(d<AA2_MIN_RANGE||d>AA2_RANGE)bad=true;
    else if(now>=st.los){st.los=now+AA2_LOS_EVERY;if(!aa2LineOfSight(aa,target))bad=true;}
  }
  if(bad){
    aa2Release(aa,st.targetId);
    target=aa2FindThreat(aa);st.targetId=target?.id;st.los=now+AA2_LOS_EVERY;
    if(target)aa2Claims.set(target.id,aa.id);
  }
  if(!target)return;
  if(now>=st.nextShot&&!aa2Pending(target.id)){
    setAa2Ammo(aa,aa2Ammo(aa)-1);launchAa2Missile(aa,target);st.nextShot=now+AA2_SHOT_DELAY;
  }
}
system.runInterval(()=>{
  for(const dimName of ["overworld","nether","the_end"]){
    let dim;try{dim=world.getDimension(dimName);}catch(_){continue;}
    let units=[];try{units=dim.getEntities({type:AA2});}catch(_){}
    for(const aa of units)if(aa.isValid)updateAa2(aa);
  }
},2);
// reload / unload through the interface (same missile item as the old Skyguard)
async function aa2Interface(player,aa){
  if(!aa?.isValid)return;
  try{
    const f=new ActionFormData().title("Skyguard-M12").body(tr("fpv.def.aa_body",aa2Ammo(aa),AA2_MAX_AMMO,AA2_RANGE)).button(tr("fpv.pvo.btn_load")).button(tr("fpv.pvo.btn_unload"));
    const r=await showForm(f,player);
    if(r.canceled)return;
    if(r.selection===0){
      const need=AA2_MAX_AMMO-aa2Ammo(aa);
      if(need<1){player.sendMessage(tr("fpv.def.aa_full"));return;}
      const taken=removePlayerPvoMissiles(player,need);
      if(taken<1){player.sendMessage(tr("fpv.def.aa_no_ammo"));return;}
      const n=setAa2Ammo(aa,aa2Ammo(aa)+taken);
      try{aa.dimension.playSound("random.click",aa.location,{volume:1.0,pitch:1.0});}catch(_){}
      player.sendMessage(tr("fpv.def.aa_loaded",taken,n,AA2_MAX_AMMO));
    }else if(r.selection===1){
      const n=aa2Ammo(aa);if(n<1)return;
      returnPvoMissiles(player,n);setAa2Ammo(aa,0);
      player.sendMessage(tr("fpv.def.aa_unloaded",n));
    }
  }catch(_){}
}
try{
  world.afterEvents.playerInteractWithEntity.subscribe(ev=>{
    if(ev.target?.typeId!==AA2)return;
    const now=system.currentTick,last=aa2UseTick.get(ev.player.id)??-100;
    if(now-last<10)return;aa2UseTick.set(ev.player.id,now);
    system.run(()=>aa2Interface(ev.player,ev.target));
  });
}catch(_){}
// the battery block: tap it and it turns into 5 Skyguard-M12 units around the spot
function aaBatteryDeploy(player,dim,loc){
  let placed=0;
  for(let k=0;k<AA2_BATTERY_SIZE;k++){
    const a=-Math.PI/2+k*2*Math.PI/AA2_BATTERY_SIZE,x=loc.x+.5+Math.cos(a)*6,z=loc.z+.5+Math.sin(a)*6;
    let y=loc.y;
    try{const t=dim.getTopmostBlock({x:Math.floor(x),z:Math.floor(z)});if(t&&Math.abs(t.location.y+1-loc.y)<=12)y=t.location.y+1;}catch(_){}
    try{
      const e=dim.spawnEntity(AA2,{x,y,z});
      try{e.setRotation({x:0,y:a*180/Math.PI+90});}catch(_){}
      setAa2Ammo(e,AA2_START_AMMO);placed++;
    }catch(_){}
  }
  if(placed<1){player.sendMessage(tr("fpv.camp.error","no space"));return;}
  campCmd(dim,`setblock ${loc.x} ${loc.y} ${loc.z} air`);
  try{dim.playSound("random.anvil_land",{x:loc.x,y:loc.y,z:loc.z},{volume:1.5,pitch:.8});}catch(_){}
  player.sendMessage(tr("fpv.def.aa_deployed",placed,AA2_START_AMMO));
}

// ---------- EMP FIELD: 15 s window, everything that flies into the radius is destroyed ----------
const EMP_GEN="fpv:emp_generator",EMP_RADIUS=120,EMP_DURATION=300,EMP_COOLDOWN=900;
const EMP_TARGETS=[...AA2_TYPES,"fpv:nuclear_missile"];
const empStates=new Map();
function empSweep(s){
  let killed=0;
  for(const t of EMP_TARGETS){
    let list=[];try{list=s.dim.getEntities({type:t,location:s.center,maxDistance:EMP_RADIUS});}catch(_){}
    for(const e of list){
      if(!e.isValid)continue;
      const loc={...e.location};
      neutralizePvoThreat(e);killed++;
      try{s.dim.spawnParticle("minecraft:electric_spark_particle",loc);}catch(_){}
      try{s.dim.playSound("random.fizz",loc,{volume:1.5,pitch:.7});}catch(_){}
    }
  }
  for(let i=autoDrones.length-1;i>=0;i--){   // drones flying "off-screen" have no entity, take them out by position
    const f=autoDrones[i];
    if(!f.virtual||f.dim?.id!==s.dim.id||!f.pos)continue;
    if(pvoDistance(f.pos,s.center)<=EMP_RADIUS){markDrone(f,"lost");autoDrones.splice(i,1);killed++;}
  }
  s.killed+=killed;
}
system.runInterval(()=>{
  const now=system.currentTick;
  for(const [key,s] of [...empStates]){
    if(s.active){
      if(now>=s.until){
        s.active=false;s.coolUntil=now+EMP_COOLDOWN;
        siloNear(s.dim,s.center,200,p=>{try{p.sendMessage(tr("fpv.def.emp_off",Math.ceil(EMP_COOLDOWN/20)));if(s.killed)p.sendMessage(tr("fpv.def.emp_kill",s.killed));}catch(_){}});
      }else{
        empSweep(s);
        if(now%20===0)siloNear(s.dim,s.center,150,p=>{try{p.onScreenDisplay.setActionBar(tr("fpv.def.emp_timer",Math.ceil((s.until-now)/20)));}catch(_){}});
        if(now%10===0){try{s.dim.spawnParticle("minecraft:electric_spark_particle",{x:s.center.x,y:s.center.y+1.5,z:s.center.z});}catch(_){}}
      }
    }
    if(!s.active&&now>=s.coolUntil)empStates.delete(key);
  }
},2);
async function empPanel(player,dim,loc){
  const key=campKey(dim.id,loc.x,loc.y,loc.z),s=empStates.get(key),now=system.currentTick;
  let body;
  if(s?.active)body=tr("fpv.def.emp_body_active",Math.ceil((s.until-now)/20));
  else if(s&&now<s.coolUntil)body=tr("fpv.def.emp_body_cool",Math.ceil((s.coolUntil-now)/20));
  else body=tr("fpv.def.emp_body_ready",EMP_RADIUS,Math.ceil(EMP_DURATION/20));
  try{
    const f=new ActionFormData().title(tr("fpv.def.emp_title")).body(body).button(tr("fpv.def.emp_btn_on")).button(tr("fpv.common.close"));
    const r=await showForm(f,player);
    if(r.canceled||r.selection!==0)return;
    const cur=empStates.get(key);
    if(cur&&(cur.active||system.currentTick<cur.coolUntil)){player.sendMessage(tr("fpv.def.emp_wait"));return;}
    const t=system.currentTick;
    empStates.set(key,{dim,center:{x:loc.x+.5,y:loc.y+.5,z:loc.z+.5},active:true,until:t+EMP_DURATION,coolUntil:t+EMP_DURATION+EMP_COOLDOWN,killed:0});
    try{dim.playSound("beacon.activate",{x:loc.x,y:loc.y,z:loc.z},{volume:3.0,pitch:1.2});}catch(_){}
    siloNear(dim,{x:loc.x,y:loc.y,z:loc.z},200,p=>{try{p.sendMessage(tr("fpv.def.emp_on",Math.ceil(EMP_DURATION/20),EMP_RADIUS));}catch(_){}});
  }catch(_){}
}

// ---------- GLASS DOME: radius 70, built column by column, stands 20 s, then collapses ----------
const DOME_GEN="fpv:dome_generator",DOME_BLOCK="fpv:dome_glass";
const DOME_RADIUS=70,DOME_LIFETIME=400,DOME_COOLDOWN=1200,DOME_PER_TICK=300;
const domeStates=new Map();
let domeColumnCache;
function domeColumns(){
  if(domeColumnCache)return domeColumnCache;
  const R=DOME_RADIUS,R1=R-2,cols=[];          // wall 2 blocks thick: 1 block is not face-connected on the steep part
  for(let dx=-R;dx<=R;dx++)for(let dz=-R;dz<=R;dz++){
    const r2=dx*dx+dz*dz;if(r2>R*R)continue;
    const hi=Math.floor(Math.sqrt(R*R-r2)),lo=r2>=R1*R1?0:Math.floor(Math.sqrt(R1*R1-r2));
    cols.push({dx,dz,lo,hi,r2});
  }
  cols.sort((a,b)=>b.r2-a.r2);          // edge first -> the dome closes towards the top
  return domeColumnCache=cols;
}
function domePersist(){
  const list=[];
  for(const s of domeStates.values())if(s.phase!=="cool")list.push({d:s.dim.id,x:s.cx,y:s.cy,z:s.cz});
  try{world.setDynamicProperty("fpv_domes",JSON.stringify(list));}catch(_){}
}
function domeBegin(dim,cx,cy,cz,phase){
  const key=campKey(dim.id,cx,cy,cz),name=`fpv_dome_${Math.floor(Math.random()*1e6)}`;
  campCmd(dim,`tickingarea add ${cx-DOME_RADIUS} ${cy} ${cz-DOME_RADIUS} ${cx+DOME_RADIUS} ${cy} ${cz+DOME_RADIUS} ${name}`);
  const s={key,dim,cx,cy,cz,phase,idx:0,until:0,coolUntil:0,area:name};
  domeStates.set(key,s);domePersist();return s;
}
function domeStep(s,place){
  const cols=domeColumns();let maxY=320;try{maxY=s.dim.heightRange.max;}catch(_){}
  let n=0;
  while(s.idx<cols.length&&n<DOME_PER_TICK){
    const c=place?cols[s.idx]:cols[cols.length-1-s.idx];s.idx++;n++;
    const y1=s.cy+c.lo,y2=Math.min(maxY-1,s.cy+c.hi);if(y1>y2)continue;
    const x=s.cx+c.dx,z=s.cz+c.dz;
    campCmd(s.dim,place?`fill ${x} ${y1} ${z} ${x} ${y2} ${z} ${DOME_BLOCK} replace air`:`fill ${x} ${y1} ${z} ${x} ${y2} ${z} air replace ${DOME_BLOCK}`);
  }
  return s.idx>=cols.length;
}
system.runInterval(()=>{
  const now=system.currentTick;
  for(const [key,s] of [...domeStates]){
    const center={x:s.cx+.5,y:s.cy,z:s.cz+.5};
    if(s.phase==="build"){
      if(domeStep(s,true)){
        s.phase="up";s.until=now+DOME_LIFETIME;
        siloNear(s.dim,center,150,p=>{try{p.sendMessage(tr("fpv.def.dome_ready",Math.ceil(DOME_LIFETIME/20)));}catch(_){}});
      }
    }else if(s.phase==="up"){
      if(now%20===0)siloNear(s.dim,center,120,p=>{try{p.onScreenDisplay.setActionBar(tr("fpv.def.dome_timer",Math.max(0,Math.ceil((s.until-now)/20))));}catch(_){}});
      if(now>=s.until){s.phase="remove";s.idx=0;}
    }else if(s.phase==="remove"){
      if(domeStep(s,false)){
        s.phase="cool";s.coolUntil=now+DOME_COOLDOWN;
        campCmd(s.dim,`tickingarea remove ${s.area}`);domePersist();
        try{s.dim.playSound("random.glass",center,{volume:3.0,pitch:.7});}catch(_){}
        siloNear(s.dim,center,150,p=>{try{p.sendMessage(tr("fpv.def.dome_off",Math.ceil(DOME_COOLDOWN/20)));}catch(_){}});
      }
    }else if(s.phase==="cool"&&now>=s.coolUntil)domeStates.delete(key);
  }
},1);
// a dome left standing by a world reload / crash is taken down again
system.runTimeout(()=>{
  try{
    const list=JSON.parse(world.getDynamicProperty("fpv_domes")||"[]");
    for(const e of list){
      let dim;try{dim=world.getDimension(String(e.d).replace("minecraft:",""));}catch(_){continue;}
      if(!domeStates.has(campKey(dim.id,e.x,e.y,e.z)))domeBegin(dim,e.x,e.y,e.z,"remove");
    }
  }catch(_){}
},140);
async function domePanel(player,dim,loc){
  const key=campKey(dim.id,loc.x,loc.y,loc.z),s=domeStates.get(key),now=system.currentTick;
  let body;
  if(s?.phase==="build")body=tr("fpv.def.dome_body_build");
  else if(s?.phase==="up")body=tr("fpv.def.dome_body_up",Math.max(0,Math.ceil((s.until-now)/20)));
  else if(s?.phase==="remove")body=tr("fpv.def.dome_body_build");
  else if(s&&now<s.coolUntil)body=tr("fpv.def.dome_body_cool",Math.ceil((s.coolUntil-now)/20));
  else body=tr("fpv.def.dome_body_ready",DOME_RADIUS,Math.ceil(DOME_LIFETIME/20));
  try{
    const f=new ActionFormData().title(tr("fpv.def.dome_title")).body(body).button(tr("fpv.def.dome_btn_on")).button(tr("fpv.common.close"));
    const r=await showForm(f,player);
    if(r.canceled||r.selection!==0)return;
    const cur=domeStates.get(key);
    if(cur){player.sendMessage(tr("fpv.def.emp_wait"));return;}
    domeBegin(dim,loc.x,loc.y,loc.z,"build");
    try{dim.playSound("beacon.activate",{x:loc.x,y:loc.y,z:loc.z},{volume:3.0,pitch:.8});}catch(_){}
    siloNear(dim,{x:loc.x,y:loc.y,z:loc.z},150,p=>{try{p.sendMessage(tr("fpv.def.dome_on",DOME_RADIUS,Math.ceil(DOME_LIFETIME/20)));}catch(_){}});
  }catch(_){}
}

// ---------- INTERCEPTORS: every one in reach adds 10% (max 99%) to the chance to turn a drone around ----------
const INTERCEPTOR="fpv:interceptor",INT_RADIUS=200,INT_CHANCE=.10,INT_MAX=.99;
let intList;
function intLoad(){if(intList)return intList;try{intList=JSON.parse(world.getDynamicProperty("fpv_interceptors")||"[]");}catch(_){intList=[];}if(!Array.isArray(intList))intList=[];return intList;}
function intSave(){try{world.setDynamicProperty("fpv_interceptors",JSON.stringify(intLoad()));}catch(_){}}
function intRegister(dimId,loc){
  const l=intLoad();
  if(l.some(e=>e.d===dimId&&e.x===loc.x&&e.y===loc.y&&e.z===loc.z))return;
  l.push({d:dimId,x:loc.x,y:loc.y,z:loc.z});intSave();
}
function intCount(dimId,p){
  let n=0;
  for(const e of intLoad())if(e.d===dimId&&pvoDistance({x:e.x+.5,y:e.y+.5,z:e.z+.5},p)<=INT_RADIUS)n++;
  return n;
}
const intChance=n=>Math.min(INT_MAX,n*INT_CHANCE);
// drop interceptors whose block is gone (broken / blown up)
system.runInterval(()=>{
  const l=intLoad();let changed=false;
  for(let i=l.length-1;i>=0;i--){
    const e=l[i];let dim;try{dim=world.getDimension(String(e.d).replace("minecraft:",""));}catch(_){continue;}
    try{const b=dim.getBlock({x:e.x,y:e.y,z:e.z});if(b&&b.typeId!==INTERCEPTOR){l.splice(i,1);changed=true;}}catch(_){}
  }
  if(changed)intSave();
},100);
// every drone is rolled ONCE, when it first flies into the reach of at least one interceptor
system.runInterval(()=>{
  const l=intLoad();if(!l.length)return;
  for(const f of autoDrones){
    let p;try{p=f.virtual?f.pos:f.e.location;}catch(_){continue;}
    if(!p)continue;
    if(f.origin===undefined)f.origin=(f.tick<=60)?{x:p.x,y:p.y,z:p.z}:null;   // launch place = where we first saw it
    if(f.intDone||f.returning)continue;
    const dimId=f.dim?.id;if(!dimId)continue;
    const n=intCount(dimId,p);if(n<1)continue;
    f.intDone=true;
    if(!f.origin||Math.random()>=intChance(n))continue;
    f.returning=true;delete f.realT;delete f.swapDist;
    f.T={x:f.origin.x,y:f.origin.y,z:f.origin.z};          // the flight loop steers to f.T: send it home
    if(f.phase==="dive")f.phase="cruise";
    try{f.dim.spawnParticle("minecraft:electric_spark_particle",p);}catch(_){}
    try{f.dim.playSound("random.orb",p,{volume:2.0,pitch:.6});}catch(_){}
    siloNear(f.dim,p,250,pl=>{try{pl.sendMessage(tr("fpv.def.int_hit"));}catch(_){}});
  }
},1);
function intInfo(player,dim,loc){
  const n=intCount(dim.id,{x:loc.x+.5,y:loc.y+.5,z:loc.z+.5});
  player.sendMessage(tr("fpv.def.int_info",Math.max(1,n),`${Math.round(intChance(Math.max(1,n))*100)}%`));
}

// ---------- block interaction (same two-path scheme as the silo / bunker) ----------
const DEF_BLOCKS=new Set([AA_BATTERY,EMP_GEN,DOME_GEN,INTERCEPTOR]),defUseTick=new Map();
function defDispatch(p,dim,loc,t){
  if(t===AA_BATTERY)aaBatteryDeploy(p,dim,loc);
  else if(t===EMP_GEN)empPanel(p,dim,loc);
  else if(t===DOME_GEN)domePanel(p,dim,loc);
  else if(t===INTERCEPTOR)intInfo(p,dim,loc);
}
function defClick(p,dim,loc,t){
  try{
    const now=system.currentTick,last=defUseTick.get(p.id)??-100;
    if(now-last<10)return;
    defUseTick.set(p.id,now);
    system.run(()=>{try{defDispatch(p,dim,loc,t);}catch(err){try{p.sendMessage(tr("fpv.camp.error",String(err)));}catch(_){}}});
  }catch(_){}
}
try{
  system.beforeEvents.startup.subscribe(ev=>{
    try{
      ev.blockComponentRegistry.registerCustomComponent("fpv:def_interact",{
        onPlayerInteract:e=>{const b=e.block,p=e.player;if(!b||!p)return;defClick(p,b.dimension,{x:b.location.x,y:b.location.y,z:b.location.z},b.typeId);}
      });
      ev.blockComponentRegistry.registerCustomComponent("fpv:def_place",{
        onPlace:e=>{try{const b=e.block;if(b?.typeId===INTERCEPTOR)intRegister(b.dimension.id,{x:b.location.x,y:b.location.y,z:b.location.z});}catch(_){}}
      });
    }catch(_){}
  });
}catch(_){}
try{
  world.afterEvents.playerInteractWithBlock.subscribe(ev=>{
    const t=ev.block?.typeId;if(!DEF_BLOCKS.has(t))return;
    defClick(ev.player,ev.block.dimension,{x:ev.block.location.x,y:ev.block.location.y,z:ev.block.location.z},t);
  });
}catch(_){}
try{
  world.afterEvents.playerPlaceBlock.subscribe(ev=>{
    if(ev.block?.typeId===INTERCEPTOR)intRegister(ev.dimension.id,{x:ev.block.location.x,y:ev.block.location.y,z:ev.block.location.z});
  });
}catch(_){}

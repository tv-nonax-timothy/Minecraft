const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const signal = { subscribe() {} };
const system = { currentTick: 0, runInterval: () => 1, clearRun() {}, runTimeout() {} };
const properties = new Map(), entities = new Map(), events = [];
const world = {
  getDynamicProperty: (key) => properties.get(key),
  setDynamicProperty(key, value) { if (value === undefined) properties.delete(key); else properties.set(key, value); },
  getEntity: (id) => entities.get(id),
  beforeEvents: { playerInteractWithBlock: signal, playerBreakBlock: signal, itemUse: signal },
  afterEvents: { playerBreakBlock: signal, playerPlaceBlock: signal, entitySpawn: signal, entityLoad: signal, entityDie: signal, playerSpawn: signal }
};
let carpenters = [];
let registeredChests = false;
let chestConsumptionCalls = 0;
let chestAccess = { target: { x: 12.5, y: 1, z: 0.5 }, distance: 1 };
const service = {
  loadedCarpenters: () => carpenters,
  isSafeCarpenterFloor: (id) => id === "minecraft:stone",
  suspendCarpenter: (id) => events.push(`suspend:${id}`),
  reconcileFollow: () => events.push("reconcile"),
  credit: () => { events.push("credit"); return 1; }
};
const chestService = {
  hasRegisteredChests: () => registeredChests,
  nearestAccessPoint: () => chestAccess,
  planMaterials: (dimension, requirements) => ({
    ok: true, shortages: new Map(), emeraldAvailable: 0, emeraldNeeded: 0,
    plan: new Map(requirements)
  }),
  prepareMaterials: () => true,
  countMaterial: (dimension, typeId) => typeId ? 64 : 0,
  consumeMaterials: () => { chestConsumptionCalls++; return true; }
};
const warnings = [];
const context = vm.createContext({
  world, system, console: { warn: (s) => warnings.push(s) },
  BlockPermutation: { resolve: (id) => ({ id }) }, ItemStack: class {},
  createWorkbenchService: () => service, createArchitectChestService: () => chestService,
  BLUEPRINTS: {}, validateBlueprint() {}, StructureSaveMode: {},
  quarterTurnsFromFacing() {}, rotateBlueprint() {}, placeOriginAhead() {}
});
const source = fs.readFileSync(path.join(__dirname, "../behavior_pack/Nonax_Architect_Pack/scripts/main.js"), "utf8")
  .replace(/^import .*;\r?\n/gm, "");
vm.runInContext(`${source}\nthis.api = { jobs, tickJobs, initializeCarpenters, stepCarpenterMoves, finishJob, carpenterGroundSafe, scaffoldTargetSafe, removeTemporaries, retryPendingTemporaries, forgetChangedTemporary, beginMaterialFetch, stepMaterialFetch, removeCarpenterDestination };`, context);
const { jobs, tickJobs, initializeCarpenters, stepCarpenterMoves, finishJob, carpenterGroundSafe, scaffoldTargetSafe, removeTemporaries, retryPendingTemporaries, forgetChangedTemporary, beginMaterialFetch, stepMaterialFetch, removeCarpenterDestination } = context.api;

let markerId = 0;
function dimension(surface = 0) {
  const cells = new Map();
  const dim = {
    id: "minecraft:overworld", heightRange: { min: -64, max: 319 },
    getBlock(pos) {
      if (pos.y < this.heightRange.min || pos.y >= this.heightRange.max) {
        throw new Error(`LocationOutOfWorldBoundariesError: ${pos.y}`);
      }
      const key = `${pos.x},${pos.y},${pos.z}`;
      if (!cells.has(key)) cells.set(key, {
        typeId: pos.y <= surface ? "minecraft:stone" : "minecraft:air",
        get isAir() { return this.typeId === "minecraft:air"; }, get isLiquid() { return false; },
        setPermutation(p) {
          this.typeId = p.id;
          events.push(`block:${key}:${p.id}:${system.currentTick}`);
        }
      });
      return cells.get(key);
    },
    spawnEntity(typeId, target) {
      const id = `marker-${++markerId}`;
      const marker = { id, typeId, target, isValid: true, remove() { this.isValid = false; entities.delete(id); } };
      entities.set(id, marker);
      events.push(`marker:${id}:${target.x},${target.y},${target.z}`);
      return marker;
    },
    playSound() {}, spawnParticle() {}
  };
  return dim;
}

function actor(id, dim, rank = 1) {
  const props = new Map([["nonax:rank", rank]]);
  const value = {
    id, isValid: true, isOnGround: true, dimension: dim, location: { x: 8.5, y: 1, z: 0.5 }, nameTag: id,
    getDynamicProperty: (key) => props.get(key),
    setDynamicProperty(key, v) { if (v === undefined) props.delete(key); else props.set(key, v); },
    triggerEvent(event) { events.push(`${id}:${event}:${system.currentTick}`); },
    teleport(pos) { this.location = { ...pos }; events.push(`${id}:teleport:${system.currentTick}`); }
  };
  entities.set(id, value);
  return value;
}

function makeJob(dim, workers, rank = 1, height = 6) {
  const architect = actor(`architect-${jobs.size}`, dim, rank);
  const playerProperties = new Map();
  const player = {
    id: `player-${jobs.size}`,
    isValid: true,
    mode: "Survival",
    messages: [],
    sendMessage(m) { this.messages.push(m); },
    getGameMode() { return this.mode; },
    getDynamicProperty: (key) => playerProperties.get(key),
    setDynamicProperty(key, value) {
      if (value === undefined) playerProperties.delete(key);
      else playerProperties.set(key, value);
    }
  };
  return {
    player, architect, dimension: dim, anchor: { ...architect.location }, phase: "build",
    origin: { x: 0, y: 1, z: 0 }, bp: { size: { x: 3, y: height, z: 3 } },
    queue: [], index: 0, nextTick: 0, temp: [],
    workers
  };
}

function tick(autoMove = true) {
  system.currentTick++;
  tickJobs();
  if (autoMove) {
    for (const job of jobs.values()) {
      if (job.carpenterDestination?.isValid) {
        const worker = job.carpenters[job.carpenterMoves.index];
        worker.location = { ...job.carpenterDestination.target };
      }
    }
  }
}

function reset() { jobs.clear(); properties.clear(); entities.clear(); events.length = 0; warnings.length = 0; system.currentTick = 0; registeredChests = false; chestConsumptionCalls = 0; }

function damagedScaffoldJob(workerCount = 1) {
  const dim = dimension(), workers = Array.from({ length: workerCount }, (_, i) => actor(`damaged-${i}`, dim));
  const job = makeJob(dim, workers, workerCount === 1 ? 2 : 3);
  job.bp.size.x = 40;
  for (const x of [-2, 41]) for (let layer = 0; layer < 4; layer++) job.temp.push({
    id: "minecraft:scaffolding", pos: { x, y: 1 + layer, z: -2 }, layer
  });
  job.queue = Array.from({ length: 240 }, (_, i) =>
    ({ pos: { x: i % 40, y: 1 + Math.floor(i / 40), z: 0 }, id: "minecraft:planks" }));
  carpenters = workers;
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  return { dim, workers, job };
}

{
  reset();
  const dim = dimension(), worker = actor("fetcher", dim), job = makeJob(dim, [worker], 2);
  carpenters = [worker];
  job.queue = [
    { pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" },
    { pos: { x: 1, y: 1, z: 0 }, id: "minecraft:planks" }
  ];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  while (job.phase !== "build") tick();
  job.player.mode = "Creative";
  registeredChests = true;
  job.carpenterMoves = undefined;
  worker.location = { ...job.carpenterGround[0] };
  worker.isOnGround = true;
  job.index = 1;
  system.currentTick = job.materialFetchNextTick;
  beginMaterialFetch(job);
  assert(job.materialFetch);
  assert.equal(job.carpenterMoves, undefined);
  assert(events.some((entry) => entry.includes("fetcher:nonax:start_carpenter_travel")));
  worker.location = { ...job.materialFetch.target };
  worker.isOnGround = true;
  stepMaterialFetch(job);
  assert.equal(job.materialFetch.phase, "returning");
  assert(events.some((entry) => entry.includes("fetcher:nonax:carry_material")));
  assert(job.player.messages.some((message) => message.rawtext?.some((part) =>
    part.translate === "nonax.architect.conversation.fetch_command_1")));
  assert(job.player.messages.some((message) => message.rawtext?.some((part) =>
    part.translate === "nonax.architect.conversation.fetch_ack_1")));
  assert.equal(job.carriedMaterials.get("minecraft:planks"), 1);
  assert.equal(chestConsumptionCalls, 0);
  worker.location = { ...job.materialFetch.returnTarget };
  stepMaterialFetch(job);
  assert.equal(job.materialFetch, undefined);
  assert(events.some((entry) => entry.includes("fetcher:nonax:start_carpenter_work")));
  assert(job.player.messages.some((message) => message.rawtext?.some((part) =>
    part.translate === "nonax.architect.conversation.fetch_command_1")));
  assert(job.player.messages.some((message) => message.rawtext?.some((part) =>
    part.translate === "nonax.architect.conversation.fetch_ack_1")));
}

{
  reset();
  const dim = dimension(), worker = actor("scaffold-fetcher", dim), job = makeJob(dim, [worker], 2);
  carpenters = [worker];
  job.queue = [
    { pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" },
    { pos: { x: 1, y: 1, z: 0 }, id: "minecraft:planks" }
  ];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  while (job.phase !== "build") tick();
  registeredChests = true;
  job.carpenterMoves = undefined;
  job.carpenterDestination = undefined;
  properties.delete("nonax:carpenter_marker");
  worker.location = { x: job.carpenterGround[0].x, y: job.carpenterGround[0].y + 3, z: job.carpenterGround[0].z };
  job.index = 1;
  system.currentTick = job.materialFetchNextTick;
  beginMaterialFetch(job);
  assert.equal(job.materialFetch?.phase, "descending");
  assert.equal(job.materialFetch?.descended, true);
  assert.notDeepEqual(worker.location, { ...job.carpenterGround[0] });
  assert.equal(events.some((entry) => entry.includes("scaffold-fetcher:teleport")), false);
  worker.location = { ...job.materialFetch.target };
  worker.isOnGround = true;
  stepMaterialFetch(job);
  assert.equal(job.materialFetch.phase, "to_chest");
  assert.notDeepEqual(job.materialFetch.target, job.materialFetch.returnTarget);
}

{
  reset();
  const dim = dimension(), worker = actor("fetch-after-stale", dim), job = makeJob(dim, [worker]);
  carpenters = [worker];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  while (job.phase !== "build") tick();
  registeredChests = true;
  job.carpenterMoves = undefined;
  job.carpenterDestination = undefined;
  properties.set("nonax:carpenter_marker", "already-despawned-marker");
  job.index = 1;
  system.currentTick = job.materialFetchNextTick;
  beginMaterialFetch(job);
  assert(job.materialFetch);
  assert.equal(properties.get("nonax:carpenter_marker"), job.materialFetch.marker.id);
  assert(warnings.some((message) =>
    message.includes("stale carpenter destination reservation cleared")));
}

{
  reset();
  const dim = dimension(), worker = actor("invalid-marker", dim), job = makeJob(dim, [worker], 2);
  carpenters = [worker];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  const marker = { id: "invalid", isValid: false };
  job.carpenterDestination = marker;
  removeCarpenterDestination(job);
  assert.equal(job.carpenterDestination, undefined);
  assert(jobs.has(job.player.id));
}

{
  reset();
  const dim = dimension(), workers = [actor("chunk-a", dim), actor("chunk-b", dim)];
  const job = makeJob(dim, workers, 3);
  carpenters = workers;
  job.temp = [{ id: "minecraft:scaffolding", pos: { x: -2, y: 1, z: -2 }, layer: 0 }];
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  const target = { ...job.carpenterMoves.targets[0] };
  const getBlock = dim.getBlock.bind(dim);
  dim.getBlock = (pos) =>
    pos.x === Math.floor(target.x) && pos.y === target.y ? undefined : getBlock(pos);
  tick(false);
  assert.equal(job.phase, "paused");
  assert(jobs.has(job.player.id));
  assert(job.player.messages.includes("施主が不在になったので、建築を中断します。"));
  assert(!warnings.some((warning) => warning.includes("大工の移動先が安全ではありません")));
  dim.getBlock = getBlock;
  system.currentTick = job.pauseRetryTick;
  tick(false);
  assert.equal(job.phase, "build");
  assert(job.player.messages.includes("建築を再開します"));
}

for (const state of ["moving", "working"]) {
  reset();
  const { dim, workers, job } = damagedScaffoldJob();
  for (let i = 0; i < 1000; i++) {
    tick(state !== "moving" || !job.carpenterDestination || job.carpenterDestination.target.y === 1);
    if (state === "moving" && job.carpenterDestination?.target.y > 1) break;
    if (state === "working" && !job.carpenterMoves && job.carpenterPositions[0]?.y > 1) break;
  }
  const position = state === "moving" ? job.carpenterDestination.target : job.carpenterPositions[0];
  assert(position?.y > 1, `expected scaffold ${state}`);
  const broken = { x: Math.floor(position.x), y: 1, z: Math.floor(position.z) };
  dim.getBlock(broken).typeId = "minecraft:air";
  forgetChangedTemporary({ block: { location: broken }, dimension: dim });
  const before = job.index;
  tick();
  tick();
  assert(warnings.some((line) => line.includes("carpenter fallback to ground")));
  assert.deepEqual(workers[0].location, { ...job.carpenterGround[0] });
  assert(job.carpenterGroundOnly.has(0));
  for (let i = 0; i < 2000 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating", warnings.join("\n"));
  assert.equal(job.index, 240);
  assert(job.index > before);
  assert(warnings.some((line) => line.includes("job end: ok=true")));
  assert(!warnings.some((line) => line.includes("job end: ok=false")));
}

{
  reset();
  const { dim, workers, job } = damagedScaffoldJob(2);
  for (let i = 0; i < 1000; i++) {
    tick();
    if (job.carpenterMoves?.started && job.carpenterMoves.index === 1 && job.carpenterPositions[0]?.y > 1) break;
  }
  assert(job.carpenterMoves?.started && job.carpenterMoves.index === 1);
  const position = job.carpenterPositions[0];
  const broken = { x: Math.floor(position.x), y: 1, z: Math.floor(position.z) };
  dim.getBlock(broken).typeId = "minecraft:air";
  forgetChangedTemporary({ block: { location: broken }, dimension: dim });
  tick();
  assert(job.carpenterGroundOnly.has(0));
  assert.deepEqual(workers[0].location, { ...job.carpenterGround[0] });
  for (let i = 0; i < 2000 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating", warnings.join("\n"));
  assert(!job.carpenterGroundOnly.has(1), `unaffected carpenter should retain scaffold access\n${warnings.join("\n")}`);
}

{
  reset();
  const { workers, job } = damagedScaffoldJob();
  for (let i = 0; i < 1000 && !(job.carpenterDestination?.target.y > 1); i++) tick();
  assert(job.carpenterDestination?.target.y > 1);
  workers[0].isOnGround = false;
  for (let i = 0; i < 800 && !job.carpenterGroundOnly?.has(0); i++) tick(false);
  assert(job.carpenterGroundOnly?.has(0), "unconfirmed scaffold landing should fall back to ground");
  assert.deepEqual(workers[0].location, { ...job.carpenterGround[0] });
  workers[0].isOnGround = true;
  for (let i = 0; i < 2000 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating", warnings.join("\n"));
  assert.equal(job.index, 240);
}

{
  reset();
  const { dim, workers, job } = damagedScaffoldJob();
  for (let i = 0; i < 1000 && !(job.carpenterDestination?.target.y > 1); i++) tick();
  assert(job.carpenterDestination?.target.y > 1);
  const target = job.carpenterDestination.target, ground = job.carpenterGround[0];
  dim.getBlock({ x: Math.floor(target.x), y: 1, z: Math.floor(target.z) }).typeId = "minecraft:air";
  dim.getBlock({ x: Math.floor(ground.x), y: ground.y - 1, z: Math.floor(ground.z) }).typeId = "minecraft:air";
  const before = workers[0].location;
  tick(false);
  assert.equal(workers[0].location, before, "must not teleport to unsafe ground");
  assert(warnings.some((line) => line.includes("大工の地上退避先が安全ではありません")));
}

{
  reset();
  const dim = dimension(-61), worker = actor("deep", dim), job = makeJob(dim, [worker], 2);
  job.origin.y = -60;
  job.architect.location.y = -60;
  job.anchor.y = -60;
  carpenters = [worker];
  assert.doesNotThrow(() => initializeCarpenters(job));
  assert.equal(job.carpenterGround.length, 1);
  assert.equal(job.carpenterGround[0].y, -60);
  assert.equal(carpenterGroundSafe(job, { x: 0.5, y: -64, z: 0.5 }), false);
  assert.equal(carpenterGroundSafe(job, { x: 0.5, y: 318, z: 0.5 }), false);
  assert.equal(scaffoldTargetSafe(job, { x: 0.5, y: 318, z: 0.5 }), false);
  job.temp = [-2, 4].flatMap((x) => [0, 1].map((layer) =>
    ({ id: "minecraft:scaffolding", pos: { x, y: -60 + layer, z: -2 }, layer })));
  job.bp.size.x = 10;
  job.queue = Array.from({ length: 20 }, (_, i) =>
    ({ pos: { x: i % 10, y: -60 + Math.floor(i / 10), z: 0 }, id: "minecraft:planks" }));
  jobs.set(job.player.id, job);
  for (let i = 0; i < 500 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating");
  assert(events.some((e) => e.includes(":-1.5,-59,-1.5")));
  assert(!warnings.some((message) => message.includes("LocationOutOfWorldBoundariesError")));
}

{
  reset();
  const dim = dimension(), job = makeJob(dim, [], 2);
  dim.getBlock = () => { throw new Error("no candidates should be checked"); };
  carpenters = [];
  assert.doesNotThrow(() => initializeCarpenters(job));
  assert.equal(job.carpenterGround.length, 0);
  assert.equal(job.buildSpeed, 1);
}

{
  reset();
  const dim = dimension(), worker = actor("worker", dim), job = makeJob(dim, [worker], 2);
  carpenters = [worker];
  for (const x of [-2, 4]) for (let layer = 0; layer < 2; layer++) job.temp.push({
    id: "minecraft:scaffolding", pos: { x, y: 1 + layer, z: -2 }, layer
  });
  job.bp.size.x = 10;
  job.queue = Array.from({ length: 20 }, (_, i) =>
    ({ pos: { x: i % 10, y: 1 + Math.floor(i / 10), z: 0 }, id: "minecraft:planks" }));
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  assert.equal(job.buildSpeed, 1.25);
  for (let i = 0; i < 500 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating");
  assert(events.some((e) => e.includes("worker:nonax:start_carpenter_work")));
  assert(events.some((e) => e.includes("worker:nonax:celebrate")));
  assert(events.some((e) => e.includes("worker:nonax:start_carpenter_work")));
  const lower = events.findIndex((e) => e.includes("block:-2,1,-2:minecraft:scaffolding"));
  const upper = events.findIndex((e) => e.includes(",2,-2:minecraft:scaffolding"));
  for (let i = 0; i < 62; i++) tick();
  const cleanup = events.findIndex((e) => e.includes(",2,-2:minecraft:air"));
  assert(lower >= 0 && upper > lower && cleanup > upper);
  const travels = events.map((e, i) => e.includes("worker:nonax:start_carpenter_travel") ? i : -1).filter((i) => i >= 0);
  assert(travels.some((i) => i > upper && i < cleanup));
  assert(events.some((e) => e.includes(":-1.5,2,-1.5")));
  assert(events.some((e) => e.includes(",3,-1.5")));
  assert.equal(worker.getDynamicProperty("nonax:carpenter_recovery"), undefined);
  assert(!jobs.has(job.player.id));
  assert(events.includes("reconcile"));
}

{
  reset();
  const dim = dimension(), workers = [actor("a", dim), actor("b", dim)];
  const job = makeJob(dim, workers, 4, 1);
  job.bp.size.x = 12;
  carpenters = workers;
  for (let x = 0; x < 12; x++) job.queue.push({ pos: { x, y: 1, z: 0 }, id: "minecraft:planks" });
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  assert.equal(job.buildSpeed, 1.5);
  for (let i = 0; i < 500 && job.phase !== "celebrating"; i++) tick();
  const times = events.filter((e) => e.includes(":minecraft:planks:")).map((e) => Number(e.split(":").at(-1)));
  assert.equal(times.length, 12);
  assert.equal(times[10] - times[1], 30);
}

{
  reset();
  const dim = dimension(), worker = actor("slow", dim), job = makeJob(dim, [worker], 2);
  carpenters = [worker];
  job.bp.size.x = 40;
  for (const x of [-2, 41]) for (let layer = 0; layer < 5; layer++) job.temp.push({
    id: "minecraft:scaffolding", pos: { x, y: 1 + layer, z: -2 }, layer
  });
  job.queue = Array.from({ length: 160 }, (_, i) =>
    ({ pos: { x: i % 40, y: 1 + Math.floor(i / 40), z: 0 }, id: "minecraft:planks" }));
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  while (job.phase !== "build") tick();
  const ground = { ...job.carpenterGround[0] };
  for (let i = 0; i < 1000 && !job.finishing; i++) tick(false);
  assert(job.finishing);
  const times = events.filter((e) => e.includes(":minecraft:planks:")).map((e) => Number(e.split(":").at(-1)));
  assert.equal(times.length, 160);
  assert.equal(times[159] - times[1], 158 * 4);
  const groundMarker = `:${ground.x},${ground.y},${ground.z}`;
  assert.equal(events.filter((e) => e.startsWith("marker:") && e.endsWith(groundMarker)).length, 1);
  assert(warnings.some((e) => e.includes("carpenter travel timed out")));
}

{
  reset();
  const dim = dimension(), worker = actor("airborne", dim), job = makeJob(dim, [worker], 1);
  carpenters = [worker];
  job.temp = [{ id: "minecraft:scaffolding", pos: { x: -2, y: 1, z: -2 }, layer: 0, placed: true, tried: true }];
  dim.getBlock(job.temp[0].pos).typeId = "minecraft:scaffolding";
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  while (job.phase !== "build") tick();
  worker.isOnGround = false;
  for (let i = 0; i < 70; i++) tick();
  assert(jobs.has(job.player.id));
  assert.equal(dim.getBlock(job.temp[0].pos).typeId, "minecraft:scaffolding");
  worker.isOnGround = true;
  for (let i = 0; i < 10 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating");
  assert.equal(dim.getBlock(job.temp[0].pos).typeId, "minecraft:scaffolding");
  for (let i = 0; i < 62; i++) tick();
  assert.equal(dim.getBlock(job.temp[0].pos).typeId, "minecraft:air");
}

{
  reset();
  const dim = dimension(), worker = actor("never-landed", dim), job = makeJob(dim, [worker], 1);
  carpenters = [worker];
  job.temp = [{ id: "minecraft:scaffolding", pos: { x: -2, y: 1, z: -2 }, layer: 0, placed: true, tried: true }];
  dim.getBlock(job.temp[0].pos).typeId = "minecraft:scaffolding";
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  while (job.phase !== "build") tick();
  worker.isOnGround = false;
  for (let i = 0; i < 80; i++) tick();
  assert.equal(job.phase === "paused", false);
  worker.isOnGround = true;
  for (let i = 0; i < 300 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating");
  assert.equal(job.index, 1);
  assert(!job.player.messages.includes("施主が不在になったので、建築を中断します。"));
}

{
  function duration(count) {
    reset();
    const dim = dimension(), workers = count ? [actor("duration", dim)] : [];
    const job = makeJob(dim, workers, 2, 7);
    carpenters = workers;
    job.bp.size.x = 27;
    for (const x of [-2, 28]) for (const z of [-2, 4]) for (let layer = 0; layer < 7; layer++) job.temp.push({
      id: "minecraft:scaffolding", pos: { x, y: 1 + layer, z }, layer
    });
    job.queue = Array.from({ length: 189 }, (_, i) =>
      ({ pos: { x: i % 27, y: 1 + Math.floor(i / 27), z: 0 }, id: "minecraft:planks" }));
    jobs.set(job.player.id, job);
    initializeCarpenters(job);
    for (let i = 0; i < 1500 && job.phase !== "celebrating"; i++) tick(false);
    assert.equal(job.phase, "celebrating");
    return system.currentTick;
  }
  const baseline = duration(0), assisted = duration(1);
  assert(assisted < baseline, `assisted=${assisted}, baseline=${baseline}`);
  console.log(`189-block construction (ticks): no carpenter=${baseline}, one Lv.2 carpenter=${assisted}`);
}

{
  reset();
  const dim = dimension(), worker = actor("timeout", dim), job = makeJob(dim, [worker]);
  carpenters = [worker];
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  for (let i = 0; i < 120; i++) tick(false);
  assert(!events.some((e) => e.includes("timeout:teleport")));
  assert(warnings.some((e) => e.includes("carpenter travel timed out; retrying on foot")));
}

{
  reset();
  const dim = dimension(), worker = actor("damaged", dim), job = makeJob(dim, [worker]);
  carpenters = [worker];
  job.temp = [{ id: "minecraft:scaffolding", pos: { x: -2, y: 1, z: -2 }, layer: 0, placed: true, tried: true }];
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  for (let i = 0; i < 10 && job.phase !== "build"; i++) tick();
  const ground = job.carpenterGround[0];
  dim.getBlock({ x: Math.floor(ground.x), y: ground.y - 1, z: Math.floor(ground.z) }).typeId = "minecraft:lava";
  for (let i = 0; i < 10 && jobs.has(job.player.id); i++) tick();
  assert(!jobs.has(job.player.id));
  assert(worker.getDynamicProperty("nonax:carpenter_recovery"));
  assert(job.player.messages.some((m) => m.includes("足場を撤去")));
}

{
  reset();
  const dim = dimension(), worker = actor("unloaded", dim), job = makeJob(dim, [worker]);
  carpenters = [worker];
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  job.temp = [{ id: "minecraft:scaffolding", pos: { x: -2, y: 1, z: -2 }, layer: 0, placed: true, tried: true }];
  dim.getBlock(job.temp[0].pos).typeId = "minecraft:scaffolding";
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  worker.isValid = false;
  for (let i = 0; i < 5; i++) tick();
  assert(!jobs.has(job.player.id));
  assert.equal(dim.getBlock(job.temp[0].pos).typeId, "minecraft:air");
  assert(worker.getDynamicProperty("nonax:carpenter_recovery"));
  assert(job.player.messages.some((m) => m.includes("足場を撤去")));
}

{
  reset();
  const dim = dimension(), first = actor("first", dim), second = actor("second", dim);
  const a = makeJob(dim, [first]);
  a.queue = Array.from({ length: 20 }, (_, x) => ({ pos: { x, y: 1, z: 0 }, id: "minecraft:planks" }));
  jobs.set(a.player.id, a);
  carpenters = [first];
  initializeCarpenters(a);
  const b = makeJob(dim, [second]);
  b.queue = Array.from({ length: 20 }, (_, x) => ({ pos: { x, y: 1, z: 1 }, id: "minecraft:planks" }));
  jobs.set(b.player.id, b);
  carpenters = [second];
  initializeCarpenters(b);
  tick(false);
  assert(a.carpenterDestination);
  assert(!b.carpenterDestination);
  first.location = { ...a.carpenterDestination.target };
  tick(false);
  assert(!b.carpenterDestination);
  tick(false);
  assert(b.carpenterDestination);
  assert.equal(entities.size, 5);
}

{
  reset();
  const dim = dimension(), worker = actor("reserved", dim), job = makeJob(dim, [worker]);
  carpenters = [worker];
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  properties.set("nonax:carpenter_marker", "unloaded-marker");
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  for (let i = 0; i < 105; i++) tick();
  assert(events.some((e) => e.startsWith("marker:")));
  assert(warnings.some((e) =>
    e.includes("stale carpenter destination reservation cleared")));
  for (let i = 0; i < 105; i++) tick();
  assert(!jobs.has(job.player.id));
  assert.equal(worker.getDynamicProperty("nonax:carpenter_recovery"), undefined);
}

{
  reset();
  const dim = dimension(), workers = [actor("column-a", dim), actor("column-b", dim)];
  const job = makeJob(dim, workers, 3, 5);
  job.bp.size.x = 30;
  carpenters = workers;
  for (const x of [-2, 31]) for (const z of [-2, 4]) for (let layer = 0; layer < 5; layer++) {
    job.temp.push({ id: "minecraft:scaffolding", pos: { x, y: 1 + layer, z }, layer });
  }
  job.queue = Array.from({ length: 150 }, (_, i) =>
    ({ pos: { x: i % 30, y: 1 + Math.floor(i / 30), z: 0 }, id: "minecraft:planks" }));
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  for (let i = 0; i < 10; i++) tick(false);
  assert(events.some((e) => e.includes(":minecraft:planks:")), "building must not wait for carpenter travel");
  for (let i = 0; i < 1000 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating", JSON.stringify({ warnings, moves: job.carpenterMoves, index: job.index }));
  assert.equal(job.carpenterColumns.length, 2);
  assert.notDeepEqual(job.carpenterColumns[0], job.carpenterColumns[1]);
  for (let i = 0; i < workers.length; i++) {
    const column = job.carpenterColumns[i];
    const travels = warnings.filter((line) => line.includes(`carpenter travel: id=${workers[i].id}`));
    const scaffoldTravels = travels.filter((line) => {
      const target = line.split("target=")[1].split(",").map(Number);
      return target[1] > 1;
    });
    assert(scaffoldTravels.length, `missing scaffold travel for ${workers[i].id}`);
    for (const line of scaffoldTravels) {
      const [x, , z] = line.split("target=")[1].split(",").map(Number);
      assert.equal(Math.floor(x), column.x);
      assert.equal(Math.floor(z), column.z);
    }
  }
}

for (const count of [2, 4]) {
  reset();
  const dim = dimension(), workers = Array.from({ length: count }, (_, i) => actor(`evacuate-${i}`, dim));
  const job = makeJob(dim, workers, count === 2 ? 3 : 5);
  carpenters = workers;
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  job.index = 1;
  const scaffold = { id: "minecraft:scaffolding", pos: { x: -2, y: 1, z: -2 }, layer: 0, placed: true, tried: true };
  job.temp = [scaffold];
  dim.getBlock(scaffold.pos).typeId = scaffold.id;
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  stepCarpenterMoves(job);
  assert(job.carpenterDestination);
  const beforeFinish = events.length;
  finishJob(job, true);
  for (const worker of workers) {
    assert(events.slice(beforeFinish).some((e) => e.includes(`${worker.id}:nonax:wait_carpenter`)));
  }
  for (let i = 0; i < 50 && job.carpenterMoves?.index < 1; i++) tick();
  assert.equal(job.carpenterMoves.index, 1);
  workers[0].location.x += 2;
  for (let i = 0; i < 100 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating", JSON.stringify(warnings));
  for (const worker of workers) {
    assert(Math.hypot(worker.location.x - job.architect.location.x,
      worker.location.y - job.architect.location.y, worker.location.z - job.architect.location.z) <= 6);
  }
  assert(warnings.some((line) => line.includes("carpenter evacuation position restored: id=evacuate-0")));
  assert(warnings.some((line) => line.includes("job end: ok=true placed=1/1")));
  assert.equal(events.filter((e) => e === "credit").length, 1);
  assert.equal(dim.getBlock(scaffold.pos).typeId, "minecraft:scaffolding");
  for (const worker of workers) {
    assert.equal(worker.getDynamicProperty("nonax:carpenter_recovery"), undefined);
    assert(events.some((e) => e.includes(`${worker.id}:nonax:celebrate`)));
  }
  for (let i = 0; i < 62; i++) tick();
  assert.equal(dim.getBlock(scaffold.pos).typeId, "minecraft:air");
  assert(!jobs.has(job.player.id));
  assert(events.includes("reconcile"));
}

{
  reset();
  const dim = dimension(), worker = actor("final-airborne", dim);
  const job = makeJob(dim, [worker], 2);
  carpenters = [worker];
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  job.index = 1;
  const scaffold = { id: "minecraft:scaffolding", pos: { x: -2, y: 1, z: -2 }, layer: 0, placed: true, tried: true };
  job.temp = [scaffold];
  dim.getBlock(scaffold.pos).typeId = scaffold.id;
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  finishJob(job, true);
  for (let i = 0; i < 50 && job.phase !== "carpenter_finish"; i++) tick();
  assert.equal(job.phase, "carpenter_finish");
  worker.isOnGround = false;
  for (let i = 0; i < 20; i++) tick();
  assert.equal(dim.getBlock(scaffold.pos).typeId, scaffold.id);
  assert(worker.getDynamicProperty("nonax:carpenter_recovery"));
  assert(!events.includes("credit"));
  worker.isOnGround = true;
  for (let i = 0; i < 10 && job.phase !== "celebrating"; i++) tick();
  assert.equal(job.phase, "celebrating");
  for (let i = 0; i < 62; i++) tick();
  assert.equal(dim.getBlock(scaffold.pos).typeId, "minecraft:air");
  assert.equal(events.filter((e) => e === "credit").length, 1);
}

{
  reset();
  const dim = dimension(), workers = [actor("confirmed-first", dim), actor("lost-second", dim)];
  const job = makeJob(dim, workers, 3);
  carpenters = workers;
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  job.index = 1;
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  finishJob(job, true);
  for (let i = 0; i < 100 && job.phase !== "carpenter_finish"; i++) tick();
  assert.equal(job.phase, "carpenter_finish");
  workers[1].isValid = false;
  tick();
  assert(workers[0].getDynamicProperty("nonax:carpenter_recovery"), "earlier worker recovery must remain until all workers are checked");
  assert(!events.includes("credit"));
}

{
  reset();
  const dim = dimension(), workers = [actor("grounded", dim), actor("unsettled", dim)];
  const job = makeJob(dim, workers, 3);
  carpenters = workers;
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  job.index = 1;
  const scaffold = { id: "minecraft:scaffolding", pos: { x: -2, y: 1, z: -2 }, layer: 0, placed: true, tried: true };
  job.temp = [scaffold];
  dim.getBlock(scaffold.pos).typeId = scaffold.id;
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  finishJob(job, true);
  for (let i = 0; i < 100 && job.phase !== "carpenter_finish"; i++) tick();
  assert.equal(job.phase, "carpenter_finish");
  workers[1].isOnGround = false;
  for (let i = 0; i < 110 && jobs.has(job.player.id); i++) tick();
  assert(!jobs.has(job.player.id));
  assert(warnings.some((line) => line.includes("大工の退避位置を確認できません")));
  assert.equal(dim.getBlock(scaffold.pos).typeId, "minecraft:air");
  assert(workers.every((worker) => worker.getDynamicProperty("nonax:carpenter_recovery")));
  assert(!events.includes("credit"));
}

{
  reset();
  const dim = dimension(), worker = actor("initial-travel", dim), job = makeJob(dim, [worker], 2);
  carpenters = [worker];
  job.phase = "level";
  job.levelOps = [];
  job.levelIndex = 1;
  job.queue = Array.from({ length: 10 }, (_, x) => ({ pos: { x, y: 1, z: 0 }, id: "minecraft:planks" }));
  jobs.set(job.player.id, job);
  tick(false);
  assert.equal(job.phase, "build");
  assert(events.some((e) => e.includes("architect-0:nonax:start_work")));
  assert(!events.some((e) => e.startsWith("marker:")));
  for (let i = 0; i < 10; i++) tick(false);
  assert(events.some((e) => e.includes(":minecraft:planks:")));
  assert(!warnings.some((e) => e.includes("carpenter travel timed out")));
}

{
  reset();
  const dim = dimension(), worker = actor("level-travel", dim), job = makeJob(dim, [worker], 2);
  carpenters = [worker];
  job.phase = "level";
  job.levelIndex = 1;
  job.levelOps = Array.from({ length: 41 }, (_, x) => ({ pos: { x, y: 1, z: 8 }, id: "minecraft:air" }));
  job.queue = Array.from({ length: 10 }, (_, x) => ({ pos: { x, y: 1, z: 0 }, id: "minecraft:planks" }));
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  for (let i = 0; i < 10; i++) tick(false);
  assert(job.carpenterDestination, "movement should begin during leveling");
  assert(!events.some((e) => e.includes("level-travel:nonax:start_carpenter_work")));
  for (let i = 0; i < 100 && job.phase !== "build"; i++) tick(false);
  assert.equal(job.phase, "build");
  assert(!events.some((e) => e.includes("level-travel:nonax:start_carpenter_work")));
  for (let i = 0; i < 20; i++) tick(false);
  assert(events.some((e) => e.includes(":minecraft:planks:")), "construction must not wait for arrival");
  for (let i = 0; i < 200 && !events.some((e) => e.includes("level-travel:nonax:start_carpenter_work")); i++) tick();
  assert(events.some((e) => e.includes("level-travel:nonax:start_carpenter_work")));
}

{
  reset();
  const dim = dimension(), worker = actor("walking", dim), job = makeJob(dim, [worker], 2);
  job.queue = Array.from({ length: 150 }, (_, x) => ({ pos: { x, y: 1, z: 0 }, id: "minecraft:planks" }));
  carpenters = [worker];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  tick(false);
  const target = job.carpenterDestination.target;
  const start = { ...worker.location };
  for (let i = 0; i < 70; i++) {
    const fraction = Math.min(0.7, (i + 1) / 100);
    worker.location = { x: start.x + (target.x - start.x) * fraction,
      y: target.y, z: start.z + (target.z - start.z) * fraction };
    tick(false);
  }
  assert(!events.some((e) => e.includes("walking:teleport")), "progressing worker should not time out at 60 ticks");
}

{
  reset();
  const dim = dimension(), job = makeJob(dim, []);
  const pos = { x: -2, y: 1, z: -2 };
  const block = dim.getBlock(pos);
  block.typeId = "minecraft:scaffolding";
  job.temp = [{ id: "minecraft:scaffolding", pos, placed: true }];
  const getBlock = dim.getBlock.bind(dim);
  let loaded = false;
  dim.getBlock = (p) => loaded ? getBlock(p) : undefined;
  world.getDimension = () => dim;
  removeTemporaries(job);
  assert(properties.has("nonax:pending_temp_cleanup"));
  loaded = true;
  retryPendingTemporaries();
  assert.equal(block.typeId, "minecraft:air");
  assert(!properties.has("nonax:pending_temp_cleanup"));

  loaded = false;
  block.typeId = "minecraft:scaffolding";
  removeTemporaries(job);
  forgetChangedTemporary({ block: { location: pos }, dimension: dim });
  loaded = true;
  retryPendingTemporaries();
  assert.equal(block.typeId, "minecraft:scaffolding", "player replacement must not be removed");
}

{
  reset();
  const dim = dimension(), worker = actor("blocked", dim), job = makeJob(dim, [worker]);
  carpenters = [worker];
  const getBlock = dim.getBlock.bind(dim);
  dim.getBlock = (pos) => pos.y <= 0 ? { typeId: "minecraft:lava", isAir: false } : getBlock(pos);
  assert.throws(() => initializeCarpenters(job), /地上/);
  assert.equal(worker.getDynamicProperty("nonax:carpenter_recovery"), undefined);
}

{
  reset();
  const dim = dimension(), worker = actor("interrupted", dim), job = makeJob(dim, [worker]);
  carpenters = [worker];
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:planks" }];
  jobs.set(job.player.id, job);
  initializeCarpenters(job);
  job.player.isValid = false;
  for (let i = 0; i < 50 && jobs.has(job.player.id); i++) tick();
  assert(!jobs.has(job.player.id));
  assert.equal(worker.getDynamicProperty("nonax:carpenter_recovery"), undefined);
  assert(events.some((e) => e.includes("interrupted:nonax:stop_celebrating")));
}

console.log("Carpenter construction tests passed");

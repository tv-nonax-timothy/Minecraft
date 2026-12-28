const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const callbacks = {};
const signal = (name) => ({ subscribe: (callback) => { callbacks[name] = callback; } });
const dimensions = new Map();
const world = {
  getTimeOfDay: () => 6000,
  getDimension: (id) => dimensions.get(id),
  beforeEvents: { playerInteractWithBlock: signal("interact"), playerBreakBlock: signal("beforeBreak"), itemUse: signal("use") },
  afterEvents: { playerBreakBlock: signal("break"), playerPlaceBlock: signal("place"), entitySpawn: signal("spawn"), entityLoad: signal("load"), entityDie: signal("die"), playerSpawn: signal("playerSpawn") }
};
const system = { currentTick: 10, run: (callback) => callback(), runInterval: () => 1, clearRun() {}, runTimeout() {} };
let materialsAvailable = true;
let missingAmount = 1;
let canStoreReturned = true;
let storeReturned = true;
const returnedMaterials = [];
const chestService = {
  planMaterials: () => ({
    ok: materialsAvailable,
    shortages: new Map(materialsAvailable ? [] : [["minecraft:stone", missingAmount]]),
    totalMissing: materialsAvailable ? 0 : missingAmount,
    emeraldAvailable: 0,
    emeraldNeeded: materialsAvailable ? 0 : 1
  }),
  prepareMaterials: () => materialsAvailable,
  countMaterial: () => 0,
  canStoreMaterials: () => canStoreReturned,
  storeMaterials: (dimension, materials) => {
    if (storeReturned) returnedMaterials.push(new Map(materials));
    return storeReturned;
  }
};
const context = vm.createContext({
  world, system, console: { warn() {} },
  BlockPermutation: {
    resolve: (id, states) => ({
      type: { id },
      states,
      localizationKey: `tile.${String(id).replace(/^minecraft:/, "")}.name`
    })
  },
  ItemStack: class {
    constructor(typeId, amount = 1) {
      this.typeId = typeId;
      this.amount = amount;
    }
  }, createWorkbenchService: () => ({ isActive: () => true, placed() {}, capturePlacement() {}, recoverPending() {} }),
  createArchitectChestService: () => chestService,
  BLUEPRINTS: {}, validateBlueprint() {}, StructureSaveMode: {},
  quarterTurnsFromFacing: () => 0, rotateBlueprint: (bp) => ({ blueprint: bp }),
  placeOriginAhead: (click) => ({ x: click.x, z: click.z })
});
const source = fs.readFileSync(path.join(__dirname, "../behavior_pack/Nonax_Architect_Pack/scripts/main.js"), "utf8")
  .replace(/^import .*;\r?\n/gm, "");
vm.runInContext(`${source}\nthis.api = { jobs, tickJobs, planSign, planLeveling, removeTemporaries, orderStructureBlocks, materialName, materialShortageMessage, clearedDropId, constructionMaterialId, consumeConstructionMaterials, savePausedBuild, resumeJob, materialRequirementsForRemaining, completeJob };`, context);
const { jobs, tickJobs, planSign, planLeveling, removeTemporaries, orderStructureBlocks, materialName, materialShortageMessage, clearedDropId, constructionMaterialId, consumeConstructionMaterials, savePausedBuild, resumeJob, materialRequirementsForRemaining, completeJob } = context.api;

{
  assert.equal(materialName("minecraft:stone").translate, "tile.stone.name");
  const message = materialShortageMessage([
    ["minecraft:stone", 2],
    ["minecraft:glass", 1]
  ], 3, 1, 3);
  assert.equal(message.rawtext[0].translate, "nonax.architect.materials_missing.prefix");
  assert.equal(message.rawtext[1].translate, "tile.stone.name");
  assert.equal(message.rawtext[2].text, "×2");
  assert.equal(message.rawtext.at(-1).translate, "nonax.architect.materials_missing.emerald");
  assert.deepEqual(Array.from(message.rawtext.at(-1).with), ["3", "1", "3"]);
  assert(!message.rawtext.some((part) => part.text?.includes("×0")));
  assert.equal(clearedDropId("minecraft:grass_block"), "minecraft:dirt");
  assert.equal(clearedDropId("minecraft:grass_path"), "minecraft:dirt");
  assert.equal(clearedDropId("minecraft:farmland"), "minecraft:dirt");
  assert.equal(clearedDropId("minecraft:podzol"), "minecraft:podzol");
  assert.equal(clearedDropId("minecraft:short_grass"), undefined);
  assert.equal(constructionMaterialId("minecraft:jungle_door", { upper_block_bit: false }), "minecraft:jungle_door");
  assert.equal(constructionMaterialId("minecraft:jungle_door", { upper_block_bit: true }), undefined);
  assert.equal(consumeConstructionMaterials({
    player: { getGameMode: () => "Creative" },
    dimension: {},
    queue: [],
    index: 0
  }, { x: 0, y: 0, z: 0 }), true);
}

{
  const dimension = makeDimension();
  const job = makeJob(dimension);
  job.levelOps = Array.from({ length: 1000 }, (_, index) => ({
    pos: { x: index, y: 1, z: 0 },
    id: "minecraft:air"
  }));
  job.levelUndo = Array.from({ length: 800 }, (_, index) => ({
    pos: { x: index % 40, y: -60 + Math.floor(index / 40), z: 25 },
    id: index % 2 ? "minecraft:stone" : "minecraft:grass_block",
    states: {},
    recoveredId: index % 2 ? "minecraft:stone" : "minecraft:dirt"
  }));
  job.levelIndex = 500;
  savePausedBuild(job);
  const saved = job.player.getDynamicProperty("nonax:paused_build");
  const record = JSON.parse(saved);
  assert(saved.length < 32000);
  assert.equal(record.version, 2);
  assert.equal(record.levelOps, undefined);
  assert.equal(record.levelIndex, 500);
  assert.equal(record.levelUndo.ops.length, 800);
  assert.equal(record.levelUndo.ids.length, 2);
  assert.equal(record.levelUndo.version, 3);
  assert.deepEqual(record.levelUndo.ops[1].slice(0, 4), [1, 0, 0, 1]);
}

{
  const dimension = makeDimension();
  const job = makeJob(dimension);
  job.phase = "paused";
  job.pausedPhase = "build";
  job.pauseReason = "建築材料更新待ち";
  job.pausePosition = { ...job.queue[0].pos };
  job.materialBudget = new Map([["minecraft:stone", 1]]);
  materialsAvailable = false;
  assert.equal(resumeJob(job), false);
  assert.equal(job.messages.length, 1);
  assert.equal(job.messages[0].rawtext[1].translate, "nonax.architect.materials_missing.paused");
  assert.equal(resumeJob(job), false);
  assert.equal(job.messages.length, 1);
  missingAmount = 2;
  assert.equal(resumeJob(job), false);
  assert.equal(job.messages.length, 2);
  materialsAvailable = true;
  assert.equal(resumeJob(job), true);
  assert.equal(job.phase, "build");
  assert.equal(job.pauseReason, undefined);
}

{
  const requirements = materialRequirementsForRemaining({
    index: 1,
    queue: [
      { id: "minecraft:stone" },
      { id: "minecraft:oak_planks" },
      { id: "minecraft:oak_planks" },
      { id: "minecraft:glass" }
    ]
  });
  assert.deepEqual(Array.from(requirements, ([id, amount]) => [id, amount]), [
    ["minecraft:oak_planks", 2],
    ["minecraft:glass", 1]
  ]);
}

{
  const dimension = makeDimension();
  const job = makeJob(dimension);
  job.player.getGameMode = () => "Survival";
  job.player.location = { x: 0, y: 0, z: 0 };
  job.blueprintId = "nonax:blueprint_lv1";
  job.blueprintConsumed = true;
  const returnedBlueprints = [];
  job.player.getComponent = () => ({
    container: { addItem: (item) => { returnedBlueprints.push(item); } }
  });
  job.phase = "build";
  job.queue = [
    { pos: { x: 0, y: 1, z: 0 }, id: "minecraft:oak_planks" },
    { pos: { x: 1, y: 1, z: 0 }, id: "minecraft:glass" }
  ];
  job.index = 2;
  job.levelUndo = [{
    pos: { x: 3, y: 1, z: 0 },
    id: "minecraft:grass_block",
    states: {},
    recoveredId: "minecraft:dirt"
  }];
  dimension.getBlock(job.levelUndo[0].pos).setPermutation({ type: { id: "minecraft:air" } });
  job.temp = [{
    id: "minecraft:standing_sign",
    pos: { x: 0, y: 0, z: 1 },
    placed: true
  }];
  dimension.getBlock(job.queue[0].pos).setPermutation({ type: { id: "minecraft:oak_planks" } });
  dimension.getBlock(job.queue[1].pos).setPermutation({ type: { id: "minecraft:glass" } });
  jobs.set(job.player.id, job);
  const beforeReturns = returnedMaterials.length;
  callbacks.break({
    player: job.player,
    dimension,
    block: { location: { ...job.temp[0].pos } }
  });
  assert.equal(jobs.has(job.player.id), false);
  assert.equal(dimension.getBlock(job.queue[0].pos).typeId, "minecraft:air");
  assert.equal(dimension.getBlock(job.queue[1].pos).typeId, "minecraft:air");
  assert.equal(dimension.getBlock({ x: 3, y: 1, z: 0 }).typeId, "minecraft:grass_block");
  assert.equal(returnedMaterials.length, beforeReturns + 1);
  assert.deepEqual(Array.from(returnedMaterials.at(-1), ([id, amount]) => [id, amount]), [
    ["minecraft:oak_planks", 1],
    ["minecraft:glass", 1]
  ]);
  assert.deepEqual(returnedBlueprints.map((item) => [item.typeId, item.amount]), [
    ["nonax:blueprint_lv1", 1]
  ]);
  const cancellation = job.messages.at(-1);
  assert.equal(cancellation.rawtext[1].translate,
    "nonax.architect.conversation.cancelled_sign");
  assert(!JSON.stringify(cancellation).includes("§c"));
}

{
  const dimension = makeDimension();
  const job = makeJob(dimension);
  job.player.getGameMode = () => "Creative";
  job.phase = "build";
  job.queue = [
    { pos: { x: 0, y: 1, z: 0 }, id: "minecraft:oak_planks" },
    { pos: { x: 1, y: 1, z: 0 }, id: "minecraft:glass" }
  ];
  job.index = 2;
  job.temp = [];
  job.levelUndo = [{
    pos: { x: 2, y: 1, z: 0 },
    id: "minecraft:coarse_dirt",
    states: {}
  }];
  dimension.getBlock(job.levelUndo[0].pos).setPermutation({ type: { id: "minecraft:air" } });
  dimension.getBlock(job.queue[0].pos).setPermutation({ type: { id: "minecraft:oak_planks" } });
  dimension.getBlock(job.queue[1].pos).setPermutation({ type: { id: "minecraft:stone" } });
  jobs.set(job.player.id, job);
  canStoreReturned = false;
  const beforeReturns = returnedMaterials.length;
  job.cancelledBySiteSign = true;
  completeJob(job, false, "建築看板が破壊されました");
  assert.equal(dimension.getBlock(job.queue[0].pos).typeId, "minecraft:air");
  assert.equal(dimension.getBlock(job.queue[1].pos).typeId, "minecraft:stone");
  assert.equal(dimension.getBlock({ x: 2, y: 1, z: 0 }).typeId, "minecraft:coarse_dirt");
  assert.equal(returnedMaterials.length, beforeReturns);
  canStoreReturned = true;
}

{
  const dimension = makeDimension();
  const job = makeJob(dimension);
  job.player.getGameMode = () => "Survival";
  job.queue = [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:oak_planks" }];
  job.index = 1;
  job.temp = [];
  job.cancelledBySiteSign = true;
  dimension.getBlock(job.queue[0].pos).setPermutation({ type: { id: "minecraft:oak_planks" } });
  jobs.set(job.player.id, job);
  storeReturned = false;
  completeJob(job, false, "建築看板が破壊されました");
  assert.equal(dimension.getBlock(job.queue[0].pos).typeId, "minecraft:oak_planks");
  storeReturned = true;
}

{
  const result = orderStructureBlocks([
    { x: 10, y: 4, z: 4, id: "minecraft:lantern", states: { hanging: true } },
    { x: 10, y: 5, z: 4, id: "minecraft:spruce_trapdoor", states: { open_bit: false } },
    { x: 10, y: 6, z: 4, id: "minecraft:oak_planks" }
  ]);
  assert.deepEqual(Array.from(result.blocks, (block) => block.id), [
    "minecraft:oak_planks", "minecraft:spruce_trapdoor", "minecraft:lantern"
  ]);
}

function makeDimension() {
  const cells = new Map(), writes = [];
  const key = (p) => `${p.x},${p.y},${p.z}`;
  const dimension = {
    id: "test",
    writes,
    failSign: false,
    failSignText: false,
    failFenceAt: undefined,
    getBlock(pos) {
      const k = key(pos);
      if (!cells.has(k)) {
        const block = {
          location: { ...pos }, dimension, typeId: pos.y <= 0 ? "minecraft:stone" : "minecraft:air",
          text: "", raw: undefined, back: "", isWaxed: false, states: undefined,
          get isAir() { return this.typeId === "minecraft:air"; },
          get isLiquid() { return false; },
          setPermutation(permutation) {
            if (dimension.failSign && permutation.type.id === "minecraft:standing_sign") throw new Error("sign placement failed");
            if (permutation.type.id === "minecraft:oak_fence" && dimension.failFenceAt === k) throw new Error("fence placement failed");
            this.typeId = permutation.type.id;
            this.states = permutation.states;
            this.text = "";
            this.raw = undefined;
            this.back = "";
            writes.push({ ...pos, id: this.typeId });
          },
          getComponent(id) {
            if (id !== "minecraft:sign" || this.typeId !== "minecraft:standing_sign") return undefined;
            return {
              get isWaxed() { return block.isWaxed; },
              getText(side) { return side === "Back" ? block.back : block.text; },
              getRawText() { return block.raw; },
              setText(text, side) {
                if (dimension.failSignText) throw new Error("sign text failed");
                if (side === "Back") block.back = text;
                else if (typeof text === "string") block.text = text;
                else block.raw = text;
              }
            };
          }
        };
        cells.set(k, block);
      }
      return cells.get(k);
    },
    playSound() {}, spawnParticle() {}
  };
  dimensions.set(dimension.id, dimension);
  return dimension;
}

function makeJob(dimension) {
  const messages = [];
  const properties = new Map();
  const player = {
    id: "player",
    isValid: true,
    sendMessage: (message) => messages.push(message),
    getDynamicProperty: (name) => properties.get(name),
    setDynamicProperty: (name, value) => value === undefined ? properties.delete(name) : properties.set(name, value)
  };
  const bp = { name: "test", signName: "nonax.structure.test", size: { x: 4, y: 1, z: 2 } };
  return {
    player, dimension, bp, origin: { x: 0, y: 1, z: 0 },
    blueprintId: "nonax:test",
    queue: [{ pos: { x: 0, y: 1, z: 0 }, id: "minecraft:stone" }],
    index: 0, nextTick: 0, temp: [], phase: "arrive", arriveTick: 0, levelIndex: 0, messages,
    facing: { x: 0, z: 1 }
  };
}

function start(dimension) {
  jobs.clear();
  system.currentTick = 10;
  const job = makeJob(dimension);
  jobs.set(job.player.id, job);
  tickJobs();
  return job;
}

{
  const dimension = makeDimension();
  const bp = { size: { x: 4, y: 1, z: 2 } }, origin = { x: 0, y: 1, z: 0 };
  for (const [facing, pos, direction] of [
    [{ x: 0, z: 1 }, { x: 1, y: 1, z: -2 }, 8],
    [{ x: -1, z: 0 }, { x: 5, y: 1, z: 0 }, 12],
    [{ x: 0, z: -1 }, { x: 1, y: 1, z: 3 }, 0],
    [{ x: 1, z: 0 }, { x: -2, y: 1, z: 0 }, 4]
  ]) {
    const sign = planSign(dimension, bp, origin, facing);
    assert.deepEqual({ ...sign.pos }, pos);
    assert.equal(sign.direction, direction);
  }
  const facing = { x: 0, z: 1 };
  for (const x of [1, 0]) dimension.getBlock({ x, y: 1, z: -2 }).typeId = "minecraft:stone";
  assert.deepEqual({ ...planSign(dimension, bp, origin, facing).pos }, { x: 2, y: 1, z: -2 });
  dimension.getBlock({ x: 2, y: 1, z: -2 }).typeId = "minecraft:stone";
  const alternate = planSign(dimension, bp, origin, facing);
  assert.deepEqual({ ...alternate.pos }, { x: 5, y: 1, z: 0 });
  assert.equal(alternate.direction, 12);
}

{
  const dimension = makeDimension();
  dimension.getBlock({ x: 0, y: 1, z: 0 }).typeId = "minecraft:short_grass";
  const job = start(dimension);
  const sign = job.temp.find((t) => t.id === "minecraft:standing_sign");
  assert.deepEqual({ ...sign.pos }, { x: 1, y: 1, z: -2 });
  const signBlock = dimension.getBlock(sign.pos);
  assert.equal(signBlock.states.ground_sign_direction, 8);
  assert.equal(signBlock.raw.rawtext[0].translate, "nonax.site.building");
  assert.equal(signBlock.raw.rawtext[2].translate, "nonax.structure.test");
  assert.equal(signBlock.back, sign.token);
  assert.equal(job.phase, "level");
  assert(dimension.writes.slice(0, -1).every((w) => w.id === "minecraft:oak_fence"));
  assert.equal(dimension.writes.at(-1).id, "minecraft:standing_sign");
  assert.equal(dimension.getBlock({ x: 0, y: 1, z: 0 }).typeId, "minecraft:short_grass");
  assert(!planLeveling(dimension, job.bp, job.origin).ops.some((op) =>
    op.pos.x === sign.pos.x && op.pos.y === sign.pos.y && op.pos.z === sign.pos.z));
  system.currentTick = 15;
  tickJobs();
  assert.equal(job.phase, "build");
  assert.equal(dimension.getBlock(sign.pos).typeId, "minecraft:standing_sign");
  system.currentTick = 20;
  tickJobs();
  assert.equal(dimension.getBlock(sign.pos).typeId, "minecraft:air");
  assert(job.messages.some((m) => m.includes("完了")));
}

{
  const dimension = makeDimension();
  for (let x = 0; x < 7; x++) {
    dimension.getBlock({ x, y: 1, z: -1 }).typeId = "minecraft:stone";
    dimension.getBlock({ x, y: 1, z: -2 }).typeId = "minecraft:stone";
  }
  const job = makeJob(dimension);
  job.bp.size = { x: 7, y: 9, z: 9 };
  job.bp.groundOffset = -1;
  job.origin.y = 0;
  job.queue[0].pos.y = 0;
  jobs.clear();
  system.currentTick = 10;
  jobs.set(job.player.id, job);
  tickJobs();
  const sign = job.temp.find((t) => t.id === "minecraft:standing_sign");
  assert.deepEqual({ ...sign.pos }, { x: 8, y: 1, z: 4 });
  assert.equal(sign.side, "east");
  assert(job.messages.some((m) => m.includes("看板の設置位置を変更")));
  for (const op of job.levelOps) {
    assert(!(op.pos.z === -1 && op.pos.x >= 0 && op.pos.x < 7));
  }
  while (jobs.has(job.player.id) && system.currentTick < 1000) {
    system.currentTick += 5;
    tickJobs();
  }
  assert(!jobs.has(job.player.id));
  assert(job.messages.some((m) => m.includes("完了")));
  for (let x = 0; x < 7; x++) {
    assert.equal(dimension.getBlock({ x, y: 1, z: -1 }).typeId, "minecraft:stone");
    assert.equal(dimension.getBlock({ x, y: 1, z: -2 }).typeId, "minecraft:stone");
  }
  assert(dimension.getBlock(sign.pos).isAir);
}

{
  const dimension = makeDimension();
  dimension.getBlock({ x: 1, y: 1, z: -2 }).typeId = "minecraft:stone";
  const job = start(dimension);
  const sign = job.temp.find((t) => t.id === "minecraft:standing_sign");
  assert.deepEqual({ ...sign.pos }, { x: 0, y: 1, z: -2 });
  assert.equal(sign.side, "north");
  assert(job.messages.some((m) => m.includes("看板の設置位置を変更")));
  removeTemporaries(job);
}

{
  const dimension = makeDimension();
  const occupied = { x: -1, y: 1, z: 0 };
  dimension.getBlock(occupied).typeId = "minecraft:stone";
  dimension.getBlock({ x: -1, y: 2, z: 0 }).typeId = "minecraft:short_grass";
  dimension.getBlock({ x: 0, y: 2, z: -1 }).typeId = "minecraft:short_grass";
  dimension.getBlock({ x: 0, y: 1, z: 0 }).typeId = "minecraft:short_grass";
  const level = planLeveling(dimension, makeJob(dimension).bp, { x: 0, y: 1, z: 0 });
  assert(!level.ops.some((op) => op.pos.x === -1 && op.pos.z === 0));
  assert(level.ops.some((op) => op.pos.x === 0 && op.pos.y === 2 && op.pos.z === -1));
  assert(level.ops.some((op) => op.pos.x === 0 && op.pos.y === 1 && op.pos.z === 0));
}

{
  const dimension = makeDimension();
  const job = makeJob(dimension);
  dimension.getBlock({ x: 0, y: 1, z: 0 }).typeId = "minecraft:grass_block";
  const level = planLeveling(dimension, job.bp, job.origin);
  const grass = level.ops.find((op) =>
    op.pos.x === 0 && op.pos.y === 1 && op.pos.z === 0 && op.recoveredId);
  assert.equal(grass.recoveredId, "minecraft:dirt");
}

{
  const dimension = makeDimension();
  jobs.clear();
  system.currentTick = 10;
  const job = makeJob(dimension);
  job.bp.groundOffset = -1;
  job.origin.y = 0;
  job.queue[0].pos.y = 0;
  jobs.set(job.player.id, job);
  tickJobs();
  const sign = job.temp.find((t) => t.id === "minecraft:standing_sign");
  assert.equal(sign.pos.y, 1);
  assert(job.levelOps.some((op) => op.pos.y === 0 && op.id === "minecraft:air"));
  assert(!job.levelOps.some((op) => op.pos.x === sign.pos.x && op.pos.z === sign.pos.z));
  system.currentTick = 15;
  tickJobs();
  assert.equal(dimension.getBlock(sign.pos).typeId, "minecraft:standing_sign");
  removeTemporaries(job);
}

{
  const dimension = makeDimension();
  dimension.failSign = true;
  const job = start(dimension);
  assert(!jobs.has(job.player.id));
  assert(job.messages.some((m) =>
    m?.rawtext?.[1]?.translate === "nonax.architect.conversation.cancelled_detail"));
  assert(job.temp.filter((t) => t.id === "minecraft:oak_fence").every((t) => dimension.getBlock(t.pos).isAir));
}

{
  const dimension = makeDimension();
  dimension.failSignText = true;
  const job = start(dimension);
  assert(!jobs.has(job.player.id));
  assert(job.messages.some((m) =>
    m?.rawtext?.[1]?.translate === "nonax.architect.conversation.cancelled_detail"));
  assert(job.temp.filter((t) => t.placed).every((t) => dimension.getBlock(t.pos).isAir));
}

{
  const dimension = makeDimension();
  dimension.failFenceAt = "-1,1,1";
  const job = start(dimension);
  assert(!jobs.has(job.player.id));
  assert(job.messages.some((m) =>
    m?.rawtext?.[1]?.translate === "nonax.architect.conversation.cancelled_detail"));
  assert(job.temp.filter((t) => t.placed).every((t) => dimension.getBlock(t.pos).isAir));
}

{
  const dimension = makeDimension();
  for (const x of [0, 1, 2]) for (const z of [-2, 3]) dimension.getBlock({ x, y: 1, z }).typeId = "minecraft:stone";
  for (const x of [-2, 5]) for (const z of [0, 1]) dimension.getBlock({ x, y: 1, z }).typeId = "minecraft:stone";
  const job = start(dimension);
  assert(!jobs.has(job.player.id));
  assert(job.messages.some((m) =>
    m?.rawtext?.[1]?.translate === "nonax.architect.conversation.cancelled_detail"));
  assert.equal(dimension.writes.length, 0);
}

{
  const dimension = makeDimension();
  dimension.getBlock({ x: 0, y: 1, z: 0 }).typeId = "minecraft:short_grass";
  const job = start(dimension);
  const sign = job.temp.find((t) => t.id === "minecraft:standing_sign");
  dimension.getBlock({ x: 0, y: 1, z: 0 }).typeId = "minecraft:chest";
  system.currentTick = 15;
  tickJobs();
  assert(!jobs.has(job.player.id));
  assert(job.messages.some((m) =>
    m?.rawtext?.[1]?.with?.[0]?.includes("整地先")));
  assert(dimension.getBlock(sign.pos).isAir);
  assert.equal(dimension.getBlock({ x: 0, y: 1, z: 0 }).typeId, "minecraft:chest");
}

{
  const dimension = makeDimension();
  const job = start(dimension);
  const sign = job.temp.find((t) => t.id === "minecraft:standing_sign");
  dimension.getBlock(sign.pos).typeId = "minecraft:air";
  system.currentTick = 15;
  tickJobs();
  assert(!jobs.has(job.player.id));
  assert(job.messages.some((m) =>
    m?.rawtext?.[1]?.with?.[0]?.includes("看板")));
  assert(job.temp.filter((t) => t.id === "minecraft:oak_fence").every((t) => dimension.getBlock(t.pos).isAir));
}

{
  const dimension = makeDimension();
  const job = start(dimension);
  system.currentTick = 15;
  tickJobs();
  assert.equal(job.phase, "build");
  const getBlock = dimension.getBlock.bind(dimension);
  dimension.getBlock = (pos) => pos.x === 0 && pos.y === 1 && pos.z === 0 ? undefined : getBlock(pos);
  system.currentTick = 20;
  tickJobs();
  assert(jobs.has(job.player.id));
  assert.equal(job.phase, "paused");
  assert.equal(job.pausedPhase, "build");
  assert(job.messages.includes("施主が不在になったので、建築を中断します。"));
  assert(job.temp.filter((t) => t.placed).every((t) => !getBlock(t.pos).isAir));
  assert(job.player.getDynamicProperty("nonax:paused_build"));
  context.BLUEPRINTS["nonax:test"] = {
    name: job.bp.name,
    signName: job.bp.signName,
    size: job.bp.size,
    blocks: [{ x: 0, y: 0, z: 0, id: "minecraft:stone" }]
  };
  jobs.clear();
  callbacks.playerSpawn({ player: job.player, initialSpawn: true });
  const restored = jobs.get(job.player.id);
  assert.equal(restored.phase, "paused");
  assert.equal(restored.pausedPhase, "build");
  assert.equal(restored.index, 0);
  dimension.getBlock = getBlock;
  system.currentTick = 40;
  tickJobs();
  assert.equal(restored.phase, "build");
  assert(job.messages.includes("建築を再開します"));
  assert(job.player.getDynamicProperty("nonax:paused_build"));
  system.currentTick = 45;
  tickJobs();
  assert(!jobs.has(job.player.id));
  assert(job.messages.some((message) => message.includes("完了")));
  assert.equal(job.player.getDynamicProperty("nonax:paused_build"), undefined);
}

{
  const dimension = makeDimension();
  const job = start(dimension);
  job.queue.push({ pos: { x: 1, y: 1, z: 0 }, id: "minecraft:stone" });
  system.currentTick = 15;
  tickJobs();
  system.currentTick = 20;
  tickJobs();
  assert.equal(job.phase, "build");
  assert.equal(job.index, 1);
  assert(job.player.getDynamicProperty("nonax:paused_build"));

  context.BLUEPRINTS["nonax:test"] = {
    name: job.bp.name,
    signName: job.bp.signName,
    size: job.bp.size,
    blocks: [
      { x: 0, y: 0, z: 0, id: "minecraft:stone" },
      { x: 1, y: 0, z: 0, id: "minecraft:stone" }
    ]
  };
  jobs.clear();
  callbacks.playerSpawn({ player: job.player, initialSpawn: true });
  const restored = jobs.get(job.player.id);
  assert.equal(restored.phase, "paused");
  assert.equal(restored.index, 1);
  system.currentTick = 40;
  tickJobs();
  assert.equal(restored.phase, "build");
  assert(job.messages.includes("建築を再開します"));
  system.currentTick = 45;
  tickJobs();
  assert(!jobs.has(job.player.id));
  assert.equal(job.player.getDynamicProperty("nonax:paused_build"), undefined);
  assert.equal(dimension.getBlock({ x: 1, y: 1, z: 0 }).typeId, "minecraft:stone");
}

{
  const dimension = makeDimension();
  const job = start(dimension);
  system.currentTick = 15;
  tickJobs();
  dimension.getBlock(job.queue[0].pos).typeId = "minecraft:chest";
  system.currentTick = 20;
  tickJobs();
  assert(!jobs.has(job.player.id));
  assert(job.messages.some((message) =>
    message?.rawtext?.[1]?.translate === "nonax.architect.conversation.cancelled_detail" &&
    message.rawtext[1].with?.[0] === "設置先に別のブロックが置かれました"));
}

{
  const dimension = makeDimension();
  const job = start(dimension);
  const sign = job.temp.find((t) => t.id === "minecraft:standing_sign");
  const block = dimension.getBlock(sign.pos);
  callbacks.break({ block, dimension });
  block.typeId = "minecraft:standing_sign";
  block.raw = JSON.parse(sign.front);
  block.back = sign.token;
  removeTemporaries(job);
  assert.equal(block.typeId, "minecraft:standing_sign");
}

{
  const dimension = makeDimension();
  const job = start(dimension);
  const sign = job.temp.find((t) => t.id === "minecraft:standing_sign");
  dimension.getBlock(sign.pos).back = "player text";
  removeTemporaries(job);
  assert.equal(dimension.getBlock(sign.pos).typeId, "minecraft:standing_sign");
}

{
  const dimension = makeDimension();
  const job = start(dimension);
  const sign = job.temp.find((t) => t.id === "minecraft:standing_sign");
  dimension.getBlock(sign.pos).raw = { rawtext: [{ text: "player text" }] };
  removeTemporaries(job);
  assert.equal(dimension.getBlock(sign.pos).typeId, "minecraft:standing_sign");
}

console.log("Site preparation tests passed");

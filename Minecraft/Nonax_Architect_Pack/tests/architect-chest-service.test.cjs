const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

class ItemStack {
  constructor(typeId, amount = 1) {
    this.typeId = typeId;
    this.amount = amount;
  }
}

const properties = new Map();
const jobs = new Map();
const cells = new Map();
const messages = [];
const spawned = [];
const posKey = (pos) => `${pos.x},${pos.y},${pos.z}`;
const world = {
  getDynamicProperty: (key) => properties.get(key),
  setDynamicProperty(key, value) {
    if (value === undefined) properties.delete(key);
    else properties.set(key, value);
  }
};
const system = { currentTick: 10, run: (callback) => callback() };
const BlockPermutation = { resolve: (typeId) => ({ type: { id: typeId } }) };
const dimension = {
  id: "minecraft:overworld",
  getBlock: (pos) => cells.get(posKey(pos)),
  spawnItem(item, pos) { spawned.push({ item, pos }); }
};

function blockAt(x, y, z, typeId = "minecraft:trapped_chest") {
  const storage = [];
  const block = {
    location: { x, y, z },
    dimension,
    typeId,
    setPermutation(permutation) { this.typeId = permutation.type.id; },
    getComponent(id) {
      if (id !== "minecraft:inventory") return undefined;
      return {
        container: {
          size: 54,
          getItem: (slot) => storage[slot],
          setItem: (slot, item) => { storage[slot] = item; }
        }
      };
    }
  };
  cells.set(posKey(block.location), block);
  return block;
}

const context = vm.createContext({
  world, system, ItemStack, BlockPermutation,
  notify: (player, message) => messages.push({ player, message }),
  console: { warn() {} }
});
const source = fs.readFileSync(
  path.join(__dirname, "../behavior_pack/Nonax_Architect_Pack/scripts/architect-chest.js"),
  "utf8"
).replace("export function createArchitectChestService", "function createArchitectChestService");
vm.runInContext(`${source}\nthis.create = createArchitectChestService;`, context);
const service = context.create({ world, system, ItemStack, BlockPermutation, notify: context.notify, jobs });
const player = { id: "player", getGameMode: () => "Survival" };

const floor = blockAt(0, 0, 0, "minecraft:stone");
service.capturePlacement({
  player, block: floor, blockFace: "East",
  itemStack: new ItemStack("nonax:architect_chest"), isFirstEvent: true
});
const first = blockAt(1, 0, 0);
service.placed({ player, block: first });
const openEvent = { player, block: first, cancel: false };
jobs.set("job", { dimension, phase: "build" });
assert.equal(openEvent.cancel, false);
const normalChest = blockAt(10, 0, 0, "minecraft:chest");
const normalOpen = { player, block: normalChest, cancel: false };
assert.equal(normalOpen.cancel, false);
jobs.clear();

system.currentTick++;
service.capturePlacement({
  player, block: first, blockFace: "East",
  itemStack: new ItemStack("nonax:architect_chest"), isFirstEvent: true
});
const second = blockAt(2, 0, 0);
service.placed({ player, block: second });
second.getComponent = first.getComponent.bind(first);
assert.equal(service.hasRegisteredChests(dimension), true);

const diamond = new ItemStack("minecraft:diamond", 8);
first.getComponent("minecraft:inventory").container.setItem(0, diamond);
second.getComponent("minecraft:inventory").container.setItem(1, new ItemStack("minecraft:emerald", 2));
assert.equal(service.countMaterial(dimension, "minecraft:emerald"), 2);
assert.equal(service.countMaterial(dimension, "minecraft:diamond"), 8);
assert(service.consumeMaterials(dimension, new Map([["minecraft:diamond", 3], ["minecraft:emerald", 2]])));
assert.equal(service.countMaterial(dimension, "minecraft:diamond"), 5);
assert.equal(service.countMaterial(dimension, "minecraft:emerald"), 0);

second.getComponent("minecraft:inventory").container.setItem(2, new ItemStack("minecraft:emerald", 2));
assert.equal(service.planMaterials(dimension,
  new Map([["minecraft:stone", 2]])).ok, true);
assert(service.consumeMaterials(dimension, new Map([["minecraft:stone", 2]])));
assert.equal(service.countMaterial(dimension, "minecraft:emerald"), 1);

second.getComponent("minecraft:inventory").container.setItem(2, new ItemStack("minecraft:emerald", 1));
assert.equal(service.planMaterials(dimension,
  new Map([["minecraft:stone", 2]])).ok, true);
second.getComponent("minecraft:inventory").container.setItem(2, undefined);

second.getComponent("minecraft:inventory").container.setItem(2, new ItemStack("minecraft:emerald", 2));
assert.equal(service.planMaterials(dimension,
  new Map([["minecraft:emerald", 2], ["minecraft:stone", 1]])).ok, false);
second.getComponent("minecraft:inventory").container.setItem(2, undefined);

const recoveredPlan = service.planMaterials(
  dimension,
  new Map([["minecraft:stone", 1]]),
  new Map([["minecraft:stone", 1]])
);
assert.equal(recoveredPlan.ok, true);
assert.equal(recoveredPlan.emeraldNeeded, 0);
assert.equal(recoveredPlan.shortages.size, 0);
assert.equal(service.canStoreMaterials(dimension,
  new Map([["minecraft:stone", 10]])), true);
assert(service.storeMaterials(dimension, new Map([["minecraft:stone", 10]])));
assert.equal(service.countMaterial(dimension, "minecraft:stone"), 10);

second.getComponent("minecraft:inventory").container.setItem(2, new ItemStack("minecraft:oak_log", 1));
const plankPlan = service.planMaterials(dimension,
  new Map([["minecraft:oak_planks", 4]]));
assert.equal(plankPlan.ok, true);
assert.equal(plankPlan.plan.get("minecraft:oak_log"), 1);
assert.equal(plankPlan.conversions[0].from, "minecraft:oak_log");
assert.equal(plankPlan.conversions[0].to, "minecraft:oak_planks");
assert.equal(plankPlan.conversions[0].used, 1);
assert.equal(plankPlan.conversions[0].produced, 4);
assert(service.prepareMaterials(dimension,
  new Map([["minecraft:oak_planks", 4]])));
assert.equal(service.countMaterial(dimension, "minecraft:oak_log"), 0);
assert.equal(service.countMaterial(dimension, "minecraft:oak_planks"), 4);

second.getComponent("minecraft:inventory").container.setItem(3, new ItemStack("minecraft:oak_log", 1));
const strippedPlan = service.planMaterials(dimension,
  new Map([["minecraft:stripped_oak_log", 1]]));
assert.equal(strippedPlan.ok, true);
assert.equal(strippedPlan.plan.get("minecraft:oak_log"), 1);
assert.equal(strippedPlan.conversions[0].produced, 1);
assert(service.prepareMaterials(dimension,
  new Map([["minecraft:stripped_oak_log", 1]])));
assert.equal(service.countMaterial(dimension, "minecraft:stripped_oak_log"), 1);

second.getComponent("minecraft:inventory").container.setItem(4, new ItemStack("minecraft:glass", 6));
const glassPanePlan = service.planMaterials(dimension,
  new Map([["minecraft:glass_pane", 1]]));
assert.equal(glassPanePlan.ok, true);
assert.deepEqual(
  { used: glassPanePlan.conversions[0].used, produced: glassPanePlan.conversions[0].produced },
  { used: 6, produced: 16 }
);
assert(service.prepareMaterials(dimension,
  new Map([["minecraft:glass_pane", 1]])));
assert.equal(service.countMaterial(dimension, "minecraft:glass"), 0);
assert.equal(service.countMaterial(dimension, "minecraft:glass_pane"), 16);

second.getComponent("minecraft:inventory").container.setItem(5, new ItemStack("minecraft:oak_planks", 6));
const stairsPlan = service.planMaterials(dimension,
  new Map([["minecraft:oak_stairs", 4]]));
assert.equal(stairsPlan.ok, true);
assert.deepEqual(
  { used: stairsPlan.conversions[0].used, produced: stairsPlan.conversions[0].produced },
  { used: 6, produced: 4 }
);
assert(service.prepareMaterials(dimension,
  new Map([["minecraft:oak_stairs", 4]])));
assert.equal(service.countMaterial(dimension, "minecraft:oak_stairs"), 4);

second.getComponent("minecraft:inventory").container.setItem(6, new ItemStack("minecraft:dark_oak_planks", 3));
const slabPlan = service.planMaterials(dimension,
  new Map([["minecraft:dark_oak_slab", 2]]));
assert.equal(slabPlan.ok, true);
assert.deepEqual(
  { used: slabPlan.conversions[0].used, produced: slabPlan.conversions[0].produced },
  { used: 3, produced: 6 }
);
assert(service.prepareMaterials(dimension,
  new Map([["minecraft:dark_oak_slab", 2]])));
assert.equal(service.countMaterial(dimension, "minecraft:dark_oak_planks"), 0);
assert.equal(service.countMaterial(dimension, "minecraft:dark_oak_slab"), 6);

second.getComponent("minecraft:inventory").container.setItem(7, new ItemStack("minecraft:stone", 6));
const stoneStairsPlan = service.planMaterials(dimension,
  new Map([["minecraft:normal_stone_stairs", 4]]));
assert.equal(stoneStairsPlan.ok, true);
assert.equal(stoneStairsPlan.conversions[0].from, "minecraft:stone");
assert.equal(stoneStairsPlan.conversions[0].used, 6);
assert(service.prepareMaterials(dimension,
  new Map([["minecraft:normal_stone_stairs", 4]])));
assert.equal(service.countMaterial(dimension, "minecraft:normal_stone_stairs"), 4);

second.getComponent("minecraft:inventory").container.setItem(8, new ItemStack("minecraft:brick_block", 3));
const brickSlabPlan = service.planMaterials(dimension,
  new Map([["minecraft:brick_slab", 2]]));
assert.equal(brickSlabPlan.ok, true);
assert.equal(brickSlabPlan.conversions[0].from, "minecraft:brick_block");
assert.equal(brickSlabPlan.conversions[0].used, 3);
assert(service.prepareMaterials(dimension,
  new Map([["minecraft:brick_slab", 2]])));
assert.equal(service.countMaterial(dimension, "minecraft:brick_slab"), 6);

second.getComponent("minecraft:inventory").container.setItem(9, new ItemStack("minecraft:deepslate_bricks", 3));
const deepslateSlabPlan = service.planMaterials(dimension,
  new Map([["minecraft:deepslate_brick_slab", 6]]));
assert.equal(deepslateSlabPlan.ok, true);
assert.equal(deepslateSlabPlan.conversions[0].from, "minecraft:deepslate_bricks");
assert.equal(deepslateSlabPlan.conversions[0].produced, 6);

second.getComponent("minecraft:inventory").container.setItem(4, new ItemStack("minecraft:emerald", 1));
assert(service.prepareMaterials(dimension,
  new Map([["minecraft:stone", 12]])));
assert.equal(service.countMaterial(dimension, "minecraft:stone"), 12);
assert.equal(service.countMaterial(dimension, "minecraft:emerald"), 0);

const breakEvent = { player, block: first, dimension, cancel: false };
service.beforeBreak(breakEvent);
assert.equal(breakEvent.cancel, true);
assert.equal(first.typeId, "minecraft:air");
assert(spawned.some((entry) => entry.item.typeId === "minecraft:diamond"));
assert(spawned.some((entry) => entry.item.typeId === "nonax:architect_chest"));

console.log("Architect chest service tests passed");

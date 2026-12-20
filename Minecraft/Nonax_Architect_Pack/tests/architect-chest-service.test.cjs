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
const service = context.create({ world, system, ItemStack, BlockPermutation, notify: context.notify });
const player = { id: "player", getGameMode: () => "Survival" };

const floor = blockAt(0, 0, 0, "minecraft:stone");
service.capturePlacement({
  player, block: floor, blockFace: "East",
  itemStack: new ItemStack("nonax:architect_chest"), isFirstEvent: true
});
const first = blockAt(1, 0, 0);
service.placed({ player, block: first });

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
assert.equal(service.countMaterial(dimension, "minecraft:emerald"), 0);

second.getComponent("minecraft:inventory").container.setItem(2, new ItemStack("minecraft:emerald", 1));
assert.equal(service.planMaterials(dimension,
  new Map([["minecraft:stone", 2]])).ok, false);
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

const breakEvent = { player, block: first, dimension, cancel: false };
service.beforeBreak(breakEvent);
assert.equal(breakEvent.cancel, true);
assert.equal(first.typeId, "minecraft:air");
assert(spawned.some((entry) => entry.item.typeId === "minecraft:diamond"));
assert(spawned.some((entry) => entry.item.typeId === "nonax:architect_chest"));

console.log("Architect chest service tests passed");

const LEDGER = "nonax:architect_chest_ledger";
const ITEM = "nonax:architect_chest";
const BLOCK = "minecraft:trapped_chest";
const OFFSETS = {
  North: [0, 0, -1], South: [0, 0, 1], East: [1, 0, 0],
  West: [-1, 0, 0], Up: [0, 1, 0], Down: [0, -1, 0]
};
const LOG = "[nonax:chest]";

export function createArchitectChestService({ world, system, ItemStack, BlockPermutation, notify }) {
  const pending = new Map();
  const key = (pos) => `${pos.dimension}:${pos.x},${pos.y},${pos.z}`;
  const positionOf = (block) => ({ dimension: block.dimension.id, ...block.location });

  function read() {
    const raw = world.getDynamicProperty(LEDGER);
    if (raw === undefined) return { version: 1, positions: [] };
    const data = JSON.parse(raw);
    if (!data || data.version !== 1 || !Array.isArray(data.positions)) throw new Error("invalid architect chest ledger");
    const unique = new Set();
    for (const pos of data.positions) {
      if (typeof pos?.dimension !== "string" ||
          ![pos.x, pos.y, pos.z].every(Number.isInteger) || unique.has(key(pos))) {
        throw new Error("invalid architect chest position");
      }
      unique.add(key(pos));
    }
    return data;
  }

  function save(data) {
    world.setDynamicProperty(LEDGER, data.positions.length ? JSON.stringify(data) : undefined);
  }

  function tracked(data, pos) {
    return data.positions.some((entry) => key(entry) === key(pos));
  }

  function hasPartner(data, block) {
    const pos = positionOf(block);
    for (const other of [
      { ...pos, x: pos.x - 1 }, { ...pos, x: pos.x + 1 },
      { ...pos, z: pos.z - 1 }, { ...pos, z: pos.z + 1 }
    ]) {
      if (!tracked(data, other)) continue;
      if (block.dimension.getBlock(other)?.typeId === BLOCK) return true;
    }
    return false;
  }

  function capturePlacement(event) {
    const { player, block, itemStack, blockFace } = event;
    if (!player || !block || itemStack?.typeId !== ITEM || event.isFirstEvent === false) return;
    const offset = OFFSETS[blockFace];
    if (!offset) {
      event.cancel = true;
      notify(player, "§c棟梁のチェストの設置面を確認できません。");
      return;
    }
    const clicked = block.location;
    pending.set(player.id, {
      tick: system.currentTick,
      dimension: block.dimension.id,
      position: key({
        dimension: block.dimension.id,
        x: clicked.x + offset[0],
        y: clicked.y + offset[1],
        z: clicked.z + offset[2]
      })
    });
  }

  function placed(event) {
    if (event.block.typeId !== BLOCK) return;
    const captured = pending.get(event.player.id);
    pending.delete(event.player.id);
    if (!captured || system.currentTick - captured.tick < 0 || system.currentTick - captured.tick > 1) return;
    const pos = positionOf(event.block);
    if (captured.dimension !== pos.dimension || captured.position !== key(pos)) return;
    try {
      const data = read();
      if (tracked(data, pos)) return;
      data.positions.push(pos);
      save(data);
      console.warn(`${LOG} placed: pos=${key(pos)} large=${hasPartner(data, event.block)}`);
    } catch (error) {
      console.warn(`${LOG} placement failed: ${error}`);
      notify(event.player, "§c棟梁のチェストの状態を保存できませんでした。");
    }
  }

  function loadedContainers(dimension) {
    const data = read();
    const containers = [];
    const positions = new Map(data.positions
      .filter((pos) => pos.dimension === dimension.id)
      .map((pos) => [key(pos), pos]));
    const consumed = new Set();
    for (const pos of data.positions) {
      if (pos.dimension !== dimension.id) continue;
      const posKey = key(pos);
      if (consumed.has(posKey)) continue;
      const partner = [
        { ...pos, x: pos.x - 1 }, { ...pos, x: pos.x + 1 },
        { ...pos, z: pos.z - 1 }, { ...pos, z: pos.z + 1 }
      ].map((candidate) => positions.get(key(candidate)))
        .find((candidate) => candidate && dimension.getBlock(candidate)?.typeId === BLOCK);
      if (partner) {
        consumed.add(key(partner));
        consumed.add(posKey);
      }
      const block = dimension.getBlock(pos);
      if (!block || block.typeId !== BLOCK) continue;
      const container = block.getComponent("minecraft:inventory")?.container;
      if (!container) continue;
      containers.push(container);
    }
    return containers;
  }

  function countMaterial(dimension, typeId) {
    let count = 0;
    for (const container of loadedContainers(dimension)) {
      for (let slot = 0; slot < container.size; slot++) {
        const item = container.getItem(slot);
        if (item?.typeId === typeId) count += item.amount;
      }
    }
    return count;
  }

  function hasRegisteredChests(dimension) {
    return loadedContainers(dimension).length > 0;
  }

  function nearestAccessPoint(dimension, from) {
    const data = read();
    let best;
    for (const pos of data.positions) {
      if (pos.dimension !== dimension.id) continue;
      const chest = dimension.getBlock(pos);
      if (!chest || chest.typeId !== BLOCK) continue;
      for (const offset of [
        [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1]
      ]) {
        const x = pos.x + offset[0], y = pos.y, z = pos.z + offset[2];
        const floor = dimension.getBlock({ x, y: y - 1, z });
        const feet = dimension.getBlock({ x, y, z });
        const head = dimension.getBlock({ x, y: y + 1, z });
        if (!floor || floor.isAir || floor.isLiquid || !feet?.isAir || !head?.isAir) continue;
        const target = { x: x + 0.5, y, z: z + 0.5 };
        const dx = from.x - target.x, dy = from.y - target.y, dz = from.z - target.z;
        const distance = dx * dx + dy * dy + dz * dz;
        if (!best || distance < best.distance) best = { target, distance, chestPos: pos };
      }
    }
    return best;
  }

  function planMaterials(dimension, requirements, recovered = new Map()) {
    const plan = new Map();
    const shortages = new Map();
    let emeraldNeeded = 0;
    for (const [typeId, amount] of requirements) {
      if (amount <= 0) continue;
      const available = countMaterial(dimension, typeId) + (recovered.get(typeId) ?? 0);
      const direct = Math.min(available, amount);
      if (direct) plan.set(typeId, direct);
      const missing = amount - direct;
      if (missing) {
        shortages.set(typeId, missing);
        emeraldNeeded += missing;
      }
    }
    const emeraldAvailable = countMaterial(dimension, "minecraft:emerald") +
      (recovered.get("minecraft:emerald") ?? 0);
    const emeraldDirect = plan.get("minecraft:emerald") ?? 0;
    const emeraldSubstituteAvailable = Math.max(0, emeraldAvailable - emeraldDirect);
    if (emeraldSubstituteAvailable < emeraldNeeded) {
      return { ok: false, emeraldNeeded, emeraldAvailable: emeraldSubstituteAvailable, plan, shortages };
    }
    if (emeraldNeeded) {
      plan.set("minecraft:emerald",
        (plan.get("minecraft:emerald") ?? 0) + emeraldNeeded);
    }
    return { ok: true, emeraldNeeded, emeraldAvailable: emeraldSubstituteAvailable, plan, shortages };
  }

  function canStoreMaterials(dimension, materials) {
    const remaining = new Map(materials);
    for (const container of loadedContainers(dimension)) {
      let emptySlots = 0;
      for (let slot = 0; slot < container.size; slot++) {
        const item = container.getItem(slot);
        if (!item) {
          emptySlots++;
          continue;
        }
        const amount = remaining.get(item.typeId) ?? 0;
        if (amount <= 0) continue;
        const stored = Math.min(amount, Math.max(0, (item.maxAmount ?? 64) - item.amount));
        if (stored) remaining.set(item.typeId, amount - stored);
      }
      for (const [typeId, amount] of remaining) {
        if (!emptySlots || amount <= 0) continue;
        const maxAmount = new ItemStack(typeId, 1).maxAmount ?? 64;
        const used = Math.min(emptySlots, Math.ceil(amount / maxAmount));
        const stored = Math.min(amount, used * maxAmount);
        remaining.set(typeId, amount - stored);
        emptySlots -= used;
      }
    }
    return [...remaining.values()].every((amount) => amount <= 0);
  }

  function storeMaterials(dimension, materials) {
    if (!canStoreMaterials(dimension, materials)) return false;
    const remaining = new Map(materials);
    const snapshots = [];
    try {
      for (const container of loadedContainers(dimension)) {
        for (let slot = 0; slot < container.size && remaining.size; slot++) {
          const item = container.getItem(slot);
          if (!item) {
            for (const [typeId, needed] of remaining) {
              if (needed <= 0) continue;
              const maxAmount = new ItemStack(typeId, 1).maxAmount ?? 64;
              const stored = Math.min(maxAmount, needed);
              snapshots.push({ container, slot, item: undefined });
              container.setItem(slot, new ItemStack(typeId, stored));
              if (needed === stored) remaining.delete(typeId);
              else remaining.set(typeId, needed - stored);
              break;
            }
            continue;
          }
          const amount = remaining.get(item.typeId) ?? 0;
          const stored = Math.min(amount, Math.max(0, (item.maxAmount ?? 64) - item.amount));
          if (!stored) continue;
          snapshots.push({ container, slot, item });
          container.setItem(slot, new ItemStack(item.typeId, item.amount + stored));
          if (amount === stored) remaining.delete(item.typeId);
          else remaining.set(item.typeId, amount - stored);
        }
      }
      if (remaining.size) throw new Error("chest changed while storing cleared blocks");
      return true;
    } catch (error) {
      for (const snapshot of snapshots.reverse()) {
        snapshot.container.setItem(snapshot.slot, snapshot.item);
      }
      console.warn(`${LOG} cleared block storage rolled back: ${error}`);
      return false;
    }
  }

  function consumeMaterials(dimension, requirements) {
    const result = planMaterials(dimension, requirements);
    if (!result.ok) return false;
    const needed = new Map(result.plan);

    const snapshots = [];
    try {
      for (const container of loadedContainers(dimension)) {
        for (let slot = 0; slot < container.size && needed.size; slot++) {
          const item = container.getItem(slot);
          const amount = needed.get(item?.typeId);
          if (!amount) continue;
          const taken = Math.min(amount, item.amount);
          snapshots.push({ container, slot, typeId: item.typeId, amount: item.amount });
          container.setItem(slot, taken < item.amount
            ? new ItemStack(item.typeId, item.amount - taken)
            : undefined);
          const remaining = amount - taken;
          if (remaining) needed.set(item.typeId, remaining);
          else needed.delete(item.typeId);
        }
      }
      if (needed.size) throw new Error("material changed during consumption");
      return true;
    } catch (error) {
      for (const snapshot of snapshots.reverse()) {
        snapshot.container.setItem(snapshot.slot,
          new ItemStack(snapshot.typeId, snapshot.amount));
      }
      console.warn(`${LOG} material consumption rolled back: ${error}`);
      return false;
    }
  }

  function beforeBreak(event) {
    if (event.block.typeId !== BLOCK) return;
    const pos = positionOf(event.block);
    try {
      const data = read();
      if (!tracked(data, pos)) return;
      event.cancel = true;
      const { player, block, dimension } = event;
      system.run(() => {
        try {
          const current = dimension.getBlock(block.location);
          if (!current || current.typeId !== BLOCK) throw new Error("chest is unavailable");
          const container = current.getComponent("minecraft:inventory")?.container;
          const items = [];
          if (container) {
            for (let slot = 0; slot < container.size; slot++) {
              const item = container.getItem(slot);
              if (!item) continue;
              items.push(item);
              container.setItem(slot, undefined);
            }
          }
          const latest = read();
          latest.positions = latest.positions.filter((entry) => key(entry) !== key(pos));
          save(latest);
          current.setPermutation(BlockPermutation.resolve("minecraft:air"));
          for (const item of items) dimension.spawnItem(item, {
            x: current.location.x + 0.5, y: current.location.y + 0.5, z: current.location.z + 0.5
          });
          if (player.getGameMode() !== "Creative") dimension.spawnItem(new ItemStack(ITEM, 1), {
            x: current.location.x + 0.5, y: current.location.y + 0.5, z: current.location.z + 0.5
          });
          console.warn(`${LOG} recovered: pos=${key(pos)} items=${items.length}`);
        } catch (error) {
          console.warn(`${LOG} recovery failed: ${error}`);
          notify(player, "§c棟梁のチェストを安全に回収できませんでした。");
        }
      });
    } catch (error) {
      event.cancel = true;
      console.warn(`${LOG} break check failed: ${error}`);
      notify(event.player, "§c棟梁のチェストの状態を確認できませんでした。");
    }
  }

  return {
    capturePlacement, placed, beforeBreak, countMaterial, planMaterials, consumeMaterials,
    canStoreMaterials, storeMaterials, hasRegisteredChests, nearestAccessPoint
  };
}

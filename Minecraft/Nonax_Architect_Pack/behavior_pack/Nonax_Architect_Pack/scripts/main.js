import { world, system, BlockPermutation, StructureSaveMode, ItemStack } from "@minecraft/server";
import { BLUEPRINTS, validateBlueprint } from "./blueprints.js";
import { quarterTurnsFromFacing, rotateBlueprint, placeOriginAhead } from "./rotation.js";
import { createWorkbenchService } from "./workbench-service.js";
import { createArchitectChestService } from "./architect-chest.js";

const LOG = "[nonax:architect]";
const PLACE_INTERVAL_TICKS = 5;
const CELEBRATION_TICKS = 60;
const CELEBRATION_PROPERTY = "nonax:celebrating";
const CARPENTER_RECOVERY = "nonax:carpenter_recovery";
const CARPENTER_MARKER = "nonax:carpenter_marker";
const PENDING_TEMP_CLEANUP = "nonax:pending_temp_cleanup";
const PAUSED_BUILD = "nonax:paused_build";
const PAUSE_RETRY_TICKS = 20;
const MATERIAL_RECHECK_TICKS = 100;
const DIALOGUE_INTERVAL_TICKS = 600;
const MATERIAL_FETCH_INTERVAL_TICKS = 600;
const MATERIAL_FETCH_TIMEOUT_TICKS = 300;
const CARPENTER_TRAVEL_TIMEOUT = 60;
const CARPENTER_LIMITS = [1, 1, 2, 3, 4];
const FACE_OFFSETS = {
  North: { x: 0, y: 0, z: -1 },
  East: { x: 1, y: 0, z: 0 },
  South: { x: 0, y: 0, z: 1 },
  West: { x: -1, y: 0, z: 0 },
  Up: { x: 0, y: 1, z: 0 },
  Down: { x: 0, y: -1, z: 0 }
};

// プレイヤーIDごとの進行中ジョブ
const jobs = new Map();
const structureSelections = new Map();
let timerId = undefined;

const STRUCTURE_MAX_AXIS = 64;
const STRUCTURE_MAX_VOLUME = 32768;
const BLUEPRINT_HAMMER_TYPE = "nonax:blueprint_hammer";

function notify(player, message) {
  try {
    player.sendMessage(message);
  } catch (e) {
    console.warn(`${LOG} sendMessage failed: ${e}`);
  }
}

function getStructureNamePart(player) {
  const name = player.name.toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 32);
  if (name) return name;
  let hash = 0;
  for (const char of player.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `player_${hash.toString(36)}`;
}

function nextStructureId(player) {
  const manager = world.structureManager;
  const existing = new Set([...manager.getWorldStructureIds(), ...manager.getPackStructureIds()]);
  const prefix = `nonax:${getStructureNamePart(player)}_`;
  let number = 1;
  while (existing.has(`${prefix}${number}`)) number++;
  return `${prefix}${number}`;
}

function captureSelectedStructure(player, start, end, dimension) {
  const from = {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    z: Math.min(start.z, end.z)
  };
  const to = {
    x: Math.max(start.x, end.x),
    y: Math.max(start.y, end.y),
    z: Math.max(start.z, end.z)
  };
  const size = { x: to.x - from.x + 1, y: to.y - from.y + 1, z: to.z - from.z + 1 };
  const volume = size.x * size.y * size.z;
  if (size.x > STRUCTURE_MAX_AXIS || size.y > STRUCTURE_MAX_AXIS || size.z > STRUCTURE_MAX_AXIS) {
    notify(player, `§c範囲の各辺は最大 ${STRUCTURE_MAX_AXIS} ブロックです。`);
    return;
  }
  if (volume > STRUCTURE_MAX_VOLUME) {
    notify(player, `§c範囲が大きすぎます（最大 ${STRUCTURE_MAX_VOLUME} ブロック）。`);
    return;
  }

  let occupied = 0;
  try {
    for (let x = from.x; x <= to.x; x++) {
      for (let y = from.y; y <= to.y; y++) {
        for (let z = from.z; z <= to.z; z++) {
          const block = dimension.getBlock({ x, y, z });
          if (!block) {
            notify(player, "§c選択範囲が読み込まれていません。範囲を読み込んでから選び直してください。");
            return;
          }
          if (!block.isAir) occupied++;
        }
      }
    }
  } catch (e) {
    console.warn(`${LOG} structure validation error: ${e}`);
    notify(player, "§c範囲を検証できませんでした。");
    return;
  }
  if (occupied === 0) {
    notify(player, "§c選択範囲にブロックがありません。");
    return;
  }

  try {
    const id = nextStructureId(player);
    world.structureManager.createFromWorld(id, dimension, from, to, {
      includeBlocks: true,
      includeEntities: false,
      saveMode: StructureSaveMode.World
    });
    console.warn(`${LOG} structure captured: id=${id} size=${size.x}x${size.y}x${size.z} blocks=${occupied}`);
    notify(player, `§a構造をワールドに保存しました: ${id}`);
    notify(player, `§7サイズ ${size.x}x${size.y}x${size.z}、ブロック ${occupied} 個。構造ブロックの保存・エクスポートでファイル名「${id.slice(id.indexOf(":") + 1)}」を指定してください。`);
  } catch (e) {
    console.warn(`${LOG} structure capture failed: ${e}`);
    notify(player, "§c構造の保存に失敗しました。Content Log を確認してください。");
  }
}

function handleBlueprintHammer(player, point, dimension) {
  try {
    if (player.getGameMode() !== "Creative") {
      structureSelections.delete(player.id);
      notify(player, "§c設計ハンマーはクリエイティブでのみ使用できます。");
      return;
    }

    const current = structureSelections.get(player.id);
    if (!current || current.dimension.id !== dimension.id) {
      structureSelections.set(player.id, { point, dimension });
      notify(player, `§e起点を選択しました: ${point.x}, ${point.y}, ${point.z}。終点を選んでください。`);
      return;
    }

    structureSelections.delete(player.id);
    captureSelectedStructure(player, current.point, point, current.dimension);
  } catch (e) {
    structureSelections.delete(player.id);
    console.warn(`${LOG} blueprint hammer error: ${e}`);
    notify(player, "§c設計ハンマーの処理に失敗しました。Content Log を確認してください。");
  }
}

function isDeferredDecoration(id) {
  const name = shortId(id);
  return name === "frame" || name === "glow_frame" ||
    name === "torch" || name.endsWith("_torch") ||
    name === "lantern" || name.endsWith("_lantern") ||
    name === "wooden_door" || name.endsWith("_door") ||
    name === "trapdoor" || name.endsWith("_trapdoor") ||
    name.endsWith("_pressure_plate");
}

function isDoor(id) {
  const name = shortId(id);
  return name === "wooden_door" || name.endsWith("_door");
}

function constructionMaterialId(id, states) {
  if (id === AIR) return undefined;
  if (isDoor(id) && (states?.upper_block_bit === true || states?.upper_block_bit === 1)) return undefined;
  return id;
}

function orderStructureBlocks(blocks) {
  const byPosition = new Map(blocks.map((block) => [`${block.x},${block.y},${block.z}`, block]));
  const ordered = [];
  const pairedUpper = new Set();
  const stage = (block) => !isDeferredDecoration(block.id) ? 0
    : isDoor(block.id) || shortId(block.id).endsWith("trapdoor") ? 1 : 2;
  blocks.sort((a, b) => stage(a) - stage(b) || a.y - b.y || a.x - b.x || a.z - b.z);
  for (const block of blocks) {
    if (!isDoor(block.id)) {
      ordered.push(block);
      continue;
    }

    const upper = block.states?.upper_block_bit;
    if (upper !== false && upper !== true && upper !== 0 && upper !== 1) {
      return { error: `ドアの上下状態が不正です (${block.x}, ${block.y}, ${block.z})` };
    }
    if (upper === true || upper === 1) {
      if (!pairedUpper.has(block)) return { error: `ドアの下半分がありません (${block.x}, ${block.y}, ${block.z})` };
      continue;
    }
    const other = byPosition.get(`${block.x},${block.y + 1},${block.z}`);
    const otherUpper = other?.states?.upper_block_bit;
    if (!other || other.id !== block.id || (otherUpper !== true && otherUpper !== 1)) {
      return { error: `ドアの上半分がありません (${block.x}, ${block.y}, ${block.z})` };
    }
    pairedUpper.add(other);
    ordered.push(block, other);
  }
  return { blocks: ordered };
}

function loadBlueprint(blueprintId) {
  const definition = BLUEPRINTS[blueprintId];
  if (!definition) return { error: "設計図が見つかりません。" };
  if (!definition.structureSuffix) return { blueprint: definition };

  try {
    const ids = world.structureManager.getPackStructureIds();
    const suffix = definition.structureSuffix.toLowerCase();
    const structureId = ids.find((id) => id.toLowerCase() === suffix || id.toLowerCase().endsWith(`:${suffix}`));
    if (!structureId) {
      console.warn(`${LOG} pack structure not found: suffix=${suffix} ids=${ids.join(",")}`);
      return { error: `構造データがパック内にありません (${suffix})` };
    }

    const structure = world.structureManager.get(structureId);
    if (!structure || !structure.isValid) return { error: `構造データを読み込めません (${structureId})` };
    const size = structure.size;
    const volume = size.x * size.y * size.z;
    if (![size.x, size.y, size.z].every((axis) => Number.isInteger(axis) && axis > 0 && axis <= STRUCTURE_MAX_AXIS)) {
      return { error: `構造データの寸法が不正です (${size.x}x${size.y}x${size.z})` };
    }
    if (volume > STRUCTURE_MAX_VOLUME) return { error: `構造データが大きすぎます (${volume} ブロック)` };

    const blocks = [];
    for (let y = 0; y < size.y; y++) {
      for (let x = 0; x < size.x; x++) {
        for (let z = 0; z < size.z; z++) {
          const permutation = structure.getBlockPermutation({ x, y, z });
          if (!permutation || permutation.type.id === "minecraft:air") continue;
          const block = { x, y, z, id: permutation.type.id };
          const states = permutation.getAllStates();
          if (states && Object.keys(states).length > 0) block.states = states;
          blocks.push(block);
        }
      }
    }
    const ordered = orderStructureBlocks(blocks);
    if (ordered.error) return ordered;
    const blueprint = { ...definition, size, blocks: ordered.blocks };
    return { blueprint, structureId };
  } catch (e) {
    console.warn(`${LOG} blueprint structure load error (${blueprintId}): ${e}`);
    return { error: "構造データの読み込みに失敗しました。" };
  }
}

function isNight() {
  try {
    const t = world.getTimeOfDay();
    return t >= 12000 && t < 23000;
  } catch (e) {
    return false;
  }
}

// 設計図の外周 1 ブロック外側に、地面の高さで柵の囲いを作る。夜間は四隅の柵の上にランタンを置く。
// 空気でない座標は仮設物の対象から外し、既存ブロックは上書きしない。
function planTemporaries(dimension, bp, origin) {
  const temp = [];
  const night = isNight();
  const x0 = origin.x - 1, x1 = origin.x + bp.size.x;
  const z0 = origin.z - 1, z1 = origin.z + bp.size.z;
  const y = origin.y;
  const consider = (x, yy, z, id) => {
    const block = dimension.getBlock({ x, y: yy, z });
    if (!block) throw new Error(`仮設物の位置が読み込まれていません (${x}, ${yy}, ${z})`);
    if (block.isAir) temp.push({ pos: { x, y: yy, z }, id });
  };
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      if (x !== x0 && x !== x1 && z !== z0 && z !== z1) continue;
      consider(x, y, z, TEMP_FENCE);
      const isCorner = (x === x0 || x === x1) && (z === z0 || z === z1);
      if (night && isCorner) consider(x, y + 1, z, TEMP_LANTERN);
    }
  }
  planScaffolding(dimension, bp, origin, temp, x0 - 1, x1 + 1, z0 - 1, z1 + 1);
  return temp;
}

// 高さのある建築では、四隅の外側に足場の柱を立てる。柱は建築が各段に達したときに 1 段ずつ伸ばす。
// 足場の根元に支えとなるブロックがない場合や、途中に空気でない座標がある場合は、その柱（段）を作らない。
function planScaffolding(dimension, bp, origin, temp, xa, xb, za, zb) {
  if (bp.size.y < SCAFFOLD_MIN_HEIGHT) return;
  for (const [x, z] of [[xa, za], [xa, zb], [xb, za], [xb, zb]]) {
    const ground = dimension.getBlock({ x, y: origin.y - 1, z });
    if (!ground || ground.isAir || ground.isLiquid) continue;
    for (let layer = 0; layer < bp.size.y; layer++) {
      const pos = { x, y: origin.y + layer, z };
      const block = dimension.getBlock(pos);
      if (!block || !block.isAir) break;
      temp.push({ pos, id: TEMP_SCAFFOLD, layer });
    }
  }
}

function placeScaffolding(job, layer) {
  for (const t of job.temp) {
    if (t.layer === undefined || t.layer > layer || t.tried) continue;
    try {
      if (job.carpenters?.length) {
        const below = t.layer === 0 ? undefined : job.temp.find((entry) =>
          entry.id === TEMP_SCAFFOLD && entry.pos.x === t.pos.x &&
          entry.pos.z === t.pos.z && entry.layer === t.layer - 1);
        if (t.layer > 0 && !below?.placed) continue;
        const reserved = [
          ...job.carpenters.filter((actor, index) => {
            const column = job.carpenterColumns?.[index];
            return actor.isValid && actor.dimension.id === job.dimension.id &&
              (job.carpenterMoves || !column || column.x !== t.pos.x || column.z !== t.pos.z);
          }).map((actor) => actor.location),
          ...(job.carpenterMoves?.targets ?? [])
        ];
        if (reserved.some((pos) => Math.abs(pos.x - (t.pos.x + 0.5)) < 0.8 &&
            Math.abs(pos.z - (t.pos.z + 0.5)) < 0.8 &&
            pos.y < t.pos.y + 1 && pos.y + 1.9 > t.pos.y)) continue;
      }
      t.tried = true;
      const block = job.dimension.getBlock(t.pos);
      if (block && block.isAir) {
        block.setPermutation(BlockPermutation.resolve(t.id));
        t.placed = true;
      }
    } catch (e) {
      console.warn(`${LOG} scaffold place error: ${e}`);
    }
  }
}

function planSign(dimension, bp, origin, facing) {
  const x0 = origin.x - 1, x1 = origin.x + bp.size.x;
  const z0 = origin.z - 1, z1 = origin.z + bp.size.z;
  const y = origin.y;
  const sides = ["north", "east", "south", "west"];
  const preferred = Math.abs(facing.x) > Math.abs(facing.z)
    ? (facing.x > 0 ? "west" : "east")
    : (facing.z > 0 ? "north" : "south");
  const directions = { north: 8, east: 12, south: 0, west: 4 };
  const start = sides.indexOf(preferred);
  for (let i = 0; i < sides.length; i++) {
    const side = sides[(start + i) % sides.length];
    const horizontal = side === "north" || side === "south";
    const center = horizontal ? Math.floor((x0 + x1) / 2) : Math.floor((z0 + z1) / 2);
    for (const delta of [0, -1, 1]) {
      const axis = center + delta;
      if (axis <= (horizontal ? x0 : z0) || axis >= (horizontal ? x1 : z1)) continue;
      const pos = horizontal
        ? { x: axis, y, z: side === "north" ? z0 - 1 : z1 + 1 }
        : { x: side === "west" ? x0 - 1 : x1 + 1, y, z: axis };
      const block = dimension.getBlock(pos);
      const ground = dimension.getBlock({ x: pos.x, y: y - 1, z: pos.z });
      if (block && block.isAir && ground && !ground.isAir && !ground.isLiquid && !isPlant(ground.typeId)) {
        return { pos, id: TEMP_SIGN, direction: directions[side], side, preferred, delta };
      }
    }
  }
  return undefined;
}

function placeTemporaries(job) {
  for (const t of job.temp) {
    if (t.layer !== undefined) continue;
    const block = job.dimension.getBlock(t.pos);
    if (!block || !block.isAir) throw new Error(`仮設物の設置先が使用できません (${t.pos.x}, ${t.pos.y}, ${t.pos.z})`);
    block.setPermutation(BlockPermutation.resolve(t.id));
    t.placed = true;
    if (block.typeId !== t.id) throw new Error(`仮設物を設置できません (${t.pos.x}, ${t.pos.y}, ${t.pos.z})`);
  }
}

function placeSiteSign(job, sign) {
  const block = job.dimension.getBlock(sign.pos);
  const ground = job.dimension.getBlock({ x: sign.pos.x, y: sign.pos.y - 1, z: sign.pos.z });
  if (!block || !block.isAir || !ground || ground.isAir || ground.isLiquid || isPlant(ground.typeId)) {
    throw new Error(`看板の設置先が使用できません (${sign.pos.x}, ${sign.pos.y}, ${sign.pos.z})`);
  }
  job.temp.push(sign);
  sign.pending = true;
  block.setPermutation(BlockPermutation.resolve(sign.id, { ground_sign_direction: sign.direction }));
  sign.placed = true;
  if (block.typeId !== sign.id) throw new Error("立て看板を設置できません");
  const component = block.getComponent("minecraft:sign");
  if (!component) throw new Error("立て看板の文字を設定できません");
  const text = { rawtext: [{ translate: "nonax.site.building" }, { text: "\n" }, { translate: job.bp.signName }] };
  component.setText(text);
  const storedText = component.getRawText();
  if (!storedText?.rawtext?.some((part) => part.translate === job.bp.signName) ||
      !storedText.rawtext.some((part) => part.translate === "nonax.site.building")) {
    throw new Error("立て看板の文字を確認できません");
  }
  sign.front = JSON.stringify(storedText);
  sign.token = `${system.currentTick.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  component.setText(sign.token, "Back");
  if (component.getText("Back") !== sign.token) throw new Error("立て看板の識別情報を確認できません");
  sign.pending = false;
}

function signMatches(component, sign) {
  return component && !component.isWaxed && component.getText("Back") === sign.token &&
    JSON.stringify(component.getRawText()) === sign.front;
}

function forgetChangedTemporary(event) {
  const pos = event.block.location;
  for (const job of jobs.values()) {
    if (job.dimension.id !== event.dimension.id) continue;
    for (const t of job.temp) {
      if (t.placed && t.pos.x === pos.x && t.pos.y === pos.y && t.pos.z === pos.z) t.placed = false;
    }
    if (job.phase === "paused") savePausedBuild(job);
  }
  try {
    const pending = readPendingTemporaries();
    const remaining = pending.filter((entry) => entry.dimension !== event.dimension.id ||
      entry.temp.pos.x !== pos.x || entry.temp.pos.y !== pos.y || entry.temp.pos.z !== pos.z);
    if (remaining.length !== pending.length) savePendingTemporaries(remaining);
  } catch (e) {
    console.warn(`${LOG} pending temporary edit reconciliation error: ${e}`);
  }
}

function handlePlayerBreakBlock(event) {
  const pos = event.block.location;
  const affected = [];
  for (const job of jobs.values()) {
    if (job.phase === "celebrating" || job.dimension.id !== event.dimension.id) continue;
    const sign = job.temp.find((entry) =>
      entry.id === TEMP_SIGN && entry.placed &&
      entry.pos.x === pos.x && entry.pos.y === pos.y && entry.pos.z === pos.z);
    if (sign) affected.push(job);
  }
  forgetChangedTemporary(event);
  for (const job of affected) {
    job.cancelledBySiteSign = true;
    console.warn(`${LOG} site sign broken by player: player=${event.player?.id ?? "unknown"} index=${job.index}`);
    finishJob(job, false, "建築看板が破壊されました");
  }
}

function readPendingTemporaries() {
  const raw = world.getDynamicProperty(PENDING_TEMP_CLEANUP);
  if (raw === undefined) return [];
  const pending = JSON.parse(raw);
  if (!Array.isArray(pending)) throw new Error("invalid pending temporary cleanup");
  return pending;
}

function savePendingTemporaries(pending) {
  world.setDynamicProperty(PENDING_TEMP_CLEANUP, pending.length ? JSON.stringify(pending) : undefined);
}

function readPausedBuild(player) {
  if (typeof player?.getDynamicProperty !== "function") return undefined;
  const raw = player.getDynamicProperty(PAUSED_BUILD);
  if (raw === undefined) return undefined;
  const record = JSON.parse(raw);
  if (!record || ![1, 2].includes(record.version) || record.playerId !== player.id ||
      typeof record.blueprintId !== "string" || typeof record.dimensionId !== "string" ||
      !record.origin || !record.facing || !Number.isInteger(record.index) ||
      !Number.isInteger(record.levelIndex) || !record.position ||
      !Array.isArray(record.temp) ||
      !["level", "build", "verify"].includes(record.phase)) {
    throw new Error("invalid paused build");
  }
  return record;
}

function savePausedBuild(job) {
  if (typeof job.player?.setDynamicProperty !== "function") return;
  try {
    const position = job.pausePosition ??
      (job.pausedPhase === "level" || job.phase === "level"
        ? job.levelOps?.[job.levelIndex]?.pos
        : job.queue?.[job.index]?.pos) ??
      job.origin;
    const record = {
      version: 2,
      playerId: job.player.id,
      blueprintId: job.blueprintId,
      blueprintConsumed: Boolean(job.blueprintConsumed),
      dimensionId: job.dimension.id,
      origin: job.origin,
      facing: job.facing,
      phase: job.pausedPhase ?? job.phase,
      position,
      index: job.index,
      levelIndex: job.levelIndex ?? 0,
      temp: job.temp ?? [],
      architectId: job.architect?.id,
      carpenterIds: job.carpenters?.map((actor) => actor.id) ?? [],
      carpenterGround: job.carpenterGround ?? [],
      carpenterPositions: job.carpenterPositions ?? [],
      carpenterGroundOnly: job.carpenterGroundOnly ? [...job.carpenterGroundOnly] : [],
      carriedMaterials: job.carriedMaterials ? [...job.carriedMaterials] : [],
      levelUndo: compactLevelUndo(job.levelUndo ?? []),
      carpenterRank: job.carpenterRank,
      scaffoldLayer: job.scaffoldLayer ?? -1,
      buildSpeed: job.buildSpeed
    };
    const serialized = JSON.stringify(record);
    if (serialized.length > 32000) {
      throw new Error(`paused build record too large: ${serialized.length}`);
    }
    job.player.setDynamicProperty(PAUSED_BUILD, serialized);
    job.pausedBuildSaveErrorNotified = false;
  } catch (e) {
    console.warn(`${LOG} paused build save error: ${e}`);
    if (!job.pausedBuildSaveErrorNotified) {
      job.pausedBuildSaveErrorNotified = true;
      notify(job.player, "§c中断状態を保存できませんでした。ワールドを閉じると建築を再開できません。");
    }
  }
}

function compactLevelUndo(entries) {
  const ids = [];
  const idIndexes = new Map();
  let previous = { x: 0, y: 0, z: 0 };
  const ops = entries.map((entry) => {
    const id = entry.id ?? AIR;
    let index = idIndexes.get(id);
    if (index === undefined) {
      index = ids.length;
      ids.push(id);
      idIndexes.set(id, index);
    }
    const states = entry.states && Object.keys(entry.states).length ? entry.states : undefined;
    const op = [
      entry.pos.x - previous.x,
      entry.pos.y - previous.y,
      entry.pos.z - previous.z,
      index
    ];
    if (states) op.push(states);
    previous = entry.pos;
    return op;
  });
  return { version: 3, ids, ops };
}

function expandLevelUndo(compact) {
  if (!compact || !Array.isArray(compact.ids) || !Array.isArray(compact.ops)) return [];
  let previous = { x: 0, y: 0, z: 0 };
  return compact.ops.map((entry) => {
    const delta = compact.version === 3;
    const pos = delta
      ? {
          x: previous.x + entry[0],
          y: previous.y + entry[1],
          z: previous.z + entry[2]
        }
      : { x: entry[0], y: entry[1], z: entry[2] };
    previous = pos;
    return {
      pos,
      id: compact.ids[entry[3]],
      states: entry[4] ?? {},
      recoveredId: compact.version === 3 ? undefined : entry[5]
    };
  });
}

function clearPausedBuild(job) {
  try {
    if (typeof job.player?.setDynamicProperty === "function") {
      job.player.setDynamicProperty(PAUSED_BUILD, undefined);
    }
  } catch (e) {
    console.warn(`${LOG} paused build clear error: ${e}`);
  }
}

function pauseJob(job, position, reason, message = "施主が不在になったので、建築を中断します。") {
  if (job.phase === "paused") return;
  job.pausedPhase = job.phase;
  job.pausePosition = { ...position };
  job.pauseReason = reason;
  job.architectId = job.architect?.id;
  job.carpenterIds = job.carpenters?.map((actor) => actor.id) ?? [];
  job.phase = "paused";
  job.pauseRetryTick = system.currentTick + PAUSE_RETRY_TICKS;
  setArchitectWorking(job, false);
  for (const actor of job.carpenters ?? []) {
    try {
      if (actor.isValid) actor.triggerEvent("nonax:wait_carpenter");
    } catch (e) {
      console.warn(`${LOG} paused carpenter error: ${e}`);
    }
  }
  savePausedBuild(job);
  if (message) notify(job.player, message);
  console.warn(`${LOG} job paused: player=${job.player.id} phase=${job.pausedPhase} reason=${reason} pos=${position.x},${position.y},${position.z}`);
}

function refreshPausedActors(job) {
  if (typeof world.getEntity !== "function") return true;
  if (job.architectId) job.architect = world.getEntity(job.architectId);
  if (!job.architect?.isValid || job.architect.dimension.id !== job.dimension.id) return false;
  if (job.carpenterIds?.length) {
    const carpenters = job.carpenterIds.map((id) => world.getEntity(id));
    if (carpenters.some((actor) => !actor?.isValid || actor.dimension.id !== job.dimension.id)) return false;
    job.carpenters = carpenters;
  }
  return true;
}

function resumeJob(job) {
  if (!job.player?.isValid || !refreshPausedActors(job)) return false;
  const block = job.dimension.getBlock(job.pausePosition);
  if (!block) return false;
  if (job.carpenters?.some((actor, index) => {
    const position = job.carpenterPositions?.[index] ?? job.carpenterGround?.[index];
    return position && (!actor?.isValid || actor.dimension.id !== job.dimension.id ||
      !carpenterTargetLoaded(job, position));
  })) return false;
  if (job.pausedPhase === "level" && !job.levelOps) {
    const level = planLeveling(job.dimension, job.bp, job.origin);
    if (level.error) return false;
    job.levelOps = level.ops;
  }
  if (job.pauseReason === "建築材料不足" || job.pauseReason === "建築材料更新待ち") {
    const requirements = materialRequirementsForRemaining(job);
    const plan = architectChests.planMaterials(job.dimension, requirements);
    if (!plan.ok) {
      notifyChangedMaterialShortage(job, plan);
      return false;
    }
    if (!architectChests.prepareMaterials(job.dimension, requirements)) {
      notifyMaterialPreparationWait(job);
      return false;
    }
    console.warn(`${LOG} material pause recovered: reason=${job.pauseReason} player=${job.player.id} index=${job.index}`);
  }
  const phase = job.pausedPhase;
  job.phase = phase;
  job.nextTick = system.currentTick;
  job.pauseRetryTick = undefined;
  job.pauseReason = undefined;
  job.materialShortageSignature = undefined;
  const movingIndex = job.carpenterMoves?.started ? job.carpenterMoves.index : undefined;
  if (movingIndex !== undefined) {
    const moving = job.carpenters?.[movingIndex];
    if (moving?.isValid) moving.triggerEvent("nonax:start_carpenter_travel");
  }
  if (phase === "build" || phase === "verify") {
    setArchitectWorking(job, true);
    for (let i = 0; i < (job.carpenters?.length ?? 0); i++) {
      const actor = job.carpenters[i];
      if (actor?.isValid && i !== movingIndex) actor.triggerEvent("nonax:start_carpenter_work");
    }
  }
  savePausedBuild(job);
  notify(job.player, "建築を再開します");
  console.warn(`${LOG} job resumed: player=${job.player.id} phase=${phase} index=${job.index}`);
  job.pausedPhase = undefined;
  job.pausePosition = undefined;
  return true;
}

function restorePausedJob(player) {
  try {
    if (jobs.has(player.id)) {
      const active = jobs.get(player.id);
      if (active.phase === "paused") active.player = player;
      return;
    }
    const record = readPausedBuild(player);
    if (!record) return;
    const loaded = loadBlueprint(record.blueprintId);
    if (loaded.error) throw new Error(loaded.error);
    const rotated = rotateBlueprint(loaded.blueprint, quarterTurnsFromFacing(record.facing));
    if (rotated.error) throw new Error(rotated.error);
    const bp = rotated.blueprint;
    const queue = bp.blocks.map((block) => ({
      pos: { x: record.origin.x + block.x, y: record.origin.y + block.y, z: record.origin.z + block.z },
      id: block.id,
      states: block.states,
      deferred: Boolean(loaded.structureId && isDeferredDecoration(block.id))
    }));
    const dimension = world.getDimension(record.dimensionId);
    const job = {
      player,
      dimension,
      queue,
      index: record.index,
      nextTick: 0,
      blueprintId: record.blueprintId,
      temp: record.temp,
      origin: record.origin,
      bp,
      phase: "paused",
      pausedPhase: record.phase,
      pausePosition: record.position,
      blueprintConsumed: Boolean(record.blueprintConsumed),
      facing: record.facing,
      levelOps: record.version === 1 ? record.levelOps : record.phase === "level" ? undefined : [],
      levelIndex: record.levelIndex,
      architectId: record.architectId,
      carpenterIds: record.carpenterIds ?? [],
      carpenterGround: record.carpenterGround ?? [],
      carpenterPositions: record.carpenterPositions ?? [],
      carpenterGroundOnly: new Set(record.carpenterGroundOnly ?? []),
      carriedMaterials: new Map(record.carriedMaterials ?? []),
      carpenterRank: record.carpenterRank,
      scaffoldLayer: record.scaffoldLayer ?? -1,
      buildSpeed: record.buildSpeed,
      levelUndo: expandLevelUndo(record.levelUndo)
    };
    jobs.set(player.id, job);
    job.pauseRetryTick = system.currentTick + PAUSE_RETRY_TICKS;
    refreshPausedActors(job);
    ensureTimer();
    console.warn(`${LOG} paused job restored: player=${player.id} phase=${record.phase} index=${record.index}`);
  } catch (e) {
    console.warn(`${LOG} paused build restore error: ${e}`);
    notify(player, "§c中断した建築を復元できませんでした。保存状態と Content Log を確認してください。");
  }
}

function retryPendingTemporaries() {
  try {
    const pending = readPendingTemporaries();
    if (!pending.length) return;
    const remaining = [];
    for (const entry of pending) {
      try {
        if (entry.reservation && [...jobs.values()].some((job) => job.tempReservation === entry.reservation)) {
          remaining.push(entry);
          continue;
        }
        const block = world.getDimension(entry.dimension).getBlock(entry.temp.pos);
        if (!block) {
          remaining.push(entry);
          continue;
        }
        const t = entry.temp;
        const component = t.id === TEMP_SIGN && block.typeId === TEMP_SIGN
          ? block.getComponent("minecraft:sign") : undefined;
        if (block.typeId === t.id && (t.id !== TEMP_SIGN || t.pending || signMatches(component, t))) {
          block.setPermutation(BlockPermutation.resolve(AIR));
        }
      } catch (e) {
        remaining.push(entry);
      }
    }
    if (remaining.length !== pending.length) {
      savePendingTemporaries(remaining);
      console.warn(`${LOG} deferred temp cleanup: removed or changed=${pending.length - remaining.length} pending=${remaining.length}`);
    }
  } catch (e) {
    console.warn(`${LOG} deferred temp cleanup error: ${e}`);
  }
}

// 自分が置いた種類のブロックが残っている座標だけを空気に戻す
function removeTemporaries(job, retainScaffolds = false) {
  let removed = 0, skipped = 0;
  let deferredSaved = true;
  const deferred = [];
  for (const t of [...job.temp].reverse()) {
    if (!t.placed) continue;
    if (retainScaffolds && t.id === TEMP_SCAFFOLD) {
      skipped++;
      continue;
    }
    try {
      const block = job.dimension.getBlock(t.pos);
      const signComponent = t.id === TEMP_SIGN && block?.typeId === TEMP_SIGN
        ? block.getComponent("minecraft:sign") : undefined;
      const owned = t.id !== TEMP_SIGN || t.pending || signMatches(signComponent, t);
      if (block && block.typeId === t.id && owned) {
        block.setPermutation(BlockPermutation.resolve("minecraft:air"));
        removed++;
      } else if (!block) {
        deferred.push({ dimension: job.dimension.id, temp: t });
        skipped++;
      } else {
        skipped++;
        if (t.id === TEMP_SIGN) console.warn(`${LOG} site sign cleanup skipped: pos=${t.pos.x},${t.pos.y},${t.pos.z} actual=${block ? block.typeId : "unloaded"}`);
      }
    } catch (e) {
      skipped++;
      deferred.push({ dimension: job.dimension.id, temp: t });
      console.warn(`${LOG} temp remove error: ${e}`);
    }
  }
  if (deferred.length) {
    try {
      savePendingTemporaries([...readPendingTemporaries(), ...deferred]);
      notify(job.player, `§e未読み込みなどで撤去できない仮設物 ${deferred.length} 個は、読み込み後に再撤去します。`);
    } catch (e) {
      deferredSaved = false;
      console.warn(`${LOG} pending temp cleanup save error: ${e}`);
      notify(job.player, "§c仮設物の撤去予約を保存できませんでした。現場を確認してください。");
    }
  }
  console.warn(`${LOG} temp cleanup: removed=${removed} skipped=${skipped}`);
  return deferredSaved;
}

const AIR = "minecraft:air";
const LEVEL_FILL = "minecraft:dirt";
const LEVEL_FILL_DEPTH = 4;
const LEVEL_MAX_OPS = 800;
const LEVEL_OPS_PER_STEP = 4;
const ARRIVE_WAIT_TICKS = 30;
const ARCHITECT_TRAVEL_TIMEOUT_TICKS = 600;
const ARCHITECT_DESTINATION_TYPE = "nonax:architect_destination";
const ARCHITECT_LANDING_CLEARANCE = 2;

const PLANT_IDS = new Set([
  "short_grass", "tall_grass", "fern", "large_fern", "dead_bush", "vine", "seagrass", "tall_seagrass",
  "sweet_berry_bush", "brown_mushroom", "red_mushroom", "dandelion", "poppy", "blue_orchid", "allium",
  "azure_bluet", "red_tulip", "orange_tulip", "white_tulip", "pink_tulip", "oxeye_daisy", "cornflower",
  "lily_of_the_valley", "torchflower", "sunflower", "lilac", "rose_bush", "peony", "pitcher_plant",
  "wither_rose", "pink_petals", "leaf_litter", "short_dry_grass", "tall_dry_grass", "bush", "firefly_bush",
  "glow_lichen", "hanging_roots", "snow_layer", "sugar_cane", "bamboo", "cactus"
]);
const GROUND_IDS = new Set([
  "dirt", "grass_block", "podzol", "mycelium", "coarse_dirt", "rooted_dirt", "dirt_with_roots", "mud",
  "sand", "red_sand", "gravel", "clay", "stone", "granite", "diorite", "andesite", "deepslate", "tuff",
  "calcite", "sandstone", "red_sandstone", "snow", "powder_snow", "netherrack", "moss_block",
  "grass_path", "dirt_path", "farmland", "suspicious_sand", "suspicious_gravel"
]);

function shortId(typeId) {
  return typeId.startsWith("minecraft:") ? typeId.slice(10) : typeId;
}

// 草花など、設置時に置き換えられる植物（葉は含まない）
function isPlant(typeId) {
  return PLANT_IDS.has(shortId(typeId));
}

// 整地で取り除いてよい自然ブロック。建築ブロックや丸太は対象外。
function isClearable(typeId) {
  if (!typeId.startsWith("minecraft:")) return false;
  const id = shortId(typeId);
  return PLANT_IDS.has(id) || GROUND_IDS.has(id) || id.endsWith("_leaves") || id.endsWith("_sapling") || id.endsWith("_ore");
}

function clearedDropId(typeId) {
  const id = shortId(typeId);
  if (PLANT_IDS.has(id) || id.endsWith("_leaves") || id.endsWith("_sapling")) return undefined;
  if (["grass_block", "grass_path", "dirt_path", "farmland", "mycelium"].includes(id)) {
    return "minecraft:dirt";
  }
  return typeId;
}

// 囲いの設置位置が既に占有されている列は、既存ブロックを守るため整地しない。
function planLeveling(dimension, bp, origin) {
  const ops = [];
  const x0 = origin.x - 1, x1 = origin.x + bp.size.x;
  const z0 = origin.z - 1, z1 = origin.z + bp.size.z;
  for (let x = x0; x <= x1; x++) {
    for (let z = z0; z <= z1; z++) {
      const inner = x > x0 && x < x1 && z > z0 && z < z1;
      const baseY = inner ? origin.y : origin.y - (bp.groundOffset || 0);
      if (!inner) {
        const fencePosition = dimension.getBlock({ x, y: baseY, z });
        if (!fencePosition) return { error: "囲いの範囲が読み込まれていません。" };
        if (!fencePosition.isAir) continue;
      }
      const height = inner ? bp.size.y : 2;
      for (let dy = height - 1; dy >= 0; dy--) {
        const pos = { x, y: baseY + dy, z };
        const b = dimension.getBlock(pos);
        if (!b) return { error: "建築範囲が読み込まれていません。" };
        if (b.isAir) continue;
        if (isClearable(b.typeId)) {
          ops.push({
            pos, id: AIR, recoveredId: clearedDropId(b.typeId),
            originalId: b.typeId, originalStates: b.permutation?.getAllStates?.() ?? {}
          });
        } else if (inner) {
          return { error: `整地できないブロックがあります: ${shortId(b.typeId)} (${pos.x}, ${pos.y}, ${pos.z})` };
        }
      }
      const fill = [];
      let supported = false;
      for (let d = 0; d < LEVEL_FILL_DEPTH; d++) {
        const pos = { x, y: baseY - 1 - d, z };
        const b = dimension.getBlock(pos);
        if (!b) return { error: "建築範囲が読み込まれていません。" };
        if (b.isLiquid) break;
        if (!b.isAir && !isPlant(b.typeId)) { supported = true; break; }
        fill.push({ pos, id: LEVEL_FILL, originalId: AIR, originalStates: {} });
      }
      if (supported) {
        ops.push(...fill.reverse());
      } else if (inner) {
        return { error: `地面がなく整地できません (${x}, ${origin.y - 1}, ${z})。` };
      }
    }
  }
  if (ops.length > LEVEL_MAX_OPS) return { error: `整地する範囲が大きすぎます (${ops.length} ブロック)。` };
  return { ops };
}

function findArchitectLanding(dimension, origin, bp, from) {
  const minX = origin.x - 3;
  const maxX = origin.x + bp.size.x + 2;
  const minZ = origin.z - 3;
  const maxZ = origin.z + bp.size.z + 2;
  const candidates = [];
  let checkErrorLogged = false;
  const heightRange = dimension.heightRange;

  for (let x = minX; x <= maxX; x++) {
    for (let z = minZ; z <= maxZ; z++) {
      if (x !== minX && x !== maxX && z !== minZ && z !== maxZ) continue;
      for (let y = origin.y - LEVEL_FILL_DEPTH; y <= origin.y + 3; y++) {
        if (y - 1 < heightRange.min || y + ARCHITECT_LANDING_CLEARANCE - 1 > heightRange.max) continue;
        try {
          const floor = dimension.getBlock({ x, y: y - 1, z });
          if (!floor || floor.isAir || floor.isLiquid || isPlant(floor.typeId)) continue;

          let clear = true;
          for (let height = 0; height < ARCHITECT_LANDING_CLEARANCE; height++) {
            const block = dimension.getBlock({ x, y: y + height, z });
            if (!block || !block.isAir) {
              clear = false;
              break;
            }
          }
          if (!clear) continue;

          const target = { x: x + 0.5, y, z: z + 0.5 };
          const dx = from.x - target.x, dy = from.y - target.y, dz = from.z - target.z;
          candidates.push({ target, distance: dx * dx + dy * dy + dz * dz });
        } catch (e) {
          if (!checkErrorLogged) {
            console.warn(`${LOG} landing position check error at ${x},${y},${z}: ${e}`);
            checkErrorLogged = true;
          }
        }
      }
    }
  }

  candidates.sort((a, b) => a.distance - b.distance);
  return candidates.length > 0 ? candidates[0].target : undefined;
}

// 棟梁を現場へ向かわせる。目的地の混同を避けるため、徒歩移動は一度に一件ずつ行う。
function summonArchitectToSite(job) {
  const a = job.architect;
  if (!a || !a.isValid) throw new Error("棟梁が見つかりません");
  if ([...jobs.values()].some((other) => other !== job && other.phase === "travel")) return false;

  const target = findArchitectLanding(job.dimension, job.origin, job.bp, a.location);
  if (!target) throw new Error("棟梁が安全に立てる場所がありません");
  job.travelTarget = target;
  const dx = a.location.x - target.x, dy = a.location.y - target.y, dz = a.location.z - target.z;
  if (a.dimension.id === job.dimension.id && dx * dx + dy * dy + dz * dz <= 2.25) {
    arriveArchitect(job);
    return true;
  }

  job.destination = job.dimension.spawnEntity(ARCHITECT_DESTINATION_TYPE, target);
  a.triggerEvent("nonax:start_travel");
  job.phase = "travel";
  job.travelStart = { ...a.location };
  job.travelReportTick = system.currentTick + 100;
  job.travelDeadline = system.currentTick + ARCHITECT_TRAVEL_TIMEOUT_TICKS;
  notify(job.player, { rawtext: [
    { text: `<${a.nameTag || "棟梁"}> ` },
    { translate: "nonax.architect.en_route" }
  ] });
  console.warn(`${LOG} architect travel: start=${job.travelStart.x.toFixed(1)},${job.travelStart.y.toFixed(1)},${job.travelStart.z.toFixed(1)} target=${target.x},${target.y},${target.z}`);
  return true;
}

function removeArchitectDestination(job) {
  const destination = job.destination;
  if (!destination) return;
  try {
    if (destination.isValid) destination.remove();
    else console.warn(`${LOG} architect destination unavailable; timed despawn will remove it when loaded`);
    job.destination = undefined;
  } catch (e) {
    console.warn(`${LOG} architect destination cleanup error: ${e}`);
  }
}

function arriveArchitect(job) {
  const a = job.architect;
  removeArchitectDestination(job);
  a.triggerEvent("nonax:wait_at_site");
  job.anchor = { x: a.location.x, y: a.location.y, z: a.location.z };
  job.phase = "arrive";
  job.arriveTick = system.currentTick + ARRIVE_WAIT_TICKS;
}

function stepArchitectTravel(job) {
  const a = job.architect;
  if (!a || !a.isValid) throw new Error("棟梁がいなくなりました");
  if (job.travelRestartTick !== undefined && system.currentTick >= job.travelRestartTick) {
    a.triggerEvent("nonax:start_travel");
    job.travelRestartTick = undefined;
  }
  const target = job.travelTarget;
  const dx = a.location.x - target.x, dy = a.location.y - target.y, dz = a.location.z - target.z;
  if (a.dimension.id === job.dimension.id && dx * dx + dy * dy + dz * dz <= 2.25) {
    console.warn(`${LOG} architect arrived on foot`);
    arriveArchitect(job);
    return;
  }
  if (job.travelReportTick !== undefined && system.currentTick >= job.travelReportTick) {
    const pos = a.location;
    const start = job.travelStart;
    const moved = Math.hypot(pos.x - start.x, pos.y - start.y, pos.z - start.z);
    console.warn(`${LOG} architect travel progress: moved=${moved.toFixed(1)} remaining=${Math.hypot(dx, dy, dz).toFixed(1)} destination_valid=${!!job.destination?.isValid}`);
    if (moved < 1 && job.destination?.isValid) {
      a.triggerEvent("nonax:stop_work");
      job.travelRestartTick = system.currentTick + 1;
      console.warn(`${LOG} architect travel stalled; restarting navigation`);
    }
    job.travelReportTick = undefined;
  }
  if (system.currentTick < job.travelDeadline) return;

  const safeTarget = findArchitectLanding(job.dimension, job.origin, job.bp, a.location);
  if (!safeTarget) throw new Error("棟梁が安全に立てる場所がありません");
  console.warn(`${LOG} architect travel timed out; teleporting to safe position`);
  a.teleport(safeTarget, {
    dimension: job.dimension,
    facingLocation: { x: job.origin.x + job.bp.size.x / 2, y: job.origin.y + 1, z: job.origin.z + job.bp.size.z / 2 }
  });
  arriveArchitect(job);
}

// 建築中は棟梁を持ち場に留める（押された場合などは元の位置へ戻す）
function holdArchitect(job) {
  const a = job.architect;
  if (!a || !job.anchor) return;
  try {
    if (!a.isValid) return;
    const dx = a.location.x - job.anchor.x, dy = a.location.y - job.anchor.y, dz = a.location.z - job.anchor.z;
    if (dx * dx + dy * dy + dz * dz > 4) a.teleport(job.anchor);
  } catch (e) {
    console.warn(`${LOG} holdArchitect error: ${e}`);
  }
}

// 整地を 1 ステップ分進める。すべて終えたら true を返す。
function stepLeveling(job) {
  for (let i = 0; i < LEVEL_OPS_PER_STEP && job.levelIndex < job.levelOps.length; i++) {
    const op = job.levelOps[job.levelIndex];
    const b = job.dimension.getBlock(op.pos);
    if (!b) return { paused: true, pos: op.pos, reason: "整地範囲が読み込まれていません" };
    if (op.id === AIR) {
      if (b.isAir) {
        job.levelIndex++;
        continue;
      }
      if (!isClearable(b.typeId)) return { error: "整地先に撤去できないブロックが置かれました" };
    } else if (!b.isAir && !isPlant(b.typeId)) {
      return { error: "整地先に別のブロックが置かれました" };
    }
    if (op.recoveredId && job.player.getGameMode?.() === "Survival" &&
        !architectChests.storeMaterials(job.dimension, new Map([[op.recoveredId, 1]]))) {
      return { error: "整地したブロックを棟梁のチェストへ保管できません" };
    }
    job.levelUndo ??= [];
    job.levelUndo.push({
      pos: { ...op.pos },
      id: op.originalId ?? b.typeId,
      states: op.originalStates ?? b.permutation?.getAllStates?.() ?? {},
      recoveredId: op.recoveredId
    });
    b.setPermutation(BlockPermutation.resolve(op.id));
    job.levelIndex++;
    if (i === 0) placeEffect(job.dimension, op.pos);
  }
  return { done: job.levelIndex >= job.levelOps.length };
}

function startJob(player, blueprintId, origin, facing) {
  const loaded = loadBlueprint(blueprintId);
  if (loaded.error) {
    console.warn(`${LOG} blueprint load failed (${blueprintId}): ${loaded.error}`);
    notify(player, `§c${loaded.error}`);
    return;
  }
  const turns = quarterTurnsFromFacing(facing);
  const rotated = rotateBlueprint(loaded.blueprint, turns);
  if (rotated.error) {
    console.warn(`${LOG} blueprint rotation failed (${blueprintId}): ${rotated.error}`);
    notify(player, `§c設計図を回転できません: ${rotated.error}`);
    return;
  }
  const bp = rotated.blueprint;
  const ahead = placeOriginAhead(origin, facing, bp.size);
  origin = { x: ahead.x, y: origin.y + (bp.groundOffset || 0), z: ahead.z };
  const dataError = validateBlueprint(bp);
  if (dataError) {
    console.warn(`${LOG} blueprint invalid (${blueprintId}): ${dataError}`);
    notify(player, `§c設計図が不正です: ${dataError}`);
    return;
  }
  if (jobs.has(player.id)) {
    notify(player, "§e建築中です。完了までお待ちください。");
    return;
  }

  const dimension = player.dimension;
  const queue = [];
  for (const b of bp.blocks) {
    const pos = { x: origin.x + b.x, y: origin.y + b.y, z: origin.z + b.z };
    const target = dimension.getBlock(pos);
    if (!target) {
      notify(player, "§c建築範囲が読み込まれていません。");
      return;
    }
    queue.push({ pos, id: b.id, states: b.states, deferred: Boolean(loaded.structureId && isDeferredDecoration(b.id)) });
  }

  // 建築範囲の自然ブロックは整地で片付ける。建築物など整地できないブロックがあれば開始しない。
  const level = planLeveling(dimension, bp, origin);
  if (level.error) {
    notify(player, `§c${level.error}`);
    return;
  }

  if (player.getGameMode?.() === "Survival") {
    const requirements = new Map();
    for (const step of queue) {
      const materialId = constructionMaterialId(step.id, step.states);
      if (!materialId) continue;
      requirements.set(materialId, (requirements.get(materialId) ?? 0) + 1);
    }
    const recovered = new Map();
    for (const op of level.ops) {
      if (!op.recoveredId) continue;
      recovered.set(op.recoveredId, (recovered.get(op.recoveredId) ?? 0) + 1);
    }
    const materialPlan = architectChests.planMaterials(dimension, requirements, recovered);
    if (!materialPlan.ok) {
      const missing = [...materialPlan.shortages];
      const totalShortage = materialPlan.totalMissing;
      notify(player, materialShortageMessage(
        missing, totalShortage, materialPlan.emeraldAvailable, materialPlan.emeraldNeeded));
      return;
    }
    if (!architectChests.canStoreMaterials(dimension, recovered)) {
      notify(player, "§c整地で回収するブロックを保管できる空きが棟梁のチェストにありません。");
      return;
    }
    if (!architectChests.prepareMaterials(dimension, requirements, recovered)) {
      notify(player, "§c加工・代用材料を棟梁のチェストへ準備できませんでした。元材料と空きを確認してください。");
      return;
    }
  }

  const architect = findNearestArchitect(dimension, queue[0].pos, true);
  if (!architect) {
    console.warn(`${LOG} no available architect within ${ARCHITECT_SEARCH_RADIUS} blocks: job not started`);
    if (findNearestArchitect(dimension, queue[0].pos)) {
      notify(player, "§c近くの棟梁はすでに建築中です。");
    } else {
      notify(player, `§c${ARCHITECT_SEARCH_RADIUS} ブロック以内に棟梁がいません。作業台で棟梁を呼んでください。`);
    }
    return;
  }

  const job = {
    player, dimension, queue, index: 0, nextTick: 0, blueprintId, temp: [], origin, bp,
    phase: "travel_pending", levelOps: level.ops, levelIndex: 0, arriveTick: 0, facing,
    blueprintConsumed: false
  };
  if (player.getGameMode?.() === "Survival") {
    const requirements = new Map();
    for (const step of queue) {
      const materialId = constructionMaterialId(step.id, step.states);
      if (!materialId) continue;
      requirements.set(materialId, (requirements.get(materialId) ?? 0) + 1);
    }
    const recovered = new Map();
    for (const op of level.ops) {
      if (!op.recoveredId) continue;
      recovered.set(op.recoveredId, (recovered.get(op.recoveredId) ?? 0) + 1);
    }
    const plan = architectChests.planMaterials(dimension, requirements, recovered);
  }
  jobs.set(player.id, job);
  job.architect = architect;
  try {
    if (!summonArchitectToSite(job)) {
      notify(player, "§e別の棟梁が現場へ移動中です。移動の順番を待ちます。");
    }
  } catch (e) {
    console.warn(`${LOG} architect travel start error: ${e}`);
    finishJob(job, false, `棟梁の移動を開始できませんでした: ${e}`);
    return;
  }
  console.warn(`${LOG} job start: ${blueprintId}${loaded.structureId ? ` structure=${loaded.structureId}` : ""} blocks=${queue.length} rotation=${turns * 90} size=${bp.size.x}x${bp.size.y}x${bp.size.z} level=${level.ops.length} architect=${job.architect ? "yes" : "no"} player=${player.name}`);
  ensureTimer();
}

// 棟梁のランク: 建築完了回数がこの値以上で Lv.2〜Lv.5 (index 0 が Lv.2)
const RANK_THRESHOLDS = [3, 8, 15, 25];
const ARCHITECT_TYPE = "nonax:architect";
const ARCHITECT_SEARCH_RADIUS = 64;
const PROP_BUILD_COUNT = "nonax:build_count";
const PROP_RANK = "nonax:rank";
const TEMP_FENCE = "minecraft:oak_fence";
const TEMP_LANTERN = "minecraft:lantern";
const TEMP_SCAFFOLD = "minecraft:scaffolding";
const TEMP_SIGN = "minecraft:standing_sign";
const SCAFFOLD_MIN_HEIGHT = 5;
const WORKBENCH_TYPE = "nonax:architect_workbench";
const workbenches = createWorkbenchService({ world, system, ItemStack, BlockPermutation, jobs, notify, rankFromCount, rankName });
const architectChests = typeof createArchitectChestService === "function"
  ? createArchitectChestService({ world, system, ItemStack, BlockPermutation, notify, jobs })
  : undefined;

const RANK_TITLES = ["見習い", "一人前", "熟練", "名人", "達人"];

function rankName(rank) {
  return `${RANK_TITLES[rank - 1] ?? ""}の棟梁`;
}

function rankFromCount(count) {
  let rank = 1;
  for (const t of RANK_THRESHOLDS) if (count >= t) rank++;
  return rank;
}

function findNearestArchitect(dimension, from, onlyAvailable = false) {
  const architects = dimension.getEntities({
    type: ARCHITECT_TYPE,
    location: from,
    maxDistance: ARCHITECT_SEARCH_RADIUS
  });
  let nearest;
  let best = Infinity;
  for (const a of architects) {
    try {
      if (!workbenches.isActive(a)) continue;
    } catch (e) {
      console.warn(`${LOG} architect ledger check failed: ${e}`);
      continue;
    }
    if (onlyAvailable && [...jobs.values()].some((job) => job.architect?.id === a.id)) continue;
    const dx = a.location.x - from.x, dy = a.location.y - from.y, dz = a.location.z - from.z;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < best) { best = d; nearest = a; }
  }
  return nearest;
}

// 作業状態を切り替え、腕振りとクライアント側のハンマー表示を連動させる
function setArchitectWorking(job, working) {
  try {
    const architect = job.architect;
    if (!architect || !architect.isValid) return;
    architect.triggerEvent(working ? "nonax:start_work" : "nonax:stop_work");
  } catch (e) {
    console.warn(`${LOG} setArchitectWorking error: ${e}`);
  }
}

function creditArchitect(job) {
  try {
    const nearest = job.architect;
    if (!nearest || !nearest.isValid) {
      console.warn(`${LOG} job architect unavailable for credit`);
      return;
    }
    const count = workbenches.credit(nearest, job.player);
    nearest.setDynamicProperty(PROP_BUILD_COUNT, count);
    const newRank = rankFromCount(count);
    const oldRank = nearest.getDynamicProperty(PROP_RANK) ?? 1;
    console.warn(`${LOG} architect credited: count=${count} rank=${oldRank}->${newRank}`);
    // 昇格前のワールドで作られた棟梁にも名前が付くよう、毎回更新する
    nearest.nameTag = rankName(newRank);
    if (newRank !== oldRank) {
      nearest.triggerEvent(`nonax:set_rank_${newRank}`);
      nearest.setDynamicProperty(PROP_RANK, newRank);
      notify(job.player, `§6棟梁が Lv.${newRank} に昇格しました。`);
      try {
        // 建築完了の演出と重ならないよう、少し遅らせて再生する
        const dim = nearest.dimension;
        const target = nearest;
        system.runTimeout(() => {
          try {
            if (!target.isValid) return;
            const loc = target.location;
            dim.playSound("random.totem", loc, { volume: 1.0, pitch: 1.0 });
            for (let i = 0; i < 3; i++) {
              dim.spawnParticle("minecraft:totem_particle", { x: loc.x, y: loc.y + 0.5 + i * 0.6, z: loc.z });
            }
          } catch (err) {
            console.warn(`${LOG} rank-up effect error: ${err}`);
          }
        }, 40);
      } catch (e) {
        console.warn(`${LOG} rank-up effect error: ${e}`);
      }
    }
  } catch (e) {
    console.warn(`${LOG} creditArchitect error: ${e}`);
    notify(job.player, "§c棟梁の建築回数を記録または反映できませんでした。Content Log を確認してください。");
  }
}

function centerOf(job) {
  const xs = job.queue.map((q) => q.pos.x), ys = job.queue.map((q) => q.pos.y), zs = job.queue.map((q) => q.pos.z);
  return {
    x: (Math.min(...xs) + Math.max(...xs)) / 2 + 0.5,
    y: Math.max(...ys) + 1.5,
    z: (Math.min(...zs) + Math.max(...zs)) / 2 + 0.5
  };
}

function materialRequirementsForNextStep(job) {
  const step = job.queue[job.index];
  if (!step) return new Map();
  const steps = step.deferred && isDoor(step.id) ? [step, job.queue[job.index + 1]].filter(Boolean) : [step];
  const requirements = new Map();
  for (const current of steps) {
    const materialId = constructionMaterialId(current.id, current.states);
    if (!materialId) continue;
    requirements.set(materialId, (requirements.get(materialId) ?? 0) + 1);
  }
  return requirements;
}

function materialRequirementsForRemaining(job) {
  const requirements = new Map();
  for (let index = job.index; index < job.queue.length; index++) {
    const step = job.queue[index];
    const materialId = constructionMaterialId(step.id, step.states);
    if (!materialId) continue;
    requirements.set(materialId, (requirements.get(materialId) ?? 0) + 1);
  }
  return requirements;
}

function materialName(id) {
  try {
    const key = BlockPermutation.resolve(id)?.localizationKey;
    if (key) return { translate: key };
  } catch (e) {
    console.warn(`${LOG} material localization error (${id}): ${e}`);
  }
  return { translate: `tile.${shortId(id)}.name` };
}

function materialShortageMessage(missing, total, emeraldAvailable, emeraldNeeded) {
  const rawtext = [{ translate: "nonax.architect.materials_missing.prefix" }];
  for (let i = 0; i < Math.min(missing.length, 5); i++) {
    if (i > 0) rawtext.push({ text: "、" });
    const [id, amount] = missing[i];
    rawtext.push(materialName(id), { text: `×${amount}` });
  }
  if (missing.length > 5) {
    rawtext.push({ translate: "nonax.architect.materials_missing.more", with: [String(missing.length - 5)] });
  }
  rawtext.push(
    { text: "。" },
    { translate: "nonax.architect.materials_missing.emerald", with: [
      String(total), String(emeraldAvailable), String(emeraldNeeded)
    ] }
  );
  return { rawtext };
}

function pausedMaterialShortageMessage(job, plan) {
  const message = materialShortageMessage(
    [...plan.shortages],
    plan.totalMissing,
    plan.emeraldAvailable,
    plan.emeraldNeeded
  );
  return { rawtext: [
    { text: `<${job.architect?.nameTag || "棟梁"}> ` },
    { translate: "nonax.architect.materials_missing.paused" },
    { text: " " },
    ...message.rawtext.filter((part) =>
      part.translate !== "nonax.architect.materials_missing.prefix")
  ] };
}

function materialShortageSignature(plan) {
  return JSON.stringify([
    [...plan.shortages].sort(([a], [b]) => a.localeCompare(b)),
    plan.emeraldAvailable,
    plan.emeraldNeeded
  ]);
}

function notifyChangedMaterialShortage(job, plan) {
  const signature = materialShortageSignature(plan);
  if (signature === job.materialShortageSignature) return;
  job.materialShortageSignature = signature;
  notify(job.player, pausedMaterialShortageMessage(job, plan));
  console.warn(`${LOG} material shortage changed: player=${job.player.id} signature=${signature}`);
}

function materialPreparationWaitMessage(job) {
  return { rawtext: [
    { text: `<${job.architect?.nameTag || "棟梁"}> ` },
    { translate: "nonax.architect.materials_missing.preparing" }
  ] };
}

function notifyMaterialPreparationWait(job) {
  if (job.materialShortageSignature === "preparation-wait") return;
  job.materialShortageSignature = "preparation-wait";
  notify(job.player, materialPreparationWaitMessage(job));
  console.warn(`${LOG} material preparation waiting: player=${job.player.id}`);
}

function consumeConstructionMaterials(job, pos) {
  if (job.player.getGameMode?.() !== "Survival") return true;
  const requirements = materialRequirementsForNextStep(job);
  const hasDirectMaterials = [...requirements].every(([typeId, amount]) =>
    architectChests.countMaterial(job.dimension, typeId) >= amount);
  if (hasDirectMaterials && architectChests.consumeMaterials(job.dimension, requirements)) {
    return true;
  }
  const plan = architectChests.planMaterials(
    job.dimension,
    materialRequirementsForRemaining(job)
  );

  pauseJob(job, pos, plan.ok
    ? "建築材料更新待ち"
    : "建築材料不足",
  pausedMaterialShortageMessage(job, plan));
  job.materialShortageSignature = materialShortageSignature(plan);
  return false;
}

function constructionDialogue(job, speaker, key) {
  notify(job.player, { rawtext: [
    { text: speaker === "architect" ? `<${job.architect?.nameTag || "棟梁"}> ` : "<大工> " },
    { translate: key }
  ] });
}

function stepConstructionDialogue(job) {
  if (!job.dialogueNextTick || system.currentTick < job.dialogueNextTick) return;
  const index = job.dialogueIndex ?? 0;
  const pair = index % 3;
  constructionDialogue(job, "architect", `nonax.architect.conversation.architect_${pair + 1}`);
  if (job.carpenters?.length) {
    constructionDialogue(job, "carpenter", `nonax.architect.conversation.carpenter_${pair + 1}`);
  }
  job.dialogueIndex = index + 1;
  job.dialogueNextTick = system.currentTick + DIALOGUE_INTERVAL_TICKS;
}

function placeEffect(dimension, pos) {
  try {
    const loc = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
    dimension.playSound("dig.wood", loc, { volume: 0.6, pitch: 1.0 });
    dimension.spawnParticle("minecraft:dust_plume", loc);
  } catch (e) {
    console.warn(`${LOG} placeEffect error: ${e}`);
  }
}

function completeEffect(job) {
  try {
    const loc = centerOf(job);
    job.dimension.playSound("random.levelup", loc, { volume: 1.0, pitch: 1.0 });
    for (let i = 0; i < 8; i++) {
      job.dimension.spawnParticle("minecraft:villager_happy", {
        x: loc.x + (Math.random() - 0.5) * 4,
        y: loc.y + Math.random() * 1.5,
        z: loc.z + (Math.random() - 0.5) * 4
      });
    }
  } catch (e) {
    console.warn(`${LOG} completeEffect error: ${e}`);
  }
}

function carpenterGroundSafe(job, target) {
  const x = Math.floor(target.x), y = Math.floor(target.y), z = Math.floor(target.z);
  const { min, max } = job.dimension.heightRange;
  if (y - 1 < min || y + 1 >= max) return false;
  const floor = job.dimension.getBlock({ x, y: y - 1, z });
  const feet = job.dimension.getBlock({ x, y, z });
  const head = job.dimension.getBlock({ x, y: y + 1, z });
  return Boolean(floor && workbenches.isSafeCarpenterFloor(floor.typeId) && feet?.isAir && head?.isAir);
}

function carpenterTargetLoaded(job, target) {
  const x = Math.floor(target.x), y = Math.floor(target.y), z = Math.floor(target.z);
  try {
    return Boolean(
      job.dimension.getBlock({ x, y: y - 1, z }) &&
      job.dimension.getBlock({ x, y, z }) &&
      job.dimension.getBlock({ x, y: y + 1, z })
    );
  } catch (e) {
    return true;
  }
}

function carpenterGroundPositions(job, count) {
  if (count === 0) return [];
  const candidates = [];
  const minX = job.origin.x - 4, maxX = job.origin.x + job.bp.size.x + 3;
  const minZ = job.origin.z - 4, maxZ = job.origin.z + job.bp.size.z + 3;
  const reference = job.anchor ?? job.architect.location;
  for (let x = minX; x <= maxX; x++) {
    for (let z = minZ; z <= maxZ; z++) {
      if (x !== minX && x !== maxX && z !== minZ && z !== maxZ) continue;
      for (let y = job.origin.y - LEVEL_FILL_DEPTH; y <= job.origin.y + 3; y++) {
        const target = { x: x + 0.5, y, z: z + 0.5 };
        if (!carpenterGroundSafe(job, target)) continue;
        const dx = reference.x - target.x, dz = reference.z - target.z;
        candidates.push({ target, distance: dx * dx + dz * dz });
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);
  const selected = [];
  for (let i = 0; i < count; i++) {
    const reverse = job.carpenterRank === 2 || (job.carpenterRank >= 3 && i % 2 === 1);
    const ordered = reverse ? [...candidates].reverse() : candidates;
    const candidate = ordered.find(({ target }) => selected.every((other) =>
      Math.abs(other.x - target.x) >= 1 || Math.abs(other.z - target.z) >= 1));
    if (!candidate) throw new Error("大工が安全に立てる地上の場所が不足しています");
    selected.push(candidate.target);
  }
  return selected;
}

function carpenterGatherPositions(job, count) {
  const reference = job.architect.location;
  const candidates = [];
  const centerX = Math.floor(reference.x), centerY = Math.floor(reference.y), centerZ = Math.floor(reference.z);
  for (let x = centerX - 6; x <= centerX + 6; x++) {
    for (let z = centerZ - 6; z <= centerZ + 6; z++) {
      for (let y = centerY - 2; y <= centerY + 2; y++) {
        const target = { x: x + 0.5, y, z: z + 0.5 };
        const distance = (target.x - reference.x) ** 2 + (target.y - reference.y) ** 2 + (target.z - reference.z) ** 2;
        if (distance < 1 || distance > 36 || !carpenterGroundSafe(job, target)) continue;
        candidates.push({ target, distance });
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);
  const selected = [];
  for (const candidate of candidates) {
    if (selected.some((pos) => Math.abs(pos.x - candidate.target.x) < 1 &&
        Math.abs(pos.z - candidate.target.z) < 1)) continue;
    selected.push(candidate.target);
    if (selected.length === count) return selected;
  }
  throw new Error("棟梁の近くに大工が集合できる安全な場所が不足しています");
}

function scaffoldTargetSafe(job, target) {
  const x = Math.floor(target.x), y = Math.floor(target.y), z = Math.floor(target.z);
  const base = job.origin.y - (job.bp.groundOffset || 0);
  const { min, max } = job.dimension.heightRange;
  if (base - 1 < min || y - 1 < min || y + 1 >= max) return false;
  const floor = job.dimension.getBlock({ x, y: y - 1, z });
  const feet = job.dimension.getBlock({ x, y, z });
  const head = job.dimension.getBlock({ x, y: y + 1, z });
  if (!(floor?.typeId === TEMP_SCAFFOLD && feet?.isAir && head?.isAir)) return false;
  for (let layerY = base; layerY < y; layerY++) {
    const recorded = job.temp.some((t) => t.id === TEMP_SCAFFOLD && t.placed &&
      t.pos.x === x && t.pos.y === layerY && t.pos.z === z);
    if (!recorded || job.dimension.getBlock({ x, y: layerY, z })?.typeId !== TEMP_SCAFFOLD) return false;
  }
  const support = job.dimension.getBlock({ x, y: base - 1, z });
  return Boolean(support && workbenches.isSafeCarpenterFloor(support.typeId));
}

function carpenterScaffoldPositions(job) {
  const columns = new Map();
  for (const t of job.temp) {
    if (t.id !== TEMP_SCAFFOLD || !t.placed) continue;
    const key = `${t.pos.x},${t.pos.z}`;
    if (!columns.has(key) || columns.get(key).pos.y < t.pos.y) columns.set(key, t);
  }
  const reference = job.anchor ?? job.architect.location;
  const candidates = [...columns.values()].map((t) => {
    const target = { x: t.pos.x + 0.5, y: t.pos.y + 1, z: t.pos.z + 0.5 };
    const dx = target.x - reference.x, dz = target.z - reference.z;
    return { target, distance: dx * dx + dz * dz };
  }).filter(({ target }) => scaffoldTargetSafe(job, target)).sort((a, b) => a.distance - b.distance);
  if (!job.carpenterColumns) {
    const planned = new Map();
    for (const t of job.temp) {
      if (t.id !== TEMP_SCAFFOLD) continue;
      const key = `${t.pos.x},${t.pos.z}`;
      if (!planned.has(key)) {
        const dx = t.pos.x + 0.5 - reference.x, dz = t.pos.z + 0.5 - reference.z;
        planned.set(key, { x: t.pos.x, z: t.pos.z, distance: dx * dx + dz * dz });
      }
    }
    const available = [...planned.values()].sort((a, b) => a.distance - b.distance);
    job.carpenterColumns = job.carpenters.map((_, i) => {
      const reverse = job.carpenterRank === 2 || (job.carpenterRank >= 3 && i % 2 === 1);
      return reverse ? available.pop() : available.shift();
    });
  }
  return job.carpenters.map((_, i) => {
    if (job.carpenterGroundOnly?.has(i)) return job.carpenterGround[i];
    const column = job.carpenterColumns[i];
    const candidate = candidates.find(({ target }) => column &&
      Math.floor(target.x) === column.x && Math.floor(target.z) === column.z);
    const previous = job.carpenterPositions[i];
    return previous &&
      previous.y > (candidate?.target.y ?? -Infinity) && scaffoldTargetSafe(job, previous)
      ? previous : candidate ? candidate.target : job.carpenterGround[i];
  });
}

function beginCarpenterMoves(job, targets, next, background = false) {
  job.carpenterMoves = { targets, next, index: 0, background };
  if (!background) job.phase = "carpenter_moves";
}

function removeCarpenterDestination(job) {
  if (!job.carpenterDestination) return;
  try {
    if (job.carpenterDestination.isValid) job.carpenterDestination.remove();
    world.setDynamicProperty(CARPENTER_MARKER, undefined);
    job.carpenterDestination = undefined;
  } catch (e) {
    console.warn(`${LOG} carpenter destination cleanup error: ${e}`);
    job.carpenterDestination = undefined;
    world.setDynamicProperty(CARPENTER_MARKER, undefined);
  }
}

function clearStaleCarpenterDestination() {
  const id = world.getDynamicProperty(CARPENTER_MARKER);
  if (id === undefined) return true;
  if (typeof id !== "string" || !id) throw new Error("invalid carpenter destination reservation");
  if ([...jobs.values()].some((job) => job.carpenterDestination?.id === id)) return false;
  const marker = world.getEntity(id);
  if (!marker?.isValid) {
    world.setDynamicProperty(CARPENTER_MARKER, undefined);
    console.warn(`${LOG} stale carpenter destination reservation cleared: id=${id}`);
    return true;
  }
  if (marker.typeId !== "nonax:carpenter_destination") throw new Error("carpenter destination reservation mismatch");
  marker.remove();
  world.setDynamicProperty(CARPENTER_MARKER, undefined);
  console.warn(`${LOG} stale carpenter destination removed: id=${id}`);
  return true;
}

function fallbackCarpenterToGround(job, index, reason) {
  const actor = job.carpenters[index], ground = job.carpenterGround[index];
  if (!carpenterGroundSafe(job, ground)) {
    throw new Error(`大工の地上退避先が安全ではありません: ${actor.id}`);
  }
  const moves = job.carpenterMoves;
  const moving = moves && moves.index === index && moves.started;
  if (moving) removeCarpenterDestination(job);
  if (!job.carpenterGroundOnly) job.carpenterGroundOnly = new Set();
  job.carpenterGroundOnly.add(index);
  job.carpenterPositions[index] = undefined;
  if (moves && index >= moves.index) moves.targets[index] = ground;
  if (moves && index >= moves.index) {
    actor.triggerEvent("nonax:start_carpenter_travel");
    moves.started = false;
    moves.settleDeadline = undefined;
    moves.groundConfirmTick = undefined;
  }
  console.warn(`${LOG} carpenter fallback to ground: id=${actor.id} reason=${reason}`);
  notify(job.player, "§e足場を安全に使えない大工は、地上で建築を続けます。");
}

function stepCarpenterMoves(job) {
  const moves = job.carpenterMoves;
  if (moves.index >= job.carpenters.length) {
    job.carpenterMoves = undefined;
    if (!moves.background) {
      job.phase = moves.next;
      job.nextTick = system.currentTick;
      job.buildClock = system.currentTick;
      if (moves.next === "build") setArchitectWorking(job, true);
    }
    return;
  }
  const actor = job.carpenters[moves.index], target = moves.targets[moves.index];
  if (!actor.isValid || actor.dimension.id !== job.dimension.id) throw new Error(`大工が読み込まれていません: ${actor.id}`);
  if (!carpenterTargetLoaded(job, target)) {
    pauseJob(job, target, `大工の移動先が読み込まれていません: ${actor.id}`);
    return;
  }
  const isScaffold = target.y !== job.carpenterGround[moves.index].y ||
    target.x !== job.carpenterGround[moves.index].x || target.z !== job.carpenterGround[moves.index].z;
  if (!(isScaffold ? scaffoldTargetSafe(job, target) : carpenterGroundSafe(job, target))) {
    if (moves.background && isScaffold) {
      fallbackCarpenterToGround(job, moves.index, "scaffold destination unsafe");
      return;
    }
    throw new Error(`大工の移動先が安全ではありません: ${target.x},${target.y},${target.z}`);
  }
  const previous = job.carpenterPositions[moves.index];
  if (moves.background && previous && previous.x === target.x && previous.y === target.y && previous.z === target.z &&
      actor.isOnGround && Math.floor(actor.location.x) === Math.floor(target.x) &&
      Math.floor(actor.location.z) === Math.floor(target.z) && Math.abs(actor.location.y - target.y) <= 0.15) {
    moves.index++;
    return;
  }
  if (!moves.started) {
    if ([...jobs.values()].some((other) => other !== job && other.carpenterDestination)) return;
    if (!clearStaleCarpenterDestination()) {
      moves.waitDeadline = Math.max(moves.waitDeadline ?? 0, system.currentTick + 20);
      console.warn(`${LOG} carpenter marker unavailable; waiting for walking route: id=${actor.id}`);
      return;
    }
    actor.triggerEvent("nonax:start_carpenter_travel");
    job.carpenterDestination = job.dimension.spawnEntity("nonax:carpenter_destination", target);
    try {
      world.setDynamicProperty(CARPENTER_MARKER, job.carpenterDestination.id);
    } catch (e) {
      job.carpenterDestination.remove();
      job.carpenterDestination = undefined;
      throw e;
    }
    moves.deadline = system.currentTick + CARPENTER_TRAVEL_TIMEOUT;
    moves.maxDeadline = system.currentTick + 600;
    moves.previousDistance = Math.hypot(actor.location.x - target.x, actor.location.y - target.y, actor.location.z - target.z);
    moves.started = true;
    console.warn(`${LOG} carpenter travel: id=${actor.id} target=${target.x},${target.y},${target.z}`);
  }
  const dx = actor.location.x - target.x, dy = actor.location.y - target.y, dz = actor.location.z - target.z;
  const reached = dx * dx + dz * dz <= 0.36 && Math.abs(dy) <= 0.15 && actor.isOnGround &&
    Math.floor(actor.location.x) === Math.floor(target.x) && Math.floor(actor.location.z) === Math.floor(target.z);
  if (!reached) {
    moves.groundConfirmTick = undefined;
    if (moves.settleDeadline !== undefined) {
      if (system.currentTick < moves.settleDeadline) return;
      if (moves.background && isScaffold) {
        fallbackCarpenterToGround(job, moves.index, "scaffold landing unconfirmed");
        return;
      }
      if (moves.background) {
        fallbackCarpenterToGround(job, moves.index, "ground landing unconfirmed");
      } else {
        job.carpenterGroundOnly ??= new Set();
        job.carpenterGroundOnly.add(moves.index);
        moves.settleDeadline = undefined;
        moves.started = false;
        moves.targets[moves.index] = job.carpenterGround[moves.index];
        removeCarpenterDestination(job);
        actor.triggerEvent("nonax:start_carpenter_travel");
        console.warn(`${LOG} carpenter ground landing fallback; retrying on foot: id=${actor.id}`);
      }
      return;
    }
    if (system.currentTick < moves.deadline) return;
    const remaining = Math.hypot(dx, dy, dz);
    if (system.currentTick < moves.maxDeadline && moves.previousDistance - remaining >= 0.5) {
      moves.previousDistance = remaining;
      moves.deadline = Math.min(moves.maxDeadline, system.currentTick + CARPENTER_TRAVEL_TIMEOUT);
      return;
    }
    removeCarpenterDestination(job);
    moves.started = false;
    moves.deadline = system.currentTick + CARPENTER_TRAVEL_TIMEOUT;
    moves.maxDeadline = system.currentTick + 600;
    actor.triggerEvent("nonax:start_carpenter_travel");
    console.warn(`${LOG} carpenter travel timed out; retrying on foot: id=${actor.id}`);
    return;
  }
  if (moves.groundConfirmTick === undefined) {
    moves.groundConfirmTick = system.currentTick + 1;
    return;
  }
  if (system.currentTick < moves.groundConfirmTick) return;
  removeCarpenterDestination(job);
  actor.triggerEvent(job.phase === "build" ? "nonax:start_carpenter_work" : "nonax:wait_carpenter");
  job.carpenterPositions[moves.index] = target;
  moves.started = false;
  moves.settleDeadline = undefined;
  moves.maxDeadline = undefined;
  moves.previousDistance = undefined;
  moves.groundConfirmTick = undefined;
  moves.waitDeadline = undefined;
  moves.index++;
}

function removeMaterialFetchMarker(job) {
  const marker = job.materialFetch?.marker;
  if (marker?.isValid) marker.remove();
  if (marker?.id === world.getDynamicProperty(CARPENTER_MARKER)) {
    world.setDynamicProperty(CARPENTER_MARKER, undefined);
  }
  if (job.materialFetch) job.materialFetch.marker = undefined;
}

function setMaterialFetchTarget(job, target) {
  const marker = job.dimension.spawnEntity("nonax:carpenter_destination", target);
  world.setDynamicProperty(CARPENTER_MARKER, marker.id);
  job.materialFetch.marker = marker;
  job.materialFetch.target = target;
  job.materialFetch.deadline = system.currentTick + MATERIAL_FETCH_TIMEOUT_TICKS;
}

function cancelMaterialFetch(job) {
  const fetch = job.materialFetch;
  if (!fetch) return;
  try {
    removeMaterialFetchMarker(job);
    if (fetch.actor?.isValid) fetch.actor.triggerEvent("nonax:start_carpenter_work");
  } catch (e) {
    console.warn(`${LOG} material fetch cleanup error: ${e}`);
  }
  job.carriedMaterials?.clear();
  job.materialFetch = undefined;
  job.materialFetchNextTick = system.currentTick + MATERIAL_FETCH_INTERVAL_TICKS;
}

function beginMaterialFetch(job) {
  if (job.materialFetch || job.index === 0 ||
      system.currentTick < (job.materialFetchNextTick ?? 0) ||
      !architectChests?.hasRegisteredChests?.(job.dimension)) return;
  if ([...jobs.values()].some((other) => other !== job && other.materialFetch)) return;
  if (job.carpenterDestination) {
    removeCarpenterDestination(job);
    job.carpenterMoves = undefined;
  } else if (!clearStaleCarpenterDestination()) return;
  for (let i = 0; i < (job.carpenters?.length ?? 0); i++) {
    const actor = job.carpenters[i];
    if (!actor?.isValid || actor.dimension.id !== job.dimension.id) continue;
    const ground = job.carpenterGround[i];
    if (!ground || !carpenterGroundSafe(job, ground)) continue;
    const access = architectChests?.nearestAccessPoint?.(job.dimension, actor.location);
    if (!access) continue;
    const dx = actor.location.x - ground.x, dy = actor.location.y - ground.y, dz = actor.location.z - ground.z;
    let descended = false;
    if (Math.abs(dy) > 0.15 || dx * dx + dz * dz > 1) {
      descended = true;
      console.warn(`${LOG} material fetch descent start: actor=${actor.id}`);
    }
    job.carriedMaterials ??= new Map();
    job.materialFetch = {
      actor, actorIndex: i, phase: descended ? "descending" : "to_chest", descended,
      returnTarget: { ...ground }
    };
    job.materialFetch.accessTarget = access.target;
    setMaterialFetchTarget(job, descended ? ground : access.target);
    actor.triggerEvent("nonax:start_carpenter_travel");
    const variation = (job.materialFetchDialogueIndex ?? 0) % 4 + 1;
    job.materialFetchDialogueIndex = variation % 4;
    job.materialFetch.dialogueVariation = variation;
    constructionDialogue(job, "architect", `nonax.architect.conversation.fetch_command_${variation}`);
    constructionDialogue(job, "carpenter", `nonax.architect.conversation.fetch_ack_${variation}`);
    console.warn(`${LOG} material fetch start: actor=${actor.id} target=${access.target.x},${access.target.y},${access.target.z}`);
    return;
  }
}

function stepMaterialFetch(job) {
  const fetch = job.materialFetch;
  if (!fetch) return;
  const actor = fetch.actor;
  if (!actor?.isValid) {
    cancelMaterialFetch(job);
    return;
  }
  const target = fetch.target;
  const dx = actor.location.x - target.x, dy = actor.location.y - target.y, dz = actor.location.z - target.z;
  const arrived = actor.isOnGround && dx * dx + dz * dz <= 0.36 && Math.abs(dy) <= 0.15;
  if (!arrived) {
    if (system.currentTick < fetch.deadline) return;
    actor.triggerEvent("nonax:start_carpenter_travel");
    fetch.deadline = system.currentTick + MATERIAL_FETCH_TIMEOUT_TICKS;
    console.warn(`${LOG} material fetch travel retrying on foot: actor=${actor.id}`);
    return;
  }
  removeMaterialFetchMarker(job);
  if (fetch.phase === "descending") {
    job.carpenterPositions[fetch.actorIndex] = { ...fetch.returnTarget };
    fetch.phase = "to_chest";
    setMaterialFetchTarget(job, fetch.accessTarget);
    actor.triggerEvent("nonax:start_carpenter_travel");
    console.warn(`${LOG} material fetch descended: actor=${actor.id}`);
    return;
  }
  if (fetch.phase === "to_chest") {
    const requirements = materialRequirementsForNextStep(job);
    const [materialId] = requirements.keys();
    job.carriedMaterials.clear();
    if (materialId) job.carriedMaterials.set(materialId, 1);
    fetch.phase = "returning";
    actor.triggerEvent("nonax:carry_material");
    constructionDialogue(job, "carpenter",
      `nonax.architect.conversation.carrying_materials_${fetch.dialogueVariation}`);
    setMaterialFetchTarget(job, fetch.returnTarget);
    console.warn(`${LOG} material fetch returning: actor=${actor.id}`);
    return;
  }
  actor.triggerEvent("nonax:start_carpenter_work");
  if (fetch.descended) job.carpenterGroundOnly?.delete(fetch.actorIndex);
  job.carriedMaterials?.clear();
  job.materialFetch = undefined;
  job.materialFetchNextTick = system.currentTick + MATERIAL_FETCH_INTERVAL_TICKS;
  constructionDialogue(job, "architect",
    `nonax.architect.conversation.materials_arrived_${fetch.dialogueVariation}`);
  console.warn(`${LOG} material fetch complete: actor=${actor.id}`);
}

function initializeCarpenters(job) {
  const rank = job.architect.getDynamicProperty(PROP_RANK);
  if (!Number.isInteger(rank) || rank < 1 || rank > 5) throw new Error("棟梁のランクを確認できません");
  job.carpenterRank = rank;
  const carpenters = workbenches.loadedCarpenters(job.architect)
    .filter((actor) => actor.dimension.id === job.dimension.id);
  const ground = carpenterGroundPositions(job, carpenters.length);
  job.carpenters = carpenters;
  job.finishedCarpenters = [];
  job.carpenterGround = ground;
  job.carpenterPositions = [];
  for (let i = 0; i < job.carpenters.length; i++) {
    const actor = job.carpenters[i], target = job.carpenterGround[i];
    actor.setDynamicProperty(CARPENTER_RECOVERY, JSON.stringify({ ...target, dimension: job.dimension.id }));
    workbenches.suspendCarpenter(actor.id);
    actor.triggerEvent("nonax:wait_carpenter");
  }
  job.scaffoldLayer = -1;
  job.carriedMaterials ??= new Map();
  job.dialogueIndex ??= 0;
  job.dialogueNextTick = system.currentTick + DIALOGUE_INTERVAL_TICKS;
  job.materialFetchNextTick = system.currentTick + MATERIAL_FETCH_INTERVAL_TICKS;
  job.buildSpeed = 1 + (job.carpenterRank - 1) * 0.25 *
    job.carpenters.length / CARPENTER_LIMITS[job.carpenterRank - 1];
  console.warn(`${LOG} carpenters participating: count=${job.carpenters.length} rank=${job.carpenterRank} speed=${job.buildSpeed}`);
  if (job.carpenters.length) beginCarpenterMoves(job, job.carpenterGround, "build", true);
}

function finishCarpenterEvacuation(job) {
  if (job.evacuationDeadline === undefined) {
    job.evacuationDeadline = system.currentTick + 100;
    job.evacuationRepairs = new Map();
  }
  let allSafe = true;
  for (let i = 0; i < (job.carpenters?.length ?? 0); i++) {
    const actor = job.carpenters[i], target = job.carpenterGround[i];
    if (!actor.isValid) throw new Error(`大工が読み込まれていません: ${actor.id}`);
    if (!carpenterGroundSafe(job, target)) throw new Error(`大工の退避先が安全ではありません: ${actor.id}`);
    const dx = actor.location.x - target.x, dz = actor.location.z - target.z;
    const reached = actor.dimension.id === job.dimension.id && actor.isOnGround &&
        dx * dx + dz * dz <= 0.36 && Math.abs(actor.location.y - target.y) <= 0.15 &&
        Math.floor(actor.location.x) === Math.floor(target.x) && Math.floor(actor.location.z) === Math.floor(target.z);
    if (!reached) {
      allSafe = false;
      job.evacuationConfirmedTick = undefined;
      if (system.currentTick >= job.evacuationDeadline) {
        throw new Error(`大工の退避位置を確認できません: ${actor.id} pos=${actor.location.x.toFixed(2)},${actor.location.y.toFixed(2)},${actor.location.z.toFixed(2)} target=${target.x},${target.y},${target.z} onGround=${actor.isOnGround}`);
      }
      const lastRepair = job.evacuationRepairs.get(actor.id);
      if (lastRepair === undefined || system.currentTick - lastRepair >= 20) {
        actor.triggerEvent("nonax:start_carpenter_travel");
        job.evacuationRepairs.set(actor.id, system.currentTick);
        console.warn(`${LOG} carpenter evacuation continuing on foot: id=${actor.id}`);
      }
    }
  }
  if (!allSafe) return false;
  if (job.evacuationConfirmedTick === undefined) {
    job.evacuationConfirmedTick = system.currentTick + 1;
    return false;
  }
  if (system.currentTick < job.evacuationConfirmedTick) return false;
  for (const actor of job.carpenters) {
    actor.triggerEvent("nonax:stop_celebrating");
    actor.setDynamicProperty(CARPENTER_RECOVERY, undefined);
  }
  return true;
}

function finishJob(job, ok, reason, message) {
  if (job.materialFetch) cancelMaterialFetch(job);
  if (job.carpenters?.length && !job.finishing) {
    job.finishing = { ok, reason, message };
    removeCarpenterDestination(job);
    if (ok) {
      const positions = carpenterGatherPositions(job, job.carpenters.length);
      for (let i = 0; i < job.carpenters.length; i++) {
        job.carpenters[i].setDynamicProperty(CARPENTER_RECOVERY,
          JSON.stringify({ ...positions[i], dimension: job.dimension.id }));
      }
      job.carpenterGround = positions;
    }
    for (const actor of job.carpenters) {
      if (actor.isValid) actor.triggerEvent("nonax:wait_carpenter");
    }
    beginCarpenterMoves(job, job.carpenterGround, "carpenter_finish");
    return;
  }
  completeJob(job, ok, reason, message);
}

function completeJob(job, ok, reason, message, retainScaffolds = false) {
  let cancellationKey = "nonax.architect.conversation.cancelled";
  let cancellationWith;
  if (!ok && job.cancelledBySiteSign) {
    const rollback = rollbackPlacedConstruction(job);
    if (!rollback.ok) {
      cancellationKey = "nonax.architect.conversation.cancelled_restore_failed";
      cancellationWith = [String(rollback.reason)];
    } else if (job.blueprintConsumed) {
      returnBlueprint(job);
    }
  }
  if (ok) clearPausedBuild(job);
  if (ok && job.architect?.isValid) {
    const placed = job.temp.filter((t) => t.placed);
    if (placed.length) {
      job.tempReservation = `${system.currentTick.toString(36)}-${Math.random().toString(36).slice(2)}`;
      const entries = placed.map((temp) => ({ dimension: job.dimension.id, temp, reservation: job.tempReservation }));
      savePendingTemporaries([...readPendingTemporaries(), ...entries]);
    }
  }
  console.warn(`${LOG} job end: ok=${ok} placed=${job.index}/${job.queue.length}${reason ? ` reason=${reason}` : ""}`);
  removeArchitectDestination(job);
  if (!ok || !job.architect?.isValid) removeTemporaries(job, retainScaffolds);
  setArchitectWorking(job, false);
  if (job.architect) {
    // 取りこぼし対策として、少し後にもう一度停止を指示する
    system.runTimeout(() => {
      if (![...jobs.values()].some((other) => other.architect?.id === job.architect.id)) {
        setArchitectWorking(job, false);
      }
    }, 20);
  }
  if (ok) {
    notify(job.player, "§a建築が完了しました。");
    completeEffect(job);
    creditArchitect(job);
    if (job.architect?.isValid) {
      job.phase = "celebrating";
      job.celebrationEnd = system.currentTick + CELEBRATION_TICKS;
      job.celebratingCarpenters = [];
      try {
        const architect = job.architect;
        const carpenters = job.finishedCarpenters ?? workbenches.loadedCarpenters(architect).filter((actor) => {
          if (actor.dimension.id !== job.dimension.id) return false;
          const dx = actor.location.x - architect.location.x;
          const dy = actor.location.y - architect.location.y;
          const dz = actor.location.z - architect.location.z;
          return dx * dx + dy * dy + dz * dz <= 256;
        });
        job.celebratingCarpenters = carpenters;
        for (const actor of [architect, ...carpenters]) {
          actor.setDynamicProperty(CELEBRATION_PROPERTY, true);
          actor.triggerEvent("nonax:celebrate");
        }
      } catch (e) {
        console.warn(`${LOG} celebration start error: ${e}`);
        notify(job.player, "§c完成演出を開始できませんでした。Content Log を確認してください。");
      }
      return;
    }
  } else {
    if (job.cancelledBySiteSign) {
      cancellationKey = cancellationKey === "nonax.architect.conversation.cancelled_restore_failed"
        ? cancellationKey
        : "nonax.architect.conversation.cancelled_sign";
    } else if (message) {
      cancellationKey = "nonax.architect.conversation.cancelled_detail";
      cancellationWith = [String(message)];
    } else if (reason) {
      cancellationKey = "nonax.architect.conversation.cancelled_detail";
      cancellationWith = [String(reason)];
    }
    notify(job.player, { rawtext: [
      { text: `<${job.architect?.nameTag || "棟梁"}> ` },
      { translate: cancellationKey, with: cancellationWith }
    ] });
  }
  releaseJob(job);
}

function returnBlueprint(job) {
  try {
    const item = new ItemStack(job.blueprintId, 1);
    const container = job.player?.isValid
      ? job.player.getComponent("minecraft:inventory")?.container
      : undefined;
    const leftover = container?.addItem(item);
    if (leftover?.amount || !container) {
      if (!job.player?.location || !job.player.isValid) throw new Error("施主に設計図を返却できません");
      job.dimension.spawnItem(leftover ?? item, job.player.location);
    }
    console.warn(`${LOG} blueprint returned: id=${job.blueprintId} player=${job.player.id}`);
  } catch (error) {
    console.warn(`${LOG} blueprint return failed: ${error}`);
    notify(job.player, "§c設計図の返却に失敗しました。Content Log を確認してください。");
  }
}

function rollbackPlacedConstruction(job) {
  const placed = job.queue.slice(0, job.index);
  const materials = new Map();
  const rollback = [];
  const skipped = [];
  for (const step of placed) {
    const block = job.dimension.getBlock(step.pos);
    if (!block) {
      skipped.push({ step, reason: "unloaded" });
      continue;
    }
    if (block.typeId !== step.id) {
      skipped.push({ step, actual: block.typeId });
      continue;
    }
    const materialId = constructionMaterialId(step.id, step.states);
    if (materialId) materials.set(materialId, (materials.get(materialId) ?? 0) + 1);
    rollback.push({ step, block });
  }
  if (job.player.getGameMode?.() === "Survival" &&
      materials.size && !architectChests.canStoreMaterials(job.dimension, materials)) {
    return { ok: false, reason: "棟梁のチェストに返却用の空きがありません" };
  }
  let removed = 0;
  try {
    for (const { block } of rollback) {
      block.setPermutation(BlockPermutation.resolve(AIR));
      removed++;
    }
    if (job.player.getGameMode?.() === "Survival" &&
        materials.size && !architectChests.storeMaterials(job.dimension, materials)) {
      for (const { block, step } of rollback) {
        block.setPermutation(BlockPermutation.resolve(step.id, step.states));
      }
      return { ok: false, reason: "棟梁のチェストへの返却中に在庫が変わりました" };
    }
  } catch (error) {
    for (const { block, step } of rollback.slice(0, removed)) {
      try {
        block.setPermutation(BlockPermutation.resolve(step.id, step.states));
      } catch (restoreError) {
        console.warn(`${LOG} construction rollback restore error: ${restoreError}`);
      }
    }
    console.warn(`${LOG} construction rollback failed: ${error} removed=${removed} skipped=${skipped.length}`);
    return { ok: false, reason: String(error) };
  }
  console.warn(`${LOG} construction rollback: removed=${removed} skipped=${skipped.length} returned=${job.player.getGameMode?.() === "Survival" ? [...materials.values()].reduce((sum, amount) => sum + amount, 0) : 0}`);
  if (!rollbackLeveling(job)) {
    return { ok: false, reason: "整地前の地形を復元できません" };
  }
  return { ok: true, removed, skipped: skipped.length };
}

function rollbackLeveling(job) {
  const restored = [];
  try {
    for (const entry of [...(job.levelUndo ?? [])].reverse()) {
      const block = job.dimension.getBlock(entry.pos);
      if (!block) throw new Error(`整地復元位置が読み込まれていません (${entry.pos.x}, ${entry.pos.y}, ${entry.pos.z})`);
      block.setPermutation(BlockPermutation.resolve(entry.id, entry.states));
      restored.push(entry);
    }
    job.levelUndo = [];
    console.warn(`${LOG} leveling rollback: restored=${restored.length}`);
    return true;
  } catch (error) {
    console.warn(`${LOG} leveling rollback failed: ${error}`);
    for (const entry of restored.reverse()) {
      try {
        job.dimension.getBlock(entry.pos)?.setPermutation(
          BlockPermutation.resolve(entry.id === AIR ? LEVEL_FILL : AIR));
      } catch (restoreError) {
        console.warn(`${LOG} leveling rollback restore failed: ${restoreError}`);
      }
    }
    return false;
  }
}

function releaseJob(job) {
  clearPausedBuild(job);
  jobs.delete(job.player.id);
  if (jobs.size === 0 && timerId !== undefined) {
    system.clearRun(timerId);
    timerId = undefined;
  }
}

function finishCelebration(job) {
  const cleanupSaved = removeTemporaries(job);
  if (job.tempReservation && cleanupSaved) {
    try {
      savePendingTemporaries(readPendingTemporaries().filter((entry) => entry.reservation !== job.tempReservation));
      job.tempReservation = undefined;
    } catch (e) {
      console.warn(`${LOG} celebration cleanup reservation error: ${e}`);
      notify(job.player, "§c仮設物の撤去予約を更新できませんでした。Content Log を確認してください。");
    }
  }
  const actors = [
    { actor: job.architect, event: "nonax:stop_work" },
    ...job.celebratingCarpenters.map((actor) => ({ actor, event: "nonax:stop_celebrating" }))
  ];
  for (const { actor, event } of actors) {
    try {
      if (!actor?.isValid) continue;
      if (!actor.getDynamicProperty(CELEBRATION_PROPERTY)) continue;
      actor.triggerEvent(event);
      actor.setDynamicProperty(CELEBRATION_PROPERTY, undefined);
    } catch (e) {
      console.warn(`${LOG} celebration cleanup error: actor=${actor?.id} error=${e}`);
      notify(job.player, "§c完成演出から復帰できませんでした。再読み込み時に再試行します。Content Log を確認してください。");
    }
  }
  for (const actor of job.celebratingCarpenters) workbenches.suspendCarpenter(actor.id);
  job.phase = "follow_pending";
  job.followTick = system.currentTick + 2;
}

function failCarpenterEvacuation(job, error) {
  try { removeCarpenterDestination(job); } catch (cleanupError) {
    console.warn(`${LOG} carpenter destination could not be removed: ${cleanupError}`);
  }
  notify(job.player, "§c大工の退避を確認できません。足場を撤去し、大工の復旧を再試行します。Content Log を確認してください。");
  completeJob(job, false, `大工の退避に失敗しました: ${error}`);
  workbenches.reconcileFollow();
}

function tickJobs() {
  for (const job of [...jobs.values()]) {
    try {
      if (job.phase === "paused") {
        if (system.currentTick < (job.pauseRetryTick ?? 0)) continue;
        job.pauseRetryTick = system.currentTick + (
          job.pauseReason === "建築材料不足" || job.pauseReason === "建築材料更新待ち"
            ? MATERIAL_RECHECK_TICKS
            : PAUSE_RETRY_TICKS
        );
        resumeJob(job);
        continue;
      }
      if (job.phase === "follow_pending") {
        if (system.currentTick >= job.followTick) {
          releaseJob(job);
          workbenches.reconcileFollow();
        }
        continue;
      }
      if (job.phase === "celebrating") {
        if (system.currentTick >= job.celebrationEnd) finishCelebration(job);
        continue;
      }
      if (job.phase === "carpenter_finish") {
        if (!finishCarpenterEvacuation(job)) continue;
        job.finishedCarpenters = job.carpenters;
        const { ok, reason, message } = job.finishing;
        if (!ok) {
          for (const actor of job.carpenters) workbenches.suspendCarpenter(actor.id);
          job.carpenters = [];
        }
        completeJob(job, ok, reason, message);
        if (!ok) workbenches.reconcileFollow();
        continue;
      }
      if (job.phase === "carpenter_moves" && job.finishing) {
        stepCarpenterMoves(job);
        continue;
      }
      if (!job.player.isValid) {
        finishJob(job, false, "プレイヤーが退出しました");
        continue;
      }
      if (job.materialFetch) stepMaterialFetch(job);
      if (job.phase === "carpenter_moves") {
        stepCarpenterMoves(job);
        continue;
      }
      if ((job.phase === "build" || job.phase === "level") && job.carpenterMoves?.background) {
        stepCarpenterMoves(job);
        if (job.phase === "paused") continue;
      }
      if (job.phase === "build") {
        stepConstructionDialogue(job);
        if (!job.materialFetch) beginMaterialFetch(job);
      }
      if (job.carpenters?.length) {
        for (let i = 0; i < job.carpenters.length; i++) {
          const actor = job.carpenters[i], position = job.carpenterPositions[i];
          if (!actor.isValid || actor.dimension.id !== job.dimension.id) throw new Error(`大工が読み込まれていません: ${actor.id}`);
          if (!position || (job.carpenterMoves && i >= job.carpenterMoves.index)) continue;
          if (!carpenterTargetLoaded(job, position)) {
            pauseJob(job, position, `大工の作業位置が読み込まれていません: ${actor.id}`);
            break;
          }
          const ground = job.carpenterGround[i];
          const isGround = position.x === ground.x && position.y === ground.y && position.z === ground.z;
          if (!(isGround ? carpenterGroundSafe(job, position) : scaffoldTargetSafe(job, position))) {
            if (!isGround && (job.phase === "build" || job.phase === "level" || job.phase === "verify")) {
              fallbackCarpenterToGround(job, i, "scaffold work position unsafe");
              continue;
            }
            throw new Error(`大工の作業位置が安全ではありません: ${actor.id}`);
          }
        }
        if (job.phase === "paused") continue;
      }
      if (job.phase === "travel_pending") {
        summonArchitectToSite(job);
        continue;
      }
      if (job.phase === "travel") {
        stepArchitectTravel(job);
        continue;
      }
      holdArchitect(job);
      if (system.currentTick < job.nextTick) continue;
      if (job.phase === "arrive") {
        if (system.currentTick < job.arriveTick) continue;
        const level = planLeveling(job.dimension, job.bp, job.origin);
        if (level.error) {
          if (level.error.includes("読み込まれていません")) {
            pauseJob(job, job.origin, level.error);
            continue;
          }
          finishJob(job, false, level.error);
          continue;
        }
        job.levelOps = level.ops;
        const tempOrigin = { ...job.origin, y: job.origin.y - (job.bp.groundOffset || 0) };
        const sign = planSign(job.dimension, job.bp, tempOrigin, job.facing);
        if (!sign) {
          finishJob(job, false, "囲いの外側に看板を立てられる場所がありません");
          continue;
        }
        job.temp = planTemporaries(job.dimension, job.bp, tempOrigin);
        placeTemporaries(job);
        placeSiteSign(job, sign);
        notify(job.player, `§a${job.bp.name}の建築を開始します。`);
        console.warn(`${LOG} site sign: pos=${sign.pos.x},${sign.pos.y},${sign.pos.z} side=${sign.side} preferred=${sign.preferred} offset=${sign.delta}`);
        if (sign.side !== sign.preferred || sign.delta !== 0) {
          notify(job.player, `§e看板の設置位置を変更しました: ${sign.pos.x}, ${sign.pos.y}, ${sign.pos.z}`);
        }
        job.phase = "level";
        if (job.architect) initializeCarpenters(job);
        job.nextTick = system.currentTick + PLACE_INTERVAL_TICKS;
        continue;
      }
      job.nextTick = system.currentTick + PLACE_INTERVAL_TICKS;
      if (job.phase === "level") {
        if (job.levelIndex === 0) {
          const sign = job.temp.find((t) => t.id === TEMP_SIGN);
          const block = sign && job.dimension.getBlock(sign.pos);
          if (!sign?.placed || !block || block.typeId !== TEMP_SIGN ||
              !signMatches(block.getComponent("minecraft:sign"), sign)) {
            finishJob(job, false, "設置した看板を維持できませんでした");
            continue;
          }
        }
        const result = stepLeveling(job);
        if (result.paused) {
          pauseJob(job, result.pos, result.reason);
          continue;
        }
        if (result.error) {
          finishJob(job, false, result.error);
          continue;
        }
        if (result.done) {
          job.phase = "build";
          if (job.architect) {
            if (!job.carpenters) initializeCarpenters(job);
            setArchitectWorking(job, true);
            for (let i = 0; i < job.carpenters.length; i++) {
              if (job.carpenterPositions[i]) job.carpenters[i].triggerEvent("nonax:start_carpenter_work");
            }
          }
        }
        savePausedBuild(job);
        continue;
      }
      if (job.phase === "verify") {
        const unloaded = job.queue.find((step) => step.deferred && !job.dimension.getBlock(step.pos));
        if (unloaded) {
          pauseJob(job, unloaded.pos, "装飾品の確認位置が読み込まれていません");
          continue;
        }
        const missing = job.queue.filter((step) =>
          step.deferred && job.dimension.getBlock(step.pos).typeId !== step.id);
        if (missing.length) {
          const first = missing[0];
          const actual = job.dimension.getBlock(first.pos);
          console.warn(`${LOG} missing decoration: expected=${first.id} states=${JSON.stringify(first.states ?? {})} actual=${actual?.typeId ?? "unloaded"} pos=${first.pos.x},${first.pos.y},${first.pos.z}`);
          finishJob(job, false, `装飾品 ${missing.length} 個を維持できませんでした (${first.pos.x}, ${first.pos.y}, ${first.pos.z})`);
        } else {
          finishJob(job, true);
        }
        continue;
      }

      const step = job.queue[job.index];
      if (job.carpenters?.length) {
        const upper = step.deferred && isDoor(step.id) ? job.queue[job.index + 1] : undefined;
        const layer = (upper?.pos.y ?? step.pos.y) - job.origin.y + (job.bp.groundOffset || 0);
        job.scaffoldLayer = Math.max(job.scaffoldLayer, layer);
        placeScaffolding(job, job.scaffoldLayer);
        if (!job.carpenterMoves && !job.materialFetch) {
          const targets = carpenterScaffoldPositions(job);
          if (targets.some((target, i) => {
            const previous = job.carpenterPositions[i];
            const actor = job.carpenters[i];
            return !previous || target.x !== previous.x || target.y !== previous.y || target.z !== previous.z ||
              !actor.isOnGround || Math.floor(actor.location.x) !== Math.floor(target.x) ||
              Math.floor(actor.location.z) !== Math.floor(target.z) || Math.abs(actor.location.y - target.y) > 0.15;
          })) beginCarpenterMoves(job, targets, "build", true);
        }
        job.buildClock = Math.max(job.buildClock ?? system.currentTick, system.currentTick - 1) +
          PLACE_INTERVAL_TICKS / job.buildSpeed;
        job.nextTick = job.buildClock;
      }
      const block = job.dimension.getBlock(step.pos);
      if (!block) {
        pauseJob(job, step.pos, "建築範囲が読み込まれていません");
        continue;
      }
      if (!block.isAir) {
        finishJob(job, false, "設置先に別のブロックが置かれました");
        continue;
      }
      if (step.deferred && isDoor(step.id)) {
        const upper = job.queue[job.index + 1];
        if (!upper || upper.id !== step.id || upper.pos.x !== step.pos.x ||
            upper.pos.y !== step.pos.y + 1 || upper.pos.z !== step.pos.z) {
          finishJob(job, false, "ドアの上下の組が不正です");
          continue;
        }
        const upperBlock = job.dimension.getBlock(upper.pos);
        if (!upperBlock) {
          pauseJob(job, upper.pos, "ドアの設置先が読み込まれていません");
          continue;
        }
        if (!upperBlock.isAir) {
          finishJob(job, false, "ドアの設置先に別のブロックが置かれました");
          continue;
        }
        if (!consumeConstructionMaterials(job, step.pos)) continue;
        const lowerPermutation = BlockPermutation.resolve(step.id, step.states);
        const upperPermutation = BlockPermutation.resolve(upper.id, upper.states);
        block.setPermutation(lowerPermutation);
        upperBlock.setPermutation(upperPermutation);
        placeEffect(job.dimension, step.pos);
        if (!job.carpenters?.length) placeScaffolding(job, upper.pos.y - job.origin.y + (job.bp.groundOffset || 0));
        job.index += 2;
      } else {
        if (!consumeConstructionMaterials(job, step.pos)) continue;
        block.setPermutation(BlockPermutation.resolve(step.id, step.states));
        placeEffect(job.dimension, step.pos);
        if (!job.carpenters?.length) placeScaffolding(job, step.pos.y - job.origin.y + (job.bp.groundOffset || 0));
        job.index++;
      }
      savePausedBuild(job);
      if (job.index >= job.queue.length) {
        if (job.queue.some((queued) => queued.deferred)) job.phase = "verify";
        else finishJob(job, true);
      }
    } catch (e) {
      console.warn(`${LOG} tick error: ${e}`);
      if (job.finishing) {
        failCarpenterEvacuation(job, e);
      } else {
        try {
          finishJob(job, false, `処理に失敗しました: ${e}`);
        } catch (cleanupError) {
          console.warn(`${LOG} job interruption error: ${cleanupError}`);
          failCarpenterEvacuation(job, cleanupError);
        }
      }
    }
  }
}

function ensureTimer() {
  if (timerId === undefined) timerId = system.runInterval(tickJobs, 1);
}

try {
  world.afterEvents.playerBreakBlock.subscribe(handlePlayerBreakBlock);
  world.afterEvents.playerPlaceBlock.subscribe((event) => {
    forgetChangedTemporary(event);
    workbenches.placed(event);
    architectChests?.placed(event);
  });
  world.beforeEvents.playerBreakBlock.subscribe((event) => {
    architectChests?.beforeBreak(event);
    if (!event.cancel) workbenches.beforeBreak(event);
  });
  world.afterEvents.entityLoad.subscribe((event) => {
    const actor = event.entity;
    if (actor.typeId === ARCHITECT_TYPE) system.run(() => workbenches.loaded(actor));
    if (actor.typeId === "nonax:carpenter") system.run(() => workbenches.carpenterLoaded(actor));
    if (actor.typeId === "nonax:carpenter_destination") system.run(() => {
      try { clearStaleCarpenterDestination(); } catch (e) { console.warn(`${LOG} carpenter destination recovery error: ${e}`); }
    });
  });
  world.afterEvents.entityDie.subscribe((event) => {
    if (event.deadEntity.typeId === "nonax:carpenter") workbenches.carpenterDeath(event.deadEntity);
  });
  world.afterEvents.playerSpawn.subscribe((event) => {
    if (event.initialSpawn) {
      system.run(() => {
        workbenches.recoverPending(event.player);
        restorePausedJob(event.player);
      });
    } else {
      system.run(() => restorePausedJob(event.player));
    }
  });
  system.runInterval(() => workbenches.reconcileLoaded(), 200);
  system.runInterval(() => workbenches.reconcileFollow(), 20);
  system.runInterval(retryPendingTemporaries, 200);
  world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
    const { player, block, itemStack, blockFace } = event;
    if (!player || !block) return;
    if (itemStack?.typeId === BLUEPRINT_HAMMER_TYPE) {
      event.cancel = true;
      return;
    }
    if (block.typeId === WORKBENCH_TYPE) {
      if (event.isFirstEvent === false) return;
      // 作業台は常に棟梁の召喚に使う（手に持ったアイテムの通常操作は行わせない）
      event.cancel = true;
      const pos = { x: block.location.x, y: block.location.y, z: block.location.z };
      const dimension = block.dimension;
      system.run(() => workbenches.summon(player, pos, dimension));
      return;
    }
    architectChests?.capturePlacement(event);
    workbenches.capturePlacement(event);
    if (event.cancel) return;
    if (!itemStack) return;
    if (!BLUEPRINTS[itemStack.typeId]) return;
    if (event.isFirstEvent === false) return;

    // 設計図は通常の操作を行わせない
    event.cancel = true;

    // 草花などをクリックした場合は、その植物の位置から建てる（空中に浮かせない）
    const offset = isPlant(block.typeId) ? { x: 0, y: 0, z: 0 } : (FACE_OFFSETS[blockFace] ?? FACE_OFFSETS.Up);
    const origin = {
      x: block.location.x + offset.x,
      y: block.location.y + offset.y,
      z: block.location.z + offset.z
    };
    const blueprintId = itemStack.typeId;
    let facing;
    try {
      const yaw = player.getRotation().y * Math.PI / 180;
      facing = { x: -Math.sin(yaw), z: Math.cos(yaw) };
    } catch (e) {
      console.warn(`${LOG} player direction error: ${e}`);
      notify(player, "§cプレイヤーの向きを取得できませんでした。");
      return;
    }
    system.run(() => {
      try {
        startJob(player, blueprintId, origin, facing);
      } catch (e) {
        console.warn(`${LOG} startJob error: ${e}`);
        notify(player, "§c建築を開始できませんでした。");
      }
    });
  });
  world.beforeEvents.itemUse.subscribe((event) => {
    try {
      if (event.itemStack.typeId !== BLUEPRINT_HAMMER_TYPE) return;
      event.cancel = true;
      const { source } = event;
      const dimension = source.dimension;
      const point = {
        x: Math.floor(source.location.x),
        y: Math.floor(source.location.y),
        z: Math.floor(source.location.z)
      };
      system.run(() => handleBlueprintHammer(source, point, dimension));
    } catch (e) {
      console.warn(`${LOG} blueprint hammer use error: ${e}`);
    }
  });
  world.afterEvents.entitySpawn.subscribe((event) => {
    try {
      const e = event.entity;
      if (e && e.typeId === ARCHITECT_TYPE && !e.nameTag) e.nameTag = rankName(1);
    } catch (err) {
      console.warn(`${LOG} entitySpawn error: ${err}`);
    }
  });
  console.warn(`${LOG} script loaded`);
} catch (e) {
  console.warn(`${LOG} init failed: ${e}`);
}

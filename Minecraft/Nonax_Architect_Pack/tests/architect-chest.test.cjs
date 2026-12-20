const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "../behavior_pack/Nonax_Architect_Pack");
const resourceRoot = path.join(__dirname, "../resource_pack/Nonax_Architect_Pack");
const parse = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const item = parse("items/nonax_architect_chest.json")["minecraft:item"];
const recipe = parse("recipes/nonax_architect_chest.json")["minecraft:recipe_shaped"];

assert.equal(item.components["minecraft:block_placer"].block, "minecraft:trapped_chest");
assert.equal(item.components["minecraft:block_placer"].replace_block_item, undefined);
assert.deepEqual(recipe.pattern, ["CCC", "CEC", "CCC"]);
assert.equal(recipe.key.C.tag, "minecraft:planks");
assert.equal(recipe.key.E.item, "minecraft:emerald");
assert.equal(recipe.result.item, "nonax:architect_chest");
assert.equal(recipe.result.count, 1);

for (const [locale, expected] of [["ja_JP", "棟梁のチェスト"], ["en_US", "Master Builder's Chest"]]) {
  const text = fs.readFileSync(path.join(resourceRoot, "texts", `${locale}.lang`), "utf8");
  const matches = text.split(/\r?\n/).filter((line) => line.startsWith("item.nonax:architect_chest="));
  assert.deepEqual(matches, [`item.nonax:architect_chest=${expected}`]);
}

console.log("Architect chest item definition tests passed");

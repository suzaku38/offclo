// Run with node tools/test_save_compaction.js. Never open the player's save.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'offclo-save-'));
const file = process.env.USER_STATE_FILE = path.join(dir, 'save.json');
const backup = file + '.pre-sa25.bak';
const state = require('../lib/state');
const inv = require('../lib/inventory');
const enchant = require('../lib/enchant');
const gacha = require('../lib/gacha');
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
function snapshot() {
    const { ItemList, CharacterList } = gacha.userResult();
    return JSON.parse(JSON.stringify({ ItemList, CharacterList }));
}
try {
    state.reset();
    const base = snapshot();
    const s = state.load();
    const e = inv.makeEquipment('Item_Equipment_R_01');
    const a = inv.makeAmulet('Item_Amulet_SSR_0001');
    const fixed = enchant.fix(enchant.roll(e, 'Item_Material_Enchant_R_01', new Set()));
    const sold = inv.makeEquipment(e.MasterEquipmentId);
    const consumed = inv.makeAmulet(a.master_amulet_id);
    s.newEquipment = [e, sold];
    s.newAmulets = [a, consumed];
    s.equipPatch = { [e.Id]: { currentEnchantId: fixed.currentEnchantId, statusList: fixed.statusList, enchantList: fixed.enchantList }, [sold.Id]: { CurrentLevel: 2 } };
    s.amuletPatch = { [a.id]: { current_level: 2, skill_effect_grade: 3 }, [consumed.id]: { current_level: 5 } };
    s.equipOwner = { [e.Id]: base.CharacterList.mainCharacterList[0].master_character_id };
    s.amuletOwner = { [a.id]: base.CharacterList.supportCharacterList[0].master_character_id };
    s.lockedEquipment = { [e.Id]: true, [sold.Id]: false };
    s.lockedAmulets = { [a.id]: true };
    s.soldEquipment = [String(sold.Id), String(base.ItemList.EquipmentList[0].Id)];
    s.soldAmulets = [consumed.id];
    delete s.offcloSaveVersion;
    const original = JSON.stringify(s, null, 1);
    const before = snapshot();
    fs.writeFileSync(file, original);
    assert.deepEqual(snapshot(), before);
    assert.equal(fs.readFileSync(backup, 'utf8'), original);
    const migrated = read();
    assert.equal(migrated.newEquipment.length, 1);
    assert.equal(migrated.newAmulets.length, 1);
    assert.deepEqual(migrated.soldEquipment, s.soldEquipment.slice(1));
    assert.deepEqual(migrated.soldAmulets, []);
    assert.deepEqual(migrated.equipPatch, {});
    assert.deepEqual(migrated.amuletPatch, {});
    assert.equal(migrated.newAmulets[0].current_level, 2);
    assert.equal(migrated.newEquipment[0].currentEnchantId, fixed.currentEnchantId);
    const rename = fs.renameSync;
    let writes = 0;
    fs.renameSync = (...args) => { writes++; return rename(...args); };
    try {
        const res = { once() {}, end() { assert.equal(read().profile.name, 'second'); } };
        state.requestScope({ path: '/test' }, res, () => {
            for (const name of ['first', 'second']) {
                state.load().profile.name = name;
                state.save();
            }
            res.end();
        });
        assert.equal(writes, 1);
        assert.equal(fs.readFileSync(backup, 'utf8'), original);
        const external = read();
        external.profile.name = 'external edit';
        fs.writeFileSync(file, JSON.stringify(external));
        assert.equal(state.load().profile.name, 'external edit');
        fs.renameSync = () => { throw new Error('test write failure'); };
        state.load().profile.name = 'unsaved';
        assert.throws(state.save, /test write failure/);
        assert.equal(state.load().profile.name, 'external edit');
    } finally { fs.renameSync = rename; }
    console.log('Save migration and batching checks passed');
} finally {
    for (const p of [file, backup, file + '.tmp']) fs.rmSync(p, { force: true });
    fs.rmdirSync(dir);
}

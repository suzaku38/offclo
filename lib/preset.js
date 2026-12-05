// Formation presets (per-quest formations for recollection, class challenge, etc.).
//   POST /v1/preset/get_or_new        { preset_master_id, create_empty }   saved preset (empty if none)
//   POST /v1/preset/restore           { preset_master_id, parameters: [{ slot_num, equipments, amulets, skills, master_main_character_id, master_support_character_id }] }
//                                     save a preset (record: the characters' current equipment, skills and amulets are sent as is)
//   POST /v1/preset/update_formation  { preset_master_id, formations: [{ character_id, slot_num, formation_id }] }  placement (A01 etc.)
// The response is { preset: [slots] }. Slot = saved content + main's StatusList, AdditionalStatus, totalBattlePower (record: same as the character's battle power).
// When a slot's equipment differs from the current equipment, AdditionalStatus and battle power are recomputed from the slot's equipment, supports and skills (formulas in lib/character_items.js and battle_power.js)
const state = require('./state');

const items = () => require('./character_items');
const nowText = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

function slotRow(presetId, p) {
    const main = p.master_main_character_id ? items().charRow(p.master_main_character_id) : null;
    const row = {
        master_preset_id: presetId, master_main_character_id: p.master_main_character_id || '', master_support_character_id: p.master_support_character_id || '',
        skill_ids: p.skills || [], equipment_ids: p.equipments || [], amulet_ids: p.amulets || [], slot_num: p.slot_num, formation_id: p.formation_id || '',
        created_at: p.created_at, updated_at: p.updated_at
    };
    if (!main) return row;
    let add = main.AdditionalStatus;
    let power = main.TotalBattlePower;
    const eqRows = items().equipmentRows();
    const nowEquips = eqRows.filter((e) => e.OwnerCharacterId === main.master_character_id);
    const slotEquips = (p.equipments || []).map((id) => eqRows.find((e) => String(e.Id) === String(id))).filter(Boolean);
    const sup = p.master_support_character_id ? items().charRow(p.master_support_character_id) : null;
    const curSkills = (items().currentSetSkills(main.master_character_id) || []).map((r) => r.master_skill_id);
    // Supports currently linked to this main (base data + relinking)
    const curSup = items().currentSupport(main.master_character_id);
    const curSupId = curSup ? curSup.master_character_id : null;
    if (!sameSet(nowEquips.map((e) => String(e.Id)), slotEquips.map((e) => String(e.Id))) || curSupId !== (p.master_support_character_id || null) || !sameSet(curSkills, p.skills || [])) {
        add = { ...main.AdditionalStatus, ...items().equipmentBonus(main.StatusList.TotalStatus, slotEquips) };
        power = require('./battle_power').recompute(main.TotalBattlePower,
            { main, sup: curSup, equips: nowEquips, skillIds: curSkills, trainingNodes: require('./training').currentNodes() },
            { main, mainAdditional: add, sup, equips: slotEquips, skillIds: p.skills || [], trainingNodes: require('./training').currentNodes() });
    }
    return { ...row, StatusList: main.StatusList, AdditionalStatus: add, totalBattlePower: power, mainOnlyTotalBattlePower: 0 };
}
const slotsOf = (id) => ((state.load().presets || {})[id] || []).map((p) => slotRow(id, p));

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

    app.all('/v1/preset/get_or_new', (req, res) => {
        const id = body(req).preset_master_id;
        res.json({ result: { preset: slotsOf(id) } });
    });

    app.all('/v1/preset/restore', (req, res) => {
        const b = body(req);
        const id = b.preset_master_id;
        const s = state.load();
        s.presets = s.presets || {};
        const old = s.presets[id] || [];
        const now = nowText();
        s.presets[id] = (b.parameters || []).map((p) => {
            const prev = old.find((x) => x.slot_num === p.slot_num) || {};
            return { ...p, formation_id: prev.formation_id || '', created_at: prev.created_at || now, updated_at: now };
        });
        state.save();
        console.log(`preset/restore: ${id} ${(b.parameters || []).map((p) => (p.master_main_character_id || '-') + '/' + (p.master_support_character_id || '-')).join(' ')}`);
        res.json({ result: { preset: slotsOf(id) } });
    });

    app.all('/v1/preset/update_formation', (req, res) => {
        const b = body(req);
        const id = b.preset_master_id;
        const s = state.load();
        s.presets = s.presets || {};
        const list = s.presets[id] || [];
        const now = nowText();
        for (const f of b.formations || []) {
            const slot = list.find((p) => p.slot_num === f.slot_num);
            if (slot) { slot.formation_id = f.formation_id; slot.updated_at = now; }
        }
        s.presets[id] = list;
        state.save();
        console.log(`preset/update_formation: ${id} ${(b.formations || []).map((f) => f.slot_num + ':' + f.formation_id).join(' ')}`);
        res.json({ result: { preset: slotsOf(id) } });
    });
};
module.exports.slotsOf = slotsOf;

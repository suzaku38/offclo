// Reward draws (master Reward/*.csv).
//   RewardList.csv        reward ID -> rows. RewardType 1 = fixed (all rows of DecisionRewardTable),
//                         2 = draw (LotteryCount times by weight from RandomRewardTable; blank means once), 3 = display only (not granted)
//   SheetType 4           drop box (one by weight from RewardBoxTable.csv). Drawn by lib/inventory.js when granting
// Checked against records: the Invasion_MemoryBook_03_06 drop (Book_SR ×4 × 2 kinds, Book_SSR ×3, AbyssSoul ×3) matches this interpretation
const shop = () => require('./shop');

let cache = null;
function tables() {
    if (cache) return cache;
    const T = (f) => shop().readTable(f);
    const group = (rows, key) => { const m = {}; for (const r of rows) (m[r[key]] = m[r[key]] || []).push(r); return m; };
    cache = {
        list: group(T('Reward/RewardList.csv'), 'RewardId'),
        decision: group(T('Reward/DecisionRewardTable.csv'), 'RewardTableId'),
        random: group(T('Reward/RandomRewardTable.csv'), 'RewardTableId'),
        box: group(T('Reward/RewardBoxTable.csv'), 'DropBoxId')
    };
    return cache;
}

// Exclude rows with a future ActivateDateTime
const active = (r) => !r.ActivateDateTime || !(require('./inventory').parseJst(r.ActivateDateTime) > Date.now());
const fmt = (r) => (r.RewardItemId && Number(r.Count) > 0 ? { sheet_type: Number(r.SheetType) || 1, master_id: r.RewardItemId, amount: Number(r.Count) } : null);
function weighted(rows) {
    const list = rows.filter(active);
    const total = list.reduce((a, r) => a + (Number(r.Weight) || 0), 0);
    if (total <= 0) return null;
    let x = Math.random() * total;
    for (const r of list) { x -= Number(r.Weight) || 0; if (x < 0) return r; }
    return list[list.length - 1];
}

// Draw a reward ID and return [{ sheet_type, master_id, amount }] (drop boxes stay sheet_type 4)
function roll(rewardId, times = 1) {
    const t = tables();
    const out = [];
    for (let n = 0; n < times; n++) {
        for (const row of t.list[rewardId] || []) {
            if (row.RewardType === '1') {
                for (const r of (t.decision[row.RewardTableId] || []).filter(active)) { const f = fmt(r); if (f) out.push(f); }
            } else if (row.RewardType === '2') {
                const count = Number(row.LotteryCount) || 1;
                for (let i = 0; i < count; i++) { const r = weighted(t.random[row.RewardTableId] || []); const f = r && fmt(r); if (f) out.push(f); }
            }
        }
    }
    return out;
}
// Fixed rewards only, without drawing (list of fixed ones such as first-clear rewards)
const exists = (rewardId) => !!tables().list[rewardId];

// One from a drop box
function pickBox(boxId) {
    const r = weighted(tables().box[boxId] || []);
    return r ? fmt(r) : null;
}

// Merge identical items (for display)
function merge(list) {
    const m = new Map();
    for (const f of list) { const k = f.sheet_type + '|' + f.master_id; m.set(k, { ...f, amount: (m.has(k) ? m.get(k).amount : 0) + f.amount }); }
    return [...m.values()];
}

module.exports = { roll, pickBox, merge, exists, tables };

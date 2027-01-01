// Use explicit playable SSR IDs. The missing entries in the original pool
// also include story NPCs, welfare units and unrelated limited characters.
const extras = [
    'Ch012800104', 'Ch012900204', // 1.21.5
    'Ch014300105', 'Ch009301108', 'Ch014200205', 'Ch011601208', // 1.35
    'Ch015000106', 'Ch015100104', // 1.46
    'Ch003002101', 'Ch015400107', 'Ch005102201', 'Ch015300207', // 2.3
    'Ch015900105', 'Ch000804101', 'Ch016000205', 'Ch005202201', // 2.10
    'Ch013401104', 'Ch016500105', 'Ch006402204', 'Ch016600205', // 2.22
    'Ch016900104', 'Ch006503105', 'Ch006802108', 'Ch017000204', // 3.3
    'Ch016801104', 'Ch010502108', 'Ch017900105', 'Ch008601205', // 3.15
    'Ch018200105', 'Ch018300108', // 3.22
    'Ch019500104', 'Ch001603105', 'Ch015702205', 'Ch019600204' // 4.8
];
const group = 'Sp00040', gacha = 'Sp00040_01', table = 'Final_gacha_collab_01';
const source = 'Final_gacha_jp_01';
function extend(g, en = false) {
    const base = g.gacha_group.find(x => x.gacha_group_id === 'Sp00039');
    if (!base || g.gacha_group.some(x => x.gacha_group_id === group)) return g;
    const featured = [extras[0], extras[1], extras[2]];
    g.gacha_group.push({
        ...base, gacha_group_id: group, order: base.order + 1,
        gacha_tab_name: en ? 'Free + Collab' : '無料＋コラボ',
        name: en ? 'Free SSR Guaranteed 10x Gacha (Incl. Collabs)' : 'コラボ込み！SSR1体確定10連無料ガチャ',
        description: en ? 'Unlimited free 10-pulls with at least one SSR!@@@Includes 34 additional collaboration SSR characters and variants.'
            : '何度でも無料！10連でSSR1体以上確定！@@@コラボキャラ・コラボ衣装のSSR34体を追加！',
        gacha_top_display_character_id_list: featured,
        individual_introduction_id_list: featured.map(master_id => ({ sheet_type: 2, master_id, amount: 1 }))
    });
    for (const key of ['gacha_group_setting', 'gacha_base_info', 'gacha_detail_info', 'first_basic_table', 'providing_ratio_display_parts']) {
        const rows = g[key].filter(x => x.gacha_id === 'Sp00039_01' || x.first_table_id === source);
        for (const row of rows) {
            const copy = { ...row };
            if (copy.gacha_group_id) copy.gacha_group_id = group;
            if (copy.gacha_id) copy.gacha_id = gacha;
            if (copy.first_table_id) copy.first_table_id = table;
            g[key].push(copy);
        }
    }
    return g;
}

function rates(original) {
    const rows = original.result.master_gacha.providing_ratio_item.map(x => ({ ...x, first_table_id: table }));
    // Split each category in the same proportions as the original banner.
    for (const [kind, percent] of [[31,15], [32,15], [21,11], [22,11], [11,24], [12,24]]) {
        const pool = rows.filter(x => x.gacha_display_parts_type === kind);
        for (const id of extras.filter(id => kind >= 31 && Number(id[8]) === kind % 10)) {
            const extra = { ...pool[0], item_format: { ...pool[0].item_format, master_id: id } };
            rows.push(extra);
            pool.push(extra);
        }
        // Distribute rounding remainders so the displayed rates total 100%.
        const total = percent * 100000;
        pool.forEach((row, i) => {
            const units = Math.floor(total / pool.length) + (i < total % pool.length ? 1 : 0);
            row.providing_ratio = (units / 100000).toFixed(5);
        });
    }
    rows.sort((a,b) => a.gacha_display_parts_type - b.gacha_display_parts_type);
    return { result: { master_gacha: { providing_ratio_item: rows } } };
}
// The bundled JP and EN masters start with master_gacha, followed by
// master_reward. Fall back to the full document for differently formatted files.
function readGacha(file) {
    const fs = require('fs');
    const fd = fs.openSync(file, 'r');
    try {
        const head = Buffer.allocUnsafe(2 * 1024 * 1024);
        const bytes = fs.readSync(fd, head, 0, head.length, 0);
        const offset = head.subarray(0, bytes).indexOf(',"master_reward":');
        if (offset > 0) {
            const data = JSON.parse(head.toString('utf8', 0, offset) + '}}');
            if (data.result.master_gacha) return { data, offset };
        }
    } finally { fs.closeSync(fd); }
    return { data: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')), offset: 0 };
}
module.exports = { readGacha, extend, rates, group, gacha, table, source };

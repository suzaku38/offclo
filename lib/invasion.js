const state = require('./state');
const inventory = require('./inventory');

const seconds = clock => {
    const [hour, minute] = clock.split(':').map(Number);
    return 3600 * hour + 60 * minute;
};
let cache;
function tables() {
    if (cache) return cache;
    const read = name => require('./shop').readTable('Quest/Invasion' + name + '.csv');
    const rule = inventory.tables().rule;
    const pool = mode => {
        // Later versions override individual weights, not necessarily the entire table.
        const weights = new Map();
        for (const r of read(mode + 'BaseFirstTable')) weights.set(+r.InvasionQuestType, +r.Weight);
        const groups = read(mode + 'BaseSecondTable');
        return Array.from(weights, ([type, weight]) => ({
            type, weight, groups: groups.filter(r => +r.InvasionQuestType === type)
                .map(r => ({ group: +r.InvasionQuestSubGroup, weight: +r.Weight }))
        }));
    };
    cache = {
        windows: [1, 2, 3, 4].map(i => rule['InvasionTime_HitTime' + i].split('~').map(seconds)),
        thresholds: read('StaminaBaseTiming').map(r => +r.ExpendStamina),
        limits: new Map(read('QuestDailyLimit').map(r => [+r.InvasionQuestType, +r.LimitCount])),
        time: pool('Time'), stamina: pool('Stamina'),
        timeDuration: seconds(rule.InvasionTime_ValidPeriod),
        staminaDuration: seconds(rule.InvasionStamina_ValidPeriod)
    };
    return cache;
}

function pick(rows) {
    let n = Math.random() * rows.reduce((sum, r) => sum + r.weight, 0);
    return rows.find(r => (n -= r.weight) < 0);
}

// Four time slots and three stamina slots. Roll once per JST window/threshold,
// preserving still-active slots across midnight and server restarts.
function slots(spent = 0, now = Math.floor(Date.now() / 1000), cleared) {
    const t = tables();
    const s = state.load();
    const local = now + 9 * 3600;
    const day = Math.floor(local / 86400);
    const clock = local % 86400;
    const previous = s.invasion;
    const data = previous?.day === day ? previous :
        { day, spent: 0, counts: {}, rolled: {}, entries: previous?.entries || {} };
    let changed = data !== previous;
    function draw(key, pool, duration) {
        if (data.rolled[key]) return;
        const active = Object.values(data.entries).filter(x => x.VisibleEndTime > now);
        const available = pool.map(r => ({ ...r, groups: r.groups.filter(g =>
            !active.some(x => x.InvasionQuestType === r.type && x.SubGroupNumber === g.group)) }))
            .filter(r => r.groups.length && (data.counts[r.type] || 0) < t.limits.get(r.type));
        const row = pick(available);
        if (!row) return;
        data.entries[key] = { InvasionQuestType: row.type, SubGroupNumber: pick(row.groups).group,
            VisibleStartTime: now, VisibleEndTime: now + duration };
        data.counts[row.type] = (data.counts[row.type] || 0) + 1;
        data.rolled[key] = true;
        changed = true;
    }
    const window = t.windows.findIndex(([start, end]) => clock >= start && clock < end);
    if (window >= 0) draw('time' + window, t.time, t.timeDuration);
    if (spent > 0) {
        data.spent += spent;
        changed = true;
        for (const threshold of t.thresholds) {
            if (data.spent >= threshold) draw('stamina' + threshold, t.stamina, t.staminaDuration);
        }
    }
    // Capture 0258: winning one difficulty expires the whole encounter.
    // Keep rolled flags so refreshing the list cannot immediately redraw it.
    if (cleared?._type === 3) {
        for (const entry of Object.values(data.entries)) {
            if (entry.InvasionQuestType === +cleared.QuestType && entry.SubGroupNumber === +cleared.InvasionQuestSubGroup
                && entry.VisibleStartTime <= now && entry.VisibleEndTime > now) {
                entry.VisibleEndTime = now;
                changed = true;
            }
        }
    }
    if (changed) { s.invasion = data; state.save(); }
    return Object.values(data.entries).filter(x => x.VisibleEndTime > now);
}
module.exports = { slots };

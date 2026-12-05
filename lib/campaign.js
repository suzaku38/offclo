// Active campaigns (QuestCampaign/QuestCampaign.csv).
//   Combination of Category × CampaignContent (from the master's descriptions):
//     4 all sub quests / 5 sub NORMAL / 6 sub HARD   × 1 drop amount × value
//     9 all SP quests / 10 SP (group set = filter) × 2 daily reward claims + value
//     13 master quests                                 × 2 daily reward claims + value
//     11 daily missions (mission group = filter) × 6 stamina gained × value
//     12 character quests                                   × 7 claims per day + value
// The record (2026-10-23) of "2 times per group with daily bulk skip" is explained by campaigns 510/511 (claims +1).
const inventory = require('./inventory');
const shop = () => require('./shop');

let cache = null;
const rows = () => cache || (cache = shop().readTable('QuestCampaign/QuestCampaign.csv'));
function active(category, content) {
    const now = Date.now();
    return rows().filter((r) => Number(r.Category) === category && Number(r.CampaignContent) === content
        && !(inventory.parseJst(r.Start) > now) && !(inventory.parseJst(r.End) < now));
}
const sum = (list) => list.reduce((a, r) => a + (Number(r.ContentFixedValue) || 0), 0);
const maxMul = (list) => list.reduce((a, r) => Math.max(a, Number(r.ContentFixedValue) || 1), 1);

// Extra daily reward claims. q is the quest master row (_type: 4 = SP, 10 = master), setId is the group set
function dailyRewardBonus(q, setId) {
    if (!q) return 0;
    if (q._type === 4) return sum(active(9, 2)) + sum(active(10, 2).filter((r) => !r.CategoryFilter || r.CategoryFilter === setId));
    if (q._type === 10) return sum(active(13, 2));
    return 0;
}
// Drop amount multiplier (sub quests. Difficulty 1 = NORMAL, 2 = HARD)
function dropMultiplier(q) {
    if (!q || q._type !== 2) return 1;
    const list = [...active(4, 1), ...active(Number(q.Difficulty) === 2 ? 6 : 5, 1)];
    return maxMul(list);
}
// Stamina multiplier for daily missions
function missionStaminaMultiplier(missionGroupId) {
    return maxMul(active(11, 6).filter((r) => !r.CategoryFilter || r.CategoryFilter === missionGroupId));
}
// Extra claims per day for character quests
const characterQuestBonus = () => sum(active(12, 7));

module.exports = { active, dailyRewardBonus, dropMultiplier, missionStaminaMultiplier, characterQuestBonus };

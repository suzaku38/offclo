// Shop exchanges and fragment exchanges.
//   POST /v1/shop/exchange              { ShopId, GoodsId, ExchangeCount }          one product (returned in the same shape as the real-server record data/replay/shop_exchange.json)
//   POST /v1/shop/exchange_list         { ExchangeList: [{ ShopId, GoodsId, ExchangeCount }] }  in bulk (ShopExchangeListApi)
//   POST /v1/shop/exchange_bulk         { ShopId }                                   everything in the shop's stock that can be exchanged (ShopExchangeBulkApi)
//   POST /v1/shop/fragment_exchange     { item_id_list }                             surplus fragments -> star gold medals (main) / moon gems (support)
//   POST /v1/character/exchange_class_fragment  { master_item_id, exchange_count }  class fragments -> fragments of a character of the same class
//
// Confirmed with real-server records (4 shop/exchange records):
//   - response: player_all_asset.AllItemList (post-exchange rows of the cost and gained items), item_format_list (what was gained), shop_stock_info (all), etc.
//   - for products with has_stock=true in shop_stock_info, stock is "remaining" and decreases on exchange. has_stock=false is unlimited (does not decrease)
// Guessed (no records): responses and rules of exchange_list / exchange_bulk / fragment_exchange / exchange_class_fragment
//   - fragment_exchange: converted into 1 by "required count per rarity" in master Fusion/FragmentExchange.csv. All owned, as many as possible
//   - exchange_class_fragment: 1 class fragment -> 1 character fragment (ratio unconfirmed)
// Unsupported products (return an error and log it):
//   - those costing gems (would go through payment), equipment and amulets (no instance-creation logic), owned characters
// Changes are saved in lib/state.js (item counts = itemAmounts, stock = shopStock, characters = mainCharacters, etc.).
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const masterData = require('./master');
const engage = require('./engage');

const ROOT = path.join(__dirname, '..');
const CSV = require('./paths').MASTER_CSV;

// Turn a CSV into an array of objects keyed by the names in row 2 (English header)
// (dates of events held again by lib/event_schedule.js are moved; { raw: true } reads the file as it is)
function readTable(rel, opts) {
    const text = fs.readFileSync(path.join(CSV, rel), 'utf8').replace(/^﻿/, '');
    const all = parseCsv(text);
    const head = all[1] || [];
    const rows = all.slice(2).filter((r) => r.length >= 2 && r.some((c) => c !== '')).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
    return opts && opts.raw ? rows : require('./event_schedule').applyRows(rel, rows);
}
function parseCsv(text) {
    const out = []; let row = []; let cell = ''; let q = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (q) {
            if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
        } else if (ch === '"') q = true;
        else if (ch === ',') { row.push(cell); cell = ''; }
        else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); out.push(row); row = []; cell = ''; }
        else cell += ch;
    }
    if (cell || row.length) { row.push(cell); out.push(row); }
    return out;
}

let cache = null;
function tables() {
    if (cache) return cache;
    const goods = {};
    const now = Date.now();
    // The reprint shop (ReEventGoodsTable) reuses the event shops' IDs with costs in reprint event stamps (Item_Re_EventPoint).
    // Its rows replace the event shop's rows unless that event is running now (Start..End, JST)
    const jst = (t) => { const m = /(\d+)[/-](\d+)[/-](\d+)(?:[ T](\d+):(\d+)(?::(\d+))?)?/.exec(String(t || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 9 * 3600 * 1000 : NaN; };
    const running = (r) => r && !(jst(r.Start) > now) && !(jst(r.End) < now);
    for (const f of ['Shop/GoodsTable.csv', 'Shop/EventGoodsTable.csv', 'Shop/GuildGoodsTable.csv', 'Shop/ReEventGoodsTable.csv']) {
        for (const r of readTable(f)) {
            // Flag False is not a hidden product: the client lists them (gold bullion exchange, some medal shops), so they are sold too
            if (f === 'Shop/ReEventGoodsTable.csv' && goods[r.ShopId + '|' + r.GoodsId] && running(goods[r.ShopId + '|' + r.GoodsId]._row)) continue;
            const cost = /^(?:Item:)?([A-Za-z0-9_]+)x(\d+)$/.exec(String(r.Cost || '').trim());
            const limit = [r.Limit, r.DailyLimit, r.WeeklyLimit, r.MonthlyLimit].find((v) => v !== undefined && v !== '');
            goods[r.ShopId + '|' + r.GoodsId] = {
                shopId: r.ShopId, goodsId: r.GoodsId, order: Number(r.Order) || 0, sheet: Number(r.SheetType), itemId: r.ItemId, count: Number(r.Count) || 1,
                cost: cost ? { id: cost[1], amount: Number(cost[2]) } : null, limit: limit === undefined ? null : Number(limit), _row: r
            };
        }
    }
    const packs = {};
    for (const r of readTable('Item/PackItemList.csv')) if (r.Flag !== 'False') (packs[r.ItemId] = packs[r.ItemId] || []).push({ id: r.OutputItemId, amount: Number(r.Count) || 1 });
    const fragments = {}; // Fragment item ID -> { characterId, type }
    for (const r of readTable('Item/FragmentList.csv')) fragments[r.ItemId] = { characterId: r.CharacterId, type: Number(r.FragmentType) };
    const exchangeNeed = {}; // Rarity -> number of fragments required
    for (const r of readTable('Fusion/FragmentExchange.csv')) exchangeNeed[r.Rarity] = Number(r.FragmentCount);
    cache = { goods, packs, fragments, exchangeNeed };
    return cache;
}

// ---- stock ----
let baseStock = null;
function baseStockInfo() {
    if (!baseStock) baseStock = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result.shop_stock_info;
    return baseStock;
}
const stockKey = (shopId, goodsId) => shopId + '|' + goodsId;
function baseEntry(shopId, goodsId) {
    const si = baseStockInfo();
    return [...(si.normal_goods || []), ...(si.event_goods || [])].find((x) => x.shop_id === shopId && x.goods_id === goodsId) || null;
}
// Remaining (Infinity if unlimited)
function remaining(g) {
    const saved = (state.load().shopStock || {})[stockKey(g.shopId, g.goodsId)];
    if (saved !== undefined) return saved;
    const e = baseEntry(g.shopId, g.goodsId);
    if (e) return e.has_stock ? e.stock : Infinity;
    return g.limit === null ? Infinity : g.limit;
}
const stockEntry = (shopId, goodsId, stock) => ({ has_per_day_exchangeable_time: false, per_day_exchangeable_time: 0, has_service_expired_time: false, service_expired_time: 0, user_exchange_period_time: 0, shop_id: shopId, goods_id: goodsId, has_stock: true, stock });

// Overlay saved stock on shop_stock_info in load_user_data (also used for shop_stock_info in responses)
function overlayStock(si) {
    const saved = state.load().shopStock || {};
    if (!Object.keys(saved).length) return si;
    const out = { ...si };
    const done = new Set();
    for (const key of ['normal_goods', 'event_goods']) {
        out[key] = (si[key] || []).map((x) => {
            const k = stockKey(x.shop_id, x.goods_id);
            if (saved[k] === undefined) return x;
            done.add(k);
            return { ...x, has_stock: true, stock: saved[k] };
        });
    }
    const t = tables();
    for (const [k, stock] of Object.entries(saved)) {
        if (done.has(k)) continue;
        const g = t.goods[k];
        if (!g) continue;
        out[/^Shop_(Event|Re_Event)/.test(g.shopId) ? 'event_goods' : 'normal_goods'].push(stockEntry(g.shopId, g.goodsId, stock));
    }
    return out;
}
const currentStockInfo = () => overlayStock(baseStockInfo());

// ---- giving ----
// Equipment / amulet items by ItemList category (2 equipment, 16 amulet). Item_Equipment_MasterRank_* are ordinary items (category 1, master rank material)
let itemCat = null;
const isEquipment = (id) => { itemCat = itemCat || Object.fromEntries(readTable('Item/ItemList.csv').map((r) => [r.ItemId, r.ItemCategory])); return /^Item_(Equipment|Amulet)_/.test(id) && itemCat[id] !== '1'; };
// Cost items. Paid gems are paid from the free balance (same as lib/gacha.js)
const payId = (id) => (id === 'Item_Stone_Paid' ? 'Item_Stone_Free' : id);
// Things that cannot be given (amulets, paid gems). Equipment and free gems are given by lib/inventory.js
function unsupportedItem(id) {
    if (/^Item_Stone_/.test(id) && id !== 'Item_Stone_Free') return L('有償の魔宝石', 'paid gems');
    if (isEquipment(id) && !require('./inventory').isEquipmentItem(id) && !require('./inventory').isAmuletItem(id)) return L('装備', 'equipment');
    return '';
}

// Expand what to give into items (packs into their contents). Unsupported ones go into unsupported
function expand(sheet, itemId, amount) {
    const t = tables();
    const items = []; const chars = []; const unsupported = [];
    if (sheet === 2) chars.push(itemId);
    else if (sheet !== 1) unsupported.push(L(`シート種別 ${sheet} の ${itemId}`, `${itemId} of sheet type ${sheet}`));
    else if (t.packs[itemId]) {
        for (const p of t.packs[itemId]) {
            const why = unsupportedItem(p.id);
            if (why) unsupported.push(L(`パック ${itemId} の中の${why} ${p.id}`, `${why} ${p.id} in pack ${itemId}`));
            else items.push({ id: p.id, amount: p.amount * amount });
        }
    } else if (unsupportedItem(itemId)) unsupported.push(`${unsupportedItem(itemId)} ${itemId}`);
    else items.push({ id: itemId, amount });
    return { items, chars, unsupported };
}

// Give items and characters (must be validated beforehand). Return what changed in player_all_asset shape
function grant(items, chars) {
    const gacha = require('./gacha'); // Required here to avoid a circular dependency
    const inventory = require('./inventory');
    const changed = new Set();
    const acc = inventory.newAsset();
    for (const it of items) {
        // Equipment and free gems via lib/inventory.js (equipment is added to EquipmentList, gems to the balance)
        // Random equipment tickets (Item_Rand_*) are drawn into their contents on receipt; added as a plain item they stayed unusable
        if (it.id === 'Item_Stone_Free' || inventory.isEquipmentItem(it.id) || inventory.isAmuletItem(it.id) || inventory.tables().randomTicket[it.id]) { inventory.grant([{ sheet_type: 1, master_id: it.id, amount: it.amount }], acc); continue; }
        engage.setItemAmount(it.id, engage.itemAmount(it.id) + it.amount); changed.add(it.id);
    }
    const s = state.load();
    const asset = {};
    if (acc.equipment.length) asset.EquipmentList = acc.equipment;
    if (acc.amulets.length) asset.amulet_list = acc.amulets;
    for (const id of acc.items) changed.add(id); // items drawn from random tickets
    for (const id of chars) {
        const made = gacha.makeCharacter(id);
        (made.isMain ? s.mainCharacters : s.supportCharacters).push(made.character);
        if (made.skills[0] && made.skills[0].master_skill_id) s.skillRows.push(made.skills[0]);
        const key = made.isMain ? 'MainCharacter' : 'SupportCharacter';
        (asset[key] = asset[key] || []).push(made.character);
        if (made.isMain) (asset.MainCharacterSkill = asset.MainCharacterSkill || []).push(...made.skills);
    }
    state.save();
    return { asset, changed };
}

// Validate the exchange list and execute it all at once. On failure { error }
function exchange(list) {
    const t = tables();
    const plan = []; const need = {}; const charIds = new Set();
    const owned = require('./gacha').ownedIds();
    for (const req of list) {
        const g = t.goods[stockKey(req.ShopId, req.GoodsId)];
        const n = Math.max(1, Number(req.ExchangeCount) || 1);
        if (!g) return { error: L('商品がマスターにありません: ', 'Goods not in the master data: ') + `${req.ShopId} / ${req.GoodsId}` };
        if (!g.cost) return { error: L('費用が読めない商品です: ', 'Cannot read the cost of goods: ') + g.goodsId };
        if (remaining(g) < n) return { error: L(`在庫が足りません: ${g.goodsId}(残り ${remaining(g)}、要求 ${n})`, `Not enough stock: ${g.goodsId} (left ${remaining(g)}, requested ${n})`) };
        const e = expand(g.sheet, g.itemId, g.count * n);
        if (e.unsupported.length) return { error: L('未対応の商品です: ', 'Unsupported goods: ') + e.unsupported.join(L('、', ', ')) };
        // Characters already owned (or already in this exchange) become their fragments, like duplicate gacha pulls
        const chars = [];
        for (const c of e.chars) for (let i = 0; i < n; i++) {
            if (!owned.has(c) && !charIds.has(c)) { charIds.add(c); chars.push(c); continue; }
            const d = require('./inventory').duplicateFragment(c);
            if (!d) return { error: L('欠片にできないキャラです: ', 'Character has no fragment item: ') + c };
            e.items.push({ id: d.id, amount: d.amount });
        }
        e.chars = chars;
        const costId = payId(g.cost.id);
        need[costId] = (need[costId] || 0) + g.cost.amount * n;
        plan.push({ g, n, e });
    }
    // Check and consume costs (gems also from the lib/inventory.js balance)
    const paid = require('./inventory').consume(need);
    if (paid.error) return { error: L('費用が足りません: ', 'Cannot pay the cost: ') + paid.error };
    const s = state.load();
    s.shopStock = s.shopStock || {};
    for (const p of plan) {
        const r = remaining(p.g);
        if (r !== Infinity) s.shopStock[stockKey(p.g.shopId, p.g.goodsId)] = r - p.n;
    }
    const { asset, changed } = grant(plan.flatMap((p) => p.e.items), [...charIds]);
    const ids = [...new Set([...Object.keys(need), ...changed])];
    const formats = plan.map((p) => ({ sheet_type: p.g.sheet, master_id: p.g.itemId, amount: p.g.count * p.n }));
    console.log(L('shop: 交換', 'shop: exchange'), plan.map((p) => `${p.g.goodsId} x${p.n}`).join(', '));
    return {
        result: {
            // Gems are returned as the balance (get_payment_info), not in AllItemList
            player_all_asset: { ...asset, AllItemList: ids.filter((id) => id !== 'Item_Stone_Free').map((id) => require('./inventory').itemRow(id)) },
            ExchangeCountConditionTrueIdList: [],
            item_format_list: formats,
            present_item_format_list: [],
            shop_stock_info: currentStockInfo(),
            shop_service_available_list: []
        }
    };
}

// Stock lists of the reprint shop: the record's goods, with this save's remaining stock
function reEventStock(ep, req, key) {
    const { entry } = require('./replay').lookup(ep, req);
    const out = entry ? JSON.parse(JSON.stringify(entry.response)) : { result: { [key]: [] } };
    const r = out.result || (out.result = {});
    const t = tables();
    r[key] = (r[key] || []).map((x) => {
        const g = t.goods[stockKey(x.shop_id, x.goods_id)];
        if (!g) return x;
        const left = remaining(g);
        return left === Infinity ? { ...x, has_stock: false, stock: 0 } : { ...x, has_stock: true, stock: Math.max(0, left) };
    });
    return out;
}

const pendingPayments = {}; // payment ID -> exchange result (returned by payment/update_use_currency)
const send = (res, label, r) => {
    if (r.error) { console.log(label + L(': 失敗 -', ': failed -'), r.error); return res.status(400).json({ error: r.error }); }
    res.json({ result: r.result });
};
const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

module.exports = function register(app) {
    // Reprint shop stock (the shop screen asks for it when opened). The records' stock is the recorder's, so it never went down here:
    // bought goods stayed on sale and buying them again failed. Return the stock left in this save (same as shop_stock_info)
    app.all('/v1/shop/get_re_event_shop_stock_info', (req, res) => res.json(reEventStock('shop/get_re_event_shop_stock_info', body(req), 're_event_goods')));
    app.all('/v1/shop/get_re_event_shop_old_stock_info', (req, res) => res.json(reEventStock('shop/get_re_event_shop_old_stock_info', body(req), 'old_event_goods')));

    // Goods bought with gems take two steps like the real server: shop/exchange returns the payment start (status start), and the
    // following payment/update_use_currency returns the exchange result (status complete). The client uses the result only after
    // a start (records: Shop_Stone_01_0017). The exchange itself is done here
    app.all('/v1/shop/exchange', (req, res) => {
        const b = body(req);
        const g = tables().goods[stockKey(String(b.ShopId || ''), String(b.GoodsId || ''))];
        if (!g || !g.cost || !/^Item_Stone_/.test(g.cost.id)) return send(res, 'shop/exchange', exchange([b]));
        const inventory = require('./inventory');
        const before = inventory.stones();
        const r = exchange([b]);
        if (r.error) return send(res, 'shop/exchange', r);
        const paymentId = require('crypto').randomUUID();
        const created = new Date().toISOString().replace('Z', '000Z');
        const unprocessedList = [{
            Id: Math.floor(Math.random() * 1e8) + 1e8, DmmXgPaymentId: paymentId, PlayerId: require('./inventory').userData().id || 10000001, Status: 0, ProductCategory: 2,
            ExchangeCount: Number(b.ExchangeCount) || 1, PurchaseActionType: 'ShopExchange', PurchaseActionId1: g.itemId, PurchaseActionId2: g.shopId, PurchaseActionId3: g.goodsId, PurchaseActionId4: null,
            PaidWith: null, CreatedAt: created, UpdatedAt: created
        }];
        const pay = { xgHttpStatus: 201, platformId: 'dmm', deviceId: 'pc', ratingId: null, type: 'payment', paymentId, paidStoneBalance: 0, unprocessedList };
        pendingPayments[paymentId] = { NormalGoodsExchangeCount: null, ...r.result, ...pay, status: 'complete', freeStoneBalance: inventory.stones() };
        res.json({ result: { ...pay, status: 'start', freeStoneBalance: before, player_all_asset: null, ExchangeCountConditionTrueIdList: [], item_format_list: null, present_item_format_list: null, shop_stock_info: r.result.shop_stock_info, shop_service_available_list: [] } });
    });
    // Result of goods bought with gems. If the payment ID does not match, pass on to the previous handler
    app.all('/v1/payment/update_use_currency', (req, res, next) => {
        const id = req.body && req.body.paymentId;
        if (!id || !pendingPayments[id]) return next();
        const result = pendingPayments[id];
        delete pendingPayments[id];
        res.json({ result });
    });

    app.all('/v1/shop/exchange_list', (req, res) => {
        const list = Array.isArray(body(req).ExchangeList) ? body(req).ExchangeList : [];
        if (!list.length) return send(res, 'shop/exchange_list', { error: L('ExchangeList が空です', 'ExchangeList is empty') });
        send(res, 'shop/exchange_list', exchange(list));
    });

    // Exchange the shop's products in order while stock and cost last (excluding unlimited and unsupported products)
    app.all('/v1/shop/exchange_bulk', (req, res) => {
        const shopId = String(body(req).ShopId || '');
        const t = tables();
        const have = {};
        const amountOf = (id) => (have[id] !== undefined ? have[id] : (have[id] = require('./inventory').amount(id)));
        const list = [];
        const owned = require('./gacha').ownedIds();
        for (const g of Object.values(t.goods).filter((x) => x.shopId === shopId).sort((a, b) => b.order - a.order)) {
            const rest = remaining(g);
            // Bulk exchange excludes products that cost gems (unconfirmed whether the real server does this; prevents spending gems by accident)
            if (!g.cost || rest === Infinity || rest <= 0 || /^Item_Stone_/.test(g.cost.id)) continue;
            const e = expand(g.sheet, g.itemId, g.count);
            if (e.unsupported.length || e.chars.some((c) => owned.has(c))) continue;
            const n = Math.min(e.chars.length ? 1 : rest, Math.floor(amountOf(g.cost.id) / g.cost.amount));
            if (n <= 0) continue;
            have[g.cost.id] -= g.cost.amount * n;
            list.push({ ShopId: g.shopId, GoodsId: g.goodsId, ExchangeCount: n });
        }
        if (!list.length) {
            console.log(L('shop/exchange_bulk: 交換できる商品がありません', 'shop/exchange_bulk: nothing to exchange'), shopId);
            return res.json({ result: { player_all_asset: { AllItemList: [] }, item_format_list: [], present_item_format_list: [], shop_stock_info: currentStockInfo() } });
        }
        const r = exchange(list);
        if (r.result) { delete r.result.ExchangeCountConditionTrueIdList; delete r.result.shop_service_available_list; }
        send(res, 'shop/exchange_bulk', r);
    });

    // Convert surplus fragments into star gold medals (main) / moon gems (support) by required count per rarity
    app.all('/v1/shop/fragment_exchange', (req, res) => {
        const ids = (Array.isArray(body(req).item_id_list) ? body(req).item_id_list : []).map(String);
        const t = tables();
        const gain = {}; const changed = new Set();
        for (const id of ids) {
            // Rarity from the character master (column 6 of Character.csv), main/support from the fragment type (1 / 2)
            const f = t.fragments[id];
            const row = f && masterData.tables().chars[f.characterId];
            const per = row && (f.type === 1 || f.type === 2) && t.exchangeNeed[row[5]];
            if (!per) { console.log(L('shop/fragment_exchange: 変換できないフラグメント', 'shop/fragment_exchange: fragment cannot be converted'), id); continue; }
            const units = Math.floor(engage.itemAmount(id) / per);
            if (units <= 0) continue;
            engage.setItemAmount(id, engage.itemAmount(id) - units * per);
            changed.add(id);
            const to = f.type === 1 ? 'Item_Currency_Character_Main' : 'Item_Currency_Character_Support';
            gain[to] = (gain[to] || 0) + units;
        }
        for (const [id, n] of Object.entries(gain)) { engage.setItemAmount(id, engage.itemAmount(id) + n); changed.add(id); }
        state.save();
        console.log('shop/fragment_exchange:', JSON.stringify(gain));
        res.json({
            result: {
                items: { EquipmentList: [], amulet_list: [], AllItemList: [...changed].map((id) => engage.itemRow(id)) },
                item_format_list: Object.entries(gain).map(([id, n]) => ({ sheet_type: 1, master_id: id, amount: n })),
                present_item_format_list: []
            }
        });
    });

    // Class fragments -> fragments of a character of the same class (1:1)
    app.all('/v1/character/exchange_class_fragment', (req, res) => {
        const b = body(req);
        const target = String(b.master_item_id || '');
        const n = Math.max(1, Number(b.exchange_count) || 1);
        const t = tables();
        const f = t.fragments[target];
        const row = f && masterData.tables().chars[f.characterId];
        const SOLDIER = { 1: 'Soldier', 2: 'Lancer', 3: 'Rider', 4: 'Saint', 5: 'Sorcerer', 6: 'Shooter', 7: 'Aerial', 8: 'Assassin' };
        const classItem = row && SOLDIER[row[10]] ? 'Item_Class_Fragment_' + SOLDIER[row[10]] : null;
        if (!classItem || f.type > 2) return send(res, 'exchange_class_fragment', { error: L('キャラのフラグメントではありません: ', 'Not a character fragment: ') + target });
        if (engage.itemAmount(classItem) < n) return send(res, 'exchange_class_fragment', { error: L(`${classItem} が足りません(所持 ${engage.itemAmount(classItem)}、必要 ${n})`, `Not enough ${classItem} (have ${engage.itemAmount(classItem)}, need ${n})`) });
        engage.setItemAmount(classItem, engage.itemAmount(classItem) - n);
        engage.setItemAmount(target, engage.itemAmount(target) + n);
        state.save();
        console.log('exchange_class_fragment:', classItem, '→', target, 'x' + n);
        res.json({
            result: {
                items: { EquipmentList: [], amulet_list: [], AllItemList: [engage.itemRow(classItem), engage.itemRow(target)] },
                item_format_list: [{ sheet_type: 1, master_id: target, amount: n }],
                present_item_format_list: []
            }
        });
    });
};

module.exports.overlayStock = overlayStock;
module.exports.readTable = readTable;
module.exports.expand = expand;
module.exports.grant = grant;

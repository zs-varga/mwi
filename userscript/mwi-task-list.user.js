// ==UserScript==
// @name         MWI Task List
// @namespace    zs-varga.mwi
// @version      0.5.1
// @description  Shopping and Actions tabs on the Tasks screen for your skilling tasks. A shopping line opens Buy Now with the amount filled in. You confirm every purchase and start every action yourself.
// @match        https://www.milkywayidle.com/*
// @match        https://milkywayidle.com/*
// @run-at       document-start
// @grant        GM_addStyle
// @grant        unsafeWindow
// @downloadURL  https://raw.githubusercontent.com/zs-varga/mwi/task-list/userscript/mwi-task-list.user.js
// @updateURL    https://raw.githubusercontent.com/zs-varga/mwi/task-list/userscript/mwi-task-list.user.js
// ==/UserScript==

/* Rules (agreed 2026-12-14):
 * - A task is completed if it pays >= 8 task tokens or its next coin reroll costs >= 160k.
 *   Otherwise it is stopped one action short, to be rerolled by hand. Cowbells are ignored.
 * - Progress counts on one task per action at a time, the first one. Same-action tasks are merged into one
 *   action line until (and including) the first task that is to be stopped short.
 * - What is already in the action queue is taken off the action list (shopping is not affected).
 * - An action line says what to buy first when the inventory does not cover it (counted in list order).
 * - Actions are grouped by skill. Inside a skill, actions with a task to stop short come first, then the ones to
 *   complete, each shortest total time first; upgrade item crafts stay right before the task that needs them.
 * - Shopping covers every task. Ingredients are bought; a missing upgrade item is crafted (and so on down).
 * - Artisan is taken as a chance per fraction of a material: expected amount + 2 standard deviations.
 * - The only field this fills is the Buy Now quantity, and only on your click. It places no order.
 */

'use strict';

const TL = {
    KEEP_TOKENS: 8,
    KEEP_REROLL_COST: 160000,
    REROLL_BASE: 10000,
    REROLL_MAX_DOUBLINGS: 5,
    BUFFER_SIGMAS: 2,
    COIN: '/items/coin',
    TOKEN: '/items/task_token',
    PRODUCTION: '/action_functions/production',
    // Board order is by id, highest first (the game's sortCharacterQuests)
    BOARD_ORDER: (a, b) => b.id - a.id,
    SKILL_ORDER: ['milking', 'foraging', 'woodcutting', 'cheesesmithing', 'crafting', 'tailoring', 'cooking', 'brewing']
        .map((s) => '/action_types/' + s),
};

// ---------------------------------------------------------------------------------------------
// Pure calculation (no DOM, no game access) - exported for tests at the bottom of the file
// ---------------------------------------------------------------------------------------------

function tokenReward(quest) {
    let rewards = [];
    try { rewards = JSON.parse(quest.itemRewardsJSON || '[]'); } catch (e) { /* unknown format */ }
    return rewards.reduce((sum, r) => sum + (r.itemHrid === TL.TOKEN ? r.count : 0), 0);
}

const nextCoinReroll = (quest) => TL.REROLL_BASE * 2 ** Math.min(quest.coinRerollCount || 0, TL.REROLL_MAX_DOUBLINGS);

/** The open skilling tasks in board order, each with what the rule says to do. */
function planTasks(quests) {
    return quests
        .filter((q) => q.category === '/quest_category/random_task' && q.type === '/quest_type/action'
            && q.status === '/quest_status/in_progress' && q.actionHrid)
        .sort(TL.BOARD_ORDER)
        .map((q) => {
            const tokens = tokenReward(q);
            const complete = tokens >= TL.KEEP_TOKENS || nextCoinReroll(q) >= TL.KEEP_REROLL_COST;
            const remaining = Math.max(0, q.goalCount - (q.currentCount || 0));
            return { id: q.id, action: q.actionHrid, tokens, complete, remaining, planned: complete ? remaining : Math.max(0, remaining - 1) };
        });
}

/** One entry per action: how much to queue in one go without completing a task that should stay open. */
function mergeByAction(tasks) {
    const groups = new Map();
    for (const t of tasks) {
        let g = groups.get(t.action);
        if (!g) groups.set(t.action, (g = { action: t.action, count: 0, tasks: 0, stopped: false, hasShort: false }));
        if (!t.complete) g.hasShort = true;
        if (g.stopped) continue;
        g.count += t.planned;
        g.tasks++;
        if (!t.complete) g.stopped = true;
    }
    return [...groups.values()];
}

function recipeIndex(clientData) {
    const index = new Map();
    for (const a of Object.values(clientData.actionDetailMap || {})) {
        if (a.function !== TL.PRODUCTION) continue;
        const out = a.outputItems && a.outputItems[0];
        if (out && !index.has(out.itemHrid)) index.set(out.itemHrid, a);
    }
    return index;
}

/** Amount already in the action queue, per action (Infinity for an unlimited entry). */
function queuedCounts(queue) {
    const out = {};
    for (const a of queue || []) {
        if (a.isDone) continue;
        const left = a.hasMaxCount ? Math.max(0, a.maxCount - (a.currentCount || 0)) : Infinity;
        out[a.actionHrid] = (out[a.actionHrid] || 0) + left;
    }
    return out;
}

/**
 * Takes queued amounts off the lines, in list order, and drops the covered ones. A queue that would complete a
 * task meant to stay open (more than `limits` allows) is kept as a warning line.
 */
function subtractQueued(lines, queued, limits, onQueued) {
    const left = { ...queued };
    const out = [];
    for (const line of lines) {
        const used = Math.min(left[line.action] || 0, line.count);
        if (used) {
            left[line.action] -= used;
            onQueued(line.action, used);
        }
        const overrun = !line.craft && limits.has(line.action) && (queued[line.action] || 0) > limits.get(line.action);
        const count = line.count - used;
        if (overrun) out.push({ ...line, count: 0, reroll: false, overrun: true });
        else if (count > 0 || line.reroll) out.push({ ...line, count });
    }
    return out;
}

/** Adds what `n` actions of a recipe consume to `demand` (hrid -> {expected, variance}). */
function addMaterials(demand, recipe, n, artisan) {
    for (const input of recipe.inputItems || []) {
        if (input.itemHrid === TL.COIN) continue;
        const each = input.count * (1 - artisan);
        let p = each - Math.floor(each + 1e-9);
        if (p < 1e-9) p = 0;
        const d = demand.get(input.itemHrid) || { expected: 0, variance: 0 };
        d.expected += n * each;
        d.variance += n * p * (1 - p);
        demand.set(input.itemHrid, d);
    }
}

/** The amount to have in stock: expected use plus the Artisan margin. */
const needed = (d) => Math.ceil(d.expected + TL.BUFFER_SIGMAS * Math.sqrt(d.variance) - 1e-6);

/** Relative duration of a line, comparable inside one skill (speed bonuses are the same for all of it). */
function lineTime(action, count, levels, efficiency) {
    const req = action.levelRequirement || {};
    const over = Math.max(0, ((levels && levels[req.skillHrid]) || 0) - (req.level || 0));
    const eff = (efficiency && efficiency[action.type]) || 0;
    return (count * (action.baseTimeCost || 0)) / (1 + over / 100 + eff);
}

/**
 * Orders the lines: by skill, then stop-short tasks before completing ones, each shortest first. An upgrade craft
 * goes right before the first line that needs it.
 */
function orderLines(lines, { actions, recipes, stopped, time, rank }) {
    const sections = [...new Set(lines.map((l) => l.section))].sort((a, b) => rank(a) - rank(b));
    const out = [];
    for (const section of sections) {
        const crafts = new Map(lines.filter((l) => l.craft && l.section === section).map((l) => [l.action, l]));
        const ordered = [];
        const addPrerequisites = (action) => {
            const recipe = recipes.get(actions[action].upgradeItemHrid);
            const craft = recipe && crafts.get(recipe.hrid);
            if (!craft) return;
            crafts.delete(recipe.hrid);
            addPrerequisites(recipe.hrid);
            ordered.push(craft);
        };
        const tasks = lines.filter((l) => !l.craft && l.section === section).sort((a, b) =>
            stopped.has(b.action) - stopped.has(a.action) || time(a) - time(b)
            || (actions[a.action].sortIndex || 0) - (actions[b.action].sortIndex || 0));
        for (const line of tasks) {
            addPrerequisites(line.action);
            ordered.push(line);
        }
        // Crafts whose task line is gone (already queued) come first, deepest first
        out.push(...[...crafts.values()].sort((a, b) => b.depth - a.depth), ...ordered);
    }
    return out;
}

/**
 * ctx: {clientData, levels:{skill:level}, efficiency:{actionType:number}, quests:[quest], queue:[characterAction], inventory:{hrid:count} (unenhanced), artisan:{actionType:number}}
 * Returns {shopping:[{hrid, buy, need, have}], actions:[{action, type, count, craft, reroll, warn}]}
 */
function buildPlan(ctx) {
    const { clientData } = ctx;
    const actions = clientData.actionDetailMap;
    const recipes = recipeIndex(clientData);
    const tasks = planTasks(ctx.quests).filter((t) => actions[t.action]);
    const pool = { ...ctx.inventory };
    const demand = new Map(); // hrid -> {expected, variance}
    const crafts = new Map(); // skill|action -> {action, type, section, count, depth}

    const artisanOf = (recipe) => (ctx.artisan && ctx.artisan[recipe.type]) || 0;
    // An upgrade item that nothing makes has to be bought
    const buyUpgrade = (map, hrid, n) => {
        const d = map.get(hrid) || { expected: 0, variance: 0 };
        d.expected += n;
        map.set(hrid, d);
    };

    // n upgrade items: use stock first, craft the rest (or buy it when nothing makes it)
    const needUpgrade = (hrid, n, section, depth) => {
        const used = Math.min(pool[hrid] || 0, n);
        if (used) pool[hrid] -= used;
        n -= used;
        if (n <= 0) return;
        const recipe = recipes.get(hrid);
        if (!recipe || depth > 20) { buyUpgrade(demand, hrid, n); return; }
        const count = Math.ceil(n / (recipe.outputItems[0].count || 1));
        const key = `${section}|${recipe.hrid}`;
        const c = crafts.get(key) || { action: recipe.hrid, type: recipe.type, section, count: 0, depth };
        c.count += count;
        c.depth = Math.max(c.depth, depth);
        crafts.set(key, c);
        consume(recipe, count, section, depth);
    };

    // Materials for n actions of a recipe
    const consume = (recipe, n, section, depth) => {
        if (n <= 0) return;
        addMaterials(demand, recipe, n, artisanOf(recipe));
        if (recipe.upgradeItemHrid) needUpgrade(recipe.upgradeItemHrid, n, section, depth + 1);
    };

    for (const t of tasks) {
        const action = actions[t.action];
        if (action.function === TL.PRODUCTION) consume(action, t.planned, action.type, 0);
    }

    const shopping = [];
    for (const [hrid, d] of demand) {
        const need = needed(d);
        const have = pool[hrid] || 0;
        if (need > have) shopping.push({ hrid, need, have, buy: need - have });
    }

    // Actions by skill: upgrade crafts first (deepest first), then the tasks
    const groups = mergeByAction(tasks);
    const shortActions = new Set(groups.filter((g) => g.hasShort).map((g) => g.action));
    const list = [
        ...[...crafts.values()].map((c) => ({
            action: c.action, type: c.type, section: c.section, count: c.count, craft: true, depth: c.depth,
            reroll: false, warn: shortActions.has(c.action),
        })),
        ...groups.map((g) => ({
            action: g.action, type: actions[g.action].type, section: actions[g.action].type, count: g.count,
            craft: false, depth: -1, reroll: g.count === 0 && g.stopped, warn: false,
        })).filter((g) => g.count > 0 || g.reroll),
    ];
    const rank = (type) => {
        const i = TL.SKILL_ORDER.indexOf(type);
        return i < 0 ? TL.SKILL_ORDER.length : i;
    };
    // The most that may be queued for an action with a task to stop short: its merged amount plus upgrade crafts
    const limits = new Map(groups.filter((g) => g.stopped).map((g) => [g.action, g.count]));
    for (const c of crafts.values()) if (limits.has(c.action)) limits.set(c.action, limits.get(c.action) + c.count);
    // Ingredients are used up by what is queued first, then by the lines in order
    const taken = new Map();
    const take = (action, count) => {
        const recipe = actions[action];
        if (recipe.function !== TL.PRODUCTION) return [];
        addMaterials(taken, recipe, count, artisanOf(recipe));
        const items = (recipe.inputItems || []).map((i) => i.itemHrid);
        const upgrade = recipe.upgradeItemHrid;
        if (upgrade && !recipes.has(upgrade)) {
            buyUpgrade(taken, upgrade, count);
            items.push(upgrade);
        }
        return items.filter((h) => h !== TL.COIN && needed(taken.get(h)) > (ctx.inventory[h] || 0));
    };
    const lines = orderLines(subtractQueued(list, queuedCounts(ctx.queue), limits, take), {
        actions, recipes, rank,
        stopped: new Set(groups.filter((g) => g.stopped).map((g) => g.action)),
        time: (l) => lineTime(actions[l.action], l.count, ctx.levels, ctx.efficiency),
    });
    for (const line of lines) line.buy = line.count > 0 ? take(line.action, line.count) : [];

    return { shopping, actions: lines, tasks };
}

/** Price that covers the wanted amount on the sell side: {price, offered} (price null without offers). */
function buyPrice(asks, amount) {
    let offered = 0;
    let price = null;
    for (const o of asks || []) {
        price = o.price;
        offered += o.quantity;
        if (offered >= amount) break;
    }
    return { price, offered };
}

/** Total drink concentration from equipped items. equipment: [{itemHrid, enhancementLevel}] */
function drinkConcentration(clientData, equipment) {
    const table = clientData.enhancementLevelTotalBonusMultiplierTable || [];
    let dc = 0;
    for (const eq of equipment) {
        const det = clientData.itemDetailMap[eq.itemHrid] && clientData.itemDetailMap[eq.itemHrid].equipmentDetail;
        const base = det && det.noncombatStats && det.noncombatStats.drinkConcentration;
        if (!base) continue;
        const per = (det.noncombatEnhancementBonuses && det.noncombatEnhancementBonuses.drinkConcentration) || 0;
        dc += base + per * (table[eq.enhancementLevel || 0] || 0);
    }
    return dc;
}

// Tests import the pure part and stop here.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { TL, queuedCounts, tokenReward, nextCoinReroll, planTasks, mergeByAction, buildPlan, buyPrice };
} else {
    main();
}

// ---------------------------------------------------------------------------------------------
// In-game part
// ---------------------------------------------------------------------------------------------
function main() {
    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const INVENTORY = '/item_locations/inventory';

    const S = {
        clientData: null,
        loaded: false,
        items: new Map(),
        quests: new Map(),
        queue: new Map(),
        levels: {},
        drinkSlots: {},
        books: {}, // hrid -> {asks, bandMax}
    };

    // ---------- game data ----------
    function clientData() {
        if (S.clientData) return S.clientData;
        try {
            const util = W.localStorageUtil;
            const d = util && typeof util.getInitClientData === 'function' ? util.getInitClientData() : null;
            if (d && d.itemDetailMap) S.clientData = d;
        } catch (e) { /* not ready yet */ }
        return S.clientData;
    }
    const itemName = (h) => (clientData() && clientData().itemDetailMap[h] && clientData().itemDetailMap[h].name) || h.split('/').pop();
    const actionName = (h) => (clientData() && clientData().actionDetailMap[h] && clientData().actionDetailMap[h].name) || h.split('/').pop();

    const itemKey = (it) => it.hash || (it.id != null ? `id${it.id}` : `${it.itemLocationHrid}|${it.itemHrid}|${it.enhancementLevel || 0}`);
    function applyItems(list, replace) {
        if (replace) S.items.clear();
        for (const it of list || []) {
            if (!it) continue;
            if (it.count === 0) S.items.delete(itemKey(it));
            else S.items.set(itemKey(it), it);
        }
    }
    function applyQuests(list, replace) {
        if (replace) S.quests.clear();
        for (const q of list || []) {
            if (!q) continue;
            if (q.status === '/quest_status/claimed' || q.status === '/quest_status/discarded') S.quests.delete(q.id);
            else S.quests.set(q.id, q);
        }
    }
    function applyQueue(list, replace) {
        if (replace) S.queue.clear();
        for (const a of list || []) {
            if (!a) continue;
            if (a.isDone) S.queue.delete(a.id);
            else S.queue.set(a.id, a);
        }
    }
    function inventory() {
        const inv = {};
        for (const it of S.items.values()) {
            if (it.itemLocationHrid === INVENTORY && !(it.enhancementLevel > 0)) inv[it.itemHrid] = (inv[it.itemHrid] || 0) + it.count;
        }
        return inv;
    }
    function applySkills(list) {
        for (const k of list || []) if (k) S.levels[k.skillHrid] = k.level;
    }
    // Efficiency bonuses per skill from the game's buff list (level surplus is added per action)
    function efficiencyBySkill() {
        const g = gameComponent((c) => c.state && c.state.skillingActionTypeBuffsDict);
        const dict = (g && g.state.skillingActionTypeBuffsDict) || {};
        const out = {};
        for (const type of TL.SKILL_ORDER) {
            out[type] = (dict[type] || []).reduce((sum, b) => sum + (b && b.typeHrid === '/buff_types/efficiency' ? b.flatBoost || 0 : 0), 0);
        }
        return out;
    }
    // Artisan per skill: the game's own buff list, or computed from the drink slots before that is available
    function artisanBySkill() {
        const cd = clientData();
        const out = {};
        const g = gameComponent((c) => c.state && c.state.skillingActionTypeBuffsDict);
        const dict = g && g.state.skillingActionTypeBuffsDict;
        const equipment = [...S.items.values()].filter((it) => it.itemLocationHrid && it.itemLocationHrid !== INVENTORY);
        const dc = dict ? 0 : drinkConcentration(cd, equipment);
        for (const type of TL.SKILL_ORDER) {
            let total = 0;
            if (dict) {
                for (const b of dict[type] || []) if (b && b.typeHrid === '/buff_types/artisan') total += b.flatBoost || 0;
            } else {
                for (const d of S.drinkSlots[type] || []) {
                    const item = d && cd.itemDetailMap[d.itemHrid];
                    for (const b of (item && item.consumableDetail && item.consumableDetail.buffs) || []) {
                        if (b.typeHrid === '/buff_types/artisan') total += (b.flatBoost || 0) * (1 + dc);
                    }
                }
            }
            out[type] = total;
        }
        return out;
    }
    function currentPlan() {
        const cd = clientData();
        if (!cd || !S.loaded) return null;
        return buildPlan({ clientData: cd, quests: [...S.quests.values()], queue: [...S.queue.values()], inventory: inventory(), artisan: artisanBySkill(),
            levels: S.levels, efficiency: efficiencyBySkill() });
    }

    // ---------- WebSocket listener (read only) ----------
    const WANTED = /"type":"(init_character_data|init_client_data|items_updated|action_completed|actions_updated|quests_updated|market_item_order_books_updated|action_type_consumable_slots_updated)"/;
    function onMessage(raw) {
        if (typeof raw !== 'string' || !WANTED.test(raw.slice(0, 200))) return;
        let m;
        try { m = JSON.parse(raw); } catch (e) { return; }
        if (m.type === 'init_client_data') {
            if (m.itemDetailMap) S.clientData = m;
        } else if (m.type === 'init_character_data') {
            applyItems(m.characterItems, true);
            applyQuests(m.characterQuests, true);
            applyQueue(m.characterActions, true);
            applySkills(m.characterSkills);
            S.drinkSlots = m.actionTypeDrinkSlotsMap || {};
            S.loaded = true;
        } else if (m.type === 'action_type_consumable_slots_updated') {
            if (m.actionTypeDrinkSlotsMap) S.drinkSlots = m.actionTypeDrinkSlotsMap;
        } else if (m.type === 'market_item_order_books_updated') {
            const ob = m.marketItemOrderBooks;
            const book = ob && ob.orderBooks && ob.orderBooks[0];
            if (book) S.books[ob.itemHrid] = { t: Date.now(), asks: book.asks || [], bandMax: (ob.priceBandMaxs && ob.priceBandMaxs[0]) || 0 };
        } else {
            applyItems(m.endCharacterItems, false);
            applyQuests(m.endCharacterQuests, false);
            applyQueue(m.endCharacterActions, false);
            applySkills(m.endCharacterSkills);
            if (m.endCharacterAction) applyQueue([m.endCharacterAction], false);
        }
        schedule();
    }
    (function hookWebSocket() {
        const Orig = W.WebSocket;
        if (!Orig || Orig.__tlWrapped) return;
        const isGame = (url) => /api(-test)?\.milkywayidle\.com\/ws/.test(String(url || ''));
        function TLWebSocket(...args) {
            const ws = new Orig(...args);
            try {
                if (isGame(ws.url)) ws.addEventListener('message', (e) => onMessage(e.data));
            } catch (e) { /* never break the game */ }
            return ws;
        }
        TLWebSocket.prototype = Orig.prototype;
        Object.setPrototypeOf(TLWebSocket, Orig);
        TLWebSocket.__tlWrapped = true;
        W.WebSocket = TLWebSocket;
    })();

    // ---------- game handlers (the same ones the game's own buttons call) ----------
    function gameComponent(match) {
        const root = document.getElementById('root');
        const rc = root && root._reactRootContainer;
        const fiber = rc && (rc.current || (rc._internalRoot && rc._internalRoot.current));
        if (!fiber) return null;
        const stack = [fiber];
        while (stack.length) {
            const f = stack.pop();
            if (f.stateNode && match(f.stateNode)) return f.stateNode;
            if (f.sibling) stack.push(f.sibling);
            if (f.child) stack.push(f.child);
        }
        return null;
    }
    const withHandler = (name) => gameComponent((c) => typeof c[name] === 'function');

    // One click: open the item, and once its order book has arrived open the game's Buy Now popup with the
    // amount filled in (the same popup as the order book's Buy button). Buying is the popup's own button.
    const BUY_WAIT_MS = 5000;
    let pending = null; // {hrid, amount, t}
    function buyItem(hrid, amount) {
        const g = withHandler('handleGoToMarketplace');
        if (!g) { alert('Task List: could not find the game\'s marketplace handler.'); return; }
        pending = { hrid, amount, t: Date.now() };
        g.handleGoToMarketplace(hrid, 0);
        setTimeout(openPendingBuy, 100, pending);
    }
    function openPendingBuy(wanted) {
        if (pending !== wanted) return; // done, or another line was clicked since
        if (Date.now() - wanted.t > BUY_WAIT_MS) { pending = null; return; }
        const { hrid, amount } = wanted;
        const book = S.books[hrid];
        const comp = withHandler('handleShowPrefilledPostListing');
        const loaded = book && book.t >= wanted.t && comp && comp.state.itemHrid === hrid
            && comp.props.marketItemOrderBooks && comp.props.marketItemOrderBooks.itemHrid === hrid;
        if (!loaded) { setTimeout(openPendingBuy, 100, wanted); return; }
        pending = null;
        const asks = book.asks.filter((o) => !(book.bandMax > 0) || o.price <= book.bandMax);
        const { price } = buyPrice(asks, amount);
        // Without sell offers the order book stays open and nothing pops up
        if (price != null) comp.handleShowPrefilledPostListing(false, false, hrid, 0, amount, price, true);
    }
    function openAction(action, count) {
        const g = withHandler('handleGoToAction');
        if (!g) { alert('Task List: could not find the game\'s action handler.'); return; }
        tab.deactivate();
        g.handleGoToAction(action, count);
    }
    // ---------- formatting ----------
    const fmt = (n) => Math.round(n).toLocaleString('en-US');
    function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
    let sprite = null;
    function icon(hrid) {
        if (!sprite) {
            const use = document.querySelector('use[href*="items_sprite"]');
            sprite = use ? use.getAttribute('href').split('#')[0] : null;
        }
        return sprite ? `<svg class="tl-icon" viewBox="0 0 64 64"><use href="${esc(sprite)}#${esc(hrid.split('/').pop())}"></use></svg>` : '';
    }
    // Replace content only when it changes, so our own DOM watcher does not loop
    const shown = new WeakMap();
    function setHtml(el, html) {
        if (shown.get(el) === html) return false;
        shown.set(el, html);
        el.innerHTML = html;
        return true;
    }

    GM_addStyle(`
        .tl-panel { display: none; padding: 10px 14px; overflow-y: auto; max-height: 100%; font-size: 0.85rem; }
        .tl-active > [class*="TabsComponent_tabPanelsContainer"] > [class*="TabPanel_tabPanel"] { display: none !important; }
        .tl-active > [class*="TabsComponent_tabPanelsContainer"] > .tl-panel { display: block; }
        .tl-active [class*="MuiTabs-indicator"] { display: none; }
        .tl-panel h3 { margin: 12px 0 6px; font-size: 0.95rem; }
        .tl-row { display: flex; align-items: center; gap: 8px; width: 100%; box-sizing: border-box; margin: 0 0 3px; padding: 4px 8px; cursor: pointer;
                  text-align: left; border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; background: rgba(255,255,255,0.05); }
        .tl-row:hover { background: rgba(255,255,255,0.12); }
        .tl-num { margin-left: auto; font-weight: 600; }
        .tl-note { opacity: 0.65; font-size: 0.75rem; }
        .tl-warn { color: #fbbf24; }
        .tl-muted { opacity: 0.6; }
        .tl-icon { width: 20px; height: 20px; flex: none; }
    `);

    // ---------- tabs on the Tasks screen ----------
    const TAB_ATTR = 'data-tl-tab';
    const VIEWS = { shopping: 'Shopping', actions: 'Actions' };
    const tab = {
        panel: null, tablist: null, comp: null, active: null, observer: null,
        buttons() { return this.tablist ? [...this.tablist.querySelectorAll(`[${TAB_ATTR}]`)] : []; },
        ensure() {
            const tablist = findTablist();
            if (!tablist) return;
            if (this.tablist === tablist && this.buttons().length === 2 && this.panel && this.panel.isConnected) return;
            const comp = tablist.closest('[class*="TabsComponent_tabsComponent"]');
            const panels = comp && comp.querySelector(':scope > [class*="TabsComponent_tabPanelsContainer"]');
            if (!panels) return;
            const natives = [...tablist.children].filter((t) => t.getAttribute('role') === 'tab' && !t.hasAttribute(TAB_ATTR));
            const ref = natives.find((t) => !t.classList.contains('Mui-selected')) || natives[0];
            if (!ref) return;
            for (const [view, label] of Object.entries(VIEWS)) {
                if (tablist.querySelector(`[${TAB_ATTR}="${view}"]`)) continue;
                const el = ref.cloneNode(true);
                el.setAttribute(TAB_ATTR, view);
                el.removeAttribute('id');
                el.removeAttribute('aria-controls');
                el.classList.remove('Mui-selected');
                el.setAttribute('aria-selected', 'false');
                el.setAttribute('tabindex', '-1');
                const badge = el.querySelector('[class*="TabsComponent_badge"]');
                (badge || el).textContent = label;
                el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); this.activate(view); });
                tablist.appendChild(el);
            }
            let panel = panels.querySelector(':scope > .tl-panel');
            if (!panel) {
                panel = document.createElement('div');
                panel.className = 'tl-panel';
                panel.addEventListener('click', onListClick);
                panels.appendChild(panel);
            }
            if (this.tablist !== tablist) this.watch(tablist);
            Object.assign(this, { panel, tablist, comp });
        },
        watch(tablist) {
            if (this.observer) this.observer.disconnect();
            this.active = null;
            tablist.addEventListener('click', (e) => {
                const t = e.target && e.target.closest && e.target.closest('[role="tab"]');
                if (t && !t.hasAttribute(TAB_ATTR)) this.deactivate();
            }, true);
            this.observer = new MutationObserver((muts) => {
                if (!this.active) return;
                for (const m of muts) {
                    if (!m.target.hasAttribute(TAB_ATTR) && m.target.getAttribute('aria-selected') === 'true') { this.deactivate(); return; }
                }
            });
            this.observer.observe(tablist, { attributes: true, attributeFilter: ['aria-selected'], subtree: true });
        },
        activate(view) {
            if (!this.comp) return;
            const natives = [...this.tablist.querySelectorAll('[role="tab"]')].filter((t) => !t.hasAttribute(TAB_ATTR));
            const plain = natives.find((t) => !t.classList.contains('Mui-selected'));
            const color = plain ? getComputedStyle(plain).color : '';
            for (const t of natives) {
                if (t.classList.contains('Mui-selected') && color) { t.style.color = color; t.setAttribute('data-tl-restyled', '1'); }
            }
            this.active = view;
            this.comp.classList.add('tl-active');
            for (const el of this.buttons()) this.mark(el, el.getAttribute(TAB_ATTR) === view);
            render();
        },
        deactivate() {
            if (!this.active) return;
            this.active = null;
            this.comp.classList.remove('tl-active');
            for (const el of this.buttons()) this.mark(el, false);
            this.tablist.querySelectorAll('[data-tl-restyled]').forEach((t) => { t.style.color = ''; t.removeAttribute('data-tl-restyled'); });
        },
        mark(el, on) {
            el.classList.toggle('Mui-selected', on);
            el.setAttribute('aria-selected', String(on));
            el.style.boxShadow = on ? 'inset 0 -2px 0 #2fc4a7' : '';
        },
    };
    const visible = (el) => !!(el && el.offsetParent !== null && el.getClientRects().length);
    function findTablist() {
        for (const box of document.querySelectorAll('[class*="TasksPanel_tabsComponentContainer"]')) {
            const tl = box.querySelector('.MuiTabs-flexContainer[role="tablist"]');
            if (visible(tl)) return tl;
        }
        return null;
    }

    // ---------- the lists ----------
    function onListClick(e) {
        const row = e.target.closest('.tl-row');
        if (!row) return;
        const count = Number(row.dataset.count);
        if (row.dataset.item) buyItem(row.dataset.item, count);
        else if (row.dataset.action && count > 0) openAction(row.dataset.action, count);
    }
    function listHtml(plan, view) {
        if (!plan) return '<div class="tl-muted">Waiting for game data… (reload the page if this stays)</div>';
        if (!plan.tasks.length) return '<div class="tl-muted">No open skilling tasks.</div>';
        let html = '';
        if (view === 'shopping') {
            for (const s of plan.shopping) {
                html += `<div class="tl-row" data-item="${esc(s.hrid)}" data-count="${s.buy}" title="Need ${fmt(s.need)}, have ${fmt(s.have)}. Opens Buy Now.">`
                    + `${icon(s.hrid)}<span>${esc(itemName(s.hrid))}</span><span class="tl-num">${fmt(s.buy)}</span></div>`;
            }
            return html || '<div class="tl-muted">Nothing to buy.</div>';
        }
        let section = null;
        for (const a of plan.actions) {
            if (a.section !== section) {
                section = a.section;
                const name = section.split('/').pop();
                html += `<h3>${esc(name[0].toUpperCase() + name.slice(1))}</h3>`;
            }
            const buy = a.buy.length ? `<span class="tl-note tl-warn">buy first: ${esc(a.buy.map(itemName).join(', '))}</span>` : '';
            const note = a.overrun ? '<span class="tl-note tl-warn">your queue will complete a task you want to stop short</span>'
                : a.reroll ? '<span class="tl-note">ready to reroll</span>'
                : a.warn ? '<span class="tl-note tl-warn">counts toward a task you want to stop short: reroll that first</span>'
                    : a.craft ? '<span class="tl-note">upgrade item</span>' : '';
            const def = clientData().actionDetailMap[a.action];
            const out = (def.outputItems && def.outputItems[0]) || (def.dropTable && def.dropTable[0]);
            html += `<div class="tl-row" data-action="${esc(a.action)}" data-count="${a.count}">${out ? icon(out.itemHrid) : ''}`
                + `<span>${esc(actionName(a.action))}</span>${note}${buy}<span class="tl-num">${a.reroll || a.overrun ? '' : fmt(a.count)}</span></div>`;
        }
        return html || '<div class="tl-muted">Nothing to do.</div>';
    }

    // ---------- rendering ----------
    function render() {
        tab.ensure();
        if (tab.active && tab.panel) setHtml(tab.panel, listHtml(currentPlan(), tab.active));
    }
    let timer = null;
    function schedule() {
        if (timer || !document.body) return;
        timer = setTimeout(() => { timer = null; render(); }, 200);
    }
    function start() {
        new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
        schedule();
    }
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start);
}

// ==UserScript==
// @name         MWI Craft Watch
// @namespace    zs-varga.mwi
// @version      0.13.0
// @description  Marketplace tab that finds the moments when watched XP crafts reach break-even, using live order books you open plus the hourly market data and the dashboard's range centres. Reads and displays only; it never acts in the game.
// @match        https://www.milkywayidle.com/*
// @match        https://milkywayidle.com/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      zs-varga.github.io
// @require      https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.8.0/sql-wasm.js
// @downloadURL  https://raw.githubusercontent.com/zs-varga/mwi/craft-watch/userscript/mwi-craft-watch.user.js
// @updateURL    https://raw.githubusercontent.com/zs-varga/mwi/craft-watch/userscript/mwi-craft-watch.user.js
// ==/UserScript==

/* Design notes (agreed 2026-12-11):
 * - Watched crafts are XP crafts: craft as many as possible while the batch's total profit stays >= 0.
 * - Hourly market data (game's marketplace.json) gives a best case per craft; crafts within CUTOFF of
 *   break-even stay on the check list. A live order book (20 levels per side, opened by the user) replaces
 *   the hourly prices of that item.
 * - Own stock counts as extra supply priced at the item's range centre (live band midpoint when the item
 *   was opened, otherwise the dashboard's estimated centre).
 * - Ingredient amounts are reduced by Artisan (tea buff x (1 + drink concentration)); upgrade items are not.
 * - Ignored on purpose: essence / rare drops, tea cost, efficiency.
 */

'use strict';

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------
const CW = {
    TAX: 0.04,
    CUTOFF: -0.05, // best-case margin a craft needs to stay on the check list
    FRESH_MS: 2 * 60 * 1000, // live data this young counts as confirmed
    LIVE_MAX_MS: 60 * 60 * 1000, // live data older than this is no longer used
    BAND_TOLERANCE: 1.02, // hourly quotes outside centre x 0.9..1.1 (with this slack) are treated as unfillable
    DASHBOARD_URL: 'https://zs-varga.github.io/mwi/dashboard.db.gz',
    DASHBOARD_MAX_AGE_MS: 60 * 60 * 1000,
    SNAPSHOT_URL: '/game_data/marketplace.json',
    SNAPSHOT_RETRY_MS: 5 * 60 * 1000,
    COIN: '/items/coin',
    SKILLS: ['/action_types/cheesesmithing', '/action_types/crafting', '/action_types/tailoring'],
};

// ---------------------------------------------------------------------------------------------
// Pure calculation (no DOM, no game access) - exported for tests at the bottom of the file
// ---------------------------------------------------------------------------------------------

/** The production action that makes an item (in one of the watched skills), or null. */
function findRecipe(clientData, productHrid) {
    for (const action of Object.values(clientData.actionDetailMap || {})) {
        if (action.function !== '/action_functions/production') continue;
        if (!CW.SKILLS.includes(action.type)) continue;
        const out = action.outputItems && action.outputItems[0];
        if (out && out.itemHrid === productHrid) return action;
    }
    return null;
}

/** Total drink concentration from equipped items. equipment: [{itemHrid, enhancementLevel}] */
function drinkConcentration(clientData, equipment) {
    const table = clientData.enhancementLevelTotalBonusMultiplierTable || [];
    let dc = 0;
    for (const eq of equipment) {
        const det = clientData.itemDetailMap[eq.itemHrid] && clientData.itemDetailMap[eq.itemHrid].equipmentDetail;
        if (!det) continue;
        const base = (det.noncombatStats && det.noncombatStats.drinkConcentration) || 0;
        if (!base) continue;
        const per = (det.noncombatEnhancementBonuses && det.noncombatEnhancementBonuses.drinkConcentration) || 0;
        dc += base + per * (table[eq.enhancementLevel || 0] || 0);
    }
    return dc;
}

/** Artisan material reduction for a skill, from its drink slots. */
function artisanBonus(clientData, drinks, dc) {
    let total = 0;
    for (const d of drinks || []) {
        if (!d || !d.itemHrid) continue;
        const cons = clientData.itemDetailMap[d.itemHrid] && clientData.itemDetailMap[d.itemHrid].consumableDetail;
        for (const b of (cons && cons.buffs) || []) {
            if (b.typeHrid === '/buff_types/artisan') total += (b.flatBoost || 0) * (1 + dc);
        }
    }
    return total;
}

/** What one craft consumes and produces. */
function craftShape(recipe, artisan) {
    const inputs = (recipe.inputItems || []).map((i) => ({ hrid: i.itemHrid, amount: i.count * (1 - artisan) }));
    if (recipe.upgradeItemHrid) inputs.push({ hrid: recipe.upgradeItemHrid, amount: 1, upgrade: true });
    const out = recipe.outputItems[0];
    return { product: out.itemHrid, outCount: out.count || 1, inputs };
}

/**
 * The market view of one item.
 * live: {t, asks:[{price,quantity}], bids:[...], bandMin, bandMax} | undefined
 * snap: {a, b} | undefined (hourly), snapTs: ms, centre: number|null (dashboard)
 * Returns {src, t, bestAsk, bestBid, asks, bids, centre}; asks/bids only for live data.
 */
function itemView(live, snap, snapTs, dashCentre, now) {
    if (live && now - live.t < CW.LIVE_MAX_MS && (!snapTs || live.t >= snapTs)) {
        const asks = (live.asks || []).filter((o) => !(live.bandMax > 0) || o.price <= live.bandMax);
        const bids = (live.bids || []).filter((o) => !(live.bandMin > 0) || o.price >= live.bandMin);
        const centre = live.bandMin > 0 && live.bandMax > 0 ? (live.bandMin + live.bandMax) / 2 : dashCentre;
        return {
            src: 'live', t: live.t, asks, bids, centre,
            bestAsk: asks.length ? asks[0].price : null,
            bestBid: bids.length ? bids[0].price : null,
        };
    }
    let bestAsk = snap && snap.a > 0 ? snap.a : null;
    let bestBid = snap && snap.b > 0 ? snap.b : null;
    if (dashCentre > 0) {
        if (bestAsk && bestAsk > dashCentre * 1.1 * CW.BAND_TOLERANCE) bestAsk = null;
        if (bestBid && bestBid < (dashCentre * 0.9) / CW.BAND_TOLERANCE) bestBid = null;
    }
    return { src: snap ? 'hourly' : 'none', t: snapTs || 0, asks: null, bids: null, centre: dashCentre, bestAsk, bestBid };
}

/** Cheapest unit price for an input at the top of the book, counting own stock at the centre. */
function bestUnitCost(hrid, view, owned) {
    if (hrid === CW.COIN) return 1;
    let best = view.bestAsk != null ? view.bestAsk : Infinity;
    if (owned > 0 && view.centre > 0) best = Math.min(best, view.centre);
    return best;
}

/**
 * Best-case margin of a craft at the top of the book.
 * views: hrid -> itemView, inventory: hrid -> count
 */
function bestCase(shape, views, inventory) {
    const pv = views[shape.product];
    const income = pv && pv.bestBid != null ? shape.outCount * pv.bestBid * (1 - CW.TAX) : null;
    let cost = 0;
    const shares = {};
    for (const inp of shape.inputs) {
        const unit = bestUnitCost(inp.hrid, views[inp.hrid] || {}, inventory[inp.hrid] || 0);
        shares[inp.hrid] = (shares[inp.hrid] || 0) + inp.amount * unit;
        cost += inp.amount * unit;
    }
    if (income == null) return { margin: null, reason: 'no bid for the product', cost, income, shares };
    if (!isFinite(cost)) return { margin: null, reason: 'an ingredient has no ask and none in stock', cost, income, shares };
    return { margin: cost > 0 ? (income - cost) / cost : Infinity, cost, income, shares };
}

/**
 * Walk the live books: craft as many as possible while the cumulative profit stays >= 0.
 * Requires live views (asks / bids arrays) for every tradeable item of the craft.
 * Returns {bestCrafts, bestProfit, bestCapped, crafts, profit, capped, affordable}:
 * capped means the visible book ran out first ("at least"); affordable is how many crafts the coins
 * cover (market purchases cost coins, own stock does not; Infinity when coins never run out).
 */
function walk(shape, views, inventory, coins = Infinity) {
    // Supply per input: live asks plus own stock at the centre, cheapest first
    const supplies = shape.inputs.map((inp) => {
        if (inp.hrid === CW.COIN) return { amount: inp.amount, levels: [{ price: 1, qty: Infinity, cash: true }] };
        const v = views[inp.hrid];
        const levels = v.asks.map((o) => ({ price: o.price, qty: o.quantity, cash: true }));
        const owned = inventory[inp.hrid] || 0;
        if (owned > 0 && v.centre > 0) levels.push({ price: v.centre, qty: owned, cash: false });
        levels.sort((a, b) => a.price - b.price);
        return { amount: inp.amount, levels, i: 0 };
    });
    const demand = { amount: shape.outCount, levels: views[shape.product].bids.map((o) => ({ price: o.price, qty: o.quantity })), i: 0 };
    for (const s of supplies) s.i = 0;

    let crafts = 0;
    let profit = 0;
    let cash = 0; // coins spent on market purchases so far
    let affordable = Infinity;
    let best = null; // {crafts, profit} where the next craft starts losing money
    const done = (capped) => {
        const b = best || { crafts, profit, capped };
        return {
            bestCrafts: Math.floor(b.crafts + 1e-9), bestProfit: b.profit, bestCapped: !!b.capped,
            crafts: Math.floor(crafts + 1e-9), profit: Math.max(0, profit), capped,
            affordable: affordable === Infinity ? Infinity : Math.floor(affordable + 1e-9),
        };
    };
    const advance = (k, perCraft, cashPerCraft) => {
        if (affordable === Infinity && cashPerCraft > 0 && cash + k * cashPerCraft > coins) {
            affordable = crafts + (coins - cash) / cashPerCraft;
        }
        crafts += k;
        profit += k * perCraft;
        cash += k * cashPerCraft;
    };
    for (let guard = 0; guard < 10000; guard++) {
        // Exhausted book?
        if (demand.i >= demand.levels.length || supplies.some((s) => s.i >= s.levels.length)) return done(true);
        // Profit per craft at the current levels, and how many crafts until a level runs out
        let perCraft = demand.amount * demand.levels[demand.i].price * (1 - CW.TAX);
        let cashPerCraft = 0;
        let segment = demand.levels[demand.i].qty / demand.amount;
        for (const s of supplies) {
            const lvl = s.levels[s.i];
            perCraft -= s.amount * lvl.price;
            if (lvl.cash) cashPerCraft += s.amount * lvl.price;
            if (s.amount > 0) segment = Math.min(segment, lvl.qty / s.amount);
        }
        if (perCraft < 0) {
            if (!best) best = { crafts, profit, capped: false };
            const room = profit / -perCraft; // crafts until the total reaches zero
            if (room < segment) {
                advance(room, perCraft, cashPerCraft);
                return done(false);
            }
        }
        advance(segment, perCraft, cashPerCraft);
        // Consume the segment and step past empty levels
        demand.levels[demand.i].qty -= segment * demand.amount;
        if (demand.levels[demand.i].qty <= 1e-9) demand.i++;
        for (const s of supplies) {
            s.levels[s.i].qty -= segment * s.amount;
            if (s.levels[s.i].qty <= 1e-9) s.i++;
        }
    }
    return done(true);
}

/**
 * Evaluate every watched craft and build the check list.
 * ctx: {clientData, watched:[hrid], live:{hrid:book}, snapshot:{marketData, timestamp}|null,
 *       centres:{hrid:number}, inventory:{hrid:count}, artisan:{actionType:number},
 *       xpMult:{actionType:number} (1 + wisdom), now}
 */
function evaluate(ctx) {
    const { clientData, now } = ctx;
    const snapTs = ctx.snapshot ? ctx.snapshot.timestamp * 1000 : 0;
    const viewCache = {};
    const view = (hrid) => {
        if (!viewCache[hrid]) {
            const snap = ctx.snapshot && ctx.snapshot.marketData[hrid] && ctx.snapshot.marketData[hrid]['0'];
            viewCache[hrid] = itemView(ctx.live[hrid], snap, snapTs, ctx.centres[hrid] || null, now);
        }
        return viewCache[hrid];
    };
    const tradable = (hrid) => hrid !== CW.COIN && clientData.itemDetailMap[hrid] && clientData.itemDetailMap[hrid].isTradable;

    const crafts = [];
    for (const productHrid of ctx.watched) {
        const recipe = findRecipe(clientData, productHrid);
        if (!recipe) {
            crafts.push({ product: productHrid, error: 'no recipe found' });
            continue;
        }
        const shape = craftShape(recipe, ctx.artisan[recipe.type] || 0);
        const items = [shape.product, ...shape.inputs.map((i) => i.hrid)].filter(tradable);
        const views = {};
        for (const h of items) views[h] = view(h);
        const bc = bestCase(shape, views, ctx.inventory);
        const allLive = items.every((h) => views[h].src === 'live');
        const allFresh = allLive && items.every((h) => now - views[h].t < CW.FRESH_MS);
        const oldest = Math.min(...items.map((h) => views[h].t || 0));
        const inRange = bc.margin != null && bc.margin >= CW.CUTOFF;
        const coins = ctx.inventory[CW.COIN] != null ? ctx.inventory[CW.COIN] : Infinity;
        const baseXp = (recipe.experienceGain && recipe.experienceGain.value) || 0;
        const xp = baseXp * ((ctx.xpMult && ctx.xpMult[recipe.type]) || 1);
        const perCraft = bc.margin != null ? bc.income - bc.cost : null;
        const priceXp = perCraft != null && isFinite(perCraft) && perCraft < 0 && xp > 0 ? -perCraft / xp : null;
        const result = allLive && inRange ? walk(shape, views, ctx.inventory, coins) : null;
        crafts.push({
            product: productHrid, action: recipe.hrid, type: recipe.type, xp: recipe.experienceGain && recipe.experienceGain.value,
            shape, items, margin: bc.margin, perCraft, xp, priceXp, reason: bc.reason, shares: bc.shares, cost: bc.cost,
            inRange, allLive, allFresh, oldest, result,
        });
    }

    // Check list: items of in-range crafts, most decisive first
    const score = {};
    for (const c of crafts) {
        if (!c.inRange) continue;
        for (const h of c.items) {
            const share = h === c.product ? 1 : (c.shares[h] || 0) / (c.cost || 1);
            score[h] = (score[h] || 0) + Math.max(share, 0.05);
        }
    }
    const checklist = Object.keys(score).map((h) => {
        const live = ctx.live[h];
        const age = live ? now - live.t : Infinity;
        const stale = age === Infinity ? 1 : age < CW.FRESH_MS ? 0 : Math.min(1, Math.max(0.05, age / CW.LIVE_MAX_MS));
        return { hrid: h, age, priority: score[h] * stale };
    });
    checklist.sort((a, b) => b.priority - a.priority || b.age - a.age);
    return { crafts, checklist };
}

// Tests (node) import the pure part and stop here.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { CW, findRecipe, drinkConcentration, artisanBonus, craftShape, itemView, bestCase, walk, evaluate };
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
        characterId: null,
        items: new Map(), // identity -> {itemHrid, itemLocationHrid, enhancementLevel, count}
        drinkSlots: {},
        watched: [],
        live: {},
        snapshot: null,
        snapshotFetchedAt: 0,
        dash: GM_getValue('cw_dash', null), // {fetchedAt, latestTs, centres}
        dashLoading: false,
        dashError: null,
    };

    // ---------- storage (per character) ----------
    const key = (name) => `cw_${S.characterId}_${name}`;
    function loadCharacterState() {
        S.watched = GM_getValue(key('watched'), []);
        S.live = GM_getValue(key('live'), {});
    }
    function saveWatched() { GM_setValue(key('watched'), S.watched); }
    function saveLive() {
        const now = Date.now();
        for (const h of Object.keys(S.live)) if (now - S.live[h].t > 2 * CW.LIVE_MAX_MS) delete S.live[h];
        GM_setValue(key('live'), S.live);
    }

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
    let nameIndex = null;
    function hridByName(name) {
        if (!clientData()) return null;
        if (!nameIndex) {
            nameIndex = new Map();
            for (const [h, it] of Object.entries(clientData().itemDetailMap)) nameIndex.set(it.name, h);
        }
        return nameIndex.get(name) || null;
    }

    const itemKey = (it) => it.hash || (it.id != null ? `id${it.id}` : `${it.itemLocationHrid}|${it.itemHrid}|${it.enhancementLevel || 0}`);
    function applyItems(list, replace) {
        if (replace) S.items.clear();
        for (const it of list || []) {
            if (!it) continue;
            const k = itemKey(it);
            if (it.count === 0) S.items.delete(k);
            else S.items.set(k, it);
        }
    }
    function inventory() {
        const inv = {};
        for (const it of S.items.values()) {
            if (it.itemLocationHrid === INVENTORY && !(it.enhancementLevel > 0)) inv[it.itemHrid] = (inv[it.itemHrid] || 0) + it.count;
        }
        return inv;
    }
    // The game's own final buff list per skill (what its crafting page uses for XP); read only
    function gameSkillBuffs() {
        const g = gameComponent();
        return (g && g.state && g.state.skillingActionTypeBuffsDict) || null;
    }
    const sumBuff = (list, type) => (list || []).reduce((sum, b) => sum + (b && b.typeHrid === type ? b.flatBoost || 0 : 0), 0);
    // Real XP multiplier per skill: 1 + total Wisdom, exactly as the game shows XP per action
    function xpMultBySkill() {
        const dict = gameSkillBuffs();
        const out = {};
        for (const t of CW.SKILLS) out[t] = 1 + (dict ? sumBuff(dict[t], '/buff_types/wisdom') : 0);
        return out;
    }
    function artisanBySkill() {
        const cd = clientData();
        const out = {};
        if (!cd) return out;
        const dict = gameSkillBuffs();
        if (dict) {
            for (const t of CW.SKILLS) out[t] = sumBuff(dict[t], '/buff_types/artisan');
            return out;
        }
        const equipment = [...S.items.values()].filter((it) => it.itemLocationHrid && it.itemLocationHrid !== INVENTORY);
        const dc = drinkConcentration(cd, equipment);
        for (const t of CW.SKILLS) out[t] = artisanBonus(cd, S.drinkSlots[t], dc);
        return out;
    }

    // ---------- WebSocket listener (read only) ----------
    const WANTED = /"type":"(init_character_data|init_client_data|items_updated|action_completed|market_item_order_books_updated|action_type_consumable_slots_updated)"/;
    function onMessage(raw) {
        if (typeof raw !== 'string' || !WANTED.test(raw.slice(0, 200))) return;
        let m;
        try { m = JSON.parse(raw); } catch (e) { return; }
        switch (m.type) {
            case 'init_client_data':
                if (m.itemDetailMap) { S.clientData = m; nameIndex = null; }
                break;
            case 'init_character_data':
                S.characterId = (m.character && m.character.id) || 'default';
                loadCharacterState();
                applyItems(m.characterItems, true);
                S.drinkSlots = m.actionTypeDrinkSlotsMap || {};
                break;
            case 'action_type_consumable_slots_updated':
                if (m.actionTypeDrinkSlotsMap) S.drinkSlots = m.actionTypeDrinkSlotsMap;
                break;
            case 'items_updated':
            case 'action_completed':
                if (Array.isArray(m.endCharacterItems)) applyItems(m.endCharacterItems, false);
                break;
            case 'market_item_order_books_updated': {
                const ob = m.marketItemOrderBooks;
                const book = ob && ob.orderBooks && ob.orderBooks[0];
                if (!ob || !book || !S.characterId) break;
                S.live[ob.itemHrid] = {
                    t: Date.now(),
                    asks: (book.asks || []).map((o) => ({ price: o.price, quantity: o.quantity })),
                    bids: (book.bids || []).map((o) => ({ price: o.price, quantity: o.quantity })),
                    bandMin: (ob.priceBandMins && ob.priceBandMins[0]) || 0,
                    bandMax: (ob.priceBandMaxs && ob.priceBandMaxs[0]) || 0,
                };
                saveLive();
                break;
            }
        }
        scheduleRender();
    }
    (function hookWebSocket() {
        const Orig = W.WebSocket;
        if (!Orig || Orig.__cwWrapped) return;
        const isGame = (url) => /api(-test)?\.milkywayidle\.com\/ws/.test(String(url || ''));
        function CWWebSocket(...args) {
            const ws = new Orig(...args);
            try {
                if (isGame(ws.url)) ws.addEventListener('message', (e) => onMessage(e.data));
            } catch (e) { /* never break the game */ }
            return ws;
        }
        CWWebSocket.prototype = Orig.prototype;
        Object.setPrototypeOf(CWWebSocket, Orig);
        CWWebSocket.__cwWrapped = true;
        W.WebSocket = CWWebSocket;
    })();

    // ---------- hourly snapshot (game site) ----------
    async function refreshSnapshot() {
        const now = Date.now();
        const age = S.snapshot ? now - S.snapshot.timestamp * 1000 : Infinity;
        if (age < 62 * 60 * 1000 || now - S.snapshotFetchedAt < CW.SNAPSHOT_RETRY_MS) return;
        S.snapshotFetchedAt = now;
        try {
            const r = await fetch(CW.SNAPSHOT_URL, { cache: 'no-store' });
            if (r.ok) { S.snapshot = await r.json(); scheduleRender(); }
        } catch (e) { console.warn('[CraftWatch] snapshot fetch failed', e); }
    }

    // ---------- dashboard centres ----------
    function gmGet(url) {
        return new Promise((resolve, reject) => GM_xmlhttpRequest({
            method: 'GET', url, responseType: 'arraybuffer',
            onload: (r) => (r.status === 200 ? resolve(r.response) : reject(new Error('HTTP ' + r.status))),
            onerror: () => reject(new Error('network error')),
        }));
    }
    async function refreshDashboard() {
        if (S.dashLoading) return;
        if (S.dash && Date.now() - S.dash.fetchedAt < CW.DASHBOARD_MAX_AGE_MS) return;
        S.dashLoading = true;
        try {
            const gz = await gmGet(CW.DASHBOARD_URL + '?t=' + Date.now());
            const bytes = new Uint8Array(await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
            const SQL = await initSqlJs({ locateFile: (f) => 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.8.0/' + f });
            const db = new SQL.Database(bytes);
            const centres = {};
            const res = db.exec('SELECT i.hrid, c.centre FROM current c JOIN item i USING(item_id) WHERE c.level = 0 AND c.centre > 0');
            for (const [h, c] of (res[0] && res[0].values) || []) centres[h] = c;
            const meta = db.exec("SELECT value FROM meta WHERE key = 'latest_ts'");
            db.close();
            S.dash = { fetchedAt: Date.now(), latestTs: meta[0] ? Number(meta[0].values[0][0]) : 0, centres };
            GM_setValue('cw_dash', S.dash);
            S.dashError = null;
        } catch (e) {
            S.dashError = String(e.message || e);
            console.warn('[CraftWatch] dashboard load failed', e);
        } finally {
            S.dashLoading = false;
            scheduleRender();
        }
    }

    // ---------- navigation (same game handler as "View Marketplace") ----------
    function gameComponent(handler = 'handleGoToMarketplace') {
        const root = document.getElementById('root');
        const rc = root && root._reactRootContainer;
        const fiber = rc && ((rc.current) || (rc._internalRoot && rc._internalRoot.current));
        if (!fiber) return null;
        const stack = [fiber];
        while (stack.length) {
            const f = stack.pop();
            if (f && f.stateNode && typeof f.stateNode[handler] === 'function') return f.stateNode;
            if (f && f.sibling) stack.push(f.sibling);
            if (f && f.child) stack.push(f.child);
        }
        return null;
    }
    function openItem(hrid) {
        const g = gameComponent();
        if (!g) { alert('Craft Watch: could not find the game\'s marketplace handler.'); return; }
        tab.deactivate();
        g.handleGoToMarketplace(hrid, 0);
    }
    // Opens the craft's action page with the count filled in, like the game's quest "Go" button.
    // Nothing is started; without a count the game leaves the field at unlimited.
    function openAction(actionHrid, count) {
        const g = gameComponent('handleGoToAction');
        if (!g) { alert('Craft Watch: could not find the game\'s action handler.'); return; }
        tab.deactivate();
        g.handleGoToAction(actionHrid, count > 0 ? count : undefined);
    }

    // ---------- formatting ----------
    function fmt(n) {
        if (n == null || !isFinite(n)) return '-';
        const a = Math.abs(n);
        if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B';
        if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M';
        if (a >= 1e4) return (n / 1e3).toFixed(1) + 'k';
        return Math.round(n).toLocaleString();
    }
    function fmtAge(ms) {
        if (ms == null || !isFinite(ms)) return 'never';
        const m = Math.floor(ms / 60000);
        if (m < 1) return '<1m';
        if (m < 60) return m + 'm';
        return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0');
    }
    const pct = (x) => (x == null ? '-' : (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + '%');
    // Compact signed coins: 950, 1.1k, 23.4k, 1.25M
    function coins(n) {
        const a = Math.abs(n);
        if (Math.round(a) === 0) return '0';
        const sign = n < 0 ? '-' : '+';
        if (a >= 1e9) return sign + (a / 1e9).toFixed(2) + 'B';
        if (a >= 1e6) return sign + (a / 1e6).toFixed(2) + 'M';
        if (a >= 1e3) return sign + (a / 1e3).toFixed(1) + 'k';
        return sign + Math.round(a);
    }
    function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
    function icon(hrid) {
        const use = document.querySelector('use[href*="items_sprite"]');
        const sprite = use ? use.getAttribute('href').split('#')[0] : null;
        if (!sprite) return '';
        return `<svg class="cw-icon" viewBox="0 0 64 64"><use href="${sprite}#${hrid.split('/').pop()}"></use></svg>`;
    }

    // ---------- styles ----------
    GM_addStyle(`
        .cw-panel { display: none; padding: 10px 14px; overflow-y: auto; max-height: 100%; font-size: 0.85rem; }
        .cw-active > [class*="TabsComponent_tabPanelsContainer"] > [class*="TabPanel_tabPanel"] { display: none !important; }
        .cw-active > [class*="TabsComponent_tabPanelsContainer"] > .cw-panel { display: block; }
        .cw-active [class*="MuiTabs-indicator"] { display: none; }
        .cw-panel h3 { margin: 12px 0 6px; font-size: 0.95rem; }
        .cw-status { opacity: 0.75; font-size: 0.78rem; line-height: 1.5; }
        .cw-warn { color: #fbbf24; }
        .cw-icon { width: 20px; height: 20px; vertical-align: middle; margin-right: 6px; flex: none; }
        .cw-next { width: 100%; box-sizing: border-box; justify-content: center; padding: 8px 12px; font-size: 0.95rem; margin-top: 4px; }
        .cw-row { display: flex; align-items: center; gap: 6px; padding: 4px 8px; border: 1px solid rgba(255,255,255,0.15);
                  border-radius: 6px; background: rgba(255,255,255,0.05); cursor: pointer; }
        .cw-row:hover { background: rgba(255,255,255,0.12); }
        .cw-row.cw-fresh { opacity: 0.45; }
        .cw-age { opacity: 0.7; font-size: 0.75rem; }
        .cw-table { border-collapse: collapse; width: 100%; margin-top: 10px; }
        .cw-table th, .cw-table td { padding: 3px 6px; text-align: right; border-bottom: 1px solid rgba(255,255,255,0.08); white-space: nowrap; }
        .cw-table th:first-child, .cw-table td:first-child { text-align: left; }
        .cw-good { color: #4ade80; }
        .cw-bad { color: #f87171; }
        .cw-muted { opacity: 0.6; }
        .cw-x { cursor: pointer; opacity: 0.6; margin-left: 8px; }
        .cw-x:hover { opacity: 1; color: #f87171; }
        .cw-out > td:first-child { opacity: 0.6; }
        .cw-link { cursor: pointer; }
        .cw-link:hover { text-decoration: underline; }
    `);

    // ---------- marketplace tab ----------
    const TAB_ATTR = 'data-cw-tab';
    const tab = {
        el: null, panel: null, tablist: null, comp: null, active: false, observer: null,
        ensure() {
            const tablist = findTablist();
            if (!tablist) return;
            if (this.el && this.el.isConnected && this.tablist === tablist && this.panel && this.panel.isConnected) return;
            const comp = tablist.closest('[class*="TabsComponent_tabsComponent"]');
            const panels = comp && comp.querySelector(':scope > [class*="TabsComponent_tabPanelsContainer"]');
            if (!panels) return;
            let el = tablist.querySelector(`[${TAB_ATTR}]`);
            if (!el) {
                const ref = [...tablist.children].find((t) => t.getAttribute('role') === 'tab' && !t.classList.contains('Mui-selected')
                    && !t.hasAttribute('data-mwi-tab-order') && !t.hasAttribute('data-mwi-custom-tab'));
                if (!ref) return;
                el = ref.cloneNode(true);
                el.setAttribute(TAB_ATTR, 'true');
                el.setAttribute('data-mwi-tab-order', '90'); // Toolasha treats it as an added tab and keeps its own tabs before it
                el.removeAttribute('id');
                el.removeAttribute('aria-controls');
                el.classList.remove('Mui-selected');
                el.setAttribute('aria-selected', 'false');
                el.setAttribute('tabindex', '-1');
                const badge = el.querySelector('[class*="TabsComponent_badge"]');
                if (badge) badge.textContent = 'Craft Watch';
                else el.textContent = 'Craft Watch';
                el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); this.activate(); });
                const material = tablist.querySelector('[data-mwi-custom-tab]');
                if (material) material.before(el); else tablist.appendChild(el);
            }
            let panel = panels.querySelector(':scope > .cw-panel');
            if (!panel) {
                panel = document.createElement('div');
                panel.className = 'cw-panel';
                panels.appendChild(panel);
            }
            if (this.tablist !== tablist) this.watch(tablist);
            Object.assign(this, { el, panel, tablist, comp });
        },
        watch(tablist) {
            this.observer && this.observer.disconnect();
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
        activate() {
            if (!this.el || !this.comp) return;
            // Make the still-selected native tab look unselected
            const natives = [...this.tablist.querySelectorAll('[role="tab"]')].filter((t) => !t.hasAttribute(TAB_ATTR));
            const plain = natives.find((t) => !t.classList.contains('Mui-selected'));
            const plainColor = plain ? getComputedStyle(plain).color : '';
            const ind = this.tablist.parentElement && this.tablist.parentElement.querySelector('[class*="MuiTabs-indicator"]');
            const indColor = ind ? getComputedStyle(ind).backgroundColor : '';
            for (const t of natives) if (t.classList.contains('Mui-selected') && plainColor) { t.style.color = plainColor; t.setAttribute('data-cw-restyled', '1'); }
            this.active = true;
            this.comp.classList.add('cw-active');
            this.el.classList.add('Mui-selected');
            this.el.setAttribute('aria-selected', 'true');
            if (indColor) this.el.style.boxShadow = `inset 0 -2px 0 ${indColor}`;
            refreshSnapshot();
            refreshDashboard();
            render();
        },
        deactivate() {
            if (!this.active) return;
            this.active = false;
            this.comp && this.comp.classList.remove('cw-active');
            if (this.el) {
                this.el.classList.remove('Mui-selected');
                this.el.setAttribute('aria-selected', 'false');
                this.el.style.boxShadow = '';
            }
            this.tablist && this.tablist.querySelectorAll('[data-cw-restyled]').forEach((t) => { t.style.color = ''; t.removeAttribute('data-cw-restyled'); });
        },
    };
    function visible(el) { return !!(el && el.offsetParent !== null && el.getClientRects().length); }
    function findTablist() {
        for (const panel of document.querySelectorAll('[class*="MarketplacePanel_marketplacePanel"]')) {
            if (!visible(panel)) continue;
            for (const tl of panel.querySelectorAll('.MuiTabs-flexContainer[role="tablist"]')) {
                if (!visible(tl)) continue;
                if ([...tl.children].some((t) => /Market Listings|My Listings/.test(t.textContent || ''))) return tl;
            }
        }
        return null;
    }

    // ---------- "Watch craft" button in the item menu ----------
    function injectMenuButton(menu) {
        if (menu.querySelector('.cw-menu-btn') || !clientData() || !S.characterId) return;
        const nameEl = menu.querySelector('[class*="Item_name"]');
        const hrid = nameEl && hridByName(nameEl.textContent.trim());
        if (!hrid || !findRecipe(clientData(), hrid)) return;
        const buttons = menu.querySelectorAll('button');
        const last = buttons[buttons.length - 1];
        if (!last) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = last.className + ' cw-menu-btn';
        const label = () => (S.watched.includes(hrid) ? 'Unwatch craft' : 'Watch craft');
        btn.textContent = label();
        btn.addEventListener('click', () => {
            S.watched = S.watched.includes(hrid) ? S.watched.filter((h) => h !== hrid) : [...S.watched, hrid];
            saveWatched();
            btn.textContent = label();
            scheduleRender();
        });
        last.insertAdjacentElement('afterend', btn);
    }

    // ---------- rendering ----------
    let renderTimer = null;
    function scheduleRender() {
        if (renderTimer) return;
        renderTimer = setTimeout(() => { renderTimer = null; render(); }, 150);
    }
    function render() {
        if (!tab.active || !tab.panel) return;
        const cd = clientData();
        const p = tab.panel;
        if (!cd || !S.characterId) { p.innerHTML = '<div class="cw-status">Waiting for game data…</div>'; return; }
        const now = Date.now();
        const artisan = artisanBySkill();
        const xpMult = xpMultBySkill();
        const res = evaluate({
            clientData: cd, watched: S.watched, live: S.live, snapshot: S.snapshot,
            centres: (S.dash && S.dash.centres) || {}, inventory: inventory(), artisan, xpMult, now,
        });

        // Only problems are shown: missing hourly prices or range centres
        const problems = [];
        if (!S.snapshot) problems.push('Hourly prices not loaded yet.');
        if (!S.dash && !S.dashLoading) problems.push('Range centres not loaded' + (S.dashError ? ' (' + esc(S.dashError) + ')' : '') + '.');
        let html = problems.length ? `<div class="cw-status cw-warn">${problems.join(' ')}</div>` : '';
        if (!S.watched.length) {
            html += '<p class="cw-muted">No watched crafts yet. Click a product item anywhere in the game and choose "Watch craft".</p>';
            p.innerHTML = html;
            return;
        }

        // Check list
        if (!res.checklist.length) html += '<div class="cw-muted">Nothing to check: no watched craft is within ' + (-CW.CUTOFF * 100) + '% of break-even.</div>';
        else {
            const c = res.checklist[0]; // only the most decisive item
            html += `<div class="cw-row cw-next${c.priority === 0 ? ' cw-fresh' : ''}" data-hrid="${esc(c.hrid)}" title="Open in the marketplace">`
                + `${icon(c.hrid)}<span>Check ${esc(itemName(c.hrid))}</span><span class="cw-age">${fmtAge(c.age)}</span></div>`;
        }

        // All watched crafts, best margin first (crafts that cannot be calculated last)
        const crafts = [...res.crafts].sort((a, b) => (b.margin != null ? b.margin : -Infinity) - (a.margin != null ? a.margin : -Infinity));
        html += '<table class="cw-table"><tr><th>Craft</th>'
            + '<th title="One item at the best prices: amount (profit)">Single</th>'
            + '<th title="Coins lost per XP gained, for one item (only when it loses money)">Price / XP</th>'
            + '<th title="Amount with the highest total profit: amount (total profit)">Optimal</th>'
            + '<th title="Largest amount while the total profit stays at zero or above: amount (total profit)">Max amount</th>'
            + '<th title="Amount your current coins can buy the ingredients for, up to the max">Step amount</th><th></th></tr>';
        const amount = (n, capped) => 'x' + (capped ? '≥' : '') + fmt(n);
        for (const c of crafts) {
            let cells;
            if (c.error || c.margin == null) cells = `<td colspan="3" class="cw-muted">${esc(c.error || c.reason)}</td>`;
            else if (!c.inRange) cells = `<td colspan="3" class="cw-muted">below ${pct(CW.CUTOFF)}</td>`;
            else if (!c.result) cells = '<td colspan="3" class="cw-muted">open all items</td>';
            else {
                const r = c.result;
                const optClass = r.bestCrafts <= 0 ? 'cw-bad' : r.bestProfit > 0 ? 'cw-good' : '';
                const optimal = `<td class="${optClass}">${amount(r.bestCrafts, r.bestCapped)} (${coins(r.bestCrafts > 0 ? r.bestProfit : 0)})</td>`;
                const max = `<td class="${r.crafts <= 0 ? 'cw-bad' : ''}">${amount(r.crafts, r.capped)} (${coins(r.crafts > 0 ? r.profit : 0)})</td>`;
                const stepN = r.crafts > 0 ? Math.min(r.crafts, r.affordable) : 0;
                const limited = r.crafts > 0 && r.affordable < r.crafts;
                const step = `<td class="${limited ? 'cw-warn' : ''}" title="${limited ? 'Limited by your coins' : 'Your coins cover the max amount'}">${fmt(stepN)}</td>`;
                cells = optimal + max + step;
            }
            const singleClass = c.margin == null ? '' : c.margin >= 0 ? 'cw-good' : c.inRange ? '' : 'cw-muted';
            const single = c.perCraft != null && isFinite(c.perCraft) ? `x1 (${coins(c.perCraft)})` : '-';
            // Count for the crafting page: the step amount
            const goCount = c.result && c.result.crafts > 0 ? Math.min(c.result.crafts, c.result.affordable) : 0;
            const goTitle = goCount > 0 ? `Open the crafting page with ${goCount} filled in` : 'Open the crafting page';
            html += `<tr${c.inRange ? '' : ' class="cw-out"'}><td${c.action ? ` class="cw-link" data-action="${esc(c.action)}" data-count="${goCount}" title="${goTitle}"` : ''}>${icon(c.product)}${esc(itemName(c.product))}</td>`
                + `<td class="${singleClass}" title="${c.margin != null ? pct(c.margin) + ' per item' : ''}">${single}</td>`
                + `<td title="${c.xp ? fmt(c.xp) + ' XP per item' : ''}">${c.priceXp != null ? c.priceXp.toFixed(2) : ''}</td>${cells}`
                + `<td><span class="cw-x" data-unwatch="${esc(c.product)}" title="Stop watching">✕</span></td></tr>`;
        }
        html += '</table>';

        p.innerHTML = html;
        p.querySelectorAll('[data-action]').forEach((td) => td.addEventListener('click', () => openAction(td.dataset.action, Number(td.dataset.count))));
        p.querySelectorAll('.cw-row[data-hrid]').forEach((r) => r.addEventListener('click', () => openItem(r.dataset.hrid)));
        p.querySelectorAll('[data-unwatch]').forEach((x) => x.addEventListener('click', () => {
            S.watched = S.watched.filter((h) => h !== x.dataset.unwatch);
            saveWatched();
            render();
        }));
    }

    // ---------- DOM watching ----------
    let domTimer = null;
    function onDom() {
        if (domTimer) return;
        domTimer = setTimeout(() => {
            domTimer = null;
            tab.ensure();
            document.querySelectorAll('[class*="Item_actionMenu"]').forEach(injectMenuButton);
        }, 200);
    }
    function startDom() {
        new MutationObserver(onDom).observe(document.body, { childList: true, subtree: true });
        onDom();
        setInterval(() => { refreshSnapshot(); refreshDashboard(); if (tab.active) render(); }, 30 * 1000);
    }
    if (document.body) startDom();
    else document.addEventListener('DOMContentLoaded', startDom);
}

// ==UserScript==
// @name         MWI Craft Watch
// @namespace    zs-varga.mwi
// @version      0.17.0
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
// @downloadURL  https://raw.githubusercontent.com/zs-varga/mwi/main/userscript/mwi-craft-watch.user.js
// @updateURL    https://raw.githubusercontent.com/zs-varga/mwi/main/userscript/mwi-craft-watch.user.js
// ==/UserScript==

/* Design notes (agreed 2026-12-11):
 * - Watched crafts are XP crafts: craft as many as possible while the batch's total profit stays >= 0.
 * - Hourly market data (game's marketplace.json) gives a best case per craft; crafts whose prices could
 *   plausibly move to break-even (REACH_K x expected move, from each item's 24 h range) stay on the check list.
 *   A live order book (20 levels per side, opened by the user) replaces the hourly prices of that item; how
 *   soon it needs re-checking also follows the item's 24 h range.
 * - Own stock counts as extra supply. Units the script saw you buy are priced at what you paid (kept as lots
 *   at real order book prices); the rest at the item's range centre (live band midpoint when the item was
 *   opened, otherwise the dashboard's estimated centre). When stock drops, the cheapest lots go first.
 * - Ingredient amounts are reduced by Artisan (tea buff x (1 + drink concentration)); upgrade items are not.
 * - Ignored on purpose: essence / rare drops, tea cost, efficiency.
 */

'use strict';

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------
const CW = {
    TAX: 0.04,
    // Volatility (24 h in-range price range / median, from the dashboard). Expected relative move of a price
    // over a time t: vol x sqrt(t / 24 h).
    REACH_K: 2, // a craft is in range while its best-case margin >= -REACH_K x its expected move
    DEFAULT_VOL: 0.05, // items without 24 h data
    MIN_VOL: 0.005, // floor: a 0% range usually means no new orders, not a frozen price
    STALE_MOVE: 0.005, // a live look counts as fully stale once its item has likely moved this much
    DAY_MS: 24 * 60 * 60 * 1000,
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

// Default watch list (fixed, agreed 2026-12-11): every Cheesesmithing, Crafting and Tailoring recipe giving at least
// 240,000 base XP per hour (base XP / base time), from game data v1.20261223.0. 274 products.
const DEFAULT_WATCH = [
    'acrobatic_hood', 'acrobatic_hood_refined', 'advanced_alchemy_charm', 'advanced_attack_charm',
    'advanced_brewing_charm', 'advanced_cheesesmithing_charm', 'advanced_cooking_charm', 'advanced_crafting_charm',
    'advanced_defense_charm', 'advanced_enhancing_charm', 'advanced_foraging_charm', 'advanced_intelligence_charm',
    'advanced_magic_charm', 'advanced_melee_charm', 'advanced_milking_charm', 'advanced_ranged_charm',
    'advanced_stamina_charm', 'advanced_tailoring_charm', 'advanced_talisman_core', 'advanced_woodcutting_charm',
    'alchemists_bottoms', 'alchemists_top', 'anchorbound_plate_body', 'anchorbound_plate_body_refined',
    'anchorbound_plate_legs', 'anchorbound_plate_legs_refined', 'artificer_cape_refined', 'attunement_orb',
    'basic_talisman_core', 'binding_orb', 'bishops_codex', 'bishops_codex_refined', 'black_bear_shoes',
    'blazing_trident', 'blazing_trident_refined', 'blooming_trident', 'blooming_trident_refined', 'brewers_bottoms',
    'brewers_top', 'celestial_alembic', 'celestial_brush', 'celestial_chisel', 'celestial_enhancer',
    'celestial_hammer', 'celestial_hatchet', 'celestial_needle', 'celestial_pot', 'celestial_shears',
    'celestial_spatula', 'centaur_boots', 'chance_cape_refined', 'chaotic_flail', 'chaotic_flail_refined',
    'cheesemakers_bottoms', 'cheesemakers_top', 'chefs_bottoms', 'chefs_top', 'chimerical_chest_key',
    'chimerical_quiver_refined', 'chrono_gloves', 'collectors_boots', 'colossus_plate_body', 'colossus_plate_legs',
    'constellation_chest_key', 'constellation_entry_key', 'corsair_helmet', 'corsair_helmet_refined',
    'crafters_bottoms', 'crafters_top', 'crushed_philosophers_stone', 'crushed_sunstone', 'culinary_cape_refined',
    'cursed_bow', 'cursed_bow_refined', 'dairyhands_bottoms', 'dairyhands_top', 'demonic_plate_body',
    'demonic_plate_legs', 'dodocamel_gauntlets', 'dodocamel_gauntlets_refined', 'dragon_belt', 'earrings_of_armor',
    'earrings_of_critical_strike', 'earrings_of_rare_find', 'earrings_of_regeneration', 'earrings_of_resistance',
    'enchanted_chest_key', 'enchanted_cloak_refined', 'enchanted_gloves', 'enhancers_bottoms', 'enhancers_top',
    'exchange_orb', 'expert_alchemy_charm', 'expert_attack_charm', 'expert_brewing_charm',
    'expert_cheesesmithing_charm', 'expert_cooking_charm', 'expert_crafting_charm', 'expert_defense_charm',
    'expert_enhancing_charm', 'expert_foraging_charm', 'expert_intelligence_charm', 'expert_magic_charm',
    'expert_melee_charm', 'expert_milking_charm', 'expert_ranged_charm', 'expert_stamina_charm',
    'expert_tailoring_charm', 'expert_talisman_core', 'expert_woodcutting_charm', 'explorers_boots',
    'explorers_boots_refined', 'explorers_gloves', 'explorers_gloves_refined', 'explorers_hat',
    'explorers_hat_refined', 'explorers_watch', 'explorers_watch_refined', 'eye_watch', 'fighter_necklace',
    'flaming_robe_bottoms', 'flaming_robe_top', 'fluffy_red_hat', 'focus_orb', 'foragers_bottoms', 'foragers_top',
    'frost_staff', 'furious_spear', 'furious_spear_refined', 'gatherer_cape_refined', 'gemini_gloves',
    'gemini_gloves_refined', 'giant_pouch', 'gluttonous_pouch', 'grandmaster_alchemy_charm',
    'grandmaster_attack_charm', 'grandmaster_brewing_charm', 'grandmaster_cheesesmithing_charm',
    'grandmaster_cooking_charm', 'grandmaster_crafting_charm', 'grandmaster_defense_charm',
    'grandmaster_enhancing_charm', 'grandmaster_foraging_charm', 'grandmaster_intelligence_charm',
    'grandmaster_magic_charm', 'grandmaster_melee_charm', 'grandmaster_milking_charm', 'grandmaster_ranged_charm',
    'grandmaster_stamina_charm', 'grandmaster_tailoring_charm', 'grandmaster_woodcutting_charm', 'granite_bludgeon',
    'griffin_bulwark', 'griffin_bulwark_refined', 'griffin_chaps', 'griffin_tunic', 'grizzly_bear_shoes',
    'guzzling_pouch', 'icy_robe_bottoms', 'icy_robe_top', 'infernal_battlestaff', 'jackalope_staff',
    'knights_aegis', 'knights_aegis_refined', 'kraken_chaps', 'kraken_chaps_refined', 'kraken_tunic',
    'kraken_tunic_refined', 'large_pouch', 'lumberjacks_bottoms', 'lumberjacks_top', 'luna_robe_bottoms',
    'luna_robe_top', 'maelstrom_plate_body', 'maelstrom_plate_body_refined', 'maelstrom_plate_legs',
    'maelstrom_plate_legs_refined', 'magicians_hat', 'magicians_hat_refined', 'magnetic_gloves', 'manticore_shield',
    'marine_chaps', 'marine_tunic', 'marksman_bracers', 'marksman_bracers_refined', 'master_alchemy_charm',
    'master_attack_charm', 'master_brewing_charm', 'master_cheesesmithing_charm', 'master_cooking_charm',
    'master_crafting_charm', 'master_defense_charm', 'master_enhancing_charm', 'master_foraging_charm',
    'master_intelligence_charm', 'master_magic_charm', 'master_melee_charm', 'master_milking_charm',
    'master_ranged_charm', 'master_stamina_charm', 'master_tailoring_charm', 'master_woodcutting_charm',
    'medium_pouch', 'mirror_of_protection', 'mutation_orb', 'necklace_of_efficiency', 'necklace_of_speed',
    'necklace_of_wisdom', 'orions_belt', 'orions_belt_refined', 'orions_shield', 'orions_shield_refined',
    'panda_gloves', 'pathbreaker_boots', 'pathbreaker_boots_refined', 'pathfinder_boots',
    'pathfinder_boots_refined', 'pathseeker_boots', 'pathseeker_boots_refined', 'philosophers_earrings',
    'philosophers_mirror', 'philosophers_necklace', 'philosophers_ring', 'pirate_chest_key', 'polar_bear_shoes',
    'ranger_necklace', 'red_culinary_hat', 'reforging_orb', 'regal_sword', 'regal_sword_refined', 'reshaping_orb',
    'revenant_chaps', 'revenant_tunic', 'ring_of_armor', 'ring_of_critical_strike', 'ring_of_rare_find',
    'ring_of_regeneration', 'ring_of_resistance', 'rippling_trident', 'rippling_trident_refined',
    'royal_fire_robe_bottoms', 'royal_fire_robe_bottoms_refined', 'royal_fire_robe_top',
    'royal_fire_robe_top_refined', 'royal_nature_robe_bottoms', 'royal_nature_robe_bottoms_refined',
    'royal_nature_robe_top', 'royal_nature_robe_top_refined', 'royal_water_robe_bottoms',
    'royal_water_robe_bottoms_refined', 'royal_water_robe_top', 'royal_water_robe_top_refined', 'sighted_bracers',
    'sinister_cape_refined', 'sinister_chest_key', 'sorcerer_boots', 'soul_hunter_crossbow', 'spiked_bulwark',
    'stalactite_spear', 'sundering_crossbow', 'sundering_crossbow_refined', 'tailors_bottoms', 'tailors_top',
    'talisman_belt', 'taurus_slasher', 'taurus_slasher_refined', 'treant_shield', 'vampire_fang_dirk',
    'vampiric_bow', 'vision_helmet', 'vision_shield', 'watchful_relic', 'werewolf_slasher', 'wizard_necklace'
].map((slug) => '/items/' + slug);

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

// ---------------------------------------------------------------------------------------------
// Purchase record: lots are [{price, qty}] per item
// ---------------------------------------------------------------------------------------------

/** Own stock as price levels: recorded lots at what was paid, the rest at the centre (skipped without one). */
function stockLevels(owned, lots, centre) {
    const levels = [];
    let left = owned || 0;
    for (const l of [...(lots || [])].sort((a, b) => a.price - b.price)) {
        const qty = Math.min(l.qty, left);
        if (qty > 0) levels.push({ price: l.price, qty });
        left -= qty;
    }
    if (left > 0 && centre > 0) levels.push({ price: centre, qty: left });
    return levels;
}

/** Remove n units from the lots, cheapest first. */
function consumeLots(lots, n) {
    const out = [];
    for (const l of [...(lots || [])].sort((a, b) => a.price - b.price)) {
        const used = Math.min(l.qty, Math.max(n, 0));
        n -= used;
        if (l.qty > used) out.push({ price: l.price, qty: l.qty - used });
    }
    return out;
}

/** The ask levels an instant buy of qty up to limit would take, or null if the book does not hold that many. */
function walkAsks(asks, limit, qty) {
    const lots = [];
    let left = qty;
    for (const o of asks || []) {
        if (left <= 0 || o.price > limit) break;
        const take = Math.min(o.quantity, left);
        const last = lots[lots.length - 1];
        if (last && last.price === o.price) last.qty += take;
        else if (take > 0) lots.push({ price: o.price, qty: take });
        left -= take;
    }
    return left > 0 ? null : lots;
}

/** How many of a buy order's filled units have reached the inventory. */
const claimedCount = (listing) => (listing.filledQuantity || 0) - (listing.unclaimedItemCount || 0);

/**
 * Lots bought according to one listing update.
 * recorded: claimed units already seen for this listing (undefined: a new listing)
 * change: {spent: coins, gained: {hrid: count}} from the item update just before, or null
 * books: ask lists seen before the buy, newest first
 * Returns {claimed, lots, book}: book is the index of the ask list that matched the coins paid, or -1.
 */
function listingLots(listing, recorded, change, books) {
    const claimed = claimedCount(listing);
    const qty = claimed - (recorded || 0);
    const none = { claimed, lots: [], book: -1 };
    if (listing.isSell || listing.enhancementLevel > 0 || qty <= 0) return none;
    const limit = listing.price;
    // A new order that just took coins: an instant buy (or the instant part of a buy order)
    if (recorded === undefined && change && change.spent > 0 && (change.gained[listing.itemHrid] || 0) >= qty) {
        const reserved = listing.status === '/market_listing_status/active' ? limit * (listing.orderQuantity - listing.filledQuantity) : 0;
        const paid = change.spent - reserved;
        if (paid > 0 && paid <= limit * qty + 0.5) {
            for (let i = 0; i < books.length; i++) {
                const lots = walkAsks(books[i], limit, qty);
                if (lots && Math.abs(lots.reduce((sum, l) => sum + l.price * l.qty, 0) - paid) < 0.5) return { claimed, lots, book: i };
            }
            return { claimed, lots: [{ price: paid / qty, qty }], book: -1 };
        }
    }
    // A buy order claimed later: coins left when it was placed, at the order's price
    return { claimed, lots: [{ price: limit, qty }], book: -1 };
}

/** Cheapest unit price for an input at the top of the book, counting own stock. */
function bestUnitCost(hrid, view, owned, lots) {
    if (hrid === CW.COIN) return 1;
    let best = view.bestAsk != null ? view.bestAsk : Infinity;
    for (const l of stockLevels(owned, lots, view.centre)) best = Math.min(best, l.price);
    return best;
}

/**
 * Best-case margin of a craft at the top of the book.
 * views: hrid -> itemView, inventory: hrid -> count, lots: hrid -> recorded purchases
 */
function bestCase(shape, views, inventory, lots = {}) {
    const pv = views[shape.product];
    const income = pv && pv.bestBid != null ? shape.outCount * pv.bestBid * (1 - CW.TAX) : null;
    let cost = 0;
    const shares = {};
    for (const inp of shape.inputs) {
        const unit = bestUnitCost(inp.hrid, views[inp.hrid] || {}, inventory[inp.hrid] || 0, lots[inp.hrid]);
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
function walk(shape, views, inventory, coins = Infinity, lots = {}) {
    // Supply per input: live asks plus own stock (paid price or centre), cheapest first
    const supplies = shape.inputs.map((inp) => {
        if (inp.hrid === CW.COIN) return { amount: inp.amount, levels: [{ price: 1, qty: Infinity, cash: true }] };
        const v = views[inp.hrid];
        const levels = v.asks.map((o) => ({ price: o.price, qty: o.quantity, cash: true }));
        for (const l of stockLevels(inventory[inp.hrid] || 0, lots[inp.hrid], v.centre)) levels.push({ ...l, cash: false });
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
 *       centres:{hrid:number}, inventory:{hrid:count}, lots:{hrid:[{price,qty}]}, artisan:{actionType:number},
 *       xpMult:{actionType:number} (1 + wisdom), vol:{hrid:{a,b}} (24 h relative range), now}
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
    // 24 h relative range of an item's ask ('a') or bid ('b'), with fallbacks
    const volOf = (hrid, side) => {
        const v = ctx.vol && ctx.vol[hrid];
        let x = v ? v[side] : null;
        if (x == null && v) x = v.a != null ? v.a : v.b;
        if (x == null) x = CW.DEFAULT_VOL;
        return Math.max(x, CW.MIN_VOL);
    };
    const drift = (vol, ageMs) => vol * Math.sqrt(Math.max(ageMs, 0) / CW.DAY_MS);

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
        const bc = bestCase(shape, views, ctx.inventory, ctx.lots);
        const allLive = items.every((h) => views[h].src === 'live');
        const allFresh = allLive && items.every((h) => now - views[h].t < CW.FRESH_MS);
        const oldest = Math.min(...items.map((h) => views[h].t || 0));
        // How far the craft's margin could plausibly move since its data was read: product bid up, ingredient asks down
        let reach = null;
        if (bc.margin != null) {
            const age = (h) => now - (views[h].t || 0);
            let coinsMove = (bc.income || 0) * drift(volOf(shape.product, 'b'), age(shape.product));
            for (const h of Object.keys(bc.shares)) if (h !== CW.COIN && views[h]) coinsMove += bc.shares[h] * drift(volOf(h, 'a'), age(h));
            reach = bc.cost > 0 ? coinsMove / bc.cost : 0;
        }
        const inRange = bc.margin != null && (bc.margin >= 0 || bc.margin >= -CW.REACH_K * reach);
        const coins = ctx.inventory[CW.COIN] != null ? ctx.inventory[CW.COIN] : Infinity;
        const baseXp = (recipe.experienceGain && recipe.experienceGain.value) || 0;
        const xp = baseXp * ((ctx.xpMult && ctx.xpMult[recipe.type]) || 1);
        const perCraft = bc.margin != null ? bc.income - bc.cost : null;
        const priceXp = perCraft != null && isFinite(perCraft) && perCraft < 0 && xp > 0 ? -perCraft / xp : null;
        const result = allLive && inRange ? walk(shape, views, ctx.inventory, coins, ctx.lots) : null;
        crafts.push({
            product: productHrid, action: recipe.hrid, type: recipe.type, xp: recipe.experienceGain && recipe.experienceGain.value,
            shape, items, margin: bc.margin, perCraft, xp, priceXp, reason: bc.reason, shares: bc.shares, cost: bc.cost,
            inRange, reach, allLive, allFresh, oldest, result,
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
        // Stale in proportion to how far the item has likely moved since it was opened (stable items stay fresh longer)
        const vol = Math.max(volOf(h, 'a'), volOf(h, 'b'));
        const stale = age === Infinity ? 1 : age < CW.FRESH_MS ? 0 : Math.min(1, Math.max(0.01, drift(vol, age) / CW.STALE_MOVE));
        return { hrid: h, age, priority: score[h] * stale };
    });
    checklist.sort((a, b) => b.priority - a.priority || b.age - a.age);
    return { crafts, checklist };
}

// Tests (node) import the pure part and stop here.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { CW, DEFAULT_WATCH, findRecipe, drinkConcentration, artisanBonus, craftShape, itemView, bestCase, walk, evaluate, stockLevels, consumeLots, walkAsks, listingLots };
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
        prevLive: {}, // the book before the current one, per item
        lots: {}, // hrid -> [{price, qty}] bought
        orders: {}, // buy listing id -> claimed units already recorded
        change: null, // coins spent / items gained by the latest item update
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
        S.lots = GM_getValue(key('lots'), {});
        S.orders = GM_getValue(key('orders'), {});
        S.prevLive = {};
        S.change = null;
    }
    function savePurchases() {
        GM_setValue(key('lots'), S.lots);
        GM_setValue(key('orders'), S.orders);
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
    // ---------- purchase record ----------
    function setLots(hrid, lots) {
        if (lots.length) S.lots[hrid] = lots;
        else delete S.lots[hrid];
    }
    /** Lots can never cover more units than are owned (changes made while the script was not running). */
    function capLots() {
        const inv = inventory();
        for (const [h, lots] of Object.entries(S.lots)) {
            const extra = lots.reduce((sum, l) => sum + l.qty, 0) - (inv[h] || 0);
            if (extra > 0) setLots(h, consumeLots(lots, extra));
        }
        savePurchases();
    }
    function updateItems(list) {
        if (!list || !list.length) return;
        const before = inventory();
        applyItems(list, false);
        const after = inventory();
        const gained = {};
        for (const h of new Set([...Object.keys(before), ...Object.keys(after)])) {
            const d = (after[h] || 0) - (before[h] || 0);
            if (d > 0) gained[h] = d;
            else if (d < 0 && S.lots[h]) { setLots(h, consumeLots(S.lots[h], -d)); savePurchases(); }
        }
        const spent = (before[CW.COIN] || 0) - (after[CW.COIN] || 0);
        if (spent > 0) S.change = { t: Date.now(), spent, gained };
    }
    function recordListings(listings) {
        for (const l of listings || []) {
            if (!l || l.isSell) continue;
            const h = l.itemHrid;
            const change = S.change && Date.now() - S.change.t < 2000 ? S.change : null;
            const books = [S.live[h], S.prevLive[h]].map((b) => (b ? b.asks : []));
            const r = listingLots(l, S.orders[l.id], change, books);
            S.orders[l.id] = r.claimed;
            if (!r.lots.length) continue;
            S.lots[h] = [...(S.lots[h] || []), ...r.lots];
            S.change = null;
            // The matched book still holds the bought units: take them out until a newer book arrives
            if (r.book === 0 && S.live[h]) {
                S.live[h].asks = consumeLots(S.live[h].asks.map((o) => ({ price: o.price, qty: o.quantity })), r.lots.reduce((sum, x) => sum + x.qty, 0))
                    .map((o) => ({ price: o.price, quantity: o.qty }));
                saveLive();
            }
        }
        savePurchases();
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
    const WANTED = /"type":"(init_character_data|init_client_data|items_updated|action_completed|market_item_order_books_updated|market_listings_updated|action_type_consumable_slots_updated)"/;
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
                capLots();
                for (const l of m.myMarketListings || []) if (l && !l.isSell) S.orders[l.id] = claimedCount(l);
                savePurchases();
                S.drinkSlots = m.actionTypeDrinkSlotsMap || {};
                break;
            case 'action_type_consumable_slots_updated':
                if (m.actionTypeDrinkSlotsMap) S.drinkSlots = m.actionTypeDrinkSlotsMap;
                break;
            case 'items_updated':
            case 'action_completed':
                updateItems(m.endCharacterItems);
                break;
            case 'market_listings_updated':
                updateItems(m.endCharacterItems);
                if (S.characterId) recordListings(m.endMarketListings);
                break;
            case 'market_item_order_books_updated': {
                const ob = m.marketItemOrderBooks;
                const book = ob && ob.orderBooks && ob.orderBooks[0];
                if (!ob || !book || !S.characterId) break;
                if (S.live[ob.itemHrid]) S.prevLive[ob.itemHrid] = S.live[ob.itemHrid];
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
        if (S.dash && S.dash.vol && Date.now() - S.dash.fetchedAt < CW.DASHBOARD_MAX_AGE_MS) return;
        S.dashLoading = true;
        try {
            const gz = await gmGet(CW.DASHBOARD_URL + '?t=' + Date.now());
            const bytes = new Uint8Array(await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
            const SQL = await initSqlJs({ locateFile: (f) => 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.8.0/' + f });
            const db = new SQL.Database(bytes);
            const centres = {};
            const res = db.exec('SELECT i.hrid, c.centre FROM current c JOIN item i USING(item_id) WHERE c.level = 0 AND c.centre > 0');
            for (const [h, c] of (res[0] && res[0].values) || []) centres[h] = c;
            // 24 h in-range price range relative to the median, per side (needs at least 12 hourly points)
            const vol = {};
            const vr = db.exec(`SELECT i.hrid, s.field, s.mn, s.mx, s.med FROM span_stats s JOIN item i USING(item_id)
                                WHERE s.span_secs = 86400 AND s.n >= 12 AND s.med > 0`);
            for (const [h, f, mn, mx, med] of (vr[0] && vr[0].values) || []) {
                (vol[h] = vol[h] || {})[f === 'ask' ? 'a' : 'b'] = (mx - mn) / med;
            }
            const meta = db.exec("SELECT value FROM meta WHERE key = 'latest_ts'");
            db.close();
            S.dash = { fetchedAt: Date.now(), latestTs: meta[0] ? Number(meta[0].values[0][0]) : 0, centres, vol };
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
        .cw-default { margin-top: 12px; opacity: 0.8; }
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
    // Button that adds the default list's crafts that are not watched yet (keeps your own additions)
    function missingDefaults() {
        const cd = clientData();
        return cd ? DEFAULT_WATCH.filter((h) => !S.watched.includes(h) && findRecipe(cd, h)) : [];
    }
    function defaultButton() {
        const missing = missingDefaults();
        if (!missing.length) return '';
        return `<div class="cw-row cw-next cw-default" title="Recipes with at least 240k base XP per hour">Add default list (${missing.length} more crafts)</div>`;
    }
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
            centres: (S.dash && S.dash.centres) || {}, vol: (S.dash && S.dash.vol) || {}, inventory: inventory(), lots: S.lots, artisan, xpMult, now,
        });

        // Only problems are shown: missing hourly prices or range centres
        const problems = [];
        if (!S.snapshot) problems.push('Hourly prices not loaded yet.');
        if (!S.dash && !S.dashLoading) problems.push('Range centres not loaded' + (S.dashError ? ' (' + esc(S.dashError) + ')' : '') + '.');
        let html = problems.length ? `<div class="cw-status cw-warn">${problems.join(' ')}</div>` : '';
        if (!S.watched.length) {
            html += '<p class="cw-muted">No watched crafts yet. Click a product item anywhere in the game and choose "Watch craft", or add the default list.</p>';
            html += defaultButton();
            p.innerHTML = html;
            return;
        }

        // Check list
        if (!res.checklist.length) html += '<div class="cw-muted">Nothing to check: no watched craft is within reach of break-even.</div>';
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
            else if (!c.inRange) cells = `<td colspan="3" class="cw-muted" title="Likely price move: ±${(CW.REACH_K * c.reach * 100).toFixed(1)}%">out of reach (±${(CW.REACH_K * c.reach * 100).toFixed(1)}%)</td>`;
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
        html += defaultButton();

        p.innerHTML = html;
        p.querySelectorAll('[data-action]').forEach((td) => td.addEventListener('click', () => openAction(td.dataset.action, Number(td.dataset.count))));
        p.querySelectorAll('.cw-row[data-hrid]').forEach((r) => r.addEventListener('click', () => openItem(r.dataset.hrid)));
        const addDefault = p.querySelector('.cw-default');
        if (addDefault) addDefault.addEventListener('click', () => {
            S.watched = [...S.watched, ...missingDefaults()];
            saveWatched();
            render();
        });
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

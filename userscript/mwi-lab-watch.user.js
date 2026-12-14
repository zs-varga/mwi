// ==UserScript==
// @name         MWI Lab Watch
// @namespace    mwi-lab-watch
// @version      0.2.2
// @description  Live win chance and restart signal for labyrinth fights and skilling rooms. Read only.
// @match        https://www.milkywayidle.com/*
// @match        https://milkywayidle.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @downloadURL  https://raw.githubusercontent.com/zs-varga/mwi/lab-watch/userscript/mwi-lab-watch.user.js
// @updateURL    https://raw.githubusercontent.com/zs-varga/mwi/lab-watch/userscript/mwi-lab-watch.user.js
// ==/UserScript==

/*
 * The script only reads the game's WebSocket messages and shows numbers. It never sends anything:
 * restarting a fight is always your own click.
 *
 * Combat rules are a trimmed reimplementation of the community MWI Combat Simulator
 * (AmVoidGuy, continued by shykai; MIT License), limited to one player against one labyrinth
 * monster and able to start from the middle of a fight. Copyright of the original rules belongs
 * to its authors.
 *
 * The original rules are used under this licence:
 *
 * MIT License
 *
 * Copyright (c) 2024 AmVoidGuy
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Restart rule: with E = expected seconds per win (restarts included), keep fighting while
 *     win chance x E >= expected remaining seconds
 * where both are measured with the later restarts the rule would still make.
 */
(function () {
    'use strict';

    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    const CFG = {
        RESTART_SECONDS: 3,
        ROOM_MS: 120000,
        LIVE_SIMS: 3000,
        LIVE_BUDGET_MS: 400,
        E_SIMS: 8000,
        SILENT_MS: 8000, // a fight with no update for this long has been left
        QUIET_MS: 5000, // no restart signal this early: nothing has happened yet
        SLICE_MS: 20,
        REFRESH_MS: 1000,
    };

    // ====================================================================================
    // Engine (times in ms)
    // ====================================================================================
    const STYLES = ['stab', 'slash', 'smash', 'ranged', 'magic'];
    const RESIST = { physical: 'armor', water: 'water', nature: 'nature', fire: 'fire' };
    const PENETRATION = { physical: 'armorPenetration', water: 'waterPenetration', nature: 'naturePenetration', fire: 'firePenetration' };
    const tail = (h) => (h ? h.slice(h.lastIndexOf('/') + 1) : '');
    const NO_TRIGGER = [];

    // Abilities granted by gear stats, not by the ability book
    const PROC_ABILITY = {
        blaze: [{ kind: 'damage', style: 'magic', type: 'fire', flat: 0, ratio: 0.3, acc: 0 }],
        bloom: [{ kind: 'heal', flat: 10, ratio: 0.15 }],
    };

    function buildAbility(data, hrid, level, triggers) {
        const d = data.abilityDetailMap[hrid];
        if (!d) throw new Error('unknown ability ' + hrid);
        const up = level - 1;
        const n = (v) => v || 0;
        let unsupported = false;
        const fx = d.abilityEffects.map((e) => {
            const kind = tail(e.effectType);
            if (kind === 'promote') unsupported = true;
            return {
                kind,
                style: tail(e.combatStyleHrid),
                type: tail(e.damageType),
                flat: n(e.baseDamageFlat) + up * n(e.baseDamageFlatLevelBonus),
                ratio: n(e.baseDamageRatio) + up * n(e.baseDamageRatioLevelBonus),
                acc: n(e.bonusAccuracyRatio) + up * n(e.bonusAccuracyRatioLevelBonus),
                armorRatio: n(e.armorDamageRatio) + up * n(e.armorDamageRatioLevelBonus),
                dotRatio: n(e.damageOverTimeRatio),
                dotMs: n(e.damageOverTimeDuration) / 1e6,
                drain: n(e.hpDrainRatio),
                pierce: n(e.pierceChance),
                stun: n(e.stunChance),
                stunMs: n(e.stunDuration) / 1e6,
                blind: n(e.blindChance),
                blindMs: n(e.blindDuration) / 1e6,
                silence: n(e.silenceChance),
                silenceMs: n(e.silenceDuration) / 1e6,
                spendHp: n(e.spendHpRatio),
                buffs: (e.buffs || []).map((b) => ({
                    key: b.uniqueHrid,
                    type: tail(b.typeHrid),
                    ratio: n(b.ratioBoost) + up * n(b.ratioBoostLevelBonus),
                    flat: n(b.flatBoost) + up * n(b.flatBoostLevelBonus),
                    ms: n(b.duration) / 1e6,
                    scaleSkill: d.isSpecialAbility ? tail(b.multiplierForSkillHrid) : '',
                    perLevel: n(b.multiplierPerSkillLevel),
                })),
            };
        });
        const trig = triggers || d.defaultCombatTriggers || [];
        return {
            hrid,
            fx,
            unsupported,
            cd: n(d.cooldownDuration) / 1e6,
            cast: n(d.castDuration) / 1e6,
            triggers: trig.length ? trig.map((t) => ({
                dep: tail(t.dependencyHrid),
                cond: tail(t.conditionHrid),
                cmp: tail(t.comparatorHrid),
                value: t.value || 0,
            })) : NO_TRIGGER,
        };
    }

    /**
     * A unit's unchanging part, from the finished stats the game sends in new_battle.
     * `permanent` is the unit's buff map at fight start: those are already inside the stats.
     */
    function buildSpec(isPlayer, details, permanent, abilities) {
        const s = details.combatStats || {};
        const n = (k) => s[k] || 0;
        const P = {};
        for (const b of Object.values(permanent || {})) {
            const t = tail(b.typeHrid);
            P[t] = (P[t] || 0) + (b.ratioBoost || 0);
        }
        const styles = {};
        for (const st of STYLES) {
            styles[st] = {
                acc: details[st + 'AccuracyRating'] || 0,
                max: details[st + 'MaxDamage'] || 0,
                eva: details[st + 'EvasionRating'] || 0,
            };
        }
        let interval = details.attackInterval || s.attackInterval;
        if (interval > 1e6) interval /= 1e6;
        return {
            isPlayer,
            P,
            abilities,
            styles,
            style: tail((s.combatStyleHrids && s.combatStyleHrids[0]) || s.combatStyleHrid) || 'smash',
            type: tail(s.damageType) || 'physical',
            level: Object.fromEntries(['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic']
                .map((k) => [k, details[k + 'Level'] || 0])),
            maxHp: details.maxHitpoints,
            maxMp: details.maxManapoints,
            interval,
            castSpeed: details.totalCastSpeed != null ? details.totalCastSpeed : n('castSpeed'),
            defensiveMax: details.defensiveMaxDamage || 0,
            resist: {
                armor: details.totalArmor || 0,
                water: details.totalWaterResistance || 0,
                nature: details.totalNatureResistance || 0,
                fire: details.totalFireResistance || 0,
            },
            amp: { physical: n('physicalAmplify'), water: n('waterAmplify'), nature: n('natureAmplify'), fire: n('fireAmplify'), healing: n('healingAmplify') },
            stats: s,
        };
    }

    /** Recompute the numbers that temporary buffs change. */
    function derive(u) {
        const sp = u.spec;
        const s = sp.stats;
        const n = (k) => s[k] || 0;
        const R = {};
        const F = {};
        for (const b of u.buffs) {
            R[b.type] = (R[b.type] || 0) + b.ratio;
            F[b.type] = (F[b.type] || 0) + b.flat;
        }
        const scale = (type) => 1 + (R[type] || 0) / (1 + (sp.P[type] || 0));
        const acc = scale('accuracy') * (1 + (R.fury_accuracy || 0));
        const dmg = scale('damage') * (1 + (R.fury_damage || 0));
        const eva = 1 + (R.evasion || 0) / (1 + (sp.P.evasion || 0));
        const D = u.d;
        for (const st of STYLES) {
            const b = sp.styles[st];
            D.acc[st] = b.acc * acc;
            D.max[st] = b.max * dmg;
            D.eva[st] = b.eva * eva + (F.evasion || 0);
        }
        const res = (key, type) => sp.resist[key] * (1 + (R[type] || 0) / (1 + (sp.P[type] || 0))) + (F[type] || 0);
        D.resist.armor = res('armor', 'armor');
        D.resist.water = res('water', 'water_resistance');
        D.resist.nature = res('nature', 'nature_resistance');
        D.resist.fire = res('fire', 'fire_resistance');
        D.amp.physical = sp.amp.physical + (F.physical_amplify || 0);
        D.amp.water = sp.amp.water + (F.water_amplify || 0);
        D.amp.nature = sp.amp.nature + (F.nature_amplify || 0);
        D.amp.fire = sp.amp.fire + (F.fire_amplify || 0);
        D.amp.healing = sp.amp.healing + (F.healing_amplify || 0);
        D.defensiveMax = sp.defensiveMax * dmg;
        D.interval = sp.interval / (1 + (R.attack_speed || 0) / (1 + (sp.P.attack_speed || 0)));
        D.castSpeed = sp.castSpeed + (F.cast_speed || 0);
        D.crit = n('criticalRate') + (F.critical_rate || 0);
        D.critDmg = n('criticalDamage') + (F.critical_damage || 0);
        D.lifeSteal = n('lifeSteal') + (F.life_steal || 0);
        D.thornsPhys = n('physicalThorns') + (F.physical_thorns || 0);
        D.thornsElem = n('elementalThorns') + (F.elemental_thorns || 0);
        D.retaliation = n('retaliation') + (F.retaliation || 0);
        D.tenacity = n('tenacity') + (F.tenacity || 0);
        D.damageTaken = F.damage_taken || 0;
        D.hpRegen = n('hpRegenPer10') * (1 + (R.hp_regen || 0)) + (F.hp_regen || 0);
        u.dirty = false;
    }

    function newUnit(spec) {
        return {
            spec,
            hp: spec.maxHp,
            buffs: [],
            nextExpiry: Infinity,
            ready: spec.abilities.map(() => 0),
            // pending action: null = idle, -1 = auto attack, >= 0 = ability slot
            act: null,
            actAt: Infinity,
            stunUntil: Infinity,
            blindUntil: Infinity,
            silenceUntil: Infinity,
            dirty: true,
            d: { acc: {}, max: {}, eva: {}, resist: {}, amp: {} },
        };
    }

    function cloneUnit(u) {
        const c = newUnit(u.spec);
        c.hp = u.hp;
        c.buffs = u.buffs.map((b) => ({ ...b }));
        c.nextExpiry = u.nextExpiry;
        c.ready = u.ready.slice();
        c.act = u.act;
        c.actAt = u.actAt;
        c.stunUntil = u.stunUntil;
        c.blindUntil = u.blindUntil;
        c.silenceUntil = u.silenceUntil;
        return c;
    }

    const stats = (u) => {
        if (u.dirty) derive(u);
        return u.d;
    };

    function addBuff(u, key, type, ratio, flat, until, stacks) {
        let b = null;
        for (const x of u.buffs) if (x.key === key) { b = x; break; }
        if (!b) {
            b = { key, type, ratio: 0, flat: 0, until: 0, n: 0 };
            u.buffs.push(b);
        }
        if (b.ratio !== ratio || b.flat !== flat) u.dirty = true;
        b.ratio = ratio;
        b.flat = flat;
        b.until = until;
        b.n = stacks || 0;
        if (until < u.nextExpiry) u.nextExpiry = until;
    }

    function expire(u, t) {
        if (t < u.nextExpiry) return;
        let next = Infinity;
        for (let i = u.buffs.length - 1; i >= 0; i--) {
            if (u.buffs[i].until <= t) {
                u.buffs.splice(i, 1);
                u.dirty = true;
            } else if (u.buffs[i].until < next) next = u.buffs[i].until;
        }
        u.nextExpiry = next;
    }

    const stacksOf = (u, key) => {
        for (const b of u.buffs) if (b.key === key) return b.n;
        return 0;
    };

    function triggerValue(u, cond) {
        switch (cond) {
            case 'current_hp': return u.hp;
            case 'missing_hp': return u.spec.maxHp - u.hp;
            case 'current_mp': return u.spec.maxMp; // mana never runs out
            case 'missing_mp': return 0;
            case 'stun_status': return u.stunUntil !== Infinity;
            case 'blind_status': return u.blindUntil !== Infinity;
            case 'silence_status': return u.silenceUntil !== Infinity;
            default: {
                const prefix = '/buff_uniques/' + cond;
                for (const b of u.buffs) if (b.key.startsWith(prefix)) return true;
                return false;
            }
        }
    }

    function triggersMet(ability, self, other) {
        for (const t of ability.triggers) {
            const u = t.dep === 'self' || t.dep === 'all_allies' ? self : other;
            let v;
            if (t.cond === 'number_of_active_units') v = u.hp > 0 ? 1 : 0;
            else if (t.cond === 'number_of_dead_units') v = u.hp > 0 ? 0 : 1;
            else if (t.cond === 'lowest_hp_percentage') v = (u.hp / u.spec.maxHp) * 100;
            else v = triggerValue(u, t.cond);
            let ok;
            if (t.cmp === 'greater_than_equal') ok = v >= t.value;
            else if (t.cmp === 'less_than_equal') ok = v <= t.value;
            else if (t.cmp === 'is_active') ok = !!v;
            else ok = !v;
            if (!ok) return false;
        }
        return true;
    }

    /** Choose what a unit does next: the first ready, triggered ability in slot order, else auto attack. */
    function schedule(u, other, t) {
        if (u.act !== null || u.hp <= 0 || u.stunUntil !== Infinity) return;
        if (u.silenceUntil === Infinity) {
            const abilities = u.spec.abilities;
            for (let i = 0; i < abilities.length; i++) {
                if (u.ready[i] <= t && triggersMet(abilities[i], u, other)) {
                    u.act = i;
                    u.actAt = t + abilities[i].cast / (1 + stats(u).castSpeed);
                    return;
                }
            }
        }
        if (u.blindUntil === Infinity) {
            u.act = -1;
            u.actAt = t + stats(u).interval;
        }
    }

    function randomInt(min, max) {
        if (max < min) {
            const x = min;
            min = max;
            max = x;
        }
        const minCeil = Math.ceil(min);
        const maxFloor = Math.floor(max);
        if (Math.floor(min) === maxFloor) return Math.floor((min + max) / 2 + Math.random());
        const minTail = minCeil - min;
        const maxTail = max - maxFloor;
        const balancedWeight = 2 * minTail + (maxFloor - minCeil);
        const balancedAverage = (maxFloor + minCeil) / 2;
        const average = (max + min) / 2;
        const extra = (balancedWeight * (average - balancedAverage)) / (maxFloor + 1 - average);
        if (Math.random() < Math.abs(extra / (extra + balancedWeight))) {
            return maxTail > minTail ? Math.floor(maxFloor + 1) : Math.floor(minCeil - 1);
        }
        return maxTail > minTail
            ? Math.floor(min + Math.random() * (maxFloor + minTail - min + 1))
            : Math.floor(minCeil - maxTail + Math.random() * (max - (minCeil - maxTail) + 1));
    }

    const hitChanceOf = (acc, eva) => {
        const a = Math.pow(acc, 1.4);
        return a / (a + Math.pow(eva, 1.4));
    };
    const taken = (resist) => (resist < 0 ? (100 - resist) / 100 : 100 / (100 + resist));
    const heal = (u, amount) => {
        if (u.hp < u.spec.maxHp) u.hp = Math.min(u.spec.maxHp, u.hp + Math.max(0, amount));
    };

    /** One attack or damaging ability effect. Returns { hit, damage }. */
    function strike(src, tgt, e) {
        const S = stats(src);
        const T = stats(tgt);
        const style = e ? e.style : src.spec.style;
        const type = e ? e.type : src.spec.type;
        const resistKey = RESIST[type];
        const penKey = PENETRATION[type];
        const hitChance = hitChanceOf(S.acc[style] * (e ? 1 + e.acc : 1), T.eva[style]);
        const critChance = (style === 'ranged' ? 0.3 * hitChance : 0) + S.crit;
        const amp = 1 + S.amp[type];
        const flat = e ? e.flat + (e.armorRatio || 0) * S.resist.armor : 0;
        let min = amp * (1 + flat);
        let max = amp * ((e ? e.ratio : 1) * S.max[style] + flat);
        if (Math.random() < critChance) {
            max *= 1 + S.critDmg;
            min = max;
        }
        let roll = randomInt(min, max);
        roll *= 1 + T.damageTaken;
        roll *= 1 + ((e ? src.spec.stats.abilityDamage : src.spec.stats.autoAttackDamage) || 0);

        let damage = 0;
        const hit = Math.random() < hitChance;
        if (hit) {
            let r = T.resist[resistKey];
            const pen = src.spec.stats[penKey] || 0;
            if (pen > 0 && r > 0) r /= 1 + pen;
            damage = Math.min(Math.ceil(taken(r) * roll), tgt.hp);
            tgt.hp -= damage;
        }
        const thorns = type === 'physical' ? T.thornsPhys : T.thornsElem;
        if (thorns > 0 && T.resist[resistKey] > -99) {
            let r = S.resist[resistKey];
            if (r > 0) r /= 1 + (tgt.spec.stats[penKey] || 0);
            const tr = randomInt(1, (1 + S.damageTaken) * T.defensiveMax * (1 + T.resist[resistKey] / 100) * thorns);
            src.hp -= Math.min(Math.ceil(taken(r) * tr), src.hp);
        }
        if (T.retaliation > 0 && Math.random() < hitChanceOf(T.acc.smash, S.eva.smash)) {
            let armor = S.resist.armor;
            if (armor > 0) armor /= 1 + (tgt.spec.stats.armorPenetration || 0);
            const pre = Math.min(roll, T.defensiveMax * 5);
            const k = (1 + S.damageTaken) * T.retaliation;
            const rr = randomInt(k * pre, k * (T.defensiveMax + pre));
            src.hp -= Math.min(Math.ceil(taken(armor) * rr), src.hp);
        }
        if (hit && !e && S.lifeSteal > 0) heal(src, Math.floor(S.lifeSteal * damage));
        if (hit && e && e.drain > 0) heal(src, Math.floor(e.drain * damage * (1 + S.amp.healing)));
        return { hit, damage };
    }

    /** Curse, fury and weaken: stacking effects that come from weapon stats. */
    function stacking(src, tgt, hit, t, weakenOnMiss) {
        const curse = src.spec.stats.curse || 0;
        if (curse > 0 && hit) {
            // the simulator counts the first curse hit as zero stacks and never raises it above that
            const n = Math.min(5, stacksOf(tgt, '/buff_uniques/curse') + 1);
            addBuff(tgt, '/buff_uniques/curse', 'damage_taken', 0, curse * n, t + 15000, n);
        }
        const fury = src.spec.stats.fury || 0;
        if (fury > 0) {
            let n = stacksOf(src, '/buff_uniques/fury_accuracy');
            n = hit ? Math.min(n + 1, 5) : n / 2;
            addBuff(src, '/buff_uniques/fury_accuracy', 'fury_accuracy', n * fury, 0, t + 15000, n);
            addBuff(src, '/buff_uniques/fury_damage', 'fury_damage', n * fury, 0, t + 15000, n);
        }
        const weaken = tgt.spec.stats.weaken || 0;
        if (weaken > 0 && (hit || weakenOnMiss)) {
            const n = Math.min(5, stacksOf(src, '/buff_uniques/weaken') + 1);
            addBuff(src, '/buff_uniques/weaken', 'damage', -weaken * n, 0, t + 15000, n);
        }
    }

    function applyBuffs(caster, unit, buffs, t) {
        for (const b of buffs) {
            const m = b.scaleSkill && b.perLevel > 0 ? 1 + (caster.spec.level[b.scaleSkill] || 0) * b.perLevel : 1;
            addBuff(unit, b.key, b.type, b.ratio * m, b.flat * m, t + b.ms);
        }
    }

    const succeeds = (chance, tgt) => chance > 0 && Math.random() < (chance * 100) / (100 + stats(tgt).tenacity);

    function runEffects(sim, src, tgt, effects, t) {
        for (const e of effects) {
            if (e.kind === 'buff') {
                applyBuffs(src, src, e.buffs, t);
            } else if (e.kind === 'heal') {
                const amp = 1 + stats(src).amp.healing;
                heal(src, randomInt(amp * (1 + e.flat), amp * (e.ratio * stats(src).max.magic + e.flat)));
            } else if (e.kind === 'spend_hp') {
                src.hp -= Math.floor(src.hp * e.spendHp);
            } else if (e.kind === 'damage') {
                if (tgt.hp <= 0) continue;
                // parry: the defender answers with an auto attack instead
                if ((tgt.spec.stats.parry || 0) > Math.random()) {
                    strike(tgt, src, null);
                    continue;
                }
                const r = strike(src, tgt, e);
                if (r.hit && e.buffs && e.buffs.length) applyBuffs(src, tgt, e.buffs, t);
                if (e.dotRatio > 0 && r.damage > 0) {
                    sim.dots.push({ tgt, total: r.damage * e.dotRatio, ticks: e.dotMs / 3000, i: 1, at: t + 3000 });
                }
                if (r.hit && succeeds(e.stun, tgt)) {
                    tgt.stunUntil = t + e.stunMs;
                    tgt.act = null;
                    tgt.actAt = Infinity;
                }
                if (r.hit && succeeds(e.blind, tgt)) {
                    tgt.blindUntil = t + e.blindMs;
                    if (tgt.act === -1) {
                        tgt.act = null;
                        tgt.actAt = Infinity;
                        schedule(tgt, src, t);
                    }
                }
                if (r.hit && succeeds(e.silence, tgt)) {
                    tgt.silenceUntil = t + e.silenceMs;
                    if (tgt.act !== null && tgt.act >= 0) {
                        tgt.act = null;
                        tgt.actAt = Infinity;
                        schedule(tgt, src, t);
                    }
                }
                stacking(src, tgt, r.hit, t, false);
            }
        }
    }

    function perform(sim, src, tgt, t) {
        const act = src.act;
        src.act = null;
        src.actAt = Infinity;
        if (act === -1) {
            if ((tgt.spec.stats.parry || 0) > Math.random()) strike(tgt, src, null);
            else stacking(src, tgt, strike(src, tgt, null).hit, t, true);
        } else {
            const a = src.spec.abilities[act];
            const haste = src.spec.stats.abilityHaste || 0;
            const cd = haste > 0 ? (a.cd * 100) / (100 + haste) : a.cd;
            src.ready[act] = t + cd;
            runEffects(sim, src, tgt, a.fx, t);
            for (const proc of ['blaze', 'bloom']) {
                const chance = src.spec.stats[proc] || 0;
                if (chance > 0 && Math.random() < chance) runEffects(sim, src, tgt, PROC_ABILITY[proc], t);
            }
            const ripple = src.spec.stats.ripple || 0;
            if (ripple > 0 && Math.random() < ripple) {
                for (let i = 0; i < src.ready.length; i++) if (src.ready[i] > t) src.ready[i] = Math.max(t, src.ready[i] - 2000);
            }
        }
        schedule(src, tgt, t);
    }

    function newSim(player, monster) {
        return { p: player, m: monster, t: 0, dots: [], regenAt: 10000, enrageAt: 60000, enrageMs: 0 };
    }

    function cloneSim(sim) {
        const p = cloneUnit(sim.p);
        const m = cloneUnit(sim.m);
        return {
            p,
            m,
            t: sim.t,
            dots: sim.dots.map((d) => ({ ...d, tgt: d.tgt === sim.p ? p : m })),
            regenAt: sim.regenAt,
            enrageAt: sim.enrageAt,
            enrageMs: sim.enrageMs,
        };
    }

    /** The monster's cooldowns start with 50-100% left; used for every slot not yet seen. */
    function rollUnknownCooldowns(m, known, t) {
        for (let i = 0; i < m.ready.length; i++) {
            if (known && known[i]) continue;
            const cd = m.spec.abilities[i].cd;
            const low = Math.max(cd * 0.5, t);
            m.ready[i] = low >= cd ? t : low + Math.random() * (cd - low);
        }
    }

    /**
     * Run a fight to its end. Returns { win, end }.
     * `watch(t, sim)` is called every 5 s of fight time.
     */
    function run(sim, watch) {
        const p = sim.p;
        const m = sim.m;
        let mark = Math.ceil(sim.t / 5000) * 5000;
        schedule(p, m, sim.t);
        schedule(m, p, sim.t);
        for (;;) {
            let t = Math.min(p.actAt, m.actAt, p.stunUntil, m.stunUntil, p.blindUntil, m.blindUntil,
                p.silenceUntil, m.silenceUntil, sim.regenAt, sim.enrageAt);
            for (const d of sim.dots) if (d.at < t) t = d.at;
            while (watch && mark < t && mark < CFG.ROOM_MS) {
                watch(mark, sim);
                mark += 5000;
            }
            if (t > CFG.ROOM_MS) return { win: false, end: CFG.ROOM_MS };
            if (t < sim.t) t = sim.t;
            sim.t = t;
            expire(p, t);
            expire(m, t);

            if (p.stunUntil <= t) { p.stunUntil = Infinity; schedule(p, m, t); }
            if (m.stunUntil <= t) { m.stunUntil = Infinity; schedule(m, p, t); }
            if (p.blindUntil <= t) { p.blindUntil = Infinity; schedule(p, m, t); }
            if (m.blindUntil <= t) { m.blindUntil = Infinity; schedule(m, p, t); }
            if (p.silenceUntil <= t) p.silenceUntil = Infinity;
            if (m.silenceUntil <= t) m.silenceUntil = Infinity;

            if (sim.regenAt <= t) {
                if (p.hp > 0) heal(p, Math.floor(p.spec.maxHp * stats(p).hpRegen));
                sim.regenAt += 10000;
            }
            if (sim.enrageAt <= t) {
                sim.enrageMs += 60000;
                const n = m.spec.enrageMs ? Math.min(10, Math.floor(sim.enrageMs / m.spec.enrageMs)) : 0;
                if (n > 0) {
                    addBuff(m, '/buff_uniques/enrage_damage', 'damage', n * 0.1, 0, Infinity, n);
                    addBuff(m, '/buff_uniques/enrage_accuracy', 'accuracy', n * 0.1, 0, Infinity, n);
                }
                sim.enrageAt += 60000;
            }
            for (let i = sim.dots.length - 1; i >= 0; i--) {
                const d = sim.dots[i];
                if (d.at > t) continue;
                const dmg = Math.floor((d.i * d.total) / d.ticks) - Math.floor(((d.i - 1) * d.total) / d.ticks);
                d.tgt.hp -= Math.min(dmg, d.tgt.hp);
                if (d.i >= d.ticks) sim.dots.splice(i, 1);
                else { d.i += 1; d.at = t + 3000; }
            }
            if (p.hp > 0 && p.actAt <= t && m.hp > 0) perform(sim, p, m, t);
            if (m.hp > 0 && m.actAt <= t && p.hp > 0) perform(sim, m, p, t);
            if (p.hp <= 0) return { win: false, end: t };
            if (m.hp <= 0) return { win: true, end: t };
        }
    }

    // ---------- restart rule for fights ----------
    const cellKey = (t, sim) => `${t / 5000}|${Math.min(19, Math.floor((sim.m.hp / sim.m.spec.maxHp) * 20))}|${Math.min(9, Math.floor((sim.p.hp / sim.p.spec.maxHp) * 10))}`;

    /** One full fight from a fresh start, remembering the states it passed through. */
    function sampleFight(fresh) {
        const sim = cloneSim(fresh);
        rollUnknownCooldowns(sim.m, null, 0);
        const path = [];
        const r = run(sim, (t, s) => { if (t > 0) path.push({ t, key: cellKey(t, s) }); });
        return { win: r.win, end: r.end, path };
    }

    /**
     * Expected seconds per win when restarting by the rule, and the set of states to restart from.
     * The states are chosen on one half of the samples (walking back from the end of the fight, so
     * that later restarts are already accounted for) and scored on the other half.
     */
    function solveE(samples, restartSeconds) {
        const build = samples.filter((_, i) => i % 2 === 0);
        const score = samples.filter((_, i) => i % 2 === 1);
        const steps = [];
        for (const f of build) {
            f.path.forEach((s, i) => {
                (steps[i] = steps[i] || new Map());
                let cell = steps[i].get(s.key);
                if (!cell) steps[i].set(s.key, (cell = []));
                cell.push(f);
            });
        }
        const policy = (E) => {
            for (const f of build) { f.cutEnd = f.end; f.cutWin = f.win; }
            const stop = new Set();
            for (let i = steps.length - 1; i >= 0; i--) {
                for (const [key, cell] of steps[i] || []) {
                    if (cell.length < 20) continue;
                    const t = cell[0].path[i].t;
                    let wins = 0;
                    let left = 0;
                    for (const f of cell) {
                        wins += f.cutWin ? 1 : 0;
                        left += (f.cutEnd - t) / 1000;
                    }
                    if (((wins + 1) / (cell.length + 2)) * E < left / cell.length) {
                        stop.add(key);
                        for (const f of cell) { f.cutEnd = t; f.cutWin = false; }
                    }
                }
            }
            return stop;
        };
        const evaluate = (stop) => {
            let time = 0;
            let wins = 0;
            for (const f of score) {
                const cut = stop && f.path.find((s) => stop.has(s.key));
                time += (cut ? cut.t : f.end) / 1000 + restartSeconds;
                wins += !cut && f.win ? 1 : 0;
            }
            return wins ? time / wins : Infinity;
        };
        const plain = evaluate(null);
        let E = plain;
        let stop = new Set();
        for (let i = 0; i < 8 && Number.isFinite(E); i++) {
            const next = policy(E);
            const value = evaluate(next);
            if (!(value < E - 0.3)) break;
            E = value;
            stop = next;
        }
        const winRate = samples.filter((f) => f.win).length / samples.length;
        return { E, plain, winRate, stop };
    }

    // ====================================================================================
    // Skilling rooms (exact)
    // ====================================================================================
    /** V[n][u]: expected (lambda x wins - seconds) with n actions and u progress units left, stopping allowed. */
    function skillValue(n, u, sr, dbl, tau, reward, canStop) {
        let prev = new Float64Array(u + 1);
        prev[0] = reward;
        for (let a = 1; a <= n; a++) {
            const cur = new Float64Array(u + 1);
            cur[0] = reward;
            for (let k = 1; k <= u; k++) {
                const v = -tau + sr * ((1 - dbl) * prev[k - 1] + dbl * prev[Math.max(0, k - 2)]) + (1 - sr) * prev[k];
                cur[k] = canStop ? Math.max(0, v) : v;
            }
            prev = cur;
        }
        return prev[u];
    }

    function skillAdvice(msg, restartSeconds) {
        if (msg.targetLevel != null) return { unsupported: 'enhancing room' };
        const per = Math.floor(msg.progressPerAction || 0);
        const target = msg.targetWorkValue || 0;
        const tau = (msg.actionTimeMs || 0) / 1000;
        if (!(per > 0 && target > 0 && tau > 0)) return { unsupported: 'no progress possible' };
        const total = Math.floor(120 / tau);
        const used = Math.min(total, msg.actionCounter || 0);
        const need = Math.ceil(target / per);
        const left = Math.max(0, Math.ceil((target - (msg.currentWorkValue || 0)) / per));
        const sr = Math.min(1, Math.max(0, msg.successRate || 0));
        const dbl = Math.min(1, Math.max(0, msg.doubleProgressChance || 0));
        const p = skillValue(total - used, left, sr, dbl, 0, 1, false);
        if (skillValue(total, need, sr, dbl, 0, 1, false) <= 0) return { p: 0, unwinnable: true };
        // Find lambda = E + restart time: a fresh room is then worth exactly the restart time.
        let lo = 0;
        let hi = 1;
        while (skillValue(total, need, sr, dbl, tau, hi, true) < restartSeconds && hi < 1e12) hi *= 2;
        for (let i = 0; i < 60; i++) {
            const mid = (lo + hi) / 2;
            if (skillValue(total, need, sr, dbl, tau, mid, true) < restartSeconds) lo = mid;
            else hi = mid;
        }
        const E = hi - restartSeconds;
        const restart = left > 0 && used > 0 && skillValue(total - used, left, sr, dbl, tau, hi, true) <= 1e-9;
        return { p, E, restart, timeLeft: (total - used) * tau };
    }

    const Engine = { buildAbility, buildSpec, newUnit, newSim, cloneSim, run, schedule, rollUnknownCooldowns, sampleFight, solveE, skillAdvice, addBuff, applyBuffs, stacking };

    // ====================================================================================
    // Live state from the game's messages
    // ====================================================================================
    const S = {
        data: null,
        now: () => Date.now(),
        triggers: {},
        loadouts: {},
        setting: {},
        characterId: null,
        fight: null,
        eCache: new Map(),
        job: 0,
        enabled: false, // the checkbox: nothing is calculated while off
        skill: null,
    };

    function gameData() {
        if (S.data) return S.data;
        try {
            const d = W.localStorageUtil && W.localStorageUtil.getInitClientData();
            if (d && d.abilityDetailMap) S.data = d;
        } catch (e) { /* not ready yet */ }
        return S.data;
    }

    let zoneMonsters = null;
    /** Labyrinth monsters are the ones that never spawn in a normal combat zone. */
    function isLabMonster(data, hrid) {
        if (!zoneMonsters) {
            zoneMonsters = new Set();
            const walk = (o) => {
                if (!o || typeof o !== 'object') return;
                if (o.combatMonsterHrid) zoneMonsters.add(o.combatMonsterHrid);
                for (const v of Object.values(o)) walk(v);
            };
            for (const a of Object.values(data.actionDetailMap || {})) walk(a.combatZoneInfo);
        }
        return !zoneMonsters.has(hrid) && !tail(hrid).startsWith('trial_');
    }

    /** Which triggers the fight uses: the room's labyrinth loadout if it has them, else your current ones. */
    function triggersFor(monsterHrid) {
        const pascal = tail(monsterHrid).split('_').map((x) => x.charAt(0).toUpperCase() + x.slice(1)).join('');
        const id = Number(S.setting['labyrinthLoadout' + pascal]) || 0;
        const loadout = id && S.loadouts[id];
        const map = loadout && loadout.abilityCombatTriggersMap;
        if (map && Object.keys(map).length) return { map, source: `loadout "${loadout.name || id}"` };
        return { map: S.triggers, source: 'current triggers' };
    }

    const prepared = (isAuto, hrid) => (isAuto || !hrid ? null : hrid);

    function startFight(msg) {
        const data = gameData();
        S.fight = null;
        S.skill = null;
        S.job += 1;
        if (!data || !msg.players || !msg.monsters) return;
        if (msg.players.length !== 1 || msg.monsters.length !== 1) return;
        const P = msg.players[0];
        const M = msg.monsters[0];
        const monsterHrid = M.hrid;
        if (!monsterHrid || !isLabMonster(data, monsterHrid)) return;

        const trig = triggersFor(monsterHrid);
        const abilities = (unit, map) => (unit.combatAbilities || []).filter(Boolean)
            .map((a) => buildAbility(data, a.abilityHrid, a.level || 1, map && map[a.abilityHrid]));
        const ps = buildSpec(true, P.combatDetails, P.combatBuffMap, abilities(P, trig.map));
        const ms = buildSpec(false, M.combatDetails, M.combatBuffMap, abilities(M, null));
        const info = data.combatMonsterDetailMap[monsterHrid] || {};
        ms.enrageMs = (info.enrageTime || 0) / 1e6;

        const fresh = newSim(newUnit(ps), newUnit(ms));
        const sim = cloneSim(fresh);
        const side = (unit, raw) => {
            const hrid = prepared(raw.isPreparingAutoAttack, raw.preparingAbilityHrid);
            const slot = hrid ? unit.spec.abilities.findIndex((a) => a.hrid === hrid) : -1;
            const ms0 = (raw.attackOrCastInterval || 0) / 1e6;
            if (ms0 > 0) {
                unit.act = slot;
                unit.actAt = ms0;
            }
            unit.hp = raw.currentHitpoints != null ? raw.currentHitpoints : unit.spec.maxHp;
            return { atk: raw.attackAttemptCounter, dmg: raw.damageSplatCounter, prep: hrid, hp: unit.hp };
        };
        S.fight = {
            monsterHrid,
            name: M.name || info.name || tail(monsterHrid),
            t0: S.now(),
            seenAt: S.now(),
            battleId: msg.battleId,
            fresh,
            sim,
            seen: { p: side(sim.p, P), m: side(sim.m, M) },
            monsterKnown: sim.m.spec.abilities.map(() => false),
            over: false,
            estimate: null,
            triggerSource: trig.source,
            unsupported: ms.abilities.concat(ps.abilities).filter((a) => a.unsupported).map((a) => tail(a.hrid)),
            E: null,
        };
        S.fight.key = JSON.stringify([monsterHrid, ms.maxHp, ps.maxHp, ps.styles, ps.abilities.map((a) => [a.hrid, a.triggers])]);
        render();
        if (S.enabled) computeE(S.fight, S.job);
    }

    /** Apply one battle_updated to the tracked state. */
    function updateFight(msg) {
        const F = S.fight;
        if (!F || F.over || msg.battleId !== F.battleId) return;
        F.seenAt = S.now();
        const sim = F.sim;
        const t = S.now() - F.t0;
        sim.t = t;
        expire(sim.p, t);
        expire(sim.m, t);
        const entries = { p: msg.pMap && msg.pMap[0], m: msg.mMap && msg.mMap[0] };
        const other = { p: 'm', m: 'p' };
        const change = {};
        for (const k of ['p', 'm']) {
            const d = entries[k];
            if (!d) continue;
            const seen = F.seen[k];
            change[k] = {
                acted: seen.atk != null && d.atkCounter > seen.atk,
                cast: seen.prep,
                lost: Math.max(0, seen.hp - d.cHP),
                splat: seen.dmg != null && d.dmgCounter !== seen.dmg,
            };
        }
        for (const k of ['p', 'm']) {
            const c = change[k];
            if (!c || !c.acted) continue;
            const src = sim[k];
            const tgt = sim[other[k]];
            const taken_ = change[other[k]];
            const damage = taken_ && taken_.splat ? taken_.lost : 0;
            const hit = damage > 0;
            const slot = c.cast ? src.spec.abilities.findIndex((a) => a.hrid === c.cast) : -1;
            if (slot < 0) {
                stacking(src, tgt, hit, t, true);
                continue;
            }
            const a = src.spec.abilities[slot];
            const haste = src.spec.stats.abilityHaste || 0;
            src.ready[slot] = t + (haste > 0 ? (a.cd * 100) / (100 + haste) : a.cd);
            if (k === 'm') F.monsterKnown[slot] = true;
            for (const e of a.fx) {
                if (e.kind === 'buff') applyBuffs(src, src, e.buffs, t);
                if (e.kind !== 'damage') continue;
                if (hit) {
                    applyBuffs(src, tgt, e.buffs, t);
                    if (e.dotRatio > 0) sim.dots.push({ tgt, total: damage * e.dotRatio, ticks: e.dotMs / 3000, i: 1, at: t + 3000 });
                }
                stacking(src, tgt, hit, t, false);
            }
        }
        for (const k of ['p', 'm']) {
            const d = entries[k];
            if (!d) continue;
            const u = sim[k];
            const seen = F.seen[k];
            const prep = prepared(d.isAutoAtk, d.abilityHrid);
            const slot = prep ? u.spec.abilities.findIndex((a) => a.hrid === prep) : -1;
            if ((change[k].acted || prep !== seen.prep) && d.int > 0) {
                u.act = slot;
                u.actAt = t + d.int / 1e6;
                if (k === 'm' && slot >= 0) {
                    F.monsterKnown[slot] = true;
                    u.ready[slot] = t;
                }
            }
            // status flags are only sent while active; their length is predicted
            for (const [flag, field, fallback] of [['isStunned', 'stunUntil', 'stunMs'], ['isBlinded', 'blindUntil', 'blindMs'], ['isSilenced', 'silenceUntil', 'silenceMs']]) {
                if (d[flag]) {
                    if (u[field] === Infinity) {
                        let ms = 2000;
                        const c = change[other[k]];
                        const a = c && sim[other[k]].spec.abilities.find((x) => x.hrid === c.cast);
                        if (a) for (const e of a.fx) if (e[fallback] > 0) ms = e[fallback];
                        u[field] = t + ms;
                        if (flag === 'isStunned') { u.act = null; u.actAt = Infinity; }
                    }
                } else u[field] = Infinity;
            }
            u.hp = d.cHP;
            seen.atk = d.atkCounter;
            seen.dmg = d.dmgCounter;
            seen.prep = prep;
            seen.hp = d.cHP;
        }
        sim.regenAt = (Math.floor(t / 10000) + 1) * 10000;
        sim.enrageAt = (Math.floor(t / 60000) + 1) * 60000;
        sim.enrageMs = sim.enrageAt - 60000;
        if (sim.p.hp <= 0 || sim.m.hp <= 0) {
            F.over = true;
            S.job += 1;
            render();
            return;
        }
        refresh();
    }

    // ---------- background work ----------
    /** Run `step` repeatedly in short slices so the page stays responsive. */
    function chunked(job, step, done) {
        const slice = () => {
            if (job !== S.job) return;
            const until = performance.now() + CFG.SLICE_MS;
            let more = true;
            while (more && performance.now() < until) more = step();
            if (more) setTimeout(slice, 0);
            else done();
        };
        slice();
    }

    /** E is computed once per room, before the live estimates start. */
    function computeE(F, job) {
        const cached = S.eCache.get(F.key);
        if (cached) {
            F.E = cached;
            refresh();
            return;
        }
        const samples = [];
        chunked(job, () => {
            samples.push(sampleFight(F.fresh));
            return samples.length < CFG.E_SIMS;
        }, () => {
            F.E = solveE(samples, CFG.RESTART_SECONDS);
            S.eCache.set(F.key, F.E);
            refresh();
        });
    }

    let busy = false;
    let again = false;
    function refresh() {
        const F = S.fight;
        if (!S.enabled || !F || F.over || !F.E) return;
        if (busy) { again = true; return; }
        busy = true;
        const job = S.job;
        const t = Math.max(S.now() - F.t0, F.sim.t);
        const start = cloneSim(F.sim);
        start.t = t;
        const known = F.monsterKnown.slice();
        const began = performance.now();
        let n = 0;
        let wins = 0;
        let left = 0;
        // the same fights, ended where the rule would restart them
        let ruleWins = 0;
        let ruleLeft = 0;
        const finish = () => {
            busy = false;
            const p = wins / n;
            const remaining = left / n / 1000;
            const value = ruleWins / n;
            const bar = ruleLeft / n / 1000 / F.E.E;
            const margin = Math.sqrt((value * (1 - value)) / n) + 1 / n;
            const restart = t >= CFG.QUIET_MS && value + margin < bar;
            F.estimate = { p, value, n, remaining, bar, restart, timeLeft: Math.max(0, (CFG.ROOM_MS - t) / 1000) };
            render();
            if (again) { again = false; refresh(); }
        };
        const slice = () => {
            if (job !== S.job) { busy = false; again = false; refresh(); return; }
            const until = performance.now() + CFG.SLICE_MS;
            while (n < CFG.LIVE_SIMS && performance.now() < until) {
                const sim = cloneSim(start);
                rollUnknownCooldowns(sim.m, known, t);
                let cut = 0;
                const r = run(sim, (at, state) => { if (!cut && at > t && F.E.stop.has(cellKey(at, state))) cut = at; });
                n += 1;
                wins += r.win ? 1 : 0;
                left += r.end - t;
                ruleWins += !cut && r.win ? 1 : 0;
                ruleLeft += (cut || r.end) - t;
            }
            if (n < CFG.LIVE_SIMS && performance.now() - began < CFG.LIVE_BUDGET_MS) setTimeout(slice, 0);
            else finish();
        };
        slice();
    }

    // ====================================================================================
    // Panel
    // ====================================================================================
    let panel = null;
    const pct = (x) => `${x < 0.1 ? (x * 100).toFixed(1) : Math.round(x * 100)}%`;
    const clock = (sec) => (Number.isFinite(sec) ? `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}` : '-');

    const POSITION_KEY = 'mwiLabWatchPosition';
    const ENABLED_KEY = 'mwiLabWatchEnabled';
    let label = null;

    function setEnabled(on) {
        S.enabled = on;
        try { W.localStorage.setItem(ENABLED_KEY, on ? '1' : '0'); } catch (e) { /* storage full or blocked */ }
        S.job += 1; // stops any running calculation
        const F = S.fight;
        if (F) F.estimate = null;
        if (!F && S.skill) return showSkill();
        if (!on) return render();
        if (F) {
            render();
            if (!F.over) computeE(F, S.job);
        } else show(['Lab watch on'], false);
    }

    /** Keep the whole box on screen and move it there. */
    function place(x, y) {
        const left = Math.min(Math.max(0, x), Math.max(0, W.innerWidth - panel.offsetWidth));
        const top = Math.min(Math.max(0, y), Math.max(0, W.innerHeight - panel.offsetHeight));
        Object.assign(panel.style, { left: `${left}px`, top: `${top}px`, bottom: 'auto' });
        return { left, top };
    }

    function makeDraggable() {
        let grab = null;
        let last = null;
        panel.addEventListener('pointerdown', (ev) => {
            if (ev.button !== 0 || ev.target.tagName === 'INPUT') return;
            const box = panel.getBoundingClientRect();
            grab = { dx: ev.clientX - box.left, dy: ev.clientY - box.top };
            panel.setPointerCapture(ev.pointerId);
            ev.preventDefault();
        });
        panel.addEventListener('pointermove', (ev) => {
            if (grab) last = place(ev.clientX - grab.dx, ev.clientY - grab.dy);
        });
        const drop = () => {
            grab = null;
            if (!last) return;
            try { W.localStorage.setItem(POSITION_KEY, JSON.stringify(last)); } catch (e) { /* storage full or blocked */ }
        };
        panel.addEventListener('pointerup', drop);
        panel.addEventListener('pointercancel', drop);
    }

    /** A lab fight is running: begun, not decided, not timed out and still sending updates. */
    function inFight() {
        const F = S.fight;
        const now = S.now();
        return !!F && !F.over && now - F.seenAt < CFG.SILENT_MS && now - F.t0 <= CFG.ROOM_MS + 1000;
    }

    /** A skilling room is running: not cleared, time left, and its last update is about one action old. */
    function inSkillRoom() {
        if (!S.skill) return false;
        const m = S.skill.msg;
        const action = m.actionTimeMs || 10000;
        const cleared = m.targetLevel != null ? m.currentEnhLevel >= m.targetLevel : m.currentWorkValue >= m.targetWorkValue;
        return !cleared && (m.actionCounter || 0) + 1 <= Math.floor(CFG.ROOM_MS / action) && S.now() - S.skill.seenAt < action + 5000;
    }

    function updateVisibility() {
        if (panel) panel.style.display = inFight() || inSkillRoom() ? 'flex' : 'none';
    }

    function showSkill() {
        if (S.enabled) renderSkill(skillAdvice(S.skill.msg, CFG.RESTART_SECONDS));
        else show(['Lab watch off'], false);
    }

    /** One line in the box; the rest is in the tooltip. */
    function show(lines, alert) {
        if (typeof document === 'undefined' || !document.body) return;
        if (!panel) {
            panel = document.createElement('div');
            panel.id = 'mwi-lab-watch';
            panel.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:100000;padding:8px 12px;border-radius:8px;'
                + 'box-sizing:border-box;min-width:22em;display:flex;align-items:center;gap:8px;font:13px/1.45 system-ui,sans-serif;'
                + 'font-variant-numeric:tabular-nums;color:#eee;background:#1d2233ee;border:2px solid #44507a;'
                + 'white-space:pre;cursor:move;user-select:none;touch-action:none';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = S.enabled;
            box.title = 'Calculate win chance';
            box.style.cssText = 'margin:0;width:14px;height:14px;cursor:pointer';
            box.addEventListener('change', () => setEnabled(box.checked));
            label = document.createElement('span');
            label.style.cssText = 'flex:1;text-align:center';
            panel.append(box, label);
            document.body.appendChild(panel);
            makeDraggable();
            try {
                const saved = JSON.parse(W.localStorage.getItem(POSITION_KEY));
                if (saved) place(saved.left, saved.top);
            } catch (e) { /* no saved position */ }
        }
        label.textContent = lines[0];
        label.title = lines.slice(1).join('\n');
        panel.style.borderColor = alert ? '#ff4d4d' : '#44507a';
        panel.style.background = alert ? '#5a1414f2' : '#1d2233ee';
        updateVisibility();
    }

    function render() {
        if (!S.enabled) return show(['Lab watch off'], false);
        const F = S.fight;
        if (!F) return;
        const e = F.estimate;
        const lines = [];
        let alert = false;
        if (F.over) {
            lines.push(F.sim.m.hp <= 0 ? `${F.name}: won` : `${F.name}: lost`);
        } else if (!F.E || !e) {
            lines.push(`${F.name}: calculating…`);
        } else {
            alert = e.restart;
            lines.push(e.restart ? `RESTART  ${F.name}: win ${pct(e.p)}` : `${F.name}: win ${pct(e.p)}`);
            lines.push(`${clock(e.timeLeft)} left`);
        }
        if (F.E) lines.push(`fresh fight ${pct(F.E.winRate)} · per win ${clock(F.E.E)} (no restarts ${clock(F.E.plain)})`);
        lines.push(`triggers: ${F.triggerSource}`);
        if (F.unsupported.length) lines.push(`not modelled: ${F.unsupported.join(', ')}`);
        if (F.unsupported.length) lines[0] = `⚠ ${lines[0]}`;
        show(lines, alert);
    }

    function renderSkill(a) {
        if (a.unsupported) return show([`Skilling room: ${a.unsupported}`], false);
        if (a.unwinnable) return show(['RESTART  this room cannot be cleared'], true);
        show([
            `${a.restart ? 'RESTART  ' : ''}Skilling room: win ${pct(a.p)}`,
            `${clock(a.timeLeft)} left · per win ${clock(a.E)}`,
        ], a.restart);
    }

    // ====================================================================================
    // Messages (read only)
    // ====================================================================================
    function onMessage(m) {
        switch (m.type) {
            case 'init_client_data':
                if (m.abilityDetailMap) { S.data = m; zoneMonsters = null; }
                break;
            case 'init_character_data':
                S.characterId = m.character && m.character.id;
                S.triggers = { ...(m.abilityCombatTriggersMap || {}) };
                S.loadouts = m.characterLoadoutMap || {};
                S.setting = m.characterSetting || {};
                break;
            case 'all_combat_triggers_updated':
                if (m.abilityCombatTriggersMap) S.triggers = { ...m.abilityCombatTriggersMap };
                break;
            case 'combat_triggers_updated':
                if (m.abilityHrid) S.triggers[m.abilityHrid] = m.combatTriggers;
                break;
            case 'loadouts_updated':
                S.loadouts = m.characterLoadoutMap || S.loadouts;
                break;
            case 'setting_updated':
                S.setting = m.characterSetting || S.setting;
                break;
            case 'new_battle':
                startFight(m);
                updateVisibility();
                break;
            case 'battle_updated':
                updateFight(m);
                break;
            case 'labyrinth_room_progress':
                S.fight = null;
                S.job += 1;
                S.skill = { msg: m, seenAt: S.now() };
                showSkill();
                break;
            default:
        }
    }

    const WANTED = /"type":"(init_client_data|init_character_data|all_combat_triggers_updated|combat_triggers_updated|loadouts_updated|setting_updated|new_battle|battle_updated|labyrinth_room_progress)"/;
    function onRaw(raw) {
        if (typeof raw !== 'string' || !WANTED.test(raw.slice(0, 200))) return;
        try {
            onMessage(JSON.parse(raw));
        } catch (e) {
            console.error('[lab-watch]', e);
        }
    }

    function hook() {
        const proto = W.MessageEvent && W.MessageEvent.prototype;
        const desc = proto && Object.getOwnPropertyDescriptor(proto, 'data');
        if (!desc || !desc.get) return;
        const handled = new WeakSet();
        Object.defineProperty(proto, 'data', {
            ...desc,
            get() {
                const value = desc.get.call(this);
                if (this.currentTarget instanceof W.WebSocket && !handled.has(this)) {
                    handled.add(this);
                    onRaw(value);
                }
                return value;
            },
        });
    }

    if (W.__MWI_LAB_TEST__) {
        W.__mwiLab = { Engine, S, CFG, onMessage, refresh };
    } else {
        try { S.enabled = W.localStorage.getItem(ENABLED_KEY) === '1'; } catch (e) { /* stays off */ }
        hook();
        setInterval(() => { updateVisibility(); refresh(); }, CFG.REFRESH_MS);
    }
})();

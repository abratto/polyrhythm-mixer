/**
 * share.js — State serialization, URL sharing, and versioned migration.
 *
 * Encodes the current app state into a compact Base64 URL parameter so users
 * can share their configurations. Supports versioned payloads with automatic
 * migration from older formats, and fails silently on invalid data.
 *
 * Payload structure (v12):
 *   { v: 12, m: { A, B, masterPhrase, ... }, p: { m: [], gl: [voiceLane...] }, c: { driver, ... } }
 *
 * v10 retired the fixed Master lane: every sequenced voice is a grouping-lane
 * entry in `p.gl` (linked 'P' for the pulse-grid voice, 'A'/'B' for meters,
 * null for user voices). Old `p.m` master voices migrate into a linked P lane.
 * v11 stores voice `pd` (subdivision counts) and `sm` (sub-hit bitmasks) per
 * phrase cell (`groupCount * cycles` entries), so each phrase cycle keeps its
 * own subdivision pattern. v12 adds optional sparse `ft` triples
 * `[cellIndex, slot, offset]` for recorded micro-timing offsets (fractions of a
 * cell). Older payloads load with zero offsets.
 * Migration: v0-v11 payloads are automatically converted to v12 on load.
 * Future versions (v > current) are rejected.
 */

import { lcm } from './math.js';
import { serializeGroupingLanes, restoreGroupingLanes } from './grouping-lanes.js';
import {
    clampPulseDivision, clampSubMask, voicePulseDivision, ensureVoicePulseDetail,
    resetVoicePulseDetail, clampFeelOffset, restoreFeelOffsets
} from './pulse-detail.js';

const SHARE_VERSION = 12;

// Meter values accepted on restore. Keep in sync with the #rhythmA / #rhythmB
// option lists in index.html so shared/saved rhythms don't silently downgrade
// (e.g. 24 would otherwise clamp to 18 and leave the select blank).
const MIN_METER = 2;
const MAX_METER = 24;

/** Converts a Uint8Array to a binary string using chunked spread to avoid argument count limits. */
function bytesToBinary(bytes) {
    const chunkSize = 0x8000;
    let binary = '';

    for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode(...chunk);
    }

    return binary;
}

/** Converts a binary string to a Uint8Array. */
function binaryToBytes(binary) {
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

/** Encodes a Uint8Array to a Base64URL string. */
function base64UrlEncodeBytes(bytes) {
    return btoa(bytesToBinary(bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

/** Decodes a Base64URL string to a Uint8Array. */
function base64UrlDecodeToBytes(encoded) {
    const base64 = encoded
        .replace(/-/g, '+')
        .replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    return binaryToBytes(binary);
}

/** Compresses a Uint8Array using DEFLATE via the Compression Streams API. */
async function deflateBytes(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Decompresses a DEFLATE-compressed Uint8Array. */
async function inflateBytes(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Checks if CompressionStream/DecompressionStream APIs are available. */
function supportsCompressionStreams() {
    return typeof CompressionStream !== 'undefined' &&
           typeof DecompressionStream !== 'undefined';
}

/** Clamps a value to an integer range, returning null for invalid input. */
function clampInteger(value, min, max) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const int = Math.round(value);
    return Math.min(max, Math.max(min, int));
}

/** Returns the indices of all true values in a boolean array. */
function selectedIndexes(values) {
    const indexes = [];
    values.forEach((on, i) => {
        if (on) indexes.push(i);
    });
    return indexes;
}

/** Sets a boolean array to false, then marks the given indexes as true. */
function applySelectedIndexes(target, indexes) {
    if (!Array.isArray(target)) return;
    if (!Array.isArray(indexes)) return;
    target.fill(false);
    indexes.forEach((index) => {
        if (Number.isInteger(index) && index >= 0 && index < target.length) {
            target[index] = true;
        }
    });
}

/**
 * Encodes a payload object into a URL-safe Base64 string.
 * For v3+: JSON → UTF-8 bytes → DEFLATE compress → Base64URL with z: prefix.
 * For v2 and below: JSON → UTF-8 bytes → Base64URL (legacy format).
 */
async function encodePayload(payload) {
    const json = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(json);

    // v3+ payloads are compressed with a z: prefix
    if (payload.v >= SHARE_VERSION && supportsCompressionStreams()) {
        const compressed = await deflateBytes(bytes);
        return 'z:' + base64UrlEncodeBytes(compressed);
    }

    // Legacy v2 and below: uncompressed
    return base64UrlEncodeBytes(bytes);
}

/**
 * Decodes a URL-safe Base64 string back into a parsed JSON object.
 * Detects z: prefix for compressed (v3+) payloads and decompresses them.
 * Falls back to legacy uncompressed decoding for older payloads.
 */
async function decodePayload(encoded) {
    let bytes;

    if (encoded.startsWith('z:')) {
          // Compressed payload: strip prefix, decode base64URL, then decompress
        bytes = base64UrlDecodeToBytes(encoded.slice(2));
        bytes = await inflateBytes(bytes);
    } else {
          // Legacy uncompressed payload
        bytes = base64UrlDecodeToBytes(encoded);
    }

    const json = new TextDecoder().decode(bytes);
    return JSON.parse(json);
}

/** Serializes a single voice's pattern and channel state using compact field names. */
function serializeVoice(voice, channel) {
    const serialized = {
        s: selectedIndexes(voice.selected),
        i: channel?.sound || null,
        v: channel?.volume ?? 0.5,
        u: channel?.muted ? 1 : 0,
        o: channel?.soloed ? 1 : 0
    };

    if (voice.nudgeOffset) serialized.n = voice.nudgeOffset;
    if (Array.isArray(voice.pulseDivisions) && voice.pulseDivisions.some(d => clampPulseDivision(d) > 1)) {
        serialized.pd = voice.pulseDivisions.map(clampPulseDivision);
    }
    if (Array.isArray(voice.subMask) && voice.subMask.some(mask => (Number(mask) | 0) !== 0)) {
        serialized.sm = voice.subMask.map(mask => Number(mask) | 0);
    }
    if (Array.isArray(voice.feelOffsets)) {
        const feel = [];
        voice.feelOffsets.forEach((entry, cellIndex) => {
            if (!entry || typeof entry !== 'object') return;
            for (const key of Object.keys(entry)) {
                const slot = Number(key);
                const offset = clampFeelOffset(entry[key]);
                if (!Number.isInteger(slot) || slot < 0 || !offset) continue;
                feel.push([cellIndex, slot, offset]);
            }
        });
        if (feel.length) serialized.ft = feel;
    }

    return serialized;
}

/**
 * Serializes the current app state into a shareable payload object.
 * Includes meter settings, phrase patterns, lane patterns, and channel audio settings.
 */
function serializeState({ state, ui, lanes, channels }) {
    return {
        v: SHARE_VERSION,
        m: {
            A: state.A,
            B: state.B,
            masterPhrase: state.masterPhraseCycles,
            phaseA: 0,
            phaseB: 0,
            tempo: state.tempo,
            masterVolume: Number.parseInt(ui.masterVolumeSlider.value, 10)
        },
        p: {
            m: lanes.master.voices.map((v, i) => serializeVoice(v, channels.masterVoices[i])),
            gl: serializeGroupingLanes(serializeVoice)
        },
        c: {
            driver: {
                s: channels.driver.sound,
                v: channels.driver.volume,
                u: channels.driver.muted ? 1 : 0,
                o: channels.driver.soloed ? 1 : 0
            }
        }
    };
}

/**
 * Migrates a v0 payload (positional array) to v1 (named fields).
 * v0 format: m = [A, B, phraseA, phraseB, phaseA, phaseB, tempo]
 * v1 format: m = { A, B, phraseA, phraseB, phaseA, phaseB, tempo }
 */
function migrateV0toV1(payload) {
    const m = payload.m;
    if (!Array.isArray(m)) return payload;

    payload.m = {
        A: m[0],
        B: m[1],
        phraseA: m[2],
        phraseB: m[3],
        phaseA: m[4],
        phaseB: m[5],
        tempo: m[6]
    };
    payload.v = 1;
    return payload;
}

/**
 * Migrates a v1 payload (single arrays per lane) to v2 (multi-voice arrays).
 * v1 format: p = { m: [indexes], ap: [indexes], aw: [indexes], bp: [indexes], bw: [indexes] }
 * v2 format: p = { m: [{s: [...], instrument, volume, muted}], ap: [...], ... }
 */
function migrateV1toV2(payload) {
    const p = payload.p;
    if (!p || typeof p !== 'object') return payload;

    const legacyChannels = payload.c;
    const wrapVoice = (arr, channelIndex) => {
        const voice = { s: Array.isArray(arr) ? arr : [] };
        if (!Array.isArray(legacyChannels?.s) || !Array.isArray(legacyChannels?.v) || !Array.isArray(legacyChannels?.u)) {
            return voice;
        }

        voice.i = legacyChannels.s[channelIndex] || null;
        voice.v = legacyChannels.v[channelIndex] ?? 0.5;
        voice.u = legacyChannels.u[channelIndex] || 0;
        return voice;
    };

    // Wrap single arrays in voice objects
    const wrapSingle = (arr) => ({ s: Array.isArray(arr) ? arr : [] });

    payload.p = {
        m: [wrapVoice(p.m, 1)],
        ap: [wrapVoice(p.ap, 2)],
        aw: wrapSingle(p.aw),
        bp: [wrapVoice(p.bp, 4)],
        bw: wrapSingle(p.bw)
    };

    // Migrate channel arrays to named objects
    const c = payload.c;
    if (c && Array.isArray(c.s) && Array.isArray(c.v) && Array.isArray(c.u)) {
        // v1 channel order: driver, custom, A, Awheel, B, Bwheel
        const channelOrder = ['driver', 'custom', 'A', 'Awheel', 'B', 'Bwheel'];
        payload.c = {};
        channelOrder.forEach((name, idx) => {
            // Skip custom, A, and B — custom is removed, A/B become voice arrays in v2
            if (name === 'custom' || name === 'A' || name === 'B') return;
            const v2Name = name === 'Awheel' ? 'awheel' : name === 'Bwheel' ? 'bwheel' : name.toLowerCase();
            payload.c[v2Name] = {
                s: c.s[idx] || null,
                v: c.v[idx] ?? 0.5,
                u: c.u[idx] || 0
            };
        });
    }

    payload.v = 2;
    return payload;
}

/**
 * Migrates v3 payloads (group-level wheel indices) to v4 (tooth-level positions).
 * v3: aw.s = [0,1,2,3,4,5] — group indices for 6 active groups in 6×4
 * v4: aw.s = [0,2,4,6,8,10] — onset tooth positions (mainTeeth = 12, teethA = 2)
 */
function migrateV3toV4(payload) {
    const m = payload.m;
    if (!m) return payload;

    const mainTeeth = lcm(m.A, m.B);
    const teethA = mainTeeth / m.A;
    const teethB = mainTeeth / m.B;
    const phaseA = m.phaseA || 0;
    const phaseB = m.phaseB || 0;

    const p = payload.p;
    if (p) {
        if (p.aw && Array.isArray(p.aw.s)) {
            p.aw.s = p.aw.s.map(g => (g * teethA + phaseA) % mainTeeth);
        }
        if (p.bw && Array.isArray(p.bw.s)) {
            p.bw.s = p.bw.s.map(g => (g * teethB + phaseB) % mainTeeth);
        }
    }

    payload.v = 4;
    return payload;
}

/**
 * Migrates v4 payloads (fixed A/B phrase lanes) to v5 (dynamic grouping lanes).
 * The A and B phrase lanes become the first two grouping lanes, with group
 * counts m.A / m.B and cycle lengths m.phraseA / m.phraseB.
 */
function migrateV4toV5(payload) {
    const m = payload.m;
    if (!m) return payload;
    const p = payload.p || {};

    const mainTeeth = lcm(m.A, m.B);
    const toLane = (voices, groupCount, cycles, linked, phase) => ({
        g: groupCount,
        c: cycles || 1,
        ph: ((phase || 0) % (mainTeeth / groupCount) + (mainTeeth / groupCount)) % (mainTeeth / groupCount),
        lk: linked,
        v: Array.isArray(voices) ? voices : [{ s: [] }]
    });

    p.gl = [
        toLane(p.ap, m.A, m.phraseA, 'A', m.phaseA),
        toLane(p.bp, m.B, m.phraseB, 'B', m.phaseB)
    ];
    delete p.ap;
    delete p.bp;
    payload.p = p;

    delete m.phraseA;
    delete m.phraseB;

    payload.v = 5;
    return payload;
}

/**
 * Migrates v5 payloads (wheel lanes) to v6 (wheel lanes removed).
 * Onset-aligned hits become a separate voice so old wheel and phrase channels
 * remain independent. Off-onset hits move to an unlinked, pulse-resolution
 * grouping lane so their exact tooth timing is preserved.
 */
function migrateV5toV6(payload) {
    const m = payload.m;
    const p = payload.p;
    const c = payload.c;
    if (m && p && Array.isArray(p.gl)) {
        const mainTeeth = lcm(m.A, m.B);
        const wheels = { A: p.aw, B: p.bw };
        const wheelChannels = { A: c?.awheel, B: c?.bwheel };
        const laneFor = (lk) => p.gl.find(entry => entry && entry.lk === lk);
        const compactChannel = (stateObj) => {
            if (!stateObj || typeof stateObj !== 'object') return {};
            const voice = {};
            const sound = stateObj.s ?? stateObj.instrument;
            const volume = stateObj.v ?? stateObj.volume;
            const muted = stateObj.u ?? stateObj.muted;
            const soloed = stateObj.o ?? stateObj.soloed;
            if (sound) voice.i = sound;
            if (typeof volume === 'number') voice.v = volume;
            if (muted !== undefined) voice.u = muted ? 1 : 0;
            if (soloed !== undefined) voice.o = soloed ? 1 : 0;
            return voice;
        };
        const wheelVoice = (steps, channelState) => ({
            s: [...new Set(steps)].sort((a, b) => a - b),
            ...compactChannel(channelState)
        });

        ['A', 'B'].forEach(lk => {
            const wheel = wheels[lk];
            const wheelSel = Array.isArray(wheel?.s) ? wheel.s : [];
            if (!wheelSel.length) return;

            const lane = laneFor(lk);
            const teeth = mainTeeth / m[lk];
            const groupCount = m[lk];
            const phase = Number.isInteger(lane?.ph) ? lane.ph : 0;
            const onsetSteps = [];
            const offOnsetTeeth = [];

            wheelSel.forEach(rawTooth => {
                if (!Number.isInteger(rawTooth)) return;
                const tooth = ((rawTooth % mainTeeth) + mainTeeth) % mainTeeth;
                const relative = ((tooth - phase) % mainTeeth + mainTeeth) % mainTeeth;
                if (lane && relative % teeth === 0 && relative / teeth < groupCount) {
                    onsetSteps.push(relative / teeth);
                } else {
                    offOnsetTeeth.push(tooth);
                }
            });

            const channelState = wheelChannels[lk];
            if (onsetSteps.length) {
                if (!Array.isArray(lane.v)) lane.v = [];
                lane.v.push(wheelVoice(onsetSteps, channelState));
            }
            if (offOnsetTeeth.length) {
                p.gl.push({
                    g: mainTeeth,
                    c: 1,
                    ph: 0,
                    lk: null,
                    v: [wheelVoice(offOnsetTeeth, channelState)]
                });
            }
        });
    }

    if (p) { delete p.aw; delete p.bw; }
    if (c) { delete c.awheel; delete c.bwheel; }
    payload.v = 6;
    return payload;
}

/** v6 → v7: pulse detail fields (`p.pd`, voice `sm`) are optional; older
 * payloads simply have no subdivisions and load with undivided pulses. */
function migrateV6toV7(payload) {
    payload.v = 7;
    return payload;
}

/** v7 → v8: pulse detail moved from one shared `p.pd` grid to per-voice `pd`
 * arrays. A v7 payload's shared grid applies to every master voice it had. */
function migrateV7toV8(payload) {
    const p = payload.p;
    if (p && typeof p === 'object') {
        const shared = Array.isArray(p.pd) ? p.pd : null;
        if (Array.isArray(p.m)) {
            p.m.forEach(voice => {
                if (!voice || typeof voice !== 'object') return;
                if (!Array.isArray(voice.pd) && shared) voice.pd = shared.slice();
            });
        }
        delete p.pd;
    }
    payload.v = 8;
    return payload;
}

/** v8 → v9: grouping-lane voices gain optional per-group-cell `pd` / `sm`
 * fields; their absence means atomic cells, so no payload rewriting is needed. */
function migrateV8toV9(payload) {
    payload.v = 9;
    return payload;
}

/** v9 → v10: the fixed Master lane (`p.m` + `m.masterPhrase`) becomes a linked
 * pulse-grid voice lane (`g = LCM(A,B)`, `lk = 'P'`) in `p.gl`. */
function migrateV9toV10(payload) {
    const p = payload.p;
    const m = payload.m;
    if (p && typeof p === 'object') {
        const masterVoices = Array.isArray(p.m) ? p.m : [];
        if (masterVoices.length) {
            if (!Array.isArray(p.gl)) p.gl = [];
            const frame = lcm(m?.A || 1, m?.B || 1);
            const masterCycles = clampInteger(m?.masterPhrase, 1, 8) ?? 1;
            p.gl.unshift({
                g: frame,
                c: masterCycles,
                ph: 0,
                lk: 'P',
                v: masterVoices
            });
        }
        p.m = [];
    }
    if (m && typeof m === 'object') m.masterPhrase = 1;
    payload.v = 10;
    return payload;
}

/** Repeats a v10 per-cycle cell-detail array across a phrase's cycles so v11
 * stores one subdivision/sub-hit entry per phrase cell. */
function repeatPhraseDetail(values, cellsPerCycle, cycles, fallback) {
    if (!Array.isArray(values)) return values;
    const cells = Math.max(0, Math.floor(cellsPerCycle || 0));
    const count = Math.max(1, Math.floor(cycles || 1));
    if (!cells) return values;
    const out = new Array(cells * count);
    for (let cycle = 0; cycle < count; cycle++) {
        for (let cell = 0; cell < cells; cell++) {
            const value = values[cell];
            out[cycle * cells + cell] = value === undefined || value === null ? fallback : value;
        }
    }
    return out;
}

/** v10 → v11: subdivision detail becomes per phrase cell instead of per cell
 * shared across every cycle of the phrase. */
function migrateV10toV11(payload) {
    const p = payload.p;
    const m = payload.m;
    if (p && typeof p === 'object') {
        if (Array.isArray(p.gl)) {
            p.gl.forEach(entry => {
                if (!entry || typeof entry !== 'object') return;
                const cells = Number.isInteger(entry.g) ? entry.g : 0;
                const cycles = clampInteger(entry.c, 1, 8) ?? 1;
                if (!cells || !Array.isArray(entry.v)) return;
                entry.v.forEach(vd => {
                    if (!vd || typeof vd !== 'object') return;
                    if (Array.isArray(vd.pd)) vd.pd = repeatPhraseDetail(vd.pd, cells, cycles, 1);
                    if (Array.isArray(vd.sm)) vd.sm = repeatPhraseDetail(vd.sm, cells, cycles, 0);
                });
            });
        }
        if (Array.isArray(p.m) && p.m.length) {
            const frame = lcm(m?.A || 1, m?.B || 1);
            const cycles = clampInteger(m?.masterPhrase, 1, 8) ?? 1;
            p.m.forEach(vd => {
                if (!vd || typeof vd !== 'object') return;
                if (Array.isArray(vd.pd)) vd.pd = repeatPhraseDetail(vd.pd, frame, cycles, 1);
                if (Array.isArray(vd.sm)) vd.sm = repeatPhraseDetail(vd.sm, frame, cycles, 0);
            });
        }
    }
    payload.v = 11;
    return payload;
}

/** v11 → v12: optional voice micro-timing offsets (`ft`); no data rewrite needed. */
function migrateV11toV12(payload) {
    payload.v = 12;
    return payload;
}

/**
 * Runs the appropriate migration functions based on the payload version.
 * Throws if the payload is invalid or from a future (unsupported) version.
 */
export function migratePayload(payload) {
    if (!payload || typeof payload !== 'object') {
        throw new Error('Invalid share payload');
    }

    // Unversioned payloads are assumed to be v0
    if (!payload.v) {
        payload = migrateV0toV1(payload);
    }

    // v0 or v1 → v2
    if (payload.v === 1) {
        payload = migrateV1toV2(payload);
    }

    // v2 or v3 → v4 (group-level → tooth-level wheel indices)
    if (payload.v >= 2 && payload.v <= 3) {
        payload = migrateV3toV4(payload);
    }

    // v4 → v5 (fixed A/B phrase lanes → dynamic grouping lanes)
    if (payload.v === 4) {
        payload = migrateV4toV5(payload);
    }

    // v5 → v6 (wheel lanes removed; patterns fold into the linked grouping lanes)
    if (payload.v === 5) {
        payload = migrateV5toV6(payload);
    }

    // v6 → v7 (optional master pulse subdivisions and sub-hit masks)
    if (payload.v === 6) {
        payload = migrateV6toV7(payload);
    }

    // v7 → v8 (shared pulse grid → per-voice pulse detail)
    if (payload.v === 7) {
        payload = migrateV7toV8(payload);
    }

    // v8 → v9 (grouping-lane cell detail fields are optional additions)
    if (payload.v === 8) {
        payload = migrateV8toV9(payload);
    }

    // v9 → v10 (fixed Master lane becomes a linked pulse-grid voice lane)
    if (payload.v === 9) {
        payload = migrateV9toV10(payload);
    }

    // v10 → v11 (per-cell detail becomes per phrase cell)
    if (payload.v === 10) {
        payload = migrateV10toV11(payload);
    }

    // v11 → v12 (optional human-feel micro-timing offsets)
    if (payload.v === 11) {
        payload = migrateV11toV12(payload);
    }

    // Reject payloads from future versions
    if (payload.v > SHARE_VERSION) {
        throw new Error(`Share payload version ${payload.v} is newer than supported version ${SHARE_VERSION}`);
    }

    return payload;
}

/** Applies channel state (instrument, volume, mute, solo) from a compact or legacy payload. */
export function applyChannelState(channel, stateObj, soundKey = 's') {
    if (!channel || !stateObj) return;

    const sound = stateObj[soundKey] ?? stateObj.instrument;
    const volume = stateObj.v ?? stateObj.volume;
    const muted = stateObj.u ?? stateObj.muted;

    if (sound && channel.soundEl) {
        const hasSoundOption = Array.from(channel.soundEl.options).some(opt => opt.value === sound);
        if (hasSoundOption) {
            channel.soundEl.value = sound;
            channel.sound = sound;
        }
    }

    if (typeof volume === 'number' && Number.isFinite(volume)) {
        channel.volume = Math.max(0, Math.min(1, volume));
        if (channel.volEl) channel.volEl.value = String(channel.volume);
    }

    if (muted !== undefined) {
        channel.muted = !!muted;
        if (channel.muteEl) {
            channel.muteEl.classList.toggle('muted', channel.muted);
            // Compact rail buttons keep a stable label; state is shown by styling.
            const compact = channel.muteEl.closest('.compact-mix-controls');
            channel.muteEl.textContent = compact ? 'Mute' : (channel.muted ? 'Muted' : 'Mute');
        }
    }

    const soloed = stateObj.o ?? stateObj.soloed;
    if (soloed !== undefined) {
        channel.soloed = !!soloed;
        if (channel.soloEl) {
            channel.soloEl.classList.toggle('soloed', channel.soloed);
            const compact = channel.soloEl.closest('.compact-mix-controls');
            channel.soloEl.textContent = compact ? 'Solo' : (channel.soloed ? 'Soloed' : 'Solo');
        }
    }
}

/** Applies a fixed channel's state (driver, Awheel, Bwheel) using compact s/v/u format. */
function applyFixedChannelState(channel, channelState) {
    applyChannelState(channel, channelState, 's');
}

/**
 * Restores the app state from a deserialized and migrated share payload.
 * Applies meter settings, phrase patterns, lane patterns, and channel audio settings.
 */
function restoreFromPayload(payload, deps) {
    const { state, ui, lanes, channels, updateDerivedState, updateBeatSchemeSummary, updatePhaseUI, resetPatterns, buildAllLanes, resetFlashState, syncAudioStartTime, resetAudioScheduler } = deps;

    const meters = payload.m;
    if (!meters || typeof meters !== 'object') return;

    const a = clampInteger(meters.A, MIN_METER, MAX_METER);
    const b = clampInteger(meters.B, MIN_METER, MAX_METER);
    const masterPhrase = clampInteger(meters.masterPhrase, 1, 8);

    if (a !== null) state.A = a;
    if (b !== null) state.B = b;
    if (masterPhrase !== null) state.masterPhraseCycles = masterPhrase;

    ui.selectA.value = String(state.A);
    ui.selectB.value = String(state.B);
    ui.masterPhraseCycles.value = String(state.masterPhraseCycles);

    updateDerivedState(state);
    if (updateBeatSchemeSummary) updateBeatSchemeSummary();

    state.phaseA = 0;
    state.phaseB = 0;

    const tempo = clampInteger(meters.tempo, 30, 180);
    if (tempo !== null) {
        state.tempo = tempo;
        ui.tempoSlider.value = String(tempo);
        ui.tempoLabel.textContent = String(tempo);
    }

    const masterVolume = clampInteger(meters.masterVolume, 0, 100);
    if (masterVolume !== null) {
        ui.masterVolumeSlider.value = String(masterVolume);
        ui.masterVolumeLabel.textContent = String(masterVolume);
        ui.masterVolumeSlider.dispatchEvent(new Event('input', { bubbles: true }));
    }

    updatePhaseUI(state, ui);
    resetPatterns(state, lanes);

    if (payload.p && typeof payload.p === 'object') {
         // Multi-voice lanes: restore each voice
         const restoreVoiceLane = (lane, voiceData) => {
             if (!Array.isArray(voiceData)) return;
              // Clear existing voices and rebuild from payload
             lane.voices.length = 0;
             voiceData.forEach((vd) => {
                 const voice = { selected: [], pulseDivisions: [], subMask: [], buttons: [], nudgeOffset: 0, channel: null, _channelState: vd };
                 const phraseCells = Math.max(1, state.masterPhraseSteps || state.mainTeeth);
                 voice.selected = new Array(lane.count()).fill(false);
                 applySelectedIndexes(voice.selected, vd.s);
                 resetVoicePulseDetail(voice, phraseCells);
                 if (Array.isArray(vd.pd)) {
                     vd.pd.slice(0, phraseCells).forEach((value, i) => {
                         voice.pulseDivisions[i] = clampPulseDivision(value);
                     });
                 }
                 ensureVoicePulseDetail(voice, phraseCells);
                 if (Array.isArray(vd.sm)) {
                     vd.sm.slice(0, phraseCells).forEach((mask, i) => {
                         voice.subMask[i] = clampSubMask(mask, voicePulseDivision(voice, i));
                     });
                 }
                 if (Array.isArray(vd.ft)) restoreFeelOffsets(voice, phraseCells, vd.ft);
                 voice.nudgeOffset = clampInteger(vd.n, 0, Math.max(0, voice.selected.length - 1)) ?? 0;
                 lane.voices.push(voice);
             });
         };

         restoreVoiceLane(lanes.master, payload.p.m);

        // Rhythm Tracks grouping lanes (v5+). Older payloads are migrated to
        // this shape before restore, so a missing `gl` falls back to defaults.
        if (Array.isArray(payload.p.gl)) {
            restoreGroupingLanes(payload.p.gl, (voice, lane, vd) => {
                const phraseCells = Math.max(1, lane.count());
                voice.selected = new Array(phraseCells).fill(false);
                applySelectedIndexes(voice.selected, vd.s);
                resetVoicePulseDetail(voice, phraseCells);
                if (Array.isArray(vd.pd)) {
                    vd.pd.slice(0, phraseCells).forEach((value, i) => {
                        voice.pulseDivisions[i] = clampPulseDivision(value);
                    });
                }
                ensureVoicePulseDetail(voice, phraseCells);
                if (Array.isArray(vd.sm)) {
                    vd.sm.slice(0, phraseCells).forEach((mask, i) => {
                        voice.subMask[i] = clampSubMask(mask, voicePulseDivision(voice, i));
                    });
                }
                if (Array.isArray(vd.ft)) restoreFeelOffsets(voice, phraseCells, vd.ft);
                voice.nudgeOffset = clampInteger(vd.n, 0, Math.max(0, voice.selected.length - 1)) ?? 0;
                const ch = voice.channel;
                if (ch) {
                    if (typeof vd.i === 'string' && vd.i) ch.sound = vd.i;
                    if (typeof vd.v === 'number') ch.volume = Math.max(0, Math.min(1, vd.v));
                    ch.muted = !!vd.u;
                    ch.soloed = !!vd.o;
                }
            });
        }
    }

    // Restore fixed channel state
    const fixedChannelMap = {
        driver: 'driver'
    };
    if (payload.c && typeof payload.c === 'object') {
        Object.entries(fixedChannelMap).forEach(([payloadKey, channelKey]) => {
            applyFixedChannelState(channels[channelKey], payload.c[payloadKey]);
        });
    }

    state.mainAngle = 0;
    syncAudioStartTime(state);
    resetAudioScheduler(state);
    resetFlashState(state);
    buildAllLanes(lanes, state);
}

/** Returns the current app state as a versioned payload for sharing or saving. */
export function createStatePayload(deps) {
    return serializeState(deps);
}

/** Restores a payload object from local storage or another trusted app source. */
export function restoreStatePayload(payload, deps) {
    const migrated = migratePayload(structuredClone(payload));
    restoreFromPayload(migrated, deps);
}

/** Builds a full share URL with the encoded state as a query parameter. */
async function createShareUrl(shareData) {
    const encoded = await encodePayload(shareData);
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('s', encoded);
    return url.toString();
}

/** Copies the share URL to clipboard, falling back to a prompt if unavailable. */
async function copyToClipboard(url) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
        window.prompt('Copy this share link:', url);
        return;
    }

    try {
        await navigator.clipboard.writeText(url);
    } catch (err) {
        window.prompt('Copy this share link:', url);
    }
}

/** Temporarily changes the share button text to provide visual feedback. */
function pulseShareButton(button, label) {
    const original = button.textContent;
    button.textContent = label;
    window.setTimeout(() => {
        button.textContent = original;
    }, 1200);
}

/** Encodes the current state and copies the share URL to the clipboard. */
export async function copyShareLink(deps) {
    try {
        const payload = serializeState(deps);
        const url = await createShareUrl(payload);
        await copyToClipboard(url);
        pulseShareButton(deps.ui.shareBtn, 'Copied');
     } catch (err) {
        console.error('Share failed:', err);
        pulseShareButton(deps.ui.shareBtn, 'Error');
     }
}

/**
 * Checks the URL for a share parameter, decodes and migrates the payload,
 * then restores the app state. Returns false if no share param or if the
 * payload is invalid (app falls back to defaults in that case).
 */
export async function loadStateFromUrl(deps) {
    const params = new URLSearchParams(window.location.search);
    const encoded = params.get('s');
    if (!encoded) return false;

    try {
        const raw = await decodePayload(encoded);
        const payload = migratePayload(raw);
        restoreFromPayload(payload, deps);
        return true;
     } catch {
        return false;
     }
}

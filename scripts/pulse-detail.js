/**
 * pulse-detail.js — Per-voice, per-cell subdivision metadata and helpers.
 *
 * These helpers are generic over a voice's phrase cell count:
 *   - master voices: masterPhraseSteps pulses across the phrase
 *   - grouping-lane voices: groupCount * cycles equal groups across the phrase
 *
 * Each phrase cell has its own entry:
 *   - voice.pulseDivisions[i] = d   (1..MAX_PULSE_DIVISION, 1 = undivided)
 *   - voice.subMask[i]        = bitmask of extra hits at sub-slots 1..d-1
 * where i = cycle * cellsPerCycle + cell.
 *
 * Slot 0 of every cell is the existing onset (voice.selected[i]). A new voice
 * (or a newly added phrase cycle) starts with every cell undivided
 * (`pulseDivisions` all 1, `subMask` all 0). Dividing a cell does NOT change
 * the cycle length or any other lane's timing: an extra hit at slot k of cell c
 * in cycle y sounds at (c + k/d) cells from that cycle's start — a fraction of
 * one master pulse for master cells, or a fraction of one group cell for
 * grouping lanes.
 */

export const MAX_PULSE_DIVISION = 8;
/** Maximum absolute early/late offset per hit, as a fraction of its cell. */
export const MAX_FEEL_OFFSET = 0.5;

/** Coerces a subdivision count into 1..MAX_PULSE_DIVISION. */
export function clampPulseDivision(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n < 1) return 1;
    return Math.min(MAX_PULSE_DIVISION, n);
}

/** Division count for one pulse of a voice's master cycle (defensive for old voices). */
export function voicePulseDivision(voice, pulseIndex) {
    const arr = voice?.pulseDivisions;
    if (!Array.isArray(arr) || !arr.length) return 1;
    const i = ((pulseIndex % arr.length) + arr.length) % arr.length;
    return clampPulseDivision(arr[i] ?? 1);
}

/** Keeps only the sub-hit bits that live inside a pulse divided into `division`. */
export function clampSubMask(mask, division) {
    const d = clampPulseDivision(division);
    if (d <= 1) return 0;
    const allowed = ((1 << d) - 1) & ~1; // bits 1..d-1 (bit 0 is the onset, not stored)
    return (Number(mask) | 0) & allowed;
}

/** Signed micro-timing offset (fraction of a cell), clamped and rounded for compact storage. */
export function clampFeelOffset(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    const clamped = Math.max(-MAX_FEEL_OFFSET, Math.min(MAX_FEEL_OFFSET, n));
    const rounded = Math.round(clamped * 10000) / 10000;
    return Object.is(rounded, -0) || Math.abs(rounded) < 1e-6 ? 0 : rounded;
}

/** Ensures a voice's sparse per-cell timing-offset array matches the cell count. */
export function ensureVoiceFeelOffsets(voice, cells) {
    if (!voice) return voice;
    const count = Math.max(0, cells || 0);
    if (!Array.isArray(voice.feelOffsets)) voice.feelOffsets = new Array(count).fill(null);
    if (voice.feelOffsets.length !== count) {
        const prev = voice.feelOffsets;
        const next = new Array(count).fill(null);
        const copy = Math.min(prev.length, count);
        for (let i = 0; i < copy; i++) {
            const entry = prev[i];
            next[i] = entry && typeof entry === 'object' ? { ...entry } : null;
        }
        voice.feelOffsets = next;
    }
    return voice;
}

/** Ensures a master voice has sub-hit, pulse-division, and timing-offset arrays. */
export function ensureVoicePulseDetail(voice, mainTeeth) {
    if (!voice) return voice;
    const teeth = Math.max(0, mainTeeth || 0);
    if (!Array.isArray(voice.pulseDivisions)) voice.pulseDivisions = [];
    if (!Array.isArray(voice.subMask)) voice.subMask = [];
    if (voice.pulseDivisions.length !== teeth) {
        const prevDiv = voice.pulseDivisions;
        voice.pulseDivisions = new Array(teeth);
        for (let i = 0; i < teeth; i++) voice.pulseDivisions[i] = clampPulseDivision(prevDiv[i] ?? 1);
    }
    if (voice.subMask.length !== teeth) {
        const prevMask = voice.subMask;
        voice.subMask = new Array(teeth);
        for (let i = 0; i < teeth; i++) voice.subMask[i] = Number(prevMask[i]) | 0;
    }
    ensureVoiceFeelOffsets(voice, teeth);
    for (let p = 0; p < teeth; p++) {
        const d = clampPulseDivision(voice.pulseDivisions[p]);
        voice.pulseDivisions[p] = d;
        voice.subMask[p] = clampSubMask(voice.subMask[p], d);
        pruneFeelCellForDivision(voice, p, d);
    }
    return voice;
}

/** Signed micro-timing offset for one hit slot; 0 when none is stored. */
export function getFeelOffset(voice, cellIndex, slot = 0) {
    const arr = voice?.feelOffsets;
    if (!Array.isArray(arr) || !arr.length) return 0;
    const i = ((cellIndex % arr.length) + arr.length) % arr.length;
    const entry = arr[i];
    if (!entry || typeof entry !== 'object') return 0;
    return clampFeelOffset(entry[slot]);
}

/** True when a cell has any non-zero timing offset. */
export function hasFeelOffsetsInCell(voice, cellIndex) {
    const arr = voice?.feelOffsets;
    if (!Array.isArray(arr) || !arr.length) return false;
    const i = ((cellIndex % arr.length) + arr.length) % arr.length;
    const entry = arr[i];
    if (!entry || typeof entry !== 'object') return false;
    for (const key in entry) {
        if (Object.prototype.hasOwnProperty.call(entry, key) && clampFeelOffset(entry[key]) !== 0) return true;
    }
    return false;
}

/** Stores (or clears, when offset is 0) the timing offset for one hit slot. */
export function setFeelOffset(voice, cells, cellIndex, slot, offset) {
    if (!voice || !Number.isInteger(slot) || slot < 0) return;
    ensureVoiceFeelOffsets(voice, cells);
    const arr = voice.feelOffsets;
    if (!arr.length) return;
    const i = ((cellIndex % arr.length) + arr.length) % arr.length;
    const value = clampFeelOffset(offset);
    const entry = arr[i] && typeof arr[i] === 'object' ? arr[i] : {};
    if (!value) {
        delete entry[slot];
        arr[i] = Object.keys(entry).length ? entry : null;
        return;
    }
    entry[slot] = value;
    arr[i] = entry;
}

/** Clears one hit slot's timing offset (e.g. when that hit is switched off). */
export function clearFeelSlot(voice, cellIndex, slot = 0) {
    if (!voice || !Array.isArray(voice.feelOffsets) || !voice.feelOffsets.length) return;
    const arr = voice.feelOffsets;
    const i = ((cellIndex % arr.length) + arr.length) % arr.length;
    const entry = arr[i];
    if (!entry || typeof entry !== 'object') return;
    delete entry[slot];
    if (!Object.keys(entry).length) arr[i] = null;
}

/** Clears all timing offsets in one phrase cell. */
export function clearFeelCell(voice, cellIndex) {
    if (!voice || !Array.isArray(voice.feelOffsets) || !voice.feelOffsets.length) return;
    const arr = voice.feelOffsets;
    const i = ((cellIndex % arr.length) + arr.length) % arr.length;
    arr[i] = null;
}

/** Clears every timing offset in a voice, preserving array length. */
export function clearAllFeelOffsets(voice) {
    if (!voice) return;
    if (!Array.isArray(voice.feelOffsets)) voice.feelOffsets = [];
    else voice.feelOffsets.fill(null);
}

/** Removes timing offsets for sub-slots that no longer exist after a division change. */
export function pruneFeelCellForDivision(voice, cellIndex, division) {
    const arr = voice?.feelOffsets;
    if (!Array.isArray(arr) || !arr.length) return;
    const i = ((cellIndex % arr.length) + arr.length) % arr.length;
    const entry = arr[i];
    if (!entry || typeof entry !== 'object') return;
    const d = clampPulseDivision(division);
    for (const key of Object.keys(entry)) {
        const slot = Number(key);
        if (!Number.isInteger(slot) || slot < 0 || (slot > 0 && slot >= d)) delete entry[slot];
    }
    if (!Object.keys(entry).length) arr[i] = null;
}

/** Remaps existing sub-hit timing offsets when a cell's division changes. */
export function remapFeelCellForDivision(voice, cellIndex, fromDivision, toDivision) {
    const arr = voice?.feelOffsets;
    if (!Array.isArray(arr) || !arr.length) return;
    const fromD = clampPulseDivision(fromDivision);
    const toD = clampPulseDivision(toDivision);
    if (fromD === toD) return;
    const i = ((cellIndex % arr.length) + arr.length) % arr.length;
    const entry = arr[i];
    if (!entry || typeof entry !== 'object') return;
    const next = {};
    if (Number.isFinite(entry[0]) && clampFeelOffset(entry[0])) next[0] = clampFeelOffset(entry[0]);
    for (const key of Object.keys(entry)) {
        const slot = Number(key);
        if (!Number.isInteger(slot) || slot <= 0 || slot >= fromD) continue;
        const offset = clampFeelOffset(entry[slot]);
        if (!offset) continue;
        const mapped = Math.round((slot * toD) / fromD);
        if (mapped > 0 && mapped < toD) next[mapped] = offset;
    }
    arr[i] = Object.keys(next).length ? next : null;
}

/** Restores a sparse list of `[cellIndex, slot, offset]` triples from a payload. */
export function restoreFeelOffsets(voice, cells, entries) {
    if (!voice || !Array.isArray(entries)) return voice;
    ensureVoiceFeelOffsets(voice, cells);
    const count = voice.feelOffsets.length;
    for (const item of entries) {
        if (!Array.isArray(item) || item.length < 3) continue;
        const cellIndex = Number(item[0]);
        const slot = Number(item[1]);
        const offset = clampFeelOffset(item[2]);
        if (!Number.isInteger(cellIndex) || cellIndex < 0 || cellIndex >= count) continue;
        if (!Number.isInteger(slot) || slot < 0 || slot >= voicePulseDivision(voice, cellIndex)) continue;
        if (slot === 0) {
            if (!voice.selected?.[cellIndex]) continue;
        } else if (!hasSubHit(voice.subMask?.[cellIndex] || 0, slot)) {
            continue;
        }
        if (!offset) continue;
        setFeelOffset(voice, count, cellIndex, slot, offset);
    }
    return voice;
}

/** Clears one cell's subdivision and sub-hits, keeping its onset untouched. */
export function clearVoiceCellDetail(voice, mainTeeth, pulseIndex) {
    if (!voice) return voice;
    ensureVoicePulseDetail(voice, mainTeeth);
    const teeth = Math.max(0, mainTeeth || 0);
    if (!teeth) return voice;
    const i = ((pulseIndex % teeth) + teeth) % teeth;
    voice.pulseDivisions[i] = 1;
    voice.subMask[i] = 0;
    // Clearing cell detail restores the cell's timing to the plain grid too,
    // including any feel offset on the kept onset.
    clearFeelCell(voice, i);
    return voice;
}

/** Clears a voice's pulse detail to an atomic pulse (every pulse undivided, no sub-hits). */
export function resetVoicePulseDetail(voice, mainTeeth) {
    if (!voice) return voice;
    const teeth = Math.max(0, mainTeeth || 0);
    voice.pulseDivisions = new Array(teeth).fill(1);
    voice.subMask = new Array(teeth).fill(0);
    voice.feelOffsets = new Array(teeth).fill(null);
    return voice;
}

/** Applies one division count to a voice's cells (or a slice of them),
 * clamping existing sub-hit bits to the new slot count. Does not create new
 * sub-hits. */
export function applyVoicePulseDivision(voice, cellCount, division, start = 0, count = null) {
    if (!voice) return voice;
    ensureVoicePulseDetail(voice, cellCount);
    const d = clampPulseDivision(division);
    const total = voice.pulseDivisions.length;
    const from = Math.max(0, Math.min(total, Math.floor(Number(start) || 0)));
    const span = count == null ? total - from : Math.max(0, Math.floor(Number(count) || 0));
    const to = Math.min(total, from + span);
    for (let p = from; p < to; p++) {
        voice.pulseDivisions[p] = d;
        voice.subMask[p] = clampSubMask(voice.subMask[p], d);
        pruneFeelCellForDivision(voice, p, d);
    }
    return voice;
}

/** Resizes a voice's pulse detail with the frame, preserving existing values. */
export function resizeVoicePulseDetail(voice, mainTeeth) {
    return ensureVoicePulseDetail(voice, mainTeeth);
}

/** Sub-hit bitmask for a pulse (0 when absent). */
export function subMaskAt(voice, pulseIndex) {
    const masks = voice?.subMask;
    if (!Array.isArray(masks) || !masks.length) return 0;
    const i = ((pulseIndex % masks.length) + masks.length) % masks.length;
    return Number(masks[i]) | 0;
}

/** True when slot k (1..d-1) of the mask holds an extra hit. */
export function hasSubHit(mask, slot) {
    if (!Number.isInteger(slot) || slot < 1) return false;
    return ((mask >> slot) & 1) === 1;
}

/** Captures one pulse cell's subdivision, extra sub-hits, and onset state. */
export function readPulseCell(voice, pulseIndex, onset) {
    const division = voicePulseDivision(voice, pulseIndex);
    return {
        division,
        subMask: clampSubMask(subMaskAt(voice, pulseIndex), division),
        onset: !!onset
    };
}

/** Overwrites one pulse cell's division and sub-hit mask (onset is applied by
 * the caller at the appropriate phrase-cycle step). */
export function writePulseCell(voice, mainTeeth, pulseIndex, cell) {
    if (!voice || !cell) return;
    ensureVoicePulseDetail(voice, mainTeeth);
    const teeth = Math.max(0, mainTeeth || 0);
    if (!teeth) return;
    const i = ((pulseIndex % teeth) + teeth) % teeth;
    const division = clampPulseDivision(cell.division);
    voice.pulseDivisions[i] = division;
    voice.subMask[i] = clampSubMask(cell.subMask, division);
    clearFeelCell(voice, i);
}

/** Repeats one captured cell's division and sub-hit mask across every pulse of
 * a voice (onsets are applied by the caller at the appropriate cycle steps). */
export function writePulseCellToAll(voice, mainTeeth, cell) {
    if (!voice || !cell) return;
    ensureVoicePulseDetail(voice, mainTeeth);
    const division = clampPulseDivision(cell.division);
    const mask = clampSubMask(cell.subMask, division);
    voice.pulseDivisions.fill(division);
    voice.subMask.fill(mask);
    clearAllFeelOffsets(voice);
}

/** Number of active slots in a captured cell (onset + extra sub-hits). */
export function countPulseCellHits(cell) {
    if (!cell) return 0;
    const division = clampPulseDivision(cell.division);
    const mask = clampSubMask(cell.subMask, division);
    let hits = cell.onset ? 1 : 0;
    for (let k = 1; k < division; k++) {
        if (hasSubHit(mask, k)) hits++;
    }
    return hits;
}

/** Returns mask with slot k toggled; bit 0 is never used. */
export function toggleSubHit(mask, slot) {
    if (!Number.isInteger(slot) || slot < 1) return mask;
    return (Number(mask) | 0) ^ (1 << slot);
}

/**
 * Rotates a cell's full hit ring one slot earlier/later within a `division`
 * grid. Slot 0 is the cell onset (included as bit 0), so the onset and sub-hits
 * rotate together across all division slots. Returns `{ onset, mask, changed }`.
 */
export function rotateCellHitMask(onset, mask, division, direction = 1) {
    const d = clampPulseDivision(division);
    const oldMask = clampSubMask(mask, d);
    const source = (onset ? 1 : 0) | oldMask;
    if (d <= 1 || !source) {
        return { onset: !!onset, mask: oldMask, changed: false };
    }
    const dir = Number(direction) < 0 ? -1 : 1;
    let out = 0;
    for (let slot = 0; slot < d; slot++) {
        if (((source >> slot) & 1) !== 1) continue;
        const target = (slot + dir + d) % d;
        out |= 1 << target;
    }
    const nextOnset = (out & 1) === 1;
    const nextMask = clampSubMask(out & ~1, d);
    return {
        onset: nextOnset,
        mask: nextMask,
        changed: nextOnset !== !!onset || nextMask !== oldMask
    };
}

function nudgeCellHitsAt(voice, i, direction) {
    const d = clampPulseDivision(voice.pulseDivisions[i]);
    if (d <= 1) return false;
    const oldMask = clampSubMask(voice.subMask[i], d);
    const oldOnset = !!voice.selected[i];
    if (!oldOnset && !oldMask) return false;
    const rotated = rotateCellHitMask(oldOnset, oldMask, d, direction);
    voice.selected[i] = rotated.onset;
    voice.subMask[i] = rotated.mask;
    const dir = Number(direction) < 0 ? -1 : 1;

    const offsets = voice.feelOffsets;
    if (Array.isArray(offsets) && offsets.length) {
        const j = ((i % offsets.length) + offsets.length) % offsets.length;
        const entry = offsets[j];
        if (entry && typeof entry === 'object') {
            const source = (oldOnset ? 1 : 0) | oldMask;
            const nextEntry = {};
            for (let slot = 0; slot < d; slot++) {
                if (((source >> slot) & 1) !== 1) continue;
                const offset = clampFeelOffset(entry[slot]);
                if (!offset) continue;
                nextEntry[(slot + dir + d) % d] = offset;
            }
            offsets[j] = Object.keys(nextEntry).length ? nextEntry : null;
        }
    }
    return true;
}

/**
 * Rotates one cell's full hit ring (onset + sub-hits) one slot earlier/later.
 * Feel offsets move with their hits. Returns true when the cell changed.
 */
export function nudgeCellHits(voice, cells, cellIndex, direction = 1) {
    if (!voice) return false;
    ensureVoicePulseDetail(voice, cells);
    const total = Array.isArray(voice.subMask) ? voice.subMask.length : 0;
    if (!total) return false;
    const i = ((cellIndex % total) + total) % total;
    return nudgeCellHitsAt(voice, i, direction);
}

/** Rotates every cell's hit ring across the whole phrase. */
export function nudgeAllCellHits(voice, cells, direction = 1) {
    if (!voice) return false;
    ensureVoicePulseDetail(voice, cells);
    const total = Array.isArray(voice.subMask) ? voice.subMask.length : 0;
    let changed = false;
    for (let i = 0; i < total; i++) {
        if (nudgeCellHitsAt(voice, i, direction)) changed = true;
    }
    return changed;
}

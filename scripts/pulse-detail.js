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

/** Ensures a master voice has sub-hit and pulse-division arrays for the current frame. */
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
    for (let p = 0; p < teeth; p++) {
        const d = clampPulseDivision(voice.pulseDivisions[p]);
        voice.pulseDivisions[p] = d;
        voice.subMask[p] = clampSubMask(voice.subMask[p], d);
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
    return voice;
}

/** Clears a voice's pulse detail to an atomic pulse (every pulse undivided, no sub-hits). */
export function resetVoicePulseDetail(voice, mainTeeth) {
    if (!voice) return voice;
    const teeth = Math.max(0, mainTeeth || 0);
    voice.pulseDivisions = new Array(teeth).fill(1);
    voice.subMask = new Array(teeth).fill(0);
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

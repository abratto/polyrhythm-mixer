/**
 * pulse-detail.js — Per-pulse subdivision metadata and helpers.
 *
 * The master cycle's finest grid is the master pulse (mainTeeth ticks per
 * cycle). Pulse detail adds a local grid *inside* each pulse:
 *
 *   - state.pulseDivisions[p] = d   (1..MAX_PULSE_DIVISION, 1 = undivided)
 *   - voice.subMask[p]        = bitmask of extra hits at sub-slots 1..d-1
 *
 * Slot 0 of every pulse is the existing pulse onset (voice.selected). The
 * subdivision does NOT change the cycle length, the master pulse grid, or any
 * other lane's timing: an extra hit at slot k of pulse p sounds at
 * (p + k/d) / mainTeeth of the master cycle.
 *
 * Subdivisions repeat each master cycle (they are properties of the pulse grid,
 * not of a phrase cycle).
 */

export const MAX_PULSE_DIVISION = 8;

/** Coerces a subdivision count into 1..MAX_PULSE_DIVISION. */
export function clampPulseDivision(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n < 1) return 1;
    return Math.min(MAX_PULSE_DIVISION, n);
}

/** Division count for one pulse of the master cycle (defensive for old states). */
export function pulseDivision(state, pulseIndex) {
    const arr = state?.pulseDivisions;
    if (!Array.isArray(arr) || !arr.length) return 1;
    const i = ((pulseIndex % arr.length) + arr.length) % arr.length;
    return clampPulseDivision(arr[i] ?? 1);
}

/** Resizes state.pulseDivisions to the current frame, preserving existing values. */
export function resizePulseDivisions(state) {
    const teeth = Math.max(0, state?.mainTeeth || 0);
    const prev = Array.isArray(state?.pulseDivisions) ? state.pulseDivisions : [];
    state.pulseDivisions = Array.from({ length: teeth }, (_, i) => clampPulseDivision(prev[i] ?? 1));
}

/** Resets every pulse of the frame to an undivided pulse. */
export function resetPulseDivisions(state) {
    const teeth = Math.max(0, state?.mainTeeth || 0);
    state.pulseDivisions = new Array(teeth).fill(1);
}

/** Keeps only the sub-hit bits that live inside a pulse divided into `division`. */
export function clampSubMask(mask, division) {
    const d = clampPulseDivision(division);
    if (d <= 1) return 0;
    const allowed = ((1 << d) - 1) & ~1; // bits 1..d-1 (bit 0 is the onset, not stored)
    return (Number(mask) | 0) & allowed;
}

/** Ensures a master voice has a sub-hit mask array for the current frame. */
export function ensureSubMask(voice, mainTeeth) {
    if (!voice) return [];
    const teeth = Math.max(0, mainTeeth || 0);
    if (!Array.isArray(voice.subMask)) {
        voice.subMask = new Array(teeth).fill(0);
        return voice.subMask;
    }
    if (voice.subMask.length === teeth) return voice.subMask;
    const prev = voice.subMask;
    voice.subMask = Array.from({ length: teeth }, (_, i) => {
        const raw = Number(prev[i]) | 0;
        return raw > 0 ? raw : 0;
    });
    return voice.subMask;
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

/** Returns mask with slot k toggled; bit 0 is never used. */
export function toggleSubHit(mask, slot) {
    if (!Number.isInteger(slot) || slot < 1) return mask;
    return (Number(mask) | 0) ^ (1 << slot);
}

/** Clears sub-hit bits beyond a pulse's current division for every voice. */
export function normalizeSubMasks(voices, state) {
    const teeth = Math.max(0, state?.mainTeeth || 0);
    (voices || []).forEach((voice) => {
        const masks = ensureSubMask(voice, teeth);
        for (let p = 0; p < teeth; p++) {
            masks[p] = clampSubMask(masks[p], pulseDivision(state, p));
        }
    });
}

/** Resets all sub-hit masks on master voices to zero. */
export function clearAllSubMasks(voices, mainTeeth) {
    (voices || []).forEach((voice) => {
        const masks = ensureSubMask(voice, mainTeeth);
        masks.fill(0);
    });
}

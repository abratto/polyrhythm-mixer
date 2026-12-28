/**
 * live-record.js — Quantized live performance capture into voice patterns.
 *
 * Hits are timestamped on the audio clock and snapped to each voice's own grid:
 * either the nearest group cell (division 1) or the nearest sub-slot of a
 * sub-cell division (halves ÷2, triplets ÷3, quarters ÷4). Recording always
 * follows phrase cycles in timeline order, regardless of a lane's view pin.
 * Takes are buffered and committed on finish, with overdub or
 * replace-per-touched-voice modes.
 */
import {
    clampPulseDivision, ensureVoicePulseDetail, clampSubMask,
    setFeelOffset, clearFeelCell, remapFeelCellForDivision
} from './pulse-detail.js';

export function normalizeRecordQuantize(value) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 8 ? n : 1;
}

export function normalizeRecordMode(value) {
    return value === 'replace' ? 'replace' : 'overdub';
}

export function normalizeRecordTiming(value) {
    return value === 'feel' ? 'feel' : 'quantize';
}

function laneCellCount(lane) {
    if (typeof lane?.count === 'function') return Math.max(0, lane.count());
    return Math.max(0, (lane?.groupCount || 0) * (lane?.cycles || 1));
}

/**
 * Quantizes a master-pulse position to a cell/sub-slot on one voice lane.
 * Returns `{ cellIndex, cycleIndex, localCell, subSlot, division }` or null.
 *
 * When `followPlayhead` is true, cellGlobal wraps across `cycles` phrase
 * cycles in timeline order. Otherwise the hit is placed in `targetCycle`
 * (the pinned/visible cycle), repeating that cycle's local cell grid.
 */
export function quantizeToLaneGrid({
    pulseFloat,
    frameTeeth,
    groupCount,
    phase = 0,
    targetCycle = 0,
    cycles = 1,
    followPlayhead = false,
    division = 1,
    preserveFeel = false
} = {}) {
    const frame = Number(frameTeeth);
    const groups = Number(groupCount);
    if (!Number.isFinite(pulseFloat) || !(frame > 0) || !(groups > 0)) return null;
    const d = clampPulseDivision(division);
    const groupSize = frame / groups;
    const rawCell = (pulseFloat - (Number(phase) || 0)) / groupSize;
    let cellGlobal;
    let subSlot = 0;
    if (d <= 1) {
        cellGlobal = Math.round(rawCell);
    } else {
        const start = Math.floor(rawCell);
        const slot = Math.round((rawCell - start) * d);
        if (slot >= d) {
            cellGlobal = start + 1;
            subSlot = 0;
        } else {
            cellGlobal = start;
            subSlot = slot;
        }
    }
    const localCell = ((cellGlobal % groups) + groups) % groups;
    let cycle;
    if (followPlayhead) {
        const totalCycles = Math.max(1, Math.trunc(Number(cycles) || 1));
        const rawCycle = Math.floor(cellGlobal / groups);
        cycle = ((rawCycle % totalCycles) + totalCycles) % totalCycles;
    } else {
        cycle = Math.max(0, Math.trunc(Number(targetCycle) || 0));
    }
    const result = {
        cellIndex: cycle * groups + localCell,
        cycleIndex: cycle,
        localCell,
        subSlot,
        division: d
    };
    if (preserveFeel) {
        const snappedPosition = cellGlobal + (d > 1 ? subSlot / d : 0);
        const residual = rawCell - snappedPosition;
        const clamped = Math.max(-0.5, Math.min(0.5, residual));
        result.feelOffset = Math.round(clamped * 10000) / 10000;
    }
    return result;
}

function remapSubMask(mask, fromDiv, toDiv) {
    if (fromDiv === toDiv) return mask;
    if (toDiv <= 1) return 0;
    let out = 0;
    for (let j = 1; j < fromDiv; j++) {
        if (((mask >> j) & 1) !== 1) continue;
        const mapped = Math.round((j * toDiv) / fromDiv);
        if (mapped > 0 && mapped < toDiv) out |= 1 << mapped;
    }
    return out;
}

function writeSubHit(voice, cellIndex, division, subSlot) {
    const d = clampPulseDivision(division);
    if (d <= 1 || subSlot <= 0 || subSlot >= d) return;
    const currentD = clampPulseDivision(voice.pulseDivisions[cellIndex] ?? 1);
    let mask = Number(voice.subMask[cellIndex]) | 0;
    if (currentD !== d) {
        mask = remapSubMask(mask, currentD, d);
        remapFeelCellForDivision(voice, cellIndex, currentD, d);
        voice.pulseDivisions[cellIndex] = d;
    }
    voice.subMask[cellIndex] = clampSubMask(mask | (1 << subSlot), d);
}

/**
 * Applies a take's recorded events to the lane voices in place.
 * Replace mode clears the target cycle of each voice that received a hit.
 */
export function applyLiveTake({ events = [], mode = 'overdub' } = {}) {
    const valid = events.filter(ev => ev?.lane && ev?.voice && Number.isInteger(ev.cellIndex));
    const touched = new Map();
    for (const ev of valid) {
        if (!touched.has(ev.lane)) touched.set(ev.lane, new Map());
        const byVoice = touched.get(ev.lane);
        if (!byVoice.has(ev.voice)) byVoice.set(ev.voice, new Set());
        byVoice.get(ev.voice).add(ev.cycleIndex || 0);
    }

    const normalizedMode = normalizeRecordMode(mode);
    if (normalizedMode === 'replace') {
        for (const [lane, byVoice] of touched) {
            const cells = laneCellCount(lane);
            const groups = lane.groupCount || 0;
            for (const [voice, cycles] of byVoice) {
                ensureVoicePulseDetail(voice, cells);
                for (const cycle of cycles) {
                    const start = Math.max(0, cycle * groups);
                    const end = Math.min(cells, start + groups);
                    for (let i = start; i < end; i++) {
                        voice.selected[i] = false;
                        voice.pulseDivisions[i] = 1;
                        voice.subMask[i] = 0;
                        clearFeelCell(voice, i);
                    }
                }
            }
        }
    }

    const written = new Map();
    let hitCount = 0;
    for (const ev of valid) {
        const { lane, voice } = ev;
        const cells = laneCellCount(lane);
        if (!cells || ev.cellIndex < 0 || ev.cellIndex >= cells) continue;
        ensureVoicePulseDetail(voice, cells);
        if (ev.subSlot > 0) {
            writeSubHit(voice, ev.cellIndex, ev.division, ev.subSlot);
        } else {
            voice.selected[ev.cellIndex] = true;
        }
        setFeelOffset(voice, cells, ev.cellIndex, ev.subSlot, ev.feelOffset ?? 0);
        if (!written.has(lane)) written.set(lane, new Map());
        const byVoice = written.get(lane);
        if (!byVoice.has(voice)) byVoice.set(voice, new Set());
        const slots = byVoice.get(voice);
        const token = `${ev.cellIndex}:${ev.subSlot}:${ev.division}`;
        if (!slots.has(token)) {
            slots.add(token);
            hitCount++;
        }
    }

    return {
        events: valid.length,
        hits: hitCount,
        touchedVoices: Array.from(touched.values())
            .reduce((sum, byVoice) => sum + byVoice.size, 0),
        mode: normalizedMode
    };
}

/**
 * Buffers live hits during a recording session and applies them on finish().
 * `getState()` supplies tempo, frame size, audio clock, and visible cycles;
 * `getLanes()` supplies the current voice lanes.
 */
export function createLiveRecorder({ getState, onCommit } = {}) {
    let session = null;

    return {
        get recording() { return !!session; },
        get hitCount() { return session?.events.length || 0; },

        start({ quantize = 1, mode = 'overdub', timing = 'quantize' } = {}) {
            const state = getState?.();
            if (!state) return false;
            session = {
                quantize: normalizeRecordQuantize(quantize),
                mode: normalizeRecordMode(mode),
                timing: normalizeRecordTiming(timing),
                events: []
            };
            return true;
        },

        recordHit(target, atTime) {
            if (!session || !target) return null;
            const state = getState?.();
            const { lane, voice } = target;
            if (!state?.audioCtx || !Number.isFinite(state.audioStartTime) || !lane || !voice) return null;
            const tempo = Number(state.tempo);
            const frame = Number(state.mainTeeth);
            if (!(tempo > 0) || !(frame > 0) || !(lane.groupCount > 0)) return null;
            const now = Number.isFinite(atTime) ? atTime : state.audioCtx.currentTime;
            const rps = (tempo * Math.PI) / 120;
            const stepDuration = (2 * Math.PI / frame) / rps;
            const pulseFloat = (now - state.audioStartTime) / stepDuration;
            const quantized = quantizeToLaneGrid({
                pulseFloat,
                frameTeeth: frame,
                groupCount: lane.groupCount,
                phase: Number(lane.phase) || 0,
                cycles: lane.cycles,
                followPlayhead: true,
                division: session.quantize,
                preserveFeel: session.timing === 'feel'
            });
            if (!quantized) return null;
            const { feelOffset = 0, ...cell } = quantized;
            const event = {
                lane,
                voice,
                voiceIndex: target.voiceIndex ?? 0,
                ...cell,
                feelOffset
            };
            session.events.push(event);
            return event;
        },

        finish() {
            if (!session) return null;
            const current = session;
            session = null;
            const summary = applyLiveTake({ events: current.events, mode: current.mode });
            const result = { ...summary, quantize: current.quantize, mode: current.mode, timing: current.timing };
            onCommit?.(result);
            return result;
        },

        cancel() {
            session = null;
        }
    };
}

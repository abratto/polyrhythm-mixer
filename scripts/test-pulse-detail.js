#!/usr/bin/env node
/**
 * Unit checks for per-voice cell-detail helpers and legacy/v10 → v11 payload
 * compatibility.
 */
import assert from 'node:assert/strict';
import {
    MAX_PULSE_DIVISION, clampPulseDivision, clampSubMask, voicePulseDivision,
    ensureVoicePulseDetail, resetVoicePulseDetail, resizeVoicePulseDetail,
    subMaskAt, hasSubHit, toggleSubHit, applyVoicePulseDivision, clearVoiceCellDetail,
    readPulseCell, writePulseCell, writePulseCellToAll, countPulseCellHits
} from './pulse-detail.js';
import { migratePayload } from './share.js';

// Clamping keeps divisions inside 1..MAX.
assert.equal(clampPulseDivision(undefined), 1);
assert.equal(clampPulseDivision(0), 1);
assert.equal(clampPulseDivision(3), 3);
assert.equal(clampPulseDivision(99), MAX_PULSE_DIVISION);

// New voices start atomic (all pulses ÷1, no sub-hits); resize preserves values.
{
    const fresh = {};
    ensureVoicePulseDetail(fresh, 4);
    assert.deepEqual(fresh.pulseDivisions, [1, 1, 1, 1]);
    assert.deepEqual(fresh.subMask, [0, 0, 0, 0]);

    const voice = { pulseDivisions: [3, 1, 2], subMask: [2, 0, 2] };
    resizeVoicePulseDetail(voice, 4);
    assert.deepEqual(voice.pulseDivisions, [3, 1, 2, 1]);
    assert.deepEqual(voice.subMask, [2, 0, 2, 0]);
    voice.pulseDivisions[0] = 2;
    ensureVoicePulseDetail(voice, 4);
    assert.equal(voice.subMask[0], 2, 'Legal sub-bits survive normalization.');
    assert.equal(voicePulseDivision(voice, 0), 2);
    assert.equal(voicePulseDivision(voice, 7), 1, 'Pulse lookup wraps by frame.');
    assert.equal(voicePulseDivision({}, 0), 1, 'Missing subdivisions default to undivided.');

    resizeVoicePulseDetail(voice, 2);
    assert.deepEqual(voice.pulseDivisions, [2, 1]);
    assert.deepEqual(voice.subMask, [2, 0]);

    // Growing a phrase appends atomic cells for the new cycle.
    resizeVoicePulseDetail(voice, 4);
    assert.deepEqual(voice.pulseDivisions, [2, 1, 1, 1]);
    assert.deepEqual(voice.subMask, [2, 0, 0, 0]);

    resetVoicePulseDetail(voice, 3);
    assert.deepEqual(voice.pulseDivisions, [1, 1, 1]);
    assert.deepEqual(voice.subMask, [0, 0, 0]);
}

// Applying one division to every pulse only touches that voice and clamps hits.
{
    const voice = { pulseDivisions: [2, 1, 4], subMask: [0, 0, 10], selected: [true, true, true] };
    applyVoicePulseDivision(voice, 3, 3);
    assert.deepEqual(voice.pulseDivisions, [3, 3, 3]);
    assert.deepEqual(voice.subMask, [0, 0, 2], 'Only sub-bits legal in ÷3 survive.');
    applyVoicePulseDivision(voice, 3, 1);
    assert.deepEqual(voice.pulseDivisions, [1, 1, 1]);
    assert.deepEqual(voice.subMask, [0, 0, 0]);
    assert.deepEqual(voice.selected, [true, true, true], 'Applying a division never changes pulse onsets.');
    const fresh = applyVoicePulseDivision({}, 2, 4);
    assert.deepEqual(fresh.pulseDivisions, [4, 4]);
    assert.deepEqual(fresh.subMask, [0, 0]);

    // Range form edits only one phrase cycle's cells.
    const phrase = {
        pulseDivisions: [2, 1, 1, 3, 4, 1, 1, 1],
        subMask: [2, 0, 0, 6, 4, 0, 0, 0]
    };
    applyVoicePulseDivision(phrase, 8, 4, 4, 4);
    assert.deepEqual(phrase.pulseDivisions, [2, 1, 1, 3, 4, 4, 4, 4]);
    assert.deepEqual(phrase.subMask, [2, 0, 0, 6, 4, 0, 0, 0]);
}

// Voices are independent: subdividing one does not touch another.
{
    const a = { pulseDivisions: [4, 1], subMask: [4, 0] };
    const b = {};
    ensureVoicePulseDetail(b, 2);
    assert.equal(voicePulseDivision(a, 0), 4);
    assert.equal(voicePulseDivision(b, 0), 1);
    assert.equal(subMaskAt(b, 0), 0);
    assert.equal(subMaskAt({}, 0), 0);
}

// Sub-hit masks use bits 1..d-1 only; slot 0 is the pulse onset (selected[]).
{
    let mask = 0;
    mask = toggleSubHit(mask, 1);
    assert.equal(mask, 2);
    assert.equal(hasSubHit(mask, 1), true);
    assert.equal(hasSubHit(mask, 0), false, 'Slot 0 is never stored in the mask.');
    assert.equal(toggleSubHit(mask, 1), 0);

    let three = 0;
    three = toggleSubHit(three, 1);
    three = toggleSubHit(three, 2);
    assert.equal(three, 6);
    assert.equal(clampSubMask(three, 3), 6);
    assert.equal(clampSubMask(three, 2), 2, 'Reducing division clears sub-slots beyond the new division.');
    assert.equal(clampSubMask(three, 1), 0, 'An undivided pulse holds no sub-hits.');
}

// Clearing one cell leaves other cells' detail and all onsets untouched.
{
    const voice = {
        selected: [true, true, true],
        pulseDivisions: [4, 3, 2],
        subMask: [6, 2, 2]
    };
    clearVoiceCellDetail(voice, 3, 1);
    assert.deepEqual(voice.pulseDivisions, [4, 1, 2]);
    assert.deepEqual(voice.subMask, [6, 0, 2]);
    assert.deepEqual(voice.selected, [true, true, true]);
    clearVoiceCellDetail(voice, 3, 5);
    assert.deepEqual(voice.pulseDivisions, [4, 1, 1], 'cell index wraps by frame');
    assert.deepEqual(voice.subMask, [6, 0, 0]);
}

// Cell copy/paste helpers clone division + sub-hits, clamped to the target.
{
    const src = { pulseDivisions: [1, 4, 1], subMask: [0, 6, 0] };
    const cell = readPulseCell(src, 1, true);
    assert.deepEqual(cell, { division: 4, subMask: 6, onset: true });
    assert.equal(countPulseCellHits(cell), 3, 'onset + two sub-hits');

    const dst = { selected: [false, false, false], pulseDivisions: [2, 1, 1], subMask: [2, 0, 0] };
    writePulseCell(dst, 3, 2, cell);
    assert.deepEqual(dst.pulseDivisions, [2, 1, 4]);
    assert.deepEqual(dst.subMask, [2, 0, 6]);
    assert.deepEqual(dst.selected, [false, false, false], 'onset is applied by the UI at the visible cycle step');

    const dstAll = { pulseDivisions: [1, 1], subMask: [0, 0] };
    writePulseCellToAll(dstAll, 2, { division: 3, subMask: 6, onset: false });
    assert.deepEqual(dstAll.pulseDivisions, [3, 3]);
    assert.deepEqual(dstAll.subMask, [6, 6], 'legal ÷3 sub-bits are preserved');
    assert.equal(countPulseCellHits({ division: 3, subMask: 6, onset: false }), 2);
}

// v6 payloads migrate to v10: Master voices become the linked pulse-grid voice lane.
{
    const payload = migratePayload({
        v: 6,
        m: { A: 3, B: 4, masterPhrase: 1, phaseA: 0, phaseB: 0, tempo: 90 },
        p: {
            m: [{ s: [0], i: 'kick', v: 0.5, u: 0 }],
            gl: [{ g: 3, c: 1, ph: 0, lk: 'A', v: [{ s: [0, 2] }] }]
        },
        c: { driver: { s: 'shaker', v: 0.5, u: 0 } }
    });
    assert.equal(payload.v, 11);
    assert.equal(payload.p.pd, undefined, 'Older saves simply have undivided pulses.');
    assert.deepEqual(payload.p.m, []);
    const pulseLane = payload.p.gl.find(l => l.lk === 'P');
    assert.equal(pulseLane.g, 12);
    assert.equal(pulseLane.c, 1);
    assert.deepEqual(pulseLane.v[0].s, [0]);
    const aLane = payload.p.gl.find(l => l.lk === 'A');
    assert.deepEqual(aLane.v[0].s, [0, 2]);
}

// v7 shared pulse grid migrates into per-voice arrays.
{
    const payload = migratePayload({
        v: 7,
        m: { A: 3, B: 4, masterPhrase: 1, phaseA: 0, phaseB: 0, tempo: 90 },
        p: {
            pd: [3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
            m: [
                { s: [0], sm: [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
                { s: [3], sm: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }
            ],
            gl: []
        },
        c: { driver: { s: 'kick', v: 0.5, u: 0 } }
    });
    assert.equal(payload.v, 11);
    assert.equal(payload.p.pd, undefined);
    assert.deepEqual(payload.p.m, []);
    const pulseLane = payload.p.gl.find(l => l.lk === 'P');
    assert.equal(pulseLane.g, 12);
    assert.equal(pulseLane.v.length, 2);
    assert.deepEqual(pulseLane.v[0].pd, [3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(pulseLane.v[1].pd, [3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(pulseLane.v[0].sm.slice(0, 2), [2, 0]);
}

// v8 payloads migrate to v9 with grouping-lane cell detail fields preserved.
{
    const payload = migratePayload({
        v: 8,
        m: { A: 3, B: 4, masterPhrase: 1, phaseA: 0, phaseB: 0, tempo: 90 },
        p: {
            m: [{ s: [0], pd: [3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], sm: [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }],
            gl: [{
                g: 3, c: 1, ph: 0, lk: 'A',
                v: [{ s: [0, 1, 2], pd: [4, 1, 1], sm: [6, 0, 0] }]
            }]
        },
        c: { driver: { s: 'kick', v: 0.5, u: 0 } }
    });
    assert.equal(payload.v, 11);
    assert.deepEqual(payload.p.m, []);
    const pulseLane = payload.p.gl.find(l => l.lk === 'P');
    assert.deepEqual(pulseLane.v[0].pd.slice(0, 2), [3, 1]);
    assert.deepEqual(pulseLane.v[0].sm.slice(0, 2), [2, 0]);
    const aLane = payload.p.gl.find(l => l.lk === 'A');
    assert.deepEqual(aLane.v[0].pd, [4, 1, 1]);
    assert.deepEqual(aLane.v[0].sm, [6, 0, 0]);
    assert.deepEqual(aLane.v[0].s, [0, 1, 2]);
}

// v9 payloads without Master voices migrate to v10 without inventing a P lane.
{
    const payload = migratePayload({
        v: 9,
        m: { A: 3, B: 4, masterPhrase: 1, phaseA: 0, phaseB: 0, tempo: 90 },
        p: { m: [], gl: [{ g: 3, c: 1, ph: 0, lk: 'A', v: [{ s: [0] }] }] },
        c: {}
    });
    assert.equal(payload.v, 11);
    assert.deepEqual(payload.p.m, []);
    assert.equal(payload.p.gl.some(l => l.lk === 'P'), false);
    assert.equal(payload.p.gl.length, 1);
}

// v10 payloads migrate to v11: per-cell detail repeats into each phrase cycle,
// preserving v10's repeated appearance while v11 stores each cycle separately.
{
    const payload = migratePayload({
        v: 10,
        m: { A: 3, B: 4, masterPhrase: 1, phaseA: 0, phaseB: 0, tempo: 90 },
        p: {
            m: [],
            gl: [{
                g: 4, c: 2, ph: 0, lk: 'B',
                v: [{ s: [0], pd: [2, 1, 1, 1], sm: [2, 0, 0, 0] }]
            }]
        },
        c: {}
    });
    assert.equal(payload.v, 11);
    const lane = payload.p.gl[0];
    assert.deepEqual(lane.v[0].pd, [2, 1, 1, 1, 2, 1, 1, 1]);
    assert.deepEqual(lane.v[0].sm, [2, 0, 0, 0, 2, 0, 0, 0]);
    assert.deepEqual(lane.v[0].s, [0]);
}

console.log('Pulse detail checks passed.');

#!/usr/bin/env node
/**
 * Unit checks for per-voice pulse-detail helpers and v6/v7 → v8 payload
 * compatibility.
 */
import assert from 'node:assert/strict';
import {
    MAX_PULSE_DIVISION, clampPulseDivision, clampSubMask, voicePulseDivision,
    ensureVoicePulseDetail, resetVoicePulseDetail, resizeVoicePulseDetail,
    subMaskAt, hasSubHit, toggleSubHit, applyVoicePulseDivision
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

// v6 payloads migrate to v8 with no subdivisions and keep their data intact.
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
    assert.equal(payload.v, 8);
    assert.equal(payload.p.pd, undefined, 'Older saves simply have undivided pulses.');
    assert.deepEqual(payload.p.m[0].s, [0]);
    assert.deepEqual(payload.p.gl[0].v[0].s, [0, 2]);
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
    assert.equal(payload.v, 8);
    assert.equal(payload.p.pd, undefined);
    assert.deepEqual(payload.p.m[0].pd, [3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(payload.p.m[1].pd, [3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(payload.p.m[0].sm.slice(0, 2), [2, 0]);
}

console.log('Pulse detail checks passed.');

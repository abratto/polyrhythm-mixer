#!/usr/bin/env node
/**
 * Unit checks for the experimental pulse-detail helpers and v6 → v7 payload
 * compatibility.
 */
import assert from 'node:assert/strict';
import {
    MAX_PULSE_DIVISION, clampPulseDivision, clampSubMask, pulseDivision,
    resizePulseDivisions, resetPulseDivisions, ensureSubMask, subMaskAt,
    hasSubHit, toggleSubHit, normalizeSubMasks
} from './pulse-detail.js';
import { migratePayload } from './share.js';

// Clamping keeps divisions inside 1..MAX.
assert.equal(clampPulseDivision(undefined), 1);
assert.equal(clampPulseDivision(0), 1);
assert.equal(clampPulseDivision(3), 3);
assert.equal(clampPulseDivision(99), MAX_PULSE_DIVISION);

// Resize preserves existing values and fills new pulses undivided.
{
    const state = { mainTeeth: 4, pulseDivisions: [3, 1, 2] };
    resizePulseDivisions(state);
    assert.deepEqual(state.pulseDivisions, [3, 1, 2, 1]);
    state.mainTeeth = 2;
    resizePulseDivisions(state);
    assert.deepEqual(state.pulseDivisions, [3, 1]);
    resetPulseDivisions(state);
    assert.deepEqual(state.pulseDivisions, [1, 1]);
    assert.equal(pulseDivision({}, 0), 1, 'Missing subdivisions default to undivided.');
    assert.equal(pulseDivision({ pulseDivisions: [1, 4] }, 3), 4, 'Pulse lookup wraps by frame.');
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

// Voice masks resize with the frame and normalize against each pulse division.
{
    const state = { mainTeeth: 3, pulseDivisions: [3, 2, 1] };
    const voice = { selected: [true], subMask: [6, 7] };
    const masks = ensureSubMask(voice, 3);
    assert.deepEqual(masks, [6, 7, 0]);
    normalizeSubMasks([voice], state);
    assert.deepEqual(voice.subMask, [6, 2, 0], 'Only legal sub-bits survive.');
    assert.equal(subMaskAt(voice, 1), 2);
    assert.equal(subMaskAt({}, 0), 0);
}

// v6 payloads migrate to v7 with no subdivisions and keep their data intact.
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
    assert.equal(payload.v, 7);
    assert.equal(payload.p.pd, undefined, 'Older saves simply have undivided pulses.');
    assert.deepEqual(payload.p.m[0].s, [0]);
    assert.deepEqual(payload.p.gl[0].v[0].s, [0, 2]);
}

console.log('Pulse detail checks passed.');

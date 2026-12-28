#!/usr/bin/env node
/**
 * Unit checks for live recording quantization, pattern application, and sessions.
 */
import assert from 'node:assert/strict';
import {
    quantizeToLaneGrid,
    applyLiveTake,
    createLiveRecorder
} from './live-record.js';

// Voice-cell snapping (nearest group cell).
assert.deepEqual(
    quantizeToLaneGrid({ pulseFloat: 0.9, frameTeeth: 12, groupCount: 6 }),
    { cellIndex: 0, cycleIndex: 0, localCell: 0, subSlot: 0, division: 1 }
);
assert.deepEqual(
    quantizeToLaneGrid({ pulseFloat: 1.2, frameTeeth: 12, groupCount: 6 }),
    { cellIndex: 1, cycleIndex: 0, localCell: 1, subSlot: 0, division: 1 }
);

// Sub-cell divisions snap to the nearest sub-slot, carrying over to the next cell.
assert.deepEqual(
    quantizeToLaneGrid({ pulseFloat: 1.0, frameTeeth: 12, groupCount: 6, division: 2 }),
    { cellIndex: 0, cycleIndex: 0, localCell: 0, subSlot: 1, division: 2 }
);
assert.deepEqual(
    quantizeToLaneGrid({ pulseFloat: 1.9, frameTeeth: 12, groupCount: 6, division: 2 }),
    { cellIndex: 1, cycleIndex: 0, localCell: 1, subSlot: 0, division: 2 }
);
assert.deepEqual(
    quantizeToLaneGrid({ pulseFloat: 1.5, frameTeeth: 12, groupCount: 4, division: 3 }),
    { cellIndex: 0, cycleIndex: 0, localCell: 0, subSlot: 2, division: 3 }
);

// Phase offset and phrase-cycle targeting.
assert.equal(
    quantizeToLaneGrid({ pulseFloat: 1, frameTeeth: 12, groupCount: 6, phase: 1 }).cellIndex,
    0
);
assert.deepEqual(
    quantizeToLaneGrid({ pulseFloat: 13, frameTeeth: 12, groupCount: 4, targetCycle: 1 }),
    { cellIndex: 4, cycleIndex: 1, localCell: 0, subSlot: 0, division: 1 }
);

// Following the playhead advances through phrase cycles and wraps after the last cycle.
assert.deepEqual(
    quantizeToLaneGrid({
        pulseFloat: 18.4, frameTeeth: 12, groupCount: 6, cycles: 2, followPlayhead: true
    }),
    { cellIndex: 9, cycleIndex: 1, localCell: 3, subSlot: 0, division: 1 }
);
assert.deepEqual(
    quantizeToLaneGrid({
        pulseFloat: 28, frameTeeth: 12, groupCount: 6, cycles: 2, followPlayhead: true
    }),
    { cellIndex: 2, cycleIndex: 0, localCell: 2, subSlot: 0, division: 1 }
);
assert.equal(quantizeToLaneGrid({ pulseFloat: NaN, frameTeeth: 12, groupCount: 6 }), null);

// Overdub writes onsets and sub-hits, remapping existing sub-hits to a new division.
{
    const lane = { groupCount: 2, cycles: 1, count: () => 2 };
    const voice = {
        selected: [false, false],
        pulseDivisions: [1, 2],
        subMask: [0, 1 << 1]
    };
    const summary = applyLiveTake({
        mode: 'overdub',
        events: [
            { lane, voice, cellIndex: 0, cycleIndex: 0, subSlot: 0, division: 1 },
            { lane, voice, cellIndex: 1, cycleIndex: 0, subSlot: 3, division: 4 }
        ]
    });
    assert.equal(voice.selected[0], true);
    assert.equal(voice.pulseDivisions[1], 4);
    assert.equal(voice.subMask[1], (1 << 2) | (1 << 3));
    assert.equal(summary.hits, 2);
    assert.equal(summary.touchedVoices, 1);
}

// Replace clears only the touched voice's target cycle; other cycles and voices survive.
{
    const lane = { groupCount: 2, cycles: 2, count: () => 4 };
    const voice = {
        selected: [true, true, true, true],
        pulseDivisions: [2, 2, 2, 2],
        subMask: [2, 2, 2, 2]
    };
    const otherVoice = {
        selected: [true, true, true, true],
        pulseDivisions: [1, 1, 1, 1],
        subMask: [0, 0, 0, 0]
    };
    applyLiveTake({
        mode: 'replace',
        events: [
            { lane, voice, cellIndex: 2, cycleIndex: 1, subSlot: 0, division: 1 }
        ]
    });
    assert.deepEqual(voice.selected, [true, true, true, false]);
    assert.deepEqual(voice.pulseDivisions, [2, 2, 1, 1]);
    assert.deepEqual(voice.subMask, [2, 2, 0, 0]);
    assert.deepEqual(otherVoice.selected, [true, true, true, true]);
}

// Recorder samples the target cycle at start, timestamps hits, and commits on finish.
{
    const lane = {
        id: 7,
        groupCount: 6,
        cycles: 2,
        phase: 0,
        cycleKey: 'grouping_7',
        count: () => 12
    };
    const voice = {
        selected: new Array(12).fill(false),
        pulseDivisions: new Array(12).fill(1),
        subMask: new Array(12).fill(0)
    };
    const state = {
        tempo: 120,
        mainTeeth: 12,
        audioCtx: { currentTime: 10.9 },
        audioStartTime: 10,
        followPlayhead: { grouping_7: false },
        visibleCycle: { grouping_7: 1 }
    };
    const commits = [];
    const recorder = createLiveRecorder({
        getState: () => state,
        getLanes: () => ({ grouping: [lane] }),
        onCommit: (summary) => commits.push(summary)
    });
    assert.equal(recorder.recording, false);
    assert.equal(recorder.recordHit({ lane, voice, voiceIndex: 0 }, 10.9), null);

    recorder.start({ quantize: 1, mode: 'overdub' });
    state.visibleCycle.grouping_7 = 0; // changing the visible cycle later must not move the take
    const event = recorder.recordHit({ lane, voice, voiceIndex: 0 }, 10.9);
    assert.equal(event.cellIndex, 9);
    assert.equal(event.cycleIndex, 1);
    assert.equal(recorder.hitCount, 1);

    const summary = recorder.finish();
    assert.equal(recorder.recording, false);
    assert.equal(summary.hits, 1);
    assert.equal(commits.length, 1);
    assert.equal(voice.selected[9], true);
    assert.equal(voice.selected[3], false);
    assert.equal(recorder.finish(), null);
}

// Following lanes capture hits across phrase cycles in timeline order.
{
    const lane = {
        id: 9,
        groupCount: 6,
        cycles: 2,
        phase: 0,
        cycleKey: 'grouping_9',
        count: () => 12
    };
    const voice = {
        selected: new Array(12).fill(false),
        pulseDivisions: new Array(12).fill(1),
        subMask: new Array(12).fill(0)
    };
    const state = {
        tempo: 120,
        mainTeeth: 12,
        audioCtx: { currentTime: 3.0666666667 },
        audioStartTime: 0,
        followPlayhead: { grouping_9: true },
        visibleCycle: { grouping_9: 0 }
    };
    const recorder = createLiveRecorder({ getState: () => state, getLanes: () => ({ grouping: [lane] }) });
    recorder.start({ quantize: 1, mode: 'overdub' });
    // First hit in cycle 0 (pulse 4.2 -> cell 2) and second in cycle 1 (pulse 18.4 -> cell 9).
    recorder.recordHit({ lane, voice, voiceIndex: 0 }, 4.2 / 6);
    recorder.recordHit({ lane, voice, voiceIndex: 0 }, 18.4 / 6);
    const summary = recorder.finish();
    assert.equal(summary.hits, 2);
    assert.equal(voice.selected[2], true, 'cycle 0 hit should land in phrase cell 2');
    assert.equal(voice.selected[9], true, 'cycle 1 hit should land in phrase cell 9');
    assert.equal(voice.selected[3], false, 'cycle 1 hit must not collapse into cycle 0');
}

// Cancel discards buffered hits.
{
    const lane = { id: 1, groupCount: 2, cycles: 1, phase: 0, cycleKey: 'g', count: () => 2 };
    const voice = { selected: [false, false], pulseDivisions: [1, 1], subMask: [0, 0] };
    const state = {
        tempo: 120,
        mainTeeth: 12,
        audioCtx: { currentTime: 1 },
        audioStartTime: 0,
        visibleCycle: { g: 0 }
    };
    const recorder = createLiveRecorder({ getState: () => state, getLanes: () => ({ grouping: [lane] }) });
    recorder.start();
    recorder.recordHit({ lane, voice, voiceIndex: 0 }, 1);
    recorder.cancel();
    assert.equal(recorder.recording, false);
    assert.equal(recorder.finish(), null);
    assert.deepEqual(voice.selected, [false, false]);
}

console.log('Live recording checks passed.');

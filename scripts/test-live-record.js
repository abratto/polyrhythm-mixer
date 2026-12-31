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
import { planCountIn, scheduleCountInClicks } from './record-count-in.js';
import {
    getFeelOffset, setFeelOffset, clampFeelOffset, remapFeelCellForDivision,
    pruneFeelCellForDivision, clearVoiceCellDetail, rotateCellHitMask, nudgeCellHits, nudgeAllCellHits
} from './pulse-detail.js';

{
    const stopped = planCountIn({
        now: 10.02, audioStartTime: 10, tempo: 120, lastScheduledQuarter: 0,
        bars: 1, startAtBeginning: true
    });
    assert.deepEqual(stopped, { startTime: 10, endTime: 12, quarterDuration: 0.5, beats: 4 });
    const running = planCountIn({
        now: 11.6, audioStartTime: 10, tempo: 120, lastScheduledQuarter: 4,
        bars: 2, startAtBeginning: false
    });
    assert.deepEqual(running, { startTime: 14, endTime: 18, quarterDuration: 0.5, beats: 8 });

    const oscillators = [];
    const makeGain = () => ({
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {}, disconnect() {}
    });
    const ctx = {
        currentTime: 10.02, destination: {},
        createGain: makeGain,
        createOscillator() {
            const oscillator = {
                frequency: { setValueAtTime() {} }, starts: [], stops: [],
                connect() {}, disconnect() {},
                start(time) { this.starts.push(time); },
                stop(time) { this.stops.push(time); }
            };
            oscillators.push(oscillator);
            return oscillator;
        }
    };
    const clicks = scheduleCountInClicks(ctx, stopped, 1);
    assert.deepEqual(oscillators.map(oscillator => oscillator.starts[0]), [10.045, 10.5, 11, 11.5]);
    clicks.cancel();
    assert.ok(oscillators.every(oscillator => oscillator.stops.at(-1) === ctx.currentTime),
        'Cancelling the count-in must stop every scheduled click.');
}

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

// Recorder maps pinned lanes by timeline position instead of writing to the pinned cycle.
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
        audioCtx: { currentTime: 13 },
        audioStartTime: 10,
        followPlayhead: { grouping_7: false },
        visibleCycle: { grouping_7: 1 }
    };
    const commits = [];
    const recorder = createLiveRecorder({
        getState: () => state,
        onCommit: (summary) => commits.push(summary)
    });
    assert.equal(recorder.recording, false);
    assert.equal(recorder.recordHit({ lane, voice, voiceIndex: 0 }, 13), null);

    recorder.start({ quantize: 1, mode: 'overdub' });
    state.visibleCycle.grouping_7 = 0; // changing the visible cycle later must not move the take
    const event = recorder.recordHit({ lane, voice, voiceIndex: 0 }, 13);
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

// Hits across phrase cycles land in timeline order even while the lane is pinned.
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
        followPlayhead: { grouping_9: false },
        visibleCycle: { grouping_9: 0 }
    };
    const recorder = createLiveRecorder({ getState: () => state });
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

// Preserve-feel quantization keeps the signed residual of the nearest snapped slot.
{
    const cellHit = quantizeToLaneGrid({
        pulseFloat: 2.4, frameTeeth: 12, groupCount: 6, preserveFeel: true
    });
    assert.equal(cellHit.cellIndex, 1);
    assert.equal(cellHit.feelOffset, 0.2);
    const subHit = quantizeToLaneGrid({
        pulseFloat: 2.4, frameTeeth: 12, groupCount: 6, division: 4, preserveFeel: true
    });
    assert.equal(subHit.cellIndex, 1);
    assert.equal(subHit.subSlot, 1);
    assert.equal(subHit.feelOffset, -0.05);
    const quantized = quantizeToLaneGrid({ pulseFloat: 2.4, frameTeeth: 12, groupCount: 6 });
    assert.equal('feelOffset' in quantized, false);
}

// Recorder timing=feel stores micro-timing offsets; timing=quantize clears them for touched slots.
{
    const lane = { id: 4, groupCount: 6, cycles: 1, phase: 0, cycleKey: 'g', count: () => 6 };
    const voice = {
        selected: new Array(6).fill(false),
        pulseDivisions: new Array(6).fill(1),
        subMask: new Array(6).fill(0),
        feelOffsets: new Array(6).fill(null)
    };
    const state = {
        tempo: 120, mainTeeth: 12, audioStartTime: 0,
        audioCtx: { currentTime: 0.4 },
        followPlayhead: { g: true }, visibleCycle: { g: 0 }
    };
    const recorder = createLiveRecorder({ getState: () => state });
    // pulseFloat = 0.4 / (1/6) = 2.4 -> rawCell 1.2 in a 6-group lane; cell 1 + 0.2 offset.
    recorder.start({ quantize: 1, mode: 'overdub', timing: 'feel' });
    const event = recorder.recordHit({ lane, voice, voiceIndex: 0 }, 0.4);
    assert.equal(event.feelOffset, 0.2);
    recorder.finish();
    assert.equal(voice.selected[1], true);
    assert.equal(getFeelOffset(voice, 1, 0), 0.2);
    assert.equal(getFeelOffset(voice, 0, 0), 0);

    recorder.start({ quantize: 1, mode: 'overdub', timing: 'quantize' });
    const quantizedEvent = recorder.recordHit({ lane, voice, voiceIndex: 0 }, 0.4);
    assert.equal(quantizedEvent.feelOffset, 0);
    recorder.finish();
    assert.equal(getFeelOffset(voice, 1, 0), 0);
    assert.equal(voice.feelOffsets[1], null);
}

// Sub-hit feel offsets + remapping/pruning helpers.
{
    const lane = { id: 5, groupCount: 6, cycles: 1, phase: 0, cycleKey: 'g', count: () => 6 };
    const voice = {
        selected: new Array(6).fill(false),
        pulseDivisions: new Array(6).fill(1),
        subMask: new Array(6).fill(0),
        feelOffsets: new Array(6).fill(null)
    };
    const state = {
        tempo: 120, mainTeeth: 12, audioStartTime: 0,
        audioCtx: { currentTime: 0.4 },
        followPlayhead: { g: true }, visibleCycle: { g: 0 }
    };
    const recorder = createLiveRecorder({ getState: () => state });
    recorder.start({ quantize: 4, mode: 'overdub', timing: 'feel' });
    recorder.recordHit({ lane, voice, voiceIndex: 0 }, 0.4);
    recorder.finish();
    assert.equal(voice.pulseDivisions[1], 4);
    assert.equal(voice.subMask[1], 1 << 1);
    assert.equal(getFeelOffset(voice, 1, 1), -0.05);

    // A sub-hit offset moves with its slot when division is coarse-mapped.
    setFeelOffset(voice, 6, 0, 2, 0.1);
    remapFeelCellForDivision(voice, 0, 4, 2);
    assert.equal(getFeelOffset(voice, 0, 1), 0.1);
    assert.equal(getFeelOffset(voice, 0, 2), 0);
    pruneFeelCellForDivision(voice, 0, 1);
    assert.equal(getFeelOffset(voice, 0, 1), 0);

    assert.equal(clampFeelOffset(2), 0.5);
    assert.equal(clampFeelOffset(-2), -0.5);
    assert.equal(clampFeelOffset(0), 0);
}

// Clear cell / Clear all cells also remove the onset's feel offset, restoring grid timing.
{
    const voice = {
        selected: [true, false],
        pulseDivisions: [4, 1],
        subMask: [1 << 1, 0],
        feelOffsets: [{ 0: 0.12, 1: -0.08 }, null]
    };
    clearVoiceCellDetail(voice, 2, 0);
    assert.equal(voice.selected[0], true, 'Clear cell keeps the onset hit');
    assert.equal(voice.pulseDivisions[0], 1);
    assert.equal(voice.subMask[0], 0);
    assert.equal(getFeelOffset(voice, 0, 0), 0, 'Clear cell removes onset feel offset');
    assert.equal(getFeelOffset(voice, 0, 1), 0, 'Clear cell removes sub-hit feel offset');
    assert.equal(voice.feelOffsets[0], null);
}

// Cell hit nudge rotates the full slot ring (onset + sub-hits), including ÷2.
{
    assert.deepEqual(rotateCellHitMask(true, 0, 2, 1),
        { onset: false, mask: 1 << 1, changed: true });
    assert.deepEqual(rotateCellHitMask(false, 1 << 1, 2, 1),
        { onset: true, mask: 0, changed: true });
    assert.deepEqual(rotateCellHitMask(true, (1 << 1) | (1 << 2), 4, 1),
        { onset: false, mask: (1 << 1) | (1 << 2) | (1 << 3), changed: true });
    assert.deepEqual(rotateCellHitMask(true, (1 << 1) | (1 << 2), 4, -1),
        { onset: true, mask: (1 << 1) | (1 << 3), changed: true });

    const voice = {
        selected: [true, false],
        pulseDivisions: [4, 4],
        subMask: [(1 << 1) | (1 << 2), 1 << 1],
        feelOffsets: [{ 0: 0.1, 1: -0.05, 2: 0.08 }, { 1: 0.03 }]
    };
    assert.equal(nudgeCellHits(voice, 2, 0, 1), true);
    assert.equal(voice.selected[0], false);
    assert.equal(voice.subMask[0], (1 << 1) | (1 << 2) | (1 << 3));
    assert.equal(voice.subMask[1], 1 << 1, 'other cells stay untouched');
    assert.deepEqual(voice.feelOffsets[0], { 1: 0.1, 2: -0.05, 3: 0.08 });
    assert.deepEqual(voice.feelOffsets[1], { 1: 0.03 });
    assert.equal(nudgeCellHits(voice, 2, 0, -1), true);
    assert.equal(voice.selected[0], true);
    assert.equal(voice.subMask[0], (1 << 1) | (1 << 2));
    assert.deepEqual(voice.feelOffsets[0], { 0: 0.1, 1: -0.05, 2: 0.08 });

    // A ÷2 cell with only its first subdivision selected moves across slots.
    const halfCell = { selected: [false], pulseDivisions: [2], subMask: [1 << 1], feelOffsets: [null] };
    assert.equal(nudgeCellHits(halfCell, 1, 0, 1), true);
    assert.equal(halfCell.selected[0], true);
    assert.equal(halfCell.subMask[0], 0);

    const noHits = { selected: [false], pulseDivisions: [4], subMask: [0], feelOffsets: [null] };
    assert.equal(nudgeCellHits(noHits, 1, 0, 1), false);

    const all = {
        selected: [true, false, false],
        pulseDivisions: [2, 4, 4],
        subMask: [0, 1 << 1, 0],
        feelOffsets: [null, { 1: 0.06 }, null]
    };
    assert.equal(nudgeAllCellHits(all, 3, 1), true);
    assert.equal(all.selected[0], false);
    assert.equal(all.subMask[0], 1 << 1);
    assert.equal(all.subMask[1], 1 << 2);
    assert.deepEqual(all.feelOffsets[1], { 2: 0.06 });
    assert.equal(all.subMask[2], 0, 'empty cells stay empty');
}

// Overdub leaves untouched cells' feel offsets intact; replace clears the touched cycle.
{
    const lane = { groupCount: 2, cycles: 2, count: () => 4 };
    const voice = {
        selected: [true, true, false, true],
        pulseDivisions: [1, 1, 1, 1],
        subMask: [0, 0, 0, 0],
        feelOffsets: [{ 0: 0.1 }, { 0: 0.2 }, null, { 0: -0.15 }]
    };
    applyLiveTake({
        mode: 'overdub',
        events: [{ lane, voice, cellIndex: 3, cycleIndex: 1, subSlot: 0, division: 1, feelOffset: 0.05 }]
    });
    assert.equal(getFeelOffset(voice, 0, 0), 0.1);
    assert.equal(getFeelOffset(voice, 1, 0), 0.2);
    assert.equal(getFeelOffset(voice, 3, 0), 0.05);

    applyLiveTake({
        mode: 'replace',
        events: [{ lane, voice, cellIndex: 2, cycleIndex: 1, subSlot: 0, division: 1, feelOffset: -0.1 }]
    });
    assert.equal(getFeelOffset(voice, 0, 0), 0.1, 'untouched cycle keeps its offsets');
    assert.equal(getFeelOffset(voice, 2, 0), -0.1);
    assert.equal(getFeelOffset(voice, 3, 0), 0, 'replace clears offsets in the touched cycle');
}

console.log('Live recording checks passed.');

/**
 * Session-only history for voice patterns and grouping lanes.
 * Snapshots retain lane/channel objects so undo does not reset mixer settings.
 */
export function createPatternHistory({ lanes, state, channels, container, button, onRestore }) {
    const history = [];
    let gesture = null;
    let suspended = false;
    let generation = 0;

    const copyPattern = (voice) => ({
        selected: [...voice.selected],
        pulseDivisions: [...(voice.pulseDivisions || [])],
        subMask: [...(voice.subMask || [])],
        feelOffsets: structuredClone(voice.feelOffsets || []),
        nudgeOffset: voice.nudgeOffset || 0
    });
    const capture = () => ({
        generation,
        order: [...lanes.grouping],
        projectedVoice: state.projectedVoice ? { ...state.projectedVoice } : null,
        entries: lanes.grouping.map(lane => ({
            lane,
            groupCount: lane.groupCount,
            cycles: lane.cycles,
            phase: lane.phase,
            linked: lane.linked,
            follow: state.followPlayhead[lane.cycleKey],
            visible: state.visibleCycle[lane.cycleKey],
            voices: lane.voices.map(voice => ({ voice, pattern: copyPattern(voice) }))
        }))
    });
    const signature = snapshot => JSON.stringify(snapshot.entries.map(entry => ({
        id: entry.lane.id,
        groupCount: entry.groupCount,
        cycles: entry.cycles,
        phase: entry.phase,
        linked: entry.linked,
        patterns: entry.voices.map(item => item.pattern)
    })));
    const sync = () => { button.disabled = suspended || history.length === 0; };
    const commit = before => {
        if (!before || before.generation !== generation || suspended || signature(before) === signature(capture())) return;
        history.push(before);
        if (history.length > 50) history.shift();
        sync();
    };
    const clear = () => { generation++; history.length = 0; gesture = null; sync(); };
    const undo = () => {
        if (suspended || !history.length) return;
        const before = history.pop();
        const current = new Set(lanes.grouping);
        const restored = before.order.filter(lane => !current.has(lane));
        for (const lane of lanes.grouping) {
            if (before.order.includes(lane)) continue;
            delete state.followPlayhead[lane.cycleKey];
            delete state.visibleCycle[lane.cycleKey];
        }
        lanes.grouping = [...before.order];
        for (const entry of before.entries) {
            const { lane } = entry;
            lane.groupCount = entry.groupCount;
            lane.cycles = entry.cycles;
            lane.phase = entry.phase;
            lane.linked = entry.linked;
            for (const { voice, pattern } of entry.voices) {
                Object.assign(voice, structuredClone(pattern));
            }
            if (restored.includes(lane)) {
                state.followPlayhead[lane.cycleKey] = entry.follow;
                state.visibleCycle[lane.cycleKey] = entry.visible;
            }
        }
        channels.groupingVoices = lanes.grouping.flatMap(lane => lane.voiceChannels);
        if (!state.projectedVoice && restored.some(lane => lane.cycleKey === before.projectedVoice?.laneKey)) {
            state.projectedVoice = before.projectedVoice;
        }
        onRestore();
        sync();
    };

    container.addEventListener('pointerdown', event => {
        if (!suspended && event.button === 0 && event.target.closest('.voice-steps .step-btn')) {
            gesture = capture();
        }
    }, true);
    const finishGesture = () => {
        if (!gesture) return;
        const before = gesture;
        gesture = null;
        commit(before);
    };
    window.addEventListener('pointerup', finishGesture);
    window.addEventListener('pointercancel', finishGesture);
    for (const type of ['click', 'change', 'contextmenu', 'keydown']) {
        container.addEventListener(type, event => {
            if (suspended) return;
            if (type === 'keydown' && !(['Enter', ' '].includes(event.key) &&
                event.target.closest('.voice-steps .step-btn'))) return;
            const before = capture();
            setTimeout(() => commit(before), 0);
        }, true);
    }
    button.addEventListener('click', undo);
    document.addEventListener('keydown', event => {
        if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey ||
            event.key.toLowerCase() !== 'z' || event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
        if (!suspended && history.length) {
            event.preventDefault();
            undo();
        }
    });
    sync();
    return {
        capture,
        commit,
        clear,
        setSuspended(value) { suspended = value; sync(); }
    };
}

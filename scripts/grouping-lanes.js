/**
 * grouping-lanes.js — Rhythm Tracks grouping lanes.
 *
 * Replaces the fixed Meter A/B Phrase lanes with a dynamic list of equal
 * groupings of the master cycle. A lane with N groups shows N step boxes per
 * cycle (one per group) and fires once per group. Each lane is a full
 * multi-voice phrase lane: + Voice, per-voice instrument/volume/solo/mute,
 * nudge, random/reverse, copy/paste, and a phrase cycle length.
 *
 * The default list is two lanes representing the chosen polyrhythm (A and B
 * groupings). Extra groupings — any divisor of the frame — can be added with
 * "+ Grouping".
 *
 * Lane objects are shaped to reuse the existing phrase-lane renderer
 * (buildMultiVoiceLane via buildLane); this module owns their DOM, channels,
 * and pattern lifecycle.
 */
import { getActivePhraseStep, isOnQuarter, quarterBeatPeriod, lcm } from './math.js';
import { createVoiceChannel } from './channels.js';
import { buildLane, unobserveGroupingWraps } from './lanes.js';
import { clearProjectionForLane, refreshProjectionUI } from './projection.js';
import { ensureVoicePulseDetail, resetVoicePulseDetail } from './pulse-detail.js';
import { liveKeyForSlot } from './live-play.js';

// Grouping lane colors are theme-driven: each slot references a --glane-N
// custom property so the lane accent (and its labels) resolve against the
// active theme. The :root defaults match the original neon palette; flag
// themes override them with flag-derived tints.
const COLORS = ['var(--glane-1)', 'var(--glane-2)', 'var(--glane-3)', 'var(--glane-4)', 'var(--glane-5)', 'var(--glane-6)', 'var(--glane-7)', 'var(--glane-8)'];
const MAX_CYCLES = 8;
const DEFAULT_SOUND = 'shaker';
const PULSE_GRID_COLOR = '#ff9100';
const LINK_COLORS = { P: PULSE_GRID_COLOR, A: COLORS[0], B: COLORS[1] };

let _deps = null;
let _nextId = 0;
let _colorCursor = 0;
let _activeLaneId = null;

/** Group counts available for a frame: every divisor of `frame`, including 1
    (the whole master cycle as a single group). */
export function divisorsForGroups(frame) {
    const out = [];
    if (!Number.isInteger(frame) || frame < 1) return out;
    for (let d = 1; d <= frame; d++) {
        if (frame % d === 0) out.push(d);
    }
    return out;
}

function nearestValue(values, target) {
    if (!values.length) return target;
    return values.reduce((best, v) => Math.abs(v - target) < Math.abs(best - target) ? v : best, values[0]);
}

function makeVoice() {
    return {
        selected: [],
        pulseDivisions: [], // per-phrase-cell subdivision counts (one per group per cycle)
        subMask: [], // per-phrase-cell sub-hit bitmasks
        feelOffsets: [], // sparse per-phrase-cell micro-timing offsets (slot -> fraction of cell)
        buttons: [],
        nudgeOffset: 0,
        channel: null,
        railCollapsed: true
    };
}

/** Builds a lane object shaped for the multi-voice phrase renderer. */
function makeLane(state, { groupCount, cycles = 1, linked = null, color = null, defaultSound = DEFAULT_SOUND }) {
    const id = _nextId++;
    const lane = {
        id,
        groupCount,
        cycles,
        linked,
        defaultSound,
        // Offset: which pulse within the group the grouping starts on
        // (0..groupSize-1). Only meaningful when groupSize > 1.
        phase: 0,
        color: color || COLORS[_colorCursor++ % COLORS.length],
        cycleKey: `grouping_${id}`,
        channelPrefix: `grouping_${id}`,
        className: 'grouping-btn',
        groupingOverlay: true,
        stepId: `grouping-${id}-step`,
        kind: 'phrase',
        isMultiVoice: true,
        allowVoiceNudge: true,
        // Group nudge / lane clear / random / reverse live in the per-voice rail,
        // not in the lane toolbar.
        allowGroupNudge: false,
        voices: [],
        voiceChannels: [],
        onRemoveVoice: null,
        titleEl: null,
        descriptionEl: null,
        infoBtn: null,
        container: null,
        addVoiceBtn: null,
        clearBtn: null,
        rootEl: null,
        groupSelect: null,
        cyclesSelect: null,
        _lastStep: -1
    };
    // Derived values read lane.groupCount/cycles live.
    lane.count = () => lane.groupCount * lane.cycles;
    lane.displayVoiceNumber = () => (_deps?.lanes.grouping.indexOf(lane) ?? -1) + 1;
    lane.stepsPerCycle = () => lane.groupCount;
    lane.totalCycles = () => lane.cycles;
    lane.groupSize = () => state.mainTeeth / lane.groupCount;
    lane.label = () => `${lane.groupCount} ${lane.groupCount === 1 ? 'group' : 'groups'}`;
    lane.description = () => {
        const size = groupSizeFor(state, lane.groupCount);
        const groups = `${lane.groupCount} ${lane.groupCount === 1 ? 'group' : 'groups'} of ${size} ${size === 1 ? 'pulse' : 'pulses'} per master cycle`;
        const cycles = `${lane.count()} steps across ${lane.cycles} ${lane.cycles === 1 ? 'cycle' : 'cycles'}`;
        const offset = size > 1
            ? ` Each box is one group, split into its ${size} pulses; the highlighted segment is where the grouping starts (Offset ${lane.phase + 1}/${size}). Nudge Offset ← → to slide the grouping within its group.`
            : ` Each box is one pulse.`;
        return `${groups} • ${cycles}.${offset}`;
    };
    // Multi-pulse group boxes are left unnumbered (the underlay start label
    // carries the count); pulse-grid voices (groupSize === 1) render a plain
    // grid and put their pulse number directly in the button.
    lane.textForStep = (i) => {
        const size = state.mainTeeth / lane.groupCount;
        return size === 1 ? String((i % lane.groupCount) + 1) : '';
    };
    // Pulse segments drawn inside each group cell, with the offset marking the
    // grouping's start pulse.
    lane.stepSlices = () => groupSizeFor(state, lane.groupCount);
    lane.stepPhase = () => lane.phase;
    lane.isBar = i => (i % lane.groupCount) === 0;
    lane.isBeat = i => isOnQuarter((i * (state.mainTeeth / lane.groupCount) + lane.phase) % state.mainTeeth, state.mainTeeth);
    lane.beatPeriod = () => quarterBeatPeriod(lane.groupCount);
    return lane;
}

/** Pulses per group for a lane (mainTeeth / groupCount), at least 1. */
function groupSizeFor(state, groupCount) {
    if (!Number.isInteger(groupCount) || groupCount <= 0) return 1;
    const size = Math.round(state.mainTeeth / groupCount);
    return size >= 1 ? size : 1;
}

/** Keeps lane.phase within 0..groupSize-1 after a grouping or frame change. */
function normalizePhase(lane) {
    const size = groupSizeFor(_deps.state, lane.groupCount);
    if (size < 2) { lane.phase = 0; return; }
    const p = Math.round(lane.phase) || 0;
    lane.phase = ((p % size) + size) % size;
}

/** Shifts a lane's grouping start by one pulse (wrapping within the group). */
function shiftPhase(lane, direction) {
    const size = groupSizeFor(_deps.state, lane.groupCount);
    if (size < 2) return;
    lane.phase = ((lane.phase + direction) % size + size) % size;
    rebuildGroupingLane(lane);
}

/** Tracks which voice lane was last interacted with so new voices can inherit
 * its grouping/timing settings (grouping, phrase length, offset). */
function markActiveLaneFromEvent(event) {
    if (!_deps) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const row = target.closest('.grouping-lane-row');
    if (!row || !_deps.container?.contains(row)) return;
    const id = Number(row.dataset.groupingId);
    if (Number.isInteger(id) && _deps.lanes.grouping.some(l => l.id === id)) {
        _activeLaneId = id;
    }
}

/** Creates a voice + channel on a lane and renders it. */
export function addGroupingVoice(lane) {
    if (!_deps) return null;
    const voice = makeVoice();
    voice.selected = new Array(lane.count()).fill(false);
    // First voice on a linked A/B lane carries the canonical meter pulse (every
    // group onset) — the role the removed wheel lanes played. Other lanes keep
    // the old phrase-lane default: the first voice starts on step 1.
    if (lane.voices.length === 0 && voice.selected.length > 0) {
        if (lane.linked === 'A' || lane.linked === 'B') voice.selected.fill(true);
        else voice.selected[0] = true;
    }
    const voiceIndex = lane.voices.length;
    ensureVoicePulseDetail(voice, lane.count());
    lane.voices.push(voice);

    const channel = createVoiceChannel(lane.container, voiceIndex, lane.channelPrefix,
        { [lane.channelPrefix]: lane.defaultSound || DEFAULT_SOUND }, 0.5);
    voice.channel = channel;
    // If the row already exists (rebuild ordering), place its M/S in the header.
    voice._mountHeadMix?.(channel);
    lane.voiceChannels.push(channel);
    _deps.channels.groupingVoices.push(channel);
    return voice;
}

/** Removes a voice's channel when its sequencer row is removed. */
function removeVoiceChannel(lane, voiceIndex) {
    lane.voiceChannels.splice(voiceIndex, 1);
    // Rebuild the flat list from every lane to stay consistent after re-indexing.
    _deps.channels.groupingVoices = _deps.lanes.grouping.flatMap(l => l.voiceChannels);
}

/** Resizes every voice's pattern to the lane's current length. */
function resizeLaneVoices(lane, { fillNew = false } = {}) {
    const length = lane.count();
    lane.voices.forEach(voice => {
        const old = voice.selected;
        const next = new Array(length).fill(fillNew);
        const copy = Math.min(old.length, length);
        for (let i = 0; i < copy; i++) next[i] = old[i];
        voice.selected = next;
        ensureVoicePulseDetail(voice, lane.count());
        voice.nudgeOffset = 0;
    });
}

/** Resets a lane's voices to the default pattern. Linked A/B lanes carry the
    canonical meter pulse (every group onset of voice 1 — the role the removed
    Meter A/B wheel lanes used to play); other lanes start with step 1 tapped. */
function resetLaneVoicesToDefault(lane) {
    const length = lane.count();
    const isPulseLane = lane.linked === 'A' || lane.linked === 'B';
    lane.voices.forEach((voice, i) => {
        voice.selected = new Array(length).fill(isPulseLane && i === 0);
        if (!isPulseLane && i === 0 && length > 0) voice.selected[0] = true;
        resetVoicePulseDetail(voice, lane.count());
        voice.nudgeOffset = 0;
    });
}

/** Builds the matrix-row + toolbar + grid for one grouping lane. */
function buildLaneRow(lane, state) {
    const row = document.createElement('div');
    row.className = 'matrix-row grouping-lane-row';
    row.style.setProperty('--lane-accent', lane.color);
    row.dataset.groupingId = String(lane.id);

    // Grouping selector
    const gGroup = document.createElement('div');
    gGroup.className = 'control-group lane-meter-select grouping-count-group';
    const gLabel = document.createElement('label');
    gLabel.textContent = 'Grouping';
    gLabel.style.color = lane.color;
    const gSel = document.createElement('select');
    gSel.className = 'grouping-count-select';
    gSel.title = 'Number of equal groups in the master cycle';
    divisorsForGroups(state.mainTeeth).forEach(d => {
        const opt = document.createElement('option');
        opt.value = String(d);
        opt.textContent = `${d} ${d === 1 ? 'group' : 'groups'}`;
        gSel.appendChild(opt);
    });
    gSel.value = String(lane.groupCount);
    gSel.addEventListener('change', () => {
        lane.groupCount = parseInt(gSel.value, 10);
        lane.linked = null;
        normalizePhase(lane);
        resizeLaneVoices(lane, { fillNew: false });
        // New cell meanings → reset cell detail to atomic.
        lane.voices.forEach(voice => resetVoicePulseDetail(voice, lane.count()));
        rebuildGroupingLane(lane);
    });
    gGroup.append(gLabel, gSel);

    // Phrase length (cycles)
    const cGroup = document.createElement('div');
    cGroup.className = 'control-group lane-meter-select grouping-cycles-group';
    const cLabel = document.createElement('label');
    cLabel.textContent = 'Phrase Length';
    cLabel.style.color = lane.color;
    const cSel = document.createElement('select');
    cSel.className = 'grouping-cycles-select';
    cSel.title = 'Number of master cycles this grouping spans';
    for (let c = 1; c <= MAX_CYCLES; c++) {
        const opt = document.createElement('option');
        opt.value = String(c);
        opt.textContent = `${c} ${c === 1 ? 'cycle' : 'cycles'}`;
        cSel.appendChild(opt);
    }
    cSel.value = String(lane.cycles);
    cSel.addEventListener('change', () => {
        lane.cycles = parseInt(cSel.value, 10);
        resizeLaneVoices(lane, { fillNew: false });
        rebuildGroupingLane(lane);
    });
    cGroup.append(cLabel, cSel);

    // Offset nudge: shifts which pulse within the group the grouping starts on.
    // Visualized by the highlighted slice inside each group cell.
    const offsetSize = groupSizeFor(state, lane.groupCount);
    let oGroup = null;
    if (offsetSize >= 2) {
        oGroup = document.createElement('div');
        oGroup.className = 'control-group lane-meter-select grouping-offset-group';
        const oLabel = document.createElement('label');
        oLabel.textContent = 'Offset';
        oLabel.style.color = lane.color;
        const nudge = document.createElement('div');
        nudge.className = 'grouping-offset-nudge';
        const oPrev = document.createElement('button');
        oPrev.type = 'button';
        oPrev.className = 'voice-nudge-btn grouping-offset-prev';
        oPrev.textContent = '←';
        oPrev.title = 'Shift the grouping start left';
        oPrev.addEventListener('click', () => shiftPhase(lane, -1));
        const oVal = document.createElement('span');
        oVal.className = 'grouping-offset-value';
        oVal.textContent = `${lane.phase + 1}/${offsetSize}`;
        const oNext = document.createElement('button');
        oNext.type = 'button';
        oNext.className = 'voice-nudge-btn grouping-offset-next';
        oNext.textContent = '→';
        oNext.title = 'Shift the grouping start right';
        oNext.addEventListener('click', () => shiftPhase(lane, 1));
        nudge.append(oPrev, oVal, oNext);
        oGroup.append(oLabel, nudge);
    }

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'remove-voice-btn';
    removeBtn.textContent = 'Remove track';
    removeBtn.classList.add('remove-track-btn');
    removeBtn.title = 'Remove this grouping lane';
    removeBtn.addEventListener('click', () => {
        const idx = _deps.lanes.grouping.indexOf(lane);
        if (idx >= 0) removeGroupingLane(idx);
    });
    lane._removeTrackButton = removeBtn;

    // Track-level controls (grouping, phrase length, offset) live in the
    // lane's collapsible rail sub-row alongside the per-voice mix/pattern
    // controls, rather than as an always-visible toolbar above the grid. The
    // rail is built later by buildLane → buildVoiceButtons, so stash a mount
    // hook that buildVoiceButtons calls for the lane's first voice.
    const groupControls = document.createElement('div');
    groupControls.className = 'grouping-controls';
    groupControls.append(gGroup, cGroup);
    if (oGroup) groupControls.appendChild(oGroup);
    lane._groupControls = groupControls;
    lane._mountGroupControls = (mount) => { mount.appendChild(groupControls); };

    // Row reorder controls (up/down) live in the always-visible header mix
    // controls, so they remain usable whether the rail is collapsed or open.
    const reorderControls = document.createElement('div');
    reorderControls.className = 'voice-reorder-controls';
    reorderControls.setAttribute('role', 'group');
    reorderControls.setAttribute('aria-label', 'Reorder voice');
    const moveUpBtn = document.createElement('button');
    moveUpBtn.type = 'button';
    moveUpBtn.className = 'voice-reorder-btn voice-reorder-up';
    moveUpBtn.textContent = '\u2191';
    moveUpBtn.title = 'Move voice up';
    moveUpBtn.setAttribute('aria-label', 'Move voice up');
    moveUpBtn.addEventListener('click', () => moveGroupingLane(lane, -1));
    const moveDownBtn = document.createElement('button');
    moveDownBtn.type = 'button';
    moveDownBtn.className = 'voice-reorder-btn voice-reorder-down';
    moveDownBtn.textContent = '\u2193';
    moveDownBtn.title = 'Move voice down';
    moveDownBtn.setAttribute('aria-label', 'Move voice down');
    moveDownBtn.addEventListener('click', () => moveGroupingLane(lane, 1));
    reorderControls.append(moveUpBtn, moveDownBtn);
    lane._reorderControls = reorderControls;
    lane._reorderUpButton = moveUpBtn;
    lane._reorderDownButton = moveDownBtn;

    const viewActions = document.createElement('div');
    viewActions.className = 'lane-view-actions';
    const infoBtn = document.createElement('button');
    infoBtn.type = 'button';
    infoBtn.className = 'lane-info-btn';
    infoBtn.textContent = '?';
    infoBtn.setAttribute('aria-label', 'Show grouping lane explanation');
    viewActions.appendChild(infoBtn);

    // Cycle nav + help live in the row header (next to the voice picker / S / M)
    // so the grouping lane needs no separate toolbar row and rows sit as tight
    // as the Rhythm Track rows. buildVoiceButtons mounts this container.
    lane._headerViewControls = viewActions;
    lane._mountHeaderViewControls = (nav) => { viewActions.insertBefore(nav, infoBtn); };

    const descriptionEl = document.createElement('div');
    descriptionEl.className = 'lane-description';
    descriptionEl.hidden = true;
    row.appendChild(descriptionEl);

    const grid = document.createElement('div');
    grid.className = 'sequencer-container';
    row.appendChild(grid);

    lane.rootEl = row;
    lane.container = grid;
    // No per-lane + Voice: a single + Voice sits below the whole grouping list
    // (see buildGroupingLanes), mirroring the Master lane.
    lane.addVoiceBtn = null;
    // No lane-level clearBtn: it would make ensureGroupNudgeControl / the lane
    // edit controls mount above the grid again. Per-voice controls cover this.
    lane.clearBtn = null;
    lane.groupNudgeControl = null;
    lane.descriptionEl = descriptionEl;
    lane.infoBtn = infoBtn;
    lane.groupSelect = gSel;
    lane.cyclesSelect = cSel;
    lane.onRemoveVoice = (voiceIndex) => removeVoiceChannel(lane, voiceIndex);

    infoBtn.addEventListener('click', () => {
        const show = descriptionEl.hidden;
        descriptionEl.hidden = !show;
        infoBtn.setAttribute('aria-expanded', String(show));
    });

    return row;
}

/** Rebuilds every grouping lane's DOM. */
/** Appends the single + Voice button that adds a new grouping lane. */
function appendAddVoiceButton(container) {
    const addVoiceBtn = document.createElement('button');
    addVoiceBtn.type = 'button';
    addVoiceBtn.className = 'add-voice-btn';
    addVoiceBtn.textContent = '+ Voice';
    addVoiceBtn.title = 'Add a new grouping voice lane';
    addVoiceBtn.addEventListener('click', () => addGroupingLane());
    container.appendChild(addVoiceBtn);
}

/**
 * Builds (or rebuilds in place) a single lane's DOM. Used both for the full
 * list build and for targeted rebuilds when only one lane's grouping/cycles
 * change — avoiding a teardown/recreate of every lane's step grid.
 */
function renderLaneRow(lane, index) {
    const { state, container } = _deps;
    lane._lastStep = -1;
    if (lane.voices.length === 0) addGroupingVoice(lane);
    lane.voices.forEach(v => {
        ensureVoicePulseDetail(v, lane.count());
        v._currentIndex = undefined;
    });
    // Capture the previous row before buildLaneRow overwrites lane.rootEl.
    const oldRow = lane.rootEl;
    // Detach old wrapping grids from the shared ResizeObserver before the
    // row is replaced; the callback should not be the only cleanup path.
    if (oldRow) unobserveGroupingWraps(oldRow);
    // Preserve each voice's expand/collapse state across rebuilds: changing a
    // grouping/threshold control rebuilds the lane, and the rail must stay open
    // unless the user explicitly toggled it. New voices default to collapsed.
    const collapsedBefore = oldRow
        ? Array.from(oldRow.querySelectorAll('.voice-row .lane-label-area'))
            .map(el => el.classList.contains('rail-collapsed'))
        : [];
    lane.voices.forEach((v, vi) => {
        if (v.railCollapsed === undefined) v.railCollapsed = true;
        if (collapsedBefore[vi] !== undefined) v.railCollapsed = collapsedBefore[vi];
    });
    const row = buildLaneRow(lane, state);
    if (oldRow && oldRow.parentElement === container) {
        oldRow.replaceWith(row);
    } else {
        container.appendChild(row);
    }
    lane._afterBuild = () => {
        const currentIndex = _deps.lanes.grouping.indexOf(lane);
        if (currentIndex >= 0) refreshLaneRowLabels(lane, currentIndex, _deps.lanes.grouping.length);
    };
    buildLane(lane, state);
}

/** Refreshes a lane row's positional voice labels and reorder button states. */
function refreshLaneRowLabels(lane, index, total) {
    // Label each lane's (single) voice by lane number so the list reads
    // "Voice 1, Voice 2, …" across lanes rather than "Voice 1" in every lane.
    const firstLabel = lane.container.querySelector('.voice-row .voice-label');
    if (firstLabel) {
        firstLabel.textContent = `Voice ${index + 1}`;
        firstLabel.dataset.compactLabel = String(index + 1);
        const voiceRow = firstLabel.closest('.voice-row');
        const identity = firstLabel.closest('.identity-group');
        const liveKey = liveKeyForSlot(index);
        let keyBadge = identity?.querySelector('.live-key-badge') || null;
        if (!liveKey) {
            keyBadge?.remove();
            if (voiceRow) delete voiceRow.dataset.liveKey;
        } else {
            if (!keyBadge && identity) {
                keyBadge = document.createElement('kbd');
                keyBadge.className = 'live-key-badge';
                keyBadge.setAttribute('aria-hidden', 'true');
            }
            if (keyBadge && identity) {
                keyBadge.textContent = liveKey;
                if (keyBadge.parentElement !== identity || keyBadge.previousElementSibling !== firstLabel) {
                    firstLabel.insertAdjacentElement('afterend', keyBadge);
                }
                if (voiceRow) voiceRow.dataset.liveKey = liveKey;
            }
        }
        const rail = firstLabel.closest('.lane-label-area');
        const instrument = rail.querySelector('.voice-instrument-select');
        instrument.title = `${firstLabel.textContent} instrument: ${instrument.selectedOptions[0]?.textContent || 'instrument'}`;
        const audition = rail.querySelector('.voice-audition-btn');
        audition.title = `Play ${firstLabel.textContent} instrument`;
        audition.setAttribute('aria-label', audition.title);
        rail.title = `${firstLabel.textContent}: ${instrument.selectedOptions[0]?.textContent || 'instrument'}`;
        const editor = rail.querySelector('.mobile-voice-editor');
        if (editor) {
            const editorName = `${lane.label()} · ${firstLabel.textContent}`;
            editor.querySelector('.mobile-editor-title').textContent = editorName;
            editor.setAttribute('aria-label', `${editorName} editor`);
        }
        const clear = rail.querySelector('.compact-clear-btn');
        if (clear) {
            clear.title = `Clear voice ${index + 1}`;
            clear.setAttribute('aria-label', clear.title);
        }
        const remove = rail.querySelector('.compact-delete-btn');
        if (remove) {
            remove.title = `Remove grouping track ${index + 1}`;
            remove.setAttribute('aria-label', remove.title);
        }
    }
    lane.container.querySelectorAll('[title], [aria-label]').forEach((el) => {
        for (const attr of ['title', 'aria-label']) {
            if (!el.hasAttribute(attr)) continue;
            el.setAttribute(attr, el.getAttribute(attr).replace(/\b(voice) \d+/gi, (_, word) => `${word} ${index + 1}`));
        }
    });
    const editorScope = lane.container.querySelector('.pulse-editor-voice-current');
    if (editorScope) editorScope.textContent = `Voice ${index + 1}`;
    const voiceName = `Voice ${index + 1}`;
    const up = lane._reorderUpButton;
    if (up) {
        up.disabled = index <= 0;
        up.title = `Move ${voiceName} up`;
        up.setAttribute('aria-label', up.title);
    }
    const down = lane._reorderDownButton;
    if (down) {
        down.disabled = index >= total - 1;
        down.title = `Move ${voiceName} down`;
        down.setAttribute('aria-label', down.title);
    }
}

/** Moves a grouping lane one row up or down without touching its pattern,
 * timing, channel, or state keys. DOM rows are reordered in place so focus,
 * open editors, and scroll position stay intact. */
export function moveGroupingLane(laneOrId, direction) {
    if (!_deps) return false;
    const { lanes, channels, container } = _deps;
    const list = lanes.grouping;
    const from = typeof laneOrId === 'number'
        ? list.findIndex(lane => lane.id === laneOrId)
        : list.indexOf(laneOrId);
    if (from < 0) return false;
    const step = direction < 0 ? -1 : 1;
    const to = from + step;
    if (to < 0 || to >= list.length) return false;
    const [lane] = list.splice(from, 1);
    list.splice(to, 0, lane);
    const active = document.activeElement;
    const restoreActive = active instanceof HTMLElement && container.contains(active) ? active : null;
    const addBtn = Array.from(container.children)
        .find(child => child.classList?.contains('add-voice-btn')) || null;
    list.forEach((item, index) => {
        if (item.rootEl) {
            if (addBtn && addBtn.parentElement === container) container.insertBefore(item.rootEl, addBtn);
            else container.appendChild(item.rootEl);
            refreshLaneRowLabels(item, index, list.length);
        }
    });
    channels.groupingVoices = list.flatMap(l => l.voiceChannels);
    if (typeof _deps.onChange === 'function') _deps.onChange();
    if (restoreActive?.isConnected) {
        if (!restoreActive.disabled) restoreActive.focus({ preventScroll: true });
        else {
            const fallback = restoreActive.closest('.grouping-lane-row')?.querySelector('.voice-reorder-btn:not(:disabled)');
            fallback?.focus({ preventScroll: true });
        }
    }
    return true;
}

/** Rebuilds only the given lane (keeps the other lanes' DOM untouched). */
function rebuildGroupingLane(lane) {
    if (!_deps) return;
    const index = _deps.lanes.grouping.indexOf(lane);
    if (index < 0) return;
    renderLaneRow(lane, index);
    updateFullPatternCycles();
    refreshProjectionUI();
    if (typeof _deps.onChange === 'function') _deps.onChange();
}

export function buildGroupingLanes() {
    if (!_deps) return;
    const { lanes, container } = _deps;
    unobserveGroupingWraps(container);
    container.innerHTML = '';
    lanes.grouping.forEach((lane, index) => renderLaneRow(lane, index));
    if (lanes.grouping.length === 0) {
        const hint = document.createElement('div');
        hint.className = 'grouping-empty-hint';
        hint.textContent = 'No voices — add one below, or pick a meter to restore the default voices.';
        container.appendChild(hint);
    }
    // A single + Voice at the bottom of the list adds a new grouping lane —
    // mirroring the Master lane's one + Voice button.
    appendAddVoiceButton(container);
    _lastSyncedFrame = _deps.state.mainTeeth;
    updateFullPatternCycles();
    refreshProjectionUI();
    if (typeof _deps.onChange === 'function') _deps.onChange();
}

/** Initializes the dynamic grouping lane list (defaults to the A and B groupings). */
export function initGroupingLanes(deps) {
    _deps = deps;
    _nextId = 0;
    _colorCursor = 2;
    deps.lanes.grouping = [];
    const frame = deps.state.A && deps.state.B ? lcm(deps.state.A, deps.state.B) : 1;
    const p = makeLane(deps.state, { groupCount: frame, linked: 'P', color: LINK_COLORS.P, defaultSound: 'clap' });
    const a = makeLane(deps.state, { groupCount: deps.state.A || 6, linked: 'A', color: LINK_COLORS.A });
    const b = makeLane(deps.state, { groupCount: deps.state.B || 4, linked: 'B', color: LINK_COLORS.B });
    deps.lanes.grouping.push(p, a, b);
    _activeLaneId = p.id;
    if (deps.container && !deps.container.dataset.activeLaneWired) {
        deps.container.dataset.activeLaneWired = '1';
        deps.container.addEventListener('pointerdown', markActiveLaneFromEvent, true);
        deps.container.addEventListener('focusin', markActiveLaneFromEvent, true);
    }
    ensureCycleKeys(deps);
    buildGroupingLanes();
}

function ensureCycleKeys(deps) {
    deps.lanes.grouping.forEach(lane => {
        if (deps.state.followPlayhead[lane.cycleKey] === undefined) deps.state.followPlayhead[lane.cycleKey] = true;
        if (deps.state.visibleCycle[lane.cycleKey] === undefined) deps.state.visibleCycle[lane.cycleKey] = 0;
    });
}

/** Adds a new voice lane. By default it inherits the active voice's grouping
 * and offset so layered voices can share the same grid, but starts with a
 * fresh one-cycle phrase length (pattern span is not grid geometry). */
export function addGroupingLane(groupCount = null) {
    if (!_deps) return null;
    const { state, lanes } = _deps;
    const valid = divisorsForGroups(state.mainTeeth);
    const active = lanes.grouping.find(l => l.id === _activeLaneId) ||
        lanes.grouping[lanes.grouping.length - 1] || null;
    let count;
    if (valid.includes(groupCount)) {
        count = groupCount;
    } else if (active) {
        count = valid.includes(active.groupCount)
            ? active.groupCount
            : nearestValue(valid, active.groupCount);
    } else {
        count = valid[valid.length - 1] || 1;
    }
    const lane = makeLane(state, {
        groupCount: count,
        cycles: 1,
        linked: null
    });
    if (active) {
        lane.phase = active.phase || 0;
        normalizePhase(lane);
    }
    lanes.grouping.push(lane);
    _activeLaneId = lane.id;
    ensureCycleKeys(_deps);
    buildGroupingLanes();
    return lane;
}

/** Removes a grouping lane by index. Any lane may be removed — the linked A/B
    lanes reappear (pre-tapped with the pulse) the next time the meter changes. */
export function removeGroupingLane(index) {
    if (!_deps) return;
    const { lanes, state } = _deps;
    if (index < 0 || index >= lanes.grouping.length) return;
    const [removed] = lanes.grouping.splice(index, 1);
    clearProjectionForLane(removed);
    if (_activeLaneId === removed.id) _activeLaneId = null;
    delete state.followPlayhead[removed.cycleKey];
    delete state.visibleCycle[removed.cycleKey];
    _deps.channels.groupingVoices = lanes.grouping.flatMap(l => l.voiceChannels);
    buildGroupingLanes();
}

/**
 * Re-validates lanes against the current frame after a meter change. Linked
 * lanes (the default A/B lanes) follow their meter; unlinked lanes snap to the
 * nearest valid divisor. Rebuilds the DOM.
 */
let _lastSyncedFrame = -1;

export function syncGroupingLanesToFrame() {
    if (!_deps) return;
    const { state, lanes } = _deps;
    const frame = state.mainTeeth;
    const valid = divisorsForGroups(frame);
    // A frame change alters the available groupings (option lists), so every
    // lane must rebuild; otherwise only rebuild if a lane's count actually
    // changed. This avoids tearing down all grouping lanes when an unrelated
    // control (e.g. Master Phrase Length) triggers a system rebuild.
    let changed = frame !== _lastSyncedFrame;

    // The meter pair and pulse grid always assert their skeleton: if a linked
    // lane was deleted, picking a meter recreates it ahead of user voices.
    // Insert B first, then A, then the pulse grid so order is Pulse grid / A / B.
    ['B', 'A', 'P'].forEach(lk => {
        if (lanes.grouping.some(l => l.linked === lk)) return;
        const target = lk === 'P' ? frame : state[lk];
        const lane = makeLane(state, {
            groupCount: valid.includes(target) ? target : nearestValue(valid, target),
            linked: lk,
            color: LINK_COLORS[lk],
            defaultSound: lk === 'P' ? 'clap' : DEFAULT_SOUND
        });
        lanes.grouping.unshift(lane);
        resetLaneVoicesToDefault(lane);
        changed = true;
    });

    lanes.grouping.forEach(lane => {
        const previous = lane.groupCount;
        if (lane.linked === 'P') {
            lane.groupCount = frame;
        } else if (lane.linked === 'A' || lane.linked === 'B') {
            const target = state[lane.linked];
            if (valid.includes(target)) {
                lane.groupCount = target;
            } else {
                lane.groupCount = nearestValue(valid, target);
            }
        } else if (!valid.includes(lane.groupCount)) {
            lane.groupCount = nearestValue(valid, lane.groupCount);
        }
        if (lane.groupCount !== previous) {
            if (lane.linked === 'P') {
                // The pulse-grid voice follows the LCM frame while preserving
                // the pattern prefix the way the old Master lane did.
                resizeLaneVoices(lane, { fillNew: false });
            } else {
                // Other grouping changes invalidate the old step pattern.
                resetLaneVoicesToDefault(lane);
            }
            changed = true;
        }
        // groupSize depends on mainTeeth, so the offset can go out of range.
        normalizePhase(lane);
        lane.voices.forEach(voice => ensureVoicePulseDetail(voice, lane.count()));
    });

    _lastSyncedFrame = frame;
    // The full-pattern length also depends on non-grouping cycles, so keep it
    // current even when no lane needs a DOM rebuild.
    updateFullPatternCycles();
    if (changed) buildGroupingLanes();
}

/** Restores the default two A/B grouping lanes. */
export function resetGroupingLanes() {
    if (!_deps) return;
    const { state, lanes, channels } = _deps;
    _nextId = 0;
    _colorCursor = 2;
    lanes.grouping = [];
    channels.groupingVoices = [];
    state.followPlayhead = { master: true };
    state.visibleCycle = { master: 0 };
    const p = makeLane(state, { groupCount: state.mainTeeth, linked: 'P', color: LINK_COLORS.P, defaultSound: 'clap' });
    const a = makeLane(state, { groupCount: state.A, linked: 'A', color: LINK_COLORS.A });
    const b = makeLane(state, { groupCount: state.B, linked: 'B', color: LINK_COLORS.B });
    lanes.grouping.push(p, a, b);
    _activeLaneId = p.id;
    ensureCycleKeys(_deps);
    buildGroupingLanes();
}

function updateFullPatternCycles() {
    const { state, lanes } = _deps;
    const cycles = [state.masterPhraseCycles, ...lanes.grouping.map(l => l.cycles)];
    state.fullPatternCycles = cycles.reduce((acc, c) => lcm(acc, c), 1);
}

/** Serializes grouping lanes for share/save. */
export function serializeGroupingLanes(serializeVoice) {
    if (!_deps) return [];
    return _deps.lanes.grouping.map(lane => ({
        g: lane.groupCount,
        c: lane.cycles,
        ph: lane.phase || 0,
        lk: lane.linked || null,
        v: lane.voices.map((voice, i) => serializeVoice(voice, lane.voiceChannels[i]))
    }));
}

/** Restores grouping lanes from a share/save payload. */
export function restoreGroupingLanes(data, applyVoiceState) {
    if (!_deps || !Array.isArray(data)) return false;
    const { state, lanes, channels } = _deps;
    const valid = divisorsForGroups(state.mainTeeth);
    _nextId = 0;
    _colorCursor = 0;
    lanes.grouping = [];
    channels.groupingVoices = [];
    state.followPlayhead = { master: true };
    state.visibleCycle = { master: 0 };

    data.forEach(entry => {
        if (!entry || typeof entry !== 'object') return;
        let groupCount = Number.isInteger(entry.g) ? entry.g : state.A;
        if (!valid.includes(groupCount)) groupCount = nearestValue(valid, groupCount);
        let cycles = Number.isInteger(entry.c) ? entry.c : 1;
        cycles = Math.max(1, Math.min(MAX_CYCLES, cycles));

        // Option A: one voice per lane. Legacy payloads may carry multiple
        // voices in one lane; split them into separate voice lanes sharing the
        // same grouping/timing, keeping the linked role only on the first.
        const linked = entry.lk || null;
        if (linked === 'P') groupCount = state.mainTeeth;
        const voiceData = Array.isArray(entry.v) && entry.v.length ? entry.v : [{}];
        voiceData.forEach((vd, vi) => {
            const laneLinked = vi === 0 ? linked : null;
            const lane = makeLane(state, {
                groupCount,
                cycles,
                linked: laneLinked,
                color: LINK_COLORS[laneLinked] || null,
                defaultSound: laneLinked === 'P' ? 'clap' : DEFAULT_SOUND
            });
            lane.phase = Number.isInteger(entry.ph) ? entry.ph : 0;
            normalizePhase(lane);
            lanes.grouping.push(lane);
            const voice = addGroupingVoice(lane);
            if (!voice) return;
            voice.selected = new Array(lane.count()).fill(false);
            if (applyVoiceState) applyVoiceState(voice, lane, vd);
            ensureVoicePulseDetail(voice, lane.count());
        });
    });

    _activeLaneId = lanes.grouping[0]?.id ?? null;
    ensureCycleKeys(_deps);
    buildGroupingLanes();
    return true;
}

/**
 * app.js — Application entry point and initialization.
 *
 * Bootstraps the polyrhythm mixer by:
 *   1. Collecting DOM references
 *   2. Creating state, lanes, and audio channels
 *   3. Initializing voice channels for multi-voice lanes
 *   4. Wiring all UI controls to their handlers
 *   5. Attempting to load shared state from the URL
 *   6. Starting the canvas animation loop
 *
 * The initialization order is critical: state must be derived before
 * lanes are built, and controls must be wired before the animation
 * starts reading state values.
 */
import { getDomRefs } from './dom.js';
import { createState, resetFlashState, updateDerivedState, updatePhaseUI, getPolyrhythmDescription } from './state.js';
import { createLanes, resetPatterns, resizeAllLanes, buildAllLanes, buildLane, wireLaneClearButtons, wireLaneInfoButtons, markCurrentButtons, addVoice, updateVoiceInstrumentLabels, applyMixVisuals, addLaneEditControls, setMixChannels, wireLaneMixButtons } from './lanes.js';
import { wirePulseRailCollapses, collapsePulseRails, setAllRailsCollapsed, setScrollFollow, isScrollFollow, onScrollFollowChange, setVoiceAuditionHandler, updateVoiceStepsForCycle } from './lane-ui.js';
import { createChannels, populateMenus, wireChannels, toggleAudio, addVoiceChannel, syncAudioStartTime, startAudioScheduler, stopAudioScheduler, resetAudioScheduler, populateInstrumentSelect, refreshSilenced } from './audio.js';
import { triggerInstrument } from './instruments.js';
import { wireControls, shouldAutoOpenHelpModal, openHelpModal, closeHelpModal } from './controls.js';
import { copyShareLink, loadStateFromUrl, applyChannelState } from './share.js';
import { closeSaveRhythmModal, closeSavedRhythmsModal, openSaveRhythmModal, openSavedRhythmsModal, saveCurrentRhythm } from './saved-rhythms.js';
import { startAnimation } from './render.js';
import { initProjectionUI, refreshProjectionUI } from './projection.js';
import { initGroupingLanes, syncGroupingLanesToFrame, resetGroupingLanes, buildGroupingLanes } from './grouping-lanes.js';
import { wireGridScrollSync } from './scroll-sync.js';
import { initLiveKeyboard } from './live-play.js';
import { createLiveRecorder } from './live-record.js';
import { createPatternHistory } from './pattern-history.js';
import { planCountIn, scheduleCountInClicks } from './record-count-in.js';

const STARTING_MIXER_STATE = {
    A: 6,
    B: 4,
    masterPhraseCycles: 1,
    tempo: 90,
    masterVolume: 80,
    fixedChannels: {
        driver: { sound: 'kick', volume: 0.6, muted: false }
    }
};

const THEME_STORAGE_KEY = 'alans-polyrhythm-mixer-theme';
const THEMES = [
    { id: 'original', label: 'Original' },
    { id: 'cyberpunk', label: 'Cyberpunk' },
    { id: 'tokyo', label: 'Tokyo' },
    { id: 'ghana', label: 'Ghana' },
    { id: 'cuba', label: 'Cuba' },
    { id: 'dominican-republic', label: 'Dominican Republic' },
    { id: 'haiti', label: 'Haiti' },
    { id: 'puerto-rico', label: 'Puerto Rico' },
    { id: 'jamaica', label: 'Jamaica' },
    { id: 'nigeria', label: 'Nigeria' }
];
const THEME_DEFAULT = 'cyberpunk';

// Phase 1: Collect all DOM element references
const { canvas, ctx, ui } = getDomRefs();

function getSavedTheme() {
    try {
        const saved = localStorage.getItem(THEME_STORAGE_KEY);
        return THEMES.some((t) => t.id === saved) ? saved : THEME_DEFAULT;
    } catch {
        return THEME_DEFAULT;
    }
}

function saveTheme(theme) {
    try {
        localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
        // Best-effort persistence; ignore storage failures.
    }
}

function applyTheme(theme) {
    document.body.setAttribute('data-theme', theme);
    if (ui.themeSelect) ui.themeSelect.value = theme;
}

function wireThemeSelect() {
    if (!ui.themeSelect) return;
    THEMES.forEach((t) => {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = t.label;
        ui.themeSelect.appendChild(opt);
    });
    applyTheme(getSavedTheme());
    ui.themeSelect.addEventListener('change', () => {
        applyTheme(ui.themeSelect.value);
        saveTheme(ui.themeSelect.value);
    });
}

// Phase 2: Create core data structures
const state = createState(ui);
const lanes = createLanes(ui, state);
const channels = createChannels();
// Let lane-rendered Solo/Mute controls reach the audio engine.
setMixChannels(channels);

let liveKeyboard = null;
let liveRecorder = null;
let recordingStartPromise = null;
let recordingStartGeneration = 0;
let recordingCountdown = null;
let patternHistory = null;

// Keep lane visuals in sync with mixer mute/solo state. Each lane voice holds
// a reference to its audio channel; refreshSilenced() computes the effective
// "silenced" flag and calls this callback so lanes can dim/suppress.
channels.onMixChange = () => applyMixVisuals(lanes, channels);

// Rhythm Tracks grouping lanes — dynamic list replacing the fixed A/B Phrase
// lanes. Created before derived state exists, then re-validated once mainTeeth
// is known (see Phase 3).
initGroupingLanes({
    state,
    lanes,
    channels,
    container: ui.groupingLanesContainer,
    onChange: () => {
        channels.onMixChange?.();
        liveKeyboard?.refresh?.();
    }
});

const PREFIX_CONFIG = {
    master: { lane: lanes.master,  voiceKey: 'masterVoices', container: ui.masterVoiceContainer, color: '#ff9100', label: 'Master' }
};

function laneForPrefix(prefix) { return PREFIX_CONFIG[prefix].lane; }
function voiceChannelKeyForPrefix(prefix) { return PREFIX_CONFIG[prefix].voiceKey; }

function bindChannelToVoice(prefix, voiceIndex, channel) {
    const lane = laneForPrefix(prefix);
    if (!lane.voices[voiceIndex] || !channel) return null;

    lane.voices[voiceIndex].channel = channel;
    channel.onInstrumentChange = () => updateVoiceInstrumentLabels(lane);
    // Rows rendered before channel binding still need their expanded mix actions.
    lane.voices[voiceIndex]._mountHeadMix?.(channel);
    return channel;
}

/**
 * Rebuilds voice mixer strips to match the current voice count.
 * Used after loading a share URL with multiple voices.
 */
function rebuildVoiceMixerStrips(prefix) {
    const cfg = PREFIX_CONFIG[prefix];
    const lane = cfg.lane;
    channels[cfg.voiceKey] = [];
    lane.voices.forEach((voice, idx) => {
        const channel = bindChannelToVoice(prefix, idx, addVoiceChannel(channels, prefix, cfg.container, idx));
        if (voice._channelState && channel) {
            applyVoiceChannelState(channel, voice._channelState);
            delete voice._channelState;
        }
    });
    updateVoiceInstrumentLabels(lane);
}

/**
 * Applies voice channel state (instrument, volume, mute) from a share payload.
 */
function applyVoiceChannelState(channel, voiceState) {
    applyChannelState(channel, voiceState, 'i');
}

/**
 * Initializes voice channels for all multi-voice groups.
 */
function initVoiceChannels() {
    // Voice volume faders now live inside each voice row (built by buildVoiceButtons),
    // so we only create the channel objects here — no Sound Mixer strip DOM.
    const groups = [
        { prefix: 'master', lane: lanes.master }
    ];
    groups.forEach(({ prefix, lane }) => {
        lane.voices.forEach((_, idx) => {
            bindChannelToVoice(prefix, idx, addVoiceChannel(channels, prefix, null, idx));
        });
    });
}

/**
 * Creates the fixed instrument selector for the Master Beat click track.
 * Created once; it lives outside the rebuilt grid so it persists across
 * meter/phrase changes (unlike the per-voice selectors, which are rebuilt
 * with each voice row).
 */
function createFixedLaneInstrumentSelects() {
    // Instruments live in each lane's left rail (identity-group), consistent with the
    // phrase-lane voice rows. Resolve those rail groups directly.
    const railIdentity = (railId) =>
        document.getElementById(railId)?.querySelector('.identity-group') || null;

    const defs = [
        { id: 'soundDriver', channel: channels.driver, mount: railIdentity('masterBeatControls'), color: '#ff9100' }
    ];

    defs.forEach(({ id, channel, mount, color }) => {
        if (!mount || !channel) return;
        const select = document.createElement('select');
        select.id = id;
        select.className = 'lane-instrument-select voice-instrument-select';
        select.title = 'Master Beat instrument';
        select.style.color = color;
        populateInstrumentSelect(select, channel.sound);
        select.addEventListener('change', () => { channel.sound = select.value; });
        channel.soundEl = select;
        mount.appendChild(select);
    });
}

function _syncAudioAndVisualState() {
    // Preserve grouping-lane cycle keys; only reset the master lane.
    state.followPlayhead = { ...state.followPlayhead, master: true };
    state.visibleCycle = { ...state.visibleCycle, master: 0 };
    state.mainAngle = 0;
    syncAudioStartTime(state);
    resetAudioScheduler(state);
}

/**
 * Rebuilds the entire system after a meter or phrase cycle change.
 * Recalculates derived state, resizes lanes (preserving patterns),
 * rebuilds lane buttons, and resets the animation angle to zero.
 */
function rebuildSystem(resetWheels = false) {
    cancelPendingRecording();
    patternHistory?.clear();
    if (liveRecorder?.recording) {
        liveRecorder.cancel();
        syncRecordUi();
    }
    _syncAudioAndVisualState();
    updateDerivedState(state);
    updatePhaseUI(state, ui);
    resizeAllLanes(state, lanes);
    // Re-validate grouping lanes against the new frame. When the meter changes
    // (resetWheels), the linked A/B lanes follow their meter and their voice 1
    // is re-derived as the canonical pulse by syncGroupingLanesToFrame — this
    // replaces the old editable wheel lanes' re-derivation.
    syncGroupingLanesToFrame();
    buildAllLanes(lanes, state);
    refreshSilenced(channels);
    updateBeatSchemeSummary();
    refreshProjectionUI();
}

/** Updates the contextual explanation of the selected meters. */
function updateBeatSchemeSummary() {
    const description = getPolyrhythmDescription(state);
    ui.beatSchemeDescription.replaceChildren(...Object.entries(description).map(([key, text]) => {
        const line = document.createElement('div');
        line.className = `polyrhythm-description-${key}`;
        line.textContent = text;
        return line;
    }));
    const sub = document.querySelector('.pulses-section .lane-group-sub');
    if (sub) sub.textContent = `(${state.mainTeeth} pulses per cycle)`;
}

/**
 * Resets the animation and patterns without changing any user settings.
 * Used by the "Sync System" button.
 */
function resetAndRebuild() {
    _syncAudioAndVisualState();
    resetFlashState(state);
    resetPatterns(state, lanes);
    buildAllLanes(lanes, state);
}

function resetFixedChannel(channel, defaults) {
    if (!channel || !defaults) return;

    channel.sound = defaults.sound;
    channel.volume = defaults.volume;
    channel.muted = defaults.muted;
    channel.soloed = false;

    if (channel.soundEl) channel.soundEl.value = defaults.sound;
    if (channel.volEl) channel.volEl.value = String(defaults.volume);
    if (channel.muteEl) {
        channel.muteEl.classList.toggle('muted', defaults.muted);
        channel.muteEl.textContent = channel.muteEl.closest('.compact-mix-controls')
            ? 'Mute' : (defaults.muted ? 'Muted' : 'Mute');
    }
    if (channel.soloEl) {
        channel.soloEl.classList.remove('soloed');
        channel.soloEl.textContent = 'Solo';
    }
}

function resetLaneVoicesToSingle(lane) {
    lane.voices = [lane.voices[0] || { selected: [], buttons: [], nudgeOffset: 0, channel: null }];
    lane.voices[0].channel = null;
}

function resetMixerToStartingState() {
    cancelPendingRecording();
    patternHistory?.clear();
    if (liveRecorder?.recording) {
        liveRecorder.cancel();
        syncRecordUi();
    }
    ui.selectA.value = String(STARTING_MIXER_STATE.A);
    ui.selectB.value = String(STARTING_MIXER_STATE.B);
    ui.masterPhraseCycles.value = String(STARTING_MIXER_STATE.masterPhraseCycles);
    ui.tempoSlider.value = String(STARTING_MIXER_STATE.tempo);
    ui.tempoLabel.textContent = String(STARTING_MIXER_STATE.tempo);
    ui.masterVolumeSlider.value = String(STARTING_MIXER_STATE.masterVolume);
    ui.masterVolumeLabel.textContent = String(STARTING_MIXER_STATE.masterVolume);
    cachedGlobalVolume = STARTING_MIXER_STATE.masterVolume / 100;

    state.A = STARTING_MIXER_STATE.A;
    state.B = STARTING_MIXER_STATE.B;
    state.masterPhraseCycles = STARTING_MIXER_STATE.masterPhraseCycles;
    state.phaseA = 0;
    state.phaseB = 0;
    state.tempo = STARTING_MIXER_STATE.tempo;
    state.followPlayhead = { master: true };
    state.visibleCycle = { master: 0 };

    resetFixedChannel(channels.driver, STARTING_MIXER_STATE.fixedChannels.driver);

    lanes.master.voices = [];

    // Collapse every voice's rail controls on reset (matches the default load state).
    lanes.master.voices.forEach(v => { v.railCollapsed = true; });

    // Re-collapse the Master Beat click-track rail so reset matches the default
    // collapsed load state.
    collapsePulseRails();

    updateDerivedState(state);
    updatePhaseUI(state, ui);
    resetFlashState(state);
    resetPatterns(state, lanes);
    resetGroupingLanes();
    rebuildAllVoiceMixerStrips();
    buildAllLanes(lanes, state);
    state.mainAngle = 0;
    syncAudioStartTime(state);
    resetAudioScheduler(state);
    refreshSilenced(channels);
    updateBeatSchemeSummary();
    refreshProjectionUI();
}

function rebuildAllVoiceMixerStrips() {
    Object.keys(PREFIX_CONFIG).forEach(prefix => rebuildVoiceMixerStrips(prefix));
}

/**
 * Adds a new voice to a lane group and creates its channel/strip.
 */
function handleAddVoice(lane, prefix, container, color, label) {
    addVoice(lane);
    const voiceIndex = lane.voices.length - 1;
    bindChannelToVoice(prefix, voiceIndex, addVoiceChannel(channels, prefix, container, voiceIndex));
    buildLane(lane, state); // Only rebuild the affected lane, not all lanes
}

/**
 * Removes a voice's mixer strip and channel (called by lane's onRemoveVoice callback).
 * The lane data and sequencer buttons are already handled by lanes.js.
 */
function handleRemoveVoiceChannel(prefix, voiceIndex) {
    const key = voiceChannelKeyForPrefix(prefix);
    const voiceArray = channels[key];
    if (!voiceArray || voiceIndex < 0 || voiceIndex >= voiceArray.length) return;

    // Remove the specific strip DOM element
    const stripEl = document.getElementById(`strip_${prefix}_${voiceIndex}`);
    if (stripEl) stripEl.remove();

    // Remove channel from array
    voiceArray.splice(voiceIndex, 1);
    refreshSilenced(channels);

    // Re-index remaining strips' labels
    const lane = laneForPrefix(prefix);

    // Update channel references and strip IDs, including child elements
    voiceArray.forEach((ch, idx) => {
        const oldSuffix = `${prefix}_${ch.voiceIndex}`;
        const newSuffix = `${prefix}_${idx}`;
        // Update channel voiceIndex
        ch.voiceIndex = idx;
        ch.onInstrumentChange = () => updateVoiceInstrumentLabels(lane);
        // Update strip div and all child element IDs
        const strip = document.getElementById(`strip_${oldSuffix}`);
        if (strip) {
            strip.id = `strip_${newSuffix}`;
            const soundEl = document.getElementById(`sound_${oldSuffix}`);
            if (soundEl) soundEl.id = `sound_${newSuffix}`;
            const muteEl = document.getElementById(`mute_${oldSuffix}`);
            if (muteEl) muteEl.id = `mute_${newSuffix}`;
            const volEl = document.getElementById(`vol_${oldSuffix}`);
            if (volEl) volEl.id = `vol_${newSuffix}`;
        }
        // Update voice reference
        lane.voices[idx].channel = ch;
    });

    buildLane(lane, state); // Only rebuild the affected lane
}

/** Keeps the Play/Pause button label and active state in sync with transport. */
function syncPlayButton() {
    if (!ui.playBtn) return;
    ui.playBtn.textContent = state.playing ? 'Pause' : 'Play';
    ui.playBtn.classList.toggle('active', state.playing);
}

/** Play/Pause toggle. If audio isn't unlocked yet, the first click does that too. */
async function handlePlayPause() {
    advanceCountIn();
    cancelPendingRecording();
    if (liveRecorder?.recording) finishRecording();
    if (!state.audioEnabled) {
        await toggleAudio(state, ui);
        if (state.playing) {
            // user clicked Pause — enable audio and actually pause
            state.playing = false;
            state.transport = 'paused';
            stopAudioScheduler();
            syncPlayButton();
            return;
        }
        state.playing = true;
        state.transport = 'playing';
        syncAudioStartTime(state);
        startAudioScheduler(state, lanes, channels, getGlobalVolume);
        syncPlayButton();
        return;
    }
    if (state.playing) {
        state.playing = false;
        state.transport = 'paused';
        stopAudioScheduler();
    } else {
        state.playing = true;
        state.transport = 'playing';
        if (state.audioCtx && state.audioCtx.state === 'suspended') state.audioCtx.resume();
        syncAudioStartTime(state);
        startAudioScheduler(state, lanes, channels, getGlobalVolume);
    }
    syncPlayButton();
}

/** Stop: halt the groove and return the playhead to the start of the pattern. */
function handleStop() {
    advanceCountIn();
    cancelPendingRecording();
    if (liveRecorder?.recording) finishRecording();
    state.playing = false;
    state.transport = 'stopped';
    stopAudioScheduler();
    state.mainAngle = 0;
    state.followPlayhead = { ...state.followPlayhead, master: true };
    state.visibleCycle = { ...state.visibleCycle, master: 0 };
    if (state.audioCtx) state.audioStartTime = state.audioCtx.currentTime;
    syncPlayButton();
    if (ui.transportReadout) ui.transportReadout.textContent = 'Stopped';
}

// Shared dependency bag passing to share and animation functions
const shareDeps = {
    state,
    ui,
    lanes,
    channels,
    updateDerivedState,
    updateBeatSchemeSummary,
    updatePhaseUI,
    resetPatterns,
    buildAllLanes,
    resetFlashState,
    syncAudioStartTime,
    resetAudioScheduler
};

wireThemeSelect();

// Phase 3: Initialize derived state and populate UI
updateDerivedState(state);
// Rebuild grouping lanes now that mainTeeth is known (initGroupingLanes runs
// before derived state exists, so its grouping option lists need a refresh).
syncGroupingLanesToFrame();
populateMenus(channels);
wireChannels(channels);
wireLaneClearButtons(lanes, state);
wireLaneInfoButtons({
    ...lanes,
    beatScheme: { infoBtn: ui.beatSchemeInfoBtn, descriptionEl: ui.beatSchemeDescription }
});

// Cache global volume to avoid Number.parseInt per trigger
let cachedGlobalVolume = Number.parseInt(ui.masterVolumeSlider.value, 10) / 100;
// Effective global volume: 0 while audio output is disabled (a pure mute /
// "global volume zero"), otherwise the user's master volume. Fed to both the
// main scheduler and the worker so muting silences everything.
const getGlobalVolume = () => state.audioEnabled ? cachedGlobalVolume : 0;
ui.masterVolumeSlider.addEventListener('input', () => {
    cachedGlobalVolume = Number.parseInt(ui.masterVolumeSlider.value, 10) / 100;
    recordingCountdown?.clicks.setVolume(getGlobalVolume());
});

let immediateAudioPromise = null;

/** Enables/resumes audio for an immediate (non-scheduled) voice trigger. */
async function ensureAudioForImmediatePlay() {
    if (!state.audioEnabled) {
        if (!immediateAudioPromise) {
            immediateAudioPromise = toggleAudio(state, ui).then(() => {
                if (state.audioEnabled && state.playing) {
                    startAudioScheduler(state, lanes, channels, getGlobalVolume);
                }
            }).finally(() => { immediateAudioPromise = null; });
        }
        await immediateAudioPromise;
    } else if (state.audioCtx && state.audioCtx.state === 'suspended') {
        await state.audioCtx.resume();
    }
}

/**
 * Plays a voice's instrument right now, bypassing mute/solo like audition.
 * Shared by the audition button and Live Keys; respects voice + master volume.
 */
async function playVoiceChannelNow(channel) {
    if (!channel) return;
    try {
        await ensureAudioForImmediatePlay();
        if (!state.audioEnabled || !state.audioCtx) return;
        const volume = channel.volume * channel.gainScale * getGlobalVolume();
        if (volume > 0) {
            triggerInstrument(state, channel.sound, state.audioCtx.currentTime, volume, channel.prefix || '');
        }
    } catch (err) {
        console.error('Voice playback failed:', err);
    }
}

setVoiceAuditionHandler((channel) => playVoiceChannelNow(channel));

/** Resolves Rhythm Tracks voices in their current visual order. */
function getLiveVoiceTargets() {
    return lanes.grouping.flatMap((lane) => {
        const rows = lane.rootEl ? Array.from(lane.rootEl.querySelectorAll('.voice-row')) : [];
        return lane.voiceChannels.map((channel, index) => ({
            channel,
            rowEl: rows[index] || null,
            lane,
            voice: lane.voices[index] || null,
            voiceIndex: index
        }));
    });
}

/** Keeps Record button, body state, and record-setting selects in sync. */
function syncRecordUi() {
    const recording = !!liveRecorder?.recording;
    const counting = !!recordingCountdown;
    document.body.classList.toggle('live-recording', recording);
    if (ui.recordBtn) {
        ui.recordBtn.classList.toggle('active', recording || counting);
        ui.recordBtn.setAttribute('aria-pressed', String(recording || counting));
        const label = ui.recordBtn.querySelector('.record-label');
        if (label) label.textContent = counting ? recordingCountdown.label : (recording ? 'Stop' : 'Rec');
        ui.recordBtn.setAttribute('aria-label', counting
            ? `Count-in: ${recordingCountdown.label}; press to cancel`
            : (recording ? 'Stop recording' : 'Start recording'));
        ui.recordBtn.title = counting ? 'Count-in in progress — click to cancel' : recording
            ? 'Stop recording and apply the take'
            : 'Record live keys and pads into the voice cycles';
    }
    for (const select of [ui.recordCountIn, ui.recordQuantize, ui.recordMode, ui.recordTiming]) {
        if (select) select.disabled = recording || counting;
    }
    ui.tempoSlider.disabled = counting;
    patternHistory?.setSuspended(recording);
    const summary = document.getElementById('recordSummary');
    if (summary) {
        summary.textContent = [ui.recordMode, ui.recordTiming, ui.recordQuantize, ui.recordCountIn]
            .map(select => select.selectedOptions[0].textContent).join(' · ');
        document.getElementById('recordSummaryInline').textContent = `: ${summary.textContent}`;
        const toggle = document.querySelector('.record-options summary');
        toggle.setAttribute('aria-label', `Recording options: ${summary.textContent}`);
        toggle.title = `Recording options: ${summary.textContent}`;
    }
}

/** Ensures audio and playback are running before a live take begins. */
async function ensureTransportForRecording(isCurrent) {
    await ensureAudioForImmediatePlay();
    if (!isCurrent() || !state.audioEnabled || !state.audioCtx) return;
    if (!state.playing) {
        if (state.audioCtx.state === 'suspended') await state.audioCtx.resume();
        if (!isCurrent()) return;
        state.playing = true;
        state.transport = 'playing';
        syncAudioStartTime(state);
        startAudioScheduler(state, lanes, channels, getGlobalVolume);
        syncPlayButton();
    }
}

/** Commits (or discards) the active take and rebuilds lanes when patterns changed. */
function finishRecording({ apply = true } = {}) {
    if (!liveRecorder?.recording) return null;
    if (!apply) {
        liveRecorder.cancel();
        syncRecordUi();
        return null;
    }
    const before = patternHistory?.capture();
    const summary = liveRecorder.finish();
    syncRecordUi();
    if (summary && summary.hits > 0) buildGroupingLanes();
    patternHistory?.commit(before);
    return summary;
}

function beginRecording() {
    for (const lane of lanes.grouping) {
        if ((lane.cycles || 1) > 1 && state.followPlayhead[lane.cycleKey] === false) {
            state.followPlayhead[lane.cycleKey] = true;
            updateVoiceStepsForCycle(lane, state);
        }
    }
    liveRecorder.start({
        quantize: ui.recordQuantize?.value,
        mode: ui.recordMode?.value,
        timing: ui.recordTiming?.value
    });
    syncRecordUi();
}

function cancelPendingRecording() {
    recordingStartGeneration++;
    if (!recordingCountdown) return;
    clearTimeout(recordingCountdown.timer);
    recordingCountdown.clicks.cancel();
    recordingCountdown = null;
    state.recordCountIn = null;
    syncRecordUi();
}

function advanceCountIn() {
    if (!recordingCountdown || !state.audioCtx) return;
    const { plan } = recordingCountdown;
    const now = state.audioCtx.currentTime;
    if (now >= plan.endTime) {
        clearTimeout(recordingCountdown.timer);
        recordingCountdown = null;
        state.recordCountIn = null;
        beginRecording();
        return;
    }
    const label = now < plan.startTime ? 'Wait' :
        String(Math.max(1, Math.ceil((plan.endTime - now) / plan.quarterDuration)));
    if (recordingCountdown.label !== label) {
        recordingCountdown.label = label;
        syncRecordUi();
    }
}

function updateCountIn() {
    advanceCountIn();
    if (recordingCountdown) recordingCountdown.timer = setTimeout(updateCountIn, 40);
}

async function toggleRecording() {
    if (recordingCountdown || recordingStartPromise) {
        cancelPendingRecording();
        return;
    }
    if (liveRecorder?.recording) {
        finishRecording();
        return;
    }
    const generation = ++recordingStartGeneration;
    const bars = Number(ui.recordCountIn.value);
    const startAtBeginning = !state.playing && state.transport === 'stopped';
    recordingStartPromise = (async () => {
        if (liveKeyboard && !liveKeyboard.enabled) liveKeyboard.setEnabled(true);
        await ensureTransportForRecording(() => generation === recordingStartGeneration);
        if (generation !== recordingStartGeneration || !state.audioEnabled || !state.audioCtx) return;
        if (!bars) {
            beginRecording();
            return;
        }
        const plan = planCountIn({
            now: state.audioCtx.currentTime,
            audioStartTime: state.audioStartTime,
            tempo: state.tempo,
            lastScheduledQuarter: state.lastScheduledQuarter,
            bars,
            startAtBeginning
        });
        const clicks = scheduleCountInClicks(state.audioCtx, plan, getGlobalVolume());
        recordingCountdown = { plan, clicks, label: 'Wait', timer: null };
        state.recordCountIn = plan;
        syncRecordUi();
        updateCountIn();
    })();
    try {
        await recordingStartPromise;
    } finally {
        recordingStartPromise = null;
    }
}

/** Trigger used by both computer keys and touch pads, with optional capture. */
function triggerLiveTarget(channel, target) {
    advanceCountIn();
    if (liveRecorder?.recording && target && state.audioCtx) {
        liveRecorder.recordHit(target, state.audioCtx.currentTime);
    }
    playVoiceChannelNow(channel);
}

liveRecorder = createLiveRecorder({
    getState: () => state,
    getLanes: () => lanes
});

liveKeyboard = initLiveKeyboard({
    button: ui.liveKeysBtn,
    padStrip: ui.livePadStrip,
    getTargets: getLiveVoiceTargets,
    onTrigger: (channel, target) => triggerLiveTarget(channel, target),
    onToggle: (enabled) => {
        if (!enabled) {
            advanceCountIn();
            cancelPendingRecording();
            if (liveRecorder?.recording) finishRecording();
        }
    }
});
syncRecordUi();
[ui.recordCountIn, ui.recordMode, ui.recordTiming, ui.recordQuantize].forEach(select => {
    select.addEventListener('change', syncRecordUi);
});

// Phase 4b: Wire transport (Play/Pause + Stop) — separate from audio unlock
if (ui.playBtn) ui.playBtn.addEventListener('click', handlePlayPause);
if (ui.stopBtn) ui.stopBtn.addEventListener('click', handleStop);
if (ui.recordBtn) ui.recordBtn.addEventListener('click', () => {
    toggleRecording().catch(error => {
        cancelPendingRecording();
        console.error('Could not start recording:', error);
    });
});
syncPlayButton();

// Phase 4: Initialize voice channels
initVoiceChannels();

// Set up remove callbacks for each lane
lanes.master.onRemoveVoice = (voiceIndex) => {
    handleRemoveVoiceChannel('master', voiceIndex);
};

// Phase 5: Wire add/remove voice buttons
ui.addMasterVoiceBtn.addEventListener('click', () => {
    handleAddVoice(lanes.master, 'master', ui.masterVoiceContainer, '#ff9100', PREFIX_CONFIG.master.label);
});

// Grouping lanes add new lanes from their own + Voice button (see grouping-lanes.js).

// Phase 6: Wire all user controls
wireControls({
    ui,
    state,
    lanes,
    rebuildSystem,
    resetMixerToStartingState,
    toggleAudio: async () => {
        await toggleAudio(state, ui);
        recordingCountdown?.clicks.setVolume(getGlobalVolume());
        // Enable/Disable Audio is an output mute: keep the groove running,
        // just feed 0 global volume when disabled. Start the scheduler only
        // if we're actually playing (otherwise paused stays paused).
        if (state.audioEnabled && state.playing) {
            startAudioScheduler(state, lanes, channels, getGlobalVolume);
        }
        syncPlayButton();
    },
    onShare: () => copyShareLink(shareDeps),
    onOpenSaveRhythm: () => openSaveRhythmModal(ui, shareDeps),
    onConfirmSaveRhythm: () => saveCurrentRhythm(shareDeps),
    onCloseSaveRhythm: () => closeSaveRhythmModal(ui),
    onOpenSavedRhythms: () => openSavedRhythmsModal(ui, shareDeps, () => {
        cancelPendingRecording();
        patternHistory?.clear();
        if (liveRecorder?.recording) {
            liveRecorder.cancel();
            syncRecordUi();
        }
        rebuildAllVoiceMixerStrips();
        // rebuild the lane DOM now that voice.channel is linked
        buildAllLanes(lanes, state);
        wireLaneMixButtons(lanes, channels);
        applyMixVisuals(lanes, channels);
        // Re-collapse every left rail to its default (collapsed) state so loading a
        // saved rhythm behaves like a fresh load. Phrase voice rails already default
        // to collapsed on rebuild; the pulse-section rails are DOM-based, so force them.
        collapsePulseRails();
    }),
    onCloseSavedRhythms: () => closeSavedRhythmsModal(ui)
});

patternHistory = createPatternHistory({
    lanes, state, channels,
    container: ui.groupingLanesContainer,
    button: document.getElementById('undoBtn'),
    onRestore: () => {
        buildGroupingLanes();
        refreshSilenced(channels);
        refreshProjectionUI();
    }
});

// Phase 7: Build initial lane patterns and attempt to load shared state
resetPatterns(state, lanes);
updatePhaseUI(state, ui);
buildAllLanes(lanes, state);
updateBeatSchemeSummary();
createFixedLaneInstrumentSelects();
wirePulseRailCollapses();
if (ui.expandAllRailsBtn) ui.expandAllRailsBtn.addEventListener('click', () => setAllRailsCollapsed(false));
if (ui.collapseAllRailsBtn) ui.collapseAllRailsBtn.addEventListener('click', () => setAllRailsCollapsed(true));

// Follow-playhead toggle for scrollable sequence lanes.
if (ui.followScrollBtn) {
    const syncFollowBtn = (on) => {
        ui.followScrollBtn.classList.toggle('active', on);
        ui.followScrollBtn.textContent = on ? 'Follow: On' : 'Follow: Off';
        ui.followScrollBtn.setAttribute('aria-pressed', String(on));
        ui.followScrollBtn.title = on ? 'Following playhead — click to disable' : 'Stopped following — click to follow playhead';
    };
    ui.followScrollBtn.addEventListener('click', () => setScrollFollow(!isScrollFollow()));
    onScrollFollowChange(syncFollowBtn);
    syncFollowBtn(isScrollFollow());
}

// Fixed row headers + one shared horizontal track: all step grids stay aligned
// as they scroll. Presentation-only; no pattern/transport state involved.
wireGridScrollSync();

// Manually scrolling a sequence lane (horizontal wheel / shift+wheel / trackpad
// swipe) disables follow, matching Ableton's follow-override behaviour.
document.addEventListener('wheel', (e) => {
    if (!(Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey)) return;
    const scroller = e.target && e.target.closest ? e.target.closest('.voice-steps, .sequencer-container') : null;
    if (scroller && scroller.scrollWidth > scroller.clientWidth) {
        setScrollFollow(false);
    }
}, { passive: true });

// Start with the pinned transport only; the user owns the disclosure state.
const stickyBarToggle = document.getElementById('stickyBarToggle');
const stickyBar = document.getElementById('stickyBar');
const toolbarControls = document.getElementById('toolbarControls');
const recordOptions = document.querySelector('.record-options');
if (stickyBarToggle && stickyBar && toolbarControls) {
    const syncStickyToggle = (collapsed) => {
        stickyBar.classList.toggle('collapsed', collapsed);
        stickyBarToggle.setAttribute('aria-expanded', String(!collapsed));
        stickyBarToggle.textContent = collapsed ? 'Controls \u25be' : 'Controls \u25b4';
        stickyBarToggle.title = collapsed ? 'Show additional controls' : 'Hide additional controls';
    };
    syncStickyToggle(true);
    stickyBarToggle.addEventListener('click', () => {
        if (stickyBar.classList.contains('collapsed') && recordOptions) {
            recordOptions.open = false;
        }
        syncStickyToggle(!stickyBar.classList.contains('collapsed'));
    });
    document.addEventListener('click', event => {
        if (!stickyBar.classList.contains('collapsed') &&
            !toolbarControls.contains(event.target) && !stickyBarToggle.contains(event.target)) {
            syncStickyToggle(true);
        }
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || stickyBar.classList.contains('collapsed') ||
            document.querySelector('.modal-backdrop:not(.hidden)')) return;
        event.preventDefault();
        event.stopPropagation();
        syncStickyToggle(true);
        stickyBarToggle.focus();
    }, true);
}
if (recordOptions) {
    const recordOptionsToggle = recordOptions.querySelector('summary');
    document.addEventListener('click', event => {
        if (recordOptions.open && !recordOptions.contains(event.target)) {
            recordOptions.open = false;
        }
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !recordOptions.open ||
            document.querySelector('.modal-backdrop:not(.hidden)')) return;
        event.preventDefault();
        event.stopPropagation();
        recordOptions.open = false;
        recordOptionsToggle.focus();
    }, true);
}

// Visualization mode switcher: gears (mechanical), rings (clock face),
// orbit (fixed hand + rotating pulse dots), clock (digital counters),
// phase (Lissajous/phase diagram), phase3d (master-beat depth), align (coincidence map),
// voice (spoken), shapes (star polygons).
if ([ui.vizModeGearsBtn, ui.vizModeRingsBtn, ui.vizModeOrbitBtn, ui.vizModeClockBtn, ui.vizModePhaseBtn, ui.vizModePhase3dBtn, ui.vizModeAlignBtn, ui.vizModeVoiceBtn, ui.vizModeShapesBtn].every(Boolean)) {
    const vizModeButtons = [
        { btn: ui.vizModeGearsBtn, mode: 'gears' },
        { btn: ui.vizModeRingsBtn, mode: 'rings' },
        { btn: ui.vizModeOrbitBtn, mode: 'orbit' },
        { btn: ui.vizModeClockBtn, mode: 'clock' },
        { btn: ui.vizModePhaseBtn, mode: 'phase' },
        { btn: ui.vizModePhase3dBtn, mode: 'phase3d' },
        { btn: ui.vizModeAlignBtn, mode: 'align' },
        { btn: ui.vizModeVoiceBtn, mode: 'voice' },
        { btn: ui.vizModeShapesBtn, mode: 'shapes' }
    ];
    const syncVizMode = (mode) => {
        vizModeButtons.forEach(({ btn, mode: m }) => {
            const active = m === mode;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-pressed', String(active));
        });
    };
    const setVizMode = (mode) => {
        state.vizMode = mode;
        syncVizMode(mode);
    };
    vizModeButtons.forEach(({ btn, mode }) => {
        btn.addEventListener('click', () => setVizMode(mode));
    });
}
// Mount Solo/Mute inside the lanes (single-channel + master wheel) now that the
// lane toolbars exist; per-voice Solo/Mute are created in each voice row above.
// Add per-lane editing controls (randomize / reverse) before wireLaneMixButtons
// so the phrase lane reorder inside it can position the edit controls correctly.
Object.values(lanes).forEach(lane => addLaneEditControls(lane, state));

wireLaneMixButtons(lanes, channels);

// Initialize mix-driven lane visuals (dim when muted / solo-excluded)
refreshSilenced(channels);

initProjectionUI({ state, lanes, ui });

// Async initialization: load shared state from URL, then start animation
(async () => {
    const loadedFromUrl = await loadStateFromUrl(shareDeps);

    // If loaded from URL, rebuild voice mixer strips to match restored voices
    if (loadedFromUrl) {
        rebuildAllVoiceMixerStrips();
        refreshSilenced(channels);
        // rebuild the lane DOM now that voice.channel is linked so per-voice
        // volume / solo / mute / clear controls are rendered
        buildAllLanes(lanes, state);
        wireLaneMixButtons(lanes, channels);
        applyMixVisuals(lanes, channels);
    }

    refreshProjectionUI();

    // Phase 8: Show help modal for first-time visitors
    if (shouldAutoOpenHelpModal()) {
        openHelpModal(ui);
    } else {
        closeHelpModal(ui, { remember: false });
    }

    // Phase 9: Start the animation loop
    startAnimation({
        canvas,
        ctx,
        ui,
        state,
        lanes,
        channels,
        markCurrentButtons: (active, previousActive) => markCurrentButtons(state, lanes, active, previousActive),
        buildLane: (lane) => buildLane(lane, state)
    });
})();

// Handle viewport resize and orientation change on mobile devices.
// The canvas scales via CSS (width:100%; height:auto), so the render loop
// does not need coordinate changes. Reading canvas.offsetWidth forces the
// browser to reflow the canvas container — important on iOS after rotation.
let _resizeDebounce = null;
window.addEventListener('resize', () => {
    if (_resizeDebounce) return;
    _resizeDebounce = requestAnimationFrame(() => {
        void canvas.offsetWidth;
        _resizeDebounce = null;
    });
});

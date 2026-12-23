/**
 * render.js — Canvas animation loop and drawing functions.
 *
 * Handles the main animation frame loop, gear/wheel rendering,
 * timeline visualization, and audio trigger detection based on
 * the rotating master wheel's position.
 *
 * The master wheel completes one full rotation every 4 beats (one "measure"),
 * so the visual speed is: radiansPerSecond = BPM × π/2 / 60.
 */
import { getActivePhraseStep, getMeshedWheelAngle } from './math.js';
import { updateVoiceStepsForCycle, updatePulseDetailPlayback } from './lanes.js';
import { voicePulseDivision, subMaskAt, hasSubHit } from './pulse-detail.js';
import { getPolyrhythmDescription } from './state.js';
import { getProjectedVoice, projectedRotationAngle } from './projection.js';

/** Cache for pre-rendered gear body Path2D objects, keyed by tooth count + radii. */
const _gearBodyCache = {};

/** Pre-allocated scratch buffers for A/B dot masks, grown on demand. */
let _scratchA = new Uint8Array(0);
let _scratchB = new Uint8Array(0);

// ── Static layer + sprite caching ───────────────────────────────────────
// Per-frame canvas work is dominated by redrawing content that only changes
// when meters, voice patterns, or the visible master cycle change. Gears are
// pre-rendered to rotating sprites and the timelines to offscreen layers, so
// a frame is a handful of drawImage blits plus the moving playhead and flash
// dots instead of hundreds of path fills.

/** Pre-rendered gear sprites, keyed by teeth/radii/color + content signature. */
const _gearSpriteCache = new Map();
const GEAR_SPRITE_CACHE_MAX = 24;

// Canvas 2D cannot parse CSS custom-property references, so grouping lane
// colors (which are stored as `var(--glane-N)` tokens to follow the active
// theme) must be resolved to a concrete color before drawing. A hidden probe
// element lets the browser compute the value, including `color-mix()` themes.
const _resolvedColorCache = new Map();
let _colorProbe = null;

function resolveCanvasColor(color) {
    if (typeof color !== 'string') return color;
    if (!color.startsWith('var(') && !color.startsWith('color-mix(')) return color;
    const theme = document.body?.dataset.theme || '';
    const key = `${theme}|${color}`;
    const cached = _resolvedColorCache.get(key);
    if (cached) return cached;
    if (!_colorProbe) {
        _colorProbe = document.createElement('span');
        _colorProbe.style.display = 'none';
        document.body.appendChild(_colorProbe);
    }
    _colorProbe.style.color = color;
    const resolved = getComputedStyle(_colorProbe).color || color;
    _resolvedColorCache.set(key, resolved);
    return resolved;
}

/** Checksums of every lane's selection so layer/sprite caches invalidate on edits. */
function computePatternChecksum(lanes) {
    let h = 0;
    const addLane = (voices, mult) => {
        voices.forEach((voice, vi) => {
            for (let i = 0; i < voice.selected.length; i++) {
                if (voice.selected[i]) h = (h + (i + 1) * (vi + 1) * mult) | 0;
            }
            if (Array.isArray(voice.subMask)) {
                voice.subMask.forEach((mask, i) => {
                    if (mask) h = (h + (mask + 1) * (i + 1) * (vi + 7) * (mult + 2)) | 0;
                });
            }
            if (Array.isArray(voice.pulseDivisions)) {
                voice.pulseDivisions.forEach((d, i) => {
                    if (d > 1) h = (h + d * (i + 1) * (vi + 11) * (mult + 3)) | 0;
                });
            }
        });
    };
    addLane(lanes.master.voices, 3);
    (lanes.grouping || []).forEach((lane, li) => addLane(lane.voices, 5 + li * 2));
    return h;
}

/** Cheap fingerprint of the canonical A/B pulse (derived from meter state). */
function computeDotsSignature(state) {
    return `${state.A}_${state.B}_${state.phaseA}_${state.phaseB}`;
}

/** Fills the scratch masks with the canonical meter pulse: tooth t is an
    A-onset when t % teethA === 0, a B-onset when t % teethB === 0 (phases are
    fixed at 0). This replaces the removed editable wheel lanes — the canvas
    always shows the authoritative structure of the current meter pair. */
function _fillCanonicalPulseMasks(state) {
    if (_scratchA.length < state.mainTeeth) {
        _scratchA = new Uint8Array(state.mainTeeth);
        _scratchB = new Uint8Array(state.mainTeeth);
    }
    _scratchA.fill(0);
    _scratchB.fill(0);
    for (let t = 0; t < state.mainTeeth; t++) {
        if (t % state.teethA === 0) _scratchA[(t + state.phaseA) % state.mainTeeth] = 1;
        if (t % state.teethB === 0) _scratchB[(t + state.phaseB) % state.mainTeeth] = 1;
    }
}

/**
 * Updates flash counters and lastActive tracking for visual step highlighting.
 * Audio triggers are handled independently by the audio scheduler loop.
 */
function processTriggers(state, lanes, active, channels) {
    state.lastActive.masterStep = active.masterStep;
    if (active.master !== state.lastActive.master) {
        lanes.master.voices.forEach((voice) => {
            if (voice.selected[active.master] && !voice.channel?.silenced) state.flash.custom = 12;
        });
        state.lastActive.master = active.master;
    }

    // Grouping lanes flash the A/B canvas accents (first two lanes only).
    (lanes.grouping || []).forEach((lane, li) => {
        const key = lane.cycleKey;
        if (active[key] === state.lastActive[key]) return;
        const flashKey = li === 0 ? 'A' : li === 1 ? 'B' : null;
        if (flashKey) {
            lane.voices.forEach((voice) => {
                if (voice.selected[active[key]] && !voice.channel?.silenced) state.flash[flashKey] = 12;
            });
        }
        state.lastActive[key] = active[key];
    });
}

/**
 * Pre-renders a gear body (polygon, center hole, spokes, top indicator) into an
 * offscreen sprite. The content is static per tooth count + radii + color, so
 * it is drawn once and blitted with a rotation transform per frame.
 */
function getGearSprite(teeth, rInner, rOuter, color, isMobile) {
    const key = `${teeth}_${rInner.toFixed(2)}_${rOuter.toFixed(2)}_${color}_${isMobile}`;
    const cached = _gearSpriteCache.get(key);
    if (cached !== undefined) {
        // Mark most-recently-used: Map preserves insertion order, so re-insert
        // moves the key to the end and the front stays the eviction candidate.
        _gearSpriteCache.delete(key);
        _gearSpriteCache.set(key, cached);
        return cached;
    }
    // Evict the least-recently-used entry instead of flushing the whole cache,
    // which would force a burst of re-renders into a single frame.
    if (_gearSpriteCache.size >= GEAR_SPRITE_CACHE_MAX) {
        const oldest = _gearSpriteCache.keys().next().value;
        _gearSpriteCache.delete(oldest);
    }

    const pad = 20;
    const size = Math.ceil((rOuter + pad) * 2);
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const g = off.getContext('2d');
    g.translate(size / 2, size / 2);

    // Gear body — pre-rendered Path2D (shape is static per tooth count + radii)
    const bodyKey = `${teeth}_${rInner}_${rOuter}`;
    if (!_gearBodyCache[bodyKey]) {
        const path = new Path2D();
        const numPoints = teeth * 2;
        for (let i = 0; i < numPoints; i++) {
            const r = (i % 2 === 0) ? rOuter : rInner;
            const theta = (i * Math.PI) / teeth - Math.PI / 2;
            const x = r * Math.cos(theta);
            const y = r * Math.sin(theta);
            if (i === 0) path.moveTo(x, y);
            else path.lineTo(x, y);
        }
        path.closePath();
        _gearBodyCache[bodyKey] = path;
    }
    g.fillStyle = color;
    g.strokeStyle = '#ffffff';
    g.lineWidth = isMobile ? 1.5 : 2.5;
    g.fill(_gearBodyCache[bodyKey]);
    g.stroke(_gearBodyCache[bodyKey]);

    // Center hole
    g.beginPath();
    g.arc(0, 0, rInner * 0.22, 0, 2 * Math.PI);
    g.fillStyle = '#08080c';
    g.fill();
    g.stroke();

    // Spoke lines — always 4 spokes at quarter-turn positions (the master beat)
    if (!isMobile) {
        g.lineWidth = 4;
        g.strokeStyle = 'rgba(255,255,255,0.35)';
        for (let q = 0; q < 4; q++) {
            const theta = q * Math.PI / 2 - Math.PI / 2;
            g.beginPath();
            g.moveTo(0, 0);
            g.lineTo(rInner * Math.cos(theta), rInner * Math.sin(theta));
            g.stroke();
        }
    }

    // Top position indicator dot — marks the reference tooth (start of rotation)
    g.fillStyle = '#ffffff';
    g.shadowBlur = isMobile ? 0 : 6;
    g.shadowColor = color;
    g.beginPath();
    g.arc(0, -rOuter + (rOuter * 0.12), Math.max(3, rOuter * 0.08), 0, 2 * Math.PI);
    g.fill();
    g.shadowBlur = 0;

    const sprite = { canvas: off, half: size / 2 };
    _gearSpriteCache.set(key, sprite);
    return sprite;
}

let _masterDotsSprite = null;
let _masterDotsSig = '';

/**
 * Pre-renders the A-pulse/B-pulse spokes and dots that decorate the master
 * wheel into a sprite sharing the master gear's footprint. The pattern only
 * changes when a wheel selection or phase is edited, so this redraws rarely
 * instead of stroking up to mainTeeth spokes + dots every frame.
 */
function getMasterDotsSprite(state, lanes, rMainInner, markerRadius, dotRadius, isMobile, dotsSig) {
    _fillCanonicalPulseMasks(state);

    const sig = `${state.mainTeeth}_${rMainInner.toFixed(2)}_${markerRadius.toFixed(2)}_${dotRadius.toFixed(2)}_${isMobile}_${dotsSig}`;
    if (_masterDotsSig === sig && _masterDotsSprite) return _masterDotsSprite;

    const pad = 20;
    const size = Math.ceil((rMainInner + pad) * 2) + 10;
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const g = off.getContext('2d');
    g.translate(size / 2, size / 2);

    const aDots = _scratchA;
    const bDots = _scratchB;
    // Single pass per tooth: draw spokes and dots together
    for (let t = 0; t < state.mainTeeth; t++) {
        const aOn = aDots[t];
        const bOn = bDots[t];
        if (!aOn && !bOn) continue;
        const theta = (t / state.mainTeeth) * Math.PI * 2 - Math.PI / 2;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);

        // Spoke from centre
        g.lineWidth = 4;
        g.shadowBlur = 0;
        if (aOn && bOn) g.strokeStyle = '#c07ae6';
        else if (aOn) g.strokeStyle = '#ff6b8f';
        else g.strokeStyle = '#6ef2ff';
        g.beginPath();
        g.moveTo(0, 0);
        g.lineTo(rMainInner * cosT, rMainInner * sinT);
        g.stroke();

        // Dot(s) at the tooth — offset when both land on same tooth
        g.lineWidth = isMobile ? 1 : 2;
        g.shadowBlur = isMobile ? 0 : 10;
        g.strokeStyle = '#ffffff';
        if (aOn) {
            g.fillStyle = '#ff6b8f';
            g.shadowColor = '#ff6b8f';
            const rA = markerRadius + (aOn && bOn ? -5 : 0);
            g.beginPath();
            g.arc(rA * cosT, rA * sinT, dotRadius, 0, 2 * Math.PI);
            g.fill();
            g.stroke();
        }
        if (bOn) {
            g.fillStyle = '#6ef2ff';
            g.shadowColor = '#6ef2ff';
            const rB = markerRadius + (aOn && bOn ? 5 : 0);
            g.beginPath();
            g.arc(rB * cosT, rB * sinT, dotRadius, 0, 2 * Math.PI);
            g.fill();
            g.stroke();
        }
    }

    _masterDotsSprite = { canvas: off, half: size / 2 };
    _masterDotsSig = sig;
    return _masterDotsSprite;
}

// ── Nested meter circles ────────────────────────────────────────────────
// An experimental addition to the gear visualization: inside the master
// wheel, each meter renders as a concentric circle in its meter color,
// carrying N equally-spaced dot marks (one per pulse). A single radial
// indicator rotates once per measure (locked to the master angle), crossing
// each circle's marks in sequence — where the radial line crosses marks from
// two circles at once, that meter coincidence is visible as radial alignment.
//
// ── Rings view dial ─────────────────────────────────────────────────────
// A standalone clock-face visualization: the outermost ring carries one dot
// per master tick (the full polyrhythm grid, like a clock), the pink/cyan
// rings carry each meter's numbered pulses, and the innermost orange ring
// numbers the four quarter beats. A radial hand locked to the master angle
// sweeps once per measure, crossing mark k of each ring when pulse k fires.
const DIAL_RING_FRACTIONS = { master: 0.96, A: 0.66, B: 0.44, beat: 0.27 };

let _dialSprite = null;
let _dialSig = '';

function getDialSprite(state, dialR, isMobile) {
    const sig = `${state.A}_${state.B}_${state.mainTeeth}_${dialR.toFixed(2)}_${isMobile}`;
    if (_dialSig === sig && _dialSprite) return _dialSprite;

    const pad = 28;
    const size = Math.ceil((dialR + pad) * 2);
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const g = off.getContext('2d');
    g.translate(size / 2, size / 2);

    const rMaster = dialR * DIAL_RING_FRACTIONS.master;
    const rA = dialR * DIAL_RING_FRACTIONS.A;
    const rB = dialR * DIAL_RING_FRACTIONS.B;
    const rBeat = dialR * DIAL_RING_FRACTIONS.beat;

    const drawRing = (r, color) => {
        g.strokeStyle = color;
        g.lineWidth = isMobile ? 1.5 : 2;
        g.beginPath();
        g.arc(0, 0, r, 0, 2 * Math.PI);
        g.stroke();
    };
    drawRing(rMaster, 'rgba(255,255,255,0.30)');
    drawRing(rA, 'rgba(255,51,102,0.55)');
    drawRing(rB, 'rgba(0,229,255,0.55)');
    drawRing(rBeat, 'rgba(255,145,0,0.60)');

    // Outermost ring: one dot per master tick — the full polyrhythm grid
    g.fillStyle = 'rgba(255,255,255,0.85)';
    for (let t = 0; t < state.mainTeeth; t++) {
        const a = -Math.PI / 2 - (t * 2 * Math.PI) / state.mainTeeth;
        g.beginPath();
        g.arc(rMaster * Math.cos(a), rMaster * Math.sin(a), 3.5, 0, 2 * Math.PI);
        g.fill();
    }

    // Meter rings: numbered pulse marks (mark k = pulse k+1)
    const markRing = (N, r, color, dotR, fontPx) => {
        g.font = `bold ${fontPx}px sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        for (let k = 0; k < N; k++) {
            const a = -Math.PI / 2 - (k * 2 * Math.PI) / N;
            const x = r * Math.cos(a);
            const y = r * Math.sin(a);
            g.fillStyle = color;
            g.beginPath();
            g.arc(x, y, dotR, 0, 2 * Math.PI);
            g.fill();
            g.fillStyle = '#0a0a10';
            g.fillText(String(k + 1), x, y + 0.5);
        }
    };
    markRing(state.A, rA, '#ff3366', 8.5, 10);
    markRing(state.B, rB, '#00e5ff', 8.5, 10);
    markRing(4, rBeat, '#ff9100', 8.5, 10);

    _dialSprite = { canvas: off, half: size / 2, rTicks: rMaster, rMeterA: rA, rMeterB: rB, rBeat };
    _dialSig = sig;
    return _dialSprite;
}

/** Draws a rotating dot-ring around a fixed hand at 12 o'clock. */
function drawOrbitRing(ctx, N, r, cx, cy, color, dotR, mainAngle, isMobile, numberLabels = false) {
    if (!Number.isFinite(N) || N <= 0) return;
    const period = (2 * Math.PI) / N;
    // Flash window around the fixed 12 o'clock hand. Larger rings with fewer
    // dots get a wider crossing window; dense rings get a tighter one.
    const flashWindow = Math.min(0.16, Math.max(0.035, period * 0.35));

    ctx.save();
    ctx.translate(cx, cy);
    ctx.fillStyle = color;

    for (let k = 0; k < N; k++) {
        const a = -Math.PI / 2 - (k * 2 * Math.PI) / N - mainAngle;
        const x = r * Math.cos(a);
        const y = r * Math.sin(a);
        // Angular distance from the dot to the fixed 12 o'clock line.
        const delta = a + Math.PI / 2;
        const absDelta = Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta)));
        const hitIntensity = absDelta < flashWindow ? (1 - (absDelta / flashWindow)) : 0;
        const glow = 1.8 * hitIntensity;
        const radius = dotR + glow;

        if (hitIntensity > 0.03) {
            ctx.globalAlpha = 0.45 + 0.45 * hitIntensity;
            ctx.beginPath();
            ctx.arc(x, y, radius + (isMobile ? 1.5 : 2.5), 0, 2 * Math.PI);
            ctx.fill();
            ctx.globalAlpha = 1;
        }

        // Keep non-crossing dots visibly present but unlit.
        ctx.globalAlpha = 0.28 + 0.72 * hitIntensity;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, 2 * Math.PI);
        ctx.fill();
        ctx.globalAlpha = 1;

        if (hitIntensity > 0.45) {
            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.arc(x, y, Math.max(1.5, dotR * 0.55), 0, 2 * Math.PI);
            ctx.fill();
            ctx.fillStyle = color;
        }

        if (numberLabels) {
            ctx.fillStyle = '#0a0a10';
            ctx.font = `bold ${Math.max(8, Math.round(dotR + 1))}px sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(String(k + 1), x, y + 0.5);
            ctx.fillStyle = color;
        }
    }

    ctx.restore();
}

// ── Phase view: orthogonal oscillators / Lissajous curve ───────────────
// Meter A bounces along the x-axis, Meter B along the y-axis. Their combined
// position traces the phase curve of the ratio across one measure.
let _phaseSprite = null;
let _phaseSig = '';

function getPhaseSprite(state, plotSize, isMobile) {
    const margin = isMobile ? 12 : 14;
    const sig = `${state.A}_${state.B}_${plotSize.toFixed(2)}_${margin}_${isMobile}`;
    if (_phaseSig === sig && _phaseSprite) return _phaseSprite;

    const box = Math.ceil(plotSize + margin * 2);
    const off = document.createElement('canvas');
    off.width = box;
    off.height = box;
    const g = off.getContext('2d');

    const plotX = margin;
    const plotY = margin;
    const plotRight = plotX + plotSize;
    const plotBottom = plotY + plotSize;

    g.fillStyle = 'rgba(7, 11, 16, 0.84)';
    g.fillRect(0, 0, box, box);

    g.strokeStyle = 'rgba(255,255,255,0.16)';
    g.lineWidth = isMobile ? 1.25 : 1.5;
    g.strokeRect(plotX, plotY, plotSize, plotSize);
    g.strokeStyle = 'rgba(255,255,255,0.08)';
    g.lineWidth = 1;
    for (const frac of [0.25, 0.5, 0.75]) {
        const gx = plotX + plotSize * frac;
        const gy = plotY + plotSize * frac;
        g.beginPath();
        g.moveTo(gx, plotY);
        g.lineTo(gx, plotBottom);
        g.stroke();
        g.beginPath();
        g.moveTo(plotX, gy);
        g.lineTo(plotRight, gy);
        g.stroke();
    }

    const samples = Math.max(180, Math.round(plotSize * 1.6));
    g.save();
    g.beginPath();
    for (let i = 0; i <= samples; i++) {
        const t = (i / samples) * 2 * Math.PI;
        const x = plotX + ((Math.cos(t * state.A) + 1) / 2) * plotSize;
        const y = plotY + (1 - ((Math.cos(t * state.B) + 1) / 2)) * plotSize;
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
    }
    g.strokeStyle = 'rgba(255,255,255,0.28)';
    g.lineWidth = isMobile ? 2.25 : 2.75;
    g.stroke();
    g.strokeStyle = '#6ef2ff';
    g.globalAlpha = 0.20;
    g.lineWidth = isMobile ? 4.5 : 5.5;
    g.stroke();
    g.restore();

    _phaseSprite = { canvas: off, half: box / 2, margin, plotSize };
    _phaseSig = sig;
    return _phaseSprite;
}

function drawPhaseView(ctx, state, cx, cy, dialR, isMobile) {
    const plotSize = Math.min(isMobile ? 168 : 206, Math.round(dialR * 1.24));
    const sprite = getPhaseSprite(state, plotSize, isMobile);
    const originX = cx - sprite.half;
    const originY = cy - sprite.half - (isMobile ? 7 : 9);
    const plotX = originX + sprite.margin;
    const plotY = originY + sprite.margin;
    const plotRight = plotX + sprite.plotSize;
    const plotBottom = plotY + sprite.plotSize;

    ctx.drawImage(sprite.canvas, originX, originY);

    const xPhase = (Math.cos(state.mainAngle * state.A) + 1) / 2;
    const yPhase = (Math.cos(state.mainAngle * state.B) + 1) / 2;
    const pointX = plotX + xPhase * sprite.plotSize;
    const pointY = plotY + (1 - yPhase) * sprite.plotSize;
    const xBallY = plotBottom - (isMobile ? 12 : 14);
    const yBallX = plotX + (isMobile ? 12 : 14);
    const xBallX = pointX;
    const yBallY = pointY;
    const measureProgress = (((state.mainAngle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI);
    const countUp = (n) => ((Math.floor(measureProgress * n) % n) + n) % n + 1;
    const aCount = countUp(state.A);
    const bCount = countUp(state.B);
    const aCounter = `A ${aCount}`;
    const bCounter = `B ${bCount}`;
    const beatCount = countUp(4);
    const beatPhase = measureProgress * 4;
    const activeBeatIdx = ((Math.floor(beatPhase) % 4) + 4) % 4;
    const activeBeatGlow = 1 - (beatPhase - Math.floor(beatPhase));

    ctx.save();
    ctx.lineWidth = isMobile ? 1.25 : 1.5;
    ctx.setLineDash([6, 6]);
    ctx.strokeStyle = 'rgba(255,107,143,0.28)';
    ctx.beginPath();
    ctx.moveTo(xBallX, xBallY);
    ctx.lineTo(pointX, pointY);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(110,242,255,0.28)';
    ctx.beginPath();
    ctx.moveTo(yBallX, yBallY);
    ctx.lineTo(pointX, pointY);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = 'rgba(255,255,255,0.40)';
    ctx.beginPath();
    ctx.moveTo(pointX, plotY);
    ctx.lineTo(pointX, plotBottom);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(plotX, pointY);
    ctx.lineTo(plotRight, pointY);
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.shadowBlur = isMobile ? 0 : 18;
    ctx.shadowColor = '#ffffff';
    ctx.beginPath();
    ctx.arc(pointX, pointY, isMobile ? 5.25 : 6.5, 0, 2 * Math.PI);
    ctx.fill();
    ctx.shadowBlur = 0;

    const drawBall = (x, y, fill, label) => {
        ctx.fillStyle = fill;
        ctx.shadowBlur = isMobile ? 0 : 12;
        ctx.shadowColor = fill;
        ctx.beginPath();
        ctx.arc(x, y, isMobile ? 8 : 9.5, 0, 2 * Math.PI);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = isMobile ? 1 : 1.25;
        ctx.stroke();
        ctx.fillStyle = '#0a0a10';
        ctx.font = `bold ${isMobile ? 9 : 10}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x, y + 0.5);
    };

    ctx.strokeStyle = 'rgba(255,255,255,0.20)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(plotX, xBallY);
    ctx.lineTo(plotRight, xBallY);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(yBallX, plotY);
    ctx.lineTo(yBallX, plotBottom);
    ctx.stroke();

    drawBall(xBallX, xBallY, '#ff6b8f', 'A');
    drawBall(yBallX, yBallY, '#6ef2ff', 'B');

    // 4/4 beat schema overlaid on the same phase curve: four fixed landmarks
    // show where each quarter beat maps into A/B phase space.
    const beatMarkers = [];
    for (let k = 0; k < 4; k++) {
        const t = (k / 4) * 2 * Math.PI;
        const bx = plotX + ((Math.cos(t * state.A) + 1) / 2) * sprite.plotSize;
        const by = plotY + (1 - ((Math.cos(t * state.B) + 1) / 2)) * sprite.plotSize;
        beatMarkers.push({ x: bx, y: by, beat: k + 1, idx: k });
    }

    // Merge overlapping quarter-beat landmarks into one marker with a compact
    // combined label (e.g. 2/4) so timing remains explicit without extra dots.
    const beatGroups = [];
    const overlapPx = isMobile ? 7 : 8;
    for (const marker of beatMarkers) {
        let group = null;
        for (const candidate of beatGroups) {
            if (Math.hypot(candidate.x - marker.x, candidate.y - marker.y) <= overlapPx) {
                group = candidate;
                break;
            }
        }
        if (!group) {
            group = { x: marker.x, y: marker.y, beats: [], indices: [] };
            beatGroups.push(group);
        }
        group.beats.push(marker.beat);
        group.indices.push(marker.idx);
    }

    beatGroups.forEach((group) => {
        const isActive = group.indices.includes(activeBeatIdx);
        if (isActive && activeBeatGlow > 0.05) {
            ctx.save();
            ctx.globalAlpha = 0.18 + 0.22 * activeBeatGlow;
            ctx.fillStyle = '#ffb347';
            ctx.beginPath();
            ctx.arc(group.x, group.y, (isMobile ? 13.5 : 16) + 3.5 * activeBeatGlow, 0, 2 * Math.PI);
            ctx.fill();
            ctx.restore();
        }

        const label = group.beats.length > 1
            ? group.beats.join('/')
            : String(group.beats[0]);

        ctx.fillStyle = '#ff9100';
        ctx.beginPath();
        ctx.arc(group.x, group.y, isMobile ? 7.25 : 8.5, 0, 2 * Math.PI);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = isMobile ? 1 : 1.25;
        ctx.stroke();
        ctx.fillStyle = '#0a0a10';
        ctx.font = `bold ${group.beats.length > 1 ? (isMobile ? 8 : 9) : (isMobile ? 9 : 10)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, group.x, group.y + 0.5);
    });

    // Axis-aligned live counters: A runs on x-axis, B runs on y-axis.
    ctx.fillStyle = 'rgba(7, 11, 16, 0.90)';
    ctx.strokeStyle = 'rgba(255,255,255,0.20)';
    ctx.lineWidth = 1.25;
    ctx.font = `bold ${isMobile ? 10 : 11}px monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const aCounterW = isMobile ? 78 : 92;
    const aCounterH = isMobile ? 18 : 20;
    const aCounterX = cx - aCounterW / 2;
    const aCounterY = plotBottom + (isMobile ? 10 : 12);
    ctx.fillRect(aCounterX, aCounterY, aCounterW, aCounterH);
    ctx.strokeRect(aCounterX + 0.5, aCounterY + 0.5, aCounterW - 1, aCounterH - 1);
    ctx.fillStyle = '#ff6b8f';
    ctx.fillText(aCounter, cx, aCounterY + aCounterH / 2 + 0.5);

    const bCounterW = isMobile ? 78 : 92;
    const bCounterH = isMobile ? 18 : 20;
    const bCounterX = plotX - (isMobile ? 24 : 28);
    const bCounterY = (plotY + plotBottom) / 2;
    ctx.save();
    ctx.translate(bCounterX, bCounterY);
    ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = 'rgba(7, 11, 16, 0.90)';
    ctx.strokeStyle = 'rgba(255,255,255,0.20)';
    ctx.fillRect(-bCounterW / 2, -bCounterH / 2, bCounterW, bCounterH);
    ctx.strokeRect(-bCounterW / 2 + 0.5, -bCounterH / 2 + 0.5, bCounterW - 1, bCounterH - 1);
    ctx.fillStyle = '#6ef2ff';
    ctx.fillText(bCounter, 0, 0.5);
    ctx.restore();

    ctx.fillStyle = '#ff6b8f';
    ctx.font = `bold ${isMobile ? 10 : 11}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`A (${state.A})`, xBallX, xBallY + (isMobile ? 12 : 13));
    ctx.fillStyle = '#6ef2ff';
    ctx.fillText(`B (${state.B})`, yBallX, yBallY - (isMobile ? 12 : 13));
    ctx.fillStyle = '#ffb347';
    ctx.font = `bold ${isMobile ? 9 : 10}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`4/4 beat ${beatCount}`, (plotX + plotRight) / 2, plotY - (isMobile ? 11 : 13));

    ctx.restore();
}

// ── Phase 3D view: A/B plane plus master-beat depth ────────────────────
// Extends the phase diagram into a projected 3D space where the 4/4 master
// beat becomes depth, so the current ratio draws a spatial path instead of a
// flat curve.
let _phase3dGeom = null;
let _phase3dGeomSig = '';

function projectPhase3D(x, y, z, centerX, centerY, scale) {
    const yaw = -Math.PI / 5;
    const pitch = Math.PI / 6;
    const x0 = (x - 0.5) * 2;
    const y0 = (y - 0.5) * 2;
    const z0 = (z - 0.5) * 2;

    const cosYaw = Math.cos(yaw);
    const sinYaw = Math.sin(yaw);
    const x1 = x0 * cosYaw + z0 * sinYaw;
    const z1 = -x0 * sinYaw + z0 * cosYaw;

    const cosPitch = Math.cos(pitch);
    const sinPitch = Math.sin(pitch);
    const y1 = y0 * cosPitch - z1 * sinPitch;

    return {
        x: centerX + x1 * scale,
        y: centerY - y1 * scale,
        depth: z1,
    };
}

function getPhase3DGeometry(state, centerX, centerY, scale, plotSize) {
    const sig = `${state.A}_${state.B}_${centerX.toFixed(2)}_${centerY.toFixed(2)}_${scale.toFixed(3)}_${plotSize.toFixed(2)}`;
    if (_phase3dGeom && _phase3dGeomSig === sig) return _phase3dGeom;

    const samples = Math.max(160, Math.round(plotSize * 1.3));
    const rawCorners = [
        [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
        [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
    ].map(([x, y, z]) => projectPhase3D(x, y, z, centerX, centerY, scale));

    const rawPath = [];
    for (let i = 0; i <= samples; i++) {
        const t = (i / samples) * 2 * Math.PI;
        const x = (Math.cos(t * state.A) + 1) / 2;
        const y = (Math.cos(t * state.B) + 1) / 2;
        const z = (Math.cos(t * 4) + 1) / 2;
        rawPath.push(projectPhase3D(x, y, z, centerX, centerY, scale));
    }

    const bounds = [{ x: centerX, y: centerY }].concat(rawCorners, rawPath);
    const minX = Math.min(...bounds.map((pt) => pt.x));
    const maxX = Math.max(...bounds.map((pt) => pt.x));
    const minY = Math.min(...bounds.map((pt) => pt.y));
    const maxY = Math.max(...bounds.map((pt) => pt.y));
    const shiftX = centerX - (minX + maxX) / 2;
    const shiftY = centerY - (minY + maxY) / 2;
    const shift = (pt) => ({ x: pt.x + shiftX, y: pt.y + shiftY, depth: pt.depth });

    _phase3dGeom = {
        centerPoint: { x: centerX + shiftX, y: centerY + shiftY },
        shiftX,
        shiftY,
        corners: rawCorners.map(shift),
        path: rawPath.map(shift),
    };
    _phase3dGeomSig = sig;
    return _phase3dGeom;
}

function drawPhase3DView(ctx, state, cx, cy, dialR, isMobile) {
    const plotSize = Math.min(isMobile ? 194 : 244, Math.round(dialR * 1.18));
    const scale = plotSize * 0.33;
    const centerX = cx;
    const centerY = cy + (isMobile ? 4 : 8);
    const measureProgress = (((state.mainAngle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI);
    const countUp = (n) => ((Math.floor(measureProgress * n) % n) + n) % n + 1;
    const aCount = countUp(state.A);
    const bCount = countUp(state.B);
    const beatCount = countUp(4);

    const ax = (Math.cos(state.mainAngle * state.A) + 1) / 2;
    const ay = (Math.cos(state.mainAngle * state.B) + 1) / 2;
    const az = (Math.cos(state.mainAngle * 4) + 1) / 2;
    const geom = getPhase3DGeometry(state, centerX, centerY, scale, plotSize);
    const shift = (pt) => ({ x: pt.x + geom.shiftX, y: pt.y + geom.shiftY });
    const p = shift(projectPhase3D(ax, ay, az, centerX, centerY, scale));
    const px = shift(projectPhase3D(ax, 0, 0, centerX, centerY, scale));
    const py = shift(projectPhase3D(0, ay, 0, centerX, centerY, scale));
    const pz = shift(projectPhase3D(0, 0, az, centerX, centerY, scale));
    const centerPoint = geom.centerPoint;
    const spx = px;
    const spy = py;
    const spz = pz;
    const sp = p;
    const path = geom.path;
    const corners = geom.corners;

    const ball = (pt, fill, label, radius = (isMobile ? 7.5 : 9), fontPx = (isMobile ? 9 : 10)) => {
        ctx.save();
        ctx.fillStyle = fill;
        ctx.shadowBlur = isMobile ? 0 : 12;
        ctx.shadowColor = fill;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, radius, 0, 2 * Math.PI);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = isMobile ? 1 : 1.25;
        ctx.stroke();
        ctx.fillStyle = '#0a0a10';
        ctx.font = `bold ${fontPx}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, pt.x, pt.y + 0.5);
        ctx.restore();
    };

    const line = (a, b, color, width = 1.5) => {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.restore();
    };

    const drawCornerCounter = (corner, value, color) => {
        const dx = corner.x - centerPoint.x;
        const dy = corner.y - centerPoint.y;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const anchorX = corner.x + ux * (isMobile ? 16 : 20);
        const anchorY = corner.y + uy * (isMobile ? 16 : 20);
        const boxW = isMobile ? 28 : 34;
        const boxH = isMobile ? 18 : 22;

        ctx.save();
        ctx.translate(anchorX, anchorY);
        ctx.fillStyle = 'rgba(7, 11, 16, 0.90)';
        ctx.strokeStyle = 'rgba(255,255,255,0.20)';
        ctx.lineWidth = 1.1;
        ctx.fillRect(-boxW / 2, -boxH / 2, boxW, boxH);
        ctx.strokeRect(-boxW / 2 + 0.5, -boxH / 2 + 0.5, boxW - 1, boxH - 1);
        ctx.fillStyle = color;
        ctx.font = `bold ${isMobile ? 10 : 12}px monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(value), 0, 0.5);
        ctx.restore();
    };

    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = isMobile ? 1.25 : 1.5;
    [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]].forEach(([a, b]) => line(corners[a], corners[b], 'rgba(255,255,255,0.16)', isMobile ? 1.25 : 1.5));
    ctx.strokeStyle = 'rgba(110,242,255,0.38)';
    ctx.lineWidth = isMobile ? 2.25 : 2.75;
    ctx.beginPath();
    path.forEach((pt, i) => {
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
    });
    ctx.stroke();
    ctx.restore();

    line(centerPoint, spx, 'rgba(255,107,143,0.35)', 1.75);
    line(centerPoint, spy, 'rgba(110,242,255,0.35)', 1.75);
    line(centerPoint, spz, 'rgba(255,145,0,0.35)', 1.75);
    line(spx, sp, 'rgba(255,107,143,0.22)', 1.25);
    line(spy, sp, 'rgba(110,242,255,0.22)', 1.25);
    line(spz, sp, 'rgba(255,145,0,0.22)', 1.25);

    drawCornerCounter(corners[1], aCount, '#ff6b8f');
    drawCornerCounter(corners[3], bCount, '#6ef2ff');
    drawCornerCounter(corners[4], beatCount, '#ff9100');

    ball(spx, '#ff6b8f', 'A');
    ball(spy, '#6ef2ff', 'B');
    ball(spz, '#ff9100', '4', isMobile ? 9.5 : 12, isMobile ? 10 : 12);
    ball(sp, '#ffffff', '');
}

// ── Shapes view: star polygons ──────────────────────────────────────────

/**
 * Shared top block for every round view: the master-cycle line (with the
 * cycle counter when the phrase spans multiple cycles) and the two meter
 * descriptors. Drawn once per frame so it is identical across views.
 */
// measureText forces font layout work, so widths are cached per font+text —
// the Voice view measures its syllables every frame, and words repeat.
const _textWidthCache = new Map();

function textWidth(ctx, text) {
    const key = ctx.font + '|' + text;
    let w = _textWidthCache.get(key);
    if (w === undefined) {
        w = ctx.measureText(text).width;
        _textWidthCache.set(key, w);
    }
    return w;
}

/** Shared sweep flash: lights the nearest mark of a ring as the hand crosses it. */
function drawRingFlash(ctx, N, r, cx, cy, color, dotR, mainAngle, isMobile) {
    const period = (2 * Math.PI) / N;
    const pos = (((mainAngle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI));
    const pNorm = pos / period;
    const k = Math.floor(pNorm) % N;
    const intensity = 1 - (pNorm - Math.floor(pNorm));
    if (intensity <= 0.03) return;
    const a = -Math.PI / 2 - k * period;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.globalAlpha = 0.35 + 0.45 * intensity;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(r * Math.cos(a), r * Math.sin(a), dotR + 2.5, 0, 2 * Math.PI);
    ctx.fill();
    if (intensity > 0.55) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(r * Math.cos(a), r * Math.sin(a), dotR * 0.75, 0, 2 * Math.PI);
        ctx.fill();
    }
    ctx.restore();
}


/** Draws one projected-rhythm marker: lane-colored, white-ringed, glowing. */
function drawProjectedMarker(ctx, x, y, color, radius, active, isMobile, alpha = 1) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = isMobile ? 1 : 1.5;
    if (!isMobile) {
        ctx.shadowColor = color;
        ctx.shadowBlur = active ? 16 : 7;
    }
    ctx.beginPath();
    ctx.arc(x, y, radius * (active ? 1.25 : 1), 0, 2 * Math.PI);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.stroke();
    if (active) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1.5, radius * 0.42), 0, 2 * Math.PI);
        ctx.fill();
    }
    ctx.restore();
}

/** Static projected rhythm ring (Rings/Shapes/Gears, optionally rotated). */
function drawProjectedRingMarkers(ctx, ticks, N, r, cx, cy, color, dotR, currentTick, rotation, isMobile) {
    if (!ticks.length || !N) return;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.26;
    ctx.lineWidth = isMobile ? 1 : 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.globalAlpha = 1;
    const step = (2 * Math.PI) / N;
    for (const tick of ticks) {
        const angle = -Math.PI / 2 - tick * step + rotation;
        drawProjectedMarker(
            ctx,
            r * Math.cos(angle),
            r * Math.sin(angle),
            color,
            dotR,
            tick === currentTick,
            isMobile
        );
    }
    ctx.restore();
}

/** Inner-circle projection with lane-colored spokes for the Gears view. */
function drawProjectedInnerRingMarkers(ctx, ticks, N, r, hubR, cx, cy, color, dotR, rotation, isMobile) {
    if (!ticks.length || !N) return;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.24;
    ctx.lineWidth = isMobile ? 1 : 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.globalAlpha = 1;
    const step = (2 * Math.PI) / N;
    const flashWindow = Math.min(0.16, Math.max(0.035, step * 0.35));
    for (const tick of ticks) {
        // Locked to the gear rotation; mirror the tick order inside this ring
        // so each tick reaches 12 o'clock when its pulse fires.
        const angle = projectedRotationAngle(tick, N, rotation);
        const x = r * Math.cos(angle);
        const y = r * Math.sin(angle);
        const delta = angle + Math.PI / 2;
        const absDelta = Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta)));
        const hit = absDelta < flashWindow ? 1 - (absDelta / flashWindow) : 0;
        const active = hit > 0.45;
        ctx.globalAlpha = 0.4 + 0.42 * hit;
        ctx.strokeStyle = color;
        ctx.lineWidth = active ? (isMobile ? 2 : 2.5) : (isMobile ? 1.25 : 1.75);
        ctx.beginPath();
        ctx.moveTo(hubR * Math.cos(angle), hubR * Math.sin(angle));
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.globalAlpha = 1;
        drawProjectedMarker(ctx, x, y, color, dotR, active, isMobile, 0.65 + 0.35 * hit);
    }
    ctx.restore();
}

/** Rotating projected rhythm ring for the Orbit view. */
function drawProjectedOrbitMarkers(ctx, ticks, N, r, cx, cy, color, dotR, mainAngle, isMobile) {
    if (!ticks.length || !N) return;
    const period = (2 * Math.PI) / N;
    const flashWindow = Math.min(0.16, Math.max(0.035, period * 0.35));
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.26;
    ctx.lineWidth = isMobile ? 1 : 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.globalAlpha = 1;
    for (const tick of ticks) {
        // Mirror the tick order inside this projection ring so tick 0 starts at
        // 12 o'clock and each tick reaches the top when its pulse fires, while
        // still rotating in lockstep with the other orbit rings.
        const angle = projectedRotationAngle(tick, N, -mainAngle);
        const delta = angle + Math.PI / 2;
        const absDelta = Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta)));
        const hit = absDelta < flashWindow ? 1 - (absDelta / flashWindow) : 0;
        drawProjectedMarker(
            ctx,
            r * Math.cos(angle),
            r * Math.sin(angle),
            color,
            dotR,
            hit > 0.45,
            isMobile,
            0.5 + 0.5 * hit
        );
    }
    ctx.restore();
}

/** Connects projected hits into a polygon for the Shapes view. */
function drawProjectedPolygon(ctx, ticks, N, r, cx, cy, color, isMobile) {
    if (ticks.length < 3 || !N) return;
    ctx.save();
    ctx.translate(cx, cy);
    const step = (2 * Math.PI) / N;
    ctx.beginPath();
    ticks.forEach((tick, index) => {
        const angle = -Math.PI / 2 - tick * step;
        const x = r * Math.cos(angle);
        const y = r * Math.sin(angle);
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.12;
    ctx.fill();
    ctx.globalAlpha = 0.72;
    ctx.strokeStyle = color;
    ctx.lineWidth = isMobile ? 1.5 : 2;
    ctx.stroke();
    ctx.restore();
}

// ── Voice view: Anlo Ewe verbalization (Kpla / Ka / Tu) ─────────────────
// For one master measure, every tick that fires a meter pulse becomes a
// spoken syllable: 'Kpla' when both meters strike together (both hands),
// 'Ka' for each lone Meter A pulse (strong hand), 'Tu' for each lone Meter
// B pulse (weak hand). Speaking the strip in time with the playhead taps
// and verbalizes the polyrhythm — C. K. Ladzekpo's hand-rhythm method.
//
// The strip (all syllables at rest alpha + the key line) only changes when
// the meters or font change, so it is pre-rendered to a sprite. A frame is
// a blit plus the active syllable, instead of re-flowing and re-rasterizing
// every syllable at the draw rate.
const VERBAL_COLORS = { Kpla: '#d8b4fe', Ka: '#ff6b8f', Tu: '#6ef2ff' };

function buildVerbalSequence(state) {
    const seq = [];
    for (let t = 0; t < state.mainTeeth; t++) {
        const aOn = t % state.teethA === 0;
        const bOn = t % state.teethB === 0;
        if (!aOn && !bOn) continue;
        seq.push({
            word: aOn && bOn ? 'Kpla' : aOn ? 'Ka' : 'Tu',
            kind: aOn && bOn ? 'Kpla' : aOn ? 'Ka' : 'Tu',
            tick: t
        });
    }
    return seq;
}

/** Offscreen context for cached width measurement (shared with textWidth). */
let _measureCtx = null;

let _verbalCache = null;

/**
 * Builds (once per meter/font signature) the verbal sequence, the wrapped
 * lyric-row layout, and a sprite holding every syllable at rest alpha plus
 * the key line. items[] runs parallel to seq[] and stores sprite-space
 * positions, so the live pass only has to look up the active word.
 */
function getVerbalView(state, stripMax, isMobile) {
    const sig = `${state.mainTeeth}_${state.teethA}_${state.teethB}_${stripMax}_${isMobile}`;
    if (_verbalCache && _verbalCache.sig === sig) return _verbalCache;

    const seq = buildVerbalSequence(state);
    const stripFont = `bold ${isMobile ? 15 : 18}px sans-serif`;
    const wordGap = 16;
    const lineHeight = 34;

    // Pass 1: break the syllables into rows (same wrapping as the lyrics).
    if (!_measureCtx) _measureCtx = document.createElement('canvas').getContext('2d');
    _measureCtx.font = stripFont;
    const rows = [];
    let cur = { items: [], width: 0 };
    for (const s of seq) {
        const w = textWidth(_measureCtx, s.word);
        const add = cur.items.length ? wordGap + w : w;
        if (cur.items.length && cur.width + add > stripMax) {
            rows.push(cur);
            cur = { items: [], width: 0 };
        }
        cur.items.push({ s, w });
        cur.width += add;
    }
    if (cur.items.length) rows.push(cur);

    // Pass 2: pre-render the strip sprite. Words keep the exact positions of
    // the old live pass (center-aligned at x, advancing x by width + gap).
    const padX = 40;
    const topPad = 26;            // first baseline, room for ascenders above
    const spriteW = stripMax + padX * 2;
    const nRows = rows.length;
    const spriteH = topPad + nRows * lineHeight + 12 + 22;
    const off = document.createElement('canvas');
    off.width = spriteW;
    off.height = spriteH;
    const g = off.getContext('2d');
    g.textAlign = 'center';
    g.font = stripFont;

    const items = [];
    const rowHalf = [];
    for (let ri = 0; ri < nRows; ri++) {
        const row = rows[ri];
        rowHalf.push(row.width / 2);
        const y = topPad + ri * lineHeight;
        let x = spriteW / 2 - row.width / 2;
        for (const item of row.items) {
            g.globalAlpha = 0.8;
            g.fillStyle = VERBAL_COLORS[item.s.kind];
            g.fillText(item.s.word, x, y);
            // x is stored relative to the sprite center so the live pass can
            // position straight onto the main canvas as cx + item.x.
            items.push({ s: item.s, w: item.w, x: x - spriteW / 2, y, row: ri });
            x += item.w + wordGap;
        }
    }
    g.globalAlpha = 1;
    g.font = '12px sans-serif';
    g.fillStyle = '#8a8a9c';
    g.fillText('Kpla = both meters together (both hands) — sounds like "Pla" · Ka = Meter A (strong hand) · Tu = Meter B (weak hand)', spriteW / 2, topPad + nRows * lineHeight + 12);

    _verbalCache = { sig, seq, items, rowHalf, sprite: off, spriteW, stripFont, topPad, lineHeight };
    return _verbalCache;
}

function drawVerbalizationView(ctx, state, cx, cy, dialR, timelineX, timelineWidth, masterCurrentCycle, isMobile) {
    const stepSize = (2 * Math.PI) / state.mainTeeth;
    const masterTick = ((Math.floor(state.mainAngle / stepSize) % state.mainTeeth) + state.mainTeeth) % state.mainTeeth;
    const v = getVerbalView(state, timelineWidth + 120, isMobile);
    const seq = v.seq;

    // The syllable to say right now: the last one whose tick has been reached
    let activeIdx = seq.length - 1;
    for (let i = 0; i < seq.length; i++) {
        if (seq[i].tick <= masterTick) activeIdx = i;
        else break;
    }
    const active = seq[activeIdx];
    const it = v.items[activeIdx];

    // Cached strip: every syllable at rest alpha + the key line, one blit.
    const stripTopY = cy + 70 - v.topPad;
    const stripLeftX = cx - v.spriteW / 2;
    ctx.drawImage(v.sprite, stripLeftX, stripTopY);

    // Dim the already-spoken prefix: one band per full row above the active
    // row, plus a partial band up to the active word on its own row.
    const rowBandTop = v.topPad + it.row * v.lineHeight - 22;
    const partialW = it.x - it.w / 2 + v.rowHalf[it.row];
    if (it.row > 0 || partialW > 0.5) {
        ctx.fillStyle = 'rgba(8,8,12,0.6)';
        if (it.row > 0) ctx.fillRect(stripLeftX, stripTopY + v.topPad - 22, v.spriteW, it.row * v.lineHeight);
        if (partialW > 0.5) ctx.fillRect(cx - v.rowHalf[it.row], stripTopY + rowBandTop, partialW, 32);
    }

    // Active syllable at full alpha with its white underline (redrawn live).
    // Clear the cached word first so it is rendered once, not over its own
    // semi-transparent sprite copy.
    ctx.font = v.stripFont;
    ctx.textAlign = 'center';
    const wordX = cx + it.x;
    const wordY = stripTopY + it.y;
    const fontPx = parseInt(v.stripFont.match(/(\d+)px/)?.[1] || '18', 10);
    ctx.fillStyle = '#08080c';
    ctx.fillRect(wordX - it.w / 2 - 3, wordY - fontPx, it.w + 6, fontPx * 1.35);
    ctx.fillStyle = VERBAL_COLORS[active.kind];
    ctx.fillText(active.word, wordX, wordY);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(wordX - 4, wordY + 8);
    ctx.lineTo(wordX + it.w + 4, wordY + 8);
    ctx.stroke();

    // Big current syllable — what to say now
    ctx.font = `bold ${isMobile ? 44 : 60}px sans-serif`;
    ctx.fillStyle = VERBAL_COLORS[active.kind];
    ctx.fillText(active.word, cx, cy - 20);
}

// ── Align view: coincidence map + countdown ─────────────────────────────
// Three lanes (4/4 beat, Meter A, Meter B) share one measure laid out left
// to right. Vertical connectors mark every tick where meter pulses coincide,
// and a countdown states how many pulses remain until the next alignment —
// the question an ensemble player actually counts.
let _alignSprite = null;
let _alignSig = '';

function getAlignSprite(state, isMobile) {
    const laneWidth = 700;
    const sig = `${state.A}_${state.B}_${state.mainTeeth}_${isMobile}`;
    if (_alignSig === sig && _alignSprite) return _alignSprite;

    const labelW = 90;
    const laneSpan = 75;
    const w = laneWidth + labelW + 20;
    const h = laneSpan * 2 + 90;
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const g = off.getContext('2d');
    const x0 = labelW + 10;
    const yBeat = 55;
    const yA = yBeat + laneSpan;
    const yB = yBeat + laneSpan * 2;

    const laneAxis = (y, color, label) => {
        g.strokeStyle = '#2d2d3d';
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(x0, y);
        g.lineTo(x0 + laneWidth, y);
        g.stroke();
        g.fillStyle = color;
        g.font = 'bold 11px sans-serif';
        g.textAlign = 'right';
        g.fillText(label, x0 - 10, y + 4);
    };
    laneAxis(yBeat, '#ff9100', '4/4 beat');
    laneAxis(yA, '#ff3366', 'Meter A');
    laneAxis(yB, '#00e5ff', 'Meter B');

    const tickX = (t) => x0 + (t / state.mainTeeth) * laneWidth;
    const mark = (t, y, color, number) => {
        g.fillStyle = color;
        g.beginPath();
        g.arc(tickX(t), y, isMobile ? 7 : 8.5, 0, 2 * Math.PI);
        g.fill();
        if (number !== undefined) {
            g.fillStyle = '#0a0a10';
            g.font = `bold ${isMobile ? 9 : 10}px sans-serif`;
            g.textAlign = 'center';
            g.textBaseline = 'middle';
            g.fillText(String(number), tickX(t), y + 0.5);
        }
    };

    // Coincidence connectors first (under the marks)
    const coincideTicks = [];
    for (let t = 0; t < state.mainTeeth; t++) {
        if (t % state.teethA === 0 && t % state.teethB === 0) coincideTicks.push(t);
    }
    g.strokeStyle = 'rgba(255,255,255,0.35)';
    g.lineWidth = 2;
    coincideTicks.forEach(t => {
        g.beginPath();
        g.moveTo(tickX(t), yBeat - 18);
        g.lineTo(tickX(t), yB + 18);
        g.stroke();
    });

    for (let q = 0; q < 4; q++) mark((q * state.mainTeeth) / 4, yBeat, '#ff9100', q + 1);
    for (let k = 0; k < state.A; k++) mark(k * state.teethA, yA, '#ff3366', k + 1);
    for (let k = 0; k < state.B; k++) mark(k * state.teethB, yB, '#00e5ff', k + 1);
    coincideTicks.forEach(t => {
        g.strokeStyle = '#c07ae6';
        g.lineWidth = 2;
        g.beginPath();
        g.arc(tickX(t), yA, isMobile ? 9 : 11, 0, 2 * Math.PI);
        g.stroke();
        g.beginPath();
        g.arc(tickX(t), yB, isMobile ? 9 : 11, 0, 2 * Math.PI);
        g.stroke();
    });

    return { canvas: off, width: w, height: h, labelW, x0, laneWidth, laneSpan, yBeat, yA, yB, coincideTicks };
}

function drawAlignView(ctx, state, cx, cy, dialR, timelineX, timelineWidth, masterCurrentCycle, isMobile, projection = null) {
    const stepSize = (2 * Math.PI) / state.mainTeeth;
    const sprite = getAlignSprite(state, isMobile);
    // Shifted up so the lanes and countdown sit clear of the master cycle
    // timeline below (which starts around y = 395 with its markers).
    const originY = cy - sprite.laneSpan - 55;
    const originX = timelineX - (sprite.width - timelineWidth) / 2;
    const projectedY = sprite.yB + 50;
    ctx.drawImage(sprite.canvas, originX, originY);

    // Live playhead sweeping all three lanes (and the projection lane)
    const measureProgress = (((state.mainAngle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI);
    const px = originX + sprite.x0 + measureProgress * sprite.laneWidth;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, originY + sprite.yBeat - 26);
    ctx.lineTo(px, originY + (projection ? projectedY + 26 : sprite.yB + 26));
    ctx.stroke();

    // Sweep flashes: a mark lights crisply as the playhead crosses it —
    // full brightness for a short window after the crossing, no decay trail.
    const flashLane = (N, y, color, dotR) => {
        const period = (2 * Math.PI) / N;
        const pos = (((state.mainAngle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI));
        const pNorm = pos / period;
        const k = Math.floor(pNorm) % N;
        const sinceCrossing = pNorm - Math.floor(pNorm);
        if (sinceCrossing >= 0.22) return;
        const t = k * (state.mainTeeth / N);
        ctx.save();
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(originX + sprite.x0 + (t / state.mainTeeth) * sprite.laneWidth, y, dotR + 2, 0, 2 * Math.PI);
        ctx.fill();
        ctx.restore();
    };
    flashLane(4, originY + sprite.yBeat, '#ff9100', 8.5);
    flashLane(state.A, originY + sprite.yA, '#ff6b8f', 8.5);
    flashLane(state.B, originY + sprite.yB, '#6ef2ff', 8.5);

    if (projection) {
        const color = resolveCanvasColor(projection.color);
        const laneY = originY + projectedY;
        const currentTick = ((Math.floor(state.mainAngle / stepSize) % state.mainTeeth) + state.mainTeeth) % state.mainTeeth;
        ctx.strokeStyle = '#2d2d3d';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(originX + sprite.x0, laneY);
        ctx.lineTo(originX + sprite.x0 + sprite.laneWidth, laneY);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(projection.label, originX + sprite.labelW, laneY + 4);
        for (const tick of projection.ticks) {
            const x = originX + sprite.x0 + (tick / state.mainTeeth) * sprite.laneWidth;
            drawProjectedMarker(ctx, x, laneY, color, isMobile ? 5 : 6, tick === currentTick, isMobile);
        }
    }
}

// ── Clock view: old-school digital counters ────────────────────────────
// One measure shown as four synchronized counters (left→right):
// Meter A, Meter B, 4/4 reference beat, and master pulse grid. Each field
// counts 1..N at its own cadence and resets at the cycle boundary.
function drawClockView(ctx, state, cx, cy, dialR, isMobile) {
    const measureProgress = (((state.mainAngle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI);
    const countUp = (n) => ((Math.floor(measureProgress * n) % n) + n) % n + 1;
    // Flash whenever Meter A and Meter B strike together on the same master
    // pulse (e.g. 6:4 -> pulses 1 and 7 in a 12-pulse cycle).
    const pulsePos = measureProgress * state.mainTeeth;
    const pulseIndex = ((Math.floor(pulsePos) % state.mainTeeth) + state.mainTeeth) % state.mainTeeth;
    const sincePulse = pulsePos - Math.floor(pulsePos);
    const isCoincidencePulse = (pulseIndex % state.teethA === 0) && (pulseIndex % state.teethB === 0);
    const coincideWindow = 0.24;
    const coincideFlash = isCoincidencePulse && sincePulse < coincideWindow
        ? (1 - (sincePulse / coincideWindow))
        : 0;

    const fields = [
        { label: `A (${state.A})`, value: countUp(state.A), color: '#ff6b8f' },
        { label: `B (${state.B})`, value: countUp(state.B), color: '#6ef2ff' },
        { label: '4/4', value: countUp(4), color: '#ffb347' },
        { label: `Pulse (${state.mainTeeth})`, value: countUp(state.mainTeeth), color: '#f5f5f7' }
    ];

    const pad2 = (n) => String(n).padStart(2, '0');
    const boxW = isMobile ? 96 : 118;
    const boxH = isMobile ? 96 : 112;
    const gap = isMobile ? 14 : 18;
    const colonW = isMobile ? 14 : 18;
    const totalW = fields.length * boxW + (fields.length - 1) * (gap + colonW);
    const startX = cx - totalW / 2;
    const y = cy - boxH * 0.52;

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Subtle panel behind the full digital display.
    const panelPadX = isMobile ? 18 : 24;
    const panelPadY = isMobile ? 18 : 20;
    const panelX = startX - panelPadX;
    const panelY = y - panelPadY;
    const panelW = totalW + panelPadX * 2;
    const panelH = boxH + panelPadY * 2 + (isMobile ? 26 : 30);
    ctx.fillStyle = 'rgba(8, 14, 12, 0.78)';
    ctx.strokeStyle = 'rgba(138, 255, 201, 0.35)';
    ctx.lineWidth = 2;
    ctx.fillRect(panelX, panelY, panelW, panelH);
    ctx.strokeRect(panelX + 1, panelY + 1, panelW - 2, panelH - 2);
    if (coincideFlash > 0.03) {
        const glow = 0.10 + 0.14 * coincideFlash;
        ctx.fillStyle = `rgba(196, 255, 229, ${glow.toFixed(3)})`;
        ctx.fillRect(panelX + 1, panelY + 1, panelW - 2, panelH - 2);
    }

    let x = startX;
    fields.forEach((field, i) => {
        // Individual digit cell
        ctx.fillStyle = 'rgba(5, 10, 9, 0.88)';
        ctx.strokeStyle = 'rgba(170, 255, 220, 0.28)';
        ctx.lineWidth = 1.5;
        ctx.fillRect(x, y, boxW, boxH);
        ctx.strokeRect(x + 0.5, y + 0.5, boxW - 1, boxH - 1);

        // Top glass sheen for old-school digital feel.
        const gloss = ctx.createLinearGradient(x, y, x, y + boxH * 0.45);
        gloss.addColorStop(0, 'rgba(170, 255, 220, 0.18)');
        gloss.addColorStop(1, 'rgba(170, 255, 220, 0.00)');
        ctx.fillStyle = gloss;
        ctx.fillRect(x + 1, y + 1, boxW - 2, boxH * 0.45);

        // Counter value
        ctx.fillStyle = field.color;
        ctx.font = `bold ${isMobile ? 46 : 58}px monospace`;
        ctx.globalAlpha = 0.94 + 0.06 * coincideFlash;
        ctx.shadowBlur = (isMobile ? 8 : 10) + 8 * coincideFlash;
        ctx.shadowColor = field.color;
        ctx.fillText(pad2(field.value), x + boxW / 2, y + boxH / 2 + 3);
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1;

        // Field label
        ctx.fillStyle = field.color;
        ctx.font = `bold ${isMobile ? 10 : 11}px sans-serif`;
        ctx.fillText(field.label, x + boxW / 2, y + boxH + (isMobile ? 11 : 13));

        if (i < fields.length - 1) {
            const colonX = x + boxW + gap + colonW / 2;
            ctx.fillStyle = 'rgba(196, 255, 229, 0.85)';
            ctx.font = `bold ${isMobile ? 34 : 40}px monospace`;
            ctx.fillText(':', colonX, y + boxH / 2 + 1);
            x += boxW + gap + colonW;
        }
    });

    ctx.restore();
}




// ── Shapes view: star polygons ──────────────────────────────────────────
// Each meter's N marks joined into a closed N-gon on its ring — hexagon for
// 6, square for 4, star polygons for odd meters. Both polygons stacked in
// one dial show the structural geometry of the ratio; the hand keeps it live.
let _shapesSprite = null;
let _shapesSig = '';

function getShapesSprite(state, dialR, isMobile) {
    const sig = `${state.A}_${state.B}_${state.mainTeeth}_${dialR.toFixed(2)}_${isMobile}`;
    if (_shapesSig === sig && _shapesSprite) return _shapesSprite;

    const pad = 28;
    const size = Math.ceil((dialR + pad) * 2);
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const g = off.getContext('2d');
    g.translate(size / 2, size / 2);

    const rMaster = dialR * DIAL_RING_FRACTIONS.master;
    const rA = dialR * DIAL_RING_FRACTIONS.A;
    const rB = dialR * DIAL_RING_FRACTIONS.B;

    const markAngle = (k, N) => -Math.PI / 2 - (k * 2 * Math.PI) / N;

    const ring = (r, color) => {
        g.strokeStyle = color;
        g.lineWidth = isMobile ? 1.5 : 2;
        g.beginPath();
        g.arc(0, 0, r, 0, 2 * Math.PI);
        g.stroke();
    };
    // Faint rings under the polygons — the reference beat (4/4) rides the
    // outermost circle, matching the rings view's outer pulse grid.
    ring(rMaster, 'rgba(255,145,0,0.35)');
    ring(rA, 'rgba(255,51,102,0.35)');
    ring(rB, 'rgba(0,229,255,0.35)');

    // Master pulse grid dots on the outer circle (like the rings view)
    g.fillStyle = 'rgba(255,255,255,0.85)';
    for (let t = 0; t < state.mainTeeth; t++) {
        const a = markAngle(t, state.mainTeeth);
        g.beginPath();
        g.arc(rMaster * Math.cos(a), rMaster * Math.sin(a), 3.5, 0, 2 * Math.PI);
        g.fill();
    }

    const polygon = (N, r, color) => {
        g.strokeStyle = color;
        g.lineWidth = isMobile ? 1.5 : 2;
        g.beginPath();
        for (let k = 0; k <= N; k++) {
            const a = markAngle(k % N, N);
            const x = r * Math.cos(a);
            const y = r * Math.sin(a);
            if (k === 0) g.moveTo(x, y);
            else g.lineTo(x, y);
        }
        g.stroke();
        // Numbered vertex dots (matching the rings-view marks)
        g.font = `bold ${isMobile ? 9 : 10}px sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        for (let k = 0; k < N; k++) {
            const a = markAngle(k, N);
            const x = r * Math.cos(a);
            const y = r * Math.sin(a);
            g.fillStyle = color;
            g.beginPath();
            g.arc(x, y, 8.5, 0, 2 * Math.PI);
            g.fill();
            g.fillStyle = '#0a0a10';
            g.fillText(String(k + 1), x, y + 0.5);
        }
    };
    polygon(state.A, rA, '#ff3366');
    polygon(state.B, rB, '#00e5ff');
    polygon(4, rMaster, '#ff9100');

    _shapesSprite = { canvas: off, half: size / 2, rTicks: rMaster };
    _shapesSig = sig;
    return _shapesSprite;
}

function drawShapesView(ctx, state, cx, cy, dialR, isMobile) {
    const sprite = getShapesSprite(state, dialR, isMobile);
    ctx.drawImage(sprite.canvas, cx - sprite.half, cy - sprite.half);

    // Sweeping hand keeps the view live
    const handAngle = -Math.PI / 2 - state.mainAngle;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = isMobile ? 1 : 1.5;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(sprite.rTicks * Math.cos(handAngle), sprite.rTicks * Math.sin(handAngle));
    ctx.stroke();
    ctx.restore();

    // Marks flash as the hand crosses them (like the rings view): the pulse
    // grid on the outer circle, then the polygons — reference beat outermost.
    drawRingFlash(ctx, state.mainTeeth, sprite.rTicks, cx, cy, 'rgba(255,255,255,0.95)', 3.5, state.mainAngle, isMobile);
    drawRingFlash(ctx, state.B, dialR * DIAL_RING_FRACTIONS.B, cx, cy, '#6ef2ff', 8.5, state.mainAngle, isMobile);
    drawRingFlash(ctx, state.A, dialR * DIAL_RING_FRACTIONS.A, cx, cy, '#ff6b8f', 8.5, state.mainAngle, isMobile);
    drawRingFlash(ctx, 4, dialR * DIAL_RING_FRACTIONS.master, cx, cy, '#ff9100', 8.5, state.mainAngle, isMobile);
}


function drawGear(ctx, cx, cy, rInner, rOuter, teeth, angle, color, highlightTop = false, flashIntensity = 0, selectedSteps = null, isMobile = false) {
    const sprite = getGearSprite(teeth, rInner, rOuter, color, isMobile);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);
    ctx.drawImage(sprite.canvas, -sprite.half, -sprite.half);
    ctx.restore();

    // Orange markers for selected steps on the master wheel
    if (selectedSteps && selectedSteps.some(Boolean)) {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(angle);
        const markerRadius = rInner + ((rOuter - rInner) * 0.45);
        ctx.fillStyle = '#ff9100';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = isMobile ? 1 : 2;
        ctx.shadowBlur = isMobile ? 0 : 10;
        ctx.shadowColor = '#ff9100';
        for (let i = 0; i < selectedSteps.length; i++) {
            if (!selectedSteps[i]) continue;
            const theta = (i / selectedSteps.length) * Math.PI * 2 - Math.PI / 2;
            const x = markerRadius * Math.cos(theta);
            const y = markerRadius * Math.sin(theta);
            ctx.beginPath();
            ctx.arc(x, y, Math.max(4, rOuter * 0.035), 0, 2 * Math.PI);
            ctx.fill();
            ctx.stroke();
        }
        ctx.restore();
    }

    // Reference dot above the gear — always visible in the gear's color
    if (highlightTop) {
        ctx.save();
        ctx.translate(cx, cy - rOuter - 18);
        ctx.fillStyle = flashIntensity > 0 ? '#ffffff' : color;
        if (flashIntensity > 0 && !isMobile) {
            ctx.shadowBlur = 25;
            ctx.shadowColor = color;
        }
        ctx.beginPath();
        ctx.arc(0, 0, 9, 0, 2 * Math.PI);
        ctx.fill();
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
    }
}

/** Draws a single marker (dot, triangle, or diamond) on a timeline. */
function drawTimelineMarker(ctx, x, y, color, shape = 'dot', size = 4) {
    ctx.save();
    ctx.fillStyle = color;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.2;

    if (shape === 'dot') {
        ctx.beginPath();
        ctx.arc(x, y, size, 0, 2 * Math.PI);
    } else if (shape === 'up') {
        ctx.beginPath();
        ctx.moveTo(x, y - size - 2);
        ctx.lineTo(x - size, y + size);
        ctx.lineTo(x + size, y + size);
        ctx.closePath();
    } else if (shape === 'down') {
        ctx.beginPath();
        ctx.moveTo(x, y + size + 2);
        ctx.lineTo(x - size, y - size);
        ctx.lineTo(x + size, y - size);
        ctx.closePath();
    } else if (shape === 'diamond') {
        ctx.beginPath();
        ctx.moveTo(x, y - size);
        ctx.lineTo(x + size, y);
        ctx.lineTo(x, y + size);
        ctx.lineTo(x - size, y);
        ctx.closePath();
    }

    ctx.fill();
    ctx.stroke();
    ctx.restore();
}

/**
 * Draws the Master Cycle Timeline — a horizontal strip showing one full
 * rotation of the master wheel. Displays selected steps from all lanes
 * as colored markers, plus a playhead showing the current position.
 */
function drawMasterCycleTimeline(ctx, state, lanes, startX, y, width, cycleProgress, currentStep, stepSize, includePlayhead = true) {
    ctx.fillStyle = '#a1a1aa';
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('MASTER CYCLE TIMELINE', startX, y - 14);

    // Timeline axis
    ctx.strokeStyle = '#2d2d3d';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(startX, y);
    ctx.lineTo(startX + width, y);
    ctx.stroke();

    // Tick marks
    const pixelPerTooth = width / state.mainTeeth;
    const majorTickInterval = Math.max(1, Math.floor(state.mainTeeth / 4));
    for (let i = 0; i <= state.mainTeeth; i++) {
        const x = startX + i * pixelPerTooth;
        const isMajor = i % majorTickInterval === 0;
        ctx.strokeStyle = isMajor ? 'rgba(255,255,255,0.20)' : 'rgba(255,255,255,0.08)';
        ctx.lineWidth = isMajor ? 2 : 1;
        ctx.beginPath();
        ctx.moveTo(x, y - 18);
        ctx.lineTo(x, y + 18);
        ctx.stroke();
    }

    // Master wheel selected steps (orange dots, one row per voice)
    const masterCurrentCycle = state.masterPhraseCycles > 1
        ? Math.floor(currentStep / state.mainTeeth) % state.masterPhraseCycles
        : 0;
    const cycleSlotStart = masterCurrentCycle * state.mainTeeth;
    const cycleSlotEnd = cycleSlotStart + state.mainTeeth;
    lanes.master.voices.forEach((voice, vi) => {
        const yOffset = vi * 10;
        for (let i = cycleSlotStart; i < cycleSlotEnd && i < voice.selected.length; i++) {
            if (!voice.selected[i]) continue;
            const x = startX + (i - cycleSlotStart) * pixelPerTooth;
            drawTimelineMarker(ctx, x, y - yOffset, '#ff9100', 'dot', 4);
        }
        // Cell-detail extra sub-hits (smaller dots at fractional pulse positions)
        if (Array.isArray(voice.subMask) && voice.subMask.some(Boolean)) {
            for (let pulse = 0; pulse < state.mainTeeth; pulse++) {
                const detailIndex = cycleSlotStart + pulse;
                const mask = subMaskAt(voice, detailIndex);
                if (!mask) continue;
                const division = voicePulseDivision(voice, detailIndex);
                if (division <= 1) continue;
                for (let k = 1; k < division; k++) {
                    if (!hasSubHit(mask, k)) continue;
                    const x = startX + (pulse + k / division) * pixelPerTooth;
                    drawTimelineMarker(ctx, x, y - yOffset, '#ffb866', 'dot', 2.5);
                }
            }
        }
    });

    // Canonical meter pulse steps (diamonds, offset above/below axis) —
    // derived from meter state, matching the gear dots.
    for (let i = 0; i < state.mainTeeth; i++) {
        if (i % state.teethA !== 0) continue;
        const step = (i + state.phaseA) % state.mainTeeth;
        drawTimelineMarker(ctx, startX + step * pixelPerTooth, y - 14, '#ff6b8f', 'diamond', 4);
    }

    for (let i = 0; i < state.mainTeeth; i++) {
        if (i % state.teethB !== 0) continue;
        const step = (i + state.phaseB) % state.mainTeeth;
        drawTimelineMarker(ctx, startX + step * pixelPerTooth, y + 14, '#6ef2ff', 'diamond', 4);
    }

    // Grouping-lane markers are intentionally omitted here: this timeline is
    // the canonical cycle view, and drawing both canonical A/B pulses and
    // grouping markers duplicates meter information visually.

    // Playhead line — drawn live per frame (it moves continuously)
    if (includePlayhead) {
        const playheadX = startX + cycleProgress * width;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(playheadX, y - 34);
        ctx.lineTo(playheadX, y + 34);
        ctx.stroke();
    }
}

/**
 * Draws the Full Pattern Timeline — shows how phrase patterns repeat
 * across multiple master cycles. Each row represents a phrase (A or B),
 * with markers showing where selected steps fall within the full pattern.
 */
function drawFullPatternTimeline(ctx, state, lanes, startX, yTop, width, includePlayhead = true) {
    const totalCycles = state.fullPatternCycles;
    const totalSteps = totalCycles * state.mainTeeth;
    const pixelPerStep = width / totalSteps;

    ctx.fillStyle = '#a1a1aa';
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`FULL PATTERN TIMELINE (${totalCycles} master cycles)`, startX, yTop - 8);

    // Row layout — master voices first, then one row per grouping-lane voice.
    const rowHeight = 18;
    const masterVoiceCount = lanes.master.voices.length;
    const masterStartY = yTop + 18;
    const masterRows = lanes.master.voices.map((_, vi) => masterStartY + vi * rowHeight);
    let cursorY = masterStartY + masterVoiceCount * rowHeight + 10;
    const groupingRows = [];
    (lanes.grouping || []).forEach((lane) => {
        const rows = lane.voices.map((_, vi) => cursorY + vi * rowHeight);
        groupingRows.push({ lane, rows });
        cursorY += lane.voices.length * rowHeight + 10;
    });
    const bottomY = cursorY;

    // Labels
    lanes.master.voices.forEach((_, vi) => {
        ctx.fillStyle = '#ff9100';
        ctx.fillText(`Master${masterVoiceCount > 1 ? ` v${vi + 1}` : ''}`, startX, masterRows[vi] - 4);
    });
    groupingRows.forEach(({ lane, rows }) => {
        const color = resolveCanvasColor(lane.color);
        rows.forEach((rowY, vi) => {
            ctx.fillStyle = color;
            ctx.fillText(`G${lane.groupCount}${lane.voices.length > 1 ? ` v${vi + 1}` : ''}`, startX, rowY - 4);
        });
    });

    // Timeline axes
    const drawAxis = (rowY) => {
        ctx.strokeStyle = '#2d2d3d';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(startX, rowY);
        ctx.lineTo(startX + width, rowY);
        ctx.stroke();
    };
    masterRows.forEach(drawAxis);
    groupingRows.forEach(({ rows }) => rows.forEach(drawAxis));

    // At dense phrase lengths (many voices × subdivisions × cycles) the full
    // pattern can request hundreds of thousands of markers at sub-pixel
    // spacing. Collapse duplicate markers per horizontal pixel bucket per row
    // so drawing stays bounded by timeline width while remaining visually exact.
    const markerBucketCount = Math.max(1, Math.ceil(width) + 1);
    const bucketScale = markerBucketCount / totalSteps;
    const claimMarkerBucket = (buckets, pos) => {
        const normalized = ((pos % totalSteps) + totalSteps) % totalSteps;
        const bucket = Math.min(markerBucketCount - 1, Math.max(0, Math.floor(normalized * bucketScale)));
        if (buckets[bucket]) return -1;
        buckets[bucket] = 1;
        return normalized;
    };

    // Adaptive cycle label spacing
    let labelEvery = 1;
    if (totalCycles > 6) labelEvery = 2;
    if (totalCycles > 12) labelEvery = 4;
    if (totalCycles > 24) labelEvery = 8;

    // Cycle dividers and labels
    for (let c = 0; c <= totalCycles; c++) {
        const x = startX + c * pixelPerStep * state.mainTeeth;

        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x, yTop - 2);
        ctx.lineTo(x, bottomY);
        ctx.stroke();

        if (c < totalCycles && (c % labelEvery === 0)) {
            ctx.fillStyle = '#71717a';
            ctx.font = '10px sans-serif';
            ctx.textAlign = 'center';
            const segmentWidth = width / totalCycles;
            ctx.fillText(`C${c + 1}`, x + segmentWidth / 2, bottomY + 14);
        }
    }

    // Master voice markers (repeating across the full pattern, one row per voice)
    const masterRepeatSteps = state.masterPhraseSteps;
    lanes.master.voices.forEach((voice, vi) => {
        const rowY = masterRows[vi];
        const onsetBuckets = new Uint8Array(markerBucketCount);
        const subBuckets = new Uint8Array(markerBucketCount);
        voice.selected.forEach((on, i) => {
            if (!on) return;
            for (let pos = i; pos < totalSteps; pos += masterRepeatSteps) {
                const normalized = claimMarkerBucket(onsetBuckets, pos);
                if (normalized >= 0) drawTimelineMarker(ctx, startX + normalized * pixelPerStep, rowY, '#ff9100', 'dot', 4);
            }
        });
        // Cell-detail sub-hits repeat with the master phrase.
        if (Array.isArray(voice.subMask) && voice.subMask.some(Boolean)) {
            for (let step = 0; step < masterRepeatSteps; step++) {
                const mask = subMaskAt(voice, step);
                if (!mask) continue;
                const division = voicePulseDivision(voice, step);
                if (division <= 1) continue;
                for (let k = 1; k < division; k++) {
                    if (!hasSubHit(mask, k)) continue;
                    const base = step + k / division;
                    for (let pos = base; pos < totalSteps; pos += masterRepeatSteps) {
                        const normalized = claimMarkerBucket(subBuckets, pos);
                        if (normalized >= 0) drawTimelineMarker(ctx, startX + normalized * pixelPerStep, rowY, '#ffb866', 'dot', 2.5);
                    }
                }
            }
        }
    });

    // Grouping lane markers (repeating across the full pattern)
    groupingRows.forEach(({ lane, rows }) => {
        const groupSize = state.mainTeeth / lane.groupCount;
        const repeatSteps = lane.count() * groupSize;
        const color = resolveCanvasColor(lane.color);
        lane.voices.forEach((voice, vi) => {
            const rowY = rows[vi];
            const phase = lane.phase || 0;
            const onsetBuckets = new Uint8Array(markerBucketCount);
            const subBuckets = new Uint8Array(markerBucketCount);
            voice.selected.forEach((on, i) => {
                if (!on) return;
                for (let base = i * groupSize; base < totalSteps + groupSize; base += repeatSteps) {
                    const normalized = claimMarkerBucket(onsetBuckets, base + phase);
                    if (normalized >= 0) drawTimelineMarker(ctx, startX + normalized * pixelPerStep, rowY, color, 'dot', 4);
                }
            });
            // Cell-detail sub-hits are stored per phrase cell and repeat with
            // the grouping phrase.
            if (Array.isArray(voice.subMask) && voice.subMask.some(Boolean)) {
                for (let i = 0; i < lane.count(); i++) {
                    const mask = subMaskAt(voice, i);
                    if (!mask) continue;
                    const division = voicePulseDivision(voice, i);
                    if (division <= 1) continue;
                    for (let k = 1; k < division; k++) {
                        if (!hasSubHit(mask, k)) continue;
                        const base = i * groupSize + phase + (k / division) * groupSize;
                        for (let pos = base; pos < totalSteps + repeatSteps; pos += repeatSteps) {
                            const normalized = claimMarkerBucket(subBuckets, pos);
                            if (normalized >= 0) drawTimelineMarker(ctx, startX + normalized * pixelPerStep, rowY, color, 'dot', 2.5);
                        }
                    }
                }
            }
        });
    });

    // Playhead showing progress through the full pattern — drawn live per
    // frame (it moves continuously), so the cached static layer skips it.
    if (includePlayhead) {
        const masterCyclesElapsed = state.mainAngle / (2 * Math.PI);
        const playheadProgress = (masterCyclesElapsed % totalCycles) / totalCycles;
        const playheadX = startX + playheadProgress * width;

        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(playheadX, yTop - 4);
        ctx.lineTo(playheadX, bottomY);
        ctx.stroke();
    }
    return bottomY;
}

/**
 * Starts the main animation loop. Uses requestAnimationFrame with delta-time
 * calculation for frame-rate-independent rotation speed. Each frame:
 *   1. Clears and redraws the canvas
 *   2. Advances the master wheel angle based on BPM
 *   3. Detects step transitions and triggers audio/flash effects
 *   4. Draws all three gears and both timelines
 */
export function startAnimation({ canvas, ctx, ui, state, lanes, channels, markCurrentButtons, buildLane }) {
    let lastTime = null;
    const isMobile = window.matchMedia('(pointer: coarse)').matches;
    const THROTTLED_FRAME_MS = 33;
    const IDLE_FRAME_MS = 250;
    let lastDrawTime = 0;
    let _lastReadout = null;
    let _lastMiniPct = null;
    // Mini-playhead track width, measured lazily and re-measured on the frame
    // stride (and on resize, which changes the track width). Written to the dot
    // as a compositor-only translateX so the sticky bar never triggers layout.
    let _miniTrackWidth = 0;

    // Lane rebuild queue — defer DOM rebuilds from the animation loop to avoid
    // innerHTML teardown + recreation mid-rAF, which guarantees a frame drop.
    const _laneRebuildQueue = [];
    function _requestDeferredRebuild(lane) {
        if (!_laneRebuildQueue.includes(lane)) _laneRebuildQueue.push(lane);
    }

    // Offscreen static layers. Layer A holds everything that only changes when
    // meters, voice patterns, or the canvas size change (background, header,
    // meter legend, gear labels, full pattern timeline). Layer B holds the
    // master-cycle timeline, which additionally changes once per playing
    // master cycle.
    let _layerA = null;
    let _layerASig = null;
    let _layerB = null;
    let _layerBSig = null;
    let _fullPatternBottom = 0;

    // Reused buffer for merging master voice selections.
    // Grow it on demand so higher meter pairs such as 17 against 18 still render correctly.

    /**
     * Returns a scratch canvas with the requested size, reusing the existing
     * buffer when the dimensions already match. Assigning width/height resets
     * a canvas and reallocates its bitmap, so recreating a full-canvas layer
     * every master cycle (plus GC of the old buffer) caused periodic hitches
     * on low-end devices; in-place redraw avoids the churn entirely.
     */
    function _ensureScratchLayer(existing, w, h) {
        if (existing && existing.width === w && existing.height === h) return existing;
        const c = existing || document.createElement('canvas');
        if (!existing || c.width !== w) c.width = w;
        if (c.height !== h) c.height = h;
        return c;
    }

    // Cheap-dirty sensors for the cache signatures, refreshed on a stride
    // instead of every frame: the pattern checksum walks every lane's
    // selection array, and the dots signature walks both wheel lanes. An edit
    // is picked up within 4 frames (≈33-130ms), which is imperceptible, and
    // the per-frame cost drops to a couple of integer comparisons.
    let _frameNo = 0;
    let _cachedPatternChecksum = 0;
    let _cachedDotsSig = '';
    // Signature strings are rebuilt on the same stride (they only detect
    // changes), so a frame doesn't allocate them.
    let _cachedVoiceCounts = '';
    let _cachedBaseSig = '';
    let _cachedSigB = '';
    let _sigBaseForB = null;
    let _sigCycleForB = null;

    function animate(timestamp) {
        try {
        const groupingVoiceTotal = (lanes.grouping || []).reduce((n, lane) => n + lane.voices.length, 0);
        const totalVoices = lanes.master.voices.length + groupingVoiceTotal;
        const f = state.flash;
        const hasActiveFlash = f.driver > 0 || f.custom > 0 || f.A > 0 || f.B > 0;

        // Keep a stopped transport visually current without redrawing the full
        // canvas at display refresh rate. Audio has its own scheduler.
        if (!state.playing && !hasActiveFlash) {
            lastTime = timestamp;
            setTimeout(() => requestAnimationFrame(animate), IDLE_FRAME_MS);
            return;
        }

        // Dynamically resize canvas height as voices are added/removed.
        // The timeline Y pushes down when there are many master voices, so the
        // full pattern timeline grows down from timelineY + 55 + its own rows.
        const approxTimelineBottom = Math.max(395, 205 + 145 + 10 + (lanes.master.voices.length - 1) * 10) + 55 + 58 + totalVoices * 18;
        const desiredCanvasHeight = Math.max(580, Math.ceil(approxTimelineBottom));
        if (canvas.height !== desiredCanvasHeight) {
            canvas.height = desiredCanvasHeight;
            _frameNo = 0; // force static-layer signature refresh this frame
        }

        // Audio is handled by its own scheduler, so cap expensive visual states
        // to ~30fps as well as coarse-pointer devices.
        const isComplex = state.mainTeeth > 120 || totalVoices > 6;
        if ((isMobile || isComplex) && timestamp - lastDrawTime < THROTTLED_FRAME_MS) {
            requestAnimationFrame(animate);
            return;
        }
        lastDrawTime = timestamp;

        // Flush deferred lane rebuilds before drawing (avoids DOM churn during rAF)
        while (_laneRebuildQueue.length > 0) {
            const lane = _laneRebuildQueue.shift();
            updateVoiceStepsForCycle(lane, state);
        }

        if (lastTime === null) {
            lastTime = timestamp;
        }

        // Delta time in seconds, clamped to avoid jumps after tab switch
        const deltaTime = Math.min((timestamp - lastTime) / 1000, 0.1);
        lastTime = timestamp;

        // No per-frame clear: the opaque static layer (blitted below) covers
        // the whole canvas, replacing the old full-canvas fillRect.

        // 1 beat = 1/4 master cycle (quarter note = BPM)
        // radians per second = BPM × (π/2) / 60
        const radiansPerSecond = state.tempo * Math.PI / 120;
        const angleDelta = radiansPerSecond * deltaTime;

        const prevMainAngle = state.mainAngle;
        const prevAngleA = state.prevAngleA ?? 0;
        const prevAngleB = state.prevAngleB ?? 0;

        // Advance only while the transport is playing. The audio-clock path is
        // precise; the frame-accumulation path is the fallback before audio is
        // unlocked. When paused, mainAngle is frozen (both visual and audio).
        if (state.playing) {
            if (state.audioClockActive && state.audioCtx) {
                state.mainAngle = (state.audioCtx.currentTime - state.audioStartTime) * radiansPerSecond;
            } else {
                state.mainAngle += angleDelta;
            }
        }

        // Update the transport readout: a status when stopped/paused, otherwise
        // the live position (beat within the measure, cycle within the pattern).
        // Written only when the string changes — assigning textContent every
        // frame dirties the DOM and costs layout work on low-end devices.
        if (ui && ui.transportReadout) {
            if (!state.playing) {
                const status = state.transport === 'paused' ? 'Paused' : 'Stopped';
                if (_lastReadout !== status) { ui.transportReadout.textContent = status; _lastReadout = status; }
            } else {
                const beat = Math.floor(state.mainAngle / (Math.PI / 2)) + 1;
                const cycleInPattern = ((Math.floor(state.mainAngle / (2 * Math.PI)) % state.fullPatternCycles) + state.fullPatternCycles) % state.fullPatternCycles + 1;
                const readout = `Beat ${beat} / 4  ·  Cycle ${cycleInPattern} / ${state.fullPatternCycles}`;
                if (_lastReadout !== readout) { ui.transportReadout.textContent = readout; _lastReadout = readout; }
            }
        }

        // Compact playhead in the sticky transport bar tracks master-cycle progress.
        // Uses a compositor-only translateX (writing `left` forced a style recalc +
        // layout + paint of the transport bar every frame). The track width is
        // measured lazily and refreshed on the frame stride so resize is handled.
        const cycleProgress = (state.mainAngle % (2 * Math.PI)) / (2 * Math.PI);
        if (ui && ui.miniPlayhead) {
            if (_frameNo % 4 === 0) {
                const track = ui.miniPlayhead.parentElement;
                if (track) {
                    const w = track.clientWidth;
                    if (w > 0) _miniTrackWidth = w;
                }
            }
            const pct = (cycleProgress * 100).toFixed(2);
            if (_lastMiniPct !== pct) {
                _lastMiniPct = pct;
                if (_miniTrackWidth > 0) {
                    const x = cycleProgress * _miniTrackWidth;
                    ui.miniPlayhead.style.transform = `translateX(${x.toFixed(1)}px)`;
                } else {
                    // Width not measured yet (first paint): fall back to the
                    // percentage write once so the dot is never stuck at 0.
                    ui.miniPlayhead.style.left = `${pct}%`;
                }
            }
        }
        // Test-only hook: the frame profiler sets window.__paProbe to sample the
        // master-cycle phase per frame and detect periodic (measure-boundary)
        // hitches. Inert unless the probe opts in.
        if (window.__paProbe) window.__paCyclePhase = cycleProgress;

        // (Header text moved into the cached static layer — see ensureStaticLayers.)

          // Calculate gear geometry
          // All gears share the same module (tooth size) so teeth mesh properly.
          // The master gear has a fixed size, and smaller gears are scaled proportionally
          // but with a compression factor so they remain visible even at extreme ratios.
         const cx = canvas.width / 2;
         const cy = 218;
         const masterRadius = 145;           // fixed master wheel radius
         const compressionRatio = 0.55;      // compress size ratio for visibility

          // Master gear (fixed size)
         const rMainOuter = masterRadius;
         const rMainInner = rMainOuter * 0.86;

          // Smaller gears: proportional to master, compressed for visibility
         const rAOuter = masterRadius * (0.3 + 0.7 * (state.teethA / state.mainTeeth) * compressionRatio);
         const rAInner = rAOuter * 0.72;
         const rBOuter = masterRadius * (0.3 + 0.7 * (state.teethB / state.mainTeeth) * compressionRatio);
         const rBInner = rBOuter * 0.72;

        const cxA = cx - (rMainOuter + rAOuter) + 6;
        const cxB = cx + (rMainOuter + rBOuter) - 6;

        const stepSize = 2 * Math.PI / state.mainTeeth;
        const angles = {
            main: -state.mainAngle,
            A: getMeshedWheelAngle(state.mainAngle, state.phaseA, state.mainTeeth, state.teethA),
            B: getMeshedWheelAngle(state.mainAngle, state.phaseB, state.mainTeeth, state.teethB)
        };
        state.prevAngleA = angles.A;
        state.prevAngleB = angles.B;

        const currentStep = Math.floor(state.mainAngle / stepSize);
        const prevStep = Math.floor(prevMainAngle / stepSize);
        const currentTick = ((currentStep % state.mainTeeth) + state.mainTeeth) % state.mainTeeth;

        // If the pulse editor is open, keep its sub-slot playback highlight in
        // sync; the helper returns immediately when editing is closed.
        updatePulseDetailPlayback(state, lanes, state.mainAngle / stepSize);
        const projected = getProjectedVoice(state, lanes);
        const projectedColor = projected ? resolveCanvasColor(projected.color) : '';

        // Quarter-note click (every π/2 radians = every beat)
        const quarterSize = Math.PI / 2;
        const currentQuarter = Math.floor(state.mainAngle / quarterSize);
        const prevQuarter = Math.floor(prevMainAngle / quarterSize);

        if (currentQuarter !== prevQuarter) {
            state.flash.driver = 12;
        }

        // Flash the A and B gear reference dots once per full side-wheel
        // rotation, gated on the corresponding grouping lane having an
        // unsilenced selected onset (the pulse lives there now — the old wheel
        // channels are gone).
        const wheelAudible = (li) => {
            const lane = (lanes.grouping || [])[li];
            if (!lane) return true;
            return lane.voices.some(v => !v.channel?.silenced && v.selected.some(Boolean));
        };
        if (wheelAudible(0)) {
            const aRot = Math.floor(angles.A / (2 * Math.PI));
            const prevARot = Math.floor(prevAngleA / (2 * Math.PI));
            if (aRot !== prevARot) state.flash.A = 12;
        }
        if (wheelAudible(1)) {
            const bRot = Math.floor(angles.B / (2 * Math.PI));
            const prevBRot = Math.floor(prevAngleB / (2 * Math.PI));
            if (bRot !== prevBRot) state.flash.B = 12;
        }

        // Step-level visual tracking — audio handled by scheduler
        if (currentStep !== prevStep) {
            const previousActive = { ...state.lastActive };

            // Fills an active-step object in place (one per step) — avoids the
            // intermediate object + spread the grouping lanes used to need.
            const grouping = lanes.grouping || [];
            const fillActive = (s, out) => {
                out.master = ((s % state.masterPhraseSteps) + state.masterPhraseSteps) % state.masterPhraseSteps;
                out.masterStep = s;
                for (let i = 0; i < grouping.length; i++) {
                    const lane = grouping[i];
                    out[lane.cycleKey] = getActivePhraseStep(s, lane.phase || 0, state.mainTeeth / lane.groupCount, lane.count());
                }
                return out;
            };

            // Bound catch-up after a main-thread stall (GC, layout, etc.): the
            // audio-clock-derived mainAngle jumps forward, and replaying every
            // skipped step in one frame turns a single stall into a visible
            // multi-step jerk. Mirror the audio scheduler's catch-up clamp —
            // past MAX steps, jump to the current step without per-step replay
            // (the audio scheduler already drops the missed hits).
            const MAX_VISUAL_CATCH_UP_STEPS = 8;
            const catchUpSteps = currentStep - prevStep;
            let lastActive;
            if (catchUpSteps > MAX_VISUAL_CATCH_UP_STEPS) {
                lastActive = fillActive(currentStep, {});
                state.lastActive = { ...lastActive };
            } else {
                for (let s = prevStep + 1; s <= currentStep; s++) {
                    lastActive = fillActive(s, {});
                    processTriggers(state, lanes, lastActive, channels);
                }
            }
            if (lastActive) markCurrentButtons(lastActive, previousActive);

            // Auto-follow cycle window for multi-cycle lanes
            if (state.masterPhraseCycles > 1 && state.followPlayhead.master) {
                const masterCycle = Math.floor(currentStep / state.mainTeeth) % state.masterPhraseCycles;
                if (masterCycle !== state.visibleCycle.master) {
                    state.visibleCycle.master = masterCycle;
                    _requestDeferredRebuild(lanes.master);
                }
            }

            (lanes.grouping || []).forEach(lane => {
                const key = lane.cycleKey;
                if (lane.cycles > 1 && state.followPlayhead[key] !== false) {
                    const cycle = Math.floor(lastActive[key] / lane.groupCount);
                    if (cycle !== state.visibleCycle[key]) {
                        state.visibleCycle[key] = cycle;
                        _requestDeferredRebuild(lane);
                    }
                }
            });
        }

        // Decay flash counters (f is bound at the top of the frame)
        if (f.driver > 0) f.driver--;
        if (f.custom > 0) f.custom--;
        if (f.A > 0) f.A--;
        if (f.B > 0) f.B--;

        // ── Static layers ──
        // Signature covers every input the layers depend on; a rebuild only
        // happens when one of them actually changes.
        if (_frameNo % 4 === 0) {
            _cachedPatternChecksum = computePatternChecksum(lanes);
            _cachedDotsSig = computeDotsSignature(state);
            let voiceCounts = String(lanes.master.voices.length);
            for (const lane of (lanes.grouping || [])) voiceCounts += '.' + lane.voices.length;
            _cachedVoiceCounts = voiceCounts;
            const groupingColors = (lanes.grouping || []).map(l => l.color).join(',');
            const theme = document.body?.dataset.theme || '';
            _cachedBaseSig = [state.A, state.B, state.mainTeeth, state.teethA, state.teethB, state.masterPhraseCycles, state.masterPhraseSteps, state.fullPatternCycles, state.phaseA, state.phaseB, canvas.width, canvas.height, isMobile, _cachedVoiceCounts, _cachedPatternChecksum, groupingColors, theme].join('|');
        }
        _frameNo++;
        const baseSig = _cachedBaseSig;
        const masterCurrentCycle = state.masterPhraseCycles > 1
            ? Math.floor(currentStep / state.mainTeeth) % state.masterPhraseCycles
            : 0;

        // Timelines — push down when many master voices to avoid overlapping the gear
        const timelineX = (canvas.width - 700) / 2;
        const timelineWidth = 700;
        const masterVoiceCount = lanes.master.voices.length;
        const gearBottom = cy + rMainOuter;
        const minTimelineY = gearBottom + 10 + (masterVoiceCount - 1) * 10;
        const timelineY = Math.max(395, minTimelineY);

        if (baseSig !== _layerASig || !_layerA) {
            _layerA = _ensureScratchLayer(_layerA, canvas.width, canvas.height);
            const o = _layerA.getContext('2d');
            o.fillStyle = '#08080c';
            o.fillRect(0, 0, _layerA.width, _layerA.height);

            // Header: current polyrhythm displayed above the gears
            const description = getPolyrhythmDescription(state);
            o.save();
            o.fillStyle = '#ffffff';
            o.font = 'bold 16px sans-serif';
            o.textAlign = 'center';
            o.fillText(description.title, canvas.width / 2, 12);
            o.restore();

            // Shared meter-descriptor legend, identical across views (the
            // per-cycle counter moves with layer B below). Baked into the
            // static layer so text is rasterized on meter change, not per frame.
            o.font = 'bold 13px sans-serif';
            o.textAlign = 'center';
            o.fillStyle = '#ffffff';
            o.fillText(description.cycle, canvas.width / 2, 30);
            o.font = 'bold 12px sans-serif';
            o.textAlign = 'left';
            const aText = description.meterA;
            const bText = description.meterB;
            const legendGap = 48;
            const wA = textWidth(o, aText);
            const wB = textWidth(o, bText);
            let legendX = canvas.width / 2 - (wA + legendGap + wB) / 2;
            o.fillStyle = '#ff6b8f';
            o.fillText(aText, legendX, 46);
            legendX += wA + legendGap;
            o.fillStyle = '#6ef2ff';
            o.fillText(bText, legendX, 46);

            // (Gear/meter labels are drawn live per mode — they move between
            // the gears and rings views, and text fills are cheap.)

            _fullPatternBottom = drawFullPatternTimeline(o, state, lanes, timelineX, timelineY + 55, timelineWidth, false);
            _layerASig = baseSig;
        }
        ctx.drawImage(_layerA, 0, 0);

        // (The meter legend now lives in the cached static layers above —
        // see the layer A/Layer B rebuild blocks.)

        const dialR = Math.min(170, cy - 24, timelineY - 12 - cy);

        if (state.vizMode === 'rings') {
            // ── Rings view: the standalone clock-face dial ──
            const dial = getDialSprite(state, dialR, isMobile);
            ctx.drawImage(dial.canvas, cx - dial.half, cy - dial.half);

            // Sweeping hand + current-pulse dots, locked to the master angle
            const handAngle = -Math.PI / 2 - state.mainAngle;
            ctx.save();
            ctx.translate(cx, cy);
            ctx.strokeStyle = 'rgba(255,255,255,0.65)';
            ctx.lineWidth = isMobile ? 1 : 1.5;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(dial.rTicks * Math.cos(handAngle), dial.rTicks * Math.sin(handAngle));
            ctx.stroke();
            ctx.fillStyle = '#ff9100';
            ctx.beginPath();
            ctx.arc(dial.rBeat * Math.cos(handAngle), dial.rBeat * Math.sin(handAngle), isMobile ? 3.5 : 4.5, 0, 2 * Math.PI);
            ctx.fill();
            ctx.fillStyle = '#00e5ff';
            ctx.beginPath();
            ctx.arc(dial.rMeterB * Math.cos(handAngle), dial.rMeterB * Math.sin(handAngle), isMobile ? 3.5 : 4.5, 0, 2 * Math.PI);
            ctx.fill();
            ctx.fillStyle = '#ff3366';
            ctx.beginPath();
            ctx.arc(dial.rMeterA * Math.cos(handAngle), dial.rMeterA * Math.sin(handAngle), isMobile ? 3.5 : 4.5, 0, 2 * Math.PI);
            ctx.fill();
            ctx.restore();

            // Sweep flashes: each mark lights briefly as the hand crosses it.
            // Only the master tick, Meter A, and Meter B rings flash (the beat
            // ring already carries the orange current-dot on the hand).
            drawRingFlash(ctx, state.mainTeeth, dial.rTicks, cx, cy, 'rgba(255,255,255,0.95)', 3.5, state.mainAngle, isMobile);
            drawRingFlash(ctx, state.A, dial.rMeterA, cx, cy, '#ff6b8f', 8.5, state.mainAngle, isMobile);
            drawRingFlash(ctx, state.B, dial.rMeterB, cx, cy, '#6ef2ff', 8.5, state.mainAngle, isMobile);
            drawRingFlash(ctx, 4, dial.rBeat, cx, cy, '#ff9100', 8.5, state.mainAngle, isMobile);
            if (projected) {
                drawProjectedRingMarkers(ctx, projected.ticks, state.mainTeeth, dialR * 0.82, cx, cy,
                    projectedColor, isMobile ? 5 : 5.75, currentTick, 0, isMobile);
            }
        } else if (state.vizMode === 'orbit') {
            // ── Orbit view: fixed hand, rotating pulse dots ──
            const rTicks = dialR * DIAL_RING_FRACTIONS.master;
            const rMeterA = dialR * DIAL_RING_FRACTIONS.A;
            const rMeterB = dialR * DIAL_RING_FRACTIONS.B;
            const rBeat = dialR * DIAL_RING_FRACTIONS.beat;

            // Orbit keeps only the guide rings fixed; pulse dots themselves move.
            const ringStroke = (r, color) => {
                ctx.strokeStyle = color;
                ctx.lineWidth = isMobile ? 1.5 : 2;
                ctx.beginPath();
                ctx.arc(cx, cy, r, 0, 2 * Math.PI);
                ctx.stroke();
            };
            ringStroke(rTicks, 'rgba(255,255,255,0.30)');
            ringStroke(rMeterA, 'rgba(255,51,102,0.55)');
            ringStroke(rMeterB, 'rgba(0,229,255,0.55)');
            ringStroke(rBeat, 'rgba(255,145,0,0.60)');

            // Fixed reference hand at 12 o'clock (top). Dots orbit beneath it.
            ctx.save();
            ctx.translate(cx, cy);
            ctx.strokeStyle = 'rgba(255,255,255,0.70)';
            ctx.lineWidth = isMobile ? 1.25 : 1.75;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(0, -rTicks);
            ctx.stroke();
            ctx.restore();

            // Rotating pulse rings: their crossing rate at the fixed hand is
            // what produces each meter's cadence.
            drawOrbitRing(ctx, state.mainTeeth, rTicks, cx, cy, 'rgba(255,255,255,0.92)', 3.5, state.mainAngle, isMobile, false);
            drawOrbitRing(ctx, state.A, rMeterA, cx, cy, '#ff3366', 8.5, state.mainAngle, isMobile, false);
            drawOrbitRing(ctx, state.B, rMeterB, cx, cy, '#00e5ff', 8.5, state.mainAngle, isMobile, false);
            drawOrbitRing(ctx, 4, rBeat, cx, cy, '#ff9100', 8.5, state.mainAngle, isMobile, false);
            if (projected) {
                drawProjectedOrbitMarkers(ctx, projected.ticks, state.mainTeeth, dialR * 0.82, cx, cy,
                    projectedColor, isMobile ? 5 : 5.75, state.mainAngle, isMobile);
            }

            // Fixed hand pivot.
            ctx.save();
            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.arc(cx, cy, isMobile ? 3 : 4, 0, 2 * Math.PI);
            ctx.fill();
            ctx.restore();
        } else if (state.vizMode === 'clock') {
            drawClockView(ctx, state, cx, cy, dialR, isMobile);
        } else if (state.vizMode === 'phase') {
            drawPhaseView(ctx, state, cx, cy, dialR, isMobile);
        } else if (state.vizMode === 'phase3d') {
            drawPhase3DView(ctx, state, cx, cy, dialR, isMobile);
        } else if (state.vizMode === 'align') {
            drawAlignView(ctx, state, cx, cy, dialR, timelineX, timelineWidth, masterCurrentCycle, isMobile, projected);
        } else if (state.vizMode === 'voice') {
            drawVerbalizationView(ctx, state, cx, cy, dialR, timelineX, timelineWidth, masterCurrentCycle, isMobile);
        } else if (state.vizMode === 'shapes') {
            drawShapesView(ctx, state, cx, cy, dialR, isMobile);
            if (projected) {
                drawProjectedPolygon(ctx, projected.ticks, state.mainTeeth, dialR * 0.82, cx, cy, projectedColor, isMobile);
                drawProjectedRingMarkers(ctx, projected.ticks, state.mainTeeth, dialR * 0.82, cx, cy,
                    projectedColor, isMobile ? 5 : 5.75, currentTick, 0, isMobile);
            }
        } else {
            // ── Gears view: the mechanical construction ──

            // Master wheel + A/B pulse dots (pink/cyan, magenta on coincidence)
            drawGear(ctx, cx, cy, rMainInner, rMainOuter, state.mainTeeth, angles.main, '#7a8a9e', true, state.flash.driver, null, isMobile);
            const markerRadius = rMainInner + ((rMainOuter - rMainInner) * 0.45);
            const dotRadius = Math.max(4, rMainOuter * 0.035);
            const dotsSprite = getMasterDotsSprite(state, lanes, rMainInner, markerRadius, dotRadius, isMobile, _cachedDotsSig);
            ctx.save();
            ctx.translate(cx, cy);
            ctx.rotate(angles.main);
            ctx.drawImage(dotsSprite.canvas, -dotsSprite.half, -dotsSprite.half);
            ctx.restore();

            drawGear(ctx, cxA, cy, rAInner, rAOuter, state.teethA, angles.A, '#ff3366', true, state.flash.A, null, isMobile);
            drawGear(ctx, cxB, cy, rBInner, rBOuter, state.teethB, angles.B, '#00e5ff', true, state.flash.B, null, isMobile);

            if (projected) {
                const rProjection = rMainInner * 0.7;
                const hubR = rMainInner * 0.28;
                drawProjectedInnerRingMarkers(ctx, projected.ticks, state.mainTeeth, rProjection, hubR, cx, cy,
                    projectedColor, Math.max(4, rMainOuter * 0.028), angles.main, isMobile);
            }
        }

        // Master-cycle timeline layer: rebuilt only when the playing master
        // cycle (or meter/pattern state) changes, then blitted. The playhead
        // is drawn live on top every frame.
        //
        // Layer B is rasterized into a scratch buffer sized to just the band the
        // timeline actually occupies (not the full canvas), so the once-per-cycle
        // rebuild clears, rasterizes, and blits only that band instead of the
        // whole scene — which previously dropped a frame at every measure
        // boundary. The band's vertical extent is derived from the timeline's
        // draw geometry (ticks ±18, master dots above), so it tracks content
        // changes without redrawing the full canvas.
        let sigB = _cachedSigB;
        if (baseSig !== _sigBaseForB || masterCurrentCycle !== _sigCycleForB) {
            sigB = `${baseSig}_${masterCurrentCycle}`;
            _cachedSigB = sigB;
            _sigBaseForB = baseSig;
            _sigCycleForB = masterCurrentCycle;
        }
        // Vertical extents of the timeline's content, in canvas coordinates.
        let upExtent = 18;   // tick marks (and the "MASTER CYCLE TIMELINE" label at -14)
        let downExtent = 18;
        upExtent = Math.max(upExtent, 18 + 4, (masterVoiceCount - 1) * 10 + 4);
        const bandTop = Math.max(0, Math.floor(timelineY - upExtent));
        const bandBottom = Math.min(canvas.height, Math.ceil(timelineY + downExtent));
        const bandHeight = Math.max(1, bandBottom - bandTop);

        if (sigB !== _layerBSig || !_layerB || _layerB.width !== canvas.width || _layerB.height !== bandHeight) {
            _layerB = _ensureScratchLayer(_layerB, canvas.width, bandHeight);
            const o = _layerB.getContext('2d');
            // The scratch buffer is transparent and persistent between rebuilds,
            // so it must be cleared before the redraw.
            o.clearRect(0, 0, _layerB.width, _layerB.height);
            // The band lives at [bandTop, bandBottom); shift draw coordinates so
            // the timeline's canvas-space Y values land inside the buffer.
            o.save();
            o.translate(0, -bandTop);
            drawMasterCycleTimeline(o, state, lanes, timelineX, timelineY, timelineWidth, 0, currentStep, stepSize, false);
            o.restore();
            _layerBSig = sigB;
        }
        ctx.drawImage(_layerB, 0, bandTop);

        // Per-cycle counter of the meter legend: changes once per playing master
        // cycle, so it is drawn live (a single text draw) rather than baked into
        // the timeline band — it sits up by the header, far from the timeline.
        if (state.masterPhraseCycles > 1) {
            ctx.font = 'bold 13px sans-serif';
            const wTitle = textWidth(ctx, `Master Cycle (${state.mainTeeth} pulses per cycle)`);
            ctx.font = '11px sans-serif';
            ctx.fillStyle = '#ff9100';
            ctx.textAlign = 'left';
            ctx.fillText(`Cycle ${masterCurrentCycle + 1} of ${state.masterPhraseCycles}`, canvas.width / 2 + wTitle / 2 + 6, 31);
        }

        // Master-cycle playhead line — drawn live per frame
        const playheadX = timelineX + cycleProgress * timelineWidth;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(playheadX, timelineY - 34);
        ctx.lineTo(playheadX, timelineY + 34);
        ctx.stroke();

        // Full-pattern playhead line — also drawn live per frame
        if (_fullPatternBottom > 0) {
            const fullYTop = timelineY + 55;
            const masterCyclesElapsed = state.mainAngle / (2 * Math.PI);
            const fullProgress = (masterCyclesElapsed % state.fullPatternCycles) / state.fullPatternCycles;
            const fullPlayheadX = timelineX + fullProgress * timelineWidth;
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(fullPlayheadX, fullYTop - 4);
            ctx.lineTo(fullPlayheadX, _fullPatternBottom);
            ctx.stroke();
        }

        requestAnimationFrame(animate);
        } catch (err) { console.error('Animation error:', err); requestAnimationFrame(animate); }
    }

    requestAnimationFrame(animate);
}

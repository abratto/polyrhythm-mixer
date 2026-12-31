#!/usr/bin/env node
/**
 * regression-smoke.js — reusable browser regression harness for Polyrhythm Mixer.
 *
 * Purpose:
 *   This script captures the manual verification flow we use before committing UI,
 *   save/load, share-link, or sequencer changes. It is intentionally written as a
 *   single file with explicit selectors and comments so another agent can pick it
 *   up in a future session without reconstructing the test from chat history.
 *
 * One-time setup:
 *   npm install --save-dev playwright
 *   npx playwright install chromium
 *
 * Run:
 *   node scripts/regression-smoke.js
 *
 * Optional environment variables:
 *   PORT=8000             Port used for the temporary static server.
 *   BASE_URL=http://...   Use an already-running server instead of starting one.
 *   HEADFUL=1             Show Chromium while the test runs.
 *
 * What this verifies:
 *   - default first-pulse selections for Master, Meter A, and Meter B voice 1
 *   - Master label and mixer state
 *   - help modal lead text formatting
 *   - Reset Mixer restores the startup meter, voice, pattern, and mixer state
 *   - current save/load from a fresh page, including voices, nudges, mixer settings,
 *     and Master Volume
 *   - current share URL restore from a fresh page
 *   - legacy saved payload migration
 *   - legacy share URL migration
 *
 * Maintenance notes for future agents:
 *   - Keep selectors close to the real UI names. If a control is renamed, update the
 *     selector here in the same commit as the UI change.
 *   - Keep the assertions behavioral rather than screenshot-based. This app's most
 *     important regressions usually show up as state/persistence mismatches.
 *   - Do not leave test rhythms in localStorage. The harness snapshots and restores
 *     the saved-rhythms key in a finally block.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

let playwright;
try {
    playwright = require('playwright');
} catch (err) {
    console.error('Playwright is required for this smoke test.');
    console.error('Run: npm install --save-dev playwright && npx playwright install chromium');
    process.exit(1);
}

const ROOT = path.resolve(__dirname, '..');
const PORT = Number.parseInt(process.env.PORT || '8000', 10);
const BASE_URL = process.env.BASE_URL || `http://127.0.0.1:${PORT}`;
const SAVED_RHYTHMS_KEY = 'alans-polyrhythm-mixer-saved-rhythms';
const HELP_STORAGE_KEY = 'alans-polyrhythm-mixer-help-dismissed';

function contentTypeFor(filePath) {
    if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
    if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
    if (filePath.endsWith('.js')) return 'text/javascript; charset=utf-8';
    if (filePath.endsWith('.json')) return 'application/json; charset=utf-8';
    return 'application/octet-stream';
}

function startStaticServer() {
    const server = http.createServer((request, response) => {
        const url = new URL(request.url, BASE_URL);
        const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
        const filePath = path.normalize(path.join(ROOT, pathname));

        if (!filePath.startsWith(ROOT)) {
            response.writeHead(403);
            response.end('Forbidden');
            return;
        }

        fs.readFile(filePath, (err, data) => {
            if (err) {
                response.writeHead(404);
                response.end('Not found');
                return;
            }
            response.writeHead(200, { 'Content-Type': contentTypeFor(filePath) });
            response.end(data);
        });
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(PORT, '127.0.0.1', () => resolve(server));
    });
}

function encodeLegacyPayload(payload) {
    return Buffer.from(JSON.stringify(payload), 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

function same(actual, expected) {
    return JSON.stringify(actual) === JSON.stringify(expected);
}

function assert(condition, message, details = undefined) {
    if (condition) return;
    const suffix = details === undefined ? '' : `\n${JSON.stringify(details, null, 2)}`;
    throw new Error(`${message}${suffix}`);
}

async function run() {
    const server = process.env.BASE_URL ? null : await startStaticServer();
    const browserName = (process.env.BROWSER || 'chromium').toLowerCase();
    const channel = browserName === 'chrome' || browserName === 'msedge' ? browserName : undefined;
    const engineName = channel ? 'chromium' : browserName;
    const browserType = playwright[engineName];
    if (!browserType) {
        throw new Error(`Unsupported BROWSER "${browserName}". Use chromium, firefox, webkit, chrome, or msedge.`);
    }
    const launchOptions = { headless: process.env.HEADFUL !== '1' };
    if (channel) launchOptions.channel = channel;
    const browser = await browserType.launch(launchOptions);
    const page = await browser.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    let baselineSavedRaw = null;
    let dismissNextDialog = false;

    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('dialog', dialog => {
        if (dismissNextDialog) {
            dismissNextDialog = false;
            return dialog.dismiss();
        }
        return dialog.accept();
    });
    page.on('console', message => {
        const location = message.location().url || '';
        if (message.type() === 'error' && !location.endsWith('/favicon.ico')) {
            consoleErrors.push(`${message.text()} ${location}`.trim());
        }
    });

    await page.addInitScript(({ helpKey }) => {
        localStorage.setItem(helpKey, 'true');
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: async (text) => {
                    globalThis.__lastCopiedShareUrl = text;
                }
            }
        });
        globalThis.__audioParamValues = [];
        const recordAudioParamValue = (value) => {
            if (typeof value === 'number' && value > 0 && value <= 1) {
                globalThis.__audioParamValues.push(value);
            }
        };
        // Tag GainNode gain params so the volume assertion only samples actual
        // output gains, not filter Q / frequency values that also fall in (0,1].
        const tagGainParams = (Ctor) => {
            if (!Ctor || !Ctor.prototype || !Ctor.prototype.createGain) return;
            const originalCreateGain = Ctor.prototype.createGain;
            Ctor.prototype.createGain = function (...args) {
                const node = originalCreateGain.apply(this, args);
                if (node && node.gain) node.gain.__isGainParam = true;
                return node;
            };
        };
        tagGainParams(globalThis.AudioContext);
        tagGainParams(globalThis.webkitAudioContext);
        tagGainParams(globalThis.OfflineAudioContext);
        tagGainParams(globalThis.webkitOfflineAudioContext);
        if (globalThis.AudioParam) {
            const originalSetValueAtTime = globalThis.AudioParam.prototype.setValueAtTime;
            const originalLinearRampToValueAtTime = globalThis.AudioParam.prototype.linearRampToValueAtTime;
            const originalExponentialRampToValueAtTime = globalThis.AudioParam.prototype.exponentialRampToValueAtTime;
            globalThis.AudioParam.prototype.setValueAtTime = function (value, startTime) {
                if (this.__isGainParam) recordAudioParamValue(value);
                return originalSetValueAtTime.call(this, value, startTime);
            };
            globalThis.AudioParam.prototype.linearRampToValueAtTime = function (value, endTime) {
                if (this.__isGainParam) recordAudioParamValue(value);
                return originalLinearRampToValueAtTime.call(this, value, endTime);
            };
            globalThis.AudioParam.prototype.exponentialRampToValueAtTime = function (value, endTime) {
                if (this.__isGainParam) recordAudioParamValue(value);
                return originalExponentialRampToValueAtTime.call(this, value, endTime);
            };
        }
    }, { helpKey: HELP_STORAGE_KEY });

    const waitForApp = async () => {
        await page.waitForSelector('#groupingLanesContainer .grouping-lane-row .voice-row:first-child .step-btn', { timeout: 10000 });
        const silent = await page.evaluate(() => document.querySelectorAll('#groupingLanesContainer .grouping-lane-row .voice-row select').length);
        if (!silent) throw new Error('Voice instrument selectors were not built.');
    };

    const openControls = async () => {
        if (await page.locator('#stickyBarToggle').getAttribute('aria-expanded') === 'false') {
            await page.locator('#stickyBarToggle').click();
        }
    };

    const snapshot = async () => page.evaluate(() => {
        const activeIndexesFor = (selector) => Array.from(document.querySelectorAll(selector)).map(button => Array.from(button.parentElement.children).indexOf(button));
        const selectValue = (selector) => document.querySelector(selector)?.value ?? null;
        const selectText = (selector) => document.querySelector(selector)?.selectedOptions?.[0]?.textContent?.trim() ?? null;
        const muteText = (selector) => document.querySelector(selector)?.textContent?.trim() ?? null;

        // Voice lane selectors — row 1 is the linked pulse-grid voice, rows 2/3
        // are the linked Meter A/B voices. A/B aliases keep downstream assertions
        // readable; old master* fields map to the pulse-grid voice lane.
        const gl = (lane, voice, sel) => `#groupingLanesContainer .grouping-lane-row:nth-child(${lane}) .sequencer-container > .voice-row[data-voice-index="${voice - 1}"] ${sel}`;
        const groupingRows = Array.from(document.querySelectorAll('#groupingLanesContainer .grouping-lane-row'));

        return {
            meters: {
                A: selectValue('#rhythmA'),
                B: selectValue('#rhythmB'),
                beatScheme: document.querySelector('.polyrhythm-description-title')?.textContent?.trim() ?? null,
                masterPhrase: selectValue(`${'#groupingLanesContainer .grouping-lane-row:nth-child(1) .grouping-cycles-select'}`),
                tempo: document.querySelector('#tempoSlider')?.value ?? null,
                masterVolume: selectValue('#masterVolumeSlider')
            },
            voiceCounts: {
                master: document.querySelectorAll('#groupingLanesContainer .grouping-lane-row:nth-child(1) .sequencer-container > .voice-row[data-voice-index]').length,
                A: document.querySelectorAll('#groupingLanesContainer .grouping-lane-row:nth-child(2) .sequencer-container > .voice-row[data-voice-index]').length,
                B: document.querySelectorAll('#groupingLanesContainer .grouping-lane-row:nth-child(3) .sequencer-container > .voice-row[data-voice-index]').length
            },
            active: {
                master1: activeIndexesFor(gl(1, 1, '.step-btn.active')),
                master2: activeIndexesFor(gl(4, 1, '.step-btn.active')),
                A1: activeIndexesFor(gl(2, 1, '.step-btn.active')),
                A2: activeIndexesFor(gl(2, 2, '.step-btn.active')),
                B1: activeIndexesFor(gl(3, 1, '.step-btn.active')),
                B2: activeIndexesFor(gl(3, 2, '.step-btn.active'))
            },
            grouping: groupingRows.map(row => {
                const underlay = Array.from(row.querySelectorAll('.grouping-underlay-cell'));
                return {
                    g: row.querySelector('.grouping-count-select')?.value ?? null,
                    c: row.querySelector('.grouping-cycles-select')?.value ?? null,
                    voices: row.querySelectorAll('.sequencer-container > .voice-row[data-voice-index]').length,
                    offset: underlay.findIndex(cell => cell.classList.contains('is-start')),
                    active: Array.from(row.querySelectorAll('.sequencer-container > .voice-row[data-voice-index="0"] .step-btn.active')).map(b => Array.from(b.parentElement.children).indexOf(b)),
                    instrument: row.querySelector('.sequencer-container > .voice-row[data-voice-index="0"] .voice-instrument-select')?.value ?? null
                };
            }),
            mixer: {
                masterVolInLane: !!document.querySelector('#volDriver'),
                masterClickSound: selectValue('#soundDriver'),
                masterClickMute: muteText('#muteDriver'),
                masterVoice1Sound: selectValue(gl(1, 1, '.voice-instrument-select')),
                masterVoice2Sound: selectValue(gl(4, 1, '.voice-instrument-select')),
                AVoice1Sound: selectValue(gl(2, 1, '.voice-instrument-select')),
                AVoice2Sound: selectValue(gl(2, 2, '.voice-instrument-select')),
                BVoice1Sound: selectValue(gl(3, 1, '.voice-instrument-select')),
                BVoice2Sound: selectValue(gl(3, 2, '.voice-instrument-select'))
            },
            voiceLabels: {
                master1: selectText(gl(1, 1, '.voice-instrument-select')),
                master2: selectText(gl(4, 1, '.voice-instrument-select')),
                A1: selectText(gl(2, 1, '.voice-instrument-select')),
                A2: selectText(gl(2, 2, '.voice-instrument-select')),
                B1: selectText(gl(3, 1, '.voice-instrument-select')),
                B2: selectText(gl(3, 2, '.voice-instrument-select'))
            },
            help: {
                title: document.querySelector('#helpModalTitle')?.textContent.trim(),
                quickStart: document.querySelector('#helpModal .help-quick-start')?.innerText.trim(),
                detailsOpen: document.querySelector('#helpModal .help-details')?.open,
                detailsSummary: document.querySelector('#helpModal .help-details > summary')?.textContent.trim(),
                details: document.querySelector('#helpModal .help-details-content')?.textContent.trim().replace(/\s+/g, ' ')
            },
            polyrhythmViewOpen: document.querySelector('#polyrhythmView')?.open
        };
    });

    const setSelect = async (selector, value) => {
        await page.selectOption(selector, String(value));
        await page.locator(selector).dispatchEvent('change');
    };

    const setRange = async (selector, value) => {
        await page.locator(selector).evaluate((element, nextValue) => {
            element.value = String(nextValue);
            element.dispatchEvent(new Event('input', { bubbles: true }));
            element.dispatchEvent(new Event('change', { bubbles: true }));
        }, value);
    };

    const clickStep = async (gridSelector, row, index) => {
        await page.locator(`${gridSelector} .voice-row:nth-child(${row}) .step-btn`).nth(index).click();
    };

    const legacyPayload = {
        v: 1,
        m: { A: 3, B: 4, phraseA: 1, phraseB: 1, phaseA: 0, phaseB: 0, tempo: 96 },
        p: { m: [0], ap: [0, 2], aw: [0, 1, 2], bp: [0, 3], bw: [0, 1, 2, 3] },
        c: {
            s: ['shaker', 'kick', 'woodblock', 'rimshot', 'cowbell', 'claves'],
            v: [0.6, 0.5, 0.5, 0.45, 0.5, 0.35],
            u: [0, 0, 0, 0, 0, 0]
        }
    };
    const legacyShareUrl = `${BASE_URL}/?s=${encodeLegacyPayload(legacyPayload)}`;

    try {
        await page.goto(`${BASE_URL}/?cache-bust=regression-prep-${Date.now()}`, { waitUntil: 'networkidle' });
        baselineSavedRaw = await page.evaluate((key) => {
            const raw = localStorage.getItem(key);
            if (!raw) return null;
            const cleaned = JSON.parse(raw).filter(item => !String(item?.name || '').startsWith('Regression Save ') && !String(item?.name || '').startsWith('Legacy Save '));
            return JSON.stringify(cleaned);
        }, SAVED_RHYTHMS_KEY);

        if (baselineSavedRaw === null) {
            await page.evaluate((key) => localStorage.removeItem(key), SAVED_RHYTHMS_KEY);
        } else {
            await page.evaluate(({ key, value }) => localStorage.setItem(key, value), { key: SAVED_RHYTHMS_KEY, value: baselineSavedRaw });
        }

        await page.goto(`${BASE_URL}/?cache-bust=regression-start-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();

        await openControls();
        for (const viewport of [
            { width: 1440, height: 900 },
            { width: 768, height: 1024 },
            { width: 390, height: 844 },
            { width: 667, height: 375 }
        ]) {
            await page.setViewportSize(viewport);
            await page.locator('#stickyBarToggle').click();
            const before = await page.locator('#stickyBar').boundingBox();
            const gridBefore = await page.locator('#polyrhythmView').boundingBox();
            await page.locator('#stickyBarToggle').click();
            const after = await page.locator('#stickyBar').boundingBox();
            const gridAfter = await page.locator('#polyrhythmView').boundingBox();
            const panel = await page.locator('#toolbarControls').evaluate(el => {
                const rect = el.getBoundingClientRect();
                return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
                    clientHeight: el.clientHeight, scrollHeight: el.scrollHeight };
            });
            assert(before.height === after.height && gridBefore.y === gridAfter.y &&
                panel.left >= 0 && panel.right <= viewport.width && panel.bottom <= viewport.height,
                'Controls should overlay the page without reflow and stay within the viewport.', { viewport, panel });
            assert(same(await page.locator('#toolbarControls .controls-section-heading').allTextContents(),
                ['Mix', 'Appearance', 'Rhythm', 'Other']), 'Controls should group related actions.');
            await page.locator('#tempoSlider').focus();
            await page.keyboard.press('ArrowRight');
            await page.keyboard.press('ArrowLeft');
            assert(await page.locator('#toolbarControls').isVisible(), 'Adjusting tempo should not close Controls.');
            await page.keyboard.press('Escape');
            assert(await page.locator('#toolbarControls').isHidden() &&
                await page.locator('#stickyBarToggle').evaluate(el => document.activeElement === el),
                'Escape should close Controls and restore focus to its button.');
            await page.locator('.record-options summary').click();
            await page.locator('.record-options-panel strong').click();
            await page.locator('#recordMode').selectOption('replace');
            assert(await page.locator('.record-options').evaluate(el => el.open),
                'Changing a recording setting should keep Rec options open.');
            await page.locator('#recordMode').selectOption('overdub');
            await page.keyboard.press('Escape');
            assert(!(await page.locator('.record-options').evaluate(el => el.open)) &&
                await page.locator('.record-options summary').evaluate(el => document.activeElement === el),
                'Escape should close Rec options and restore focus to its button.');
            await page.locator('.record-options summary').click();
            await page.locator('h1.app-brand').click();
            assert(!(await page.locator('.record-options').evaluate(el => el.open)),
                'Clicking outside should close Rec options.');
            await page.locator('.record-options summary').click();
            await openControls();
            assert(!(await page.locator('.record-options').evaluate(el => el.open)),
                'Opening Controls should close the recording options popover.');
            await page.locator('h1.app-brand').click();
            assert(await page.locator('#toolbarControls').isHidden(), 'Clicking outside should close Controls.');
            await openControls();
            if (viewport.height === 375) {
                assert(panel.scrollHeight > panel.clientHeight, 'Controls should scroll on short screens.', panel);
                await page.locator('#helpBtn').scrollIntoViewIfNeeded();
                assert(await page.locator('#helpBtn').isVisible(), 'All controls should be reachable in the scrollable panel.');
            }
        }
        await page.setViewportSize({ width: 1280, height: 720 });
        await page.locator('#stopBtn').click();
        await setRange('#tempoSlider', 180);
        const countdownRow = page.locator('#groupingLanesContainer .grouping-lane-row').first();
        await countdownRow.locator('.rail-toggle-btn').click();
        await countdownRow.locator('.compact-clear-btn').click();
        await countdownRow.locator('.rail-toggle-btn').click();
        await page.locator('.record-options summary').click();
        await page.locator('#recordCountIn').selectOption('1');
        await page.locator('.record-options summary').click();
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() => document.querySelector('#recordBtn')?.getAttribute('aria-label')?.startsWith('Count-in:'));
        assert(await page.locator('#tempoSlider').isDisabled() && await page.locator('#recordCountIn').isDisabled(),
            'Count-in should lock its settings and tempo while its audio-clock schedule is active.');
        await page.keyboard.press('1');
        await page.waitForFunction(() => document.querySelector('#recordBtn')?.getAttribute('aria-label') === 'Stop recording');
        await page.locator('#recordBtn').click();
        assert(await countdownRow.locator('.step-btn.active').count() === 0,
            'Hits played during count-in should not be recorded.');
        await page.locator('#stopBtn').click();
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() => document.querySelector('#recordBtn')?.getAttribute('aria-label') === 'Stop recording');
        await page.keyboard.press('1');
        await page.locator('#recordBtn').click();
        assert(await countdownRow.locator('.step-btn.active').count() === 1,
            'Hits after the count-in should be recorded.');
        await page.locator('#stopBtn').click();
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() => document.querySelector('#recordBtn')?.getAttribute('aria-label')?.startsWith('Count-in:'));
        await page.locator('#recordBtn').click();
        assert(await page.locator('#recordBtn').getAttribute('aria-label') === 'Start recording' &&
            await page.locator('#tempoSlider').isEnabled(),
            'Rec should cancel the count-in without starting a take.');
        await page.waitForTimeout(1500);
        assert(await page.locator('#recordBtn').getAttribute('aria-label') === 'Start recording',
            'A cancelled count-in must not start recording later.');
        await page.locator('#stopBtn').click();
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() => document.querySelector('#recordBtn')?.getAttribute('aria-label')?.startsWith('Count-in:'));
        await page.locator('#stopBtn').click();
        assert(await page.locator('#recordBtn').getAttribute('aria-label') === 'Start recording' &&
            await page.locator('#playBtn').textContent() === 'Play',
            'Stop should cancel the count-in and stop the transport.');
        await page.goto(`${BASE_URL}/?cache-bust=regression-after-count-in-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();

        // Auditioning should use the current instrument without changing the pattern or transport.
        await page.locator('#stopBtn').click();
        await page.evaluate(async () => {
            const { instruments } = await import('/scripts/instruments.js');
            window.__auditionHits = [];
            for (const key of ['clap', 'kick']) {
                instruments[key] = (state, now, volume) => {
                    if (state.audioCtx instanceof AudioContext) {
                        window.__auditionHits.push({ key, volume });
                    }
                };
            }
        });
        const auditionRow = page.locator('#groupingLanesContainer .grouping-lane-row').first();
        assert(await auditionRow.locator('.voice-audition-btn svg.voice-audition-icon').count() === 1 &&
            (await auditionRow.locator('.voice-audition-btn').innerText()).trim() === '',
            'The instrument audition button should render a speaker SVG icon instead of a play triangle.');
        const soloRow = page.locator('#groupingLanesContainer .grouping-lane-row').nth(1);
        await auditionRow.locator('.step-btn.active').click();
        await auditionRow.locator('.rail-toggle-btn').click();
        await auditionRow.locator('.mute-btn').click();
        await auditionRow.locator('.rail-toggle-btn').click();
        await soloRow.locator('.rail-toggle-btn').click();
        await soloRow.locator('.solo-btn').click();
        await soloRow.locator('.rail-toggle-btn').click();
        await auditionRow.locator('.voice-audition-btn').click();
        await page.waitForFunction(() => window.__auditionHits.length === 1);
        assert(await page.locator('#audioBtn').textContent() === 'Disable Audio', 'Audition should enable audio.');
        assert(await page.locator('#transportReadout').textContent() === 'Stopped', 'Audition should not start playback.');
        assert(await auditionRow.locator('.step-btn.active').count() === 0, 'Audition should not change an empty pattern.');
        assert(await auditionRow.locator('.mute-btn').evaluate(button => button.classList.contains('muted')),
            'Audition should not change voice mute.');
        await auditionRow.locator('.voice-instrument-select').selectOption('kick');
        await auditionRow.locator('.voice-audition-btn').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => window.__auditionHits.length === 2);
        const auditionHits = await page.evaluate(() => window.__auditionHits);
        assert(same(auditionHits.map(hit => hit.key), ['clap', 'kick']) &&
            auditionHits.every(hit => Math.abs(hit.volume - 0.2) < 1e-8),
            'Audition should play the selected instrument at the voice and master volume, even while muted or unsoloed.', auditionHits);

        await page.goto(`${BASE_URL}/?cache-bust=regression-after-audition-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();
        const initial = await snapshot();

        assert(same(initial.active.master1, [0]), 'Master voice 1 should start on pulse 1.', initial.active.master1);
        assert(same(initial.active.A1, [0, 1, 2, 3, 4, 5]), 'Meter A grouping lane voice 1 should start with the canonical 6-pulse (every onset).', initial.active.A1);
        assert(same(initial.active.B1, [0, 1, 2, 3]), 'Meter B grouping lane voice 1 should start with the canonical 4-pulse (every onset).', initial.active.B1);
        assert(initial.grouping.length === 3 && initial.grouping[0].g === '12' && initial.grouping[1].g === '6' && initial.grouping[2].g === '4',
            'Voices should default to a pulse-grid voice plus the 6 and 4 meter voices.', initial.grouping);

        // Voice identity, keyboard access, and undo must survive targeted rebuilds.
        await page.locator('#stopBtn').click();
        const secondVoice = page.locator('#groupingLanesContainer .grouping-lane-row').nth(1);
        await secondVoice.locator('.rail-toggle-btn').click();
        assert(await secondVoice.locator('.volume-fader').getAttribute('aria-label') === 'Voice 2 volume',
            'Expanded controls should use the positional voice number.');
        await secondVoice.locator('.pulse-detail-toggle-btn').focus();
        await page.keyboard.press('Enter');
        assert(await secondVoice.locator('.voice-label').textContent() === 'Voice 2' &&
            await secondVoice.locator('.pulse-editor-voice-current').textContent() === 'Voice 2' &&
            await page.locator('.pulse-editor-done').evaluate(el => el === document.activeElement),
            'Divide should preserve the voice identity and move keyboard focus into the editor.');
        await page.keyboard.press('Escape');
        assert(await secondVoice.locator('.pulse-detail-toggle-btn').evaluate(el => el === document.activeElement),
            'Closing Divide should restore focus to its toggle.');
        const secondStep = secondVoice.locator('.voice-steps .step-btn').first();
        assert((await secondStep.getAttribute('aria-label')).includes('Voice 2, group 1'),
            'Grouping steps should identify their voice and group.');
        await secondStep.focus();
        await page.keyboard.press('Enter');
        assert(await secondStep.getAttribute('aria-pressed') === 'false',
            'Keyboard activation should toggle the selected step.');
        await secondVoice.locator('.voice-instrument-select').selectOption('clap');
        await page.locator('#undoBtn').click();
        assert(await secondVoice.locator('.voice-steps .step-btn').first().getAttribute('aria-pressed') === 'true' &&
            await secondVoice.locator('.voice-instrument-select').inputValue() === 'clap',
            'Undo should restore the step without reverting instrument changes.');
        await secondVoice.locator('.compact-delete-btn').click();
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 2,
            'Removing a voice should remove its row.');
        await page.locator('#undoBtn').click();
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 3 &&
            await page.locator('#groupingLanesContainer .grouping-lane-row').nth(1).locator('.voice-instrument-select').inputValue() === 'clap',
            'Undo should restore the removed voice at its original position with its instrument.');
        dismissNextDialog = true;
        await page.locator('#resetBtn').click();
        assert(await secondVoice.locator('.voice-instrument-select').inputValue() === 'clap',
            'Cancelling Reset Mixer should preserve the current rhythm.');
        await secondVoice.locator('.pulse-detail-toggle-btn').click();
        await secondVoice.locator('.pulse-division-btn').filter({ hasText: '÷2' }).click();
        await page.locator('#undoBtn').click();
        await secondVoice.locator('.pulse-detail-toggle-btn').click();
        assert(await secondVoice.locator('.pulse-division-btn').filter({ hasText: '÷1' }).getAttribute('aria-pressed') === 'true',
            'Undo should restore a cell division.');
        await secondVoice.locator('.pulse-editor-done').click();

        for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
            await page.setViewportSize(viewport);
            await page.locator('#rhythmA').selectOption('16');
            await page.locator('#rhythmB').selectOption('17');
            const dense = page.locator('#groupingLanesContainer .grouping-lane-row').first();
            const previousPage = dense.locator('.step-page-nav button[aria-label="Previous step range"]');
            while (await previousPage.isEnabled()) await previousPage.click();
            const geometry = await page.evaluate(() => ({
                viewport: innerWidth,
                width: document.documentElement.scrollWidth
            }));
            assert(geometry.width <= geometry.viewport,
                'Dense rhythms should not create page-level horizontal overflow.', geometry);
            assert(await dense.locator('.voice-steps .step-btn:visible').count() === 32,
                'Dense grids should show a bounded page of steps.');
            await dense.locator('.step-page-nav button[aria-label="Next step range"]').click();
            assert((await dense.locator('.step-page-nav').innerText()).includes('33–64') &&
                await dense.locator('.voice-steps .step-btn').nth(32).isVisible(),
                'Page navigation should reveal the next step range.');
        }
        await page.setViewportSize({ width: 1280, height: 720 });
        await page.goto(`${BASE_URL}/?cache-bust=regression-after-usability-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();

        // --- Live Keys keyboard performance ---
        await page.locator('#stopBtn').click();
        await page.evaluate(async () => {
            const { instruments } = await import('/scripts/instruments.js');
            window.__liveHits = [];
            // Clap and kick capture every live trigger with its voice channel
            // prefix (clap is live-only; kick's first hit uses live synthesis).
            for (const key of ['clap', 'kick']) {
                instruments[key] = (state, now, volume, channelName) => {
                    if (state.audioCtx instanceof AudioContext) {
                        window.__liveHits.push({ key, volume, channel: channelName || '' });
                    }
                };
            }
        });
        await page.locator('#groupingLanesContainer .grouping-lane-row').nth(1)
            .locator('.voice-instrument-select').selectOption('clap');
        await page.locator('#groupingLanesContainer .grouping-lane-row').nth(2)
            .locator('.voice-instrument-select').selectOption('clap');
        const liveHits = () => page.evaluate(() => (window.__liveHits || []).slice());
        const waitLiveHits = (count) => page.waitForFunction(
            (expected) => (window.__liveHits?.length || 0) >= expected, count
        );
        const liveUi = () => page.evaluate(() => ({
            pressed: document.getElementById('liveKeysBtn')?.getAttribute('aria-pressed'),
            bodyEnabled: document.body.classList.contains('live-keys-enabled'),
            badges: Array.from(document.querySelectorAll('#groupingLanesContainer .grouping-lane-row .live-key-badge'))
                .map(el => el.textContent),
            badgeDisplays: Array.from(document.querySelectorAll('#groupingLanesContainer .grouping-lane-row .live-key-badge'))
                .map(el => getComputedStyle(el).display)
        }));
        const livePatterns = () => page.evaluate(() => Array.from(
            document.querySelectorAll('#groupingLanesContainer .voice-row')
        ).map(row => Array.from(row.querySelectorAll('.step-btn')).map(btn => btn.classList.contains('active'))));

        const liveOff = await liveUi();
        assert(liveOff.pressed === 'false' && !liveOff.bodyEnabled &&
            same(liveOff.badges, ['1', '2', '3']) && liveOff.badgeDisplays.every(display => display === 'none'),
            'Live Keys should default to off with numbered hints hidden.', liveOff);
        await page.keyboard.press('1');
        await page.waitForTimeout(60);
        assert((await liveHits()).length === 0, 'Keys should not trigger voices while Live Keys is off.');
        assert(await page.locator('#audioBtn').textContent() === 'Enable Audio',
            'Keys should leave audio disabled while Live Keys is off.');

        await page.locator('#liveKeysBtn').click();
        const liveOn = await liveUi();
        assert(liveOn.pressed === 'true' && liveOn.bodyEnabled && liveOn.badgeDisplays.every(display => display !== 'none'),
            'Live Keys should toggle on and reveal the numbered voice hints.', liveOn);
        assert(await page.locator('#audioBtn').textContent() === 'Enable Audio',
            'Toggling Live Keys should not enable audio by itself.');

        const liveRow1 = page.locator('#groupingLanesContainer .grouping-lane-row').first();
        const liveRow2 = page.locator('#groupingLanesContainer .grouping-lane-row').nth(1);
        await liveRow1.locator('.rail-toggle-btn').click();
        await liveRow1.locator('.mute-btn').click();
        await liveRow1.locator('.rail-toggle-btn').click();
        await liveRow2.locator('.rail-toggle-btn').click();
        await liveRow2.locator('.solo-btn').click();
        await liveRow2.locator('.rail-toggle-btn').click();

        const livePatternsBefore = await livePatterns();
        await page.keyboard.press('1');
        await waitLiveHits(1);
        assert(await page.locator('#audioBtn').textContent() === 'Disable Audio',
            'The first live key should enable audio like audition.');
        assert(await page.locator('#transportReadout').textContent() === 'Stopped',
            'Live Keys should play immediately without starting transport.');
        const firstLiveHit = (await liveHits())[0];
        assert(firstLiveHit.key === 'clap' && firstLiveHit.channel === 'grouping_0' &&
            Math.abs(firstLiveHit.volume - 0.2) < 1e-8,
            'Key 1 should play Voice 1\'s instrument at voice and master volume, bypassing mute/solo.', firstLiveHit);

        await page.keyboard.press('2');
        await waitLiveHits(2);
        const secondLiveHit = (await liveHits())[1];
        assert(secondLiveHit.key === 'clap' && secondLiveHit.channel === 'grouping_1' &&
            Math.abs(secondLiveHit.volume - 0.2) < 1e-8,
            'Key 2 should play Voice 2\'s instrument using the same volume rules.', secondLiveHit);
        await page.keyboard.press('0');
        await page.waitForTimeout(60);
        assert((await liveHits()).length === 2, 'Key 0 should do nothing when a tenth voice does not exist.');
        assert(same(await livePatterns(), livePatternsBefore),
            'Live Keys should not edit any voice pattern.');

        const flashApplied = await page.evaluate(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
            return document.querySelector('#groupingLanesContainer .voice-row')?.classList.contains('is-live-key-hit') ?? false;
        });
        assert(flashApplied, 'Live key presses should flash the triggered voice row.');
        await waitLiveHits(3);

        await liveRow1.locator('.voice-reorder-down').click();
        const liveKeysAfterReorder = await page.evaluate(() => Object.fromEntries(
            Array.from(document.querySelectorAll('#groupingLanesContainer .grouping-lane-row')).map(row => [
                row.dataset.groupingId,
                row.querySelector('.live-key-badge')?.textContent ?? null
            ])
        ));
        assert(liveKeysAfterReorder['0'] === '2' && liveKeysAfterReorder['1'] === '1' && liveKeysAfterReorder['2'] === '3',
            'Reordering voices should reassign key hints to the new visual order.', liveKeysAfterReorder);
        await page.keyboard.press('1');
        await waitLiveHits(4);
        assert((await liveHits())[3].channel === 'grouping_1',
            'After reordering, Key 1 should trigger the voice now displayed first (grouping_1).');
        await page.locator('#groupingLanesContainer .grouping-lane-row:nth-child(2) .voice-reorder-up').click();

        await page.locator('#liveKeysBtn').click();
        const liveOffAgain = await liveUi();
        assert(liveOffAgain.pressed === 'false' && !liveOffAgain.bodyEnabled &&
            liveOffAgain.badgeDisplays.every(display => display === 'none'),
            'Turning Live Keys off should hide hints and stop triggering.', liveOffAgain);
        await page.keyboard.press('1');
        await page.waitForTimeout(60);
        assert((await liveHits()).length === 4, 'Keys should not trigger after Live Keys is turned off.');

        await page.locator('#liveKeysBtn').click();
        await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: '1', repeat: true, bubbles: true })));
        await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: '1', ctrlKey: true, bubbles: true })));
        await page.waitForTimeout(60);
        assert((await liveHits()).length === 4, 'Repeated and modifier-combo keys should be ignored.');
        await page.evaluate(() => {
            const input = document.createElement('input');
            input.id = 'liveKeyTestInput';
            document.body.appendChild(input);
            input.focus();
        });
        await page.keyboard.press('1');
        await page.waitForTimeout(60);
        assert((await liveHits()).length === 4 &&
            await page.locator('#liveKeyTestInput').inputValue() === '1',
            'Typing into a form field should be ignored by Live Keys.');
        await page.evaluate(() => document.getElementById('liveKeyTestInput')?.remove());

        if (await page.locator('#stickyBarToggle').getAttribute('aria-expanded') === 'false') {
            await page.locator('#stickyBarToggle').click();
        }
        await page.locator('#helpBtn').click();
        await page.waitForFunction(() => !document.getElementById('helpModal')?.classList.contains('hidden'));
        await page.keyboard.press('1');
        await page.waitForTimeout(60);
        assert((await liveHits()).length === 4, 'Keys should be ignored while a modal is open.');
        await page.keyboard.press('Escape');

        const focusedInstrument = page.locator('#groupingLanesContainer .grouping-lane-row')
            .first().locator('.voice-instrument-select');
        await focusedInstrument.focus();
        await focusedInstrument.selectOption('kick');
        assert(await focusedInstrument.evaluate(el => document.activeElement === el),
            'Instrument select should retain focus after choosing an instrument.');
        await page.keyboard.press('1');
        await waitLiveHits(5);
        const focusedInstrumentHit = (await liveHits())[4];
        assert(focusedInstrumentHit.key === 'kick' && focusedInstrumentHit.channel === 'grouping_0' &&
            Math.abs(focusedInstrumentHit.volume - 0.2) < 1e-8 &&
            await focusedInstrument.inputValue() === 'kick',
            'A mapped key should still trigger its voice after choosing an instrument, without changing the focused select.',
            focusedInstrumentHit);

        await page.goto(`${BASE_URL}/?cache-bust=regression-after-live-keys-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();

        // --- Live recording into voice patterns ---
        await page.locator('#stopBtn').click();
        const recRow1 = page.locator('#groupingLanesContainer .grouping-lane-row').first();
        const recRow2 = page.locator('#groupingLanesContainer .grouping-lane-row').nth(1);
        await recRow1.locator('.rail-toggle-btn').click();
        await recRow1.locator('.compact-clear-btn').click();
        await recRow1.locator('.rail-toggle-btn').click();
        assert(await recRow1.locator('.step-btn.active').count() === 0,
            'Clearing Voice 1 should leave an empty pattern for the recording test.');

        await page.locator('#recordBtn').click();
        await page.waitForFunction(() =>
            document.getElementById('recordBtn')?.getAttribute('aria-pressed') === 'true' &&
            document.getElementById('audioBtn')?.textContent === 'Disable Audio' &&
            document.getElementById('playBtn')?.textContent === 'Pause');
        const recordingUi = await page.evaluate(() => ({
            live: document.getElementById('liveKeysBtn')?.getAttribute('aria-pressed'),
            label: document.querySelector('#recordBtn .record-label')?.textContent,
            snapDisabled: document.getElementById('recordQuantize')?.disabled,
            modeDisabled: document.getElementById('recordMode')?.disabled,
            timingDisabled: document.getElementById('recordTiming')?.disabled,
            body: document.body.classList.contains('live-recording')
        }));
        assert(recordingUi.live === 'true' && recordingUi.label === 'Stop' && recordingUi.snapDisabled &&
            recordingUi.modeDisabled && recordingUi.timingDisabled && recordingUi.body,
            'Starting a recording should arm Live Keys, start playback/audio, and lock record settings.', recordingUi);
        await page.waitForFunction(() => /Beat|Cycle/.test(document.getElementById('transportReadout')?.textContent || ''));

        await page.keyboard.press('1');
        await page.waitForTimeout(350);
        await page.keyboard.press('1');
        await page.waitForTimeout(80);
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() => document.getElementById('recordBtn')?.getAttribute('aria-pressed') === 'false');
        const overdubCount = await recRow1.locator('.step-btn.active').count();
        assert(overdubCount >= 1 && overdubCount <= 2 &&
            await page.locator('#recordQuantize').isEnabled() &&
            await page.locator('#recordMode').isEnabled() &&
            await page.locator('#recordTiming').isEnabled() &&
            await page.locator('#recordBtn .record-label').textContent() === 'Rec',
            'Stopping a take should commit quantized overdub hits into Voice 1 and re-enable record settings.', { overdubCount });
        await page.locator('#undoBtn').click();
        assert(await recRow1.locator('.step-btn.active').count() === 0,
            'Undo should remove the recorded take without restoring a previous pattern.');

        assert(await recRow2.locator('.step-btn.active').count() === 6,
            'The default Meter A voice should start fully active before replace recording.');
        await page.locator('.record-options summary').click();
        await page.locator('#recordMode').selectOption('replace');
        await page.locator('.record-options summary').click();
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() => document.getElementById('recordBtn')?.getAttribute('aria-pressed') === 'true');
        await page.waitForTimeout(120);
        await page.keyboard.press('2');
        await page.waitForTimeout(80);
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() => document.getElementById('recordBtn')?.getAttribute('aria-pressed') === 'false');
        assert(await recRow2.locator('.step-btn.active').count() === 1,
            'Replace mode should clear the touched voice cycle and write only the newly recorded hit.');

        // Touch pad strip mirrors Voices 1–10 on narrow/coarse layouts.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${BASE_URL}/?cache-bust=regression-live-pads-${Date.now()}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#groupingLanesContainer .grouping-lane-row .voice-row');
        assert(await page.locator('#livePadStrip').evaluate(el => getComputedStyle(el).display) === 'none',
            'Touch pads should stay hidden while Live Keys is off.');
        await page.locator('#liveKeysBtn').click();
        const padLayout = await page.locator('#livePadStrip').evaluate(el => ({
            display: getComputedStyle(el).display,
            labels: Array.from(el.querySelectorAll('.live-pad-btn')).map(button => button.innerText.replace(/\s+/g, ' ').trim())
        }));
        assert(padLayout.display === 'grid' && same(padLayout.labels, ['1 V1', '2 V2', '3 V3']),
            'Enabling Live Keys on a phone layout should reveal numbered Voice pads.', padLayout);
        await page.evaluate(async () => {
            const { instruments } = await import('/scripts/instruments.js');
            window.__padHits = [];
            instruments.clap = (state, now, volume) => {
                if (state.audioCtx instanceof AudioContext) window.__padHits.push({ volume });
            };
        });
        await page.locator('#livePadStrip .live-pad-btn').first().click();
        await page.waitForFunction(() => (window.__padHits?.length || 0) >= 1);
        const padHit = await page.evaluate(() => window.__padHits[0]);
        assert(Math.abs(padHit.volume - 0.2) < 1e-8,
            'Tapping a touch pad should trigger its voice through the same audio and volume path.', padHit);

        await page.setViewportSize({ width: 1280, height: 720 });
        await page.goto(`${BASE_URL}/?cache-bust=regression-after-recording-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();

        // Following phrase cycles: hits in the second cycle land in the second cycle, not cycle 1.
        await page.locator('#stopBtn').click();
        await page.locator('#tempoSlider').evaluate((el) => {
            el.value = '180';
            el.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const phraseRow = page.locator('#groupingLanesContainer .grouping-lane-row').first();
        await phraseRow.locator('.rail-toggle-btn').click();
        await phraseRow.locator('.grouping-cycles-select').selectOption('2');
        await phraseRow.locator('.compact-clear-btn').click();
        await phraseRow.locator('.cycle-nav-label').click(); // pin cycle 1 before recording
        assert((await phraseRow.locator('.cycle-nav-label').innerText()).includes('PIN 1/2'),
            'The two-cycle voice should be pinned to cycle 1 before recording.');
        await phraseRow.locator('.rail-toggle-btn').click();
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').first()
            .locator('.step-btn.active').count() === 0,
            'The two-cycle recording voice should start with an empty visible cycle.');
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() =>
            document.getElementById('recordBtn')?.getAttribute('aria-pressed') === 'true' &&
            document.getElementById('playBtn')?.textContent === 'Pause');
        await page.waitForFunction(() => document.getElementById('transportReadout')?.textContent.includes('Cycle 2 / 2'));
        await page.keyboard.press('1');
        await page.waitForTimeout(60);
        await page.locator('#stopBtn').click();
        await page.waitForFunction(() => document.getElementById('recordBtn')?.getAttribute('aria-pressed') === 'false');
        const phraseAfter = page.locator('#groupingLanesContainer .grouping-lane-row').first();
        await phraseAfter.locator('.rail-toggle-btn').click();
        assert((await phraseAfter.locator('.cycle-nav-label').innerText()).includes('AUTO'),
            'Starting a recording should switch a pinned multi-cycle voice back to AUTO.');
        if (/2\s*\/\s*2/.test(await phraseAfter.locator('.cycle-nav-label').innerText())) {
            await phraseAfter.locator('.cycle-nav-btn[title="Previous cycle"]').click();
        }
        assert(await phraseAfter.locator('.step-btn.active').count() === 0,
            'A hit recorded in phrase cycle 2 must not be written into cycle 1.');
        await phraseAfter.locator('.cycle-nav-btn[title="Next cycle"]').click();
        assert(await phraseAfter.locator('.step-btn.active').count() >= 1,
            'A hit recorded during phrase cycle 2 should appear in phrase cycle 2.');

        await page.goto(`${BASE_URL}/?cache-bust=regression-after-phrase-record-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();

        // Clearing a later voice must keep its positional label (not reset to Voice 1).
        const clearLabelRow = page.locator('#groupingLanesContainer .grouping-lane-row').nth(2);
        await clearLabelRow.locator('.rail-toggle-btn').click();
        await clearLabelRow.locator('.compact-clear-btn').click();
        const clearLabelRowAfter = page.locator('#groupingLanesContainer .grouping-lane-row').nth(2);
        assert(await clearLabelRowAfter.locator('.voice-label').textContent() === 'Voice 3' &&
            await clearLabelRowAfter.locator('.voice-label').getAttribute('data-compact-label') === '3' &&
            await clearLabelRowAfter.locator('.compact-clear-btn').getAttribute('title') === 'Clear voice 3',
            'Clearing a later voice should preserve its positional Voice 3 label and controls.',
            {
                label: await clearLabelRowAfter.locator('.voice-label').textContent(),
                compact: await clearLabelRowAfter.locator('.voice-label').getAttribute('data-compact-label'),
                clearTitle: await clearLabelRowAfter.locator('.compact-clear-btn').getAttribute('title')
            });

        // Preserve feel: early/late offset is stored on the hit and survives share/restore.
        await page.locator('#stopBtn').click();
        const feelRow = page.locator('#groupingLanesContainer .grouping-lane-row').first();
        await feelRow.locator('.rail-toggle-btn').click();
        await feelRow.locator('.compact-clear-btn').click();
        await feelRow.locator('.rail-toggle-btn').click();
        await page.locator('.record-options summary').click();
        await page.selectOption('#recordTiming', 'feel');
        await page.locator('.record-options summary').click();
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() =>
            document.getElementById('recordBtn')?.getAttribute('aria-pressed') === 'true' &&
            document.getElementById('playBtn')?.textContent === 'Pause');
        await page.waitForTimeout(70);
        await page.keyboard.press('1');
        await page.waitForTimeout(60);
        await page.locator('#recordBtn').click();
        await page.waitForFunction(() => document.getElementById('recordBtn')?.getAttribute('aria-pressed') === 'false');
        const feelRowAfter = page.locator('#groupingLanesContainer .grouping-lane-row').first();
        const feelStep = feelRowAfter.locator('.step-btn.active').first();
        assert(await feelRowAfter.locator('.step-btn.active').count() === 1 &&
            await feelStep.evaluate(el => el.classList.contains('has-feel-offset')) &&
            (await feelStep.getAttribute('title') || '').startsWith('Human feel:'),
            'Preserve-feel recording should store a non-zero micro-timing offset on the snapped hit.',
            await feelStep.getAttribute('title'));
        const recordedFeelTitle = await feelStep.getAttribute('title');

        await openControls();
        await page.locator('#shareBtn').click();
        await page.waitForFunction(() => globalThis.__lastCopiedShareUrl?.includes('?s='));
        const feelShareUrl = await page.evaluate(() => globalThis.__lastCopiedShareUrl);
        await page.goto(feelShareUrl, { waitUntil: 'networkidle' });
        await waitForApp();
        const sharedFeelRow = page.locator('#groupingLanesContainer .grouping-lane-row').first();
        assert(await sharedFeelRow.locator('.step-btn.active').count() === 1 &&
            await sharedFeelRow.locator('.step-btn.has-feel-offset').count() === 1 &&
            await sharedFeelRow.locator('.step-btn.has-feel-offset').first().getAttribute('title') === recordedFeelTitle,
            'Shared and restored rhythms should preserve recorded micro-timing offsets.',
            { recordedFeelTitle });

        // Clearing cell detail or the whole voice must remove feel timing, even on an onset.
        await sharedFeelRow.locator('.rail-toggle-btn').click();
        await sharedFeelRow.locator('.pulse-detail-toggle-btn').click();
        const clearFeelCellBtn = sharedFeelRow.locator('.pulse-clear-detail-btn').filter({ hasText: /^Clear cell$/ });
        assert(await clearFeelCellBtn.isEnabled(),
            'Clear cell should be available when the cell only has a feel offset.');
        await clearFeelCellBtn.click();
        assert(await sharedFeelRow.locator('.step-btn.active').count() === 1 &&
            await sharedFeelRow.locator('.step-btn.has-feel-offset').count() === 0 &&
            !((await sharedFeelRow.locator('.step-btn').first().getAttribute('title')) || '').startsWith('Human feel:'),
            'Clear cell should keep the onset but reset its feel timing to the plain grid.');
        await sharedFeelRow.locator('.pulse-detail-toggle-btn').click();
        await sharedFeelRow.locator('.compact-clear-btn').click();
        assert(await sharedFeelRow.locator('.step-btn.active').count() === 0 &&
            await sharedFeelRow.locator('.step-btn.has-feel-offset').count() === 0,
            'Clear voice should remove all hits and feel offsets.');
        await sharedFeelRow.locator('.step-btn').first().click();
        assert(await sharedFeelRow.locator('.step-btn.active').count() === 1 &&
            await sharedFeelRow.locator('.step-btn.has-feel-offset').count() === 0 &&
            !((await sharedFeelRow.locator('.step-btn').first().getAttribute('title')) || '').startsWith('Human feel:'),
            'A beat re-enabled after Clear voice should play on the plain grid without old feel.');

        await page.goto(`${BASE_URL}/?cache-bust=regression-after-feel-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();

        // --- Voice row reordering (up/down arrows) ---
        const reorderRows = async () => page.evaluate(() => Array.from(
            document.querySelectorAll('#groupingLanesContainer .grouping-lane-row')
        ).map(row => ({
            id: row.dataset.groupingId,
            label: row.querySelector('.voice-label')?.textContent?.trim() ?? null,
            instrument: row.querySelector('.voice-instrument-select')?.value ?? null,
            grouping: row.querySelector('.grouping-count-select')?.value ?? null,
            active: Array.from(row.querySelectorAll('.voice-steps .step-btn'))
                .map((btn, i) => btn.classList.contains('active') ? i : null)
                .filter(i => i !== null),
            upDisabled: row.querySelector('.voice-reorder-up')?.disabled ?? null,
            downDisabled: row.querySelector('.voice-reorder-down')?.disabled ?? null
        })));
        const compactRows = rows => rows.map(({ label, instrument, grouping, active, upDisabled, downDisabled }) =>
            ({ label, instrument, grouping, active, upDisabled, downDisabled }));
        await setSelect('#groupingLanesContainer .grouping-lane-row:nth-child(2) .voice-instrument-select', 'snare');
        const reorderBefore = compactRows(await reorderRows());
        assert(same(reorderBefore.map(row => row.grouping), ['12', '6', '4']) &&
            same(reorderBefore.map(row => row.instrument), ['clap', 'snare', 'shaker']) &&
            reorderBefore[0].upDisabled && !reorderBefore[0].downDisabled &&
            reorderBefore[1].upDisabled === false && reorderBefore[1].downDisabled === false &&
            !reorderBefore[2].upDisabled && reorderBefore[2].downDisabled,
            'Initial voice rows should expose up/down arrow controls with boundary buttons disabled.', reorderBefore);
        await page.locator('#groupingLanesContainer .grouping-lane-row:nth-child(1) .voice-reorder-down').click();
        const reorderMoved = compactRows(await reorderRows());
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').first()
            .locator('.voice-audition-btn').getAttribute('aria-label') === 'Play Voice 1 instrument',
            'Audition labels should follow voice renumbering.');
        assert(same(reorderMoved.map(row => row.grouping), ['6', '12', '4']) &&
            same(reorderMoved.map(row => row.instrument), ['snare', 'clap', 'shaker']) &&
            same(reorderMoved.map(row => row.active), [[0, 1, 2, 3, 4, 5], [0], [0, 1, 2, 3]]) &&
            same(reorderMoved.map(row => row.label), ['Voice 1', 'Voice 2', 'Voice 3']) &&
            reorderMoved[0].upDisabled && !reorderMoved[0].downDisabled && reorderMoved[2].downDisabled &&
            await page.evaluate(() => document.activeElement?.classList.contains('voice-reorder-down') &&
                document.activeElement.closest('.grouping-lane-row')?.dataset.groupingId === '0'),
            'Moving a voice down should reorder only its row while preserving pattern, grouping, instrument, labels, and focus.', reorderMoved);
        await page.locator('#groupingLanesContainer .grouping-lane-row:nth-child(2) .voice-reorder-up').click();
        const reorderRestored = compactRows(await reorderRows());
        assert(same(reorderRestored.map(row => row.grouping), ['12', '6', '4']) &&
            same(reorderRestored.map(row => row.instrument), ['clap', 'snare', 'shaker']),
            'Moving a voice back up should restore row order without altering lane data.', reorderRestored);

        // Share/restore should preserve the visual row order.
        await page.locator('#groupingLanesContainer .grouping-lane-row:nth-child(3) .voice-reorder-up').click();
        const reorderedShareState = compactRows(await reorderRows());
        await openControls();
        await page.locator('#shareBtn').click();
        await page.waitForFunction(() => globalThis.__lastCopiedShareUrl?.includes('?s='));
        const reorderedShareUrl = await page.evaluate(() => globalThis.__lastCopiedShareUrl);
        await page.goto(reorderedShareUrl, { waitUntil: 'networkidle' });
        await waitForApp();
        const sharedOrder = compactRows(await reorderRows());
        assert(same(sharedOrder, reorderedShareState) &&
            same(sharedOrder.map(row => row.grouping), ['12', '4', '6']) &&
            same(sharedOrder.map(row => row.instrument), ['clap', 'shaker', 'snare']),
            'Shared and restored rhythms should keep the reordered voice rows and their data.', { reorderedShareState, sharedOrder });
        await page.locator('#resetBtn').click();
        await page.waitForFunction(() => Array.from(document.querySelectorAll('#groupingLanesContainer .grouping-count-select'))
            .map(select => select.value).join(',') === '12,6,4');
        assert(same(compactRows(await reorderRows()).map(row => row.instrument), ['clap', 'shaker', 'shaker']),
            'Reset Mixer should restore the default voice order and instruments.', await reorderRows());

        // --- Cell-detail editor scroll stability on short viewports ---
        // Rebuilding the lane/editor must not let the browser clamp page scroll
        // upward, hiding the controls the user just scrolled into view.
        const defaultViewport = page.viewportSize();
        await page.setViewportSize({ width: 1280, height: 600 });
        const scrollDetailRow = '#groupingLanesContainer .grouping-lane-row:nth-child(2)';
        await page.locator(`${scrollDetailRow} .rail-toggle-btn`).first().click();
        await setSelect(`${scrollDetailRow} .grouping-cycles-select`, 2);
        await page.locator(`${scrollDetailRow} .pulse-detail-toggle-btn`).click();
        await page.waitForSelector('.pulse-editor-panel');
        const scrollEditorToBottom = async () => {
            await page.evaluate(() => {
                const panel = document.querySelector('.pulse-editor-panel');
                if (!panel) return;
                const rect = panel.getBoundingClientRect();
                window.scrollBy(0, rect.bottom - innerHeight + 16);
            });
            await page.waitForTimeout(80);
        };
        const editorViewportState = async () => page.evaluate(() => {
            const panel = document.querySelector('.pulse-editor-panel');
            const rect = panel?.getBoundingClientRect();
            return {
                scrollY,
                division: panel?.dataset.division ?? null,
                cycle: panel?.dataset.cycle ?? null,
                panelTop: rect ? Math.round(rect.top) : null,
                panelBottom: rect ? Math.round(rect.bottom) : null,
                viewportHeight: innerHeight
            };
        });
        await scrollEditorToBottom();
        const beforeDivisionScroll = await editorViewportState();
        assert(beforeDivisionScroll.scrollY > 0 &&
            beforeDivisionScroll.panelBottom <= beforeDivisionScroll.viewportHeight,
            'The short-viewport test should scroll the full cell-detail editor into view.', beforeDivisionScroll);
        await page.locator(`${scrollDetailRow} .pulse-division-btn`).filter({ hasText: /^÷2$/ }).click();
        await page.waitForTimeout(120);
        const afterDivisionScroll = await editorViewportState();
        assert(afterDivisionScroll.division === '2' &&
            Math.abs(afterDivisionScroll.scrollY - beforeDivisionScroll.scrollY) <= 1 &&
            afterDivisionScroll.panelBottom <= afterDivisionScroll.viewportHeight,
            'Selecting a division should keep the scrolled cell-detail controls in view without jumping.', { beforeDivisionScroll, afterDivisionScroll });
        await page.locator(`${scrollDetailRow} .cycle-nav-btn[title="Next cycle"]`)
            .evaluate(button => button.click());
        await page.waitForTimeout(120);
        const afterCycleScroll = await editorViewportState();
        assert(afterCycleScroll.cycle === '1' &&
            Math.abs(afterCycleScroll.scrollY - beforeDivisionScroll.scrollY) <= 1 &&
            afterCycleScroll.panelBottom <= afterCycleScroll.viewportHeight,
            'Advancing to the next phrase cycle should keep the scrolled cell-detail controls in view.', { beforeDivisionScroll, afterCycleScroll });
        await page.locator('#resetBtn').click();
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.setViewportSize(defaultViewport);
        await page.waitForTimeout(100);

        const groupingRow = '#groupingLanesContainer .grouping-lane-row:nth-child(2)';
        const assertGroupNumbers = async (count, phase) => {
            const size = 12 / count;
            if (size === 1) {
                // Pulse-grid voices (groupSize 1) render a plain numbered grid.
                const labels = await page.locator(`${groupingRow} .voice-row[data-voice-index="0"] .step-btn`)
                    .evaluateAll(btns => btns.map(b => b.textContent.trim()));
                assert(same(labels, Array.from({ length: 12 }, (_, i) => String(i + 1))) &&
                    await page.locator(`${groupingRow} .step-btn.step-beat, ${groupingRow} .step-btn.step-bar`).count() === 0,
                    'Pulse-grid voices should render a plain numbered step grid without beat/bar accents.',
                    { count, phase, labels });
                return;
            }
            const actual = await page.locator(`${groupingRow} .voice-row[data-voice-index="0"] .grouping-underlay-cell`)
                .evaluateAll(cells => cells.map((cell, pulse) => ({
                    pulse, label: cell.textContent, start: cell.classList.contains('is-start')
                })));
            const expected = Array.from({ length: 12 }, (_, pulse) => ({
                pulse,
                label: pulse % size === phase ? String(Math.floor(pulse / size) + 1) : '',
                start: pulse % size === phase
            }));
            assert(same(actual, expected), 'Group numbers should follow their offset onsets without numbering other pulses.', { count, phase, actual });
            const accents = await page.locator(`${groupingRow} .grouping-underlay-cell`)
                .evaluateAll(cells => cells.filter(cell =>
                    cell.classList.contains('is-beat') || cell.classList.contains('is-bar')
                    || !['none', 'normal'].includes(getComputedStyle(cell, '::before').content)
                ).length);
            assert(accents === 0, 'Grouping pulse boxes should not show master beat/bar accents.', { count, phase, accents });
        };
        for (const count of [6, 4, 12, 1]) {
            await expandAllRails();
            await setSelect(`${groupingRow} .grouping-count-select`, count);
            const size = 12 / count;
            await assertGroupNumbers(count, 0);
            for (let phase = 1; phase <= size && size > 1; phase++) {
                await page.locator(`${groupingRow} .grouping-offset-next`).click();
                await assertGroupNumbers(count, phase % size);
            }
            if (size > 1) {
                await page.locator(`${groupingRow} .grouping-offset-prev`).click();
                await assertGroupNumbers(count, size - 1);
                await page.locator(`${groupingRow} .grouping-offset-next`).click();
            }
        }
        await setSelect(`${groupingRow} .grouping-count-select`, 6);
        await setSelect(`${groupingRow} .grouping-cycles-select`, 2);
        await page.locator(`${groupingRow} .cycle-nav-btn`).last().click();
        await assertGroupNumbers(6, 0);
        await setSelect(`${groupingRow} .grouping-cycles-select`, 1);
        await page.reload({ waitUntil: 'networkidle' });
        await waitForApp();

        // Cell detail is stored per phrase cycle: subdividing cells in cycle 1
        // must not leak that subdivision into cycle 2, and each cycle keeps its
        // own independent pattern.
        const cellDetailPhraseRow = '#groupingLanesContainer .grouping-lane-row:nth-child(3)';
        await page.locator(`${cellDetailPhraseRow} .voice-row:first-child .rail-toggle-btn`).click();
        await setSelect(`${cellDetailPhraseRow} .grouping-cycles-select`, 2);
        await page.locator(`${cellDetailPhraseRow} .pulse-detail-toggle-btn`).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-division-btn`).filter({ hasText: /^÷2$/ }).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-slot-btn[data-slot="1"]`).click();
        const cellDetailState = async (index) => page.locator(`${cellDetailPhraseRow} .voice-row:first-child .step-btn`).nth(index)
            .evaluate(btn => ({
                active: btn.classList.contains('active'),
                ticks: Array.from(btn.querySelectorAll('.pulse-subtick')).map(tick => tick.classList.contains('is-hit'))
            }));
        const cycleOneCell = await cellDetailState(0);
        assert(same(cycleOneCell, { active: true, ticks: [true, true] }),
            'Cycle 1 should keep its own subdivided cell pattern.', cycleOneCell);
        await page.locator(`${cellDetailPhraseRow} .cycle-nav-btn[title="Next cycle"]`).click();
        const cycleTwoCellBefore = await cellDetailState(0);
        const cycleTwoDivision = await page.locator(`${cellDetailPhraseRow} .pulse-division-btn.active`).textContent();
        const cycleTwoStripDivisions = await page.locator(`${cellDetailPhraseRow} .pulse-strip-btn.has-division`).count();
        assert(same(cycleTwoCellBefore, { active: false, ticks: [] }) &&
            cycleTwoDivision?.trim() === '÷1' && cycleTwoStripDivisions === 0,
            'Cycle 2 should start atomic instead of inheriting cycle 1 cell detail.',
            { cycleTwoCellBefore, cycleTwoDivision, cycleTwoStripDivisions });
        await page.locator(`${cellDetailPhraseRow} .pulse-strip-btn[data-pulse="1"]`).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-division-btn`).filter({ hasText: /^÷2$/ }).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-slot-btn[data-slot="1"]`).click();
        const cycleTwoSecondCell = await cellDetailState(1);
        await page.locator(`${cellDetailPhraseRow} .cycle-nav-btn[title="Previous cycle"]`).click();
        const cycleOneCellAgain = await cellDetailState(0);
        const cycleOneSecondCell = await cellDetailState(1);
        assert(same(cycleTwoSecondCell, { active: false, ticks: [false, true] }) &&
            same(cycleOneCellAgain, { active: true, ticks: [true, true] }) &&
            same(cycleOneSecondCell, { active: true, ticks: [] }),
            'Each phrase cycle should retain only its own subdivision detail after switching cycles.',
            { cycleTwoSecondCell, cycleOneCellAgain, cycleOneSecondCell });

        // Sub-hit nudge rotates extra slots around the fixed cell onset.
        const activeSubSlots = () => page.locator(`${cellDetailPhraseRow} .pulse-slot-btn.active`)
            .evaluateAll(btns => btns.map(btn => Number(btn.dataset.slot)).sort((a, b) => a - b));
        await page.locator(`${cellDetailPhraseRow} .pulse-strip-btn[data-pulse="2"]`).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-division-btn`).filter({ hasText: /^÷4$/ }).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-slot-btn[data-slot="1"]`).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-slot-btn[data-slot="2"]`).click();
        assert(same(await activeSubSlots(), [0, 1, 2]),
            'The ÷4 test cell should start with onset and sub-hits at slots 1 and 2.');
        const nudgeLater = page.locator(`${cellDetailPhraseRow} .pulse-nudge-later-btn`);
        const nudgeEarlier = page.locator(`${cellDetailPhraseRow} .pulse-nudge-earlier-btn`);
        assert(await nudgeLater.isEnabled() && await nudgeEarlier.isEnabled(),
            'Sub-hit nudge controls should enable for a divided cell with sub-hits.');
        await nudgeLater.click();
        assert(same(await activeSubSlots(), [1, 2, 3]),
            'Nudging a cell later should rotate onset+sub-hits across all ÷N slots.');
        await nudgeEarlier.click();
        assert(same(await activeSubSlots(), [0, 1, 2]),
            'Nudging a cell earlier should reverse the full-slot rotation.');

        // A ÷2 cell whose only hit is the first subdivision must still move.
        await page.locator(`${cellDetailPhraseRow} .pulse-strip-btn[data-pulse="3"]`).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-division-btn`).filter({ hasText: /^÷2$/ }).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-slot-btn[data-slot="0"]`).click();
        await page.locator(`${cellDetailPhraseRow} .pulse-slot-btn[data-slot="1"]`).click();
        assert(same(await activeSubSlots(), [1]),
            'The ÷2 test cell should have only its first subdivision selected.');
        await nudgeLater.click();
        assert(same(await activeSubSlots(), [0]),
            'Nudging a ÷2 cell later should move its sub-beat into the cell onset.');
        await nudgeEarlier.click();
        assert(same(await activeSubSlots(), [1]),
            'Nudging a ÷2 cell earlier should move it back to the subdivision.');

        // Nudge all rotates every divided cell across the whole phrase.
        const cellTicks = () => page.locator(`${cellDetailPhraseRow} .voice-row:first-child .step-btn`)
            .evaluateAll(btns => btns.map(btn => ({
                onset: btn.classList.contains('active'),
                ticks: Array.from(btn.querySelectorAll('.pulse-subtick')).map(t => t.classList.contains('is-hit'))
            })));
        const rotateTicksRight = (cells) => cells.map(cell => {
            if (!cell.ticks.length) return cell;
            const next = new Array(cell.ticks.length).fill(false);
            cell.ticks.forEach((on, i) => {
                if (on) next[(i + 1) % next.length] = true;
            });
            return { onset: next[0], ticks: next };
        });
        const cycleOneBeforeNudgeAll = await cellTicks();
        await page.locator(`${cellDetailPhraseRow} .cycle-nav-btn[title="Next cycle"]`).click();
        const cycleTwoBeforeNudgeAll = await cellTicks();
        await page.locator(`${cellDetailPhraseRow} .cycle-nav-btn[title="Previous cycle"]`).click();
        const nudgeAllLater = page.locator(`${cellDetailPhraseRow} .pulse-nudge-all-later-btn`);
        assert(await nudgeAllLater.isEnabled(), 'Nudge-all should enable when any cell has subdivided hits.');
        await nudgeAllLater.click();
        assert(same(await cellTicks(), rotateTicksRight(cycleOneBeforeNudgeAll)),
            'Nudge-all should rotate every divided cell in the visible phrase cycle.');
        await page.locator(`${cellDetailPhraseRow} .cycle-nav-btn[title="Next cycle"]`).click();
        assert(same(await cellTicks(), rotateTicksRight(cycleTwoBeforeNudgeAll)),
            'Nudge-all should rotate every divided cell in the other phrase cycle too.');
        await page.locator(`${cellDetailPhraseRow} .cycle-nav-btn[title="Previous cycle"]`).click();

        // Apply all groups ÷N is phrase-wide: it should reach every cell in every cycle.
        await page.locator(`${cellDetailPhraseRow} .pulse-division-btn`).filter({ hasText: /^÷2$/ }).click();
        const applyAllCellDivision = page.locator(`${cellDetailPhraseRow} .pulse-apply-all-btn`);
        assert((await applyAllCellDivision.getAttribute('title') || '').includes('across 2 cycles'),
            'Apply-all should describe its whole-phrase scope.');
        await applyAllCellDivision.click();
        const phraseCellCount = Number(await page.locator(`${cellDetailPhraseRow} .grouping-count-select`).inputValue());
        const applyAllState = {
            stripDivided: await page.locator(`${cellDetailPhraseRow} .pulse-strip-btn.has-division`).count(),
            stripTotal: await page.locator(`${cellDetailPhraseRow} .pulse-strip-btn`).count(),
            disabled: await page.locator(`${cellDetailPhraseRow} .pulse-apply-all-btn`).isDisabled(),
            label: await page.locator(`${cellDetailPhraseRow} .pulse-apply-all-btn`).textContent()
        };
        assert(applyAllState.stripDivided === phraseCellCount && applyAllState.stripTotal === phraseCellCount &&
            applyAllState.disabled,
            'Apply-all should divide every cell in the visible cycle.', { phraseCellCount, ...applyAllState });
        await page.locator(`${cellDetailPhraseRow} .cycle-nav-btn[title="Next cycle"]`).click();
        assert(await page.locator(`${cellDetailPhraseRow} .pulse-strip-btn.has-division`).count() === phraseCellCount,
            'Apply-all should also divide every cell in the other phrase cycle.');

        // Clear all cells is also phrase-wide.
        const clearAllCellsBtn = page.locator(`${cellDetailPhraseRow} .pulse-clear-detail-btn`).filter({ hasText: 'Clear all cells' });
        assert((await clearAllCellsBtn.getAttribute('title') || '').includes('across 2 cycles'),
            'Clear-all should describe its whole-phrase scope.');
        await clearAllCellsBtn.click();
        assert(await page.locator(`${cellDetailPhraseRow} .pulse-strip-btn.has-division`).count() === 0 &&
            await clearAllCellsBtn.isDisabled(),
            'Clear-all should clear cell subdivisions in the visible phrase cycle.');
        await page.locator(`${cellDetailPhraseRow} .cycle-nav-btn[title="Previous cycle"]`).click();
        assert(await page.locator(`${cellDetailPhraseRow} .pulse-strip-btn.has-division`).count() === 0,
            'Clear-all should also clear cell subdivisions in the other phrase cycle while keeping onsets.');
        await page.locator('#resetBtn').click();
        await waitForApp();
        assert(await page.locator(`${cellDetailPhraseRow} .grouping-cycles-select`).inputValue() === '1',
            'Resetting after cell-detail phrase checks should restore a one-cycle voice.', await page.locator(`${cellDetailPhraseRow} .grouping-cycles-select`).inputValue());

        assert(await page.locator('#masterBeatControls').isVisible() && await page.locator('.master-beat-grid .mb-quarter').count() === 4,
            'The Master Beat reference strip should remain visible with four 4/4 quarter beats.');

        await openControls();
        const initialTheme = await page.locator('#themeSelect').inputValue();
        const themes = await page.locator('#themeSelect option').evaluateAll(options => options.map(option => option.value));
        try {
            for (const theme of themes) {
                await page.selectOption('#themeSelect', theme, { force: true });
                await page.waitForTimeout(120);
                const synced = await page.evaluate(() => ({
                    theme: document.body.dataset.theme,
                    selected: document.querySelectorAll('#groupingLanesContainer .step-btn.active').length
                }));
                assert(synced.theme === theme && synced.selected > 0,
                    'Every theme should apply and leave selected voice steps readable.', { theme, synced });
            }
        } finally {
            await page.selectOption('#themeSelect', initialTheme, { force: true });
        }
        await page.locator('#stickyBarToggle').click();

        assert(initial.mixer.masterVolInLane, 'Master wheel volume fader should be colocated in the Master lane toolbar.', initial.mixer);
        assert(await page.locator('#meterAWheelGrid').count() === 0 && await page.locator('#meterBWheelGrid').count() === 0,
            'The Meter A/B wheel lanes should be gone — the pulse lives in the grouping lanes.');
        const initialBeatGeometry = await page.evaluate(() => {
            const rect = (sel) => {
                const el = document.querySelector(sel);
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
            };
            return {
                beat: rect('.master-beat-grid .voice-steps'),
                phrase: rect('#groupingLanesContainer .grouping-lane-row:nth-child(1) .voice-row .voice-steps'),
                subtitle: document.querySelector('#masterBeatControls .master-beat-sub')?.textContent?.trim() ?? null
            };
        });
        assert(
            same(initialBeatGeometry.beat, initialBeatGeometry.phrase),
            'The Master Beat pulse track should share the exact same horizontal span as the Master phrase track.',
            initialBeatGeometry
        );
        assert(
            initialBeatGeometry.subtitle === '4/4 reference · 4 equal beats of 3 pulses each',
            'For 6 against 4, the Master Beat subtitle should state the integer pulse spacing per beat.',
            initialBeatGeometry.subtitle
        );
        assert(initial.voiceLabels.master1 === 'Handclap' && initial.voiceLabels.A1 === 'Percussion Shaker' && initial.voiceLabels.B1 === 'Percussion Shaker', 'Voice rows should display their default mixer instruments.', initial.voiceLabels);
        assert(initial.help.title === 'Make two rhythms meet', 'Help modal should lead with the mixer mental model.', initial.help);
        assert(initial.help.quickStart.includes('Enable Audio') && initial.help.quickStart.includes('Pause') && initial.help.quickStart.includes('Play'),
            'Quick start should distinguish enabling audio from controlling playback.', initial.help.quickStart);
        assert(initial.help.quickStart.includes('Polyrhythm Visualization') && initial.help.quickStart.includes('gears, rings, orbit, clocks'),
            'Quick start should explain how to open and explore the visualizations.', initial.help.quickStart);
        assert(initial.help.detailsOpen === false && initial.help.detailsSummary === 'More about the mixer',
            'Detailed mixer help should be available in a collapsed section.', initial.help);
        assert(initial.help.details.includes('Grouping') && initial.help.details.includes('Phrase Length') && initial.help.details.includes('Save, share, and explore'),
            'Expanded help should explain the advanced mixer features.', initial.help.details);
        assert(initial.polyrhythmViewOpen === false, 'The polyrhythm visualization should start collapsed.', initial.polyrhythmViewOpen);
        assert(await page.locator('#resetBtn').textContent() === 'Reset Mixer', 'Reset button should clearly describe full mixer reset.');
        const bataOptions = await page.locator('#soundDriver option').evaluateAll(options => options
            .map(option => ({ value: option.value, label: option.textContent.trim() }))
            .filter(option => option.value.startsWith('bata_')));
        assert(same(bataOptions, [
            { value: 'bata_low', label: 'Batá Drum (Low)' },
            { value: 'bata_middle', label: 'Batá Drum (Middle)' },
            { value: 'bata_high', label: 'Batá Drum (High)' },
            { value: 'bata_low_press', label: 'Batá Press (Low)' },
            { value: 'bata_middle_press', label: 'Batá Press (Middle)' },
            { value: 'bata_high_slap', label: 'Batá Slap (High)' },
            { value: 'bata_low_slap', label: 'Batá Slap (Low)' },
            { value: 'bata_middle_slap', label: 'Batá Slap (Middle)' }
        ]), 'Mixer menus should expose all Batá sounds.', bataOptions);
        const congaOptions = await page.locator('#soundDriver option').evaluateAll(options => options
            .map(option => ({ value: option.value, label: option.textContent.trim() }))
            .filter(option => option.value.startsWith('conga_')));
        assert(same(congaOptions, [
            { value: 'conga_high', label: 'Conga (High)' },
            { value: 'conga_low', label: 'Conga (Low)' },
            { value: 'conga_middle', label: 'Conga (Middle)' },
            { value: 'conga_high_bass', label: 'Conga Bass (High)' },
            { value: 'conga_low_bass', label: 'Conga Bass (Low)' },
            { value: 'conga_middle_bass', label: 'Conga Bass (Middle)' },
            { value: 'conga_high_press', label: 'Conga Press (High)' },
            { value: 'conga_low_press', label: 'Conga Press (Low)' },
            { value: 'conga_middle_press', label: 'Conga Press (Middle)' },
            { value: 'conga_slap', label: 'Conga Slap' },
            { value: 'conga_high_slap', label: 'Conga Slap (High)' },
            { value: 'conga_low_slap', label: 'Conga Slap (Low)' },
            { value: 'conga_middle_slap', label: 'Conga Slap (Middle)' }
        ]), 'Mixer menus should expose the conga open tones, press strokes, and slaps.', congaOptions);
        const expandedPercussionOptions = await page.locator('#soundDriver option').evaluateAll(options => options
            .map(option => ({ value: option.value, label: option.textContent.trim() }))
            .filter(option => ['cabasa_shekere', 'gankogui_low', 'gankogui_high', 'guiro', 'talking_drum', 'temple_block', 'triangle', 'udu'].includes(option.value)));
        assert(same(expandedPercussionOptions, [
            { value: 'cabasa_shekere', label: 'Cabasa / Shekere' },
            { value: 'gankogui_low', label: 'Gankogui Bell (Low)' },
            { value: 'gankogui_high', label: 'Gankogui Bell (High)' },
            { value: 'guiro', label: 'Guiro Scraper' },
            { value: 'talking_drum', label: 'Talking Drum' },
            { value: 'temple_block', label: 'Temple Block' },
            { value: 'triangle', label: 'Triangle' },
            { value: 'udu', label: 'Udu Clay Pot' }
        ]), 'Mixer menus should expose the expanded percussion palette.', expandedPercussionOptions);

        // --- Higher meter values rebuild correctly ---
        const groupingFrameSnapshot = () => page.evaluate(() => ({
            meterA: document.querySelector('#rhythmA')?.value ?? null,
            meterB: document.querySelector('#rhythmB')?.value ?? null,
            masterSteps: document.querySelectorAll('#groupingLanesContainer .grouping-lane-row:nth-child(1) .step-btn').length,
            groupingValues: Array.from(document.querySelectorAll('#groupingLanesContainer .grouping-count-select')).map(s => s.value),
            groupingBoxes: Array.from(document.querySelectorAll('#groupingLanesContainer .grouping-lane-row')).map(r => r.querySelectorAll('.sequencer-container > .voice-row:nth-child(1) .step-btn').length)
        }));

        await setSelect('#rhythmA', 12);
        await setSelect('#rhythmB', 18);
        const twelveAgainstEighteen = await groupingFrameSnapshot();
        assert(same(twelveAgainstEighteen, {
            meterA: '12', meterB: '18', masterSteps: 36,
            groupingValues: ['36', '12', '18'], groupingBoxes: [36, 12, 18]
        }), '12 against 18 should be accepted and show the pulse-grid, 12- and 18-group voices.', twelveAgainstEighteen);

        await setSelect('#rhythmA', 17);
        await setSelect('#rhythmB', 18);
        const seventeenAgainstEighteen = await groupingFrameSnapshot();
        assert(same(seventeenAgainstEighteen, {
            meterA: '17', meterB: '18', masterSteps: 306,
            groupingValues: ['306', '17', '18'], groupingBoxes: [306, 17, 18]
        }), 'Higher 18-based meter pairs should also rebuild beyond the old 240-step limit.', seventeenAgainstEighteen);

        // --- 24 against 18 (the 72-pulse frame) ---
        await setSelect('#rhythmA', 24);
        await setSelect('#rhythmB', 18);
        const twentyFourAgainstEighteen = await groupingFrameSnapshot();
        assert(same(twentyFourAgainstEighteen, {
            meterA: '24', meterB: '18', masterSteps: 72,
            groupingValues: ['72', '24', '18'], groupingBoxes: [72, 24, 18]
        }), '24 against 18 should build the 72-pulse frame with pulse-grid, 24- and 18-group voices.', twentyFourAgainstEighteen);

        await setSelect('#rhythmA', 3);
        await setSelect('#rhythmB', 5);
        const fractionalBeatSubtitle = await page.locator('#masterBeatControls .master-beat-sub').textContent();
        assert(
            fractionalBeatSubtitle?.trim() === '4/4 reference · 4 equal beats across 15 pulses (3.75 pulses per beat)',
            'For 3 against 5, the Master Beat subtitle should explain the fractional beat spacing over the LCM pulse grid.',
            fractionalBeatSubtitle
        );

        await setSelect('#rhythmA', 24);
        await setSelect('#rhythmB', 18);

        // The share/restore clamp must accept 24 rather than silently downgrading it.
        await page.evaluate(() => { globalThis.CompressionStream = undefined; });
        await openControls();
        await page.locator('#shareBtn').click();
        await page.waitForFunction(() => globalThis.__lastCopiedShareUrl && globalThis.__lastCopiedShareUrl.includes('?s='));
        const twentyFourShareUrl = await page.evaluate(() => globalThis.__lastCopiedShareUrl);
        await page.goto(twentyFourShareUrl, { waitUntil: 'networkidle' });
        await waitForApp();
        const restoredMeters = await page.evaluate(() => ({ A: document.querySelector('#rhythmA')?.value ?? null, B: document.querySelector('#rhythmB')?.value ?? null }));
        assert(same(restoredMeters, { A: '24', B: '18' }), 'A shared 24-against-18 rhythm should restore as 24 against 18.', restoredMeters);

        // Grouping selectors are per-lane (changing one must not touch the others)
        // and include a single-group option.
        const groupingPerLane = await page.evaluate(() => {
            const selects = Array.from(document.querySelectorAll('#groupingLanesContainer .grouping-count-select'));
            const options = Array.from(selects[0].options).map(o => o.value);
            selects[1].value = '12';
            selects[1].dispatchEvent(new Event('change', { bubbles: true }));
            const after = Array.from(document.querySelectorAll('#groupingLanesContainer .grouping-count-select')).map(s => s.value);
            return { options, after };
        });
        assert(groupingPerLane.options.includes('1'), 'Grouping dropdown should offer a single group (1).', groupingPerLane.options);
        assert(same(groupingPerLane.after, ['72', '12', '18']), 'Changing one voice grouping should not affect the others.', groupingPerLane);

        // --- Grouping lifecycle: any lane can be deleted; the meter re-asserts it ---
        // Delete both linked lanes (the grouping list can go empty), then pick a
        // new meter: the linked A/B lanes must reappear, pre-tapped with the pulse.
        // Lane remove controls now live in the collapsible rail; expand before each
        // remove because rebuilding a lane re-collapses its rail.
        const expandGroupingRails = async () => {
            await page.locator('#groupingLanesContainer .rail-toggle-btn[aria-expanded="false"]').evaluateAll(els => els.forEach(e => e.click()));
            await page.waitForTimeout(80);
        };
        await expandGroupingRails();
        await page.locator('#groupingLanesContainer .grouping-lane-row:nth-child(3) .compact-delete-btn').click();
        await expandGroupingRails();
        await page.locator('#groupingLanesContainer .grouping-lane-row:nth-child(2) .compact-delete-btn').click();
        await expandGroupingRails();
        await page.locator('#groupingLanesContainer .grouping-lane-row:nth-child(1) .compact-delete-btn').click();
        const emptyState = await page.evaluate(() => ({
            lanes: document.querySelectorAll('#groupingLanesContainer .grouping-lane-row').length,
            hint: document.querySelector('.grouping-empty-hint')?.textContent ?? null
        }));
        assert(emptyState.lanes === 0 && !!emptyState.hint, 'Deleting all voices should show the empty-state hint.', emptyState);
        await setSelect('#rhythmA', 5);
        const reasserted = await groupingFrameSnapshot();
        assert(same(reasserted.groupingValues, ['90', '5', '18']), 'Picking a new meter should recreate the pulse-grid, A and B voices.', reasserted);
        const reassertedActive = await snapshot();
        assert(same(reassertedActive.active.A1, [0, 1, 2, 3, 4]), 'The recreated Meter A voice should be pre-tapped with the 5-pulse.', reassertedActive.active);
        // New voices inherit the active voice's grouping/offset, but start at 1 phrase cycle.
        await expandGroupingRails();
        await setSelect('#groupingLanesContainer .grouping-lane-row:nth-child(2) .grouping-cycles-select', 2);
        await page.locator('#groupingLanesContainer .grouping-lane-row:nth-child(2) .step-btn').first().click();
        await page.locator('#groupingLanesContainer .add-voice-btn').click();
        const addedValues = (await groupingFrameSnapshot()).groupingValues;
        assert(same(addedValues, ['90', '5', '18', '5']), 'Adding a voice should inherit the active voice grouping.', addedValues);
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').last().locator('.grouping-cycles-select').inputValue() === '1',
            'A new voice should start with Phrase Length 1 instead of inheriting the active voice phrase length.');

        // Restore the 12×18 frame the following reset assertion expects.
        await setSelect('#rhythmA', 12);

        await page.locator('#resetBtn').click();
        await page.waitForFunction(() => document.querySelector('#rhythmA')?.value === '6' && document.querySelector('#rhythmB')?.value === '4');
        assert(
            await page.locator('.polyrhythm-description-title').textContent() === '6 against 4 Polyrhythm',
            'Reset Mixer should restore the meter explanation to the starting ratio.'
        );

        // --- Button highlight advancement ---
        // Enable audio so the animation and scheduler both run, then verify
        // step highlighting advances over time.
        await page.locator('#audioBtn').click();
        await page.waitForTimeout(2500);

        const snapshotHighlight = async () => page.evaluate(() => {
            const currentClassCount = (gridSelector) => document.querySelectorAll(`${gridSelector} .step-btn.current`).length;
            const currentBtnIndex = (gridSelector) => {
                const buttons = document.querySelectorAll(`${gridSelector} .step-btn`);
                return Array.from(buttons).findIndex(btn => btn.classList.contains('current'));
            };
            const groupingIdx = (lane) => currentBtnIndex(`#groupingLanesContainer .grouping-lane-row:nth-child(${lane}) .sequencer-container > .voice-row:nth-child(1)`);
            const pulseGrid = '#groupingLanesContainer .grouping-lane-row:nth-child(1)';
            return {
                masterCt: currentClassCount(pulseGrid),
                groupingCt: currentClassCount('#groupingLanesContainer'),
                masterIdx: currentBtnIndex(pulseGrid),
                grouping0Idx: groupingIdx(1),
                grouping1Idx: groupingIdx(2)
            };
        });

        const hl1 = await snapshotHighlight();

        assert(hl1.masterCt >= 1, 'At least one pulse-grid voice step should be highlighted');
        assert(hl1.groupingCt >= 2, 'Grouping lanes should highlight a current step.', hl1);
        assert(hl1.grouping0Idx >= 0 && hl1.grouping1Idx >= 0, 'Every grouping lane should highlight its current group.', hl1);

        // Wait more and verify the highlighted step has advanced
        await page.waitForTimeout(2000);
        const hl2 = await snapshotHighlight();

        assert(hl2.masterIdx !== hl1.masterIdx,
            'Pulse-grid voice highlight should advance over time',
            { before: hl1, after: hl2 });
        assert(hl2.grouping0Idx !== hl1.grouping0Idx,
            'Grouping lane highlight should advance over time',
            { before: hl1, after: hl2 });

        // --- Voice lane removal and re-add preserves instrument selectors ---
        await page.locator('#groupingLanesContainer > .add-voice-btn').click();
        await page.locator('#groupingLanesContainer > .add-voice-btn').click();
        await page.waitForTimeout(250);
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 5,
            'Adding voices should append voice lanes.');
        await page.locator('#groupingLanesContainer .grouping-lane-row:nth-child(4) .compact-delete-btn').click();
        await page.waitForTimeout(250);
        await page.locator('#groupingLanesContainer > .add-voice-btn').click();
        await page.waitForTimeout(250);
        const voiceSelects = await page.locator('#groupingLanesContainer .grouping-lane-row .voice-instrument-select').evaluateAll(selects =>
            selects.map(s => ({ id: s.id, options: s.options.length }))
        );
        assert(voiceSelects.every(s => s.options > 0),
            'All voice instrument selects should have options after remove/re-add', voiceSelects);
        const volIds = await page.locator('#groupingLanesContainer .voice-row input.volume-fader').evaluateAll(els =>
            els.map(e => e.id)
        );
        const uniqueVol = new Set(volIds);
        assert(volIds.length === uniqueVol.size,
            'Voice volume-fader IDs must be unique after remove/re-add',
            { ids: volIds, duplicates: volIds.filter((id, i) => volIds.indexOf(id) !== i) });

        // Reset voices back to 1 by reloading — removes clutter for subsequent tests
        await page.locator('#resetBtn').click();
        await page.waitForTimeout(300);

        // --- Solo button toggling on fixed and voice channels ---
        // Voice solo/mute rail controls keep a stable full-word label ("Solo")
        // and show state via styling; non-compact controls still swap to "Soloed".
        const isSoloOff = (t) => t === 'Solo';
        const isSoloOn = (t) => t === 'Soloed' || t === 'Solo';
        async function testSolo(id) {
            const btn = page.locator(`#${id}`);
            const textBefore = await btn.textContent();
            assert(isSoloOff(textBefore), `Solo button ${id} should start off`, textBefore);
            await btn.click();
            await page.waitForTimeout(100);
            const textAfter = await btn.textContent();
            assert(isSoloOn(textAfter), `Solo button ${id} should toggle to on`, textAfter);
            const hasClass = await btn.evaluate(el => el.classList.contains('soloed'));
            assert(hasClass, `${id} should have 'soloed' class when active`);
            await btn.click();
            await page.waitForTimeout(100);
            const textFinal = await btn.textContent();
            assert(isSoloOff(textFinal), `Solo button ${id} should toggle back off`, textFinal);
        }

        // Voices now default to collapsed (per the rail-controls UI change). Expand
        // every collapsed voice rail so per-voice controls (Solo/Mute/Clear/Nudge)
        // are reachable in this regression run.
        async function expandAllRails() {
            await page.locator('.rail-toggle-btn[aria-expanded="false"]').evaluateAll(els => els.forEach(e => e.click()));
            await page.waitForTimeout(80);
        }

        // The Master lane intentionally has no lane-level Solo button (its
        // per-voice Solo already covers it); assert it's absent so it isn't
        // accidentally re-added.
        const masterSoloCount = await page.locator('#soloDriver').count();
        assert(masterSoloCount === 1, 'Master beat should have a colocated Solo button in the beat-scheme controls', `found ${masterSoloCount}`);
        // Pulse-section rail now defaults to collapsed; expand it so the colocated
        // Solo/Mute controls are reachable.
        await expandAllRails();
        await testSolo('soloDriver');
        // Voice channel: test solo on the pulse-grid voice, then reset.
        await expandAllRails();
        await testSolo('solo_grouping_0_0');
        await page.locator('#resetBtn').click();
        await page.waitForTimeout(300);

        const maxRecordedGain = async () => page.evaluate(() => Math.max(...globalThis.__audioParamValues, 0));
        const clearRecordedGains = async () => page.evaluate(() => { globalThis.__audioParamValues = []; });

        await setRange('#masterVolumeSlider', 100);
        await page.waitForTimeout(200);
        await clearRecordedGains();
        await page.waitForTimeout(1500);
        const highMasterVolumeGain = await maxRecordedGain();

        await setRange('#masterVolumeSlider', 5);
        await page.waitForTimeout(200);
        await clearRecordedGains();
        await page.waitForTimeout(1500);
        const lowMasterVolumeGain = await maxRecordedGain();

        assert(highMasterVolumeGain > 0.05, 'High Master Volume should produce audible gain automation.', { highMasterVolumeGain, lowMasterVolumeGain });
        assert(lowMasterVolumeGain < highMasterVolumeGain * 0.25, 'Master Volume changes while audio is running should affect newly scheduled hits.', { highMasterVolumeGain, lowMasterVolumeGain });

        // --- Reset restores the default pulse-grid + A/B voices ---
        // Legacy index 1 maps to the A voice row (row 2 after the pulse-grid row).
        const glGrid = (lane) => `#groupingLanesContainer .grouping-lane-row:nth-child(${lane + 1}) .sequencer-container`;
        const glRow = (lane) => `#groupingLanesContainer .grouping-lane-row:nth-child(${lane + 1})`;
        const pulseGrid = () => '#groupingLanesContainer .grouping-lane-row:nth-child(1)';

        const applyGroupingEdits = async () => {
            await setSelect('#rhythmA', 5);
            await setSelect('#rhythmB', 7);
            // Meter changes rebuild lanes and re-collapse their rails, so expand
            // before touching rail-scoped grouping controls.
            await expandAllRails();
            await setSelect(`${glRow(1)} .grouping-cycles-select`, 2);
            await setRange('#tempoSlider', 118);
            await setRange('#masterVolumeSlider', 72);
            await setSelect('#soundDriver', 'cowbell');
            await setSelect(`${pulseGrid()} .voice-instrument-select`, 'snare');
            // Add a new voice lane; it inherits the active pulse-grid grouping.
            await page.locator(`${pulseGrid()} .grouping-count-select`).focus();
            await page.locator('#groupingLanesContainer .add-voice-btn').click();
            await expandAllRails();
            await setSelect(`${glRow(3)} .grouping-count-select`, 5);
            await setSelect(`${glRow(3)} .voice-instrument-select`, 'claves');
            await setSelect(`${glRow(1)} .voice-instrument-select`, 'woodblock');
            await setSelect(`${glRow(2)} .voice-instrument-select`, 'cowbell');
            // Solo the A voice (row 2).
            await expandAllRails();
            await page.locator(`${glRow(1)} .solo-btn`).click();
            // Shift the A voice start by one pulse (frame 5×7 → 7 slices).
            await page.locator(`${glRow(1)} .grouping-offset-next`).click();

            await clickStep(pulseGrid(), 1, 3);
            await clickStep(pulseGrid(), 1, 8);
            await clickStep(glGrid(1), 1, 4);
            await clickStep(glGrid(1), 1, 2);
            await clickStep(glGrid(2), 1, 5);
            await clickStep(glGrid(2), 1, 2);
            await clickStep(glGrid(3), 1, 3);
            await clickStep(glGrid(3), 1, 4);

            await expandAllRails();
            await page.locator(`${glRow(3)} .voice-nudge-btn[title="Shift Voice 4 right"]`).click();
            await page.locator(`${glRow(1)} .sequencer-container > .voice-row:nth-child(1) .voice-nudge-btn[title="Shift Voice 2 right"]`).click();
            await page.locator(`${glRow(2)} .sequencer-container > .voice-row:nth-child(1) .voice-nudge-btn[title="Shift Voice 3 left"]`).click();
        };

        await applyGroupingEdits();

        const liveInstrumentLabels = await snapshot();
        assert(liveInstrumentLabels.voiceLabels.master1 === 'Snare Drum' && liveInstrumentLabels.voiceLabels.master2 === 'Claves' && liveInstrumentLabels.voiceLabels.A1 === 'Woodblock Clack', 'Voice row instrument labels should update when mixer selections change.', liveInstrumentLabels.voiceLabels);

        const expectedCurrent = await snapshot();

        await page.locator('#polyrhythmView > summary').click();
        assert(await page.locator('#polyrhythmView').evaluate(el => el.open), 'The visualization should open from its summary control.');
        await page.locator('#resetBtn').click();
        await page.waitForFunction(() => document.querySelectorAll('#groupingLanesContainer .grouping-lane-row').length === 3);
        assert(same(await snapshot(), initial), 'Reset Mixer should restore the startup state after meter, voice, pattern, nudge, and mixer edits.', { expected: initial, actual: await snapshot() });

        await applyGroupingEdits();

        const testName = `Regression Save ${Date.now()}`;

        await openControls();
        await page.locator('#saveRhythmBtn').click();
        await page.locator('#saveRhythmNameInput').fill(testName);
        await page.locator('#confirmSaveRhythmBtn').click();
        await page.waitForFunction(() => JSON.parse(localStorage.getItem('alans-polyrhythm-mixer-saved-rhythms') || '[]').some(item => String(item.name || '').startsWith('Regression Save ')));

        const savedPayload = await page.evaluate(({ key, name }) => JSON.parse(localStorage.getItem(key)).find(item => item.name === name)?.payload, { key: SAVED_RHYTHMS_KEY, name: testName });
        assert(savedPayload?.v === 12, 'Saved rhythm should use the current payload version.', savedPayload);
        assert(savedPayload?.m?.masterVolume === 72, 'Saved rhythm should include Master Volume.', savedPayload?.m);
        assert(savedPayload?.p?.gl?.[1]?.v?.[0]?.o === 1, 'Saved rhythm should include the second grouping lane\'s solo state.', savedPayload?.p?.gl?.[1]);
        assert(savedPayload?.p?.gl?.[1]?.ph === 1, 'Saved rhythm should include the A voice\'s pulse offset.', savedPayload?.p?.gl?.[1]);
        assert(!!(savedPayload?.p?.gl?.some(l => l.v?.some(v => v.n))), 'Saved rhythm should include nudge offsets.', savedPayload?.p);

        await page.goto(`${BASE_URL}/?cache-bust=save-fresh-load-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();
        await openControls();
        await page.locator('#loadRhythmBtn').click();
        await page.locator('.saved-rhythm-item', { hasText: testName }).locator('.saved-rhythm-load-btn').click();
        await page.waitForFunction(() => document.querySelector('#savedRhythmsModal')?.classList.contains('hidden'));
        assert(same(await snapshot(), expectedCurrent), 'Fresh-page saved rhythm load should restore the current state.', { expected: expectedCurrent, actual: await snapshot() });

        await page.evaluate(() => { globalThis.CompressionStream = undefined; });
        await openControls();
        await page.locator('#shareBtn').click();
        await page.waitForFunction(() => globalThis.__lastCopiedShareUrl && globalThis.__lastCopiedShareUrl.includes('?s='));
        const currentShareUrl = await page.evaluate(() => globalThis.__lastCopiedShareUrl);
        assert(
            !new URL(currentShareUrl).searchParams.get('s').startsWith('z:'),
            'Share links should fall back to uncompressed encoding without Compression Streams.'
        );
        await page.goto(currentShareUrl, { waitUntil: 'networkidle' });
        await waitForApp();
        assert(same(await snapshot(), expectedCurrent), 'Current share URL should restore the current state.', { expected: expectedCurrent, actual: await snapshot() });

        // Editing a later phrase cycle must update that cycle's absolute step,
        // not the same displayed step in cycle one.
        await expandAllRails();
        const groupingCycleRow = page.locator(glRow(1));
        const groupingNextCycle = groupingCycleRow.locator('.cycle-nav-btn[title="Next cycle"]');
        const groupingPreviousCycle = groupingCycleRow.locator('.cycle-nav-btn[title="Previous cycle"]');
        await groupingNextCycle.click();
        await clickStep(glGrid(1), 1, 4);
        await groupingPreviousCycle.click();
        await groupingNextCycle.click();
        assert(
            await page.locator(`${glGrid(1)} > .voice-row:nth-child(1) .step-btn`).nth(4).getAttribute('aria-pressed') === 'true',
            'A step selected in a later phrase cycle should remain selected after navigating away and back.'
        );

        const legacySaveName = `Legacy Save ${Date.now()}`;
        await page.evaluate(({ key, originalRaw, legacyName, payload }) => {
            const rhythms = originalRaw ? JSON.parse(originalRaw) : [];
            rhythms.unshift({ id: 'legacy-regression-save', name: legacyName, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), payload });
            localStorage.setItem(key, JSON.stringify(rhythms));
        }, { key: SAVED_RHYTHMS_KEY, originalRaw: baselineSavedRaw, legacyName: legacySaveName, payload: legacyPayload });

        await page.goto(`${BASE_URL}/?cache-bust=legacy-save-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();
        await openControls();
        await page.locator('#loadRhythmBtn').click();
        await page.locator('.saved-rhythm-item', { hasText: legacySaveName }).locator('.saved-rhythm-load-btn').click();
        await page.waitForFunction(() => document.querySelector('#savedRhythmsModal')?.classList.contains('hidden'));
        const legacySaved = await snapshot();
        assert(legacySaved.meters.A === '3' && legacySaved.meters.B === '4' && legacySaved.meters.tempo === '96', 'Legacy saved payload should migrate meter settings.', legacySaved);
        assert(same(legacySaved.active.master1, [0]), 'Legacy saved payload should migrate the master pattern.', legacySaved.active);
        assert(same(legacySaved.grouping.map(g => g.active),
            [[0], [0, 2], [0, 1, 2], [0, 3], [0, 1, 2, 3]]),
            'Legacy phrase and wheel patterns should split into one voice lane each.',
            legacySaved.grouping);
        assert(
            same(legacySaved.grouping.slice(1).map(g => g.instrument),
                ['woodblock', 'rimshot', 'cowbell', 'claves']),
            'Legacy phrase and wheel voices should keep their independent instruments.',
            legacySaved.grouping.map(g => g.instrument)
        );

        await page.goto(legacyShareUrl, { waitUntil: 'networkidle' });
        await waitForApp();
        const legacyShared = await snapshot();
        assert(legacyShared.meters.A === '3' && legacyShared.meters.B === '4' && legacyShared.meters.tempo === '96', 'Legacy share URL should migrate meter settings.', legacyShared);
        assert(
            same(legacyShared.grouping.map(g => g.active),
                [[0], [0, 2], [0, 1, 2], [0, 3], [0, 1, 2, 3]]),
            'Legacy share URL should preserve phrase and wheel patterns as separate voice lanes.',
            legacyShared.grouping
        );

        // --- Pulse-grid phrase cycle count round-trips through share ---
        await expandAllRails();
        await setSelect('#groupingLanesContainer .grouping-lane-row:nth-child(1) .grouping-cycles-select', 7);
        const masterBeatBandsAt7 = await page.evaluate(() => document.querySelectorAll('.master-beat-grid .mb-quarter').length);
        assert(masterBeatBandsAt7 === 4, 'The Master Beat should always render exactly 4 quarter beats, regardless of the voice phrase cycle count.', { masterBeatBandsAt7 });

        await page.evaluate(() => { globalThis.CompressionStream = undefined; });
        await openControls();
        await page.locator('#shareBtn').click();
        await page.waitForFunction(() => globalThis.__lastCopiedShareUrl && globalThis.__lastCopiedShareUrl.includes('?s='));
        const sevenCycleShareUrl = await page.evaluate(() => globalThis.__lastCopiedShareUrl);
        await page.goto(sevenCycleShareUrl, { waitUntil: 'networkidle' });
        await waitForApp();
        assert(
            (await snapshot()).meters.masterPhrase === '7',
            'A shared rhythm with 7 pulse-grid phrase cycles should rehydrate with 7 cycles, not clamp to a lower count.',
            await snapshot()
        );

        // --- Pinned phrase lanes loop their playhead highlight continuously ---
        // Regression: the pinned highlight only lit while the master playhead
        // happened to sweep through the pinned cycle, going dark for the rest
        // of the phrase. It must wrap the global step index modulo the cycle
        // length so it loops the pinned cycle like the audio gate does.
        await page.locator('#audioBtn').click();
        await expandAllRails();
        await setSelect(`${glRow(1)} .grouping-cycles-select`, 2);
        const groupingPinRow = page.locator(glRow(1));
        await groupingPinRow.locator('.cycle-nav-btn[title="Next cycle"]').click(); // pins + shows cycle 2
        await page.waitForTimeout(400);
        const pinnedSamples = [];
        for (let i = 0; i < 8; i++) {
            pinnedSamples.push(await page.evaluate((sel) => {
                const btns = document.querySelectorAll(sel);
                return Array.from(btns).findIndex(b => b.classList.contains('current'));
            }, `${glGrid(1)} > .voice-row:nth-child(1) .step-btn`));
            await page.waitForTimeout(450);
        }
        assert(pinnedSamples.every(idx => idx >= 0), 'A pinned phrase lane should keep its playhead highlight lit at every sample, not only while the master playhead sweeps the pinned cycle.', pinnedSamples);
        assert(new Set(pinnedSamples).size > 1, 'A pinned phrase lane highlight should advance through the pinned cycle over time.', pinnedSamples);

        // --- Grouping playhead aligns to the underlying pulse cell ---
        // Regression: the playhead column was positioned as a fraction of the
        // container width, so the grid's column gap and (at narrow widths) its
        // horizontal overflow made it drift progressively left of the pulse
        // boxes it marks. It must be measured against the rendered cell.
        const playheadAlign = await page.evaluate((sel) => {
            const grid = document.querySelector(sel);
            const underlay = grid && grid.previousElementSibling;
            const playhead = grid && grid.querySelector('.lane-playhead');
            if (!underlay || !playhead || playhead.style.opacity === '0') return null;
            const pr = playhead.getBoundingClientRect();
            const cells = [...underlay.children].map(c => c.getBoundingClientRect());
            let best = 0;
            cells.forEach((r, i) => { if (Math.abs(r.left - pr.left) < Math.abs(cells[best].left - pr.left)) best = i; });
            return {
                leftErr: Number(Math.abs(cells[best].left - pr.left).toFixed(3)),
                widthErr: Number(Math.abs(cells[best].width - pr.width).toFixed(3)),
            };
        }, `${glRow(1)} .grouping-overlay-grid`);
        assert(
            playheadAlign && playheadAlign.leftErr < 0.5 && playheadAlign.widthErr < 0.5,
            'The grouping-lane playhead should sit exactly on the pulse cell it marks, not drift from column gap or grid overflow.',
            playheadAlign
        );

        // --- Main-thread stall recovery ---
        // A long stall (GC, layout) makes the audio-clock-derived angle jump.
        // The visual catch-up must bound itself and recover on the next frame
        // rather than replaying hundreds of steps or wedging.
        await page.evaluate(() => { const start = Date.now(); while (Date.now() - start < 300) {} });
        await page.waitForTimeout(600);
        const recoveredHighlight = await page.evaluate(() => {
            const btns = document.querySelectorAll('#groupingLanesContainer .grouping-lane-row:nth-child(1) .step-btn');
            return {
                found: Array.from(btns).some(b => b.classList.contains('current')),
                buttons: btns.length,
                current: Array.from(btns).findIndex(b => b.classList.contains('current')),
                active: Array.from(btns).findIndex(b => b.classList.contains('active')),
                audio: document.querySelector('#audioBtn')?.textContent?.trim()
            };
        });
        assert(recoveredHighlight.found, 'After a main-thread stall, the step highlight should recover on the next frame.', recoveredHighlight);

        // --- Visualization mode switcher ---
        // --- Visualization mode switcher (nine views) ---
        if (!(await page.locator('#polyrhythmView').evaluate(el => el.open))) {
            await page.locator('#polyrhythmView > summary').click();
        }
        const vizModes = ['gears', 'rings', 'orbit', 'clock', 'phase', 'phase3d', 'align', 'voice', 'shapes'];
        for (const mode of vizModes) {
            await page.locator(`#vizMode${mode[0].toUpperCase()}${mode.slice(1)}`).click();
            for (const m of vizModes) {
                const expected = m === mode ? 'true' : 'false';
                const actual = await page.locator(`#vizMode${m[0].toUpperCase()}${m.slice(1)}`).getAttribute('aria-pressed');
                assert(actual === expected, `Visualization mode "${mode}" should be active and "${m}" inactive.`, { mode, m, actual });
            }
        }
        await page.locator('#vizModeGears').click();
        assert(
            await page.locator('#vizModeGears').getAttribute('aria-pressed') === 'true',
            'Switching back to gears should restore the default view.'
        );

        // --- Dense meters wrap instead of scrolling horizontally ---
        // 6 against 7 = 42 pulses, wider than the lane at the test viewport.
        // The grids must flow onto extra rows (auto-fit) rather than overflow
        // and scroll, and the grouping pulse underlay must wrap with them.
        await setSelect('#rhythmA', 6);
        await setSelect('#rhythmB', 7);
        await page.waitForTimeout(200);
        const denseWrap = await page.evaluate(() => {
            const rowsOf = (sel) => {
                const el = document.querySelector(sel);
                if (!el) return null;
                const cells = [...el.children].filter(c => !c.classList.contains('lane-playhead'));
                if (!cells.length) return null;
                return {
                    rows: new Set(cells.map(c => c.offsetTop)).size,
                    overflow: el.scrollWidth - el.clientWidth,
                    count: cells.length,
                };
            };
            // Each grouping box must contain exactly its group's worth of pulse
            // substeps — rows break at group boundaries, so no box straddles a
            // wrap and none is left without substeps.
            const groupSubsteps = [...document.querySelectorAll('.grouping-overlay-mode')].map((wrap) => {
                const groupSize = Number(wrap.dataset.groupSize);
                const cells = [...wrap.querySelector('.grouping-underlay-grid').children].map(c => c.getBoundingClientRect());
                const btns = [...wrap.querySelector('.grouping-overlay-grid').children].filter(c => !c.classList.contains('lane-playhead'));
                const counts = btns.map(btn => {
                    const r = btn.getBoundingClientRect();
                    return cells.filter(c => {
                        const cx = c.left + c.width / 2;
                        const cy = c.top + c.height / 2;
                        return cx >= r.left - 0.5 && cx <= r.right + 0.5 && cy >= r.top - 0.5 && cy <= r.bottom + 0.5;
                    }).length;
                });
                return { groupSize, counts };
            });
            return {
                master: rowsOf('#groupingLanesContainer .grouping-lane-row:nth-child(1) .voice-steps'),
                underlay: rowsOf('.grouping-underlay-grid'),
                groupSubsteps,
            };
        });
        assert(
            denseWrap.master && denseWrap.master.rows > 1 && denseWrap.master.overflow <= 1,
            'A dense meter (6 against 7) should wrap the pulse-grid voice steps onto multiple rows instead of scrolling.',
            denseWrap.master
        );
        assert(
            denseWrap.underlay && denseWrap.underlay.rows > 1 && denseWrap.underlay.overflow <= 1,
            'The grouping pulse underlay should wrap onto multiple rows with the pulse-grid voice.',
            denseWrap.underlay
        );
        assert(
            denseWrap.groupSubsteps.length > 0 && denseWrap.groupSubsteps.every(
                (lane) => lane.groupSize > 0 && lane.counts.every((n) => n === lane.groupSize)
            ),
            'Every grouping box should hold exactly its group\'s pulse substeps when the lane wraps.',
            denseWrap.groupSubsteps
        );

        // The sub-playhead must keep sweeping the pulse boxes even when the
        // lane wraps — following its cell onto the next row rather than being
        // hidden behind the per-group highlight.
        const wrappedPlayhead = await page.evaluate(() => {
            const wrap = document.querySelector('.grouping-overlay-mode');
            const over = wrap.querySelector('.grouping-overlay-grid');
            const under = wrap.querySelector('.grouping-underlay-grid');
            const ph = over.querySelector('.lane-playhead');
            if (!ph || ph.style.opacity === '0') return { visible: false };
            const pr = ph.getBoundingClientRect();
            const cells = [...under.children].map(c => c.getBoundingClientRect());
            let best = -1;
            let err = Infinity;
            cells.forEach((r, i) => {
                const e = Math.abs(r.left - pr.left) + Math.abs(r.top - pr.top);
                if (e < err) { err = e; best = i; }
            });
            return {
                visible: true,
                err: Number(err.toFixed(2)),
                wErr: Number(Math.abs(pr.width - cells[best].width).toFixed(2)),
                hErr: Number(Math.abs(pr.height - cells[best].height).toFixed(2)),
            };
        });
        assert(
            wrappedPlayhead.visible && wrappedPlayhead.err < 1 && wrappedPlayhead.wErr < 1 && wrappedPlayhead.hErr < 1,
            'A wrapped grouping lane should keep its sub-playhead visible on the pulse cell it marks.',
            wrappedPlayhead
        );

        for (const viewport of [
            { width: 320, height: 568 },
            { width: 390, height: 844 },
            { width: 667, height: 375 }
        ]) {
            await page.setViewportSize(viewport);
            await page.reload();
            await page.waitForFunction(() => document.querySelector('#playBtn')?.textContent === 'Pause');
            const compact = await page.locator('#stickyBar').evaluate(el => ({
                collapsed: el.classList.contains('collapsed'),
                height: el.getBoundingClientRect().height,
                expanded: document.querySelector('#stickyBarToggle').getAttribute('aria-expanded'),
                controls: [...el.querySelectorAll('.toolbar-transport button')].map(button => {
                    const rect = button.getBoundingClientRect();
                    return { left: rect.left, right: rect.right, width: rect.width, height: rect.height };
                })
            }));
            assert(compact.collapsed && compact.expanded === 'false' && compact.height <= 108,
                'Small screens should start with a two-row pinned strip no taller than 108px.', { viewport, compact });
            assert(compact.controls.every(rect => rect.left >= 0 && rect.right <= viewport.width && rect.width >= 44 && rect.height >= 44),
                'Playback controls should fit the viewport and retain 44px touch targets.', { viewport, compact });
            assert(same(await page.locator('.toolbar-transport button').evaluateAll(buttons => buttons.map(button => button.id)),
                ['stickyBarToggle', 'audioBtn', 'playBtn', 'stopBtn', 'resetBtn']),
                'Pinned buttons should place Controls first and Reset immediately after Stop.');
            assert(await page.locator('#masterPatternControls').isHidden() &&
                await page.locator('.lane-group-heading .grouping-lanes-title, .grouping-lanes-title').first().isVisible(),
                'The retired Master toolbar should be hidden; voices live in the unified voice list.');
            for (const selector of ['#soundDriver']) {
                assert(await page.locator(selector).isVisible(),
                    'Master Beat should retain the same common controls as voice rows.', { viewport, selector });
            }
            assert(!(await page.locator('#soloDriver').isVisible()) && !(await page.locator('#muteDriver').isVisible()),
                'Beat mix actions should be hidden until its controls open.');
            const beatControlLayout = await page.locator('#masterBeatControls').evaluate(el => {
                const controls = [...el.querySelectorAll('.identity-group select, .head-mix-controls button')]
                    .map(control => control.getBoundingClientRect());
                return controls.every(rect => rect.width >= 44) &&
                    controls.every(rect => rect.height >= 44 && Math.abs(rect.top - controls[0].top) < 1 &&
                        rect.right <= innerWidth);
            });
            assert(beatControlLayout, 'Master Beat common controls should fit one touch-friendly row.', viewport);
            await page.locator('#soundDriver').selectOption('snare');
            await page.locator('#masterBeatControls .rail-toggle-btn').click();
            for (const [selector, activeClass] of [['#soloDriver', 'soloed'], ['#muteDriver', 'muted']]) {
                await page.locator(selector).click();
                assert(await page.locator(selector).evaluate((el, name) => el.classList.contains(name), activeClass),
                    'Master Beat mix controls should work while collapsed.', { viewport, selector });
                await page.locator(selector).click();
            }
            assert(await page.locator('#volDriver').isVisible(), 'Opening Master Beat should reveal its volume control.');
            await page.locator('#masterBeatControls .mobile-editor-done').click();
            for (const selector of ['#resetBtn', '#transportReadout', '.toolbar-status .mini-playhead']) {
                assert(await page.locator(selector).isVisible() && await page.locator(selector).evaluate(el => {
                    const rect = el.getBoundingClientRect();
                    const pinned = document.querySelector('.toolbar-pinned').getBoundingClientRect();
                    return rect.left >= pinned.left && rect.right <= pinned.right + 1 &&
                        rect.top >= pinned.top && rect.bottom <= pinned.bottom + 1;
                }), 'Reset and cycle position should remain visible inside the pinned strip.', { viewport, selector });
            }
            await page.waitForFunction(() => document.querySelector('#transportReadout')?.textContent.includes('Cycle'));
            const progressBefore = await page.locator('#miniPlayhead').evaluate(el => el.style.transform);
            await page.waitForFunction(previous => document.querySelector('#miniPlayhead')?.style.transform !== previous, progressBefore);
            await page.locator('#groupingLanesContainer').scrollIntoViewIfNeeded();
            assert(await page.locator('#resetBtn').evaluate(el => {
                const rect = el.getBoundingClientRect();
                return rect.top >= 0 && rect.bottom <= innerHeight;
            }), 'Reset should remain on screen when scrolling to the rhythm tracks.', viewport);
            await page.locator('#resetBtn').click();
            assert(await page.locator('#soundDriver').inputValue() === 'kick' &&
                !(await page.locator('#masterPhraseCycles').isVisible()) &&
                await page.locator('#muteDriver').textContent() === 'Mute',
                'Reset should restore the Beat instrument and compact mix labels while closing the editor.');
            assert(await page.locator('#stickyBarToggle').getAttribute('aria-expanded') === 'false',
                'Reset should be usable without opening additional controls.');
            assert(await page.locator('h1.app-brand').isVisible() && await page.locator('#toolbarControls h1').count() === 0,
                'App branding should stay visible outside the collapsed controls.');
            assert(await page.locator('h1.app-brand').evaluate(el =>
                el.getBoundingClientRect().bottom <= document.querySelector('#stickyBar').getBoundingClientRect().top),
                'App branding should appear above the playback strip on small screens.');
            await page.locator('#stickyBarToggle').click();
            assert(await page.locator('#tempoSlider').isVisible() && await page.locator('#resetBtn').isVisible(),
                'Opening Controls should expose settings and utility actions.');
            const expandedUtilityLayout = await page.locator('#toolbarControls').evaluate(el => {
                const controls = [...el.querySelectorAll('button, select, input[type="range"]')]
                    .filter(control => control.getBoundingClientRect().width > 0);
                return controls.map(control => {
                    const rect = control.getBoundingClientRect();
                    return {
                        id: control.id || control.textContent.trim(),
                        left: rect.left,
                        right: rect.right,
                        height: rect.height
                    };
                });
            });
            assert(expandedUtilityLayout.every(control =>
                control.left >= 0 && control.right <= viewport.width + 1 && control.height >= 44),
                'Expanded utility controls should fit the viewport with 44px touch targets.',
                { viewport, expandedUtilityLayout });
            await page.locator('#stickyBarToggle').click();
            await page.locator('#polyrhythmView > summary').click();
            const visualizationModes = await page.locator('.viz-mode-toggle button').evaluateAll(buttons =>
                buttons.map(button => {
                    const rect = button.getBoundingClientRect();
                    return { id: button.id, left: rect.left, right: rect.right, top: rect.top, height: rect.height };
                }));
            assert(visualizationModes.length === 9 && visualizationModes.every(mode =>
                mode.left >= 0 && mode.right <= viewport.width + 1 && mode.height >= 44) &&
                new Set(visualizationModes.map(mode => Math.round(mode.top))).size >= 3,
                'All visualization modes should be visible as touch-friendly wrapped rows on phones and landscape screens.',
                { viewport, visualizationModes });
            await page.locator('#polyrhythmView > summary').click();
            await openControls();
            await page.locator('#helpBtn').click();
            assert(await page.locator('#helpModal').isVisible(), 'Help should remain accessible from Controls.');
            await page.locator('#closeHelpModalBtn').click();
            assert(!(await page.locator('#toolbarControls').isVisible()), 'Closing Controls should hide the additional panel.');
            const compactRail = page.locator('#groupingLanesContainer .lane-label-area').first();
            const auditionLayout = await compactRail.evaluate(rail => {
                const button = rail.querySelector('.voice-audition-btn').getBoundingClientRect();
                const select = rail.querySelector('.voice-instrument-select').getBoundingClientRect();
                return { buttonWidth: button.width, buttonHeight: button.height, selectWidth: select.width,
                    separate: select.right <= button.left && button.right <= innerWidth };
            });
            assert(auditionLayout.buttonWidth >= 44 && auditionLayout.buttonHeight >= 44 &&
                auditionLayout.selectWidth >= 90 && auditionLayout.separate,
                'The audition button and instrument selector should remain usable on mobile.', { viewport, auditionLayout });
            for (const selector of ['.solo-btn', '.mute-btn', '.compact-clear-btn']) {
                assert(!(await compactRail.locator(selector).isVisible()),
                    'Collapsed voices should hide Solo, Mute and Clear.', { viewport, selector });
            }
            assert(await compactRail.locator('.compact-delete-btn').isVisible(),
                'Delete should remain available when the voice is collapsed.');
            await compactRail.locator('.rail-toggle-btn').click();
            for (const selector of ['.solo-btn', '.mute-btn']) {
                await compactRail.locator(selector).click();
                assert(await compactRail.locator(selector).evaluate((el, activeClass) => el.classList.contains(activeClass),
                    selector === '.solo-btn' ? 'soloed' : 'muted'),
                    'Mix controls should work in the expanded rail.', { viewport, selector });
                await compactRail.locator(selector).click();
            }
            const otherPatternBeforeClear = await page.locator('#groupingLanesContainer .grouping-lane-row').nth(1)
                .locator('.step-btn[aria-pressed="true"]').count();
            await compactRail.locator('.compact-clear-btn').click();
            assert(await page.locator('#groupingLanesContainer .grouping-lane-row').first()
                .locator('.step-btn[aria-pressed="true"]').count() === 0 &&
                await page.locator('#groupingLanesContainer .grouping-lane-row').nth(1)
                    .locator('.step-btn[aria-pressed="true"]').count() === otherPatternBeforeClear,
                'Compact Clear should clear only its voice pattern.');
            assert(await compactRail.locator('.pattern-group').isVisible() &&
                await compactRail.locator('.track-group').isVisible() &&
                await compactRail.locator('.voice-panel-switch').count() === 0,
                'Pattern and Timing controls should render together at every width.');
            assert(await compactRail.locator('.lane-volume-label').isVisible(),
                'Expanded grouping lanes should retain the Vol label beside the volume slider.', viewport);
            await compactRail.locator('.mobile-editor-done').click();
            await page.locator('#groupingLanesContainer .compact-delete-btn').first().click();
            assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 2 &&
                await page.locator('#groupingLanesContainer .voice-label').first().textContent() === 'Voice 1',
                'Compact Delete should remove its voice and renumber the remaining voices.');
            await page.locator('#groupingLanesContainer .compact-delete-btn').first().click();
            await page.locator('#groupingLanesContainer .compact-delete-btn').first().click();
            assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 0 &&
                await page.locator('.master-beat-grid').isVisible() &&
                await page.locator('#groupingLanesContainer > .add-voice-btn').isVisible(),
                'Removing all voices should retain the Beat reference and the Add Voice button.');
            await page.locator('#groupingLanesContainer > .add-voice-btn').click();
            assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 1 &&
                await page.locator('#groupingLanesContainer .voice-instrument-select').first().isVisible(),
                'Add Voice should recreate a usable voice after the list is emptied.');
            assert(await page.locator('#masterBeatControls .compact-clear-btn, #masterBeatControls .compact-delete-btn').count() === 0,
                'The reference Beat should not expose pattern Clear or Delete.');
        }

        for (const width of [320, 390, 768, 1440]) {
            await page.setViewportSize({ width, height: 900 });
            await page.reload();
            await page.waitForFunction(() => document.querySelector('#playBtn')?.textContent === 'Pause');
            const help = page.locator('#beatSchemeInfoBtn');
            const explanation = page.locator('#beatSchemeDescription');
            assert(await help.isVisible() && !(await explanation.isVisible()),
                'Meter help should be discoverable with its explanation initially hidden.', { width });
            await help.focus();
            await page.keyboard.press('Enter');
            assert(await explanation.isVisible() && await help.getAttribute('aria-expanded') === 'true' &&
                (await explanation.textContent()).includes('Master Cycle (12 pulses per cycle)'),
                'Keyboard activation should explain the initial 6 against 4 grid.', { width });
            await page.locator('#rhythmA').selectOption('5');
            assert((await explanation.textContent()).includes('5 against 4') &&
                (await explanation.textContent()).includes('Master Cycle (20 pulses per cycle)') &&
                (await explanation.textContent()).includes('Meter A (5 beats per cycle) · 5 groups of 4 beats') &&
                (await explanation.textContent()).includes('Meter B (4 beats per cycle) · 4 groups of 5 beats'),
                'Open meter help should update its ratio and grid arithmetic.', { width });
            assert(await help.evaluate(el => {
                const rect = el.getBoundingClientRect();
                return rect.left >= 0 && rect.right <= innerWidth &&
                    document.documentElement.scrollWidth <= innerWidth;
            }), 'Meter help should fit without horizontal overflow.', { width });
            await help.click();
            assert(!(await explanation.isVisible()) && await help.getAttribute('aria-expanded') === 'false',
                'Meter help should close independently of lane controls.', { width });
            await page.locator('#resetBtn').click();
            assert((await explanation.textContent()).includes('6 against 4'),
                'Reset should restore the meter explanation.', { width });
        }

        for (const width of [768]) {
            await page.setViewportSize({ width, height: 844 });
            await page.reload();
            await page.waitForFunction(() => document.querySelector('#playBtn')?.textContent === 'Pause');
            for (const selector of ['#masterBeatControls .rail-toggle-btn', '#groupingLanesContainer .rail-toggle-btn']) {
                const toggle = page.locator(selector).first();
                await toggle.evaluate(button => {
                    window.scrollTo(0, Math.max(0, button.getBoundingClientRect().top + scrollY - 200));
                });
                await page.waitForTimeout(180);
                const before = await toggle.evaluate(button => ({ top: button.getBoundingClientRect().top, scroll: scrollY }));
                await toggle.click();
                await page.waitForTimeout(250);
                const expanded = await toggle.evaluate(button => ({ top: button.getBoundingClientRect().top, scroll: scrollY }));
                assert(Math.abs(expanded.top - before.top) <= 2 && Math.abs(expanded.scroll - before.scroll) <= 1,
                    'Expanding a lane should keep the disclosure where the user tapped it.', { width, selector, before, expanded });
                await toggle.click();
                await page.waitForTimeout(250);
                const collapsed = await toggle.evaluate(button => ({ top: button.getBoundingClientRect().top, scroll: scrollY }));
                assert(Math.abs(collapsed.top - before.top) <= 2 && Math.abs(collapsed.scroll - before.scroll) <= 1,
                    'Collapsing a lane should preserve the disclosure position.', { width, selector, before, collapsed });
            }
        }

        for (const width of [768, 1440]) {
            await page.setViewportSize({ width, height: 900 });
            await page.reload();
            await page.waitForFunction(() => document.querySelector('#playBtn')?.textContent === 'Pause');
            await page.waitForTimeout(160);
            assert(await page.locator('#stickyBarToggle').getAttribute('aria-expanded') === 'false' &&
                !(await page.locator('#toolbarControls').isVisible()),
                'Top controls should also start collapsed on wider screens.', { width });
            const inlineLanes = await page.locator('#groupingLanesContainer .voice-row').evaluateAll(rows =>
                rows.map(row => {
                    const rail = row.querySelector('.lane-label-area').getBoundingClientRect();
                    const grid = row.querySelector('.voice-steps').getBoundingClientRect();
                    const select = row.querySelector('.voice-instrument-select').getBoundingClientRect();
                    return { railWidth: rail.width, railRight: rail.right, gridLeft: grid.left, top: grid.top, bottom: grid.bottom,
                        selectWidth: select.width, aligned: Math.abs(rail.top - grid.top) < 1 };
                }));
            const expectedCollapsedRail = width >= 820 ? 312 : 232;
            const minSelectWidth = width >= 820 ? 130 : 100;
            assert(inlineLanes.every((lane, index) => lane.aligned && lane.selectWidth >= minSelectWidth && lane.selectWidth <= 141 &&
                Math.abs(lane.railWidth - expectedCollapsedRail) < 1 &&
                lane.railRight <= lane.gridLeft && (index === 0 || lane.top - inlineLanes[index - 1].bottom <= 6)),
                'Wider screens should keep tightly stacked step grids with room for the reorder arrows.', { width, expectedCollapsedRail, inlineLanes });
        }

        for (const width of [721, 768, 859, 860, 900, 949, 950, 1024, 1260, 1279, 1280, 1369, 1370, 1399, 1400, 1440, 1600, 1920]) {
            await page.setViewportSize({ width, height: 900 });
            await page.waitForTimeout(180);
            assert(await page.locator('#beatSchemeInfoBtn').evaluate(button => {
                const help = button.getBoundingClientRect();
                const meter = document.querySelector('#rhythmB').getBoundingClientRect();
                return help.left >= meter.right && Math.abs(help.top + help.height / 2 - meter.top - meter.height / 2) <= 1;
            }), 'Meter help should always sit to the right of Meter B on the same row.', { width });
            assert(await page.locator('#masterPatternControls').isHidden(),
                'The retired Master controls panel stays hidden at every desktop width.', { width });
            await page.locator('#collapseAllRailsBtn').click();
            await page.waitForTimeout(180);
            const collapsedActions = await page.locator('.sequencer-workspace .expanded-mix-actions button').evaluateAll(buttons =>
                buttons.every(button => button.getBoundingClientRect().width === 0));
            assert(collapsedActions, 'Solo, Mute and Clear should hide for every collapsed lane.', { width });
            const measureGrids = () => page.locator('.master-beat-voice-row, #groupingLanesContainer .voice-row')
                .evaluateAll(rows => rows.map(row => {
                    const grid = row.querySelector('.voice-steps').getBoundingClientRect();
                    const cells = [...row.querySelectorAll('.voice-steps .step-btn')].map(cell => {
                        const rect = cell.getBoundingClientRect();
                        return { left: rect.left + scrollX, width: rect.width, height: rect.height };
                    });
                    return { left: grid.left + scrollX, width: grid.width, cells };
                }));
            const before = await measureGrids();
            const toggles = page.locator('.master-beat-voice-row .rail-toggle-btn, #groupingLanesContainer .rail-toggle-btn');
            for (let index = 0; index < await toggles.count(); index++) {
                await toggles.nth(index).click();
                await page.waitForTimeout(180);
                assert(await toggles.nth(index).evaluate(button =>
                    [...button.closest('.lane-label-area').querySelectorAll('.expanded-mix-actions button')]
                        .every(control => control.getBoundingClientRect().width > 0)),
                    'Expanding a lane should reveal all its mix actions.', { width, index });
                const after = await measureGrids();
                const expandedLayout = await toggles.nth(index).evaluate(button => {
                    const rail = button.closest('.lane-label-area');
                    const rect = rail.getBoundingClientRect();
                    const flowSelector = '.identity-group, .lane-volume, .expanded-mix-actions, .voice-edit-controls button, .pulse-detail-toggle-btn, .voice-nudge-control, .grouping-controls .control-group, .lane-header-view-actions';
                    const flowItems = [...rail.querySelectorAll(flowSelector)]
                        .filter(item => item.getBoundingClientRect().width > 0)
                        .sort((a, b) => Number(getComputedStyle(a).order) - Number(getComputedStyle(b).order));
                    const centers = flowItems.map(item => {
                        const bounds = item.getBoundingClientRect();
                        return Math.round(bounds.top + bounds.height / 2);
                    });
                    const clone = rail.cloneNode(true);
                    clone.style.visibility = 'hidden';
                    clone.style.position = 'fixed';
                    clone.style.width = `${rect.width}px`;
                    clone.style.flexWrap = 'nowrap';
                    rail.parentElement.appendChild(clone);
                    const naturalItems = [...clone.querySelectorAll(flowSelector)]
                        .filter(item => getComputedStyle(item).display !== 'none' && item.getBoundingClientRect().width > 0)
                        .sort((a, b) => Number(getComputedStyle(a).order) - Number(getComputedStyle(b).order));
                    naturalItems.forEach(item => { item.style.flexGrow = '0'; });
                    const widths = naturalItems.map(item => item.getBoundingClientRect().width);
                    clone.remove();
                    const gap = parseFloat(getComputedStyle(rail).columnGap);
                    let used = 0;
                    let unnecessaryWrap = false;
                    centers.forEach((center, i) => {
                        if (i && center !== centers[i - 1]) {
                            if (used + gap + widths[i] <= rect.width - 1) unnecessaryWrap = true;
                            used = 0;
                        }
                        used += (used ? gap : 0) + widths[i];
                    });
                    return {
                        height: rect.height,
                        grouping: !!rail.querySelector('.track-group'),
                        beat: rail.classList.contains('master-beat-rail'),
                        availableWidth: rect.width,
                        instrumentWidth: rail.querySelector('select').getBoundingClientRect().width,
                        volumeWidth: rail.querySelector('.volume-fader').getBoundingClientRect().width,
                        rowCenters: [...new Set(centers)],
                        naturalWidth: widths.reduce((sum, width) => sum + width, 0) + gap * (widths.length - 1),
                        unnecessaryWrap,
                        touchTargets: [...rail.querySelectorAll('button')].filter(control => control.getBoundingClientRect().width > 0)
                            .every(control => {
                                const bounds = control.getBoundingClientRect();
                                return bounds.width >= 43 && bounds.height >= 43;
                            }),
                        overflow: document.documentElement.scrollWidth > innerWidth,
                        singleRow: new Set(centers).size === 1,
                        clippedLabels: [...rail.querySelectorAll('.grouping-controls label')]
                            .some(label => label.scrollWidth > label.clientWidth + 1),
                        clippedControls: [...rail.querySelectorAll('select, button, input')]
                            .filter(control => control.getBoundingClientRect().width > 0)
                            .some(control => {
                                const bounds = control.getBoundingClientRect();
                                return bounds.left < rect.left - 1 || bounds.right > rect.right + 1;
                            })
                    };
                });
                const groupedDesktop = expandedLayout.grouping && width > 720;
                const heightBudget = groupedDesktop ? (width <= 1023 ? 230 : 175) :
                    (width <= 480 ? 430 : width <= 720 ? 340 : width <= 1023 ? 160 : width < 1370 ? 140 : expandedLayout.naturalWidth > expandedLayout.availableWidth ? 95 : 50);
                assert(!expandedLayout.overflow && !expandedLayout.clippedControls && expandedLayout.volumeWidth >= 140 &&
                    expandedLayout.height <= heightBudget,
                    'Expanded controls should fit their rail and responsive height budget.', { width, index, expandedLayout });
                assert(groupedDesktop || !expandedLayout.unnecessaryWrap,
                    'A control cluster should only wrap when it cannot fit on the preceding row.',
                    { width, index, expandedLayout });
                if (width <= 720) {
                    assert(expandedLayout.touchTargets,
                        'Every expanded Rhythm Tracks rail should retain touch-friendly controls.',
                        { width, index, expandedLayout });
                    // Full-word Solo/Mute/Clear stay together as one cluster, so a
                    // Master voice rail may need a third row up to 720px.
                    const smallHeightBudget = expandedLayout.beat ? (width >= 600 ? 50 : width >= 390 ? 95 : 145) :
                            expandedLayout.grouping ? (width <= 480 ? 430 : 260) :
                                (width <= 480 ? 245 : 185);
                    assert(expandedLayout.height <= smallHeightBudget,
                        'Small-screen Beat, Master and grouping rails should avoid unnecessary control rows.',
                        { width, index, smallHeightBudget, expandedLayout });
                }
                const availableWidth = await toggles.nth(index).evaluate(button => button.closest('.lane-label-area').clientWidth);
                if (!groupedDesktop && expandedLayout.naturalWidth <= availableWidth - 1) {
                    assert(expandedLayout.singleRow && !expandedLayout.clippedLabels &&
                        expandedLayout.height <= (width <= 720 ? 75 : 50) && expandedLayout.instrumentWidth >= 100,
                        'Every control should stay in one row whenever its measured minimum widths fit.',
                        { width, index, expandedLayout });
                }
                if (!expandedLayout.grouping && !expandedLayout.beat && width >= 721 && width <= 949) {
                    assert(expandedLayout.rowCenters.length <= 2 && expandedLayout.height <= 75,
                        'Master voice controls should occupy at most two compact rows at tablet widths.',
                        { width, index, expandedLayout });
                }
                // Full-word Solo/Mute/Clear labels plus Divide and reorder arrows push the grouping rail's single-row fit to 1640px.
                if (expandedLayout.grouping && width >= 600 && width <= 720) {
                    assert(expandedLayout.rowCenters.length <= (width >= 950 ? 2 : width >= 721 ? 3 : 4) &&
                        !expandedLayout.clippedLabels &&
                        expandedLayout.height <= (width >= 950 ? 95 : width >= 721 ? 130 : 260),
                        'Grouping controls should use at most two or three compact rows at intermediate widths.',
                        { width, index, expandedLayout });
                    if (width <= 720) {
                        assert(expandedLayout.touchTargets,
                            'Three-row phone controls should retain touch-friendly buttons.', { width, expandedLayout });
                    }
                }
                assert(after.every((grid, row) => Math.abs(grid.left - before[row].left) < 1 &&
                    Math.abs(grid.width - before[row].width) < 1 &&
                    grid.cells.every((cell, position) => {
                        const original = before[row].cells[position];
                        return Math.abs(cell.left - original.left) < 1 &&
                            Math.abs(cell.width - original.width) < 1 &&
                            Math.abs(cell.height - original.height) < 1;
                    })),
                    'Opening a lane should preserve every grid and step column horizontally.', { width, index, before, after });
                await toggles.nth(index).click();
                await page.waitForTimeout(180);
            }
        }

        await page.locator('#stickyBarToggle').click();
        await page.setViewportSize({ width: 390, height: 844 });
        assert(await page.locator('#stickyBarToggle').getAttribute('aria-expanded') === 'true',
            'Resizing should preserve a user-opened top controls panel.');
        await page.locator('#stickyBarToggle').click();
        await page.setViewportSize({ width: 1440, height: 900 });
        assert(await page.locator('#stickyBarToggle').getAttribute('aria-expanded') === 'false',
            'Resizing should not reopen a user-closed top controls panel.');
        // Remove every voice, share the empty voice list, and restore it.
        for (let guard = 0; guard < 10 && await page.locator('#groupingLanesContainer .grouping-lane-row').count() > 0; guard++) {
            await page.locator('#groupingLanesContainer .compact-delete-btn').first().click();
            await page.waitForTimeout(80);
        }
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 0,
            'Deleting all voices should leave an empty voice list.');
        await page.locator('#stickyBarToggle').click();
        await page.locator('#shareBtn').click();
        await page.waitForFunction(() => globalThis.__lastCopiedShareUrl?.includes('?s='));
        const emptyVoiceShareUrl = await page.evaluate(() => globalThis.__lastCopiedShareUrl);
        await page.goto(emptyVoiceShareUrl, { waitUntil: 'networkidle' });
        await page.waitForSelector('.master-beat-grid');
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 0,
            'Sharing and loading should preserve an empty voice list.');
        await page.locator('#groupingLanesContainer > .add-voice-btn').click();
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 1 &&
            await page.locator('#groupingLanesContainer .voice-instrument-select').first().isVisible(),
            'A shared empty voice list should allow adding a fresh voice.');
        await page.locator('#groupingLanesContainer .compact-delete-btn').first().click();
        await page.locator('#resetBtn').click();
        await waitForApp();
        assert(await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 3,
            'Reset should restore the starting pulse-grid + A/B voices after the list is emptied.');

        if (!(await page.locator('#polyrhythmView').evaluate(el => el.open))) {
            await page.locator('#polyrhythmView > summary').click();
        }
        const projectionLabels = page.locator('#groupingLanesContainer .grouping-lane-row .voice-label');
        await projectionLabels.first().click();
        let projectionState = await page.evaluate(() => ({
            hidden: document.getElementById('vizProjection').hidden,
            name: document.getElementById('vizProjectionName').textContent,
            pressed: document.querySelector('.voice-label.is-projected')?.getAttribute('aria-pressed')
        }));
        assert(!projectionState.hidden && /^G\d+ V1$/.test(projectionState.name) &&
            projectionState.pressed === 'true',
            'Clicking a voice label should project that rhythm and expose the projection chip.', projectionState);
        await projectionLabels.nth(1).click();
        projectionState = await page.evaluate(() => ({
            name: document.getElementById('vizProjectionName').textContent,
            projectedCount: document.querySelectorAll('.voice-label.is-projected').length
        }));
        assert(/^G\d+ V1$/.test(projectionState.name) && projectionState.projectedCount === 1,
            'Selecting another voice should switch the projection to that single voice.', projectionState);
        for (const modeId of ['vizModeGears', 'vizModeRings', 'vizModeOrbit', 'vizModeShapes', 'vizModeAlign']) {
            await page.locator(`#${modeId}`).click();
            await page.waitForTimeout(120);
            assert(await page.locator(`#${modeId}`).getAttribute('aria-pressed') === 'true',
                `Projection should render without errors in ${modeId}.`);
        }
        await page.locator('#vizProjectionClear').click();
        projectionState = await page.evaluate(() => ({
            hidden: document.getElementById('vizProjection').hidden,
            projectedCount: document.querySelectorAll('.voice-label.is-projected').length
        }));
        assert(projectionState.hidden && projectionState.projectedCount === 0,
            'Clearing the projection should hide the chip and remove the label highlight.', projectionState);

        const phasedLegacyPayload = {
            v: 4,
            m: { A: 6, B: 4, phraseA: 1, phraseB: 1, phaseA: 1, phaseB: 2, masterPhrase: 1, tempo: 108 },
            p: {
                m: [{ s: [0], i: 'kick', v: 0.7, u: 0 }],
                ap: [{ s: [0], i: 'woodblock', v: 0.6, u: 0 }],
                aw: { s: [1, 2, 3, 4] },
                bp: [{ s: [0], i: 'cowbell', v: 0.5, u: 0 }],
                bw: { s: [2, 5, 8, 11] }
            },
            c: {
                driver: { s: 'shaker', v: 0.5, u: 0 },
                awheel: { s: 'rimshot', v: 0.4, u: 0 },
                bwheel: { s: 'claves', v: 0.3, u: 0 }
            }
        };
        await page.goto(`${BASE_URL}/?s=${encodeLegacyPayload(phasedLegacyPayload)}`, { waitUntil: 'networkidle' });
        await waitForApp();
        const phasedLegacy = await snapshot();
        assert(phasedLegacy.grouping.length === 6 &&
            phasedLegacy.grouping[1].offset === 1 && phasedLegacy.grouping[2].offset === 1 &&
            phasedLegacy.grouping[3].offset === 2 && phasedLegacy.grouping[4].offset === 2,
            'Legacy A/B phases should restore as grouping offsets on their split voice lanes.', phasedLegacy.grouping);
        assert(phasedLegacy.grouping[5].g === '12' && phasedLegacy.grouping[5].active.join() === '2,4',
            'Legacy off-onset wheel teeth should restore on an exact pulse-resolution voice.',
            phasedLegacy.grouping[5]);
        assert(same(phasedLegacy.grouping[2].active, [0, 1]), 'Legacy onset-aligned wheel hits should use a separate A voice lane.', phasedLegacy.grouping);

        const emptyGroupingSaveName = `Empty Groupings ${Date.now()}`;
        await page.evaluate(({ key, name }) => {
            const rhythms = JSON.parse(localStorage.getItem(key) || '[]');
            rhythms.unshift({
                id: 'empty-grouping-save',
                name,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                payload: {
                    v: 6,
                    m: { A: 3, B: 4, masterPhrase: 1, phaseA: 0, phaseB: 0, tempo: 90, masterVolume: 80 },
                    p: { m: [{ s: [0], i: 'clap', v: 0.5, u: 0, o: 0 }], gl: [] },
                    c: { driver: { s: 'kick', v: 0.6, u: 0, o: 0 } }
                }
            });
            localStorage.setItem(key, JSON.stringify(rhythms));
        }, { key: SAVED_RHYTHMS_KEY, name: emptyGroupingSaveName });
        await page.goto(`${BASE_URL}/?cache-bust=empty-groupings-${Date.now()}`, { waitUntil: 'networkidle' });
        await waitForApp();
        await openControls();
        await page.locator('#loadRhythmBtn').click();
        await page.locator('.saved-rhythm-item', { hasText: emptyGroupingSaveName }).locator('.saved-rhythm-load-btn').click();
        await page.waitForFunction(() => document.querySelector('#savedRhythmsModal')?.classList.contains('hidden'));
        assert(
            await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 1 &&
            await page.locator('#groupingLanesContainer .grouping-count-select').inputValue() === '12',
            'Loading a legacy saved rhythm with only Master voices should migrate them into a pulse-grid voice.'
        );
        await openControls();
        await page.locator('#shareBtn').click();
        await page.waitForFunction(() => globalThis.__lastCopiedShareUrl?.includes('?s='));
        const emptyGroupingShareUrl = await page.evaluate(() => globalThis.__lastCopiedShareUrl);
        await page.goto(emptyGroupingShareUrl, { waitUntil: 'networkidle' });
        await waitForApp();
        assert(
            await page.locator('#groupingLanesContainer .grouping-lane-row').count() === 1 &&
            await page.locator('#groupingLanesContainer .grouping-count-select').inputValue() === '12',
            'Sharing and loading should preserve the migrated pulse-grid voice.'
        );

        for (const viewport of [
            { width: 320, height: 568 },
            { width: 360, height: 800 },
            { width: 390, height: 844 },
            { width: 480, height: 800 },
            { width: 480, height: 320 },
            { width: 568, height: 320 },
            { width: 667, height: 375 },
            { width: 844, height: 390 }
        ]) {
            await page.setViewportSize(viewport);
            await page.goto(BASE_URL, { waitUntil: 'networkidle' });
            await page.waitForSelector('#groupingLanesContainer .grouping-lane-row .rail-toggle-btn');
            const beat = page.locator('#masterBeatControls');
            assert(await page.locator('#rhythmA').isVisible() && await page.locator('#rhythmB').isVisible() &&
                await page.locator('#beatSchemeInfoBtn').isVisible() &&
                await page.locator('#masterPatternControls').isHidden() &&
                await beat.locator('#soundDriver').isVisible() && !(await beat.locator('#volDriver').isVisible()),
                'Meters, meter help, and Beat instrument should stay visible while secondary controls start hidden.', viewport);
            assert(await beat.locator('.rail-toggle-btn').innerText() === '▸',
                'Master Beat should retain its arrow disclosure on mobile.', viewport);
            for (const id of ['rhythmA', 'rhythmB', 'playBtn', 'stopBtn', 'resetBtn']) {
                const hit = await page.locator(`#${id}`).evaluate(element => {
                    const rect = element.getBoundingClientRect();
                    const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
                    return target === element || element.contains(target);
                });
                assert(hit, `Meter and transport controls should stay tappable: #${id}`, { viewport, id });
            }
            await page.locator('#rhythmA').selectOption('5');
            assert(await page.locator('#rhythmA').inputValue() === '5', 'Meters should remain editable on mobile.', viewport);
            await page.locator('#rhythmA').selectOption('6');
            await page.locator('#beatSchemeInfoBtn').click();
            assert(await page.locator('#beatSchemeDescription').isVisible(),
                'Meter help should reveal its explanation on mobile.', viewport);
            await page.locator('#beatSchemeInfoBtn').click();
            assert(await page.locator('#rhythmA').isVisible() && await page.locator('#rhythmB').isVisible(),
                'Closing meter help should leave both meter selectors visible.', viewport);
            await beat.locator('.rail-toggle-btn').click();
            for (const selector of ['#playBtn', '#stopBtn', '#resetBtn']) {
                await page.locator(selector).click({ trial: true });
            }
            if (viewport.width === 667 && viewport.height === 375) {
                await page.locator('#stickyBarToggle').click();
                await page.locator('#stopBtn').click({ trial: true });
                await page.locator('#stickyBarToggle').click();
                await beat.locator('.mobile-editor-done').click({ trial: true });
            }
            assert(await beat.locator('.rail-toggle-btn').innerText() === '▾' &&
                await page.locator('#rhythmA').isVisible() && await page.locator('#rhythmB').isVisible(),
                'Opening Master Beat should preserve its arrow and keep both meter selectors visible.', viewport);
            await beat.locator('#muteDriver').click();
            assert(await beat.locator('#muteDriver').evaluate(el => el.classList.contains('muted')) &&
                await beat.locator('#volDriver').isVisible(),
                'Master Beat should expose working mix controls in its editor.', viewport);
            await beat.locator('#muteDriver').click();
            await beat.locator('.mobile-editor-done').click();
            const rail = page.locator('#groupingLanesContainer .lane-label-area').first();
            const toggle = rail.locator('.rail-toggle-btn');
            assert(await toggle.innerText() === '▸', 'Phone lanes should retain the arrow disclosure.', viewport);
            await toggle.click();
            for (const selector of ['#playBtn', '#stopBtn', '#resetBtn']) {
                assert(await page.locator(selector).evaluate(element => {
                    const rect = element.getBoundingClientRect();
                    const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
                    return target === element || element.contains(target);
                }), 'Transport should remain tappable while the voice editor is open.', { viewport, selector });
            }
            const editor = rail.locator('.mobile-voice-editor');
            if (viewport.height > viewport.width) {
                await page.waitForFunction(() => {
                    const row = document.querySelector('#groupingLanesContainer .voice-row');
                    const step = row.querySelector('.step-btn').getBoundingClientRect();
                    const panel = row.querySelector('.mobile-voice-editor').getBoundingClientRect();
                    const bar = document.querySelector('#stickyBar').getBoundingClientRect();
                    return step.top >= bar.bottom && (step.top + step.height / 2) <= panel.top;
                });
                const step = page.locator('#groupingLanesContainer .voice-row').first().locator('.step-btn').first();
                const before = await step.getAttribute('aria-pressed');
                await step.click();
                assert(await step.getAttribute('aria-pressed') !== before,
                    'The edited lane steps should remain tappable above the portrait sheet.', viewport);
            }
            const layout = await editor.evaluate(el => {
                const rect = el.getBoundingClientRect();
                return {
                    left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
                    height: rect.height, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
                    targets: [...el.querySelectorAll('button, select, input[type="range"]')]
                        .map(control => ({ width: control.getBoundingClientRect().width, height: control.getBoundingClientRect().height }))
                };
            });
            assert(layout.left >= 0 && layout.right <= viewport.width + 1 &&
                layout.top >= 0 && layout.bottom <= viewport.height + 1 &&
                layout.scrollWidth <= layout.clientWidth + 1 &&
                layout.targets.every(target => target.width >= 43 && target.height >= 44),
                'The mobile editor should fit the viewport with usable controls.', { viewport, layout });
            assert(await editor.locator('.pattern-group').isVisible() &&
                await editor.locator('.track-group').isVisible() &&
                await editor.locator('.lane-volume-label').isVisible() &&
                await editor.locator('.voice-panel-switch').count() === 0,
                'Pattern, timing, and the volume label should be available together.', viewport);
            await editor.locator('.volume-fader').evaluate(el => {
                el.value = '0.35';
                el.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await editor.locator('.grouping-count-select').selectOption('4');
            await editor.locator('.grouping-cycles-select').selectOption('2');
            assert(await editor.locator('.grouping-count-select').inputValue() === '4' &&
                await editor.locator('.grouping-cycles-select').inputValue() === '2' &&
                await editor.locator('.volume-fader').inputValue() === '0.35' &&
                await toggle.getAttribute('aria-expanded') === 'true',
                'Changing timing should preserve the open editor, timing, and volume.', viewport);
            await editor.locator('.compact-clear-btn').click();
            assert(await page.locator('#groupingLanesContainer .grouping-lane-row').first()
                .locator('.step-btn[aria-pressed="true"]').count() === 0 &&
                await editor.isVisible() && await editor.locator('.grouping-cycles-select').inputValue() === '2',
                'Clearing a pattern should update the lane without closing the editor.', viewport);
            await editor.locator('.mobile-editor-done').click();
            assert(await toggle.getAttribute('aria-expanded') === 'false' &&
                await toggle.evaluate(el => document.activeElement === el),
                'Done should close the editor and return focus to the disclosure.', viewport);
        }

        await page.setViewportSize({ width: 360, height: 800 });
        const rotatingRail = page.locator('#groupingLanesContainer .lane-label-area').first();
        await rotatingRail.locator('.rail-toggle-btn').click();
        await page.setViewportSize({ width: 844, height: 390 });
        assert(await rotatingRail.locator('.grouping-count-select').inputValue() === '4' &&
            await rotatingRail.locator('.grouping-cycles-select').inputValue() === '2' &&
            await rotatingRail.locator('.mobile-voice-editor').isVisible(),
            'Rotating to landscape should preserve the open editor and its values.');
        await page.setViewportSize({ width: 768, height: 1024 });
        await page.waitForSelector('.beat-scheme-summary #beatSchemeInfoBtn');
        assert(await rotatingRail.locator('.grouping-count-select').isVisible() &&
            await rotatingRail.locator('.grouping-cycles-select').isVisible() &&
            await page.locator('.beat-scheme-summary #beatSchemeInfoBtn').isVisible(),
            'Wider tablet layouts should retain the inline voice and meter-help controls.');
        await page.setViewportSize({ width: 360, height: 800 });
        await page.keyboard.press('Escape');
        assert(await rotatingRail.locator('.rail-toggle-btn').getAttribute('aria-expanded') === 'false',
            'Escape should close the mobile editor after changing viewport sizes.');

        assert(pageErrors.length === 0, 'No page errors should be emitted.', pageErrors);
        assert(consoleErrors.length === 0, 'No console errors should be emitted.', consoleErrors);

        console.log('Regression smoke passed.');
    } finally {
        if (baselineSavedRaw === null) {
            await page.evaluate((key) => localStorage.removeItem(key), SAVED_RHYTHMS_KEY).catch(() => {});
        } else {
            await page.evaluate(({ key, value }) => localStorage.setItem(key, value), { key: SAVED_RHYTHMS_KEY, value: baselineSavedRaw }).catch(() => {});
        }
        await browser.close();
        if (server) await new Promise(resolve => server.close(resolve));
    }
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
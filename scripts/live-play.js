/**
 * live-play.js — Live keyboard performance for voice lanes.
 *
 * Live Keys is an explicit opt-in mode. While enabled, the number-row keys
 * 1–9 and 0 trigger Voices 1–10 in their current visual order. The mapping is
 * derived from rendered lanes (never serialized), so reordering or adding and
 * removing voices updates it automatically.
 */

export const LIVE_KEY_BY_SLOT = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
const SLOT_BY_KEY = new Map(LIVE_KEY_BY_SLOT.map((key, slot) => [key, slot]));
const FLASH_CLASS = 'is-live-key-hit';
const FLASH_DURATION_MS = 220;
const NON_TEXT_INPUT_TYPES = new Set([
    'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'
]);

/** Returns the key hint for a zero-based voice slot, or null past slot 9. */
export function liveKeyForSlot(slot) {
    if (!Number.isInteger(slot) || slot < 0) return null;
    return LIVE_KEY_BY_SLOT[slot] ?? null;
}

/** Returns the zero-based voice slot for a keyboard event/key, or -1. */
export function liveVoiceSlotForKey(eventOrKey) {
    const key = typeof eventOrKey === 'string' ? eventOrKey : eventOrKey?.key;
    return SLOT_BY_KEY.has(key) ? SLOT_BY_KEY.get(key) : -1;
}

/**
 * True when the event target accepts text entry. Choice and mixer controls
 * (selects, sliders, checkboxes) are deliberately not blocked: a mapped key
 * still triggers its voice there, and preventDefault suppresses native key
 * handling so the focused control value does not change.
 */
export function isEditableTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
        const type = typeof target.type === 'string' && target.type ? target.type.toLowerCase() : 'text';
        return !NON_TEXT_INPUT_TYPES.has(type);
    }
    if (target.isContentEditable === true) return true;
    if (typeof target.closest === 'function') {
        return !!target.closest(
            'textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'
        );
    }
    return false;
}

/** True when any app modal is open. */
export function hasOpenModal(documentRef) {
    return !!documentRef?.querySelector?.('.modal-backdrop:not(.hidden)');
}

/**
 * Returns true when a keydown must not trigger live playback:
 * held-key repeats, modifier combos, IME composition, form typing, or an open
 * modal all stay inert so normal editing is never interrupted.
 */
export function shouldIgnoreLiveKeyEvent(event, { hasModal = false } = {}) {
    if (!event) return true;
    if (event.repeat || event.isComposing) return true;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return true;
    if (isEditableTarget(event.target)) return true;
    return !!hasModal;
}

function flashRow(rowEl, timers) {
    if (!rowEl?.classList) return;
    const previous = timers.get(rowEl);
    if (previous) clearTimeout(previous);
    rowEl.classList.remove(FLASH_CLASS);
    // Restart the CSS animation when the same voice is retriggered rapidly.
    void rowEl.offsetWidth;
    rowEl.classList.add(FLASH_CLASS);
    const timer = setTimeout(() => {
        rowEl.classList.remove(FLASH_CLASS);
        timers.delete(rowEl);
    }, FLASH_DURATION_MS);
    timers.set(rowEl, timer);
}

/**
 * Creates the document-level keyboard listener.
 *
 * `getTargets()` returns ordered `{ channel, rowEl }` entries (one per voice).
 * `isEnabled()` gates triggering so keys stay inert while Live Keys is off.
 */
export function createLiveKeyboardController({
    getTargets,
    onTrigger,
    isEnabled = () => false,
    documentRef = typeof document !== 'undefined' ? document : null
} = {}) {
    const flashTimers = new Map();

    const triggerTarget = (target) => {
        if (!target) return false;
        const channel = target.channel || target;
        if (!channel) return false;
        flashRow(target.rowEl, flashTimers);
        try {
            onTrigger?.(channel, target);
        } catch (err) {
            console.error('Live Keys trigger failed:', err);
        }
        return true;
    };

    const handleKeyDown = (event) => {
        if (!isEnabled()) return;
        const slot = liveVoiceSlotForKey(event);
        if (slot < 0) return;
        if (shouldIgnoreLiveKeyEvent(event, { hasModal: hasOpenModal(documentRef) })) return;
        const targets = getTargets?.() || [];
        const target = targets[slot];
        if (!target) return;
        event.preventDefault?.();
        triggerTarget(target);
    };
    if (documentRef?.addEventListener) {
        documentRef.addEventListener('keydown', handleKeyDown);
    }
    return {
        handleKeyDown,
        triggerTarget,
        destroy() {
            documentRef?.removeEventListener?.('keydown', handleKeyDown);
            for (const timer of flashTimers.values()) clearTimeout(timer);
        }
    };
}

/** Wires the Live Keys toggle button, body class, keyboard listener, and touch pads. */
export function initLiveKeyboard({
    button = null,
    body = typeof document !== 'undefined' ? document.body : null,
    padStrip = null,
    getTargets,
    onTrigger,
    onToggle = null,
    documentRef = typeof document !== 'undefined' ? document : null
} = {}) {
    let enabled = false;
    const padTimers = new Map();

    const flashPad = (pad) => {
        if (!pad?.classList) return;
        const previous = padTimers.get(pad);
        if (previous) clearTimeout(previous);
        pad.classList.remove('is-active');
        void pad.offsetWidth;
        pad.classList.add('is-active');
        const timer = setTimeout(() => {
            pad.classList.remove('is-active');
            padTimers.delete(pad);
        }, 180);
        padTimers.set(pad, timer);
    };

    const renderPads = () => {
        if (!padStrip) return;
        padStrip.replaceChildren();
        const targets = getTargets?.() || [];
        targets.slice(0, LIVE_KEY_BY_SLOT.length).forEach((target, slot) => {
            const pad = document.createElement('button');
            pad.type = 'button';
            pad.className = 'live-pad-btn';
            pad.dataset.slot = String(slot);
            const key = liveKeyForSlot(slot);
            if (key) {
                const keyEl = document.createElement('span');
                keyEl.className = 'live-pad-key';
                keyEl.textContent = key;
                pad.appendChild(keyEl);
            }
            const nameEl = document.createElement('span');
            nameEl.className = 'live-pad-name';
            nameEl.textContent = `V${slot + 1}`;
            pad.appendChild(nameEl);
            pad.setAttribute('aria-label', key ? `Play Voice ${slot + 1} (key ${key})` : `Play Voice ${slot + 1}`);
            pad.title = pad.getAttribute('aria-label');
            pad.addEventListener('pointerdown', (event) => {
                if (event.button !== undefined && event.button !== 0) return;
                event.preventDefault();
                pad.dataset.pointerAt = String(Date.now());
                if (!enabled) return;
                flashPad(pad);
                controller.triggerTarget(target);
            });
            pad.addEventListener('click', () => {
                if (Date.now() - Number(pad.dataset.pointerAt || 0) < 500) return;
                if (!enabled) return;
                flashPad(pad);
                controller.triggerTarget(target);
            });
            padStrip.appendChild(pad);
        });
    };

    const sync = () => {
        if (button) {
            button.classList.toggle('active', enabled);
            button.setAttribute('aria-pressed', String(enabled));
            const stateEl = button.querySelector('.live-keys-state');
            if (stateEl) stateEl.textContent = enabled ? 'On' : 'Off';
            button.title = enabled
                ? 'Live Keys on: keys 1–9 and 0 play Voices 1–10 (click to turn off)'
                : 'Live Keys off — click to play Voices 1–10 with keys 1–9 and 0';
        }
        body?.classList?.toggle('live-keys-enabled', enabled);
        if (enabled) renderPads();
    };
    const controller = createLiveKeyboardController({
        getTargets,
        onTrigger,
        isEnabled: () => enabled,
        documentRef
    });
    const handleClick = () => {
        enabled = !enabled;
        sync();
        onToggle?.(enabled);
    };
    button?.addEventListener('click', handleClick);
    sync();

    return {
        get enabled() { return enabled; },
        setEnabled(value) {
            enabled = !!value;
            sync();
        },
        refresh() {
            if (enabled) renderPads();
        },
        controller,
        destroy() {
            button?.removeEventListener('click', handleClick);
            controller.destroy();
            for (const timer of padTimers.values()) clearTimeout(timer);
        }
    };
}

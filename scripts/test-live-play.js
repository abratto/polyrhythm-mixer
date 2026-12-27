#!/usr/bin/env node
/**
 * Unit checks for Live Keys mapping, input guards, and controller gating.
 */
import assert from 'node:assert/strict';
import {
    LIVE_KEY_BY_SLOT,
    liveKeyForSlot,
    liveVoiceSlotForKey,
    isEditableTarget,
    shouldIgnoreLiveKeyEvent,
    createLiveKeyboardController
} from './live-play.js';

assert.deepEqual(LIVE_KEY_BY_SLOT, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);
assert.equal(liveKeyForSlot(0), '1');
assert.equal(liveKeyForSlot(8), '9');
assert.equal(liveKeyForSlot(9), '0');
assert.equal(liveKeyForSlot(10), null);
assert.equal(liveKeyForSlot(-1), null);

assert.equal(liveVoiceSlotForKey({ key: '1' }), 0);
assert.equal(liveVoiceSlotForKey({ key: '9' }), 8);
assert.equal(liveVoiceSlotForKey({ key: '0' }), 9);
assert.equal(liveVoiceSlotForKey({ key: 'q' }), -1);
assert.equal(liveVoiceSlotForKey({ key: '10' }), -1);

const baseEvent = (overrides = {}) => ({
    key: '1',
    target: null,
    repeat: false,
    isComposing: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides
});
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent()), false);
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent({ repeat: true })), true);
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent({ isComposing: true })), true);
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent({ ctrlKey: true })), true);
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent({ metaKey: true })), true);
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent({ altKey: true })), true);
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent({ shiftKey: true })), true);
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent(), { hasModal: true }), true);

assert.equal(isEditableTarget(null), false);
assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
assert.equal(isEditableTarget({ tagName: 'INPUT', type: 'text' }), true);
assert.equal(isEditableTarget({ tagName: 'INPUT', type: 'search' }), true);
assert.equal(isEditableTarget({ tagName: 'INPUT', type: 'range' }), false);
assert.equal(isEditableTarget({ tagName: 'textarea' }), true);
assert.equal(isEditableTarget({ tagName: 'SELECT' }), false);
assert.equal(isEditableTarget({ tagName: 'OPTION' }), false);
assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
assert.equal(isEditableTarget({ tagName: 'SPAN', closest: (selector) => selector.includes('contenteditable') ? {} : null }), true);
assert.equal(isEditableTarget({ tagName: 'BUTTON', closest: () => null }), false);
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent({ target: { tagName: 'INPUT' } })), true);
assert.equal(shouldIgnoreLiveKeyEvent(baseEvent({ target: { tagName: 'SELECT' } })), false);

// Controller: off by default; triggers only mapped, enabled, unguarded keys.
{
    const listeners = {};
    const doc = {
        addEventListener(type, fn) { listeners[type] = fn; },
        removeEventListener(type) { delete listeners[type]; },
        querySelector() { return null; }
    };
    const channels = [{ id: 'v1' }, { id: 'v2' }];
    let enabled = false;
    const hits = [];
    const controller = createLiveKeyboardController({
        documentRef: doc,
        getTargets: () => channels.map(channel => ({ channel })),
        onTrigger: (channel) => hits.push(channel.id),
        isEnabled: () => enabled
    });
    let prevented = false;
    const event = (overrides = {}) => baseEvent({
        preventDefault() { prevented = true; },
        ...overrides
    });

    listeners.keydown(event());
    assert.deepEqual(hits, [], 'Keys should stay inert while Live Keys is off.');

    enabled = true;
    listeners.keydown(event());
    assert.deepEqual(hits, ['v1']);
    assert.equal(prevented, true, 'A handled key should prevent default browser behavior.');

    listeners.keydown(event({ key: '2', repeat: true }));
    listeners.keydown(event({ key: 'q' }));
    listeners.keydown(event({ key: '9' }));
    assert.deepEqual(hits, ['v1'], 'Repeated, unmapped, and out-of-range keys should not trigger.');

    listeners.keydown(event({ key: '2' }));
    assert.deepEqual(hits, ['v1', 'v2']);

    let modalOpen = true;
    doc.querySelector = () => (modalOpen ? {} : null);
    listeners.keydown(event({ key: '1' }));
    assert.deepEqual(hits, ['v1', 'v2'], 'Open modals should block live triggers.');
    modalOpen = false;

    listeners.keydown(event({ key: '1', target: { tagName: 'INPUT' } }));
    assert.deepEqual(hits, ['v1', 'v2'], 'Editable targets should block live triggers.');

    controller.destroy();
    assert.equal(listeners.keydown, undefined);
}

console.log('Live Keys checks passed.');

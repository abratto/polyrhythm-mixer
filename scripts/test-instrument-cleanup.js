#!/usr/bin/env node
/**
 * Ensures every live-synthesized instrument disconnects all of its audio
 * nodes once its source nodes end, including shared buses and noise layers.
 */
import assert from 'node:assert/strict';
import { instrumentCatalog } from './instruments.js';
import { triggerInstrument } from './instruments.js';

function audioParam() {
    return {
        value: 0,
        setValueAtTime() {},
        linearRampToValueAtTime() {},
        exponentialRampToValueAtTime() {},
        cancelScheduledValues() {}
    };
}

function recordingContext() {
    const nodes = [];
    const makeNode = kind => {
        const node = {
            kind,
            frequency: audioParam(),
            Q: audioParam(),
            gain: audioParam(),
            disconnected: false,
            listeners: [],
            started: false,
            stopped: false,
            connect() {},
            disconnect() { this.disconnected = true; },
            addEventListener(type, fn) { if (type === 'ended') this.listeners.push(fn); },
            start() { this.started = true; },
            stop() { this.stopped = true; }
        };
        nodes.push(node);
        return node;
    };
    return {
        nodes,
        sampleRate: 48000,
        currentTime: 0,
        destination: {},
        createGain: () => makeNode('gain'),
        createOscillator: () => makeNode('oscillator'),
        createBiquadFilter: () => makeNode('filter'),
        createBufferSource: () => makeNode('noise'),
        createBuffer: (_, length) => ({ getChannelData: () => new Float32Array(length), duration: length / 48000 })
    };
}

function fireSourceEnded(source) {
    for (const fn of source.listeners.splice(0)) fn();
    if (typeof source.onended === 'function') source.onended();
}

for (const { value: key } of instrumentCatalog) {
    const ctx = recordingContext();
    const state = { audioCtx: ctx };
    triggerInstrument(state, key, 0, 0.5, '');
    const sources = ctx.nodes.filter(n => n.kind === 'oscillator' || n.kind === 'noise');
    assert(sources.length > 0, `${key}: live synthesis should create at least one source`);
    assert(sources.every(s => s.started), `${key}: every source should be started`);
    assert(sources.filter(s => s.kind === 'oscillator').every(s => s.stopped), `${key}: every oscillator should be stopped`);
    assert(ctx.nodes.some(n => !n.disconnected), `${key}: nodes should remain connected while sources play`);
    for (const source of sources) fireSourceEnded(source);
    const stillConnected = ctx.nodes.filter(n => !n.disconnected).map(n => n.kind);
    assert.equal(stillConnected.length, 0,
        `${key}: all audio nodes must be disconnected after its sources end (left connected: ${stillConnected.join(', ')})`);
}

console.log('Instrument cleanup checks passed.');

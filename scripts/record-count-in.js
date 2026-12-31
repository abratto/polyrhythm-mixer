export function planCountIn({ now, audioStartTime, tempo, lastScheduledQuarter, bars, startAtBeginning }) {
    const quarterDuration = 60 / tempo;
    const elapsedQuarter = (now - audioStartTime) / quarterDuration;
    const startQuarter = startAtBeginning ? 0 :
        Math.ceil((Math.max(elapsedQuarter, lastScheduledQuarter) + 0.000001) / 4) * 4;
    const beats = bars * 4;
    return {
        startTime: audioStartTime + startQuarter * quarterDuration,
        endTime: audioStartTime + (startQuarter + beats) * quarterDuration,
        quarterDuration,
        beats
    };
}

export function scheduleCountInClicks(ctx, plan, volume) {
    const output = ctx.createGain();
    output.gain.setValueAtTime(volume * 0.16, ctx.currentTime);
    output.connect(ctx.destination);
    const oscillators = new Set();
    for (let beat = 0; beat < plan.beats; beat++) {
        const time = Math.max(ctx.currentTime + 0.025, plan.startTime + beat * plan.quarterDuration);
        const oscillator = ctx.createOscillator();
        const envelope = ctx.createGain();
        oscillator.frequency.setValueAtTime(beat % 4 === 0 ? 1200 : 850, time);
        envelope.gain.setValueAtTime(1, time);
        envelope.gain.exponentialRampToValueAtTime(0.001, time + 0.05);
        oscillator.connect(envelope);
        envelope.connect(output);
        oscillators.add(oscillator);
        oscillator.onended = () => {
            oscillator.disconnect();
            envelope.disconnect();
            oscillators.delete(oscillator);
            if (!oscillators.size) output.disconnect();
        };
        oscillator.start(time);
        oscillator.stop(time + 0.05);
    }
    return {
        setVolume(value) { output.gain.setValueAtTime(value * 0.16, ctx.currentTime); },
        cancel() { oscillators.forEach(oscillator => oscillator.stop(ctx.currentTime)); }
    };
}

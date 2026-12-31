# Polyrhythm Mixer

A web-based tool for visualizing, sequencing, and mixing polyrhythms. Two interlocking gear-like wheels rotate inside a master wheel against a 4/4 beat, with interactive sequencer lanes and synthesized percussion sounds.

![6 against 4 polyrhythm visualization](images/polyrhythm-6-4.png)

## Origin

This project was inspired by earlier work at UC Berkeley's [Center for New Music and Audio Technologies (CNMAT)](https://cnmat.berkeley.edu/) by author **Alan Potosnak** and collaborators **Garo Hussenjian** and **Kit Anderson**, who built a MAX/MSP tool for creating polyrhythms for live performance. The web version preserves the same musical concepts — meter relationships, phrase structures, and phase offsets — in a portable, shareable format.

## Architecture

The **audio clock drives the visual**. The master wheel angle is computed from the Web Audio API's hardware clock (`audioCtx.currentTime`) rather than from frame deltas. A self-adjusting scheduling loop pre-schedules sounds at precise hit times ahead of the rendering thread, while `requestAnimationFrame` handles only the gear animation, step highlighting, and flash effects.

## Features

- **Polyrhythm sequencers** — Meter A and Meter B pulse lanes with individual tooth selection; each tooth lights up independently on click and triggers its own sound, gear dot, and spoke
- **Voice lanes** — The Polyrhythm area is a flat list of voices; each voice is one lane with its own Grouping, Phrase Length, Offset, pattern, instrument, and mix controls. The default voices are the 12-group pulse grid (matching the LCM frame; it follows the frame when meters change), plus the linked Meter A and Meter B groupings (e.g. 6 and 4 groups for 6 against 4). Use the **↑** / **↓** buttons beside a voice to reorder its row visually; row order never changes patterns, timing, grouping, cell detail, or mixer settings, and saved/shared rhythms keep the display order.
- **Independent groupings** — Any voice can be repointed at any divisor of the master cycle (including a single group) without affecting the others. **+ Voice** adds a voice and inherits the active voice's grouping and offset by default (its Phrase Length starts fresh at 1 cycle).
- **Dense patterns** — Large voice grids are shown in numbered step ranges. Use the previous/next arrows to inspect a range; navigating manually turns Follow off, and turning Follow back on tracks the playhead again.
- **Controls** — Open the toolbar popover for tempo, master volume, theme, rhythm actions, Follow, and Help. Click outside it or press Escape to close it.
- **Undo** — Use **Undo** (or Ctrl/Cmd-Z outside text fields) to reverse recent pattern edits, recorded takes, and voice additions, removals, or reordering. History is session-only and clears when the meter changes, a rhythm is loaded, or the mixer is reset. Reset asks for confirmation.
- **Grouping offset** — Each group cell is subdivided into its pulses; the **Offset** nudge shifts where the grouping starts within its group (e.g. the four distinct 3-against-4s of a 3-against-4 frame)
- **Per-voice cell detail** — Open a voice's collapsible rail and click **Divide** to subdivide any group cell into sub-slots (for the 12-group pulse-grid voice, each cell is one master pulse; for a 6-group voice in 6 against 4, each cell spans 2 master pulses). The editor is scoped to one voice at a time; newly added voices start atomic with every cell undivided. The cycle length, frame, and other voices stay unchanged.
- **Per-lane controls** — Instrument select, volume, solo, and mute are colocated with each sequencer
- **Live Keys performance** — Toggle **Live Keys** on to trigger Voices 1–10 from number-row keys `1`–`9` and `0` in their current visual order. Live hits use the voice's instrument and volume, bypass mute/solo like audition, flash the voice row, and never alter patterns or transport. Key hints appear beside voice labels on desktop; typing in fields and open dialogs are ignored.
- **Live recording** — Press **Rec** to start playback and capture Live Keys or touch-pad hits into each voice's grid. An optional one- or two-bar count-in provides audible clicks and a visual countdown before recording starts. Hits snap to the nearest group cell, or sub-cell halves (÷2), triplets (÷3), or quarters (÷4) chosen with **Record Snap**. **Record Timing** selects **Quantize** (exact grid) or **Preserve feel**, which stores each hit's signed early/late micro-timing offset as a fraction of its cell; offsets scale with tempo and are applied during scheduled playback. **Record Mode** overdubs into existing patterns or replaces the touched voices in the target cycle. Multi-cycle voices record across phrase cycles in timeline order; any pinned cycle view returns to AUTO when recording starts. Takes are applied when recording stops (or transport stops/pauses). Touch layouts show a compact pad strip mirroring Voices 1–10 while Live Keys is on.
- **Master Beat reference strip** — 4/4 click track displayed alongside the polyrhythm beat scheme
- **Gear visualization** — Grey 4/4 spokes, pink (A) and cyan (B) meter spokes, and magenta overlap where they land on the same tooth; colored dots mark active pulse positions
- **Voice projection** — Click a voice label (`V1`, `V2`) to project that rhythm into the active visualization. Gears, Rings, Orbit, Shapes, and Align show lane-colored hit markers; click again or use the projection chip to clear.
- **Cycle navigation** — Multi-cycle phrase support with ◀/▶ browsing and auto-follow playhead
- **Instrument tuning pages** — Interactive parameter tuning for hybrid and membrane families (`tuners/hybrid.html`, `tuners/membrane.html`)
- **Synthesized percussion** — 16 instruments generated in real-time via Web Audio API (oscillators, noise, filters)
- **Tempo control** — 20–180 BPM, quarter-note = beat
- **Save / Load / Share** — Named rhythms stored in localStorage; share links encode full state as a URL parameter
- **Responsive layout** — Works on desktop and mobile
- **Color themes** — Original, Cyberpunk, Tokyo Night, and flag-inspired palettes for Ghana, Cuba, Dominican Republic, Haiti, Puerto Rico, Jamaica, and Nigeria, with flag-aware backgrounds, accessible active controls, and distinct voice colors

## Instrument Library

All sounds are synthesized in real-time:

- **Membrane**: Bass Drum (Kick), Synth Electronic Tom, Talking Drum, Udu Clay Pot
- **Hybrid**: Bongo Low (Hembra), Bongo High (Macho), Conga Low, Conga Middle, Conga High, Conga Slap, Snare Drum, Electronic Snare, Timbale, Hand Slap, EDM Synth Kick, Djembe, Frame Drum (Tar)
- **Cajón**: Traditional Cajon Bass, Traditional Cajon Slap, Snare Cajon Bass, Snare Cajon Slap

## How to Use

1. **Pick a polyrhythm** — Select Meter A and Meter B values (2–24)
2. **Enable audio** — Press Enable Audio (required by browser autoplay policy)
3. **Tap steps** — Click steps in any voice lane in Polyrhythm. Each voice lane shows one box per group cell, with the underlying pulses visible as segments.
4. **Add voices** — In Polyrhythm, click **+ Voice** to add a voice lane. A new voice inherits the active voice's Grouping and Offset by default (Phrase Length starts at 1 cycle); change its Grouping dropdown to pick any equal division of the master cycle for that voice independently.
5. **Set the offset** — Each group box is split into its pulses; nudge **Offset** to start the grouping on a different pulse (e.g. the four distinct 3-against-4s)
6. **Layer voices** — Add as many voices as needed; each is its own track with its own pattern, instrument, and mix.
7. **Extend phrases** — Set each voice's Phrase Length to 2–8 cycles for longer repeating patterns.
8. **Choose sounds** — Each voice has its own instrument select, volume, solo, and mute. Press the speaker button beside the instrument to audition it; this enables audio and bypasses voice mute and solo while respecting voice and master volume.
9. **Play live** — Click **Live Keys** in the transport bar, then press `1`–`9` or `0` to play Voices 1–10 in their current visual order. The first key enables audio like audition; press **Live Keys** again to turn computer-keyboard triggering off. Reordering voices updates the key mapping and the keycap hints beside voice labels.
10. **Record a performance** — Press **Rec** beside Live Keys. Playback starts (and Live Keys arms automatically if needed); play with keys `1`–`9`/`0` or tap the on-screen pads on touch layouts. Open **Rec options** beside Rec to choose **Count-in**, **Record Snap**, **Record Timing**, and **Record Mode**; click outside or press Escape to close it. Count-in defaults to Off; choose 1 or 2 bars for clicks and a countdown at the current tempo before capture begins on a master-cycle boundary. If playback is already running, the countdown waits for the next available boundary; hits during the countdown are audible but not recorded. Press Rec, Stop, or Pause to cancel it. Tempo and recording settings are locked during the countdown. Hits snap to each voice's cells, or to halves/triplets/quarters of those cells. **Record Timing** chooses **Quantize** or **Preserve feel**: Preserve feel keeps the residual early/late offset relative to the snapped slot, shown as a dotted outline and tooltip on the step and applied on playback. **Record Mode** chooses **Overdub** (add to the existing pattern) or **Replace touched voices** (clear that voice's target cycle first). Hits record into the phrase cycle where they occur in the timeline, so a take can span both cycles of a 2-cycle phrase (or any longer phrase); starting recording switches pinned cycle views back to AUTO. Press **Rec** again to apply the take and keep playing, or transport Stop/Pause to apply and stop.
11. **Divide a group cell** — In a voice's **▸** rail click **Divide** (cells are that voice's equal groups — e.g. the 12-group pulse-grid voice has 12 pulse cells; a 6-group voice in 6 against 4 has 6 cells of 2 master pulses). Click a cell in its lane row (or use the mini strip / ‹ ›) to open the editor: a popover beside the cell on desktop, a bottom sheet on phones. Choose ÷2–÷8 and tap sub-slots for that one voice (slot 0 is the cell onset; `+1/3`, `+2/3`, … are extra hits inside the cell). Cell detail is stored per phrase cell, so each phrase cycle keeps its own subdivision and sub-hit pattern; newly added cycles start atomic. **Nudge cell hits ← / →** rotates all hits in the selected cell — including the cell onset — one ÷N slot earlier or later, wrapping across all slots; attached feel offsets move with their hits. **All ← / All →** applies that rotation to every cell across the whole phrase (all phrase cycles). **All groups ÷N** applies the active division to every cell across the whole phrase (all phrase cycles); **Clear cell** wipes the selected cell's subdivision, sub-hits, and feel timing (keeping its onset on the plain grid); **Clear all cells** wipes subdivisions, sub-hits, and feel timing across the whole phrase (all phrase cycles) while keeping onsets. **Copy cell** captures division, sub-hit pattern, and onset; **Paste** applies it to another cell or voice, and **Paste all** repeats it across every cell in the visible phrase cycle. Click another cell in the same or another voice lane to switch scope; **Done** exits cell-picking mode. Cell detail is stored per voice.
12. **Save or Share** — Save stores rhythms locally; Share copies a URL encoding the full state

## Groupings & Offsets

The **Polyrhythm** section header sets the *frame*: Meter A and Meter B set the master cycle to `LCM(A, B)` pulses. Below it, the voice list sequences that frame as a flat list of **voice lanes**.

Each voice lane is one voice and one **equal division** of the master cycle. Pick a group count (any divisor of the frame) and the lane shows one box per group. The default voices are a pulse-grid voice (group count = `LCM(A, B)`, following the frame) and the linked A/B voices (e.g. 6 and 4 groups for 6 against 4). **+ Voice** adds another voice inheriting the active voice's grouping and offset by default, with Phrase Length starting at 1 cycle — each voice keeps its own Grouping, phrase length, offset, instrument, and controls, independent of the others.

Each box is split into its pulses. Groups are numbered in order within each master cycle, with each number on the highlighted pulse where that group starts. The **Offset** nudge (`← 2/4 →`) slides the numbered start by one pulse, wrapping within the group without changing its number.
Voice boxes omit master beat/bar accents, keeping the pulse divisions and numbered starts visually distinct. Selected voice steps use muted, slate-blended fills so the playhead stays distinct across themes; selection borders remain bright.

- **6 against 4** → frame of 12 pulses. The 6-group lane has 2 pulses per group, so each box splits into 2 segments; the 4-group lane splits into 3.
- **3 against 4** → frame of 12 pulses. The 3-group lane has 4 pulses per group, giving **four distinct start positions** — the four "3-against-4s" (the grouping starting on pulse 1, 2, 3, or 4 of its group).

Offset is per lane, so different lanes can sit at different phases. A grouping of **1** (the whole master cycle) fires once per cycle.

## Share Links & Versioning

Share payloads are compressed (DEFLATE) and Base64URL-encoded with a `z:` prefix. Each payload carries a version number with automatic migration on load (v0 → v12). v11 stores every sequenced voice as a voice-lane entry (`p.gl`, one voice per lane; `lk:"P"` marks the pulse-grid voice, `lk:"A"/"B"` the meter voices), with `pd` subdivision counts and `sm` sub-hit masks stored per phrase cell (`groupCount × cycles` entries) so each phrase cycle keeps its own pattern. v12 adds optional sparse `ft` micro-timing triples `[cellIndex, slot, offset]` (offset as a signed fraction of a cell); older payloads load with zero offsets. Old fixed Master voices (`p.m`) migrate into a linked P voice lane; legacy multi-voice lanes split into one voice per lane; v10's shared cell detail repeats across cycles on migration, and older payloads load with undivided cells. Saved rhythms use the same format in localStorage.

## Technical Notes

- **No build step** — Plain ES modules served as a static site (GitHub Pages)
- **Audio-clock architecture** — All timing is derived from the Web Audio hardware clock; visual rendering is passive
- **Modular codebase** — `lane-ui.js`, `scheduler.js`, `render.js`, `share.js`, `instruments.js`, etc.
- **Shared synthesis data** — `instrument-data.js` is the single source of truth; both the app and tuner pages import from it
- **Per-tooth scheduling** — Each tooth in a wheel lane is independently scheduled, selected, and visualized
- **Grouping scheduling** — Grouping lanes fire on group onsets (`stepIndex ≡ phase mod groupSize`), so any group count — including a single group — fires once per cycle; the playhead derives its active step from the same helper
- **Cell-detail scheduling** — A cell `c` divided by `d` places sub-hit `k` at `(c + k/d)` cells from the cycle start (one master pulse for the pulse-grid voice, or one group cell for other voices); the scheduler offsets sub-hits from the cell onset, and rendering/projection read the same fractional position

## Running Locally

```bash
python3 -m http.server 8080
# Open http://localhost:8080
```

On phones, the arrow disclosure opens each lane's controls in a scrollable
panel; **Done** closes it. The Master Beat uses the same panels, while Meter
A and B remain visible. Pattern and timing controls remain available together.
Wider screens retain the inline controls.

## Regression Testing

```bash
npm install --save-dev playwright
npx playwright install chromium
node scripts/regression-smoke.js
```

Choose another browser engine with `BROWSER`:

```bash
npx playwright install firefox webkit
BROWSER=firefox node scripts/regression-smoke.js
BROWSER=webkit node scripts/regression-smoke.js
BROWSER=chrome node scripts/regression-smoke.js   # installed Chrome channel
BROWSER=msedge node scripts/regression-smoke.js   # installed Edge channel
```

## License

[MIT](LICENSE)

# Polyrhythm Mixer

A web-based tool for visualizing, sequencing, and mixing polyrhythms. Two interlocking gear-like wheels rotate inside a master wheel against a 4/4 beat, with interactive sequencer lanes and synthesized percussion sounds.

![6 against 4 polyrhythm visualization](images/polyrhythm-6-4.png)

## Origin

This project was inspired by earlier work at UC Berkeley's [Center for New Music and Audio Technologies (CNMAT)](https://cnmat.berkeley.edu/) by author **Alan Potosnak** and collaborators **Garo Hussenjian** and **Kit Anderson**, who built a MAX/MSP tool for creating polyrhythms for live performance. The web version preserves the same musical concepts — meter relationships, phrase structures, and phase offsets — in a portable, shareable format.

## Architecture

The **audio clock drives the visual**. The master wheel angle is computed from the Web Audio API's hardware clock (`audioCtx.currentTime`) rather than from frame deltas. A self-adjusting scheduling loop pre-schedules sounds at precise hit times ahead of the rendering thread, while `requestAnimationFrame` handles only the gear animation, step highlighting, and flash effects.

## Features

- **Polyrhythm sequencers** — Meter A and Meter B pulse lanes with individual tooth selection; each tooth lights up independently on click and triggers its own sound, gear dot, and spoke
- **Grouping voice lanes** — The Master lane plus a dynamic list of grouping lanes (equal divisions of the master cycle). Each lane is one voice, shows one step per group, and has its own grouping selector; **+ Voice** adds a new lane and **×** removes one
- **Independent groupings** — Each lane defaults to the chosen polyrhythm (e.g. 6 against 4 → 6- and 4-group lanes) and can be repointed at any divisor of the master cycle (including a single group) without affecting the others
- **Grouping offset** — Each group cell is subdivided into its pulses; the **Offset** nudge shifts where the grouping starts within its group (e.g. the four distinct 3-against-4s of a 3-against-4 frame)
- **Pulse & group-cell detail** — Open a master voice's collapsible rail and click **÷ Pulse** to divide one of its pulses into sub-slots, or open a grouping lane's voice rail and click **÷ Group** to divide any group cell (e.g. one of the 6 group cells in 6-against-4, each spanning 2 master pulses) the same way. The editor is scoped to one voice at a time; newly added voices start atomic with every cell undivided. The cycle length, frame, and other lanes stay unchanged.
- **Per-lane controls** — Instrument select, volume, solo, and mute are colocated with each sequencer
- **Master Beat reference strip** — 4/4 click track displayed alongside the polyrhythm beat scheme
- **Gear visualization** — Grey 4/4 spokes, pink (A) and cyan (B) meter spokes, and magenta overlap where they land on the same tooth; colored dots mark active pulse positions
- **Voice projection** — Click a voice label (`V1`, `V2`) to project that rhythm into the active visualization. Gears, Rings, Orbit, Shapes, and Align show lane-colored hit markers; click again or use the projection chip to clear.
- **Cycle navigation** — Multi-cycle phrase support with ◀/▶ browsing and auto-follow playhead
- **Instrument tuning pages** — Interactive parameter tuning for hybrid and membrane families (`tuners/hybrid.html`, `tuners/membrane.html`)
- **Synthesized percussion** — 16 instruments generated in real-time via Web Audio API (oscillators, noise, filters)
- **Tempo control** — 20–180 BPM, quarter-note = beat
- **Save / Load / Share** — Named rhythms stored in localStorage; share links encode full state as a URL parameter
- **Responsive layout** — Works on desktop and mobile

## Instrument Library

All sounds are synthesized in real-time:

- **Membrane**: Bass Drum (Kick), Synth Electronic Tom, Talking Drum, Udu Clay Pot
- **Hybrid**: Bongo Low (Hembra), Bongo High (Macho), Conga Low, Conga Middle, Conga High, Conga Slap, Snare Drum, Electronic Snare, Timbale, Hand Slap, EDM Synth Kick, Djembe, Frame Drum (Tar)
- **Cajón**: Traditional Cajon Bass, Traditional Cajon Slap, Snare Cajon Bass, Snare Cajon Slap

## How to Use

1. **Pick a polyrhythm** — Select Meter A and Meter B values (2–24)
2. **Enable audio** — Press Enable Audio (required by browser autoplay policy)
3. **Tap steps** — Click individual teeth in the Meter A / Meter B pulse lanes, or tap the grouping lanes in Rhythm Tracks
4. **Add grouping voice lanes** — In Rhythm Tracks, click **+ Voice** to add a lane; each lane has its own Grouping dropdown to pick any equal division of the master cycle (scoped to that lane)
5. **Set the offset** — Each group box is split into its pulses; nudge **Offset** to start the grouping on a different pulse (e.g. the four distinct 3-against-4s)
6. **Layer voices** — Click + Voice on the Master lane for layered master patterns; each grouping lane is a voice of its own
7. **Extend phrases** — Set a grouping lane's Phrase Length (or the Master) to 2–8 cycles for longer repeating patterns
8. **Choose sounds** — Each lane and voice has its own instrument select, volume, solo, and mute
9. **Divide pulses or group cells** — In a Master voice's **▸** rail click **÷ Pulse** (cells are master pulses), or in a grouping lane's voice rail click **÷ Group** (cells are that lane's equal groups — e.g. 6 cells of 2 master pulses in 6 against 4). Click a cell in its lane row (or use the mini strip / ‹ ›) to open the editor: a popover beside the cell on desktop, a bottom sheet on phones. Choose ÷2–÷8 and tap sub-slots for that one voice (slot 0 is the cell onset; `+1/3`, `+2/3`, … are extra hits inside the cell). **All pulses/groups ÷N** applies the active division to every cell in the voice; **Clear cell** wipes the selected cell's subdivision and sub-hits (keeping its onset); **Clear all cells** wipes subdivisions and sub-hits across the whole voice while keeping onsets. **Copy cell** captures division, sub-hit pattern, and onset; **Paste** applies it to another cell or voice, and **Paste all** repeats it across every cell of the scoped voice (the clipboard is shared between master pulses and group cells for the session). Click another cell in the lane or another lane to switch scope; **Done** exits cell-picking mode. Group-cell detail repeats each grouping cycle and is stored per voice.
10. **Save or Share** — Save stores rhythms locally; Share copies a URL encoding the full state

## Groupings & Offsets

The **Polyrhythm Beat Scheme** defines the *frame*: Meter A and Meter B set the master cycle to `LCM(A, B)` pulses. **Rhythm Tracks** then sequences that frame as a dynamic list of **grouping lanes**.

Each grouping lane is one voice and one **equal division** of the master cycle. Pick a group count (any divisor of the frame) and the lane shows one box per group. The default two lanes are the groupings of the chosen polyrhythm, and **+ Voice** adds more — each lane keeps its own Grouping menu, phrase length, instrument, and controls, independent of the others.

Each box is split into its pulses. Groups are numbered in order within each master cycle, with each number on the highlighted pulse where that group starts. The **Offset** nudge (`← 2/4 →`) slides the numbered start by one pulse, wrapping within the group without changing its number.
Grouping boxes omit the Master lane's beat/bar accents, keeping the pulse divisions and numbered starts visually distinct.
Selected Rhythm Tracks steps use muted, slate-blended fills so the playhead stays distinct across themes; selection borders remain bright. The Master lane playhead uses thicker, lightened theme-colored edges to remain visible over selected steps.

- **6 against 4** → frame of 12 pulses. The 6-group lane has 2 pulses per group, so each box splits into 2 segments; the 4-group lane splits into 3.
- **3 against 4** → frame of 12 pulses. The 3-group lane has 4 pulses per group, giving **four distinct start positions** — the four "3-against-4s" (the grouping starting on pulse 1, 2, 3, or 4 of its group).

Offset is per lane, so different lanes can sit at different phases. A grouping of **1** (the whole master cycle) fires once per cycle.

## Share Links & Versioning

Share payloads are compressed (DEFLATE) and Base64URL-encoded with a `z:` prefix. Each payload carries a version number with automatic migration on load (v0 → v9). v9 stores optional cell detail per master voice and per grouping-lane voice (`pd` subdivision counts and `sm` sub-hit masks); v7's shared grid migrates by copying it into each of its master voices, and older saves load with undivided cells. Saved rhythms use the same format in localStorage.

## Technical Notes

- **No build step** — Plain ES modules served as a static site (GitHub Pages)
- **Audio-clock architecture** — All timing is derived from the Web Audio hardware clock; visual rendering is passive
- **Modular codebase** — `lane-ui.js`, `scheduler.js`, `render.js`, `share.js`, `instruments.js`, etc.
- **Shared synthesis data** — `instrument-data.js` is the single source of truth; both the app and tuner pages import from it
- **Per-tooth scheduling** — Each tooth in a wheel lane is independently scheduled, selected, and visualized
- **Grouping scheduling** — Grouping lanes fire on group onsets (`stepIndex ≡ phase mod groupSize`), so any group count — including a single group — fires once per cycle; the playhead derives its active step from the same helper
- **Pulse-detail scheduling** — A master pulse `p` divided by `d` places sub-hit `k` at `(p + k/d)` pulses; the scheduler offsets sub-hits from the pulse's `hitTime`, and rendering/projection read the same fractional position

## Running Locally

```bash
python3 -m http.server 8080
# Open http://localhost:8080
```

On phones, the arrow disclosure opens each lane's controls in a scrollable
panel; **Done** closes it. The shared Rhythm Tracks controls and Master Beat
use the same panels, while Meter A and B remain visible. Pattern and timing
controls remain available together. Wider screens retain the inline controls.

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

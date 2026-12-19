# Mentat console design

The console has two screens. The Ask screen holds the question box and its examples. The Answer screen shows the answer and keyword search side by side as two tabs. Every view fits the window, and only the answer scrolls.

Alexander approved this structure as an interactive mock on 18 Dec. The mock is the `mock` section of the frontpage `mentat-dune-design`. The look came from Lynch's Dune, Indian stamps and spice markets.

## Ask screen

- The wordmark and two lines say what Mentat does: one question across code, docs and every agent session, with every claim checked on disk.
- The question box takes several lines. Its `+` button attaches a git diff, and the send button sits inside the box. Enter sends and Shift+Enter starts a new line.
- Example questions sit under the box. Each one runs a tuned lens prompt. The box shows a short question, and an unedited example is sent as its lens id (`lens` in the `/ask` body), so the server adds the full prompt. An edited example is sent as a plain question.
- The line under the examples says what is in context and opens the context panel.

## Answer screen

- The question box docks in the top bar. Clicking it opens the box and the examples, so the next question needs no trip back.
- Two tabs sit on the divider: Savant 1.4 and Keyword search. Each tab is the top half of a round rubber stamp. The name runs along the arc. The middle shows the result and what it counts: `10/10 on disk` for Savant, `0/10 found · 2.42 ms` for keyword search.
- Ink colour means the result: green when everything was found, amber when part was found, red when less than half was found. Brown means no result yet, and a faint stamp means Savant is still reading or writing.
- The selected tab is inked solid with a filled disc. The other tab is lighter ink.
- While Savant reads, the answer area says so and the packets of the shelf pulse. The answer then streams in.
- Packets in the left margin show which sources each paragraph cites. Clicking one opens that record.
- The answer ends with "Where this answer comes from". This shelf shows every entry in context as a printed packet, oldest first. A seal lands on each packet Savant cites, and a KW sticker on each packet keyword search matched. The certification stamp and the run facts (tokens, time, cache, cost) close the section.
- The Keyword search tab says how many of Savant's cited records keyword search reached. It explains why keyword search is fast and misses the evidence, then lists the matches.
- A side panel opens a record with its neighbours, the diff (view or edit), or what is in context (token cap, entry list, filter).
- Low grounding shows a red banner over the answer. An error shows what failed and a Try again button.

## Pictures are plates, words are HTML

Every picture is a raster plate in `src/assets/plates/`. `src/ui.ts` inlines each one as a `--plate-*` custom property, so the page stays one HTML response. Text, numbers and controls are live HTML or SVG set over the plates.

| Plate | What it is | Used as |
| --- | --- | --- |
| `shop.webp` | Dim spice shop interior with a hanging lamp | Ask screen backdrop, faded on the Answer screen |
| `packet-<repo>.webp` | One printed card packet per colour, with blank label panels | Shelf packets and margin notes. The repo name, tokens and day are HTML |
| `shelf.webp` | Worn teak plank | `border-image`: the ends stay intact and the middle stretches |
| `seal-ink.webp`, `seal-red.webp` | Round postmark sticker | Citation seal: found on disk, or not found |
| `kw-sticker.webp` | White price sticker | Keyword hit |
| `cert-stamp.webp` | Scalloped guilloche stamp, ink as alpha | Certification stamp, tinted by result |
| `tab-stamp.webp` | The same stamp with an empty lettering band in place of the guilloche | Tab stamps, tinted by result |

`tab-stamp.webp` comes from the cert stamp master. A script erases the guilloche band between two clean ink gaps, found per angle. Its geometry, as fractions of the 640 px plate: centre 0.497 by 0.499, clear centre radius 0.276, lettering band 0.322 to 0.420.

Packet colour follows the repo, so all sessions of one repo read at a glance: code is yellow with red, gpu-renderer red with gold, deploy-infra green with blue, telemetry-sdk indigo with white, sync-daemon maroon with gold elephants, edge-proxy orange with paisley, cli-workbench yellow with blue. Any other repo takes one of the six session prints by a stable hash.

Label geometry on a 640×816 packet: label band x 7.97%, y 28.2%, w 84.1%, h 17.9% (the code packet sits at y 25.4%, h 20.5%). Strip: x 15.6%, y 46.4%, w 68.75%, h 13.7%, with the divider at 72%. Labels are sized in container units (`cqw`) and fitted per name by canvas measurement.

## Type

- **Akshar 700** (Tall Chai, OFL): wordmark, packet labels, seal ids, stamp numerals.
- **Hind 400/500/600** (Indian Type Foundry, OFL): interface and answer text, stamp lettering.
- **Fragment Mono**: record ids, code, diffs and timings.

## Colour

Ground `#180e09`, card `#1d140e`, cream text `#f4e6cb`, muted `#a99b8f`. The send button is chili `#b3302e`. Verified ink is `#4f8a46` with numerals in `#7fd77a`. Not-found ink is `#a33c31` with numerals in `#ff8478`. Partly-found ink is `#a8792f` with numerals in `#f0b44a`. Packet ink is `#1d1611`, blended with `multiply` so the print takes the paper texture.

Focus and selection are fills, never rings.

## Motion

- A seal stamps onto a packet the first time the streamed answer cites that session (540 ms).
- Margin packets slide in once per paragraph.
- The tab stamps and the certification stamp land when the run finishes.
- Under `prefers-reduced-motion`, everything appears without movement.

## Layout

The answer column is at most 860 px wide, with margin notes in the gutter beside it. Under 1100 px the gutter narrows and the margin packets stack. Under 900 px the model label leaves the top bar. Under 700 px the docked box takes its own row, the margin packets hide, and the stamps shrink to 150 px.

The shelf packs N packets into rows: the fewest rows where each packet stays at least 96 px wide (70 px under 600 px), and at most 118 px. A row with less than 60% of the packets keeps the first row's gap instead of spreading out.

## Server contract

The client uses `GET /sessions`, `GET /record/:id` and `POST /ask`, whose SSE events are `fts`, `status`, `tick`, `delta`, `done` and `error`. None of them changed.

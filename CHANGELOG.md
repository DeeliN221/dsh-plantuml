# Changelog

## 1.5.0 — 2026-12-05

The fullscreen viewer is a camera over a vector drawing now: a phone can pinch
and drag it, it opens at a size whose labels can actually be read, and a dark
conversation surface reads as an outline drawing instead of bright blocks.

### Added

- **Pinch to zoom, drag to pan.** Two fingers on the viewer scale the drawing
  around their midpoint and carry it with them when both move; one finger drags
  it. Both are ordinary touch gestures — the previous build took the first
  pointer for a scroll-style pan and had no second-finger handling at all, so a
  phone could only use the `+` / `−` buttons, one 1.25× step at a time.
- **A readable opening.** A diagram is opened at the larger of "the whole
  drawing fits" and "its labels are at least 12 CSS px tall" (the label size is
  measured from the rendered text). A 571 px-wide sequence diagram on a 390 px
  phone used to open at 63 %, drawing its 14 px labels at 8.8 px; it now opens
  at 86 %, and `适应窗口` is still one tap away for the overview.
- **A gesture hint.** The open viewer carries `双指缩放 · 拖动平移 · 点空白关闭`
  for 3.6 s (localized both ways), so a cropped opening reads as "you can move
  this" rather than "the diagram is cut off".

### Changed

- **The viewer zooms the camera, not the element.** The clone is now a
  viewport-sized `<svg>` whose `width`/`height` attributes are dropped and whose
  `viewBox` is the camera: zoom narrows the visible user-space rectangle instead
  of laying the element out at `size × zoom`. Nothing is ever laid out larger
  than the screen, so every engine rasterises each frame at the display's own
  resolution — the drawing and its text stay vector, at 16× as much as at 100 %,
  and a 3000 px-wide diagram at 800 % no longer means a 24 000 px layout box.
- **A plain wheel pans** the camera; ctrl/⌘-wheel still zooms around the pointer.
- **Dark-mode boxes lose their fill.** The engine paints a dark palette but keeps
  every fill a diagram declares for itself, so a sketch that pins `#F7F7F7` /
  `#E8F4FF` / `#FFF4E6` boxes landed as bright blocks on a dark transcript. After
  the engine's SVG settles, every shape that carries a label (or is container
  sized) drops its fill, and the fill's hue moves onto the border — pastel fills
  are re-cut at a saturation and lightness that read as a 1px line, near-neutral
  fills stay the neutral `#c8c8c8`, and a border never drops below 1px. A
  border the diagram already coloured itself (`line:red`, a coloured
  `classBorderColor`) is kept verbatim — only the engine's neutral hairline gets
  replaced — and a shape that *covers the viewBox* is the page backdrop: it
  loses the fill without gaining a frame, while a lone box that legitimately
  fills most of a small diagram still gets its outline. Decorations that carry
  no label — arrowheads, activation bars, icons — keep their paint, and a small
  shape painted in its box's own fill (a folded note corner, a component icon)
  loses only the fill: its stroke is what draws the fold line and the icon.
- **Labels are inverse to what the reader sees.** With the fills gone, a label
  falls through to the dark surface, which is exactly where the engine's
  near-white ink already belongs.
- **The block header is a strip of icons.** `Diagram` / `Source` / `Fullscreen` /
  `Download` / `Copy source` became picture, `<>`, corners, arrow and copy glyphs
  with `title`/`aria-label` carrying the localized names, on 26×22 targets. The
  header drops from ~40px to 29px and no longer wraps — on a 300px-wide phone five
  labels used to push controls onto a second row and eat the diagram's width. The
  copy button swaps to a check glyph while the confirmation is live, and the
  download menu keeps its text labels.

### Fixed

- **A second finger no longer hijacks the pan.** The old drag state was one
  slot, so putting a second finger down replaced it and the gesture jumped; a
  pinch that loses a finger now degrades into a pan on the remaining one.
- **Tapping the backdrop still closes.** The stage is a full-screen `svg`, so
  "empty space" is now the area outside the diagram's own painted box (mapped
  through the camera), not "outside the `svg` element" — the tap-to-dismiss rule
  keeps working at every zoom.
- **Dark-mode labels swallowed by author-declared light fills.** The engine's
  dark palette paints text near-white while the fills a diagram declares for
  itself are kept verbatim, so white text sat on a near-white box: contrast
  1.0–1.13, boxes that read as empty. The outline pass above removes the cause;
  a residual pass still measures the paint behind any label that kept a
  background (a gradient, a translucent wash, a shape too small to outline) and
  recolors it to whichever of `#1f1f1f` / `#ffffff` that background supports
  better. Light mode's SVG stays byte-identical, and the fullscreen viewer plus
  both exports inherit the treatment because they all render the same stored SVG.

## 1.4.0 — 2026-12-01

Leaving the fullscreen viewer no longer depends on finding a control a narrow
viewport may have pushed off screen.

### Fixed

- **Mobile escape.** On a phone the viewer header could be wider than the
  viewport — a host stylesheet that forbids label wrapping is enough — which put
  the `✕` past the right edge while `document.body` scrolling stayed locked, so
  the only way out was to close the whole page. The header now wraps, scrolls
  sideways as a last resort, and carries the close control **first**, with a
  40×40 touch target and `env(safe-area-inset-*)` padding.
- **Back gesture.** Opening the viewer pushes exactly one history entry, so the
  platform back gesture, the back key and the browser Back button dismiss the
  viewer instead of leaving the conversation. Closing from any control unwinds
  that entry again, keeping Back meaning "the previous page".
- **Touch pan.** The viewer body sets `touch-action: none`; before, the browser
  took the drag over and a phone could not pan a zoomed diagram at all.
- **Tap to dismiss.** A touch tap on the empty space around the diagram closes
  the viewer; a tap on the diagram itself does not, and a drag still pans.

### Added

- `scripts/viewer-harness/` — a Playwright harness that renders a real diagram
  through the real client bundle and asserts the exit is reachable and working
  at 280–1280 CSS px, with and without a hostile `button{white-space:nowrap}`
  host stylesheet, covering the close control, Escape, Back and touch taps.

## 1.3.4 — 2026-11-29

Version alignment only: the runtime is byte-identical to 1.3.2.

### Changed

- `package.json` declares `1.3.4`, the version this source is deployed under in
  the GitHub Packages channel (`@deelin221/dsh-plantuml@1.3.4`). That artifact
  was produced from this tree by the fork packaging pipeline
  (`dsh-nas-stack/scripts/publish-fork.sh` + `republish-repack.sh`); against
  1.3.2 it differs only by the restamped module registration id
  (`dsh-plantuml` → `@deelin221/dsh-plantuml`, +11 bytes) and the scoped
  `name:` row in `cordis.patch.yml` (+11 bytes). No source change was lost.
- `1.3.3` was never cut by either channel: the deployment went 1.3.2 → 1.3.4
  when the scoped repack assigned a clean version over the `-zzl` build line.

### Unchanged

- `lib/`, `core/`, `vendor/`, `locale/`, the `/dsh-plantuml/**` contract and
  every rendering behaviour are identical to 1.3.2. Re-running the packaging
  pipeline on this tree reproduces the deployed 1.3.4 file for file: 40 of 41
  files byte-identical, and `package.json` differs only by an empty
  `peerDependenciesMeta` left in the artifact by an older script revision.

## 1.3.2 — 2026-11-22

Release automation only: nothing in the rendering pipeline changed.

### Changed

- `.github/workflows/publish.yml` (tag-triggered `npm publish`, always failed
  without an `NPM_TOKEN`) is replaced by `.github/workflows/release.yml`. A
  `v<major>.<minor>.<patch>` tag now verifies that `package.json` matches the
  tag, runs `npm run verify`, packs the tarball with `npm pack`, and attaches
  `dsh-plantuml-1.3.2.tgz` plus `SHA256SUMS` to a GitHub Release.
- The workflow only needs `contents: write`: no registry step, no `NPM_TOKEN`,
  no `id-token` permission.

### Unchanged

- Runtime code, engine, standard library, HTTP routes, exports and the
  `/dsh-plantuml/**` contract are the same as 1.3.1.

## 1.3.0 — 2026-11-19

The rendering pipeline moved into the shared `plantuml-core` package; this
plugin now keeps only its DSH-specific half.

### Changed

- Normalization, engine serialization, the bounded SVG cache and SVG
  sanitizing come from `/dsh-plantuml/core.js` (served by this package,
  revalidated like `engine.json`). `lib/client.js` keeps fence discovery, the
  DOM sandbox, the theme/locale wiring and every viewer/export control.
- `packages/core` is the single source; `prepack` copies it into `core/core.js`
  so the published tarball stays self-contained.

### Unchanged

- Rendering semantics, engine and standard library, route prefixes and the
  public `/dsh-plantuml/**` contract.

## 1.2.0 — 2026-11-18

Content-addressed immutable engine caching, discovery manifest, transfer compression, and byte-range serving.

### Added

- Discovery manifest at `/dsh-plantuml/engine.json` (150 bytes; `Cache-Control: no-cache` + strong `ETag`, `304` on `If-None-Match`) returning `version`, `hash`, `url`, and `stdlibBase`.
- Versioned immutable asset routes `/dsh-plantuml/<hash>/plantuml.js` and `/dsh-plantuml/<hash>/stdlib/*` with `Cache-Control: public, max-age=31536000, immutable`, where `<hash>` is the 16-hex-char SHA-256 prefix of `vendor/` contents.
- `Accept-Encoding` negotiation supporting `br` (Brotli quality 6) and `gzip` (level 9) for text/script/JSON/SVG assets >= 256 bytes, emitting `Content-Encoding`, `Vary: Accept-Encoding`, and encoding-specific strong `ETag` values (`vendor/plantuml.js`: 4,013,244 B raw -> 1,106,930 B gzip / 999,823 B br).
- `HEAD`, `If-None-Match` (`304`), and single-range `Range` (`206` + `Content-Range`, `416` when out of bounds) support. Transfer compression is disabled when `Range` is requested so byte slices always address the uncompressed asset.
- `scripts/verify-assets.mjs` (Node stdlib only) and `npm run verify` to test manifest headers, immutable headers, `304`, `206`, `416`, `HEAD`, compression sizes, compatibility paths, and path guards.

### Changed

- `lib/client.js` now fetches `/dsh-plantuml/engine.json` (`cache: 'no-cache'`) before lazy-importing the fingerprinted `plantuml.js` and setting `PLANTUML_STDLIB_BASE` to the fingerprinted `stdlib/` prefix, falling back to `/dsh-plantuml/plantuml.js` only on `404`.
- Legacy `/dsh-plantuml/plantuml.js` and `/dsh-plantuml/stdlib/*` paths remain available with `Cache-Control: no-cache`, strong `ETag`, compression, and `Range` support for backwards compatibility.

### Unchanged

- `vendor/` engine and standard library files, PlantUML rendering semantics, and runtime dependencies (zero new dependencies).

## 1.1.0 — 2026-11-13

Repackaged as a standard DSH bundle (zzl redistribution of upstream 1.0.0).

### Added

- `dsh.bundle.patch` and `dsh.manifestVersion`: the package installs through the
  Web 插件 page or `dsh plugin add`, lands in `dsh.profile.bundles`, and shows up
  in 已安装插件 with its own enable switch.
- `icon.svg`: plugin-list icon.
- `locale/zh.json`, `locale/en.json`: plugin-list title and description, exposed as
  `./locale/*.json` and `./icon` subpaths so the loader can read them.
- `README.zh.md`, install notes and the double-mount warning.

### Changed

- `package.json` gains `icon`, `files`, `engines`, repository links and a
  descriptive `description`; `private` is dropped so the package can be
  installed from this repository.

### Unchanged

- `lib/`, `vendor/` and the rendering behaviour are byte-identical to upstream
  1.0.0.

## 1.0.0

- Upstream release by [dlutcat](https://github.com/dlutcat/dsh-plantuml):
  in-chat PlantUML rendering with diagram/source switch, fullscreen viewer and
  SVG/PNG export.

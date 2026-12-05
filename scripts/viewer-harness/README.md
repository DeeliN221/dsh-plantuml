# Viewer harness

Dev-only regression harness for the fullscreen viewer: the **exit paths** and
the **camera** (pinch, drag, and the vector invariant behind a sharp zoom). It
renders real diagrams through the real client bundle in headless Chromium, then
asserts that a reader can always leave the viewer:

- the `✕` exists, is the first control in the header, has a ≥40×40 target and
  sits inside the viewport at 280 – 1280 CSS px, **with and without** a hostile
  host stylesheet (`button{white-space:nowrap}`) that forbids label wrapping;
- the `✕`, `Escape` and the platform back gesture each dismiss the viewer, and
  the page's scroll lock is restored afterwards;
- a touch tap on empty backdrop space dismisses, a touch tap on the diagram does
  not, and a drag still pans;
- closing from a control unwinds the single history entry the viewer pushed.

…and that the zoom is a camera rather than a scaled picture:

- two real touch points (dispatched over CDP; Playwright's touchscreen only
  speaks single taps) pinch the diagram larger and smaller, and dragging with
  one or two fingers moves it while the zoom holds;
- the stage `<svg>` is exactly the size of the viewer body at every zoom, `1:1`
  included, and carries no `width`/`height` attributes of its own — the invariant
  that makes each zoom level a fresh vector render instead of an upscaled
  bitmap;
- the zoom lives in the `viewBox`, which narrows as the zoom grows;
- a diagram too wide for a phone opens at a readable zoom rather than a shrunk
  fit, and `适应窗口` still returns the overview.

`harness.html` stubs the DSH module loader and mounts a fake `.md-code-block`,
so no DSH instance, session or network is involved.

## Run

```bash
cd scripts/viewer-harness
npm i --no-save playwright-core     # dev-only, not a package dependency
node server.mjs &                   # serves the plugin at http://127.0.0.1:8899/
CHROMIUM=/path/to/chrome node viewer.test.mjs
```

`CHROMIUM` points at any Chromium ≥ 115; without it the script looks for a
cached Playwright build. `HARNESS_URL` and `PLUGIN_DIR` override the target URL
and the plugin checkout, which is how the pre-fix build gets compared:

```bash
PLUGIN_DIR=/path/to/installed/dsh-plantuml node server.mjs &
node viewer.test.mjs   # fails on the pre-1.4.0 bundle: close control off-screen
```

The harness is not part of the published package (`files` in `package.json`
excludes `scripts/`).

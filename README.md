# dsh-plantuml

仓库：[DeeliN221/dsh-plantuml](https://github.com/DeeliN221/dsh-plantuml) · 安装：`dsh plugin --profile web add ./dsh-plantuml-1.5.0.tgz`（v1.5.0 Release 产物）。

<img src="icon.svg" width="56" height="56" alt="PlantUML plugin icon" align="right" />

Render PlantUML diagrams inline in the DSH chat, with a fullscreen viewer,
zoom, and SVG/PNG download. Every ` ```plantuml ` fence in a session becomes a
live diagram, and each one carries a **图片 / 代码** (diagram / source) switch so
the original text is always one click away.

Rendering happens **entirely in the browser** — no Java, no PlantUML server, no
network round trip.

## Install

This package is a standard DSH bundle (`dsh.bundle.patch` in `package.json`).

### From the Web plugin page (recommended)

Open **设置 → 插件 → 添加插件** and enter the package spec:

```
github:DeeliN221/dsh-plantuml
```

The manager installs it and registers the bundle row; enable **PlantUML 图表**.

### From the CLI

```bash
dsh plugin add github:DeeliN221/dsh-plantuml
```

`dsh plugin add` only edits the dependency list. Also add `"dsh-plantuml"` to
`dsh.profile.bundles` in the profile's `package.json`, run
`dsh plugin --profile <name> install`, then restart the DSH process. A restart
is required, not just a page reload: the node half serves
`/dsh-plantuml/core.js` and the fingerprinted engine assets.

### npm

Not published to npm yet; the GitHub spec above is the public channel. Once
published:

```bash
dsh plugin add dsh-plantuml
```

A profile that still mounts the plugin by hand — an `- id: dsh-plantuml` /
`name: 'dsh-plantuml'` row in its own `cordis.patch.yml` — must remove that row
before switching to the bundle: two mounts register the same `/dsh-plantuml`
prefix route twice, and the plugin tree fails at boot.

[中文说明](README.zh.md)

```
┌────────────────────────────────────────────────────────┐
│ PlantUML          [ 图片 | 代码 ]  全屏  下载  复制源码 │
├────────────────────────────────────────────────────────┤
│                                                        │
│      Alice ────────────► Bob: hello                    │
│      Alice ◄──────────── Bob: hi                       │
│                                                        │
└────────────────────────────────────────────────────────┘
```

## What it does

- Renders any fence tagged `plantuml`, `puml`, `uml`, `iuml`, `pu`, or `wsd`.
- Also renders a **languageless** fence when its text contains a real
  `@start…` / `@end…` pair, so pasted diagrams without a language tag still work.
- Switches per block between the rendered diagram and the exact source, with a
  copy button for the source.
- **Fullscreen viewer** (the 全屏 button, or click the diagram) with pinch-to-zoom
  and drag-to-pan on touch, plus zoom in/out, fit-to-window, 1:1 and
  ctrl/⌘-wheel zoom.
- **Readable from the first frame.** A wide diagram opens at whichever is larger:
  the whole drawing fitting the screen, or its labels at 12 CSS px — 适应窗口
  still gives the overview in one tap.
- **Vector at every zoom.** The viewer is a camera over the diagram's `viewBox`,
  so the drawing element never grows past the screen and its text stays sharp at
  1600 % as much as at 100 %.
- **Several ways out** — a `✕` that always sits at the leading edge of the header
  with a 40×40 touch target, `Esc`, the platform back gesture/key, and (on touch)
  a tap on empty space around the diagram. The header wraps on narrow screens
  instead of pushing the exit past the viewport edge.
- **Download as SVG (vector) or PNG (raster)** from the 下载 menu.
- Re-renders when you change the app theme, so diagrams match light and dark.
- Works in the chat transcript, tool results, and every other Markdown surface
  the app renders — the diagrams are found wherever the app draws a code block.

Nothing is sent anywhere: the engine and its standard library are served from
this package by the local DSH process.

![Inline diagram with its view switch and actions](docs/inline.png)

### Fullscreen viewer controls

![Fullscreen viewer zoomed to 305%](docs/fullscreen-zoom.png)

| Control | Action |
|---|---|
| `−` / `+` | Zoom out / in by one step, anchored on the viewport centre |
| 适应窗口 | Fit the diagram to the window (never enlarging past 100%) |
| 1:1 | Actual size |
| pinch | Zoom around the midpoint of the two fingers |
| drag | Pan — one finger, or both fingers moving together |
| ctrl/⌘ + wheel | Zoom around the pointer (trackpad pinch works too) |
| wheel | Pan the camera |
| `+` / `-` / `0` / `f` | Zoom in / out / actual size / fit |
| `Esc` or ✕ | Close |
| platform back | Close (the viewer pushes one history entry, so Back dismisses it instead of leaving the page) |
| tap on empty space | Close — touch pointers only, and never when the tap lands on the diagram |

The header wraps rather than overflowing, and the `✕` is the first control, so
the exit stays on screen on a phone even when a host stylesheet forbids label
wrapping or the browser is zoomed in.

### Download

![The download menu](docs/download-menu.png)

Downloads carry their own background, so a diagram drawn for the dark theme
stays readable when the file is opened or pasted onto a white page (compare
[the exported PNG](docs/exported-png.png) — a dark-theme diagram with a real
background). The file name comes from the diagram's `@startuml <name>` when it
has one.

### Export limits

- PNG is rasterized at 2× and clamped to 8192 px per side (the universally safe
  canvas box). SVG has no such limit.
- A diagram that embeds external images can taint the canvas and fail PNG
  export; the viewer says so and suggests SVG.


## How it works

Two halves, both required.

**Node half** (`lib/index.js`) serves the vendored engine and the shared
render core (`core.js`, copied in by `prepack`) from `/dsh-plantuml/**` over
the composition's `webServer`. The route is confined to
`vendor/`, only serves known script/content extensions, and answers with a
revalidation-friendly `ETag`. It is deliberately unfenced, matching the
existing `/plugins` route that serves every client bundle: a fence demanding an
`Origin` header would reject plain same-origin ESM `<script>`/`import()` GETs.
What it exposes is only the PlantUML engine this package ships — no workspace
file is reachable, and containment is checked on the resolved absolute path.

**Browser half** (`lib/client.js`) renders the diagrams. It imports the
host-agnostic `plantuml-core` from the same route; fence discovery, the engine
sandbox, theme/locale wiring and every viewer control stay in this half.

The Markdown pipeline turns every fence into a `CodeBlock` that hardcodes its
own body and exposes no render hook, so no slot or prop can turn a fence into a
diagram. This plugin therefore attaches at the DOM seam:

1. A `MutationObserver` watches for `.md-code-block` elements.
2. For each one that holds PlantUML, it **keeps the React-owned element in
   place but hides it** — React stays the sole owner of that subtree and may
   keep streaming into it freely — and inserts its own sibling surface after it.
3. That surface is treated as a pure function of the block's current source, so
   a streaming update, a re-render, or a virtualization remount all converge on
   the right diagram without ever fighting React for a node.

Detection reads the fence's real `code`/`lang` from React's fiber, because the
rendered DOM does not carry the info string: `CodeBlock` drops the
`language-*` class and shows a generic label for grammars it cannot highlight,
and PlantUML is not a syntax-highlighting grammar. When the fiber is
unavailable the DOM text is used instead.

Renders are debounced (streaming coalesces into one render once the text
settles), serialized (the engine keeps global state and lays out
asynchronously), memoized per source and theme, and sanitized before insertion.

The fullscreen viewer renders a **clone** of the block's SVG into a
body-level overlay, so zooming and panning never disturb the inline diagram. The
clone keeps no `width`/`height` of its own and is always laid out at the size of
the stage; zoom and pan move its `viewBox`, which is what makes every zoom level
a fresh vector render instead of a stretched bitmap.
Exports clone that SVG again; both formats are generated from the same
standalone markup, differing only in whether it is rasterized through a
canvas. The menu is positioned fixed and measured after unhiding, because the
inline surface sits inside the block's clipped, rounded box.

## Requirements and limits

- **No Java, no server, no network.** The engine is the official
  TeaVM-compiled build that PlantUML ships for its browser extension. Class,
  component, deployment, state, and use-case diagrams are laid out by Smetana,
  PlantUML's own port of the Graphviz algorithms, which is compiled into the
  same file.
- **Fences are detected heuristically.** A block is PlantUML when its info
  string names PlantUML, or when its text contains a matched
  `@start…`/`@end…` pair. A non-PlantUML block that happens to contain both
  would be rendered as a diagram; switch it to 代码 to read it as text.
- **A render holds the queue for at most 20 seconds**; a pathological diagram
  fails visibly instead of blocking later ones.
- **The `@start…`/`@end…` delimiters are recommended.** They are what makes a
  languageless fence detectable, and they are the only form the engine accepts
  for some diagram types.
- **The viewer is a body-level overlay.** It takes over the screen with a focus
  trap and locks page scroll while open; `Esc` and ✕ both close it, and plugin
  teardown closes it too.
- **Ctrl/⌘-wheel is intercepted inside the viewer** for zoom. That is the
  gesture's conventional meaning in a zoomable canvas; a plain wheel pans the
  camera, and the viewer body itself never scrolls.

## License

[MIT](LICENSE) © dlutcat. This repository is a redistribution maintained by
zzl: the plugin is packaged as a DSH bundle, and it adds the plugin-list icon,
the Chinese/English list metadata and the install notes. The rendering code is
unchanged.

## Third-party software

The engine under `vendor/` is PlantUML's own build, redistributed under the MIT
license. See [NOTICE.md](NOTICE.md).

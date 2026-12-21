/**
 * dsh-plantuml — browser half.
 *
 * Renders PlantUML fenced code blocks in the chat transcript as live diagrams
 * and gives each one a diagram/source view switch.
 *
 * Integration strategy. The Markdown pipeline (`@deepseek-ai/dsh-client-ui-primitives`)
 * renders every fence through one `CodeBlock` that hardcodes its own body and
 * exposes no render hook, so no slot or prop can turn a fence into a diagram.
 * This plugin therefore attaches at the DOM seam:
 *
 *   - it observes the transcript for `.md-code-block` elements,
 *   - keeps the React-owned element in place but visually hidden (React stays
 *     the sole owner of that subtree and may keep streaming into it freely),
 *   - inserts its own sibling surface after it, and
 *   - treats that surface as a pure function of the block's current source, so
 *     a streaming update, a re-render, or a virtualization remount all
 *     converge on the right diagram without ever fighting React for a node.
 *
 * Rendering uses the official TeaVM-compiled PlantUML engine
 * (https://github.com/plantuml/plantuml-for-github, MIT) loaded from the route
 * the node half serves. The engine is global-stateful and lays out
 * asynchronously, so every render is serialized through one queue.
 */

window.__ModuleLoader__.load({
	id: 'dsh-plantuml',
	factory: () => {
		var module = { exports: {} }
		var exports = module.exports

		// ── constants ───────────────────────────────────────────────────────

		/** Mirrors the prefix the node half registers. */
		const ASSET_BASE = '/dsh-plantuml/'
		const MANIFEST_URL = `${ASSET_BASE}engine.json`
		const LEGACY_ENGINE_URL = `${ASSET_BASE}plantuml.js`
		const LEGACY_STDLIB_BASE = `${ASSET_BASE}stdlib/`
		/** Host-agnostic render core, served next to the engine. */
		const CORE_URL = `${ASSET_BASE}core.js`

		const BLOCK_SELECTOR = '.md-code-block'
		const ROOT_CLASS = 'dsh-plantuml-block'
		const SANDBOX_CLASS = 'dsh-plantuml-sandbox'
		const VIEWER_CLASS = 'dsh-plantuml-viewer'
		const STYLE_ID = 'dsh-plantuml-style'
		const HIDDEN_ATTR = 'data-dsh-plantuml-hidden'
		const VIEW_ATTR = 'data-view'
		/**
		 * View values. These are the stylesheet's contract (`[data-view='…']`),
		 * not user-facing labels — the localized button text lives in STRINGS.
		 */
		const VIEW_DIAGRAM = 'diagram'
		const VIEW_CODE = 'code'
		const STATE_ATTR = 'data-state'

		/** A pathological diagram should fail visibly instead of hanging a slot in the queue. */
		const RENDER_TIMEOUT_MS = 20000
		/** DOM-quiet window after which an asynchronous engine pass is considered settled. */
		const SETTLE_MS = 60
		/** Quiet window before a changed fence is re-rendered, so streaming coalesces. */
		const SYNC_DEBOUNCE_MS = 200
		/** Rendered SVG cache, so a scrolled-away diagram remounts instantly. */
		const CACHE_LIMIT = 150

		/**
		 * Contrast ratio below which a dark-mode label counts as illegible
		 * (WCAG AA's large-text floor). Deliberately not AA's 4.5: a diagram's
		 * gray stereotype text is a legitimate 3.3:1, while the theme clash this
		 * repairs lands near 1:1.
		 */
		const MIN_LABEL_CONTRAST = 3
		/**
		 * Slack, in SVG user units, when deciding whether a shape still contains a
		 * whole label: half a pixel of glyph overhang is not a different background.
		 */
		const CONTAINMENT_SLOP = 1
		/** Neutral inks that rescue a label its own background swallowed. */
		const INK_ON_LIGHT_BACKGROUND = '#1f1f1f'
		const INK_ON_DARK_BACKGROUND = '#ffffff'
		/** Assumed surface when the canvas behind the sandbox cannot be read. */
		const DARK_CANVAS_FALLBACK = '#1f1f1f'
		/**
		 * Shapes at least this large are containers even when no label of their
		 * own lands inside them (a left-to-right class box, a frame title that
		 * straddles the border). Anything smaller — an arrowhead, an activation
		 * bar, a folded note corner — is a decoration and keeps its fill.
		 */
		const OUTLINE_MIN_AREA = 1500
		/**
		 * Stroke saturation at or above which a border counts as the diagram's own
		 * choice; below it the hairline is the engine's default and may be replaced
		 * by the hue of the fill it outlines.
		 */
		const AUTHOR_BORDER_SATURATION = 0.15
		/** With the fill gone, a border thinner than this is not a visible edge. */
		const MIN_OUTLINE_WIDTH = 1
		/** Lightness a coloured box keeps when its fill becomes a border. */
		const BORDER_LIGHTNESS = 0.66
		/** Saturation floor, so a pale fill's hue survives the move to a 1px line. */
		const BORDER_SATURATION = 0.6
		/** Saturation below which a fill counts as one of PlantUML's neutrals. */
		const BORDER_NEUTRAL_SATURATION = 0.12
		/** Border for boxes whose fill carried no hue (PlantUML's own neutrals). */
		const NEUTRAL_BORDER = '#c8c8c8'
		/**
		 * Per-channel slack when deciding that a small decoration was painted
		 * with the very fill it sits on (PlantUML's folded note corner).
		 */
		const PAINT_TOLERANCE = 8

		/**
		 * Fullscreen viewer zoom bounds and step.
		 *
		 * Zoom is a camera over the diagram's own coordinate system, not a layout
		 * size: the `<svg>` stays exactly the size of the stage and only its
		 * `viewBox` narrows, so a phone rasterises every frame at its own
		 * resolution instead of scaling up a bitmap-sized drawing.
		 */
		const MIN_ZOOM = 0.05
		const MAX_ZOOM = 16
		const ZOOM_STEP = 1.25
		/** CSS pixels a label needs before a phone reader can actually read it. */
		const READABLE_TEXT_PX = 12
		/** Inset kept around a fitted diagram, in CSS pixels. */
		const FIT_INSET = 16
		/** Raster scale for PNG export: crisp on HiDPI without hitting canvas limits. */
		const PNG_SCALE = 2
		/** Browsers cap canvas dimensions; stay inside the universally safe box. */
		const CANVAS_MAX_SIDE = 8192
		/**
		 * `history.state` key that marks the entry the viewer pushed for itself.
		 * Only the entry carrying the current viewer's id is ever popped, so a host
		 * that routes on the same history stack keeps its own entries intact.
		 */
		const HISTORY_KEY = 'dshPlantumlViewer'

		/** Fence info strings that name PlantUML outright. */
		const PUML_LANGS = new Set(['plantuml', 'puml', 'uml', 'iuml', 'pu', 'wsd', 'plantuml-svg', 'plantuml-png', 'plantuml-txt'])

		/** `@startuml` / `@enduml` and their many siblings. */
		const START_RE = /^[ \t]*@start[\w-]+/m
		const END_RE = /^[ \t]*@end[\w-]+/m

		/**
		 * Inline stroke icons for the block header.
		 *
		 * The header is a strip of controls above every diagram, so it carries
		 * icons instead of words: five localized labels are wide enough to wrap a
		 * phone header — and therefore shrink the diagram — while the meaning is
		 * still one hover (or one screen reader) away through `title`/`aria-label`.
		 */
		const ICONS = {
			diagram: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.4"/><path d="M21 15.5l-4.5-4.5L9 18"/>',
			source: '<path d="M9.5 17.5L4 12l5.5-5.5"/><path d="M14.5 6.5L20 12l-5.5 5.5"/>',
			fullscreen:
				'<path d="M4 9.5V5.5A1.5 1.5 0 0 1 5.5 4h4"/><path d="M20 9.5V5.5A1.5 1.5 0 0 0 18.5 4h-4"/><path d="M4 14.5v4A1.5 1.5 0 0 0 5.5 20h4"/><path d="M20 14.5v4a1.5 1.5 0 0 1-1.5 1.5h-4"/>',
			download: '<path d="M12 4v10"/><path d="M8 10.5l4 4 4-4"/><path d="M5 19.5h14"/>',
			copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M6.5 15H5.5A1.5 1.5 0 0 1 4 13.5v-8A1.5 1.5 0 0 1 5.5 4h8A1.5 1.5 0 0 1 15 5.5v1"/>',
			copied: '<path d="M5 12.5l4.5 4.5L19 7.5"/>'
		}

		const STRINGS = {
			zh: {
				title: 'PlantUML',
				diagram: '图片',
				source: '代码',
				diagramTitle: '显示图表',
				sourceTitle: '显示源代码',
				copy: '复制源码',
				copied: '已复制',
				loading: '正在渲染图表…',
				failed: '图表渲染失败',
				fullscreen: '全屏',
				fullscreenTitle: '全屏查看（可缩放、可下载）',
				download: '下载',
				downloadTitle: '下载图片',
				downloadSvg: '下载 SVG（矢量）',
				downloadPng: '下载 PNG（位图）',
				close: '关闭',
				zoomIn: '放大',
				zoomOut: '缩小',
				zoomFit: '适应窗口',
				zoomActual: '实际大小',
				gestureHint: '双指缩放 · 拖动平移 · 点空白关闭',
				exporting: '正在导出…',
				exportFailed: '导出失败',
				pngFailed: 'PNG 导出失败，可能是图表引用了外部图片；可改用 SVG',
				viewerLabel: 'PlantUML 图表全屏查看'
			},
			en: {
				title: 'PlantUML',
				diagram: 'Diagram',
				source: 'Source',
				diagramTitle: 'Show the rendered diagram',
				sourceTitle: 'Show the PlantUML source',
				copy: 'Copy source',
				copied: 'Copied',
				loading: 'Rendering diagram…',
				failed: 'Diagram failed to render',
				fullscreen: 'Fullscreen',
				fullscreenTitle: 'Fullscreen view — zoom and download',
				download: 'Download',
				downloadTitle: 'Download the diagram',
				downloadSvg: 'Download SVG (vector)',
				downloadPng: 'Download PNG (raster)',
				close: 'Close',
				zoomIn: 'Zoom in',
				zoomOut: 'Zoom out',
				zoomFit: 'Fit to window',
				zoomActual: 'Actual size',
				gestureHint: 'Pinch to zoom · drag to pan · tap outside to close',
				exporting: 'Exporting…',
				exportFailed: 'Export failed',
				pngFailed: 'PNG export failed — the diagram may reference external images; try SVG',
				viewerLabel: 'PlantUML diagram fullscreen view'
			}
		}

		const CSS = `
.${ROOT_CLASS} {
  box-sizing: border-box;
  margin: 8px 0;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  border-radius: 8px;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.${ROOT_CLASS} > .dsh-plantuml-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 4px 2px 9px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.06));
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, #6b7280);
  user-select: none;
}
/* The header is a strip of icon controls: compact square targets, no labels,
   so on a phone it never wraps and never eats the diagram's width. */
.${ROOT_CLASS} > .dsh-plantuml-head .dsh-plantuml-seg > button,
.${ROOT_CLASS} > .dsh-plantuml-head .dsh-plantuml-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 22px;
  padding: 0;
}
.${ROOT_CLASS} > .dsh-plantuml-head svg {
  display: block;
  width: 15px;
  height: 15px;
}
.${ROOT_CLASS} .dsh-plantuml-title { font-weight: 500; }
.${ROOT_CLASS} .dsh-plantuml-spacer { flex: 1 1 auto; }
.${ROOT_CLASS} .dsh-plantuml-seg {
  display: inline-flex;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  border-radius: 6px;
  overflow: hidden;
}
.${ROOT_CLASS} .dsh-plantuml-seg > button {
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: 18px;
  padding: 0 9px;
  cursor: pointer;
}
.${ROOT_CLASS} .dsh-plantuml-seg > button[aria-pressed='true'] {
  background: var(--dsw-alias-bg-base, rgba(128,128,128,.14));
  color: var(--dsw-alias-label-primary, inherit);
}
.${ROOT_CLASS} .dsh-plantuml-action,
.${VIEWER_CLASS} .dsh-plantuml-action {
  appearance: none;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: 18px;
  padding: 0 8px;
  cursor: pointer;
}
.${ROOT_CLASS} .dsh-plantuml-action:disabled,
.${VIEWER_CLASS} .dsh-plantuml-action:disabled { opacity: .55; cursor: default; }
.${ROOT_CLASS} .dsh-plantuml-action:hover:not(:disabled),
.${VIEWER_CLASS} .dsh-plantuml-action:hover:not(:disabled),
.${ROOT_CLASS} .dsh-plantuml-seg > button:hover {
  background: var(--dsw-alias-bg-base, rgba(128,128,128,.14));
  color: var(--dsw-alias-label-primary, inherit);
}
.${ROOT_CLASS} .dsh-plantuml-body { padding: 10px 12px; overflow: auto; }
.${ROOT_CLASS}[${VIEW_ATTR}='${VIEW_DIAGRAM}'] .dsh-plantuml-source { display: none; }
.${ROOT_CLASS}[${VIEW_ATTR}='${VIEW_CODE}'] .dsh-plantuml-canvas,
.${ROOT_CLASS}[${VIEW_ATTR}='${VIEW_CODE}'] .dsh-plantuml-note,
.${ROOT_CLASS}[${VIEW_ATTR}='${VIEW_CODE}'] .dsh-plantuml-error { display: none; }
.${ROOT_CLASS} .dsh-plantuml-canvas svg {
  display: block;
  width: var(--dsh-plantuml-inline-width, auto) !important;
  max-width: 100%;
  height: auto !important;
  font-size: inherit;
  margin: 0 auto;
}
.${ROOT_CLASS}[${STATE_ATTR}='ready'] .dsh-plantuml-canvas { cursor: zoom-in; }

/* ── inline download menu ─────────────────────────────────────────────── */
/* Positioned fixed and placed from the button's rect at open time: the
   surface sits inside the diagram block's rounded, clipped box, so an
   absolutely positioned child would be cut off at the header edge. */
.dsh-plantuml-menuwrap { display: inline-flex; }
.dsh-plantuml-menu {
  position: fixed;
  z-index: 2147482000;
  display: flex;
  flex-direction: column;
  min-width: 170px;
  padding: 4px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  border-radius: 8px;
  background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #fff));
  box-shadow: 0 8px 24px rgba(0, 0, 0, .18);
}
.dsh-plantuml-menu[hidden] { display: none; }
.dsh-plantuml-menu > button {
  appearance: none;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  text-align: left;
  padding: 5px 9px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-plantuml-menu > button:hover { background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12)); }

/* ── fullscreen viewer ────────────────────────────────────────────────── */
.${VIEWER_CLASS} {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-base, #fff);
  color: var(--dsw-alias-label-primary, inherit);
}
/* The header must never be the reason a phone cannot leave the viewer: it wraps
   instead of pushing controls past the right edge, it scrolls sideways if a
   host stylesheet forbids wrapping, and the close control leads the row so it
   survives even a clipped header. */
.${VIEWER_CLASS} > .dsh-plantuml-viewer-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  row-gap: 6px;
  flex: none;
  padding: 7px 10px;
  padding-top: max(7px, env(safe-area-inset-top, 0px));
  padding-right: max(10px, env(safe-area-inset-right, 0px));
  padding-left: max(10px, env(safe-area-inset-left, 0px));
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.06));
  font-size: 12px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary, #6b7280);
  user-select: none;
  overflow-x: auto;
}
.${VIEWER_CLASS} .dsh-plantuml-title {
  min-width: 0;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.${VIEWER_CLASS} .dsh-plantuml-spacer { flex: 1 1 auto; min-width: 0; }
/* Unmistakable exit: leading position, always at least a 40×40 touch target. */
.${VIEWER_CLASS} .dsh-plantuml-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 40px;
  min-height: 40px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 15px;
  line-height: 1;
}
.${VIEWER_CLASS} .dsh-plantuml-close:hover { background: var(--dsw-alias-bg-base, rgba(128,128,128,.14)); }
.${VIEWER_CLASS} .dsh-plantuml-zoom {
  min-width: 46px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.${VIEWER_CLASS} .dsh-plantuml-zoomgroup {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  border-radius: 6px;
  overflow: hidden;
}
.${VIEWER_CLASS} .dsh-plantuml-zoomgroup .dsh-plantuml-action { border-radius: 0; padding: 0 9px; }
.${VIEWER_CLASS} .dsh-plantuml-note-inline {
  max-width: 30vw;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-state-error-primary, #cf222e);
}
.${VIEWER_CLASS} > .dsh-plantuml-viewer-body {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  cursor: grab;
  /* One finger pans and two fingers pinch the camera, so the browser must not
     claim a touch for its own scroll or page zoom. */
  touch-action: none;
  overscroll-behavior: contain;
  user-select: none;
  -webkit-user-select: none;
}
.${VIEWER_CLASS} > .dsh-plantuml-viewer-body[data-panning] { cursor: grabbing; }
/* The stage is always exactly the viewport: the diagram keeps its native
   geometry and the camera lives in the SVG viewBox. A <svg> that is never laid
   out larger than the screen cannot be upscaled from a cached raster, which is
   what makes the zoom stay vector-sharp (labels included) on every engine. */
.${VIEWER_CLASS} .dsh-plantuml-stage {
  position: absolute;
  inset: 0;
}
.${VIEWER_CLASS} .dsh-plantuml-stage > svg {
  display: block;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
}
/* First-run affordance for the gestures: the diagram can open larger than the
   screen so that its labels are readable, and this says how to move it. */
.${VIEWER_CLASS} .dsh-plantuml-hint {
  position: absolute;
  left: 50%;
  bottom: max(18px, env(safe-area-inset-bottom, 0px));
  transform: translateX(-50%);
  max-width: min(88vw, 420px);
  padding: 6px 12px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  border-radius: 999px;
  background: var(--dsw-alias-bg-overlay, rgba(0, 0, 0, .62));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px;
  line-height: 18px;
  text-align: center;
  pointer-events: none;
  opacity: 0;
  animation: dsh-plantuml-hint-in .18s ease-out forwards;
  transition: opacity .35s ease-out;
}
.${VIEWER_CLASS} .dsh-plantuml-hint[data-fading] { opacity: 0; }
@keyframes dsh-plantuml-hint-in {
  to { opacity: 1; }
}
.${ROOT_CLASS} .dsh-plantuml-source {
  margin: 0;
  padding: 0;
  max-height: 480px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.55;
  white-space: pre;
  color: var(--dsw-alias-label-primary, inherit);
}
.${ROOT_CLASS} .dsh-plantuml-note { font-size: 12px; color: var(--dsw-alias-label-secondary, #6b7280); }
.${ROOT_CLASS} .dsh-plantuml-error {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  white-space: pre-wrap;
  color: var(--dsw-alias-state-error-primary, #cf222e);
}
.${ROOT_CLASS} .dsh-plantuml-note + .dsh-plantuml-error { margin-top: 6px; }
[${HIDDEN_ATTR}] { display: none !important; }
.${SANDBOX_CLASS} {
  position: fixed;
  left: -100000px;
  top: 0;
  width: 1600px;
  /* No height/overflow constraint: the engine owns its own geometry, and
     clipping the box risks it measuring or emitting a degenerate tree. The
     element is out of flow, off-viewport, inert, and removed after each pass. */
  pointer-events: none;
  visibility: hidden;
}
`

		// ── module state ────────────────────────────────────────────────────

		/** The engine module promise; cleared on failure so a retry can re-import. */
		let enginePromise
		/** The shared render core, loaded from this plugin's own asset route. */
		let corePromise
		let sandboxSeq = 0
		let strings = STRINGS.en
		/** The plugin's own context, captured at activation for the helpers below. */
		let context
		/** The open fullscreen viewer, if any. Only one exists at a time. */
		let activeViewer
		/** Monotonic id for the history entry each viewer pushes, so Back can tell them apart. */
		let viewerSeq = 0

		/** Clamp a number into an inclusive range. */
		function clamp(value, min, max) {
			return value < min ? min : value > max ? max : value
		}

		/** Inject the plugin stylesheet once per page. */
		function ensureStyles() {
			if (document.getElementById(STYLE_ID) !== null) return
			const style = document.createElement('style')
			style.id = STYLE_ID
			// Marks the tag as plugin-owned so the HMR driver removes it with the fiber.
			style.dataset.plugin = 'dsh-plantuml'
			style.textContent = CSS
			document.head.appendChild(style)
		}

		// ── engine access ───────────────────────────────────────────────────

		/**
		 * Discover the current fingerprinted engine URLs from the host manifest.
		 *
		 * The manifest carries `Cache-Control: no-cache` and an `ETag`, so repeat
		 * loads revalidate cheaply (304) while still picking up new hashes after a
		 * plugin upgrade. Falls back to the legacy unversioned paths only when the
		 * manifest route itself is absent (404).
		 *
		 * @returns Resolved `{ engineUrl, stdlibBase }`.
		 */
		async function resolveEngineAssets() {
			const response = await fetch(MANIFEST_URL, { cache: 'no-cache' })
			if (response.status === 404) {
				return { engineUrl: LEGACY_ENGINE_URL, stdlibBase: LEGACY_STDLIB_BASE }
			}
			if (!response.ok) {
				throw new Error(`Failed to load PlantUML manifest: HTTP ${response.status}`)
			}
			const manifest = await response.json()
			if (typeof manifest?.url !== 'string' || !manifest.url.startsWith(ASSET_BASE)) {
				throw new Error('Invalid PlantUML engine manifest')
			}
			const stdlibBase =
				typeof manifest.stdlibBase === 'string' && manifest.stdlibBase.startsWith(ASSET_BASE)
					? manifest.stdlibBase
					: LEGACY_STDLIB_BASE
			return { engineUrl: manifest.url, stdlibBase }
		}

		/**
		 * Import the vendored engine.
		 *
		 * `PLANTUML_STDLIB_BASE` must be set before the first render, not before
		 * this import: the engine resolves `themes.js`, the emoji table, and
		 * `!include` standard-library files lazily by injecting `<script>` tags
		 * relative to that base.
		 *
		 * @returns The engine module namespace.
		 */
		function loadEngine() {
			if (enginePromise !== undefined) return enginePromise
			enginePromise = resolveEngineAssets()
				.then(({ engineUrl, stdlibBase }) => {
					globalThis.PLANTUML_STDLIB_BASE = stdlibBase
					return import(engineUrl)
				})
				.catch((error) => {
					enginePromise = undefined
					throw error
				})
			return enginePromise
		}

		/**
		 * Wait until the engine has finished writing its SVG into `host`.
		 * @param host - Detached-from-layout sandbox element the engine renders into.
		 * @returns The rendered SVG element, still attached so geometry can be read.
		 */
		function waitForSvg(host) {
			return new Promise((resolve, reject) => {
				let settle
				const cleanup = () => {
					observer.disconnect()
					clearTimeout(settle)
					clearTimeout(timeout)
				}
				const finish = () => {
					const svg = host.querySelector('svg')
					if (svg === null) return
					cleanup()
					resolve(svg)
				}
				const observer = new MutationObserver(() => {
					if (host.querySelector('svg') === null) return
					clearTimeout(settle)
					settle = setTimeout(finish, SETTLE_MS)
				})
				const timeout = setTimeout(() => {
					cleanup()
					reject(new Error('PlantUML render timed out'))
				}, RENDER_TIMEOUT_MS)
				observer.observe(host, { childList: true, subtree: true, attributes: true, characterData: true })
			})
		}

		/**
		 * Parse a computed CSS color into sRGB channels.
		 *
		 * Only paints this repair can judge are accepted: `none`, `transparent`
		 * and gradients all parse as `undefined` (or with a usable alpha), so a
		 * shape painted by something other than a flat color is never mistaken
		 * for a background.
		 *
		 * @param value - A computed `fill` or `background-color` value.
		 * @returns `{ r, g, b, a }`, or undefined when the paint is not a color.
		 */
		function parseCssColor(value) {
			if (typeof value !== 'string') return undefined
			const text = value.trim().toLowerCase()
			const functional = /^rgba?\(([^)]*)\)$/.exec(text)
			if (functional !== null) {
				const parts = functional[1].split(/[\s,/]+/).filter((part) => part !== '').map(Number)
				if (parts.length < 3 || parts.slice(0, 3).some((part) => !Number.isFinite(part))) return undefined
				const alpha = parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1
				return { r: parts[0], g: parts[1], b: parts[2], a: alpha }
			}
			const hex = /^#([0-9a-f]{3,8})$/.exec(text)
			if (hex === null) return undefined
			let digits = hex[1]
			if (digits.length === 3 || digits.length === 4) {
				digits = digits
					.split('')
					.map((digit) => digit + digit)
					.join('')
			}
			if (digits.length !== 6 && digits.length !== 8) return undefined
			return {
				r: Number.parseInt(digits.slice(0, 2), 16),
				g: Number.parseInt(digits.slice(2, 4), 16),
				b: Number.parseInt(digits.slice(4, 6), 16),
				a: digits.length === 8 ? Number.parseInt(digits.slice(6, 8), 16) / 255 : 1
			}
		}

		/**
		 * WCAG 2.x relative luminance of an sRGB color.
		 * @param color - Parsed channels from {@link parseCssColor}.
		 * @returns Luminance on a 0–1 scale.
		 */
		function relativeLuminance(color) {
			/** Undo the sRGB transfer function for one 0–255 channel. */
			const linear = (channel) => {
				const scaled = channel / 255
				return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4
			}
			return 0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b)
		}

		/**
		 * WCAG 2.x contrast ratio between two opaque colors.
		 * @param first - Parsed channels.
		 * @param second - Parsed channels.
		 * @returns The ratio, from 1 (identical) to 21 (black on white).
		 */
		function contrastRatio(first, second) {
			const a = relativeLuminance(first)
			const b = relativeLuminance(second)
			return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
		}

		/**
		 * Read a computed opacity value.
		 * @param value - Computed `fill-opacity` or `opacity`.
		 * @returns The opacity, or 1 when the value is not a finite number.
		 */
		function opacityOf(value) {
			const parsed = Number.parseFloat(value ?? '')
			return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 1
		}

		/**
		 * Collect the flat-filled geometry of a rendered diagram.
		 *
		 * Only paints this pipeline can judge are kept: a translucent fill, a
		 * gradient or `none` is not a surface a label can be measured against,
		 * because whatever shows through it is what the label really sits on.
		 *
		 * @param svg - The engine's rendered SVG element.
		 * @returns Shapes with their element, channels, user-space box and area.
		 */
		function collectFillBackgrounds(svg) {
			const shapes = []
			for (const element of svg.querySelectorAll('rect, path, polygon, ellipse, circle')) {
				const style = getComputedStyle(element)
				const paint = parseCssColor(style.fill)
				const coverage =
					paint === undefined ? 0 : paint.a * opacityOf(style.fillOpacity) * opacityOf(style.opacity)
				if (paint === undefined || coverage < 0.5) continue
				let box
				try {
					box = element.getBBox()
				} catch {
					continue
				}
				if (box.width <= 0 || box.height <= 0) continue
				shapes.push({
					element,
					paint,
					box,
					area: box.width * box.height,
					stroke: parseCssColor(style.stroke),
					strokeWidth: Number.parseFloat(style.strokeWidth ?? '')
				})
			}
			return shapes
		}

		/**
		 * Find the shape that carries one label.
		 *
		 * PlantUML draws every label inside the shape it belongs to, so the
		 * background is the *smallest* flat-filled shape that contains the whole
		 * label: a frame's own fill is larger than the entities it encloses, and
		 * the page-wide background rectangle is larger still. Containment is
		 * judged on the entire label box rather than its centre, so a small light
		 * glyph merely crossing the label — an arrowhead, a diamond tip, a line
		 * decoration — cannot be mistaken for the surface behind it.
		 *
		 * @param label - The `<text>` element.
		 * @param shapes - Flat-filled geometry from {@link collectFillBackgrounds}.
		 * @returns The shape whose paint sits behind the label, or undefined.
		 */
		function backgroundBehind(label, shapes) {
			let box
			try {
				box = label.getBBox()
			} catch {
				return undefined
			}
			const left = box.x - CONTAINMENT_SLOP
			const top = box.y - CONTAINMENT_SLOP
			const right = box.x + box.width + CONTAINMENT_SLOP
			const bottom = box.y + box.height + CONTAINMENT_SLOP
			let background
			let smallest = Number.POSITIVE_INFINITY
			for (const shape of shapes) {
				const bounds = shape.box
				if (left < bounds.x || top < bounds.y) continue
				if (right > bounds.x + bounds.width || bottom > bounds.y + bounds.height) continue
				if (shape.area >= smallest) continue
				smallest = shape.area
				background = shape
			}
			return background
		}

		/**
		 * Serialize sRGB channels as an `#rrggbb` string.
		 * @param color - Parsed channels.
		 * @returns The hex colour.
		 */
		function toHex(color) {
			const channel = (value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')
			return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`
		}

		/**
		 * Convert sRGB channels to HSL.
		 * @param color - Parsed channels.
		 * @returns Hue in degrees, saturation and lightness in 0–1.
		 */
		function toHsl(color) {
			const r = color.r / 255
			const g = color.g / 255
			const b = color.b / 255
			const max = Math.max(r, g, b)
			const min = Math.min(r, g, b)
			const lightness = (max + min) / 2
			const delta = max - min
			if (delta === 0) return { h: 0, s: 0, l: lightness }
			const saturation = delta / (1 - Math.abs(2 * lightness - 1))
			const weight = max === r ? (g - b) / delta : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4
			const hue = ((weight * 60) % 360 + 360) % 360
			return { h: hue, s: saturation, l: lightness }
		}

		/**
		 * Convert HSL back to sRGB channels.
		 * @param hsl - Hue in degrees, saturation and lightness in 0–1.
		 * @returns Parsed channels.
		 */
		function fromHsl(hsl) {
			const chroma = (1 - Math.abs(2 * hsl.l - 1)) * hsl.s
			const second = chroma * (1 - Math.abs(((hsl.h / 60) % 2) - 1))
			const base = hsl.l - chroma / 2
			const [r, g, b] =
				hsl.h < 60
					? [chroma, second, 0]
					: hsl.h < 120
						? [second, chroma, 0]
						: hsl.h < 180
							? [0, chroma, second]
							: hsl.h < 240
								? [0, second, chroma]
								: hsl.h < 300
									? [second, 0, chroma]
									: [chroma, 0, second]
			return { r: (r + base) * 255, g: (g + base) * 255, b: (b + base) * 255, a: 1 }
		}

		/**
		 * Turn a box fill into the border that replaces it.
		 *
		 * The fill carries the box's meaning — the layer colours of a hand-written
		 * sketch — so the border keeps that hue rather than the author's default
		 * gray. A pale fill (a `#F7F7F7` box, a `#E8F4FF` band) would be invisible
		 * as a 1px line, so its hue is re-cut at a saturation and lightness that
		 * read against the dark canvas; a fill with no hue at all stays neutral,
		 * just lifted, so PlantUML's own default boxes remain visually quiet.
		 *
		 * @param fill - Parsed channels of the box's fill.
		 * @returns A `#rrggbb` border colour.
		 */
		function borderForFill(fill) {
			const hsl = toHsl(fill)
			if (hsl.s < BORDER_NEUTRAL_SATURATION) return NEUTRAL_BORDER
			const saturation = Math.min(0.7, Math.max(BORDER_SATURATION, hsl.s * 3))
			return toHex(fromHsl({ h: hsl.h, s: saturation, l: BORDER_LIGHTNESS }))
		}

		/**
		 * Read a border the diagram asked for itself.
		 *
		 * A neutral hairline is the engine's own default — the `#E7E7E7` frame it
		 * puts around a dark-mode entity — and outlining replaces it with the
		 * box's hue. A *coloured* border, on the other hand, is author intent
		 * (`line:red`, `classBorderColor`: whatever the sketch already said), and
		 * turning a fill into a border must not overwrite it.
		 *
		 * @param shape - A collected shape.
		 * @returns The author's border colour, or undefined when it is a default.
		 */
		function authoredBorder(shape) {
			const stroke = shape.stroke
			if (stroke === undefined || stroke.a < 0.5) return undefined
			if (toHsl(stroke).s < AUTHOR_BORDER_SATURATION) return undefined
			return toHex(stroke)
		}

		/**
		 * Read the diagram's user-space canvas box.
		 * @param svg - The engine's rendered SVG element.
		 * @returns `{ x, y, width, height }`, or undefined when the viewBox is unusable.
		 */
		function readViewBox(svg) {
			const box = (svg.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
			if (box.length !== 4 || !box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) return undefined
			return { x: box[0], y: box[1], width: box[2], height: box[3] }
		}

		/**
		 * Check whether a shape paints the whole canvas rather than a box in it.
		 *
		 * A backdrop is the drawing surface itself — the full-canvas rectangle a
		 * salt diagram carries — and is recognised by *covering the viewBox*, not
		 * by being large: a single class box or one filled package can legitimately
		 * fill most of a small diagram and must still be drawn as a box.
		 *
		 * @param shape - A collected shape.
		 * @param viewBox - The diagram's user-space box, when known.
		 * @returns True when the shape spans the whole viewBox.
		 */
		function isBackdrop(shape, viewBox) {
			if (viewBox === undefined) return false
			const slop = Math.max(2, Math.min(viewBox.width, viewBox.height) * 0.01)
			return (
				shape.box.x <= viewBox.x + slop &&
				shape.box.y <= viewBox.y + slop &&
				shape.box.x + shape.box.width >= viewBox.x + viewBox.width - slop &&
				shape.box.y + shape.box.height >= viewBox.y + viewBox.height - slop
			)
		}

		/**
		 * Find the outlined box a small decoration sits inside.
		 * @param shape - The candidate decoration.
		 * @param boxes - Boxes already outlined, in user units.
		 * @returns The smallest box whose bounds hold the shape's centre.
		 */
		function containingOutlinedBox(shape, boxes) {
			const x = shape.box.x + shape.box.width / 2
			const y = shape.box.y + shape.box.height / 2
			let found
			let smallest = Number.POSITIVE_INFINITY
			for (const box of boxes) {
				const bounds = box.box
				if (x < bounds.x || x > bounds.x + bounds.width || y < bounds.y || y > bounds.y + bounds.height) continue
				if (box.area >= smallest) continue
				smallest = box.area
				found = box
			}
			return found
		}

		/**
		 * Check whether two parsed colours are the same paint.
		 * @param first - Parsed channels.
		 * @param second - Parsed channels.
		 * @returns True when every channel agrees within {@link PAINT_TOLERANCE}.
		 */
		function samePaint(first, second) {
			return (
				Math.abs(first.r - second.r) <= PAINT_TOLERANCE &&
				Math.abs(first.g - second.g) <= PAINT_TOLERANCE &&
				Math.abs(first.b - second.b) <= PAINT_TOLERANCE
			)
		}

		/**
		 * Replace dark-mode box fills with coloured outlines.
		 *
		 * The engine's palette is dark, but the fills a diagram declares for
		 * itself are author intent and land unchanged: a sketch that pins
		 * `#F7F7F7` / `#E8F4FF` / `#FFF4E6` boxes becomes bright blocks on a dark
		 * transcript, and the near-white ink the theme pairs with them is then
		 * unreadable inside the block. Instead of keeping the blocks (or
		 * recolouring them behind the author's back), the fill of every box that
		 * carries a label is dropped: the box becomes transparent, its hue moves
		 * onto the border, and the label falls through to the surface — exactly
		 * the ink the engine already drew for a dark background.
		 *
		 * Decorations that carry no label keep their fill, so an arrowhead still
		 * reads as an arrowhead and an activation bar as a bar.
		 *
		 * @param svg - The engine's rendered SVG element, still attached to the DOM.
		 * @param host - The sandbox element the SVG was rendered into.
		 */
		function outlineFilledBoxes(svg, host) {
			const shapes = collectFillBackgrounds(svg)
			if (shapes.length === 0) return
			const viewBox = readViewBox(svg)
			const labelled = new Set()
			/** Boxes this pass outlined, used to spot wedges drawn inside one. */
			const outlined = []
			for (const label of svg.querySelectorAll('text')) {
				const background = backgroundBehind(label, shapes)
				if (background !== undefined) labelled.add(background.element)
			}

			for (const shape of shapes) {
				if (!labelled.has(shape.element) && shape.area < OUTLINE_MIN_AREA) continue
				const element = shape.element
				element.style.fill = 'none'
				element.setAttribute('fill', 'none')
				// The page's own backdrop is not a box: drop it, but do not draw a
				// frame around the whole diagram.
				if (isBackdrop(shape, viewBox)) {
					element.style.stroke = 'none'
					element.setAttribute('stroke', 'none')
					continue
				}
				const border = authoredBorder(shape) ?? borderForFill(shape.paint)
				element.style.stroke = border
				element.setAttribute('stroke', border)
				// With the fill gone the border is the only delimiter left, so the
				// hairline the engine draws around a pale box gets a floor: half a
				// pixel at a phone's diagram scale is not a visible edge.
				if (!(shape.strokeWidth >= MIN_OUTLINE_WIDTH)) element.style.strokeWidth = `${MIN_OUTLINE_WIDTH}px`
				outlined.push(shape)
			}

			// A folded note corner is a small wedge painted with the note's own fill
			// inside its corner, and a component icon is a small shape painted with
			// its box's fill; once the box is transparent both read as stray colour
			// blocks. Only the fill goes: the stroke is what draws the fold line and
			// the icon, so removing it would delete the very line the reader needs.
			for (const shape of shapes) {
				if (labelled.has(shape.element) || shape.area >= OUTLINE_MIN_AREA) continue
				const container = containingOutlinedBox(shape, outlined)
				if (container === undefined || !samePaint(shape.paint, container.paint)) continue
				shape.element.style.fill = 'none'
				shape.element.setAttribute('fill', 'none')
			}
		}

		/**
		 * Recolor the dark-mode labels that no outline could rescue.
		 *
		 * After {@link outlineFilledBoxes} most labels sit on the transparent
		 * surface, and the theme's ink is already right for it. This pass covers
		 * what is left: a label whose shape was too small to be treated as a box,
		 * a box whose fill could not be read (a gradient, a translucent wash), or
		 * a diagram that declares its own background.
		 *
		 * @param svg - The engine's rendered SVG element, still attached to the DOM.
		 * @param host - The sandbox element the SVG was rendered into.
		 */
		function repairLabelContrast(svg, host) {
			const shapes = collectFillBackgrounds(svg)
			const canvas =
				parseCssColor(resolveBackgroundColor(host)) ?? parseCssColor(DARK_CANVAS_FALLBACK) ?? undefined
			const lightInk = parseCssColor(INK_ON_LIGHT_BACKGROUND)
			const darkInk = parseCssColor(INK_ON_DARK_BACKGROUND)
			if (canvas === undefined || lightInk === undefined || darkInk === undefined) return

			for (const label of svg.querySelectorAll('text')) {
				const ink = parseCssColor(getComputedStyle(label).fill)
				if (ink === undefined) continue
				const background = backgroundBehind(label, shapes)?.paint ?? canvas
				if (contrastRatio(ink, background) >= MIN_LABEL_CONTRAST) continue
				// Whichever ink the background supports better, not a luminance guess:
				// a mid-gray surface can leave both options weak, and this still picks
				// the readable one instead of a nominally "light-background" white.
				const repaired =
					contrastRatio(lightInk, background) >= contrastRatio(darkInk, background)
						? INK_ON_LIGHT_BACKGROUND
						: INK_ON_DARK_BACKGROUND
				// Inline style outranks the presentation attribute, which is what
				// the engine wrote and what a host stylesheet could also target.
				label.style.fill = repaired
				label.setAttribute('fill', repaired)
			}
		}

		/**
		 * Render one diagram off-screen with the vendored engine.
		 *
		 * The engine mutates shared global state, so the shared core runs these
		 * calls one at a time; this function only owns the DOM sandbox, the
		 * settled-SVG detection, and the dark-mode surface treatment.
		 *
		 * @param source - Normalized PlantUML source text.
		 * @param dark - Whether the host theme is dark.
		 * @returns The engine-produced SVG markup.
		 */
		async function renderInSandbox(source, dark) {
			const engine = await loadEngine()
			const host = document.createElement('div')
			host.className = SANDBOX_CLASS
			host.id = `dsh-plantuml-sandbox-${sandboxSeq++}`
			host.setAttribute('aria-hidden', 'true')
			document.body.appendChild(host)
			try {
				engine.render(source.split('\n'), host.id, { dark })
				const svg = await waitForSvg(host)
				if (dark) {
					outlineFilledBoxes(svg, host)
					repairLabelContrast(svg, host)
				}
				return svg.outerHTML
			} finally {
				host.remove()
			}
		}

		/**
		 * Load the shared core from this plugin's own asset route.
		 *
		 * The core is host-agnostic (normalize, serialize, cache, sanitize); this
		 * module keeps only what is DSH-specific: discovering fences in the
		 * transcript and the DOM/engine plumbing above.
		 *
		 * @returns The core instance, bound to this host's engine adapter.
		 */
		function getCore() {
			if (corePromise !== undefined) return corePromise
			corePromise = import(CORE_URL)
				.then(({ createCore }) =>
					createCore({
						engine: {
							render: (source, { dark }) => renderInSandbox(source, dark)
						},
						timeoutMs: RENDER_TIMEOUT_MS,
						cacheLimit: CACHE_LIMIT
					})
				)
				.catch((error) => {
					corePromise = undefined
					throw error
				})
			return corePromise
		}

		// ── host environment ────────────────────────────────────────────────

		/** @returns The active color scheme, preferring the theme service over CSS heuristics. */
		function currentDark() {
			try {
				const snapshot = context?.get?.('theme')?.getTheme?.()
				const scheme = snapshot?.active?.colorScheme
				if (scheme === 'dark') return true
				if (scheme === 'light') return false
			} catch {
				/* fall through to the DOM heuristics */
			}
			const declared = getComputedStyle(document.documentElement).colorScheme ?? ''
			if (declared.includes('dark')) return true
			if (declared.includes('light')) return false
			return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
		}

		/** Resolve the plugin's own copy to the page language. */
		function currentStrings() {
			try {
				const snapshot = context?.get?.('locale')?.getLocale?.()
				const id = snapshot?.locale ?? snapshot?.id ?? snapshot?.active
				if (typeof id === 'string') return id.toLowerCase().startsWith('zh') ? STRINGS.zh : STRINGS.en
			} catch {
				/* fall through to the browser language */
			}
			return String(navigator.language ?? '').toLowerCase().startsWith('zh') ? STRINGS.zh : STRINGS.en
		}

		// ── reading a fence out of the DOM ──────────────────────────────────

		/**
		 * Recover the fence's props from React's fiber.
		 *
		 * The rendered DOM does not carry the fence info string: `CodeBlock` drops
		 * the `language-*` class and shows a generic label when the grammar is not
		 * highlightable, and PlantUML is not a shiki grammar. The fiber still holds
		 * the exact `code` and `lang` the Markdown renderer passed, which makes
		 * ` ```plantuml ` detectable even without `@startuml` delimiters. Every
		 * failure path is non-fatal: callers fall back to the DOM text.
		 *
		 * @param node - The `.md-code-block` element.
		 * @returns The CodeBlock props, or undefined when unavailable.
		 */
		function readFiberProps(node) {
			try {
				const key = Object.keys(node).find(
					(candidate) => candidate.startsWith('__reactFiber$') || candidate.startsWith('__reactInternalInstance$')
				)
				if (key === undefined) return undefined
				let fiber = node[key]
				for (let depth = 0; fiber != null && depth < 24; depth += 1, fiber = fiber.return) {
					const props = fiber.memoizedProps
					if (props !== null && typeof props === 'object' && typeof props.code === 'string' && 'lang' in props) return props
				}
			} catch {
				/* React internals are not a contract; treat any surprise as "unavailable" */
			}
			return undefined
		}

		/**
		 * Read the fence source and language from a rendered code block.
		 * @param block - The `.md-code-block` element.
		 * @returns The source text and the lower-cased language hint.
		 */
		function readFence(block) {
			const props = readFiberProps(block)
			const content = block.querySelector('[data-code-block-content]')
			const code = props?.code ?? content?.textContent ?? ''
			let lang = typeof props?.lang === 'string' ? props.lang : ''
			if (lang === '') {
				const banner = block.querySelector('[data-code-block-banner]')
				// The banner's first element is the info string (plain arm) or the
				// toolbar heading (card arm); the toolbar's buttons hold icons only.
				lang = banner?.firstElementChild?.textContent?.trim() ?? ''
			}
			return { code: code.replace(/\n$/, ''), lang: lang.toLowerCase() }
		}

		/**
		 * Decide whether a fence holds PlantUML.
		 * @param lang - Lower-cased fence language hint.
		 * @param code - Fence source text.
		 * @returns True when the block should render as a diagram.
		 */
		function isPlantuml(lang, code) {
			if (PUML_LANGS.has(lang)) return true
			const start = START_RE.exec(code)
			if (start === null) return false
			const end = END_RE.exec(code)
			return end !== null && end.index > start.index
		}

		// ── export ──────────────────────────────────────────────────────────

		/**
		 * Read a rendered SVG's intrinsic size.
		 *
		 * The attributes are authoritative when present; the viewBox and then the
		 * live geometry cover the cases where the engine emitted neither.
		 *
		 * @param svgEl - The rendered SVG element.
		 * @returns The intrinsic size in CSS pixels.
		 */
		function readSvgSize(svgEl) {
			const positive = (value) => {
				const parsed = Number.parseFloat(value ?? '')
				return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
			}
			let width = positive(svgEl.getAttribute('width'))
			let height = positive(svgEl.getAttribute('height'))
			if (width === undefined || height === undefined) {
				const box = (svgEl.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
				if (box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0) {
					width ??= box[2]
					height ??= box[3]
				}
			}
			if (width === undefined || height === undefined) {
				try {
					const measured = svgEl.getBBox()
					width ??= measured.width
					height ??= measured.height
				} catch {
					/* getBBox throws on a detached or unlaid-out element; fall through */
				}
			}
			return { width: width ?? 800, height: height ?? 600 }
		}

		/**
		 * Measure a rendered diagram's text size in its own user units.
		 *
		 * The viewer expresses zoom as "CSS pixels per user unit", so this is what
		 * a label measures at 100%. A median keeps one tiny stereotype label from
		 * forcing the whole diagram to open many times too large; diagrams without
		 * text fall back to PlantUML's own body size.
		 *
		 * @param svgEl - The rendered SVG element.
		 * @returns A positive font size in user units.
		 */
		function readTextSize(svgEl) {
			const sizes = []
			for (const text of svgEl.querySelectorAll('text')) {
				const size = Number.parseFloat(getComputedStyle(text).fontSize)
				if (Number.isFinite(size) && size > 0) sizes.push(size)
			}
			if (sizes.length === 0) return 13
			sizes.sort((left, right) => left - right)
			return sizes[Math.floor(sizes.length / 2)]
		}

		/**
		 * Distance between two client points.
		 * @param a - First point.
		 * @param b - Second point.
		 */
		function distance(a, b) {
			return Math.hypot(a.x - b.x, a.y - b.y)
		}

		/**
		 * Midpoint of two client points.
		 * @param a - First point.
		 * @param b - Second point.
		 */
		function midpoint(a, b) {
			return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
		}

		/**
		 * Resolve the surface color a diagram should be exported against.
		 *
		 * PlantUML draws with the palette it was asked for — light strokes for a
		 * dark theme — and emits no background of its own. Inline that is correct
		 * (the app surface shows through), but an exported file is opened
		 * elsewhere, where a transparent background would leave dark-theme strokes
		 * and text invisible on white. So exports are flattened onto the color
		 * actually painted behind the diagram.
		 *
		 * @param host - The element the diagram is displayed in.
		 * @returns A CSS color string.
		 */
		function resolveBackgroundColor(host) {
			const opaque = (value) =>
				typeof value === 'string' && value !== '' && value !== 'transparent' && !/^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/.test(value)
			for (let node = host; node instanceof Element; node = node.parentElement) {
				const color = getComputedStyle(node).backgroundColor
				if (opaque(color)) return color
			}
			return currentDark() ? '#1f1f1f' : '#ffffff'
		}

		/**
		 * Serialize a rendered SVG as a standalone document.
		 *
		 * A downloaded file is opened outside the page, so it needs the namespace
		 * declarations and explicit dimensions that an in-document `<svg>` may
		 * inherit from its surroundings. View-local sizing is dropped so the file
		 * carries its own natural geometry rather than the current zoom, and the
		 * background rect makes the palette self-contained.
		 *
		 * @param svgEl - The rendered SVG element.
		 * @param size - Its intrinsic size, from {@link readSvgSize}.
		 * @param background - CSS color to flatten onto.
		 * @returns Standalone SVG markup.
		 */
		function serializeForExport(svgEl, size, background) {
			const clone = svgEl.cloneNode(true)
			clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
			if (clone.querySelector('[xlink\\:href]') !== null) {
				clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink')
			}
			clone.removeAttribute('style')
			clone.setAttribute('width', String(Math.round(size.width)))
			clone.setAttribute('height', String(Math.round(size.height)))

			// Cover exactly the user coordinate box, which a viewBox may not anchor
			// at the origin.
			const box = (clone.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
			const [x, y, width, height] =
				box.length === 4 && box.every(Number.isFinite) ? box : [0, 0, size.width, size.height]
			const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
			rect.setAttribute('x', String(x))
			rect.setAttribute('y', String(y))
			rect.setAttribute('width', String(width))
			rect.setAttribute('height', String(height))
			rect.setAttribute('fill', background)
			clone.insertBefore(rect, clone.firstChild)

			return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}\n`
		}

		/**
		 * Rasterize SVG markup to a PNG blob.
		 *
		 * The SVG is loaded through an `<img>` rather than inlined into the page, so
		 * it cannot run script or load subresources; the canvas therefore stays
		 * untainted and `toBlob` succeeds. Diagrams that embed external images are
		 * the exception the caller reports on.
		 *
		 * @param markup - Standalone SVG markup.
		 * @param size - Intrinsic size, used as the raster's base dimensions.
		 * @param scale - Raster multiplier, clamped to the safe canvas box.
		 * @returns The encoded PNG.
		 */
		async function svgToPngBlob(markup, size, scale) {
			const bounded = Math.min(scale, CANVAS_MAX_SIDE / size.width, CANVAS_MAX_SIDE / size.height)
			const width = Math.max(1, Math.round(size.width * bounded))
			const height = Math.max(1, Math.round(size.height * bounded))

			const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }))
			try {
				const image = new Image()
				image.decoding = 'sync'
				await new Promise((resolve, reject) => {
					image.onload = () => resolve()
					image.onerror = () => reject(new Error('image decode failed'))
					image.src = url
				})

				const canvas = document.createElement('canvas')
				canvas.width = width
				canvas.height = height
				const painter = canvas.getContext('2d')
				if (painter === null) throw new Error('no 2d context')
				painter.drawImage(image, 0, 0, width, height)

				return await new Promise((resolve, reject) => {
					canvas.toBlob(
						(blob) => (blob === null ? reject(new Error('encode failed')) : resolve(blob)),
						'image/png'
					)
				})
			} finally {
				URL.revokeObjectURL(url)
			}
		}

		/**
		 * Hand a blob to the browser as a download.
		 * @param blob - The file contents.
		 * @param filename - The suggested file name.
		 */
		function downloadBlob(blob, filename) {
			const url = URL.createObjectURL(blob)
			const anchor = document.createElement('a')
			anchor.href = url
			anchor.download = filename
			anchor.rel = 'noopener'
			document.body.appendChild(anchor)
			anchor.click()
			anchor.remove()
			// Revoking immediately can cancel the download in some browsers.
			setTimeout(() => URL.revokeObjectURL(url), 30000)
		}

		/**
		 * Derive a file name from the diagram's own `@start…` name, when it has one.
		 * @param code - The PlantUML source.
		 * @param extension - File extension without the dot.
		 * @returns A safe file name.
		 */
		function diagramFileName(code, extension) {
			const named = /^[ \t]*@start[\w-]+[ \t]+(.+)$/m.exec(code)
			const raw = (named?.[1] ?? '').trim().split(/[\s{]/)[0] ?? ''
			const safe = raw.replace(/[^\w.\-\u4e00-\u9fff]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60)
			return `plantuml-${safe === '' ? 'diagram' : safe}.${extension}`
		}

		// ── fullscreen viewer ───────────────────────────────────────────────

		/** Build a header action button. */
		function actionButton(label, title) {
			const button = document.createElement('button')
			button.type = 'button'
			button.className = 'dsh-plantuml-action'
			button.textContent = label
			if (title !== undefined) button.title = title
			return button
		}

		/**
		 * Open the fullscreen diagram viewer.
		 *
		 * The viewer owns its own zoom and pan state. It renders a *clone* of the
		 * block's SVG, so zooming never disturbs the inline diagram, and it keeps
		 * the original diagram's bytes for export by asking the owner to download.
		 *
		 * @param options - The SVG to show, its intrinsic size, copy, and the
		 * owner's download routine.
		 * @returns The viewer handle.
		 */
		function openViewer(options) {
			const { svgEl, size, labels, onDownload } = options
			// One viewer at a time: a second request replaces the first. The replaced
			// viewer must not unwind history — the newcomer takes over its entry.
			if (activeViewer !== undefined) activeViewer.close({ unwindHistory: false })

			const previouslyFocused = document.activeElement
			const restoreOverflow = document.body.style.overflow
			// The diagram's own coordinate box: the viewBox it was rendered with.
			// Every camera value below is expressed in these units, so the viewer
			// never depends on how wide the inline block happened to be.
			const box = (() => {
				const parsed = (svgEl.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
				if (parsed.length === 4 && parsed.every(Number.isFinite) && parsed[2] > 0 && parsed[3] > 0) {
					return { x: parsed[0], y: parsed[1], w: parsed[2], h: parsed[3] }
				}
				return { x: 0, y: 0, w: size.width, h: size.height }
			})()
			/** Camera zoom, in CSS pixels per user unit. 1 is the diagram's own size. */
			let zoom = 1
			/** The user-space rectangle mapped onto the viewport, i.e. the viewBox. */
			let view = { x: box.x, y: box.y, w: box.w, h: box.h }
			let fitMode = false
			let closed = false
			/** Active pointers by id, in client coordinates. */
			const pointers = new Map()
			/** The gesture in progress: a one-finger pan or a two-finger pinch. */
			let gesture
			/** Set while a touch may still turn out to be a closing tap. */
			let tap
			let busy = false
			let noteTimer
			let hintTimer
			// On a phone the platform back gesture is the only universally known
			// "return"; without an entry of our own it would leave the conversation
			// instead of closing the diagram.
			const historyId = `dsh-plantuml-${Date.now().toString(36)}-${(viewerSeq += 1)}`
			let historyArmed = false
			try {
				const previousState = typeof history.state === 'object' && history.state !== null ? history.state : {}
				if (typeof previousState[HISTORY_KEY] === 'string') {
					// Replacing a viewer: reuse the entry its predecessor pushed.
					history.replaceState({ ...previousState, [HISTORY_KEY]: historyId }, '')
				} else {
					history.pushState({ ...previousState, [HISTORY_KEY]: historyId }, '')
				}
				historyArmed = true
			} catch {
				/* A host that refuses history still keeps Escape and the close control. */
			}

			const title = document.createElement('span')
			title.className = 'dsh-plantuml-title'
			title.textContent = labels.title

			const note = document.createElement('span')
			note.className = 'dsh-plantuml-note-inline'
			note.hidden = true

			const zoomOut = actionButton('−', labels.zoomOut)
			const zoomLabel = document.createElement('span')
			zoomLabel.className = 'dsh-plantuml-zoom'
			const zoomIn = actionButton('+', labels.zoomIn)
			const zoomGroup = document.createElement('div')
			zoomGroup.className = 'dsh-plantuml-zoomgroup'
			zoomGroup.append(zoomOut, zoomLabel, zoomIn)

			const fitButton = actionButton(labels.zoomFit)
			// A glyph, not the number: the live readout beside it already prints the
			// percentage, and the tooltip carries the localized name.
			const actualButton = actionButton('1:1', labels.zoomActual)
			const svgButton = actionButton(labels.downloadSvg, labels.downloadSvg)
			const pngButton = actionButton(labels.downloadPng, labels.downloadPng)
			// The exit control leads the row: a phone whose header gets clipped at
			// the right edge (zoom, host `white-space: nowrap`, a wide translation)
			// would otherwise hide the only way out.
			const closeButton = actionButton('✕', labels.close)
			closeButton.classList.add('dsh-plantuml-close')

			const spacer = document.createElement('span')
			spacer.className = 'dsh-plantuml-spacer'

			const head = document.createElement('div')
			head.className = 'dsh-plantuml-viewer-head'
			head.append(closeButton, title, note, spacer, zoomGroup, fitButton, actualButton, svgButton, pngButton)

			const stageSvg = svgEl.cloneNode(true)
			// The clone is a *window* onto the diagram, not a picture of it: without
			// its own width/height the element is fluid, so the stage's CSS size and
			// the live viewBox decide what is on screen and nothing pins the paint
			// to the diagram's pixel size.
			stageSvg.removeAttribute('width')
			stageSvg.removeAttribute('height')
			stageSvg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
			const stage = document.createElement('div')
			stage.className = 'dsh-plantuml-stage'
			stage.append(stageSvg)

			const hint = document.createElement('div')
			hint.className = 'dsh-plantuml-hint'
			hint.textContent = labels.gestureHint

			const body = document.createElement('div')
			body.className = 'dsh-plantuml-viewer-body'
			body.append(stage, hint)

			const viewer = document.createElement('div')
			viewer.className = VIEWER_CLASS
			viewer.setAttribute('role', 'dialog')
			viewer.setAttribute('aria-modal', 'true')
			viewer.setAttribute('aria-label', labels.viewerLabel)
			viewer.append(head, body)

			/** Take the gesture hint away for good, once the reader starts. */
			function dismissHint() {
				clearTimeout(hintTimer)
				if (!hint.isConnected) return
				hint.setAttribute('data-fading', '')
				setTimeout(() => hint.remove(), 400)
			}

			/** Show a transient message in the header. */
			function flash(message) {
				note.textContent = message
				note.hidden = false
				clearTimeout(noteTimer)
				noteTimer = setTimeout(() => {
					note.hidden = true
				}, 6000)
			}

			/** The stage's pixel size: the whole area the diagram has to draw in. */
			function viewport() {
				return { w: Math.max(1, body.clientWidth), h: Math.max(1, body.clientHeight) }
			}

			/** Push the camera into the SVG and refresh the readout. */
			function commitView() {
				const vp = viewport()
				zoom = vp.w / view.w
				stageSvg.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`)
				zoomLabel.textContent = `${Math.round(zoom * 100)}%`
			}

			/** Put a camera of `scale` on a user-space point. */
			function centreAt(scale, cx = box.x + box.w / 2, cy = box.y + box.h / 2) {
				const vp = viewport()
				const w = vp.w / scale
				const h = vp.h / scale
				view = { x: cx - w / 2, y: cy - h / 2, w, h }
				commitView()
			}

			/**
			 * Zoom around a point in the stage, keeping the user-space point under it
			 * fixed (the way a pinch or a wheel zoom reads).
			 *
			 * @param next - Target zoom, in CSS pixels per user unit.
			 * @param anchor - Stage point, default the viewport centre.
			 */
			function setScale(next, anchor) {
				const vp = viewport()
				const scale = clamp(next, MIN_ZOOM, MAX_ZOOM)
				const point = anchor ?? { x: vp.w / 2, y: vp.h / 2 }
				const ux = view.x + (point.x / vp.w) * view.w
				const uy = view.y + (point.y / vp.h) * view.h
				const w = vp.w / scale
				const h = vp.h / scale
				view = { x: ux - (point.x / vp.w) * w, y: uy - (point.y / vp.h) * h, w, h }
				commitView()
			}

			/** Drag the camera by a finger delta, in CSS pixels. */
			function panBy(dx, dy) {
				const vp = viewport()
				const perPixel = view.w / vp.w
				view = { x: view.x - dx * perPixel, y: view.y - dy * perPixel, w: view.w, h: view.h }
				commitView()
			}

			/**
			 * The diagram's painted box mapped into stage pixels.
			 *
			 * The stage is a viewport-sized `<svg>`, so every tap lands on an `svg`
			 * element; what separates the diagram from the empty backdrop is this
			 * box, not the element's own rectangle.
			 */
			function contentRect() {
				const vp = viewport()
				const sx = vp.w / view.w
				const sy = vp.h / view.h
				return {
					left: (box.x - view.x) * sx,
					top: (box.y - view.y) * sy,
					right: (box.x + box.w - view.x) * sx,
					bottom: (box.y + box.h - view.y) * sy
				}
			}

			/** The camera scale at which the whole diagram, plus its inset, fits. */
			function fitScale() {
				const vp = viewport()
				const availableWidth = Math.max(32, vp.w - FIT_INSET * 2)
				const availableHeight = Math.max(32, vp.h - FIT_INSET * 2)
				return Math.min(1, availableWidth / box.w, availableHeight / box.h)
			}

			/** Scale the diagram to fit the viewport, never enlarging past 100%. */
			function fit() {
				fitMode = true
				centreAt(fitScale())
			}

			/** 1:1 — one user unit per CSS pixel, the diagram's own size. */
			function actualSize() {
				fitMode = false
				setScale(1)
			}

			/** Zoom by one step, anchored on the viewport centre. */
			function zoomBy(factor) {
				fitMode = false
				setScale(zoom * factor)
			}

			/** Run one export, keeping the button honest about what is happening. */
			async function runExport(kind, button) {
				if (busy) return
				busy = true
				const original = button.textContent
				button.disabled = true
				button.textContent = labels.exporting
				try {
					await onDownload(kind)
				} catch (error) {
					flash(`${kind === 'png' ? labels.pngFailed : labels.exportFailed}: ${error?.message ?? String(error)}`)
				} finally {
					button.disabled = false
					button.textContent = original
					busy = false
				}
			}

			zoomOut.addEventListener('click', () => zoomBy(1 / ZOOM_STEP))
			zoomIn.addEventListener('click', () => zoomBy(ZOOM_STEP))
			fitButton.addEventListener('click', fit)
			actualButton.addEventListener('click', () => actualSize())
			svgButton.addEventListener('click', () => runExport('svg', svgButton))
			pngButton.addEventListener('click', () => runExport('png', pngButton))
			closeButton.addEventListener('click', () => close())

			// One finger drags the camera and two fingers pinch it. The body is also the
			// backdrop: a *touch* tap on empty space closes (a phone has no Escape key,
			// and refusing that is what leaves readers stuck), while a tap on the
			// diagram itself never closes — the image is what they are inspecting.
			body.addEventListener('pointerdown', (event) => {
				if (event.button !== 0 || event.target.closest('button') !== null) return
				dismissHint()
				pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
				body.setPointerCapture(event.pointerId)
				event.preventDefault()
				if (pointers.size === 1) {
					const rect = body.getBoundingClientRect()
					const painted = contentRect()
					const px = event.clientX - rect.left
					const py = event.clientY - rect.top
					tap = {
						x: event.clientX,
						y: event.clientY,
						touch: event.pointerType === 'touch',
						onDiagram:
							px >= painted.left && px <= painted.right && py >= painted.top && py <= painted.bottom,
						dragged: false
					}
					gesture = { mode: 'pan', last: { x: event.clientX, y: event.clientY } }
					body.setAttribute('data-panning', '')
					return
				}
				// A second pointer turns the pan into a pinch; it can never be a tap.
				const [first, second] = [...pointers.values()]
				gesture = { mode: 'pinch', spread: distance(first, second), mid: midpoint(first, second) }
				if (tap !== undefined) tap.dragged = true
			})

			body.addEventListener('pointermove', (event) => {
				if (!pointers.has(event.pointerId)) return
				pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
				if (gesture !== undefined && gesture.mode === 'pinch' && pointers.size >= 2) {
					const [first, second] = [...pointers.values()]
					const spread = distance(first, second)
					const mid = midpoint(first, second)
					const rect = body.getBoundingClientRect()
					fitMode = false
					if (spread > 0 && gesture.spread > 0) {
						setScale(zoom * (spread / gesture.spread), { x: mid.x - rect.left, y: mid.y - rect.top })
					}
					// Both fingers drifting together pans the diagram with them.
					panBy(mid.x - gesture.mid.x, mid.y - gesture.mid.y)
					gesture.spread = spread
					gesture.mid = mid
					return
				}
				if (gesture === undefined || gesture.mode !== 'pan') return
				const dx = event.clientX - gesture.last.x
				const dy = event.clientY - gesture.last.y
				gesture.last = { x: event.clientX, y: event.clientY }
				if (tap !== undefined && Math.abs(event.clientX - tap.x) + Math.abs(event.clientY - tap.y) > 8) {
					tap.dragged = true
				}
				fitMode = false
				panBy(dx, dy)
			})

			/**
			 * Drop one pointer. A pinch that loses a finger degrades into a pan; the
			 * last pointer up decides whether the whole gesture was a closing tap.
			 *
			 * @param event - The pointer event being ended.
			 * @param cancelled - True when the platform took the pointer away.
			 */
			function endPointer(event, cancelled) {
				if (!pointers.has(event.pointerId)) return
				pointers.delete(event.pointerId)
				try {
					body.releasePointerCapture(event.pointerId)
				} catch {
					/* the pointer may already be gone */
				}
				if (pointers.size > 0) {
					const [rest] = [...pointers.values()]
					gesture = { mode: 'pan', last: rest }
					return
				}
				body.removeAttribute('data-panning')
				gesture = undefined
				const closedTap = tap
				tap = undefined
				if (!cancelled && closedTap !== undefined && closedTap.touch && !closedTap.dragged && !closedTap.onDiagram) {
					close()
				}
			}
			body.addEventListener('pointerup', (event) => endPointer(event, false))
			body.addEventListener('pointercancel', (event) => endPointer(event, true))

			// Ctrl/Cmd + wheel (and trackpad pinch, which arrives the same way) zooms
			// around the pointer; a plain wheel pans the camera, since the stage is not
			// a scroll container any more.
			body.addEventListener(
				'wheel',
				(event) => {
					event.preventDefault()
					dismissHint()
					const rect = body.getBoundingClientRect()
					fitMode = false
					if (!event.ctrlKey && !event.metaKey) {
						panBy(-event.deltaX, -event.deltaY)
						return
					}
					setScale(zoom * (event.deltaY < 0 ? 1.12 : 1 / 1.12), {
						x: event.clientX - rect.left,
						y: event.clientY - rect.top
					})
				},
				{ passive: false }
			)

			/** Keep Tab inside the dialog while it owns the screen. */
			function trapFocus(event) {
				const focusable = [...viewer.querySelectorAll('button:not(:disabled)')]
				if (focusable.length === 0) return
				const first = focusable[0]
				const last = focusable[focusable.length - 1]
				if (event.shiftKey && document.activeElement === first) {
					event.preventDefault()
					last.focus()
				} else if (!event.shiftKey && document.activeElement === last) {
					event.preventDefault()
					first.focus()
				}
			}

			function onKeyDown(event) {
				if (event.key === 'Escape') {
					// Capture phase: the viewer owns Escape while it is open.
					event.preventDefault()
					event.stopPropagation()
					close()
					return
				}
				if (event.key === 'Tab') {
					trapFocus(event)
					return
				}
				const target = event.target
				if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
				if (event.key === '+' || event.key === '=') {
					event.preventDefault()
					zoomBy(ZOOM_STEP)
				} else if (event.key === '-' || event.key === '_') {
					event.preventDefault()
					zoomBy(1 / ZOOM_STEP)
				} else if (event.key === '0') {
					event.preventDefault()
					actualSize()
				} else if (event.key === 'f' || event.key === 'F') {
					event.preventDefault()
					fit()
				}
			}

			/** A rotation or a window resize keeps the camera on the same detail. */
			function onResize() {
				if (fitMode) {
					fit()
					return
				}
				const cx = view.x + view.w / 2
				const cy = view.y + view.h / 2
				centreAt(zoom, cx, cy)
			}

			/**
			 * The platform dismissed the viewer (back gesture, back key, browser
			 * Back button). The entry is already gone, so only the DOM is left.
			 */
			function onPopState() {
				if (closed) return
				historyArmed = false
				close()
			}

			function close({ unwindHistory = true } = {}) {
				if (closed) return
				closed = true
				document.removeEventListener('keydown', onKeyDown, true)
				window.removeEventListener('resize', onResize)
				window.removeEventListener('popstate', onPopState)
				clearTimeout(noteTimer)
				viewer.remove()
				document.body.style.overflow = restoreOverflow
				// Closed from one of our own controls while the pushed entry is still
				// current: drop it, so Back keeps meaning "the previous page".
				if (unwindHistory && historyArmed) {
					historyArmed = false
					try {
						if (history.state !== null && history.state[HISTORY_KEY] === historyId) history.back()
					} catch {
						/* the entry is unreachable; nothing to unwind */
					}
				}
				historyArmed = false
				if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) previouslyFocused.focus()
				if (activeViewer === handle) activeViewer = undefined
			}

			document.body.style.overflow = 'hidden'
			document.body.append(viewer)
			document.addEventListener('keydown', onKeyDown, true)
			window.addEventListener('resize', onResize)
			window.addEventListener('popstate', onPopState)
			// Open where the labels are readable. Fitting a wide diagram to a phone
			// renders its 14 px text at four or five pixels, which is what made the
			// old viewer start unreadable and need six taps before a word could be
			// read; `适应窗口` is still one tap away for the overview.
			const legible = clamp(READABLE_TEXT_PX / readTextSize(svgEl), MIN_ZOOM, MAX_ZOOM)
			const whole = fitScale()
			fitMode = legible <= whole
			centreAt(Math.max(whole, legible))
			hintTimer = setTimeout(dismissHint, 3600)
			closeButton.focus()

			const handle = { close, viewer }
			activeViewer = handle
			return handle
		}

		// ── the per-block surface ───────────────────────────────────────────

		/**
		 * Paint an icon-only button without losing its accessible name.
		 * @param button - The button element.
		 * @param icon - Markup from {@link ICONS}.
		 * @param label - Localized action name, used as `title` and `aria-label`.
		 */
		function setIconButton(button, icon, label) {
			button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${icon}</svg>`
			button.setAttribute('aria-label', label)
			button.title = label
		}

		/**
		 * Build the sibling surface that replaces a code block visually.
		 * @param code - The fence source, shown by the source view.
		 * @param onCopy - Copy-button handler.
		 * @returns The wrapper element plus the nodes the controller mutates.
		 */
		function buildSurface(code, onCopy) {
			const title = document.createElement('span')
			title.className = 'dsh-plantuml-title'
			title.textContent = strings.title

			const diagramButton = document.createElement('button')
			diagramButton.type = 'button'
			const sourceButton = document.createElement('button')
			sourceButton.type = 'button'
			const segment = document.createElement('div')
			segment.className = 'dsh-plantuml-seg'
			segment.append(diagramButton, sourceButton)

			const copyButton = document.createElement('button')
			copyButton.type = 'button'
			copyButton.className = 'dsh-plantuml-action'
			copyButton.addEventListener('click', onCopy)

			const fullscreenButton = document.createElement('button')
			fullscreenButton.type = 'button'
			fullscreenButton.className = 'dsh-plantuml-action'

			// Download is a two-choice action, so it opens a small menu rather than
			// growing the header with one button per format.
			const downloadButton = document.createElement('button')
			downloadButton.type = 'button'
			downloadButton.className = 'dsh-plantuml-action'
			downloadButton.setAttribute('aria-haspopup', 'menu')
			downloadButton.setAttribute('aria-expanded', 'false')

			const svgItem = document.createElement('button')
			svgItem.type = 'button'
			svgItem.setAttribute('role', 'menuitem')
			const pngItem = document.createElement('button')
			pngItem.type = 'button'
			pngItem.setAttribute('role', 'menuitem')

			const menu = document.createElement('div')
			menu.className = 'dsh-plantuml-menu'
			menu.setAttribute('role', 'menu')
			menu.hidden = true
			menu.append(svgItem, pngItem)

			const menuWrap = document.createElement('div')
			menuWrap.className = 'dsh-plantuml-menuwrap'
			menuWrap.append(downloadButton, menu)

			const spacer = document.createElement('span')
			spacer.className = 'dsh-plantuml-spacer'

			const head = document.createElement('div')
			head.className = 'dsh-plantuml-head'
			head.append(title, spacer, segment, fullscreenButton, menuWrap, copyButton)

			const canvas = document.createElement('div')
			canvas.className = 'dsh-plantuml-canvas'

			const note = document.createElement('div')
			note.className = 'dsh-plantuml-note'
			note.textContent = strings.loading

			const error = document.createElement('div')
			error.className = 'dsh-plantuml-error'
			error.hidden = true

			const source = document.createElement('pre')
			source.className = 'dsh-plantuml-source'
			const sourceCode = document.createElement('code')
			sourceCode.textContent = `${code}\n`
			source.append(sourceCode)

			const body = document.createElement('div')
			body.className = 'dsh-plantuml-body'
			body.append(canvas, note, error, source)

			const wrapper = document.createElement('div')
			wrapper.className = ROOT_CLASS
			wrapper.append(head, body)

			return {
				wrapper,
				diagramButton,
				sourceButton,
				copyButton,
				fullscreenButton,
				downloadButton,
				svgItem,
				pngItem,
				menu,
				canvas,
				note,
				error,
				sourceCode
			}
		}

		/**
		 * Mount one diagram surface for a code block.
		 * @param block - The `.md-code-block` element to take over.
		 * @returns The controller for the new surface.
		 */
		function mount(block) {
			let code = ''
			// Every block opens on its diagram; the switch is per block and never
			// leaks into the next one, so a new diagram always shows its picture.
			let view = VIEW_DIAGRAM
			let status = 'loading'
			let svg = ''
			let errorText = ''
			let copied = false
			/** Guards against a slow render overwriting a newer one. */
			let generation = 0
			let copiedTimer
			let syncTimer
			let pendingDark
			/** Set while the download menu is open, so its document listener is paired. */
			let menuOpen = false

			const surface = buildSurface('', () => {
				navigator.clipboard?.writeText(code).then(
					() => {
						copied = true
						clearTimeout(copiedTimer)
						copiedTimer = setTimeout(() => {
							copied = false
							paint()
						}, 1200)
						paint()
					},
					() => {}
				)
			})

			surface.diagramButton.addEventListener('click', () => setView(VIEW_DIAGRAM))
			surface.sourceButton.addEventListener('click', () => setView(VIEW_CODE))

			/** @returns The currently rendered SVG, when there is one. */
			function currentSvg() {
				const element = surface.canvas.querySelector('svg')
				return element instanceof SVGSVGElement ? element : undefined
			}

			/**
			 * Export the block's current diagram.
			 * @param kind - `'svg'` for vector markup, `'png'` for a raster.
			 */
			async function downloadDiagram(kind) {
				const element = currentSvg()
				if (element === undefined) throw new Error(strings.failed)
				const size = readSvgSize(element)
				const markup = serializeForExport(element, size, resolveBackgroundColor(surface.canvas))
				if (kind === 'svg') {
					downloadBlob(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }), diagramFileName(code, 'svg'))
					return
				}
				downloadBlob(await svgToPngBlob(markup, size, PNG_SCALE), diagramFileName(code, 'png'))
			}

			/** Show the block's diagram in the fullscreen viewer. */
			function openFullscreen() {
				const element = currentSvg()
				if (element === undefined) return
				closeMenu()
				openViewer({
					svgEl: element,
					size: readSvgSize(element),
					labels: strings,
					onDownload: downloadDiagram
				})
			}

			/** Open or close the format menu. */
			function toggleMenu(next) {
				const open = next ?? surface.menu.hidden
				// Unhide before measuring: a hidden element reports a zero rect, which
				// would defeat the flip and clamping below.
				surface.menu.hidden = !open
				if (open) positionMenu()
				surface.downloadButton.setAttribute('aria-expanded', String(open))
				if (open === menuOpen) return
				menuOpen = open
				if (open) {
					document.addEventListener('pointerdown', onDocumentPointerDown, true)
					document.addEventListener('keydown', onMenuKeyDown, true)
					window.addEventListener('resize', closeMenu)
					// The menu is anchored to a fixed rect, so a scroll would strand it.
					window.addEventListener('scroll', closeMenu, true)
				} else {
					document.removeEventListener('pointerdown', onDocumentPointerDown, true)
					document.removeEventListener('keydown', onMenuKeyDown, true)
					window.removeEventListener('resize', closeMenu)
					window.removeEventListener('scroll', closeMenu, true)
				}
			}

			/**
			 * Place the open menu under its button, flipping above when the viewport
			 * bottom is too close, and keeping it inside both horizontal edges.
			 */
			function positionMenu() {
				const menu = surface.menu
				const anchor = surface.downloadButton.getBoundingClientRect()
				menu.style.top = '0px'
				menu.style.left = '0px'
				const box = menu.getBoundingClientRect()
				const margin = 6
				const below = anchor.bottom + margin
				const flip = below + box.height > window.innerHeight - margin && anchor.top - margin - box.height > margin
				const left = clamp(anchor.right - box.width, margin, Math.max(margin, window.innerWidth - box.width - margin))
				menu.style.left = `${Math.round(left)}px`
				menu.style.top = `${Math.round(flip ? anchor.top - margin - box.height : below)}px`
			}

			function closeMenu() {
				if (menuOpen) toggleMenu(false)
			}

			/** Any press outside the menu dismisses it. */
			function onDocumentPointerDown(event) {
				if (event.target instanceof Node && surface.wrapper.contains(event.target)) return
				closeMenu()
			}

			function onMenuKeyDown(event) {
				if (event.key === 'Escape') {
					event.preventDefault()
					event.stopPropagation()
					closeMenu()
					surface.downloadButton.focus()
				}
			}

			surface.fullscreenButton.addEventListener('click', openFullscreen)
			surface.downloadButton.addEventListener('click', () => toggleMenu())
			surface.svgItem.addEventListener('click', () => {
				closeMenu()
				// The viewer reports export failures in its own header; inline has no
				// such surface, so a failure there is silent by design.
				Promise.resolve(downloadDiagram('svg')).catch(() => {})
			})
			surface.pngItem.addEventListener('click', () => {
				closeMenu()
				Promise.resolve(downloadDiagram('png')).catch(() => {})
			})
			// Clicking the diagram itself is the shortcut everyone tries first.
			surface.canvas.addEventListener('click', () => {
				if (status !== 'ready') return
				const selection = window.getSelection()
				if (selection !== null && !selection.isCollapsed) return
				openFullscreen()
			})

			/** Switch between the rendered diagram and the source text. */
			function setView(next) {
				view = next
				surface.wrapper.setAttribute(VIEW_ATTR, next)
				paint()
			}

			/** Reflect the current state into the surface. */
			function paint() {
				const showDiagram = view === VIEW_DIAGRAM
				surface.wrapper.setAttribute(VIEW_ATTR, view)
				surface.diagramButton.setAttribute('aria-pressed', String(showDiagram))
				surface.sourceButton.setAttribute('aria-pressed', String(!showDiagram))
				setIconButton(surface.diagramButton, ICONS.diagram, strings.diagramTitle)
				setIconButton(surface.sourceButton, ICONS.source, strings.sourceTitle)
				setIconButton(
					surface.copyButton,
					copied ? ICONS.copied : ICONS.copy,
					copied ? strings.copied : strings.copy
				)
				setIconButton(surface.fullscreenButton, ICONS.fullscreen, strings.fullscreenTitle)
				setIconButton(surface.downloadButton, ICONS.download, strings.downloadTitle)
				surface.svgItem.textContent = strings.downloadSvg
				surface.pngItem.textContent = strings.downloadPng
				// Export and fullscreen both need a finished diagram.
				const hasDiagram = status === 'ready'
				surface.fullscreenButton.disabled = !hasDiagram
				surface.downloadButton.disabled = !hasDiagram
				surface.wrapper.setAttribute(STATE_ATTR, status)

				surface.note.hidden = status !== 'loading'
				if (status === 'loading') surface.note.textContent = strings.loading
				surface.error.hidden = status !== 'error'
				surface.error.textContent = status === 'error' ? errorText : ''
				surface.canvas.hidden = status !== 'ready'
			}

			/** Ask the shared core for this block's diagram. */
			function render(nextCode, dark) {
				generation += 1
				const mine = generation
				code = nextCode
				surface.sourceCode.textContent = `${code}\n`

				status = 'loading'
				errorText = ''
				surface.canvas.innerHTML = ''
				paint()

				getCore().then(
					(core) =>
						core.render(code, { dark }).then(
							(result) => {
								if (mine !== generation) return
								svg = result
								status = 'ready'
								surface.canvas.innerHTML = svg
								paint()
								const element = currentSvg()
								if (element !== undefined) {
									// Size the diagram in body-font units, preserving its layout and label proportions.
									const width = readViewBox(element)?.width || readSvgSize(element).width
									surface.canvas.style.setProperty('--dsh-plantuml-inline-width', `${width / readTextSize(element)}em`)
								}
							},
							(error) => {
								if (mine !== generation) return
								status = 'error'
								errorText = `${strings.failed}: ${error?.message ?? String(error)}`
								paint()
							}
						),
					(error) => {
						if (mine !== generation) return
						status = 'error'
						errorText = `${strings.failed}: ${error?.message ?? String(error)}`
						paint()
					}
				)
			}

			paint()
			block.setAttribute(HIDDEN_ATTR, '')
			block.insertAdjacentElement('afterend', surface.wrapper)

			return {
				wrapper: surface.wrapper,
				/**
				 * Re-read the block and re-render only when something relevant moved.
				 *
				 * The re-read is debounced: while a reply streams, the fence grows on
				 * every chunk, and rendering each intermediate revision would queue a
				 * diagram per keystroke. Coalescing means one render once the text
				 * settles, and a cache hit when it settles back onto a known revision.
				 *
				 * @param dark - The current color scheme.
				 */
				sync(dark) {
					pendingDark = dark
					clearTimeout(syncTimer)
					syncTimer = setTimeout(() => {
						const fence = readFence(block)
						if (fence.code === code && pendingDark === this.dark) return
						this.dark = pendingDark
						render(fence.code, pendingDark)
					}, SYNC_DEBOUNCE_MS)
				},
				dark: undefined,
				dispose() {
					clearTimeout(copiedTimer)
					clearTimeout(syncTimer)
					closeMenu()
					generation += 1
					surface.wrapper.remove()
					block.removeAttribute(HIDDEN_ATTR)
				}
			}
		}

		// ── transcript integration ──────────────────────────────────────────

		/** @returns The element whose subtree carries every Markdown surface. */
		function transcriptRoot() {
			// `document.body` rather than the conversation scrollport: tool results,
			// the details panel, and the trajectory ledger render Markdown outside
			// that one container, and a whole-body observer covers all of them.
			return document.body
		}

		/** Create the observer, scan loop, and theme watcher for one plugin life. */
		function createController() {
			/** Mounted surfaces, keyed by the code block they took over. */
			const mounted = new Map()
			let frame
			let scheduled = false
			/** Added nodes from every mutation batch since the last frame. */
			let pending = []
			let lastDark = currentDark()

			/** Queue a reconciliation pass on the next frame. */
			function schedule() {
				if (scheduled) return
				scheduled = true
				frame = requestAnimationFrame(() => {
					scheduled = false
					frame = undefined
					reconcile(pending)
					pending = []
				})
			}

			/** Take over every PlantUML block reachable from the given roots. */
			function adopt(nodes) {
				const candidates = new Set()
				for (const node of nodes) {
					if (!(node instanceof Element)) continue
					const owner = node.closest(BLOCK_SELECTOR)
					if (owner !== null) candidates.add(owner)
					for (const inner of node.querySelectorAll(BLOCK_SELECTOR)) candidates.add(inner)
				}
				for (const candidate of candidates) {
					if (mounted.has(candidate) || !candidate.isConnected) continue
					if (candidate.closest(`.${SANDBOX_CLASS}`) !== null) continue
					const fence = readFence(candidate)
					if (!isPlantuml(fence.lang, fence.code)) continue
					const controller = mount(candidate)
					mounted.set(candidate, controller)
					controller.sync(lastDark)
				}
			}

			/**
			 * Bring every mounted surface back in line with the DOM.
			 * @param added - Nodes appended since the previous pass.
			 */
			function reconcile(added) {
				adopt(added)

				const dark = currentDark()
				for (const [block, controller] of mounted) {
					if (!block.isConnected || !controller.wrapper.isConnected) {
						controller.dispose()
						mounted.delete(block)
						continue
					}
					controller.sync(dark)
				}
				lastDark = dark
			}

			const transcriptObserver = new MutationObserver((records) => {
				for (const record of records) for (const node of record.addedNodes) pending.push(node)
				schedule()
			})

			// Theme switches usually mutate only the root element's class/style, so
			// the transcript observer would never see them.
			const themeObserver = new MutationObserver(() => {
				if (currentDark() !== lastDark) schedule()
			})

			return {
				start() {
					strings = currentStrings()
					// `characterData` is not optional here: React commits a text-only
					// update (the way a streaming fence grows) as a nodeValue change
					// on the existing text node, with no childList record at all. A
					// fence first adopted as a truncated fragment would otherwise keep
					// whatever it painted — an error image included — once the rest of
					// the source arrived.
					transcriptObserver.observe(transcriptRoot(), {
						childList: true,
						characterData: true,
						subtree: true,
					})
					themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
					// Adopt whatever the restored transcript already shows.
					pending.push(document.body)
					schedule()
				},
				stop() {
					transcriptObserver.disconnect()
					themeObserver.disconnect()
					if (frame !== undefined) cancelAnimationFrame(frame)
					for (const controller of mounted.values()) controller.dispose()
					mounted.clear()
					// The viewer is a body-portal surface; plugin teardown must not
					// leave it covering a page that no longer has a renderer.
					if (activeViewer !== undefined) activeViewer.close()
					document.getElementById(STYLE_ID)?.remove()
				}
			}
		}

		// ── plugin body ─────────────────────────────────────────────────────

		/**
		 * Client plugin body.
		 * @param ctx - Client root context.
		 */
		function apply(ctx) {
			context = ctx
			ensureStyles()
			const controller = createController()
			ctx.effect(() => {
				controller.start()
				return () => controller.stop()
			}, 'dsh-plantuml: transcript diagram rendering')
		}

		exports.apply = apply
		exports.name = 'plantuml'
		return module.exports
	}
})

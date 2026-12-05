import { chromium } from 'playwright-core'

const EXECUTABLE = process.env.CHROMIUM ?? '/root/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome'
const URL = process.env.HARNESS_URL ?? 'http://127.0.0.1:8899/'
const HOSTILE_CSS = 'button{white-space:nowrap}*{--hostile:1}'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const failures = []
const results = []

function check(name, condition, detail) {
  const ok = Boolean(condition)
  results.push({ name, ok, detail })
  if (!ok) failures.push({ name, detail })
}

async function newPage(browser, { width, height, hostile = false, touch = true, mobile = true }) {
  const context = await browser.newContext({
    viewport: { width, height },
    isMobile: mobile,
    hasTouch: touch,
    locale: 'zh-CN',
    deviceScaleFactor: 2,
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(String(error)))
  if (hostile) {
    await page.addInitScript((css) => {
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style')
        style.id = 'hostile-host-css'
        style.textContent = css
        document.head.appendChild(style)
      })
    }, HOSTILE_CSS)
  }
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.__HARNESS__?.ready === true || window.__HARNESS__?.error, null, { timeout: 90000 })
  const harness = await page.evaluate(() => window.__HARNESS__)
  if (harness?.error) throw new Error(`harness failed: ${harness.error}`)
  return { context, page, errors }
}

const point = (x, y, id) => ({ x, y, id, radiusX: 8, radiusY: 8, force: 1 })

/**
 * Two real touch points, driven through CDP.
 *
 * Playwright's `touchscreen` only speaks single taps, and the pinch is exactly
 * the gesture that used to do nothing, so it has to be dispatched with both
 * fingers down at once.
 *
 * @param cdp - The page's CDP session.
 * @param a0 - First finger, start.
 * @param b0 - Second finger, start.
 * @param a1 - First finger, end.
 * @param b1 - Second finger, end.
 */
async function pinch(cdp, a0, b0, a1, b1, steps = 10) {
  const at = (a, b, t) => [
    point(a0.x + (a1.x - a0.x) * t, a0.y + (a1.y - a0.y) * t, 0),
    point(b0.x + (b1.x - b0.x) * t, b0.y + (b1.y - b0.y) * t, 1),
  ]
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0, 0, 0) })
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(0, 0, i / steps) })
    await sleep(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(180)
}

/**
 * Drag one or two fingers by a fixed delta.
 *
 * @param cdp - The page's CDP session.
 * @param fingers - Start points of the fingers to put down.
 */
async function drag(cdp, fingers, dx, dy, steps = 6) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: fingers.map((f, i) => point(f.x, f.y, i)),
  })
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: fingers.map((f, index) => point(f.x + (dx * i) / steps, f.y + (dy * i) / steps, index)),
    })
    await sleep(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(150)
}

const browser = await chromium.launch({ executablePath: EXECUTABLE, args: ['--no-sandbox'] })

// ── 1. geometry sweep: the exit must be reachable at every phone width ──────
for (const hostile of [false, true]) {
  for (const width of [280, 320, 360, 390, 430, 768, 1280]) {
    const { context, page } = await newPage(browser, { width, height: 780, hostile })
    const opened = await page.evaluate(() => window.__HARNESS__?.open?.() ?? false)
    check(`open @${width}${hostile ? ' hostile' : ''}`, opened, '')
    const m = await page.evaluate(() => window.__HARNESS__?.measure?.() ?? { open: false })
    const tag = `@${width}${hostile ? ' +hostile css' : ''}`
    if (m.missingClose || m.open === false) {
      check(`close control exists ${tag}`, false, JSON.stringify(m))
      await context.close()
      continue
    }
    check(`close inside viewport ${tag}`, m.closeInsideViewport, JSON.stringify(m.closeRect))
    check(`close hit-testable ${tag}`, m.closeReachable, '')
    check(`close is first control ${tag}`, m.closeIsFirst, '')
    check(`close target >= 40x40 ${tag}`, m.closeRect.width >= 40 && m.closeRect.height >= 40, `${Math.round(m.closeRect.width)}x${Math.round(m.closeRect.height)}`)
    check(`body pans by touch ${tag}`, m.bodyTouchAction === 'none', m.bodyTouchAction)
    // the exit works
    await page.evaluate(() => {
      const close = document.querySelector('.dsh-plantuml-close')
        ?? [...document.querySelectorAll('.dsh-plantuml-viewer button')].find((b) => b.textContent.trim() === '✕')
      close.click()
    })
    await sleep(150)
    const s = await page.evaluate(() => window.__HARNESS__?.state?.() ?? { viewerOpen: false, bodyOverflow: '', historyKey: null, missing: true })
    check(`close control dismisses ${tag}`, !s.viewerOpen, JSON.stringify(s))
    check(`scroll restored ${tag}`, s.bodyOverflow === '', JSON.stringify(s))
    await context.close()
    if (width === 390) await sleep(0)
  }
}

// ── 2. Escape (desktop) ────────────────────────────────────────────────────
{
  const { context, page } = await newPage(browser, { width: 1280, height: 800, touch: false, mobile: false })
  await page.evaluate(() => window.__HARNESS__?.open?.() ?? false)
  await page.keyboard.press('Escape')
  await sleep(150)
  check('Escape dismisses', !(await page.evaluate(() => window.__HARNESS__?.state?.() ?? { viewerOpen: false, bodyOverflow: '', historyKey: null, missing: true })).viewerOpen, '')
  await context.close()
}

// ── 3. platform back gesture / browser Back ────────────────────────────────
{
  const { context, page } = await newPage(browser, { width: 390, height: 780 })
  await page.evaluate(() => window.__HARNESS__?.open?.() ?? false)
  const armed = await page.evaluate(() => window.__HARNESS__?.state?.() ?? { viewerOpen: false, bodyOverflow: '', historyKey: null, missing: true })
  check('viewer pushes a history entry', armed.historyKey !== null, JSON.stringify(armed))
  await page.goBack()
  await sleep(250)
  const after = await page.evaluate(() => window.__HARNESS__?.state?.() ?? { viewerOpen: false, bodyOverflow: '', historyKey: null, missing: true })
  check('Back closes the viewer', !after.viewerOpen, JSON.stringify(after))
  await context.close()
}

// ── 4. touch: tap on empty backdrop closes, tap on the diagram does not ────
{
  const { context, page } = await newPage(browser, { width: 390, height: 780 })
  await page.evaluate(() => window.__HARNESS__?.open?.() ?? false)
  const centre = await page.evaluate(() => window.__HARNESS__?.diagramCentre?.() ?? { x: 0, y: 0 })
  await page.touchscreen.tap(centre.x, centre.y)
  await sleep(200)
  check('tap on the diagram keeps the viewer', (await page.evaluate(() => window.__HARNESS__?.state?.() ?? { viewerOpen: false, bodyOverflow: '', historyKey: null, missing: true })).viewerOpen, '')
  const point = await page.evaluate(() => window.__HARNESS__?.backdropPoint?.() ?? { x: 0, y: 0 })
  await page.touchscreen.tap(point.x, point.y)
  await sleep(250)
  const after = await page.evaluate(() => window.__HARNESS__?.state?.() ?? { viewerOpen: false, bodyOverflow: '', historyKey: null, missing: true })
  check('tap on empty backdrop closes', !after.viewerOpen, JSON.stringify({ point, after }))
  await context.close()
}

// ── 5. closing by control leaves no stale history entry ────────────────────
{
  const { context, page } = await newPage(browser, { width: 390, height: 780 })
  await page.evaluate(() => window.__HARNESS__?.open?.() ?? false)
  await page.evaluate(() => {
    const close = document.querySelector('.dsh-plantuml-close')
      ?? [...document.querySelectorAll('.dsh-plantuml-viewer button')].find((b) => b.textContent.trim() === '✕')
    close.click()
  })
  await sleep(250)
  const state = await page.evaluate(() => window.__HARNESS__?.state?.() ?? { viewerOpen: false, bodyOverflow: '', historyKey: null, missing: true })
  check('close unwinds its history entry', state.historyKey === null, JSON.stringify(state))
  await context.close()
}

// ── 6. the camera: pinch, drag, and a diagram that never becomes a bitmap ──
{
  const { context, page } = await newPage(browser, { width: 390, height: 780 })
  check('camera: viewer opens', await page.evaluate(() => window.__HARNESS__?.open?.() ?? false), '')
  const fit = await page.evaluate(() => window.__HARNESS__.viewerState())
  check(
    'camera: diagram element is exactly the stage size',
    fit.svgWidth !== null && Math.abs(fit.svgWidth - fit.bodyWidth) <= 1 && Math.abs(fit.svgHeight - fit.bodyHeight) <= 1,
    JSON.stringify(fit)
  )
  check(
    'camera: the clone carries no fixed pixel size',
    fit.attrWidth === null && fit.attrHeight === null,
    JSON.stringify({ width: fit.attrWidth, height: fit.attrHeight })
  )

  const cdp = await context.newCDPSession(page)
  await pinch(cdp, { x: 150, y: 380 }, { x: 240, y: 380 }, { x: 80, y: 380 }, { x: 310, y: 380 })
  const pinchedOut = await page.evaluate(() => window.__HARNESS__.viewerState())
  check('camera: pinch spreads the diagram open', pinchedOut.zoomPct > fit.zoomPct, `${fit.zoomPct}% -> ${pinchedOut.zoomPct}%`)
  check(
    'camera: pinching leaves the element stage-sized',
    Math.abs(pinchedOut.svgWidth - pinchedOut.bodyWidth) <= 1,
    JSON.stringify(pinchedOut)
  )
  check(
    'camera: the viewBox is what narrows',
    pinchedOut.viewBox !== null && pinchedOut.viewBox.w < fit.viewBox.w * 0.9,
    `${fit.viewBox.w} -> ${pinchedOut.viewBox?.w}`
  )

  await pinch(cdp, { x: 80, y: 380 }, { x: 310, y: 380 }, { x: 175, y: 380 }, { x: 215, y: 380 })
  const pinchedIn = await page.evaluate(() => window.__HARNESS__.viewerState())
  check('camera: pinching closes the diagram again', pinchedIn.zoomPct < pinchedOut.zoomPct, `${pinchedOut.zoomPct}% -> ${pinchedIn.zoomPct}%`)

  const beforeTwo = pinchedIn.viewBox
  await drag(cdp, [{ x: 160, y: 380 }, { x: 240, y: 380 }], 60, 40)
  const afterTwo = await page.evaluate(() => window.__HARNESS__.viewerState())
  check(
    'camera: two fingers drag the diagram',
    Math.abs(afterTwo.viewBox.x - beforeTwo.x) > 1 || Math.abs(afterTwo.viewBox.y - beforeTwo.y) > 1,
    JSON.stringify({ before: beforeTwo, after: afterTwo.viewBox })
  )
  check(
    'camera: dragging keeps the zoom',
    Math.abs(afterTwo.zoomPct - pinchedIn.zoomPct) <= 1,
    `${pinchedIn.zoomPct}% -> ${afterTwo.zoomPct}%`
  )

  const beforeOne = afterTwo.viewBox
  await drag(cdp, [{ x: 200, y: 420 }], -70, -50)
  const afterOne = await page.evaluate(() => window.__HARNESS__.viewerState())
  check(
    'camera: one finger drags the diagram',
    Math.abs(afterOne.viewBox.x - beforeOne.x) > 1 || Math.abs(afterOne.viewBox.y - beforeOne.y) > 1,
    JSON.stringify({ before: beforeOne, after: afterOne.viewBox })
  )

  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.dsh-plantuml-viewer-head button')].find((b) => b.textContent.trim() === '1:1')
    button?.click()
  })
  const actual = await page.evaluate(() => window.__HARNESS__.viewerState())
  check('camera: 1:1 returns to the diagram size', Math.abs(actual.zoomPct - 100) <= 1, `${actual.zoomPct}%`)
  check(
    'camera: 1:1 is still a viewport-sized element',
    Math.abs(actual.svgWidth - actual.bodyWidth) <= 1,
    JSON.stringify(actual)
  )
  await context.close()
}

// ── 7. a wide diagram opens readable, not shrunk to an unreadable fit ─────
{
  const { context, page } = await newPage(browser, { width: 390, height: 780 })
  const width = await page.evaluate(() => window.__HARNESS__.addWide())
  check('wide: second diagram renders', Number(width) > 480, `inline width ${width}`)
  check('wide: viewer opens', await page.evaluate(() => window.__HARNESS__?.openWide?.() ?? false), '')
  const opened = await page.evaluate(() => window.__HARNESS__.viewerState())
  const fitPct = Math.round(((390 - 32) / Number(width)) * 100)
  check(
    'wide: opens at a readable zoom',
    opened.zoomPct >= 80,
    `opens at ${opened.zoomPct}% (a plain fit would be ${fitPct}%)`
  )
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.dsh-plantuml-viewer-head button')].find((b) => b.textContent.includes('适应'))
    button?.click()
  })
  const fitted = await page.evaluate(() => window.__HARNESS__.viewerState())
  check('wide: 适应窗口 still gives the overview', fitted.zoomPct < opened.zoomPct, `${opened.zoomPct}% -> ${fitted.zoomPct}%`)
  check(
    'wide: the fitted viewBox covers the diagram',
    fitted.viewBox !== null && fitted.viewBox.w >= Number(width) - 1,
    JSON.stringify(fitted.viewBox)
  )
  await context.close()
}

await browser.close()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  console.log('FAILED:')
  for (const f of failed) console.log(` - ${f.name} ${f.detail}`)
  process.exitCode = 1
}

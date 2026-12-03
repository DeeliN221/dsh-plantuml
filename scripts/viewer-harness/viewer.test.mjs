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

await browser.close()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  console.log('FAILED:')
  for (const f of failed) console.log(` - ${f.name} ${f.detail}`)
  process.exitCode = 1
}

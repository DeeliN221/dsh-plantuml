/**
 * Streaming-fence regression: a PlantUML fence that is already mounted must be
 * re-rendered when its text changes the way a streaming reply changes it.
 *
 * The transcript observer used to ask for childList mutations only. React
 * commits a text-only update as a characterData change on the existing text
 * node, so growing fence text never re-synced: a fence first painted as a
 * truncated fragment kept that picture once the rest arrived.
 *
 * Run:
 *   PLUGIN_DIR=<checkout> node server.mjs &
 *   CHROMIUM=<chrome> node stream.test.mjs
 */
import { chromium } from 'playwright-core'

const EXECUTABLE =
  process.env.CHROMIUM ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
const URL = process.env.HARNESS_URL ?? 'http://127.0.0.1:8899/'

/** Truncated mid-line, the shape a streaming reply leaves behind for a moment. */
const FIRST = '@startuml\n))) broken fragment\n@enduml'
const SECOND = '@startuml\nrectangle "finished" as A\nrectangle "other" as B\nA --> B\n@enduml'

/**
 * Mount one fence, wait for its diagram, apply the update, then report whether
 * the diagram now shows the second source.
 *
 * @param page - Harness page with the real bundle applied.
 * @param mode - `characterData` writes the existing text node (what React does
 *   for a text-only commit); `childList` replaces the content element.
 */
async function streamACase(page, mode) {
  const run = page.evaluate(
    async ({ mode, first, second }) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      const transcript = document.querySelector('.transcript') ?? document.body
      const block = document.createElement('div')
      block.className = 'md-code-block'
      const banner = document.createElement('div')
      banner.setAttribute('data-code-block-banner', '')
      banner.textContent = 'plantuml'
      const content = document.createElement('div')
      content.setAttribute('data-code-block-content', '')
      content.textContent = first
      block.append(banner, content)
      transcript.append(block)

      const surface = () => block.nextElementSibling
      const canvasText = () => surface()?.querySelector('.dsh-plantuml-canvas')?.textContent ?? ''

      const until = async (predicate, budgetMs = 15000) => {
        const deadline = Date.now() + budgetMs
        while (Date.now() < deadline) {
          if (predicate()) return true
          await wait(50)
        }
        return predicate()
      }

      const stateOf = () => surface()?.getAttribute('data-state') ?? 'none'
      const broken = () => stateOf() === 'error' || /Syntax Error/i.test(canvasText())
      const mounted = await until(broken)
      const where = stateOf()
      // Let every pending pass drain: a quiet page is the state the failing
      // transcript was in when the last chunk arrived.
      await wait(900)
      if (mode === 'characterData') {
        // Exactly one text node: this is a characterData mutation, not childList.
        content.firstChild.nodeValue = second
      } else {
        content.textContent = second
      }
      const updated = await until(() => /finished/.test(canvasText()), 12000)
      return { mounted, where, updated, sample: canvasText().slice(0, 70) }
    },
    { mode, first: FIRST, second: SECOND },
  )
  const timeout = new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 30000))
  return Promise.race([run, timeout])
}

const browser = await chromium.launch({ executablePath: EXECUTABLE })
const failures = []
try {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, locale: 'zh-CN' })
  const page = await context.newPage()
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.__HARNESS__?.ready === true || window.__HARNESS__?.error, null, {
    timeout: 90000,
  })
  const harness = await page.evaluate(() => window.__HARNESS__)
  if (harness?.error) throw new Error(`harness failed: ${harness.error}`)

  for (const mode of ['characterData', 'childList']) {
    const result = await streamACase(page, mode)
    const ok = result.mounted === true && result.updated === true
    console.log(`${ok ? 'PASS' : 'FAIL'} ${mode} ${JSON.stringify(result)}`)
    if (!ok) failures.push(mode)
  }
  await context.close()
} finally {
  await browser.close()
}
console.log(failures.length === 0 ? 'OK every fence revision is re-rendered' : `FAILED ${failures.join(', ')}`)
process.exit(failures.length === 0 ? 0 : 1)

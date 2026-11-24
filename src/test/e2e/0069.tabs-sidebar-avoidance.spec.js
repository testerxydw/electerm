const { _electron: electron, test, expect } = require('@playwright/test')
const assert = require('node:assert/strict')
const appOptions = require('./common/app-options')

test.setTimeout(60000)

test('tab controls avoid side panels while window buttons stay at the corner', async () => {
  const app = await electron.launch(appOptions)
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => window.store?.configLoaded === true)
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setBounds({ x: 100, y: 100, width: 1200, height: 800 })
    })
    await page.waitForFunction(() => window.store.width === 1200)

    await page.evaluate(() => {
      const { store } = window
      store.layout = 'c1'
      store.pinned = false
      store._leftSidePanelWidth = 236
      store._rightPanelWidth = 308
      store.setOpenedSideBar('')
      store.rightPanelVisible = false
      for (let i = 0; i < 8; i++) {
        store.addTab()
      }
      store.tabs.forEach(tab => store.updateTab(tab.id, {
        title: 'a long tab title '.repeat(8)
      }))
    })
    await expect(page.locator('.v1 .tab-scroll-icon')).toHaveCount(2)

    const probe = pane => page.evaluate(pane => {
      const rect = sel => {
        const el = document.querySelector(sel)
        if (!el) {
          return null
        }
        const r = el.getBoundingClientRect()
        return {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height
        }
      }
      const extra = document.querySelector(`.${pane} .tabs-extra`)
      const corner = document.querySelector('.tabs-corner')
      return {
        panel: rect('.right-side-panel'),
        leftPanel: rect('.sidebar-list'),
        inner: rect(`.${pane} .tabs-inner`),
        extra: rect(`.${pane} .tabs-extra`),
        controls: rect('.window-controls'),
        extraMenu: !!extra?.querySelector('.layout-dd-icon'),
        cornerMenu: !!corner?.querySelector('.layout-dd-icon')
      }
    }, pane)

    const closedGeometry = await probe('v1')
    if (closedGeometry.controls?.width > 0) {
      assert.ok(closedGeometry.extra.right <= closedGeometry.controls.left + 1)
    }

    for (const pinned of [false, true]) {
      await page.evaluate(pinned => {
        const { store } = window
        store.setOpenedSideBar('bookmarks')
        store.rightPanelVisible = true
        store.setRightPanelPinned(pinned)
      }, pinned)
      await expect(page.locator('.right-side-panel')).toBeVisible()
      await expect(page.locator('.sidebar-list')).toHaveCSS('width', '236px')

      const geometry = await probe('v1')
      assert.ok(geometry.extraMenu, 'layout menu belongs to the avoidable controls')
      assert.equal(geometry.cornerMenu, false, 'corner group contains window buttons only')
      assert.ok(
        Math.abs(geometry.extra.right - geometry.panel.left) < 2,
        'single-pane controls stop at the right panel edge'
      )
      assert.ok(geometry.extra.right <= geometry.panel.left + 1)
      assert.ok(geometry.extra.left >= geometry.leftPanel.right - 1)
      assert.ok(geometry.inner.right <= geometry.panel.left + 1)
      if (geometry.controls?.width > 0) {
        assert.ok(geometry.controls.left >= geometry.panel.left - 1)
        assert.ok(geometry.controls.right > geometry.extra.right)
      }
    }

    await page.locator('.v1 .tabs-extra .layout-dd-icon').click()
    await expect(page.locator('.layout-workspace-dropdown')).toBeVisible()
    await page.locator('.v1 .tabs-extra .layout-dd-icon').click()

    await page.evaluate(() => {
      window.store.layout = 'c2'
    })
    await expect(page.locator('.v2 .tabs-extra')).toBeVisible()
    const splitGeometry = await probe('v2')
    assert.ok(splitGeometry.extra.right <= splitGeometry.panel.left + 1)
    assert.ok(splitGeometry.extra.left >= splitGeometry.leftPanel.right - 1)
  } finally {
    const appProcess = app.process()
    let timer
    await Promise.race([
      app.close().catch(() => {}),
      new Promise(resolve => { timer = setTimeout(resolve, 5000) })
    ])
    clearTimeout(timer)
    if (appProcess.exitCode === null) {
      appProcess.kill('SIGKILL')
    }
  }
})

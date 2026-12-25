/**
 * 保存→回读竞态回归：保存卡片后立刻回读 /pages 时，防抖 PUT 还没发出，
 * 旧 GET 响应不得覆盖乐观更新后的本地 state（新卡片必须立即保留）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createPagesSync } = require('../client/pages-sync.js')

function makePages(cardCount) {
  const cards = {}
  for (let i = 0; i < cardCount; i++) cards['c' + i] = { type: 'stat', title: '卡片' + i }
  return [{ id: 'overview', title: '概览', cards, layout: [] }]
}

const cardCount = (pages) => Object.keys(pages[0].cards).length
const clone = (value) => JSON.parse(JSON.stringify(value))

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 模拟真实后端：GET 在请求发出时取快照，PUT 落盘后才改变后续 GET 的结果。 */
function fakeServer(initial, { putBlocked = false } = {}) {
  let stored = clone(initial)
  const order = []
  const puts = []
  return {
    get stored() { return stored },
    set stored(pages) { stored = clone(pages) },
    order,
    puts,
    async fetchPages() {
      const snapshot = clone(stored)
      order.push('get')
      return { pages: snapshot }
    },
    async putPages(pages) {
      puts.push(clone(pages))
      if (putBlocked) await putBlocked.promise
      stored = clone(pages)
      order.push('put-done')
    },
  }
}

test('保存卡片后立刻 refresh：先等防抖 PUT 落盘再回读，新卡片不被旧 GET 覆盖', async () => {
  const server = fakeServer(makePages(7))
  let ui = null
  const errors = []
  const sync = createPagesSync({
    put: (pages) => server.putPages(pages),
    onPages: (pages) => { ui = pages },
    onError: (e) => errors.push(e),
    debounceMs: 50,
  })

  await sync.refresh(() => server.fetchPages())
  assert.equal(cardCount(ui), 7)

  // 旧 saveCard()：persistPages(next) 后立即 refreshAll()
  sync.update(makePages(8))
  assert.equal(cardCount(ui), 8, '乐观更新应立即渲染 8 张')
  await sync.refresh(() => server.fetchPages())

  assert.equal(cardCount(ui), 8, '回读后仍应为 8 张（不被保存前的旧 GET 覆盖）')
  assert.equal(cardCount(server.stored), 8, '新卡片已 PUT 落盘')
  assert.deepEqual(server.order, ['get', 'put-done', 'get'], '必须先 PUT 完成再回读')
  assert.deepEqual(errors, [])
})

test('GET 在飞行期间发生本地编辑：过期响应被丢弃，不覆盖更新的 state', async () => {
  const server = fakeServer(makePages(7))
  const getGate = deferred()
  let ui = null
  const sync = createPagesSync({
    put: (pages) => server.putPages(pages),
    onPages: (pages) => { ui = pages },
    debounceMs: 10,
  })
  await sync.refresh(() => server.fetchPages())

  // 回读 GET 已发出（拿到旧的 7 张快照）但响应被延迟
  const staleRefresh = sync.refresh(async () => {
    const result = await server.fetchPages()
    await getGate.promise
    return result
  })
  // GET 飞行期间用户保存了新卡片
  sync.update(makePages(8))
  assert.equal(cardCount(ui), 8)
  getGate.resolve()
  await staleRefresh

  assert.equal(cardCount(ui), 8, '迟到的旧 GET 响应必须被丢弃')
  await sync.flush()
  assert.equal(cardCount(server.stored), 8)
})

test('PUT 失败：回滚到上次确认持久化的快照并提示错误', async () => {
  const server = fakeServer(makePages(7))
  let ui = null
  const errors = []
  const sync = createPagesSync({
    put: async () => { throw new Error('HTTP 500') },
    onPages: (pages) => { ui = pages },
    onError: (e) => errors.push(String((e && e.message) || e)),
    debounceMs: 5,
  })
  await sync.refresh(() => server.fetchPages())
  assert.equal(cardCount(ui), 7)

  sync.update(makePages(8))
  assert.equal(cardCount(ui), 8)
  await sync.flush()

  assert.equal(cardCount(ui), 7, '保存失败后应回滚到 7 张')
  assert.deepEqual(errors, ['HTTP 500'])
})

test('回读必须等最新写入链完成：A PUT 在飞行中排队 B 时不读到 A 覆盖 B', async () => {
  let stored = makePages(7)
  let ui = null
  const errors = []
  const putGate = deferred()
  let calls = 0
  const sync = createPagesSync({
    put: async (pages) => {
      calls += 1
      if (calls === 1) {
        await putGate.promise
        stored = clone(pages)
        return
      }
      stored = clone(pages)
    },
    onPages: (pages) => { ui = pages },
    onError: (e) => errors.push(e),
    debounceMs: 5,
  })
  await sync.refresh(async () => ({ pages: clone(stored) }))

  // 保存 A 后立即 refresh（先 flush 等 A PUT）
  sync.update(makePages(8))
  const pendingRefresh = sync.refresh(async () => ({ pages: clone(stored) }))
  // A 仍在飞行中时又保存 B，且 B 的防抖定时器在 A 完成前触发并入队
  await new Promise((r) => setTimeout(r, 0))
  sync.update(makePages(9))
  await new Promise((r) => setTimeout(r, 10))
  putGate.resolve()
  await pendingRefresh

  assert.equal(cardCount(ui), 9, '回读不得用 A 的结果覆盖 B 的乐观状态')
  assert.equal(cardCount(stored), 9, 'B 应最终落盘')
  assert.deepEqual(errors, [])
})

test('成功 PUT 后以服务端规范化结果为已确认快照，失败回滚不复活被截断的标题', async () => {
  const truncate = (title) => title.slice(0, 8)
  let stored = makePages(7)
  let ui = null
  const errors = []
  let calls = 0
  const sync = createPagesSync({
    put: async (pages) => {
      calls += 1
      if (calls === 1) {
        const cleaned = clone(pages)
        cleaned[0].title = truncate(cleaned[0].title)
        stored = clone(cleaned)
        return { ok: true, pages: cleaned }
      }
      throw new Error('HTTP 500')
    },
    onPages: (pages) => { ui = pages },
    onError: (e) => errors.push(String((e && e.message) || e)),
    debounceMs: 5,
  })
  await sync.refresh(async () => ({ pages: clone(stored) }))

  const longTitle = '标题超长会被服务端截断的页面标题示例'
  const next8 = makePages(8)
  next8[0].title = longTitle
  sync.update(next8)
  await sync.flush()

  const next9 = makePages(9)
  next9[0].title = longTitle
  sync.update(next9)
  await sync.flush()

  assert.equal(ui[0].title, truncate(longTitle), '回滚应恢复服务端确认的规范化标题')
  assert.equal(cardCount(ui), 8, '回滚应恢复上一次成功保存的卡片数')
  assert.deepEqual(errors, ['HTTP 500'])
})

test('连续编辑：防抖合并为一次 PUT，发送最新状态（删除卡片/排序/改名同路径）', async () => {
  const server = fakeServer(makePages(7))
  let ui = null
  const sync = createPagesSync({
    put: (pages) => server.putPages(pages),
    onPages: (pages) => { ui = pages },
    debounceMs: 15,
  })
  await sync.refresh(() => server.fetchPages())

  sync.update(makePages(8))
  const renamed = makePages(8)
  renamed[0].title = '概览（改名）'
  sync.update(renamed)
  const deleted = makePages(7)
  deleted[0].title = '概览（改名）'
  sync.update(deleted)
  assert.equal(ui[0].title, '概览（改名）')
  assert.equal(cardCount(ui), 7)

  await sync.flush()
  assert.equal(server.puts.length, 1, '防抖窗口内多次编辑只落一次 PUT')
  assert.equal(cardCount(server.puts[0]), 7)
  assert.equal(server.puts[0][0].title, '概览（改名）')
})

test('PUT 失败但已有更新修改排队：不回滚，继续落盘最新状态', async () => {
  let stored = makePages(7)
  let ui = null
  const errors = []
  let calls = 0
  const firstPutGate = deferred()
  const sync = createPagesSync({
    put: async (pages) => {
      calls += 1
      if (calls === 1) {
        await firstPutGate.promise
        throw new Error('HTTP 502')
      }
      stored = clone(pages)
    },
    onPages: (pages) => { ui = pages },
    onError: (e) => errors.push(String((e && e.message) || e)),
    debounceMs: 5,
  })
  await sync.refresh(async () => ({ pages: clone(stored) }))

  sync.update(makePages(8))
  const firstFlush = sync.flush()
  await new Promise((r) => setTimeout(r, 0))
  // 第一次 PUT 仍在飞行中时，用户又保存了更新状态（9 张）
  sync.update(makePages(9))
  firstPutGate.resolve()
  await firstFlush
  await sync.flush()

  assert.equal(cardCount(ui), 9, '更新的本地状态不能被旧失败回滚')
  assert.equal(cardCount(stored), 9, '最新状态最终落盘')
  assert.deepEqual(errors, ['HTTP 502'], '失败仍要提示')
})

test('恢复预设：adopt 服务端快照后，旧防抖定时器不会再把旧页面 PUT 回去', async () => {
  const server = fakeServer(makePages(7))
  let ui = null
  const sync = createPagesSync({
    put: (pages) => server.putPages(pages),
    onPages: (pages) => { ui = pages },
    debounceMs: 20,
  })
  await sync.refresh(() => server.fetchPages())

  // 用户在防抖窗口内先改到 8 张，随后点了「恢复出厂预设」
  sync.update(makePages(8))
  const reset = makePages(3)
  server.stored = reset
  sync.adopt(reset)
  assert.equal(cardCount(ui), 3)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(server.puts.length, 0, 'adopt 后不应有迟到的 PUT')
  assert.equal(cardCount(server.stored), 3, '服务端保持重置后的预设，不被旧防抖覆盖')
})

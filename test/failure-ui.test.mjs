/**
 * 失败态关闭入口回归：加载失败时渲染「关闭」按钮，并通过 layout.selectPanel(null)
 * 回到会话页（旧宿主无 layout 服务时安全降级）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { closeMainPanel, loadErrorMessage, renderLoadFailure } = require('../client/failure.js')

const reactShim = {
  createElement(type, props, ...kids) {
    return { type, props: props || {}, kids: kids.flat(9).filter((k) => k !== null && k !== undefined) }
  },
}

test('closeMainPanel：经 ctx.get(layout).selectPanel(null) 关闭主面板', () => {
  const calls = []
  const ctx = {
    get(name) {
      if (name === 'layout') return { selectPanel: (id) => calls.push(id) }
      return undefined
    },
  }
  assert.equal(closeMainPanel(ctx), true)
  assert.deepEqual(calls, [null])
})

test('closeMainPanel：兼容 ctx.layout 服务，缺失时安全返回 false', () => {
  const calls = []
  const ctx = { layout: { selectPanel: (id) => calls.push(id) } }
  assert.equal(closeMainPanel(ctx), true)
  assert.deepEqual(calls, [null])
  assert.equal(closeMainPanel({}), false)
  assert.equal(closeMainPanel(undefined), false)
  assert.equal(closeMainPanel({ get() { throw new Error('layout getter exploded') } }), false)
})

test('renderLoadFailure：展示错误文本并提供关闭按钮', () => {
  const calls = []
  const ctx = { get: (name) => (name === 'layout' ? { selectPanel: (id) => calls.push(id) } : undefined) }
  const tree = renderLoadFailure(reactShim, '页面加载失败：HTTP 400', () => closeMainPanel(ctx))
  assert.equal(tree.type, 'div')
  assert.equal(tree.props.role, 'alert')
  assert.equal(tree.kids[0].type, 'span')
  assert.equal(tree.kids[0].kids[0], '页面加载失败：HTTP 400')
  const button = tree.kids.find((k) => k.type === 'button')
  assert.ok(button, '失败态必须有按钮')
  assert.equal(button.props.type, 'button')
  assert.equal(button.kids[0], '关闭')
  button.props.onClick()
  assert.deepEqual(calls, [null])
})

test('loadErrorMessage：把 Error 与字符串错误统一成可展示的加载失败文案', () => {
  assert.equal(loadErrorMessage(new Error('HTTP 400')), '页面加载失败：HTTP 400')
  assert.equal(loadErrorMessage('boom'), '页面加载失败：boom')
  assert.equal(loadErrorMessage({ message: '目录损坏' }), '页面加载失败：目录损坏')
})

test('renderLoadFailure：没有 onClose（设置页）时不渲染关闭按钮', () => {
  const tree = renderLoadFailure(reactShim, '页面加载失败：HTTP 500')
  assert.equal(tree.kids.some((k) => k.type === 'button'), false)
})

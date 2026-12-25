'use strict'

/**
 * 关闭当前主面板：新宿主（0.3.x）经 layout 服务 selectPanel(null) 回到会话页；
 * 旧宿主若没有 layout 服务则安全降级为无操作。
 */
function closeMainPanel(ctx) {
  try {
    const layout = ctx && typeof ctx.get === 'function' ? ctx.get('layout') : undefined
    if (layout && typeof layout.selectPanel === 'function') {
      layout.selectPanel(null)
      return true
    }
  } catch { /* 服务不可用：继续尝试旧入口 */ }
  try {
    if (ctx && ctx.layout && typeof ctx.layout.selectPanel === 'function') {
      ctx.layout.selectPanel(null)
      return true
    }
  } catch { /* ignore */ }
  return false
}

/** 失败态：展示错误文字，并提供主面板关闭入口（设置页内不显示）。 */
function loadErrorMessage(error) {
  return '页面加载失败：' + String((error && error.message) || error)
}

function renderLoadFailure(React, err, onClose) {
  const children = [
    React.createElement('span', { key: 'err', style: { flex: 1 } }, err),
  ]
  if (typeof onClose === 'function') {
    children.push(React.createElement('button', {
      key: 'close',
      type: 'button',
      className: 'dshd-btn',
      onClick: onClose,
    }, '关闭'))
  }
  return React.createElement('div', {
    className: 'dshd-err',
    role: 'alert',
    style: { padding: '0 20px', display: 'flex', alignItems: 'center', gap: 8 },
  }, ...children)
}

module.exports = { closeMainPanel, loadErrorMessage, renderLoadFailure }

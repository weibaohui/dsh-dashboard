'use strict'

/**
 * 页面配置同步器：乐观更新 + 防抖 PUT + 回读代次保护。
 *
 * 背景：页面编辑（新增/删除卡片、拖拽排序/缩放、页面改名/增删）先乐观更新
 * 本地 state，再在 700ms 防抖后 PUT /pages。旧实现里 saveCard() 随后立刻
 * refreshAll() 去 GET /pages，此时防抖 PUT 还没发出，GET 返回保存前的旧数据
 * 并覆盖本地 state，表现为「保存后新卡片不出现，重开面板才显示」。
 *
 * 本模块保证：
 *  1. update(next)：立即交给 onPages 乐观渲染，防抖后 PUT；PUT 失败且没有
 *     更新的修改时，回滚到最近一次确认持久化的快照并回调 onError。
 *  2. refresh(fetchPages)：仍有未落盘的本地修改时，先 flush 等 PUT 完成再
 *     回读；GET 在飞行期间若本地又发生修改（代次变化），丢弃过期响应，不
 *     覆盖更新的乐观 state。
 *  3. flush()/adopt()/dispose()：供整页替换（恢复预设/导入）与卸载清理使用。
 *
 * 不依赖 React/DOM，可直接在 node:test 中驱动真实竞态顺序。
 */
function createPagesSync({ put, onPages, onError, debounceMs = 700, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let version = 0
  let savedVersion = 0
  let committed
  let pending = null
  let timer = null
  let chain = Promise.resolve()
  let disposed = false

  function emit(next) {
    if (!disposed) onPages(next)
  }

  function schedule() {
    if (timer) clearTimer(timer)
    timer = setTimer(() => {
      timer = null
      enqueue()
    }, debounceMs)
  }

  function enqueue() {
    if (!pending) return chain
    const batch = pending
    pending = null
    chain = chain.then(async () => {
      if (disposed || batch.version <= savedVersion) return
      try {
        const saved = await put(batch.pages)
        if (disposed || batch.version <= savedVersion) return
        savedVersion = batch.version
        const pages = Array.isArray(saved) ? saved : (saved && saved.pages)
        committed = pages === undefined ? batch.pages : pages
        if (batch.version === version) emit(committed)
      } catch (e) {
        if (disposed || batch.version <= savedVersion) return
        if (batch.version === version) {
          if (committed !== undefined) {
            version += 1
            savedVersion = version
            emit(committed)
          }
        }
        if (onError) onError(e)
      }
    })
    return chain
  }

  function flush() {
    if (timer) {
      clearTimer(timer)
      timer = null
    }
    return enqueue()
  }

  function update(next) {
    if (disposed) return Promise.resolve()
    version += 1
    pending = { pages: next, version }
    emit(next)
    schedule()
    return Promise.resolve()
  }

  async function refresh(fetchPages) {
    // 先等待未落盘的本地修改写完；等待期间可能又有新修改（防抖触发把新 PUT
    // 排到写入链上），必须继续等最新的写入链完成后再回读，避免读到中间旧状态。
    for (;;) {
      if (timer) {
        clearTimer(timer)
        timer = null
      }
      if (pending) enqueue()
      const current = chain
      await current
      if (disposed) return null
      if (chain === current && !pending && !timer) break
    }
    const startVersion = version
    const result = await fetchPages()
    if (disposed) return null
    if (version !== startVersion) {
      // 回读在飞行期间本地又改了：丢弃过期响应，保留更新的乐观 state
      return null
    }
    const pages = Array.isArray(result) ? result : (result && result.pages)
    committed = pages
    savedVersion = version
    emit(pages)
    return result
  }

  function adopt(pages) {
    if (timer) {
      clearTimer(timer)
      timer = null
    }
    pending = null
    version += 1
    savedVersion = version
    committed = pages
    emit(pages)
  }

  function dispose() {
    if (timer) {
      clearTimer(timer)
      timer = null
    }
    pending = null
    disposed = true
  }

  return { update, flush, refresh, adopt, dispose }
}

module.exports = { createPagesSync }

/**
 * dsh-next-prompt —— 浏览器半
 *
 * 交互契约：
 * - **Agent 回答结束时**（running: true → false），若输入框为空，就在输入框内以
 *   **浅灰色幽灵文本**预填充一条「用户接下来最可能想发」的提示词。此时它**不是**
 *   草稿：发送按钮不可用，也不会被提交。只打开或翻看会话不会触发生成
 *   （与 Claude Code 的 prompt suggestions 一致，避免白白调用模型）。
 * - 输入框为空且获得焦点时按 **Tab** 或 **→**，把这条幽灵文本写入草稿
 *   （一次可撤销的编辑）。
 * - 开始输入文字、或按 Escape，幽灵文本立即隐藏。
 * - 输入框为空且获得焦点时按 **↑**，把这个会话里上一次发送的内容填入草稿
 *   （只填入、不发送；文字取自会话历史，图片附件不恢复）。
 *
 * 仅在有候选时向 conversation.input.placeholder 提供对应会话的行内提示。
 * 未声明该槽位的旧版使用定位浮层。两种显示方式都不修改草稿。
 *
 * 关于输入框形态：DSH 桌面端 0.2.0-rc.2 的 composer 输入框是 Lexical 驱动的
 * `contentEditable` 容器（`<div data-composer-input contenteditable="true"
 * role="textbox">`），**不是** `<textarea>`。本文件同时兼容两种形态，
 * 详见 `domTextOf` / `findComposerInput` 的注释。
 *
 * 全部实现都是防御式的：取不到 slot、服务或 DOM 锚点时退化为「什么都不渲染」，
 * 绝不把输入区弄坏。
 *
 * @module dsh-next-prompt/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-next-prompt',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement

    /** 插件 id，同时用作样式标签标记。 */
    const ID = 'dsh-next-prompt'
    /** 宿主半注册的 RPC 路径。 */
    const RPC_PATH = '/dsh-next-prompt/rpc'
    /** 输入框的 DOM 锚点，来自 ui-conversation 的宿主组件。 */
    const INPUT_SELECTOR = '[data-composer-input]'
    /** 输入框所在卡片的 DOM 锚点。 */
    const CARD_SELECTOR = '[data-composer-card]'
    const PLACEHOLDER = 'conversation.input.placeholder'
    /**
     * 回答结束后来要建议时，允许宿主等待这一轮 turn/end 的最长时间（毫秒）。
     * 浏览器半偶尔会比宿主先察觉回答结束，宿主会等事件到了再处理。
     */
    const TURN_WAIT_MS = 8000
    /** 重开后问缓存时，宿主还没加载好会话就隔一会儿再问，最多问这么多次。 */
    const RESTORE_ATTEMPTS = 4
    const RESTORE_RETRY_MS = 1500
    /** 一次会话内最多保留这么多字符的候选，防止异常长的模型输出撑爆浮层。 */
    const MAX_RENDER_CHARS = 2000

    const CSS = `
.dsh-pp-ghost {
  position: fixed;
  z-index: 3;
  pointer-events: none;
  margin: 0;
  border: 0;
  background: transparent;
  overflow: hidden;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-tertiary, #8a8f98);
  opacity: .78;
  user-select: none;
}
.dsh-pp-ghost[hidden] { display: none; }
/* 幽灵文本可见时，隐藏 Harness 自带的输入提示。
   空输入框上 Harness 会渲染自己的提示（[data-composer-placeholder] 节点，以及
   contenteditable 内 p:last-child:after { content: var(--dsh-composer-hint) }），
   位置与幽灵文本完全重合，同时出现会叠字。
   选择器依据：placeholder 是输入容器的**下一个兄弟节点**——Harness 自己的
   input[data-composer-composing] + .placeholder { visibility: hidden } 就是这么写的。
   标记属性由 alignGhost 一侧的 sync() 维护。 */
[data-composer-input][data-dsh-next-prompt="on"] + [data-composer-placeholder] { visibility: hidden; }
[data-composer-input][data-dsh-next-prompt="on"] p:last-child:after { content: none; }
/* 插件页里的开关行：说明文字在左，开关在右。 */
.dsh-pp-switch { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.dsh-pp-switch-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-pp-switch-label { font-weight: 500; }
.dsh-pp-switch-hint { color: var(--dsw-alias-label-tertiary, #8a8f98); font-size: 12px; }
.dsh-pp-config { display: flex; flex-direction: column; gap: 16px; }
`

    if (typeof document !== 'undefined') {
      try {
        // 已有标签时改写内容而不是跳过：插件更新后页面里可能还留着旧版本的样式。
        const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(ID)}]`)
        if (existing !== null) {
          if (existing.textContent !== CSS) existing.textContent = CSS
        } else {
          const tag = document.createElement('style')
          tag.dataset.plugin = ID
          tag.dataset.pluginCss = ID
          tag.textContent = CSS
          document.head.appendChild(tag)
        }
      } catch {
        /* 没有 head 或被锁死的文档只会丢掉样式，不影响功能 */
      }
    }

    /**
     * 每个会话一份的候选状态。
     * 之所以按会话隔离：切换会话时不应该看到上一个会话的提示词。
     */
    const stores = new Map()

    /** 取（或建立）一个会话的状态。 */
    function storeFor(sessionId) {
      const key = typeof sessionId === 'string' ? sessionId : ''
      let store = stores.get(key)
      if (store === undefined) {
        store = {
          /** 当前可展示的候选；undefined 表示还没有。 */
          candidate: undefined,
          /** 'idle' | 'loading'。 */
          status: 'idle',
          /**
           * 已经拿到过结果的最新回合号（宿主按 turn/end 编号）。来要建议时带上它，
           * 宿主只返回更新回合的建议；同一回合不会被重复处理。
           */
          turn: undefined,
          /** 是否观察到 Agent 正在回答；变回空闲的那一刻即「一轮结束」。 */
          turnRunning: false,
          /**
           * 是否有一次「回答结束」等待消费。每次回答结束只生成一次：
           * 失败后不会因为重渲染而反复请求（模型不可用时的重试风暴），
           * 只打开会话也不会生成。
           */
          turnEnded: false,
          /** 正在进行的请求，用于去重与取消。 */
          controller: null,
          /** 请求身份与 AbortController 分开，取消或无 controller 时也能拒绝旧回调。 */
          request: null,
          /** 所有已挂载组件都要收到共享候选的更新。 */
          listeners: new Set(),
          /**
           * 当前有多少个组件实例正在使用这个 store。
           *
           * 槽位 scope 是 "session"，同一个会话理论上可能并存多个实例；
           * 再加上 React StrictMode 的 mount→unmount→mount 双挂载，
           * 若任一实例卸载就清空状态，会误伤仍在使用的那个实例
           * （表现为：刚出现的候选被立刻抹掉）。因此用计数决定真正清理的时机。
           */
          instances: 0,
          /** 交给 Harness 原生内联建议的 id；未使用原生接口时为 undefined。 */
          suggestionId: undefined,
          /** 上一次观察到的原生建议 id，用来区分「被 Escape 关闭」与「被采纳」。 */
          observedSuggestionId: undefined,
          /**
           * 是否已经问过宿主「有没有缓存的提示词」。每个会话只问一次：
           * 重开 DSH 后第一次切到这个会话时问，之后内存里的状态为准。
           */
          restoreTried: false,
        }
        stores.set(key, store)
      }
      // 正在渲染的会话视为「在用」：切换时新会话要等 effect 才登记实例，
      // 中间这一刻不能被 pruneStores 当成「离开已久」清掉。
      store.releasedSeq = undefined
      return store
    }

    /** 组件挂载时登记一个实例。 */
    function retainStore(store) {
      store.instances += 1
      return store
    }

    function notifyStore(store) {
      for (const listener of store.listeners) listener()
    }

    /** 最多为多少个已离开的会话保留状态；超出时清掉最久没看的。 */
    const MAX_KEPT_STORES = 50
    /** 离开顺序的自增序号，用于找出最久没看的会话。 */
    let releaseSeq = 0

    /**
     * 组件卸载时注销一个实例。
     *
     * 最后一个实例离开（切换到别的会话）时**不清空**状态：已生成的候选、
     * 在途请求、「正在回答」标记都留着，切回来直接接着用。这样：
     * - 切走再切回，预填的提示词还在；
     * - 回答进行中切走、结束后再切回，也能补上这一轮的提示词。
     *
     * 只有原生建议的显示状态不保留：离开期间 Harness 可能已经撤下它，
     * 回来时按「没有显示」处理、重新提交，而不会误判成用户按了 Escape。
     *
     * @param key - 会话键（与 storeFor 使用的一致）。
     */
    function releaseStore(key, store) {
      store.instances -= 1
      if (store.instances > 0) return
      releaseSeq += 1
      store.releasedSeq = releaseSeq
      store.suggestionId = undefined
      store.observedSuggestionId = undefined
      pruneStores()
    }

    /** 保留的会话超过上限时，清掉最久没看、且确实已经离开的会话状态。 */
    function pruneStores() {
      if (stores.size <= MAX_KEPT_STORES) return
      const idle = [...stores.entries()]
        .filter(([, store]) => store.instances === 0 && store.releasedSeq !== undefined)
        .sort((a, b) => a[1].releasedSeq - b[1].releasedSeq)
      for (const [key, store] of idle) {
        if (stores.size <= MAX_KEPT_STORES) break
        resetStore(store)
        stores.delete(key)
      }
    }

    /** 清掉一个会话的候选与在途请求。 */
    function resetStore(store) {
      // 先失效身份，再取消传输；取消产生的回调也不能改写状态。
      store.request = null
      if (store.controller !== null) {
        try {
          store.controller.abort()
        } catch {
          /* 已结束的请求再取消一次不是错误 */
        }
        store.controller = null
      }
      store.candidate = undefined
      store.status = 'idle'
      store.turnEnded = false
      store.suggestionId = undefined
      store.observedSuggestionId = undefined
      notifyStore(store)
    }

    /**
     * 写一行控制台日志（Ctrl+Shift+I → Console，搜索 dsh-next-prompt）。
     * @param level - 'info' | 'warn'。
     * @param message - 日志内容。
     */
    function log(level, message) {
      try {
        console[level](`dsh-next-prompt: ${message}`)
      } catch {
        /* 没有 console 不影响功能 */
      }
    }

    /**
     * 调用宿主半的 RPC，返回解析后的 JSON。
     * @param body - 请求体。
     * @param signal - 可选的取消信号。
     */
    function rpc(body, signal) {
      let request
      try {
        request = window.fetch(RPC_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        })
      } catch (error) {
        return Promise.reject(error)
      }
      return Promise.resolve(request)
        .then((response) => {
          // 路由未注册时宿主会回 404 页面，直接 json() 只会得到一句难懂的解析错误。
          if (response && response.ok === false && response.status === 404) {
            throw new Error('宿主半的 RPC 路由不存在（404），请确认插件已启用并重启桌面端')
          }
          return response.json()
        })
    }

    /**
     * 向宿主半请求一条候选提示词。
     *
     * @param sessionId - 会话 id。
     * @param draft - 当前草稿（通常为空；非空时宿主半也能据此判断意图）。
     * @param store - 该会话的状态对象。
     */
    function generate(sessionId, draft, store) {
      if (store.status === 'loading') return

      let controller
      try {
        controller = new AbortController()
      } catch {
        controller = null
      }

      store.status = 'loading'
      store.controller = controller
      const requestToken = {}
      store.request = requestToken
      notifyStore(store)

      const started = Date.now()
      log('info', '回答结束，开始请求提示词')
      const finish = (candidate, note) => {
        if (store.request !== requestToken || controller?.signal.aborted) return
        // 失败时界面上什么都不显示，留一条控制台日志便于排查（Ctrl+Shift+I 查看）。
        if (note !== undefined) log('warn', `没有拿到提示词：${note}（${Date.now() - started}ms）`)
        else if (typeof candidate === 'string' && candidate !== '') log('info', `已拿到提示词（${Date.now() - started}ms）`)
        store.request = null
        store.controller = null
        store.status = 'idle'
        if (typeof candidate === 'string' && candidate !== '') {
          store.candidate = candidate
        }
        notifyStore(store)
      }

      // 以宿主监听到的回合结束为准：宿主判断这一轮是否正常完成，并且同一回合只生成一次。
      rpc({
        method: 'suggestion',
        sessionId,
        draft,
        afterTurn: Number.isInteger(store.turn) ? store.turn : -1,
        waitMs: TURN_WAIT_MS,
      }, controller?.signal)
        .then((payload) => {
          // 记下宿主处理过的回合号（成功或跳过都算），之后只要更新回合的建议。
          if (store.request === requestToken && !controller?.signal.aborted
            && Number.isInteger(payload?.turn) && payload.turn > (Number.isInteger(store.turn) ? store.turn : -1)) {
            store.turn = payload.turn
          }
          if (!payload || payload.ok !== true) {
            // 失败响应没有候选，不影响输入框的其他功能。
            finish(undefined, typeof payload?.message === 'string' ? payload.message : '没有可用的提示词')
            return
          }
          const candidate = typeof payload.candidate === 'string' ? payload.candidate : ''
          finish(candidate.slice(0, MAX_RENDER_CHARS), undefined)
        })
        .catch((error) => {
          const aborted = controller !== null && controller.signal.aborted === true
          finish(undefined, aborted ? undefined : `请求失败：${String(error?.message ?? error)}`)
        })
    }

    /**
     * 重开 DSH 后第一次看到这个会话时，向宿主要磁盘里缓存的提示词。
     *
     * 宿主只在「缓存之后没有新的对话」时才返回。等待期间如果已经开始了新回合、
     * 拿到了新的提示词或正在请求，就丢弃这个旧结果。
     *
     * @param sessionId - 会话 id。
     * @param store - 该会话的状态对象。
     */
    function restoreCached(sessionId, store, attempt = 1) {
      store.restoreTried = true
      const superseded = () => store.candidate !== undefined || store.status !== 'idle' || store.turnRunning || store.turnEnded
      // 刚启动时宿主可能还没注册好路由、或还没加载好这个会话：稍后再问，最多 RESTORE_ATTEMPTS 次。
      const retry = () => {
        if (attempt >= RESTORE_ATTEMPTS) return false
        setTimeout(() => {
          if (!superseded()) restoreCached(sessionId, store, attempt + 1)
        }, RESTORE_RETRY_MS)
        return true
      }
      rpc({ method: 'cached', sessionId })
        .then((payload) => {
          if (payload?.code === 'NOT_READY' && retry()) return
          if (!payload || payload.ok !== true || typeof payload.candidate !== 'string' || payload.candidate === '') return
          if (superseded()) return
          log('info', '已还原上次的提示词')
          store.candidate = payload.candidate.slice(0, MAX_RENDER_CHARS)
          notifyStore(store)
        })
        .catch(() => {
          // 还原只是锦上添花：重试几次仍失败就当没有缓存。
          retry()
        })
    }

    /** 用户关掉了提示词：让宿主把缓存也删掉，重开后不再出现。 */
    function forgetCached(sessionId) {
      if (typeof sessionId !== 'string') return
      rpc({ method: 'dismiss', sessionId }).catch(() => {
        /* 删不掉最多是重开后再出现一次 */
      })
    }

    /**
     * 按 ↑ / ↓ 时，向宿主半要这个会话发送过的第 `index` 条内容（0 是最近一条）并写入草稿。
     *
     * 历史只存在宿主侧的会话记录里（InputActions / InputState 都不提供），
     * 所以这里走一次本机 RPC；等待期间用户改了输入框、切换了会话、
     * 输入被锁或组件已卸载时，一律不覆盖。已经翻到最早一条时什么也不做。
     *
     * @param sessionId - 按键时的会话 id。
     * @param store - 该会话的状态对象。
     * @param interactionRef - 组件最新的草稿、锁定状态与 inputActions。
     * @param index - 要第几条。
     * @param input - 按键时的输入框。
     * @param anchorRef - 当前浮层的定位锚点。
     * @param history - 当前输入实例的一次按键监听周期。
     */
    function recallSent(sessionId, store, interactionRef, index, input, anchorRef, history) {
      if (history.pending) return
      const { draft, draftRev, actions } = interactionRef.current
      const text = domTextOf(input)
      history.pending = true
      const warn = (message) => log('warn', `没有取到发送过的内容：${message}`)
      rpc({ method: 'lastSent', sessionId, index })
        .then((payload) => {
          if (!history.active || payload?.code === 'END_OF_HISTORY') return
          if (payload?.code === 'DISABLED') {
            history.recall = undefined
            resetStore(store)
            return
          }
          if (!payload || payload.ok !== true || typeof payload.text !== 'string' || payload.text === '') {
            warn(typeof payload?.message === 'string' ? payload.message : '会话里没有可用的消息')
            return
          }
          const current = interactionRef.current
          if (store.instances === 0 || !current || current.sessionId !== sessionId) return
          if (current.actions !== actions || current.placeholder || current.locked || current.removed) return
          if (current.draft !== draft || current.draftRev !== draftRev) return
          if (focusedComposerInput(anchorRef.current, sessionId) !== input || domTextOf(input) !== text) return
          actions.setDraft(payload.text)
          // 记录这次写入后的版本。编辑再撤销或手动输入同样的字，也不再是这条历史。
          history.recall = { index, text: payload.text, draftRev: actions.captureInsertion?.()?.draftRev }
        })
        .catch((error) => warn(String(error?.message ?? error)))
        .finally(() => {
          history.pending = false
        })
    }

    /** 比较输入框文字与翻出的原文，仅忽略换行符差异。 */
    function sameText(a, b) {
      const normalize = (text) => String(text).replace(/\r\n?/g, '\n')
      return normalize(a) === normalize(b)
    }

    /**
     * 光标是否在输入框文字的开头（`edge` 为 'start'）或结尾（'end'）。
     *
     * 多行内容里 ↑ / ↓ 要留给光标换行，只有光标已经到头时才翻历史；
     * 单行内容不用看光标。读不到选区时保守地返回 false，把按键交还给输入框。
     */
    function caretAtEdge(input, text, edge) {
      if (!text.includes('\n')) return true
      try {
        const selection = typeof window.getSelection === 'function' ? window.getSelection() : null
        if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return false
        const { startContainer, startOffset } = selection.getRangeAt(0)
        const atStart = edge === 'start'
        if (startContainer === input) return startOffset === (atStart ? 0 : input.childNodes.length)
        // Range 不含段间换行。先限定首尾段，再逐字检查，空格也是草稿的一部分。
        const blocks = paragraphsOf(input)
        const block = blocks ? blocks[atStart ? 0 : blocks.length - 1] : input
        if (!block.contains(startContainer)) return false
        const range = document.createRange()
        range.selectNodeContents(block)
        if (atStart) range.setEnd(startContainer, startOffset)
        else range.setStart(startContainer, startOffset)
        return range.toString() === ''
      } catch {
        return false
      }
    }

    /**
     * 算出这次 ↑ / ↓ 要翻到第几条；不该拦截时返回 undefined。
     *
     * - 输入框为空：↑ 取最近一条，↓ 不拦截。
     * - 输入框里还是上次翻出的原文、光标在头（↑）或尾（↓）：↑ 往更早翻，↓ 往回翻；
     *   在最近一条上按 ↓ 返回 -1，表示清空输入框。
     * - 其他情况（自己打的字、改过的历史）一律交给光标移动。
     */
    function historyStep(key, current, input, recall) {
      const text = domTextOf(input)
      if (current.draft === '' && text === '') return key === 'ArrowUp' ? 0 : undefined
      if (!recall || current.draftRev !== recall.draftRev) return undefined
      if (current.draft !== recall.text || !sameText(text, recall.text)) return undefined
      if (!caretAtEdge(input, text, key === 'ArrowUp' ? 'start' : 'end')) return undefined
      return key === 'ArrowUp' ? recall.index + 1 : recall.index - 1
    }

    /** DSH 0.2.2 起，composerSeat 的 will-change: transform 会让 fixed 浮层改以它的内边框为原点。 */
    function fixedContainerOf(ghost) {
      for (let node = ghost.parentElement; node; node = node.parentElement) {
        const style = window.getComputedStyle(node)
        if (style.display === 'contents') continue
        if (
          ['transform', 'translate', 'scale', 'rotate', 'perspective', 'filter', 'backdropFilter']
            .some((key) => style[key] && style[key] !== 'none')
          || /(?:^|,)\s*(?:transform|translate|scale|rotate|perspective|filter|backdrop-filter)\s*(?:,|$)/.test(style.willChange)
          || /(?:^|\s)(?:layout|paint|strict|content)(?:\s|$)/.test(style.contain)
          || style.contentVisibility === 'auto'
        ) {
          return {
            node,
            leftBorder: parseFloat(style.borderLeftWidth) || 0,
            topBorder: parseFloat(style.borderTopWidth) || 0,
            width: style.boxSizing === 'border-box' ? parseFloat(style.width) : NaN,
            height: style.boxSizing === 'border-box' ? parseFloat(style.height) : NaN,
          }
        }
      }
      return null
    }

    // offsetWidth/Height 取整。尺寸仍匹配时优先用布局时读到的 border-box 小数值。
    function axisScale(size, offset, measured) {
      if (!offset || !size) return 1
      if (Math.round(measured) === offset) return size / measured
      return Math.abs(size - offset) > 0.5 ? size / offset : 1
    }

    /** 输入框的包围盒是视口坐标。滚动时重读位置和缩放，复用上次布局找到的包含块。 */
    function alignGhost(ghost, input, container) {
      let { left, top, width, height } = input.getBoundingClientRect()
      if (container) {
        const { node, leftBorder, topBorder } = container
        const box = node.getBoundingClientRect()
        const sx = axisScale(box.width, node.offsetWidth, container.width)
        const sy = axisScale(box.height, node.offsetHeight, container.height)
        left = (left - box.left) / sx - leftBorder + (node.scrollLeft || 0)
        top = (top - box.top) / sy - topBorder + (node.scrollTop || 0)
        width /= sx
        height /= sy
      }
      ghost.style.left = `${left}px`
      ghost.style.top = `${top}px`
      ghost.style.width = `${width}px`
      ghost.style.height = `${height}px`
      ghost.style.maxHeight = `${height}px`
    }

    /** 把输入框计算样式里影响排版的属性逐一复制到浮层。 */
    function copyTypography(ghost, input) {
      const style = window.getComputedStyle(input)
      const copy = [
        'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing',
        'lineHeight', 'textAlign', 'textIndent', 'textTransform', 'wordSpacing',
        'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
        'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
        'boxSizing',
      ]
      for (const property of copy) {
        const value = style[property]
        if (typeof value === 'string' && value !== '') ghost.style[property] = value
      }
    }

    // Lexical 用多个段落表示多行，根节点的 textContent 和 Range 都会丢掉段间换行。
    function paragraphsOf(input) {
      if (input.children?.length > 1) {
        const blocks = Array.from(input.children)
        if (blocks.every((node) => node.tagName === 'P')) return blocks
      }
    }

    /**
     * 读取输入框当前的可见文本。
     *
     * **这是本插件最容易踩的一个坑**：DSH 的 composer 输入框不是 `<textarea>`，
     * 而是 Lexical 驱动的 `contentEditable` 容器（`<div data-composer-input
     * contenteditable="true" role="textbox">`）。它的 `.value` 恒为 `undefined`，
     * 文本在 `.textContent` 里。若按 textarea 的 `.value !== ''` 判断「是否为空」，
     * 会得到 `undefined !== ''` → 永远判定为「非空」→ 右方向键永远不生效。
     *
     * 因此两种形态都要支持：`<textarea>` 读 `.value`，contentEditable 读
     * `.textContent`。
     *
     * @param input - 输入框元素。
     * @returns 当前文本；无法读取时返回空串。
     */
    function domTextOf(input) {
      if (!input) return ''
      if (typeof input.value === 'string') return input.value
      const blocks = paragraphsOf(input)
      if (blocks) return blocks.map((node) => node.textContent).join('\n')
      if (typeof input.textContent === 'string') return input.textContent
      return ''
    }

    /**
     * 找到这个浮层所属 composer 卡片里的输入容器。
     *
     * 优先用 `[data-composer-input]` 锚点；同时兼容更早/更晚版本把它渲染成
     * `<textarea>` 的形态。两者都必须能命中，否则整个交互失效。
     *
     * @param anchor - 浮层的锚点元素（位于同一张 composer 卡片内）。
     */
    function findComposerInput(anchor) {
      if (!anchor || typeof anchor.closest !== 'function') return null
      const card = anchor.closest(CARD_SELECTOR)
      if (!card) return null
      const candidate = card.querySelector(INPUT_SELECTOR) ?? card.querySelector('textarea')
      if (candidate === null || candidate === undefined) return null
      const isTextarea = candidate.tagName === 'TEXTAREA'
      const isEditable = candidate.isContentEditable === true
        || candidate.getAttribute?.('contenteditable') === 'true'
      return isTextarea || isEditable ? candidate : null
    }

    /**
     * 输入框存在且焦点在它上面（或在它内部）时返回输入框，否则返回 null。
     *
     * contentEditable 场景下 Lexical 可能把焦点放在输入容器自身或其子节点上，
     * 因此两种情况都算。
     *
     * @param anchor - 浮层的锚点元素。
     */
    function focusedComposerInput(anchor, sessionId) {
      const input = findComposerInput(anchor)
      if (!input || input.disabled || input.readOnly || input.getAttribute('aria-disabled') === 'true'
        || input.getAttribute('data-composer-composing') !== null) return null
      const card = input.closest(CARD_SELECTOR)
      // 补全菜单尚未高亮任何选项时，宿主允许 Tab 继续冒泡。
      if (card?.querySelector('[data-trigger-menu]')) return null
      const owner = card?.getAttribute('data-composer-session')
      const session = input.closest('[data-conversation-session]')?.getAttribute('data-conversation-session')
      if ((owner != null && owner !== sessionId) || (session != null && session !== sessionId)) return null
      const focused = document.activeElement
      if (focused === input || (typeof input.contains === 'function' && input.contains(focused))) return input
      return null
    }

    /**
     * 恒等选择器。
     *
     * 提到模块作用域而不是写在组件里，是因为 `useInput` 是基于
     * useSyncExternalStore 的快照选择器：一个稳定的引用更符合它的用法。
     */
    const selectSelf = (state) => state

    /** 原生建议 id 的自增序号，保证每次提交的 id 都不同。 */
    let nativeSeq = 0

    /** 读取 InputState 快照里的草稿。 */
    function draftOf(input) {
      return input && typeof input.draft === 'string' ? input.draft : ''
    }

    /** 是否处于不可编辑的状态（正在裁决、被斜杠命令占用或正在提交）。 */
    function inputLocked(input) {
      const phase = input && typeof input.phase === 'string' ? input.phase : 'idle'
      return phase === 'adjudicating' || phase === 'claimed' || phase === 'submitting' || phase === 'sending'
    }

    function SuggestionPlaceholder({ matched }) {
      return h('span', {
        'data-dsh-next-prompt': 'placeholder',
        'data-session-id': matched.sessionId,
      }, matched.text)
    }

    // 只有当前输入卡片中实际显示的建议才接收按键。chain 可能由更高优先级的插件占用。
    function suggestionShown(input, current, ghost) {
      if (current.placeholder) {
        const holder = input.nextElementSibling
        if (!holder?.matches('[data-composer-placeholder]')) return false
        ghost = holder.querySelector('[data-dsh-next-prompt="placeholder"]')
        if (!ghost || ghost.dataset.sessionId !== current.sessionId) return false
      }
      if (!ghost || ghost.hidden || ghost.isConnected === false || ghost.textContent !== current.candidate) return false
      if (ghost.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return false
      const box = ghost.getBoundingClientRect()
      return box.width > 0 && box.height > 0
    }

    // 同一输入框可能有多个浮层：每个实例只释放自己的抑制标记。
    const placeholderUsers = new WeakMap()
    function suppressPlaceholder(input) {
      placeholderUsers.set(input, (placeholderUsers.get(input) ?? 0) + 1)
      input.setAttribute?.('data-dsh-next-prompt', 'on')
      return () => {
        const remaining = (placeholderUsers.get(input) ?? 1) - 1
        if (remaining > 0) placeholderUsers.set(input, remaining)
        else {
          placeholderUsers.delete(input)
          input.removeAttribute?.('data-dsh-next-prompt')
        }
      }
    }

    /**
     * 幽灵文本组件。
     *
     * 注册进 `conversation.input.overlay`：该槽位渲染在常驻 composer 卡片**内部**，
     * 因此可以就近找到同一张卡片里的输入框，并且随会话挂载/卸载。
     *
     * 只使用该槽位**文档化**的标准 props（见 `Slots.listSubTree` 的 standardProps）：
     * `useInput`、`inputActions`、`useSession`、`sessionId`。
     * 注意：这里刻意**不**依赖一个裸的 `props.session`——槽位标准属性里只有
     * `useSession` 选择器与 `sessionId`，而且 `SessionSnapshot` 并没有 `turnEnds`
     * 字段，所以「轮次是否结束」只能由 `running` 的跳变推断（见下）。
     *
     * @param slots - 宿主的槽位服务。
     * @param form - 宿主共享的当前插件设置快照（可选）。
     * @param props - 槽位标准属性。
     */
    function GhostPrefill(slots, form, props) {
      const ownerId = typeof props?.sessionId === 'string'
        ? props.sessionId
        : (typeof props?.session?.sessionId === 'string' ? props.session.sessionId : undefined)
      const actions = props?.inputActions

      // `useInput` / `useSession` 都是槽位标准 prop。同时兼容把快照直接挂在
      // `props.input` / `props.session` 上的形态，便于测试与旧版本。
      const inputSnapshot = typeof props?.useInput === 'function'
        ? props.useInput(selectSelf)
        : props?.input
      const sessionSnapshot = typeof props?.useSession === 'function'
        ? props.useSession(selectSelf)
        : props?.session

      // 切换会话的一帧里，旧快照不能驱动新会话生成或写入。
      const stale = (typeof props?.useSession === 'function' && !sessionSnapshot)
        || (sessionSnapshot?.sessionId != null && sessionSnapshot.sessionId !== ownerId)
      const sessionId = stale ? undefined : ownerId
      const draft = draftOf(inputSnapshot)
      const running = sessionSnapshot?.running === true
      // 会话已被移除（归档/删除）时不应再展示或生成。
      const removed = sessionSnapshot?.removed === true
      const busy = running || removed
      // 表单 unavailable 时仍可能带着上次读取的值，仅采信 ready 状态。
      const settings = form?.getSnapshot()
      const enabled = settings?.status !== 'ready' || settings.value?.enabled !== false
      const locked = !enabled || sessionId === undefined || inputLocked(inputSnapshot) || typeof inputSnapshot?.draft !== 'string'
        || Boolean(inputSnapshot.attachmentIds?.length || inputSnapshot.occurrences?.length)

      const anchorRef = react.useRef(null)
      const ghostRef = react.useRef(null)
      const [, forceRender] = react.useReducer((value) => value + 1, 0)
      const interactionRef = react.useRef(null)
      interactionRef.current = { sessionId, draft, draftRev: inputSnapshot?.draftRev, busy, removed, locked, actions }

      const store = storeFor(sessionId)

      // 与插件页共享只读订阅。下面的挂载重绘也会补读首次订阅前的更新。
      react.useEffect(() => form?.subscribe(forceRender), [form, forceRender])

      // 会话切换或卸载时注销本实例。注销不会清空状态（见 releaseStore），
      // 因此同一会话并存多个实例、StrictMode 的 mount→unmount→mount 双挂载、
      // 以及切走再切回，都继续使用同一份候选。
      react.useEffect(() => {
        const key = typeof sessionId === 'string' ? sessionId : ''
        retainStore(store)
        store.listeners.add(forceRender)
        // 补上 render 到订阅之间可能已经发生的共享状态更新。
        forceRender()
        return () => {
          store.listeners.delete(forceRender)
          releaseStore(key, store)
        }
      }, [sessionId, store, forceRender])

      // Agent 开始回答时，上一轮的候选已经过期：清掉候选，并记下「正在回答」；
      // 等它重新空闲下来（running: true → false）时登记一次「回答结束」，
      // 由下面的生成 effect 消费。
      //
      // 这里用不到 `turnEnds`：`SessionSnapshot` 只提供 running/removed 等字段，
      // 而 running 的跳变恰好就是「一轮结束」这个时机。
      react.useEffect(() => {
        if (!enabled) {
          store.turnRunning = false
          resetStore(store)
          return
        }
        if (!busy) {
          if (store.turnRunning) {
            store.turnRunning = false
            store.turnEnded = true
          }
          return
        }
        // 原生建议也要一起撤下，避免回答过程中残留上一轮的灰字。
        const dismiss = interactionRef.current?.actions?.dismissSuggestion
        if (store.suggestionId !== undefined && typeof dismiss === 'function') {
          try {
            dismiss(store.suggestionId)
          } catch {
            /* 已被 Harness 自己撤下 */
          }
        }
        resetStore(store)
        // 正在回答时，缓存里的提示词已经过时（宿主在新回合开始时也会删掉它）。
        store.restoreTried = true
        // 会话被移除不算「回答中」，之后也不会有「回答结束」。
        store.turnRunning = running
      }, [busy, running, store, enabled])

      // 重开 DSH 后切回会话：内存里什么都没有时，问一次宿主有没有缓存的提示词。
      react.useEffect(() => {
        if (!enabled || sessionId === undefined || store.restoreTried || busy) return
        if (store.candidate !== undefined || store.status !== 'idle' || store.turnEnded) return
        restoreCached(sessionId, store)
      }, [sessionId, busy, store, enabled])

      // 生成时机：刚有一轮回答结束、草稿为空、会话空闲、还没有候选、也没有在途请求。
      // 回答结束时草稿不为空（用户已经在打字）就先挂着，等草稿清空再生成。
      react.useEffect(() => {
        if (sessionId === undefined || !store.turnEnded) return
        if (draft !== '' || busy || locked) return
        if (store.candidate !== undefined || store.status === 'loading') return
        store.turnEnded = false
        generate(sessionId, '', store)
      }, [sessionId, draft, busy, locked, store])

      const candidate = draft === '' && !busy && !locked ? store.candidate : undefined
      const eligible = typeof candidate === 'string' && candidate !== ''

      // 保留既有内联建议接口，其显示和采纳全部由宿主负责。
      const native = typeof actions?.offerSuggestion === 'function'
      const nativeSuggestionId = typeof inputSnapshot?.suggestion?.id === 'string'
        ? inputSnapshot.suggestion.id
        : undefined
      const placeholder = slots.spec?.(PLACEHOLDER)?.kind === 'chain'
      const visible = eligible && !native
      const overlay = visible && !placeholder
      interactionRef.current.visible = visible
      interactionRef.current.placeholder = placeholder
      interactionRef.current.candidate = candidate

      react.useEffect(() => {
        if (!native) return
        const ownId = store.suggestionId
        const wasShown = ownId !== undefined && store.observedSuggestionId === ownId
        store.observedSuggestionId = nativeSuggestionId
        // 草稿仍为空时我们的建议消失了：用户按了 Escape，尊重关闭，本轮不再出现。
        // （被采纳时草稿会变成非空，走不到这里。）
        if (wasShown && nativeSuggestionId !== ownId && draft === '' && !busy && !locked) {
          store.candidate = undefined
          store.suggestionId = undefined
          notifyStore(store)
          forgetCached(sessionId)
          return
        }
        if (!eligible || (ownId !== undefined && nativeSuggestionId === ownId)) return
        nativeSeq += 1
        const id = `${ID}:${sessionId}:${nativeSeq}`
        let offered = false
        try {
          offered = actions.offerSuggestion({ id, text: candidate }) === true
        } catch {
          offered = false
        }
        if (offered) {
          store.suggestionId = id
          return
        }
        // Harness 拒绝（例如此时输入框不适合显示建议）：尊重它，不再强行展示。
        store.candidate = undefined
        store.suggestionId = undefined
        notifyStore(store)
      }, [native, eligible, candidate, nativeSuggestionId, draft, busy, locked, sessionId, actions, store])

      // 声明、撤销贡献会唤醒宿主重选。选择器只匹配这一份不可变的会话和建议，
      // 不读取可变 store；无候选时不占用槽位，保留内置提示和其他插件的机会。
      react.useEffect(() => {
        if (!visible || !placeholder) return
        const matched = { sessionId, text: candidate }
        try {
          return slots.register({
            name: PLACEHOLDER,
            select: (owner) => owner.sessionId === sessionId ? matched : null,
          }, SuggestionPlaceholder)
        } catch {
          log('warn', '未能注册输入框占位提示')
        }
      }, [slots, visible, placeholder, sessionId, candidate])

      // 展示时对齐浮层；随窗口尺寸/滚动变化重新对齐。
      react.useEffect(() => {
        const ghost = ghostRef.current
        if (!overlay || !ghost) return
        let markedInput = null
        let container = null
        let restorePlaceholder = null

        const sync = (withStyle) => {
          const input = findComposerInput(anchorRef.current)
          if (markedInput !== input) {
            restorePlaceholder?.()
            markedInput = input
            restorePlaceholder = null
            withStyle = true
          }
          if (input === null) {
            ghost.hidden = true
            return
          }
          ghost.hidden = false
          // 打上标记，让样式表隐藏 Harness 自带的输入提示（否则与幽灵文本叠字）。
          try {
            restorePlaceholder ??= suppressPlaceholder(input)
          } catch {
            /* 只读属性不是失败 */
          }
          if (withStyle && typeof window.getComputedStyle === 'function') {
            container = fixedContainerOf(ghost)
            copyTypography(ghost, input)
          }
          alignGhost(ghost, input, container)
        }

        // 滚动、尺寸变化合并成每帧最多对齐一次：页面任何地方滚动都会触发 scroll，
        // 不节流的话翻看长对话时每个滚动事件都要重新读样式、写样式。
        let frame = 0
        let scheduled = false
        let styleDirty = false
        const run = () => {
          scheduled = false
          frame = 0
          const withStyle = styleDirty
          styleDirty = false
          sync(withStyle)
        }
        const schedule = (withStyle) => {
          if (withStyle) styleDirty = true
          if (scheduled) return
          scheduled = true
          try {
            frame = window.requestAnimationFrame(run)
          } catch {
            run()
          }
        }
        const onLayout = () => schedule(true)
        const onScroll = () => schedule(false)

        sync(true)
        // 用 rAF 再对齐一次：卡片高度/宽度常常在同一帧之后才稳定。
        onLayout()

        let observer
        try {
          const input = findComposerInput(anchorRef.current)
          if (input !== null && typeof ResizeObserver === 'function') {
            observer = new ResizeObserver(onLayout)
            observer.observe(input)
            // 同时观察卡片：附件栏、notice、工具栏换行都会改变卡片高度/宽度，
            // 而输入框自身的尺寸不一定变化。只观察 input 会漏掉这些重排。
            const card = typeof input.closest === 'function' ? input.closest(CARD_SELECTOR) : null
            if (card !== null && card !== undefined) observer.observe(card)
          }
        } catch {
          observer = undefined
        }

        window.addEventListener('resize', onLayout)
        window.addEventListener('scroll', onScroll, true)
        return () => {
          if (scheduled && frame !== 0) {
            try {
              window.cancelAnimationFrame(frame)
            } catch {
              /* 已取消 */
            }
          }
          observer?.disconnect()
          window.removeEventListener('resize', onLayout)
          window.removeEventListener('scroll', onScroll, true)
          // 收起时务必摘掉标记，把 Harness 自带的提示还给用户。
          try {
            // 使用 effect 实际标记过的节点；卸载时 anchorRef 已经被摘掉。
            restorePlaceholder?.()
          } catch {
            /* 节点已卸载 */
          }
        }
      }, [overlay, candidate, sessionId])

      // 冒泡阶段让编辑器先处理菜单、历史和快捷键；只接手未消费的按键。
      react.useEffect(() => {
        if (!enabled || sessionId === undefined) return

        // 历史游标只属于当前编辑器。卸载、切换会话或关闭插件即失效。
        const history = { active: true, pending: false, recall: undefined }
        // 共享组件的守卫也覆盖部分输入法在 compositionend 后补发的关闭键。
        const composition = primitives()?.observeComposition?.(document)
        const onKeyDown = (event) => {
          if (composition?.guards(event)) return
          const { key } = event
          if (key !== 'ArrowRight' && key !== 'Tab' && key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Escape') return
          const current = interactionRef.current
          if (!current || current.sessionId !== sessionId || current.locked || current.removed) return
          if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return
          if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
          const input = focusedComposerInput(anchorRef.current, sessionId)
          if (!input || (event.target && !input.contains(event.target))) return

          if (key === 'ArrowUp' || key === 'ArrowDown') {
            // 官方占位提示对应的输入栏已有原生历史。未消费也可能是触底或光标不在末尾。
            if (current.placeholder || typeof current.actions?.setDraft !== 'function') return
            const index = historyStep(key, current, input, history.recall)
            if (index === undefined) return
            event.preventDefault()
            event.stopPropagation()
            if (index >= 0) {
              recallSent(sessionId, store, interactionRef, index, input, anchorRef, history)
              return
            }
            history.recall = undefined
            try {
              current.actions.setDraft('')
            } catch {
              /* 清不掉就保留原文 */
            }
            return
          }

          if (!current.visible || current.busy || store.candidate !== current.candidate) return
          if (current.draft !== '' || domTextOf(input) !== '' || !suggestionShown(input, current, ghostRef.current)) return
          if (key === 'Escape') {
            store.candidate = undefined
            notifyStore(store)
            forgetCached(sessionId)
            return
          }
          const { actions } = current
          try {
            // 优先使用带版本校验的单步插入。被拒绝时绝不退回整段替换。
            if (typeof actions?.captureInsertion === 'function' && typeof actions.insertText === 'function') {
              const span = actions.captureInsertion()
              if (!span || span.draftRev !== current.draftRev || !actions.insertText(current.candidate, span)) return
            } else if (typeof actions?.setDraft === 'function') {
              actions.setDraft(current.candidate)
            } else return
          } catch {
            return
          }
          event.preventDefault()
          event.stopPropagation()
          // 刻意不清掉候选：写入后草稿非空，`visible` 已经为假、幽灵文本会自动
          // 隐藏；用户把文字清空后候选可以重新出现，不必再请求一次模型。
          forceRender()
        }

        window.addEventListener('keydown', onKeyDown)
        return () => {
          history.active = false
          window.removeEventListener('keydown', onKeyDown)
          composition?.dispose()
        }
      }, [sessionId, store, enabled])

      // 定位用的零尺寸锚点始终渲染；幽灵文本只在有候选时渲染。
      return h(
        react.Fragment,
        null,
        h('span', { ref: anchorRef, 'aria-hidden': 'true', style: { display: 'none' } }),
        overlay
          ? h(
            'div',
            {
              ref: ghostRef,
              className: 'dsh-pp-ghost',
              'aria-hidden': 'true',
              'data-dsh-next-prompt': 'ghost',
            },
            candidate,
          )
          : null,
      )
    }

    /*
     * ---------------- 插件页的配置表单 ----------------
     *
     * DSH 的「插件」页不会按 Config schema 自动生成表单：页面为每个插件行渲染
     * `plugins.row.config` 槽位（key 为 `<包名>#<行 id>`），由插件自己画表单。
     * 页面把宿主的设置快照和写入函数放在 `form` 里传进来（`state` / `mutate`），
     * 只有后台导出的 Config 里标了 volatile 的字段才在其中。
     *
     * 交互与 DSH 自带的设置页一致：改动先暂存，点「保存」才一次写入；
     * 字段用户改过时显示「已修改」并可重置回默认值；离开页面丢弃未保存的改动。
     * 控件来自 DSH 共享的 `@deepseek-ai/dsh-client-ui-primitives`。
     */

    /** 本插件行在插件页里的 key：包名 + cordis.patch.yml 里的行 id。 */
    const ROW_ID = 'next-prompt'
    const ROW_CONFIG_KEY = ID + '#' + ROW_ID

    /** 正整数字段：空串表示恢复默认，其余必须是正整数。 */
    const positiveField = (field, label, hint) => ({
      field, label, hint, kind: 'number',
      format: (value) => (typeof value === 'number' ? String(value) : ''),
      parse: (text) => {
        const trimmed = text.trim()
        if (trimmed === '') return { kind: 'clear' }
        const value = Number(trimmed)
        return Number.isSafeInteger(value) && value > 0 ? { kind: 'set', value } : undefined
      },
    })
    const textField = (field, label, hint, placeholder) => ({
      field, label, hint, placeholder, kind: 'text',
      format: (value) => (typeof value === 'string' ? value : ''),
      parse: (text) => {
        const trimmed = text.trim()
        return trimmed === '' ? { kind: 'clear' } : { kind: 'set', value: trimmed }
      },
    })
    const switchField = (field, label, hint) => ({
      field, label, hint, kind: 'switch',
      format: (value) => (value === true ? 'true' : value === false ? 'false' : ''),
      parse: (text) => (text === 'true' ? { kind: 'set', value: true }
        : text === 'false' ? { kind: 'set', value: false }
          : text === '' ? { kind: 'clear' } : undefined),
    })

    /** 表单里的字段，顺序即显示顺序。兜底提示词列表不在表单里，仍写在 cordis.patch.yml。 */
    const CONFIG_FIELDS = [
      switchField('enabled', '启用', '关闭后停止生成建议和读取历史。DSH 自带的 ↑ / ↓ 仍可在光标位于末尾时翻阅已加载的历史。'),
      textField('provider', '提供方', '固定用来生成提示词的提供方，例如 deepseek。和「模型」都填才生效，留空跟随当前会话。', '跟随当前会话'),
      textField('model', '模型', '固定用来生成提示词的模型，例如 deepseek-flash。建议选响应快、不带思考的模型。', '跟随当前会话'),
      positiveField('timeoutMs', '超时（毫秒）', '单次生成的超时时间。'),
      positiveField('maxRecentTurns', '最近消息条数', '发给模型的最近消息条数，用户、助手各算一条。'),
      positiveField('maxContextChars', '上下文字符数上限', '发给模型的最近对话的总字符数上限。'),
      positiveField('maxOutputTokens', '最大输出 token 数', '单次生成的最大输出 token 数。'),
      positiveField('maxCandidateChars', '提示词字符数上限', '单条提示词的字符上限，超出会被截断。'),
      switchField('persistSuggestions', '重开后还原灰字', '把每个会话最近一条灰字存到 DSH 主目录，重开 DSH 后还原。'),
      switchField('useFallback', '生成失败时用兜底提示词', '兜底提示词列表在 cordis.patch.yml 的 fallbackPrompts 里修改。'),
    ]

    const CONFIG_LABELS = {
      unavailable: '暂时读不到本插件的配置。',
      readOnly: '配置文件是只读的，不能在这里修改。',
      saveFailed: '没有保存成功，请检查填写的值后重试。',
      save: '保存',
      saving: '正在保存…',
    }

    /** 取 DSH 共享的界面组件；旧版本或测试环境没有时返回 undefined。 */
    function primitives() {
      try {
        const module = require('@deepseek-ai/dsh-client-ui-primitives')
        return typeof module?.SettingsForm === 'function' && typeof module?.SettingsValueField === 'function' ? module : undefined
      } catch {
        return undefined
      }
    }

    /** 字段在用户层里有没有值：有就是「已修改」。 */
    function storedIn(user, field) {
      return user !== null && typeof user === 'object' && Object.prototype.hasOwnProperty.call(user, field)
    }

    /**
     * 根据宿主快照和暂存的改动，算出每个字段的显示状态与保存时要写的操作。
     *
     * @param state - 宿主的设置快照（value / base / user / writable / status）。
     * @param drafts - 暂存的改动：`{ [field]: { text, clear } }`。
     * @returns 每个字段的 `{ text, overridden, invalid }`，以及保存要发的 ops。
     */
    function planConfig(state, drafts) {
      const fields = {}
      const ops = []
      let invalid = false
      for (const spec of CONFIG_FIELDS) {
        const current = spec.format(state?.value?.[spec.field])
        const draft = drafts[spec.field]
        if (draft === undefined) {
          fields[spec.field] = { text: current, overridden: storedIn(state?.user, spec.field), invalid: false }
          continue
        }
        if (draft.clear) {
          fields[spec.field] = { text: draft.text, overridden: false, invalid: false }
          if (storedIn(state?.user, spec.field)) ops.push({ op: 'unset', path: [spec.field] })
          continue
        }
        const write = spec.parse(draft.text)
        fields[spec.field] = { text: draft.text, overridden: write?.kind === 'set', invalid: write === undefined }
        if (write === undefined) {
          invalid = true
          continue
        }
        if (draft.text === current) continue
        ops.push(write.kind === 'clear' ? { op: 'unset', path: [spec.field] } : { op: 'set', path: [spec.field], value: write.value })
      }
      return { fields, ops, invalid }
    }

    /** 插件页里本插件的配置表单。 */
    function ConfigFormView({ form, ui }) {
      const [drafts, setDrafts] = react.useState({})
      const [saving, setSaving] = react.useState(false)
      const [failed, setFailed] = react.useState(false)
      // 暂存时记下当时的修订号，保存时用它防止覆盖别处更新过的配置。
      const revisionRef = react.useRef(undefined)
      const mounted = react.useRef(false)
      react.useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
      }, [])

      const state = form.state
      const { fields, ops, invalid } = planConfig(state, drafts)
      const dirty = Object.keys(drafts).length > 0 && (ops.length > 0 || invalid)
      const disabled = state?.writable !== true || saving

      const stage = (field, edit) => {
        if (revisionRef.current === undefined) revisionRef.current = state?.revision
        setFailed(false)
        setDrafts((previous) => ({ ...previous, [field]: edit }))
      }
      const discard = () => {
        revisionRef.current = undefined
        setDrafts({})
        setFailed(false)
      }
      const save = () => {
        if (!dirty || invalid || saving || state?.writable !== true) return
        setSaving(true)
        setFailed(false)
        Promise.resolve()
          .then(() => form.mutate(ops, revisionRef.current))
          .then((landed) => {
            if (!mounted.current) return
            if (landed === true) discard()
            else setFailed(true)
          }, () => {
            if (mounted.current) setFailed(true)
          })
          .finally(() => {
            if (mounted.current) setSaving(false)
          })
      }

      const shell = {
        available: state?.status === 'ready',
        writable: state?.writable === true,
        dirty,
        invalid,
        saving,
        failed,
      }
      const controls = CONFIG_FIELDS.map((spec) => {
        const field = fields[spec.field]
        const reset = () => stage(spec.field, { text: spec.format(state?.base?.[spec.field]), clear: true })
        if (spec.kind === 'switch' && typeof ui.Switch === 'function') {
          return h('div', { key: spec.field, className: 'dsh-pp-switch' },
            h('div', { className: 'dsh-pp-switch-text' },
              h('span', { className: 'dsh-pp-switch-label' }, spec.label),
              h('span', { className: 'dsh-pp-switch-hint' }, spec.hint)),
            h(ui.Switch, {
              checked: field.text === 'true',
              label: spec.label,
              disabled,
              onChange: (next) => stage(spec.field, { text: next ? 'true' : 'false', clear: false }),
            }))
        }
        return h(ui.SettingsValueField, {
          key: spec.field,
          id: `dsh-next-prompt-${spec.field}`,
          label: spec.label,
          hint: spec.hint,
          placeholder: spec.placeholder,
          numeric: spec.kind === 'number',
          text: field.text,
          overridden: field.overridden,
          invalid: field.invalid,
          overriddenLabel: '已修改',
          resetLabel: '恢复默认',
          invalidLabel: spec.kind === 'number' ? '请填写正整数，留空则恢复默认。' : '这个值不能用。',
          disabled,
          onEdit: (text) => stage(spec.field, { text, clear: false }),
          onReset: reset,
        })
      })
      return h(ui.SettingsForm, { labels: CONFIG_LABELS, state: shell, onSave: save, onDiscard: discard },
        h('div', { className: 'dsh-pp-config' }, ...controls))
    }

    /** `plugins.row.config` 的注册组件：`summary` 给一句说明，`page` 画表单。 */
    function ConfigPage({ view, form }) {
      if (view !== 'page') return '下一句建议和 ↑ / ↓ 翻历史的设置'
      const ui = primitives()
      if (ui === undefined) return h('p', null, '这个 DSH 版本没有提供设置表单组件，请在 cordis.patch.yml 里修改配置。')
      if (form === undefined || form === null || typeof form.mutate !== 'function') {
        return h('p', null, CONFIG_LABELS.unavailable)
      }
      return h(ConfigFormView, { form, ui })
    }

    const name = 'dsh-next-prompt-client'
    const inject = ['slots']

    /**
     * 注册浮层进 composer 卡片内部。
     *
     * 该版本没有声明 `conversation.input.overlay` 时，`inject` 回调不会执行，
     * 插件安静地降级为「什么都不显示」，而不是让整个输入区报错。
     *
     * @param ctx - 客户端 cordis context。
     */
    function apply(ctx) {
      try {
        // 与 dsh-prompt-for-me 一致，优先用 ctx.get 取服务；属性访问只作兼容。
        const slots = (typeof ctx?.get === 'function' ? ctx.get('slots') : undefined) ?? ctx?.slots
        if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
          ctx?.logger?.warn?.('dsh-next-prompt: slots 服务不可用，未注册任何界面')
          return
        }
        slots.inject('conversation.input.overlay', () => {
          let form
          try {
            const shared = ctx.get?.('configForms')?.get?.(ROW_ID)
            if (typeof shared?.getSnapshot === 'function' && typeof shared.subscribe === 'function') form = shared
          } catch {
            // 旧宿主不提供共享表单，仍由后台判断开关。
          }
          return slots.register({
            name: 'conversation.input.overlay',
            id: ROW_ID,
            order: 40,
            label: '下一句建议 / Next prompt',
          }, GhostPrefill.bind(null, slots, form))
        })
      } catch (error) {
        ctx?.logger?.warn?.(`dsh-next-prompt: 无法注册浮层：${String(error?.message ?? error)}`)
      }
      try {
        // 插件页打开本插件时才声明这个槽位；没有这个槽位的 DSH 版本不会执行回调。
        const slots = (typeof ctx?.get === 'function' ? ctx.get('slots') : undefined) ?? ctx?.slots
        slots?.inject?.('plugins.row.config', () => slots.register({
          name: 'plugins.row.config',
          key: ROW_CONFIG_KEY,
        }, ConfigPage))
      } catch (error) {
        ctx?.logger?.warn?.(`dsh-next-prompt: 无法注册配置页：${String(error?.message ?? error)}`)
      }
    }

    exports.apply = apply
    /** 只供测试使用。 */
    exports.__internals = { ConfigPage, ConfigFormView, planConfig, ROW_CONFIG_KEY }
    exports.inject = inject
    exports.name = name
    return module.exports
  },
})

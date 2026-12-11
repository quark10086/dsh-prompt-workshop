/**
 * dsh-prompt-workshop · client half
 *
 * 两个注册点，共用一份模块级 store：
 *  - conversation.input.left  → 输入框工具条上的「优化」按钮
 *  - conversation.input.dock  → 按钮上方展开的面板（官方槽位：输入卡上方的全宽条目，
 *    宽度 min(100%, 输入卡上限 + 76px)，即每侧最多比输入框宽 38px ≈ 1cm）
 *
 * 与 Host 只通过 /plugins/dsh-prompt-workshop/* 同源接口通信；不写全局路由、不碰其它文件。
 */
window.__ModuleLoader__.load({
  id: 'dsh-prompt-workshop',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement

    const ROUTE = '/plugins/dsh-prompt-workshop'
    const INTENTS = [
      { key: 'auto', label: '自动' },
      { key: 'text', label: '文本' },
      { key: 'image', label: '图片' },
      { key: 'video', label: '视频' },
    ]
    const INTENT_LABEL = { text: '文本', image: '图片', video: '视频', auto: '自动' }

    /* ───────────────────────── 通信 ───────────────────────── */

    async function post(path, body) {
      let res
      try {
        res = await fetch(ROUTE + path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
        })
      } catch (err) {
        throw new Error(`连不上插件进程：${err && err.message ? err.message : err}`)
      }
      let payload = null
      try {
        payload = await res.json()
      } catch {
        payload = null
      }
      if (!res.ok || (payload && payload.ok === false)) {
        throw new Error((payload && payload.error) || `服务返回 ${res.status}`)
      }
      return payload && payload.data !== undefined ? payload.data : payload || {}
    }

    /* ───────────────────────── store ───────────────────────── */

    const INITIAL = {
      open: false,
      busy: false,
      error: '',
      notice: '',
      intent: 'auto',
      resolved: '',
      versions: [],
      active: 0,
      edits: {},
      cap: 5,
      used: 0,
      remaining: 5,
      drift: null,
      mode: 'browse',
      showSet: false,
      profile: null,
      form: { cap: 5, threshold: 0.45, useMemory: true, model: '' },
      gate: { step: 1, checked: false, typed: '', marks: [], countdown: 0, nonce: '' },
    }

    let state = { ...INITIAL }
    const listeners = new Set()
    /** 本会话的输入机句柄，由按钮组件每次渲染时刷新。 */
    const api = { actions: null, draft: '' }

    function set(patch) {
      const next = typeof patch === 'function' ? patch(state) : patch
      state = { ...state, ...next }
      listeners.forEach((fn) => {
        try {
          fn()
        } catch {
          /* 单个订阅者出错不影响其它 */
        }
      })
    }

    function useForge() {
      return React.useSyncExternalStore(
        (callback) => {
          listeners.add(callback)
          return () => listeners.delete(callback)
        },
        () => state,
        () => state,
      )
    }

    const resetGate = () => set({ gate: { step: 1, checked: false, typed: '', marks: [], countdown: 0, nonce: '' } })

    /* ───────────────────────── 行为 ───────────────────────── */

    async function run(append) {
      const text = String(api.draft || '').trim()
      if (!text) {
        set({ error: '输入框还是空的，先写下你想优化的内容' })
        return
      }
      set({ busy: true, error: '', notice: '' })
      try {
        const data = await post('/run', { text, intent: state.intent, count: 2, used: state.used })
        const next = (data.versions || []).map((v) => ({
          title: String(v.title || '版本'),
          prompt: String(v.prompt || ''),
          notes: Array.isArray(v.notes) ? v.notes.map(String) : [],
        }))
        if (!next.length) throw new Error('这次没有拿到可用版本，再试一次')
        if (append) {
          const startAt = state.versions.length
          set((prev) => ({ versions: prev.versions.concat(next), active: startAt, busy: false }))
        } else {
          set({ versions: next, edits: {}, active: 0, busy: false })
        }
        set({
          cap: Number(data.cap) || state.cap,
          used: Number(data.used) || 0,
          remaining: Number(data.remaining) || 0,
          resolved: data.intent && data.intent !== 'auto' ? data.intent : '',
          drift: data.drift || null,
        })
      } catch (err) {
        set({ busy: false, error: err && err.message ? err.message : String(err) })
      }
    }

    function toggle() {
      const open = !state.open
      set({ open, error: '', notice: '', mode: 'browse' })
      if (open && !state.versions.length && String(api.draft || '').trim()) run(false)
    }

    function close() {
      set({ open: false, mode: 'browse' })
    }

    function currentText() {
      const item = state.versions[state.active]
      if (!item) return ''
      const edited = state.edits[state.active]
      return typeof edited === 'string' ? edited : item.prompt
    }

    function apply(send) {
      const text = currentText()
      if (!text.trim()) {
        set({ error: '这一版是空的' })
        return
      }
      const item = state.versions[state.active] || {}
      const edited = typeof state.edits[state.active] === 'string' && state.edits[state.active] !== item.prompt
      const actions = api.actions
      try {
        if (actions && typeof actions.setDraft === 'function') actions.setDraft(text)
      } catch (err) {
        set({ error: `回填失败：${err && err.message ? err.message : err}` })
        return
      }
      post('/feedback', {
        srcText: api.draft,
        finalText: text,
        intent: state.resolved || (state.intent === 'auto' ? null : state.intent),
        title: item.title,
        edited,
      }).catch(() => {})
      close()
      if (send && actions && typeof actions.submit === 'function') {
        window.setTimeout(() => {
          try {
            actions.submit()
          } catch {
            /* 输入机正在提交时会被拒绝，忽略 */
          }
        }, 80)
      }
    }

    async function saveSettings() {
      set({ error: '' })
      try {
        const data = await post('/settings', {
          cap: Number(state.form.cap),
          driftThreshold: Number(state.form.threshold),
          useMemory: !!state.form.useMemory,
          model: String(state.form.model || '').trim(),
        })
        set({ cap: Number(data.cap) || state.cap, notice: '设置已保存' })
      } catch (err) {
        set({ error: err && err.message ? err.message : String(err) })
      }
    }

    async function loadProfile() {
      try {
        const data = await post('/profile', {})
        set({
          profile: data,
          form: {
            cap: Number(data.cap) || 5,
            threshold: Number(data.driftThreshold) || 0.45,
            useMemory: true,
            model: '',
          },
        })
      } catch {
        set({ profile: null })
      }
    }

    function toggleSettings() {
      const showSet = !state.showSet
      set({ showSet })
      if (showSet) loadProfile()
    }

    async function startGate() {
      set({ error: '' })
      try {
        const data = await post('/drift/start', {})
        set({ gate: { step: 1, checked: false, typed: '', marks: [], countdown: 0, nonce: data.nonce }, mode: 'gate' })
      } catch (err) {
        set({ error: err && err.message ? err.message : String(err) })
      }
    }

    async function dismissDrift() {
      try {
        await post('/drift/resolve', { action: 'dismiss' })
        set({ drift: null, mode: 'browse', notice: '已暂缓，本次不改模板' })
      } catch (err) {
        set({ error: err && err.message ? err.message : String(err) })
      }
    }

    function gateNext() {
      const now = Date.now()
      if (state.gate.step === 1) {
        if (!state.gate.checked) return
        set((prev) => ({
          gate: { ...prev.gate, step: 2, marks: prev.gate.marks.concat({ step: 1, at: now }), countdown: 3 },
        }))
      } else if (state.gate.step === 2) {
        set((prev) => ({
          gate: { ...prev.gate, step: 3, marks: prev.gate.marks.concat({ step: 2, at: now }), countdown: 0 },
        }))
      }
    }

    async function gateFinish() {
      if (state.gate.typed.trim() !== '确认优化') {
        set({ error: '请在框里手动输入「确认优化」' })
        return
      }
      set({ busy: true, error: '' })
      const marks = state.gate.marks.concat({ step: 3, at: Date.now(), typed: state.gate.typed.trim() })
      try {
        await post('/drift/resolve', { action: 'confirm', nonce: state.gate.nonce, gates: marks })
        const data = await post('/deep-optimize', { nonce: state.gate.nonce })
        set({
          busy: false,
          drift: null,
          mode: 'browse',
          notice: `底层模板已升级到 v${data.templatesVersion}${data.summary ? `：${data.summary}` : ''}`,
        })
        resetGate()
      } catch (err) {
        set({ busy: false, error: err && err.message ? err.message : String(err) })
      }
    }

    /* ───────────────────────── 样式 ───────────────────────── */

    const CSS = `
.dpf-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1;font-family:inherit;cursor:pointer;white-space:nowrap;transition:background .15s,color .15s,border-color .15s}
.dpf-btn:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.dpf-btn[data-open="true"]{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.dpf-btn[data-busy="true"]{color:var(--dsw-alias-brand-primary)}
@keyframes dpfPulse{0%,100%{opacity:.4}50%{opacity:1}}
.dpf-pulse{animation:dpfPulse 1.1s ease-in-out infinite}
.dpf-panel{box-sizing:border-box;flex:none;width:min(100%,calc(var(--dsh-composer-card-max-width,760px) + 76px));margin:0 auto 8px;display:flex;flex-direction:column;max-height:min(74vh,660px);background:var(--dsw-specific-menu,var(--dsw-alias-bg-overlay));border:1.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg,14px);box-shadow:0 26px 70px -16px rgba(0,0,0,.46),0 8px 24px -8px rgba(0,0,0,.28),0 0 0 1px rgba(255,255,255,.05);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.6;font-family:inherit;overflow:hidden;overflow-wrap:anywhere}
.dpf-head{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1.5px solid var(--dsw-alias-border-l2);flex:none}
.dpf-title{font-size:14.5px;font-weight:650;letter-spacing:.01em}
.dpf-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dpf-spacer{flex:1}
.dpf-chip{height:25px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-size:11.5px;font-family:inherit;cursor:pointer;transition:all .15s;flex:none}
.dpf-chip:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.dpf-chip[data-on="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.dpf-icon{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:7px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.dpf-icon:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary)}
.dpf-tabs{display:flex;gap:6px;padding:12px 16px 0;flex-wrap:wrap;flex:none}
.dpf-tab{max-width:220px;height:28px;padding:0 11px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;font-family:inherit;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dpf-tab:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
.dpf-tab[data-on="true"]{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3)}
.dpf-body{display:flex;flex-direction:column;gap:11px;padding:14px 16px 15px;overflow:auto;overscroll-behavior:contain;min-height:0}
.dpf-edit{width:100%;min-height:236px;max-height:46vh;resize:vertical;background:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-1));border:1.5px solid var(--dsw-alias-border-l2);border-radius:10px;padding:14px 16px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.72;font-family:inherit;outline:none;box-sizing:border-box}
.dpf-edit:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 3px color-mix(in oklab,var(--dsw-alias-brand-primary) 16%,transparent)}
.dpf-meta{display:flex;align-items:center;gap:7px;font-size:11.5px;color:var(--dsw-alias-label-secondary);flex-wrap:wrap}
.dpf-note{margin:0;padding-left:17px;font-size:12px;line-height:1.7;color:var(--dsw-alias-label-secondary)}
.dpf-note li{margin:1px 0}
.dpf-foot{display:flex;align-items:center;gap:9px;padding:12px 16px;border-top:1.5px solid var(--dsw-alias-border-l2);flex-wrap:wrap;flex:none}
.dpf-primary{height:30px;padding:0 13px;border-radius:8px;border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font-size:12.5px;font-weight:600;font-family:inherit;cursor:pointer}
.dpf-primary:hover{filter:brightness(1.06)}
.dpf-primary:disabled{opacity:.42;cursor:not-allowed;filter:none}
.dpf-ghost{height:30px;padding:0 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);font-size:12.5px;font-family:inherit;cursor:pointer}
.dpf-ghost:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));border-color:var(--dsw-alias-border-l2)}
.dpf-ghost:disabled{opacity:.42;cursor:not-allowed;background:transparent}
.dpf-err{color:var(--dsw-alias-state-error-primary);font-size:12px;padding:0 13px 9px;flex:none}
.dpf-warn{border:1px solid var(--dsw-alias-state-warn-primary);border-radius:10px;padding:9px 11px;font-size:12px;background:color-mix(in oklab,var(--dsw-alias-state-warn-primary) 10%,transparent)}
.dpf-skeleton{height:232px;border-radius:10px;background:var(--dsw-alias-bg-layer-1);border:1.5px dashed var(--dsw-alias-border-l2)}
.dpf-set{display:flex;flex-direction:column;gap:7px;border-top:1px dashed var(--dsw-alias-border-l1);padding-top:9px}
.dpf-row{display:flex;align-items:center;gap:8px;font-size:12px;flex-wrap:wrap}
.dpf-num{width:64px;height:26px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit;padding:0 7px;outline:none}
.dpf-txt{flex:1;min-width:90px;height:26px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit;padding:0 8px;outline:none}
.dpf-check{display:flex;align-items:flex-start;gap:7px;font-size:12px;cursor:pointer}
.dpf-gate{display:flex;flex-direction:column;gap:10px;padding:11px 13px;overflow:auto}
.dpf-step{font-size:11px;letter-spacing:.04em;color:var(--dsw-alias-label-secondary)}
.dpf-kbd{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;padding:1px 5px;border-radius:5px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
`

    let styleInjected = false
    function ensureStyle() {
      if (styleInjected) return
      styleInjected = true
      const style = document.createElement('style')
      style.id = 'dpf-style'
      style.textContent = CSS
      document.head.appendChild(style)
    }

    /* ───────────────────────── 图标 ───────────────────────── */

    const Spark = (props) =>
      h(
        'svg',
        { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true', ...props },
        h('path', {
          d: 'M12 2.6l1.85 4.9 4.9 1.85-4.9 1.85L12 16.1l-1.85-4.9-4.9-1.85 4.9-1.85L12 2.6zm6.4 11.2l.95 2.5 2.5.95-2.5.95-.95 2.5-.95-2.5-2.5-.95 2.5-.95.95-2.5zM5.1 15.1l.7 1.85 1.85.7-1.85.7-.7 1.85-.7-1.85-1.85-.7 1.85-.7.7-1.85z',
        }),
      )

    const CloseX = () =>
      h(
        'svg',
        { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' },
        h('path', { d: 'M6 6l12 12M18 6L6 18' }),
      )

    const Gear = () =>
      h(
        'svg',
        { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' },
        h('circle', { cx: 12, cy: 12, r: 3.2 }),
        h('path', { d: 'M12 4.4v1.5M12 18.1v1.5M4.4 12h1.5M18.1 12h1.5M6.6 6.6l1 1M16.4 16.4l1 1M17.4 6.6l-1 1M7.6 16.4l-1 1' }),
      )

    /* ───────────────────────── 按钮（input.left） ───────────────────────── */

    function PromptForgeButton(props) {
      ensureStyle()
      const draft = props.useInput((s) => s.draft) || ''
      api.actions = props.inputActions
      api.draft = draft
      const view = useForge()

      return h(
        'button',
        {
          type: 'button',
          className: 'dpf-btn',
          'data-open': view.open ? 'true' : 'false',
          'data-busy': view.busy ? 'true' : 'false',
          title: '优化提示词 · 文本 / 图片 / 视频',
          onMouseDown: (event) => event.preventDefault(),
          onClick: toggle,
        },
        h(Spark, { className: view.busy ? 'dpf-pulse' : undefined }),
        h('span', null, view.busy ? '优化中' : '优化'),
      )
    }

    /* ───────────────────────── 面板（input.dock） ───────────────────────── */

    function PromptForgePanel() {
      const view = useForge()

      React.useEffect(() => {
        if (!view.open) return undefined
        const onDown = (event) => {
          const target = event.target
          if (!(target instanceof Node)) return
          if (target instanceof Element && target.closest('.dpf-panel, .dpf-btn')) return
          close()
        }
        const onKey = (event) => {
          if (event.key === 'Escape') close()
        }
        document.addEventListener('mousedown', onDown, true)
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [view.open])

      React.useEffect(() => {
        if (view.gate.countdown <= 0) return undefined
        const timer = window.setTimeout(
          () => set((prev) => ({ gate: { ...prev.gate, countdown: Math.max(0, prev.gate.countdown - 1) } })),
          1000,
        )
        return () => window.clearTimeout(timer)
      }, [view.gate.countdown])

      if (!view.open) return null

      const head = h(
        'div',
        { className: 'dpf-head' },
        h(Spark, { style: { color: 'var(--dsw-alias-brand-primary)' } }),
        h('span', { className: 'dpf-title' }, '提示词工坊'),
        h('span', { className: 'dpf-sub' }, view.resolved ? `识别为 ${INTENT_LABEL[view.resolved] || view.resolved}` : '文本 / 图片 / 视频'),
        h('span', { className: 'dpf-spacer' }),
        view.mode === 'browse'
          ? INTENTS.map((item) =>
              h(
                'button',
                {
                  key: item.key,
                  type: 'button',
                  className: 'dpf-chip',
                  'data-on': view.intent === item.key ? 'true' : 'false',
                  onClick: () => set({ intent: item.key }),
                },
                item.label,
              ),
            )
          : null,
        h('button', { type: 'button', className: 'dpf-icon', title: '上限与记忆', onClick: toggleSettings }, h(Gear)),
        h('button', { type: 'button', className: 'dpf-icon', title: '关闭', onClick: close }, h(CloseX)),
      )

      let body
      if (view.mode === 'gate') {
        const step = view.gate.step
        body = h(
          'div',
          { className: 'dpf-gate' },
          h('div', { className: 'dpf-step' }, `危险操作确认 ${step} / 3`),
          step === 1
            ? h(
                React.Fragment,
                null,
                h('div', null, '检测到你的提示词习惯变化比较明显。继续会重写插件的底层规则模板（4 个模板文件），之后所有优化都基于新模板。'),
                h(
                  'div',
                  { className: 'dpf-meta' },
                  `变化强度 ${((view.drift && view.drift.score) || 0).toFixed(2)}`,
                  view.drift && view.drift.signals && view.drift.signals.length
                    ? ` · ${view.drift.signals.slice(0, 3).join(' / ')}`
                    : '',
                ),
                h(
                  'label',
                  { className: 'dpf-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: view.gate.checked,
                    onChange: (e) => set((prev) => ({ gate: { ...prev.gate, checked: e.target.checked } })),
                  }),
                  h('span', null, '我明白这会改写底层模板，并且想继续'),
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8 } },
                  h('button', { type: 'button', className: 'dpf-primary', disabled: !view.gate.checked, onClick: gateNext }, '下一步'),
                  h('button', { type: 'button', className: 'dpf-ghost', onClick: dismissDrift }, '暂不修改'),
                ),
              )
            : null,
          step === 2
            ? h(
                React.Fragment,
                null,
                h('div', null, '第二道闸门：故意留一点冷却时间，防手滑连点。倒计时结束才能继续。'),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8 } },
                  h(
                    'button',
                    { type: 'button', className: 'dpf-primary', disabled: view.gate.countdown > 0, onClick: gateNext },
                    view.gate.countdown > 0 ? `继续确认（${view.gate.countdown}）` : '继续确认',
                  ),
                  h('button', { type: 'button', className: 'dpf-ghost', onClick: () => set({ mode: 'browse' }) }, '先返回'),
                ),
              )
            : null,
          step === 3
            ? h(
                React.Fragment,
                null,
                h('div', null, '最后一道：手动敲出「确认优化」四个字。'),
                h('input', {
                  className: 'dpf-txt',
                  style: { height: 30 },
                  placeholder: '确认优化',
                  value: view.gate.typed,
                  onChange: (e) => set((prev) => ({ gate: { ...prev.gate, typed: e.target.value } })),
                  autoFocus: true,
                }),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8 } },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dpf-primary',
                      disabled: view.busy || view.gate.typed.trim() !== '确认优化',
                      onClick: gateFinish,
                    },
                    view.busy ? '升级中…' : '执行底层优化',
                  ),
                  h('button', { type: 'button', className: 'dpf-ghost', onClick: () => set({ mode: 'browse' }) }, '先返回'),
                ),
              )
            : null,
        )
      } else {
        const item = view.versions[view.active]
        const text = currentText()
        const hasDraft = String(api.draft || '').trim().length > 0
        const canMore = view.remaining > 0 && !view.busy && hasDraft
        const settings = view.showSet
          ? h(
              'div',
              { className: 'dpf-set' },
              h(
                'div',
                { className: 'dpf-row' },
                h('span', { className: 'dpf-meta' }, '每次上限'),
                h('input', {
                  className: 'dpf-num',
                  type: 'number',
                  min: 1,
                  max: 20,
                  value: view.form.cap,
                  onChange: (e) => set((prev) => ({ form: { ...prev.form, cap: e.target.value } })),
                }),
                h('span', { className: 'dpf-meta' }, '版'),
                h('span', { className: 'dpf-spacer' }),
                h(
                  'label',
                  { className: 'dpf-check', style: { gap: 5 } },
                  h('input', {
                    type: 'checkbox',
                    checked: !!view.form.useMemory,
                    onChange: (e) => set((prev) => ({ form: { ...prev.form, useMemory: e.target.checked } })),
                  }),
                  h('span', { className: 'dpf-meta' }, '带上我的偏好画像'),
                ),
              ),
              h(
                'div',
                { className: 'dpf-row' },
                h('span', { className: 'dpf-meta' }, '漂移阈值'),
                h('input', {
                  className: 'dpf-num',
                  type: 'number',
                  step: 0.05,
                  min: 0.1,
                  max: 0.9,
                  value: view.form.threshold,
                  onChange: (e) => set((prev) => ({ form: { ...prev.form, threshold: e.target.value } })),
                }),
                h('input', {
                  className: 'dpf-txt',
                  placeholder: '模型（留空 = 跟随当前会话）',
                  value: view.form.model,
                  onChange: (e) => set((prev) => ({ form: { ...prev.form, model: e.target.value } })),
                }),
                h('button', { type: 'button', className: 'dpf-ghost', onClick: saveSettings }, '保存'),
              ),
              h(
                'div',
                { className: 'dpf-meta' },
                view.profile
                  ? `已学习 ${view.profile.runs || 0} 次 · 意图 文本 ${(view.profile.intents && view.profile.intents.text) || 0} / 图片 ${(view.profile.intents && view.profile.intents.image) || 0} / 视频 ${(view.profile.intents && view.profile.intents.video) || 0} · 模板 v${view.profile.templatesVersion || 1}`
                  : '正在读取画像…',
              ),
            )
          : null

        body = h(
          React.Fragment,
          null,
          view.versions.length
            ? h(
                React.Fragment,
                null,
                view.versions.length > 1
                  ? h(
                      'div',
                      { className: 'dpf-tabs' },
                      view.versions.map((v, index) =>
                        h(
                          'button',
                          {
                            key: `${index}-${v.title}`,
                            type: 'button',
                            className: 'dpf-tab',
                            'data-on': index === view.active ? 'true' : 'false',
                            onClick: () => set({ active: index }),
                            title: v.title,
                          },
                          `${index + 1}. ${v.title}`,
                        ),
                      ),
                    )
                  : null,
                h(
                  'div',
                  { className: 'dpf-body' },
                  h('textarea', {
                    className: 'dpf-edit',
                    value: text,
                    spellCheck: false,
                    onChange: (e) => {
                      const value = e.target.value
                      set((prev) => ({ edits: { ...prev.edits, [prev.active]: value } }))
                    },
                    onKeyDown: (e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault()
                        apply(false)
                      }
                    },
                  }),
                  h(
                    'div',
                    { className: 'dpf-meta' },
                    h('span', null, `${text.length} 字`),
                    h('span', null, '·'),
                    h('span', null, '上面的文字可以直接改'),
                    typeof view.edits[view.active] === 'string' && item && view.edits[view.active] !== item.prompt
                      ? h('span', { style: { color: 'var(--dsw-alias-brand-primary)' } }, '· 已手动修改')
                      : null,
                  ),
                  item && item.notes && item.notes.length
                    ? h(
                        'ul',
                        { className: 'dpf-note' },
                        item.notes.slice(0, 4).map((note, index) => h('li', { key: index }, note)),
                      )
                    : null,
                  view.drift
                    ? h(
                        'div',
                        { className: 'dpf-warn' },
                        h('div', null, `你的提示词习惯有明显变化（${((view.drift && view.drift.score) || 0).toFixed(2)}）。要升级底层规则模板吗？`),
                        h(
                          'div',
                          { style: { display: 'flex', gap: 8, marginTop: 6 } },
                          h(
                            'button',
                            { type: 'button', className: 'dpf-ghost', style: { height: 26, fontSize: 12 }, onClick: startGate },
                            '深度优化（需确认三次）',
                          ),
                          h(
                            'button',
                            { type: 'button', className: 'dpf-ghost', style: { height: 26, fontSize: 12 }, onClick: dismissDrift },
                            '暂缓',
                          ),
                        ),
                      )
                    : null,
                  settings,
                ),
              )
            : h(
                'div',
                { className: 'dpf-body' },
                view.busy ? h('div', { className: 'dpf-skeleton dpf-pulse' }) : null,
                h(
                  'div',
                  { className: 'dpf-meta' },
                  view.busy
                    ? '正在读你的草稿，按文本 / 图片 / 视频的规则重写…'
                    : hasDraft
                      ? '点「开始优化」；不满意可以一直再来一版。'
                      : '输入框还是空的。先在输入框写几句，或者把素材描述丢进去。',
                ),
                settings,
              ),
          h(
            'div',
            { className: 'dpf-foot' },
            view.versions.length
              ? h(
                  React.Fragment,
                  null,
                  h('button', { type: 'button', className: 'dpf-primary', disabled: view.busy || !text.trim(), onClick: () => apply(false) }, '应用并关闭'),
                  h('button', { type: 'button', className: 'dpf-ghost', disabled: view.busy || !text.trim(), onClick: () => apply(true) }, '应用并发送'),
                  h('span', { className: 'dpf-spacer' }),
                  h(
                    'button',
                    { type: 'button', className: 'dpf-ghost', disabled: !canMore, onClick: () => run(true) },
                    view.busy ? '生成中…' : view.remaining > 0 ? `再来一版（剩 ${view.remaining}）` : '已达上限',
                  ),
                )
              : h(
                  React.Fragment,
                  null,
                  h('span', { className: 'dpf-spacer' }),
                  h(
                    'button',
                    { type: 'button', className: 'dpf-primary', disabled: view.busy || !hasDraft, onClick: () => run(false) },
                    view.busy ? '优化中…' : '开始优化',
                  ),
                ),
          ),
          view.notice ? h('div', { className: 'dpf-meta', style: { padding: '0 13px 9px' } }, view.notice) : null,
          view.error ? h('div', { className: 'dpf-err' }, view.error) : null,
        )
      }

      return h('div', { className: 'dpf-panel', role: 'dialog', 'aria-label': '提示词工坊' }, head, body)
    }

    /* ───────────────────────── 注册 ───────────────────────── */

    function apply(ctx) {
      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register({ name: 'conversation.input.left', id: 'prompt-workshop', order: 10 }, PromptForgeButton),
      )
      ctx.slots.inject('conversation.input.dock', () =>
        ctx.slots.register({ name: 'conversation.input.dock', id: 'prompt-workshop-panel', order: 10 }, PromptForgePanel),
      )
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})

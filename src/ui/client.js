/**
 * `@gsskvn/dsh-qq` browser-side multi-instance Control Center (WorkBuddy-style).
 *
 * Mounts into:
 *   - `sidebar.panellist` (left sidebar entry)
 *   - `main` (full control center page with back-to-conversation button)
 *   - `settings.section` + `settings.section.icon` (Settings dialog entry)
 *   - `plugins.bundle.config` (Plugins page card)
 *
 * Uses ONLY `slots` and `locale` (NO custom `remote` service injection).
 * Communicates with host endpoints under `/plugins/dsh-qq/api/*` using
 * sub-path-safe URL resolution.
 */
window.__ModuleLoader__.load({
  id: '@gsskvn/dsh-qq',
  factory: (require) => {
    var React = require('react')
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    var NS = 'dshQq.settings'
    var PANEL_ID = 'dsh-qq'
    var h = React.createElement

    function resolveApiUrl(logical) {
      try {
        var base = globalThis.document && globalThis.document.baseURI
        if (base) {
          var rel = String(logical || '').replace(/^\/+/, '')
          return new URL(rel, base).toString()
        }
      } catch (e) {
        /* ignore */
      }
      return logical
    }

    var STYLE_ID = 'dsh-qq-control-center-style'
    var CSS_TEXT = [
      '.dshqq-root{box-sizing:border-box;color:var(--dsw-alias-label-primary,#1f2937);font-size:13px;line-height:1.5;max-width:960px;margin:0 auto;}',
      '.dshqq-root *{box-sizing:border-box;}',
      '.dshqq-page{padding:24px 28px 40px;height:100%;overflow:auto;}',
      '.dshqq-settings{padding:12px 14px 20px;}',
      '.dshqq-back{display:inline-flex;align-items:center;gap:4px;margin-bottom:14px;padding:5px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,0.75));color:var(--dsw-alias-label-secondary,#4b5563);font-size:12px;cursor:pointer;}',
      '.dshqq-back:hover{color:var(--dsw-alias-label-primary,#111827);border-color:var(--dsw-alias-border-l1,rgba(128,128,128,0.45));}',
      '.dshqq-header{display:flex;align-items:flex-start;gap:12px;margin-bottom:16px;}',
      '.dshqq-title{margin:0;font-size:20px;font-weight:700;line-height:1.3;color:var(--dsw-alias-label-primary,#111827);}',
      '.dshqq-settings .dshqq-title{font-size:16px;}',
      '.dshqq-desc{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.dshqq-inst-strip{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;}',
      '.dshqq-inst-card{flex:1 1 170px;min-width:155px;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.24));background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,0.85));color:inherit;cursor:pointer;text-align:left;transition:border-color 0.15s,box-shadow 0.15s;}',
      '.dshqq-inst-card.is-active{border-color:#2563eb;box-shadow:0 0 0 1px rgba(37,99,235,0.25);background:var(--dsw-alias-bg-layer-3,rgba(239,246,255,0.9));}',
      '.dshqq-inst-left{display:flex;align-items:center;gap:8px;min-width:0;}',
      '.dshqq-dot{width:8px;height:8px;border-radius:999px;flex:0 0 8px;}',
      '.dshqq-inst-name{font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.dshqq-inst-meta{display:flex;align-items:center;gap:4px;flex-shrink:0;}',
      '.dshqq-chip{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:600;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.24));color:var(--dsw-alias-label-secondary,#4b5563);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.08));}',
      '.dshqq-chip-privacy{color:#0369a1;border-color:rgba(2,132,199,0.35);background:rgba(14,165,233,0.12);}',
      '.dshqq-chip-persona{color:#4f46e5;border-color:rgba(99,102,241,0.35);background:rgba(99,102,241,0.11);}',
      '.dshqq-chip-warn{color:#b45309;border-color:rgba(217,119,6,0.35);background:rgba(245,158,11,0.12);}',
      '.dshqq-tabs{display:flex;gap:18px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.2));margin-bottom:14px;overflow-x:auto;}',
      '.dshqq-tab{padding:8px 2px;font-size:13px;border:none;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer;white-space:nowrap;font-weight:500;}',
      '.dshqq-tab.is-active{color:var(--dsw-alias-label-primary,#111827);border-bottom-color:#2563eb;font-weight:600;}',
      '.dshqq-panel{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));border-radius:12px;background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,0.88));padding:14px 16px;margin-bottom:12px;}',
      '.dshqq-group-title{font-size:12px;font-weight:700;color:var(--dsw-alias-label-secondary,#4b5563);margin:0 0 10px;letter-spacing:0.02em;}',
      '.dshqq-sw-row{padding:11px 0;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.14));}',
      '.dshqq-sw-row:first-of-type{border-top:none;padding-top:2px;}',
      '.dshqq-sw-row:last-of-type{padding-bottom:2px;}',
      '.dshqq-sw-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}',
      '.dshqq-sw-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#111827);}',
      '.dshqq-sw-desc{margin:5px 0 0 48px;font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);line-height:1.5;}',
      '.dshqq-sw-note{margin:4px 0 0 48px;font-size:11px;color:#b45309;}',
      '.dshqq-toggle{position:relative;width:38px;height:22px;border-radius:999px;border:none;padding:2px;cursor:pointer;background:rgba(128,128,128,0.35);transition:background 0.16s;flex:0 0 38px;}',
      '.dshqq-toggle.is-on{background:#111827;}',
      '.dshqq-toggle:disabled{opacity:0.55;cursor:not-allowed;}',
      '.dshqq-toggle-knob{display:block;width:18px;height:18px;border-radius:999px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,0.22);transition:transform 0.16s;}',
      '.dshqq-toggle.is-on .dshqq-toggle-knob{transform:translateX(16px);}',
      '.dshqq-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 4px 0;flex-wrap:wrap;}',
      '.dshqq-btn-row{display:flex;gap:8px;align-items:center;}',
      '.dshqq-btn{padding:6px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,0.88));color:var(--dsw-alias-label-primary,#111827);font-size:12px;font-weight:500;cursor:pointer;}',
      '.dshqq-btn:disabled{opacity:0.45;cursor:not-allowed;}',
      '.dshqq-btn-primary{background:#2563eb;border-color:#2563eb;color:#fff;}',
      '.dshqq-btn-primary:hover:not(:disabled){background:#1d4ed8;}',
      '.dshqq-toast{margin:8px 0 0;padding:8px 12px;border-radius:8px;font-size:12px;}',
      '.dshqq-toast-ok{background:rgba(22,163,74,0.12);color:#15803d;border:1px solid rgba(22,163,74,0.28);}',
      '.dshqq-toast-err{background:rgba(220,38,38,0.1);color:#b91c1c;border:1px solid rgba(220,38,38,0.28);}',
      '.dshqq-field{display:flex;flex-direction:column;gap:5px;margin-bottom:10px;}',
      '.dshqq-label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#4b5563);display:flex;justify-content:space-between;align-items:center;}',
      '.dshqq-input,.dshqq-select,.dshqq-textarea{width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,0.9));color:var(--dsw-alias-label-primary,#111827);font-size:12px;font-family:inherit;outline:none;}',
      '.dshqq-input:focus,.dshqq-select:focus,.dshqq-textarea:focus{border-color:#2563eb;box-shadow:0 0 0 2px rgba(37,99,235,0.12);}',
      '.dshqq-textarea{min-height:76px;resize:vertical;line-height:1.5;}',
      '.dshqq-persona-box{margin-top:8px;}',
      '.dshqq-persona-area{min-height:190px;font-size:12.5px;line-height:1.65;}',
      '.dshqq-cred-summary{padding:9px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.2));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.06));font-size:12px;line-height:1.7;margin-bottom:12px;}',
      '.dshqq-cred-secret-row{display:flex;gap:8px;align-items:center;}',
      '.dshqq-cred-secret-row .dshqq-input{flex:1 1 auto;}',
      '.dshqq-callout{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border-radius:10px;border:1px solid rgba(217,119,6,0.35);background:rgba(245,158,11,0.1);color:#92400e;font-size:12px;margin-bottom:12px;flex-wrap:wrap;}',
      '.dshqq-chip-ok{color:#15803d;border-color:rgba(22,163,74,0.35);background:rgba(22,163,74,0.12);}',
      '.dshqq-btn-danger{color:#b91c1c;border-color:rgba(220,38,38,0.35);background:rgba(220,38,38,0.08);}',
      '.dshqq-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#6b7280);line-height:1.5;}',
      '.dshqq-audio-box{margin-top:10px;padding:10px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.2));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.06));}',
      '.dshqq-audio{width:100%;height:34px;margin-top:6px;}',
      '.dshqq-seg{display:inline-flex;gap:6px;flex-wrap:wrap;}',
      '.dshqq-seg-btn{padding:5px 11px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:transparent;color:var(--dsw-alias-label-secondary,#4b5563);font-size:12px;cursor:pointer;}',
      '.dshqq-seg-btn.is-active{border-color:#2563eb;color:#2563eb;background:rgba(37,99,235,0.08);font-weight:600;}',
      '.dshqq-row-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap;}',
      '.dshqq-range-row{display:flex;align-items:center;gap:12px;margin:8px 0 0 0;}',
      '.dshqq-range{flex:1 1 auto;accent-color:#2563eb;cursor:pointer;height:6px;}',
      '.dshqq-range:disabled{opacity:0.45;cursor:not-allowed;}',
      '.dshqq-range-val{min-width:44px;text-align:right;font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#111827);}',
      '.dshqq-ratio-box{margin-top:10px;padding:10px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.2));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.06));font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.dshqq-ratio-bar{display:flex;height:7px;border-radius:999px;overflow:hidden;background:rgba(128,128,128,0.18);margin-top:7px;}',
    ].join('\n')

    function ensureStyle() {
      try {
        var doc = globalThis.document
        if (!doc || !doc.head) return
        if (doc.getElementById(STYLE_ID)) return
        var el = doc.createElement('style')
        el.id = STYLE_ID
        el.textContent = CSS_TEXT
        doc.head.appendChild(el)
      } catch (e) {
        /* ignore in headless tests */
      }
    }

    function QqBotIcon(props) {
      var size = (props && typeof props.size === 'number') ? props.size : 16
      var style = props && props.style ? props.style : {}
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: Object.assign({ display: 'block', flexShrink: 0 }, style),
      },
        h('path', { d: 'M12 6.5V3.8' }),
        h('circle', { cx: 12, cy: 2.8, r: 1.15, fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M7.6 18.6L4.2 20.5l.8-3.2A6.5 6.5 0 0 1 3.5 13c0-3.6 3.8-6.5 8.5-6.5s8.5 2.9 8.5 6.5-3.8 6.5-8.5 6.5c-1.6 0-3.1-.35-4.4-.9Z' }),
        h('circle', { cx: 9.2, cy: 13, r: 1.25, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 14.8, cy: 13, r: 1.25, fill: 'currentColor', stroke: 'none' }),
      )
    }

    function badgeColor(level) {
      if (level === 'ok' || level === 'online' || level === 'ready' || level === 'connected') return '#16a34a'
      if (level === 'warn' || level === 'connecting' || level === 'reconnecting' || level === 'idle' || level === 'unconfigured') return '#d97706'
      return '#dc2626'
    }

    function memoryModeLabel(mode) {
      if (mode === 'unified') return '统一记忆'
      if (mode === 'borrowed-session') return '借用活会话（无记忆轮换）'
      if (mode === 'disabled') return '未启用记忆托管'
      return '分会话记忆'
    }

    function modeLabel(mode) {
      if (mode === 'companion') return '陪伴'
      if (mode === 'mirror') return '活会话镜像'
      return '工作助手'
    }

    function Pill(text, level) {
      return h('span', {
        style: {
          display: 'inline-block',
          padding: '1px 7px',
          borderRadius: '999px',
          fontSize: '10px',
          fontWeight: 600,
          color: '#fff',
          background: badgeColor(level),
        },
      }, text)
    }

    function ControlCenter(props) {
      ensureStyle()
      var t = props.t || function (k) { return k }
      var surface = props.surface || 'settings'
      var backToConversation = props.backToConversation || null

      var tabState = React.useState('switches')
      var tab = tabState[0], setTab = tabState[1]

      var selectedState = React.useState('')
      var selectedId = selectedState[0], setSelectedId = selectedState[1]

      var dataState = React.useState({
        status: null,
        switches: null,
        persona: null,
        credentials: null,
        health: null,
        memories: null,
        stickers: null,
        identities: null,
        probe: null,
      })
      var data = dataState[0], setData = dataState[1]

      var draftState = React.useState({})
      var draft = draftState[0], setDraft = draftState[1]

      var personaDraftState = React.useState(null)
      var personaDraft = personaDraftState[0], setPersonaDraft = personaDraftState[1]

      var credAppIdState = React.useState('')
      var credAppId = credAppIdState[0], setCredAppId = credAppIdState[1]

      var credAppSecretState = React.useState('')
      var credAppSecret = credAppSecretState[0], setCredAppSecret = credAppSecretState[1]

      var credShowSecretState = React.useState(false)
      var credShowSecret = credShowSecretState[0], setCredShowSecret = credShowSecretState[1]

      var credConfirmClearState = React.useState(false)
      var credConfirmClear = credConfirmClearState[0], setCredConfirmClear = credConfirmClearState[1]

      var credProbeState = React.useState(null)
      var credProbeResult = credProbeState[0], setCredProbeResult = credProbeState[1]

      var busyState = React.useState(false)
      var busy = busyState[0], setBusy = busyState[1]

      var errState = React.useState('')
      var errMsg = errState[0], setErrMsg = errState[1]

      var toastState = React.useState('')
      var toastMsg = toastState[0], setToastMsg = toastState[1]

      var voiceTextState = React.useState('你好，这是一条语音试听测试。')
      var voiceText = voiceTextState[0], setVoiceText = voiceTextState[1]

      var voiceProviderState = React.useState('auto')
      var voiceProvider = voiceProviderState[0], setVoiceProvider = voiceProviderState[1]

      var voicePreviewState = React.useState(null)
      var voicePreview = voicePreviewState[0], setVoicePreview = voicePreviewState[1]

      var pushTargetTypeState = React.useState('owner')
      var pushTargetType = pushTargetTypeState[0], setPushTargetType = pushTargetTypeState[1]

      var pushTargetIdState = React.useState('')
      var pushTargetId = pushTargetIdState[0], setPushTargetId = pushTargetIdState[1]

      var pushModeState = React.useState('text')
      var pushMode = pushModeState[0], setPushMode = pushModeState[1]

      var pushTextState = React.useState('')
      var pushText = pushTextState[0], setPushText = pushTextState[1]

      var pushFilePathState = React.useState('')
      var pushFilePath = pushFilePathState[0], setPushFilePath = pushFilePathState[1]

      var pushMediaKindState = React.useState('file')
      var pushMediaKind = pushMediaKindState[0], setPushMediaKind = pushMediaKindState[1]

      var pushFileNameState = React.useState('')
      var pushFileName = pushFileNameState[0], setPushFileName = pushFileNameState[1]

      var toolBusyState = React.useState('')
      var toolBusy = toolBusyState[0], setToolBusy = toolBusyState[1]

      function fetchJson(key, path) {
        setBusy(true)
        setErrMsg('')
        return fetch(resolveApiUrl(path), { credentials: 'same-origin', cache: 'no-store' })
          .then(function (r) { return r.json() })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || 'load failed')
              return null
            }
            setData(function (prev) {
              var next = Object.assign({}, prev)
              next[key] = json
              return next
            })
            return json
          })
          .catch(function (e) {
            setErrMsg(String((e && e.message) || e))
            return null
          })
          .finally(function () { setBusy(false) })
      }

      React.useEffect(function () {
        fetchJson('status', '/plugins/dsh-qq/api/status')
        fetchJson('switches', '/plugins/dsh-qq/api/switches')
        fetchJson('persona', '/plugins/dsh-qq/api/persona')
        fetchJson('credentials', '/plugins/dsh-qq/api/credentials')
      }, [])

      React.useEffect(function () {
        if (tab === 'switches') fetchJson('switches', '/plugins/dsh-qq/api/switches')
        if (tab === 'persona') fetchJson('persona', '/plugins/dsh-qq/api/persona')
        if (tab === 'status') {
          fetchJson('status', '/plugins/dsh-qq/api/status')
          fetchJson('credentials', '/plugins/dsh-qq/api/credentials')
        }
        if (tab === 'health') fetchJson('health', '/plugins/dsh-qq/api/health')
        if (tab === 'memories') fetchJson('memories', '/plugins/dsh-qq/api/memories')
        if (tab === 'stickers') {
          fetchJson('stickers', '/plugins/dsh-qq/api/stickers')
          fetchJson('identities', '/plugins/dsh-qq/api/identities')
        }
        if (tab === 'tools') {
          if (!data.identities) fetchJson('identities', '/plugins/dsh-qq/api/identities')
        }
      }, [tab])

      var statusList = (data.status && data.status.instances) || []
      var switchInstList = (data.switches && data.switches.instances) || []
      var selectorItems = statusList.length > 0 ? statusList : switchInstList

      React.useEffect(function () {
        if (!selectedId && selectorItems.length > 0) {
          setSelectedId(selectorItems[0].instanceId)
        }
      }, [selectorItems.length, selectedId])

      var activeId = selectedId || (selectorItems[0] && selectorItems[0].instanceId) || ''

      function selectInstance(id) {
        setSelectedId(id)
        setDraft({})
        setPersonaDraft(null)
        setCredAppId('')
        setCredAppSecret('')
        setCredShowSecret(false)
        setCredConfirmClear(false)
        setCredProbeResult(null)
        setToastMsg('')
        setErrMsg('')
        setVoicePreview(null)
        setPushTargetType('owner')
        setPushTargetId('')
        setPushText('')
        setPushFilePath('')
        setPushFileName('')
      }

      function postJson(path, payload) {
        return fetch(resolveApiUrl(path), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }).then(function (r) { return r.json() })
      }

      function archiveMemoryNow(instanceId) {
        setToolBusy('archive')
        setErrMsg('')
        setToastMsg('')
        postJson('/plugins/dsh-qq/api/memory-archive', { instanceId: instanceId })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || '留底备份失败')
              return
            }
            var list = Array.isArray(json.archived) ? json.archived : []
            if (list.length === 0) {
              setToastMsg('没有需要留底的非空记忆文件')
            } else {
              var names = list.map(function (a) { return a.fileName }).join('、')
              setToastMsg('已完成留底备份（' + list.length + ' 份）：' + names)
            }
            fetchJson('memories', '/plugins/dsh-qq/api/memories')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setToolBusy('') })
      }

      function runVoicePreview() {
        if (!activeId) return
        setToolBusy('voice-preview')
        setErrMsg('')
        setToastMsg('')
        setVoicePreview(null)
        postJson('/plugins/dsh-qq/api/voice-preview', {
          instanceId: activeId,
          text: voiceText,
          provider: voiceProvider,
        })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || '语音试听失败')
              return
            }
            setVoicePreview(json)
            setToastMsg('试听合成成功（' + json.provider + ' · ' + json.bytes + 'B · ' + json.latencyMs + 'ms，未消耗 QQ 配额）')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setToolBusy('') })
      }

      function runVoiceTestToOwner() {
        if (!activeId) return
        setToolBusy('voice-test')
        setErrMsg('')
        setToastMsg('')
        postJson('/plugins/dsh-qq/api/voice-test', {
          instanceId: activeId,
          text: voiceText,
          provider: voiceProvider,
        })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || '发送测试语音失败')
              return
            }
            setToastMsg('已发送测试语音到管理员 QQ（' + json.provider + ' · ' + json.bytes + 'B）')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setToolBusy('') })
      }

      function runQuickPush() {
        if (!activeId) return
        setToolBusy('push')
        setErrMsg('')
        setToastMsg('')
        var body = {
          instanceId: activeId,
          targetType: pushTargetType,
          targetId: pushTargetType === 'owner' ? '' : pushTargetId.trim(),
        }
        if (pushMode === 'file') {
          body.filePath = pushFilePath.trim()
          body.mediaKind = pushMediaKind
          if (pushFileName.trim()) body.fileName = pushFileName.trim()
        } else {
          body.text = pushText
        }
        postJson('/plugins/dsh-qq/api/push', body)
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || '发送失败')
              return
            }
            setToastMsg('发送成功（' + json.sentType + ' → ' + json.targetKind + ':' + json.targetId + '）')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setToolBusy('') })
      }

      function filterByActive(list) {
        if (!Array.isArray(list)) return []
        if (!activeId) return list
        var found = list.filter(function (x) { return x.instanceId === activeId })
        return found.length > 0 ? found : list
      }

      function getActiveSwitchSnap() {
        var matched = switchInstList.filter(function (x) { return x.instanceId === activeId })
        return matched[0] || switchInstList[0] || null
      }

      var dirtyKeys = Object.keys(draft)
      var isDirty = dirtyKeys.length > 0

      function toggleDraft(sw) {
        setToastMsg('')
        var currentVal = Object.prototype.hasOwnProperty.call(draft, sw.key) ? draft[sw.key] : sw.value
        var nextVal = !currentVal
        setDraft(function (prev) {
          var next = Object.assign({}, prev)
          if (nextVal === sw.value) delete next[sw.key]
          else next[sw.key] = nextVal
          return next
        })
      }

      function setNumberDraft(sw, numVal) {
        setToastMsg('')
        var clamped = Math.round(Math.min(1, Math.max(0, Number(numVal))) * 100) / 100
        setDraft(function (prev) {
          var next = Object.assign({}, prev)
          if (clamped === Number(sw.value)) delete next[sw.key]
          else next[sw.key] = clamped
          return next
        })
      }

      function saveSwitches() {
        var snap = getActiveSwitchSnap()
        if (!snap || !isDirty) return
        setBusy(true)
        setErrMsg('')
        setToastMsg('')
        fetch(resolveApiUrl('/plugins/dsh-qq/api/switches'), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instanceId: snap.instanceId, switches: draft }),
        })
          .then(function (r) { return r.json() })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || 'save failed')
              return
            }
            setDraft({})
            setToastMsg('已保存并即时生效（无需重启 DSH）')
            fetchJson('switches', '/plugins/dsh-qq/api/switches')
            fetchJson('status', '/plugins/dsh-qq/api/status')
            if (data.memories) fetchJson('memories', '/plugins/dsh-qq/api/memories')
            if (data.health) fetchJson('health', '/plugins/dsh-qq/api/health')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setBusy(false) })
      }

      function resetSwitches() {
        var snap = getActiveSwitchSnap()
        if (!snap) return
        setBusy(true)
        setErrMsg('')
        setToastMsg('')
        fetch(resolveApiUrl('/plugins/dsh-qq/api/switches'), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instanceId: snap.instanceId, reset: true }),
        })
          .then(function (r) { return r.json() })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || 'reset failed')
              return
            }
            setDraft({})
            setToastMsg('已恢复本实例默认开关并即时生效')
            fetchJson('switches', '/plugins/dsh-qq/api/switches')
            fetchJson('status', '/plugins/dsh-qq/api/status')
            if (data.memories) fetchJson('memories', '/plugins/dsh-qq/api/memories')
            if (data.health) fetchJson('health', '/plugins/dsh-qq/api/health')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setBusy(false) })
      }

      function renderSwitches() {
        var snap = getActiveSwitchSnap()
        if (!snap) return h('div', { className: 'dshqq-panel', style: { opacity: 0.7 } }, t('empty'))
        var groups = snap.groups || []
        var items = snap.switches || []
        var byKey = {}
        items.forEach(function (sw) { byKey[sw.key] = sw })
        function effectiveVal(key) {
          if (Object.prototype.hasOwnProperty.call(draft, key)) return draft[key]
          return byKey[key] ? byKey[key].value : undefined
        }
        function dynamicLockReason(sw) {
          if (sw.key === 'kaomojiChance') {
            return effectiveVal('kaomojiEnabled') ? '' : '请先开启「颜文字表达」开关后再调节概率。'
          }
          if (sw.key === 'stickerChance') {
            return (effectiveVal('stickersEnabled') || effectiveVal('memeEnabled'))
              ? ''
              : '请先开启「收藏图库」或「大表情包图库」开关后再调节概率。'
          }
          return sw.lockedReason || ''
        }
        function renderInteractionRatio() {
          var kaoOn = Boolean(effectiveVal('kaomojiEnabled'))
          var stkOn = Boolean(effectiveVal('stickersEnabled') || effectiveVal('memeEnabled'))
          if (!kaoOn && !stkOn) return null
          var k = kaoOn ? Number(effectiveVal('kaomojiChance') || 0) : 0
          var s = stkOn ? Number(effectiveVal('stickerChance') || 0) : 0
          var pctS = 0
          var pctK = 0
          var pctP = 0
          var note = '（同轮自动互斥，不打架）'
          if (kaoOn && stkOn && k >= 1 && s >= 1) {
            pctS = 50
            pctK = 50
            note = '（两项均设为 100%，允许同轮同时出现）'
          } else if (k + s <= 1) {
            pctS = Math.round(s * 100)
            pctK = Math.round(k * 100)
            pctP = Math.max(0, 100 - pctS - pctK)
          } else {
            pctS = Math.round((s / (k + s)) * 100)
            pctK = 100 - pctS
            note = '（两项之和超过 100%，运行时按比例互斥二选一）'
          }
          var summary = (kaoOn && stkOn && k >= 1 && s >= 1)
            ? '预计回复分布：表情包 100% + 颜文字 100% ' + note
            : '预计回复分布：表情包 ' + pctS + '% · 颜文字 ' + pctK + '% · 纯文字 ' + pctP + '% ' + note
          return h('div', { className: 'dshqq-ratio-box' },
            h('div', null, summary),
            h('div', { className: 'dshqq-ratio-bar' },
              pctS > 0 ? h('div', { style: { width: pctS + '%', background: '#2563eb' } }) : null,
              pctK > 0 ? h('div', { style: { width: pctK + '%', background: '#0ea5e9' } }) : null,
              pctP > 0 ? h('div', { style: { width: pctP + '%', background: 'rgba(148,163,184,0.4)' } }) : null,
            ),
          )
        }
        return h('div', null,
          groups.map(function (grp) {
            var rows = items.filter(function (sw) { return sw.group === grp.id })
            if (!rows.length) return null
            return h('div', { key: grp.id, className: 'dshqq-panel' },
              h('div', { className: 'dshqq-group-title' }, grp.title),
              rows.map(function (sw) {
                var lockReason = dynamicLockReason(sw)
                var isLocked = Boolean(lockReason)
                var isDraft = Object.prototype.hasOwnProperty.call(draft, sw.key)
                var modified = isDraft || sw.overridden
                if (sw.type === 'number') {
                  var numVal = isDraft ? Number(draft[sw.key]) : Number(sw.value)
                  var pctVal = Math.round((Number.isFinite(numVal) ? numVal : 0) * 100)
                  var defPct = Math.round((Number(sw.defaultValue) || 0) * 100)
                  return h('div', { key: sw.key, className: 'dshqq-sw-row' },
                    h('div', { className: 'dshqq-sw-head' },
                      h('span', { className: 'dshqq-sw-title' }, sw.title),
                      isLocked
                        ? h('span', { className: 'dshqq-chip' }, '未启用')
                        : h('span', { className: 'dshqq-chip' }, '默认 ' + defPct + '%'),
                      !isLocked && modified ? h('span', { className: 'dshqq-chip dshqq-chip-warn' }, isDraft ? '待保存' : '已自定义') : null,
                    ),
                    h('div', { className: 'dshqq-range-row' },
                      h('input', {
                        type: 'range',
                        className: 'dshqq-range',
                        min: 0,
                        max: 100,
                        step: 5,
                        value: pctVal,
                        disabled: busy || isLocked,
                        onChange: function (e) { setNumberDraft(sw, Number(e.target.value) / 100) },
                      }),
                      h('span', { className: 'dshqq-range-val' }, pctVal + '%'),
                    ),
                    h('div', { className: 'dshqq-sw-desc', style: { marginLeft: 0 } }, sw.desc || sw.descOn),
                    lockReason ? h('div', { className: 'dshqq-sw-note', style: { marginLeft: 0 } }, '说明：' + lockReason) : null,
                  )
                }
                var val = isDraft ? draft[sw.key] : sw.value
                return h('div', { key: sw.key, className: 'dshqq-sw-row' },
                  h('div', { className: 'dshqq-sw-head' },
                    h('button', {
                      type: 'button',
                      role: 'switch',
                      'aria-checked': val ? 'true' : 'false',
                      disabled: busy || isLocked,
                      className: 'dshqq-toggle' + (val ? ' is-on' : ''),
                      onClick: function () { if (!isLocked) toggleDraft(sw) },
                    }, h('span', { className: 'dshqq-toggle-knob' })),
                    h('span', { className: 'dshqq-sw-title' }, sw.title),
                    isLocked
                      ? h('span', { className: 'dshqq-chip' }, '不适用')
                      : h('span', { className: 'dshqq-chip' }, sw.defaultValue ? '默认开启' : '默认关闭'),
                    !isLocked && modified ? h('span', { className: 'dshqq-chip dshqq-chip-warn' }, isDraft ? '待保存' : '已自定义') : null,
                  ),
                  h('div', { className: 'dshqq-sw-desc' }, val ? sw.descOn : sw.descOff),
                  lockReason ? h('div', { className: 'dshqq-sw-note' }, '说明：' + lockReason) : null,
                  !lockReason && sw.note ? h('div', { className: 'dshqq-sw-note' }, '提示：' + sw.note) : null,
                )
              }),
              grp.id === 'interaction' ? renderInteractionRatio() : null,
            )
          }),
          h('div', { className: 'dshqq-footer' },
            h('button', {
              type: 'button',
              className: 'dshqq-btn',
              disabled: busy,
              onClick: resetSwitches,
            }, '恢复默认'),
            h('div', { className: 'dshqq-btn-row' },
              h('button', {
                type: 'button',
                className: 'dshqq-btn',
                disabled: busy || !isDirty,
                onClick: function () { setDraft({}); setToastMsg('') },
              }, '放弃修改'),
              h('button', {
                type: 'button',
                className: 'dshqq-btn dshqq-btn-primary',
                disabled: busy || !isDirty,
                onClick: saveSwitches,
              }, busy ? '保存中…' : '保存'),
            ),
          ),
        )
      }

      function utf8ByteLength(str) {
        var s = String(str || '')
        try {
          if (typeof TextEncoder === 'function') return new TextEncoder().encode(s).length
        } catch (e) {
          /* ignore */
        }
        return s.length * 3
      }

      function getActivePersonaSnap() {
        var list = (data.persona && data.persona.instances) || []
        var matched = list.filter(function (x) { return x.instanceId === activeId })
        return matched[0] || list[0] || null
      }

      function updatePersonaDraft(patch) {
        var snap = getActivePersonaSnap()
        if (!snap) return
        setToastMsg('')
        setErrMsg('')
        setPersonaDraft(function (prev) {
          var base = prev || {
            enabled: Boolean(snap.enabled),
            roleType: snap.roleType || snap.mode || 'assistant',
            text: snap.text || '',
          }
          var next = Object.assign({}, base, patch)
          var same = Boolean(next.enabled) === Boolean(snap.enabled)
            && String(next.roleType) === String(snap.roleType || snap.mode || 'assistant')
            && String(next.text) === String(snap.text || '')
          return same ? null : next
        })
      }

      function savePersona() {
        var snap = getActivePersonaSnap()
        if (!snap || !personaDraft) return
        setBusy(true)
        setErrMsg('')
        setToastMsg('')
        postJson('/plugins/dsh-qq/api/persona', {
          instanceId: snap.instanceId,
          enabled: Boolean(personaDraft.enabled),
          roleType: personaDraft.roleType,
          text: personaDraft.text,
        })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || '人设保存失败')
              return
            }
            setPersonaDraft(null)
            setToastMsg('人设已保存并即时生效（无需重启 DSH）')
            fetchJson('persona', '/plugins/dsh-qq/api/persona')
            fetchJson('status', '/plugins/dsh-qq/api/status')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setBusy(false) })
      }

      function resetPersona() {
        var snap = getActivePersonaSnap()
        if (!snap) return
        setBusy(true)
        setErrMsg('')
        setToastMsg('')
        postJson('/plugins/dsh-qq/api/persona', {
          instanceId: snap.instanceId,
          reset: true,
        })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || '清空人设失败')
              return
            }
            setPersonaDraft(null)
            setToastMsg('已清空并关闭自定义人设，已恢复默认预设')
            fetchJson('persona', '/plugins/dsh-qq/api/persona')
            fetchJson('status', '/plugins/dsh-qq/api/status')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setBusy(false) })
      }

      function renderPersona() {
        var snap = getActivePersonaSnap()
        if (!snap) return h('div', { className: 'dshqq-panel', style: { opacity: 0.7 } }, t('empty'))
        var rolesMap = (data.persona && data.persona.roles) || {}
        var templatesMap = (data.persona && data.persona.templates) || {}
        var curEnabled = personaDraft ? Boolean(personaDraft.enabled) : Boolean(snap.enabled)
        var curRole = personaDraft ? personaDraft.roleType : (snap.roleType || snap.mode || 'assistant')
        var curText = personaDraft ? personaDraft.text : (snap.text || '')
        var maxChars = Number(snap.maxChars) || 4000
        var maxBytes = Number(snap.maxBytes) || 12288
        var chars = curText.length
        var bytes = utf8ByteLength(curText)
        var overLimit = chars > maxChars || bytes > maxBytes
        var isDirtyPersona = personaDraft !== null
        var roleOrder = ['companion', 'assistant', 'mirror']
        var defaultLabels = { companion: '陪伴人设', assistant: '工作助手人设', mirror: '机器人人设' }
        var roleDescs = {
          companion: '温和自然、有分寸感的日常聊天陪伴角色',
          assistant: '严谨高效、结论先行的办公与问题排查助手',
          mirror: '面向远程协作与手机端阅读的简明执行机器人',
        }
        var activeRoleInfo = rolesMap[curRole] || { label: defaultLabels[curRole] || curRole, desc: roleDescs[curRole] || '' }

        return h('div', null,
          h('div', { className: 'dshqq-panel' },
            h('div', { className: 'dshqq-row-head' },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                h('strong', { style: { fontSize: '14px' } }, (snap.title || snap.instanceId) + ' · 人设设定'),
                curEnabled && curText.trim()
                  ? h('span', { className: 'dshqq-chip dshqq-chip-persona' }, '已启用自定义人设')
                  : h('span', { className: 'dshqq-chip' }, '未启用（沿用默认预设）'),
                isDirtyPersona ? h('span', { className: 'dshqq-chip dshqq-chip-warn' }, '待保存') : null,
              ),
              snap.updatedAt ? h('span', { className: 'dshqq-hint' }, '上次保存：' + String(snap.updatedAt).slice(0, 19).replace('T', ' ')) : null,
            ),
            h('div', { className: 'dshqq-sw-row' },
              h('div', { className: 'dshqq-sw-head' },
                h('button', {
                  type: 'button',
                  role: 'switch',
                  'aria-checked': curEnabled ? 'true' : 'false',
                  disabled: busy,
                  className: 'dshqq-toggle' + (curEnabled ? ' is-on' : ''),
                  onClick: function () { updatePersonaDraft({ enabled: !curEnabled }) },
                }, h('span', { className: 'dshqq-toggle-knob' })),
                h('span', { className: 'dshqq-sw-title' }, '启用自定义人设'),
              ),
              h('div', { className: 'dshqq-sw-desc' },
                curEnabled
                  ? '已启用：下方填写的人设将在每次 QQ 消息回合注入，引导该实例按指定角色与语气回复。'
                  : '关闭时不注入任何自定义人设，继续沿用 DSH 原有 agentPreset 与工作区 AGENTS.md（原有草稿会保留）。',
              ),
            ),
            h('div', { className: 'dshqq-field', style: { marginTop: '12px' } },
              h('span', { className: 'dshqq-label' }, '人设类型（决定系统引导语气）'),
              h('div', { className: 'dshqq-seg' },
                roleOrder.map(function (rid) {
                  var info = rolesMap[rid] || { label: defaultLabels[rid] }
                  return h('button', {
                    key: rid,
                    type: 'button',
                    className: 'dshqq-seg-btn' + (curRole === rid ? ' is-active' : ''),
                    disabled: busy,
                    onClick: function () { updatePersonaDraft({ roleType: rid }) },
                  }, info.label || defaultLabels[rid])
                }),
              ),
              activeRoleInfo.desc ? h('div', { className: 'dshqq-hint' }, activeRoleInfo.desc) : null,
            ),
            h('div', { className: 'dshqq-field' },
              h('span', { className: 'dshqq-label' }, '一键填入模板（填入后可自由改写，点「保存人设」才生效）'),
              h('div', { className: 'dshqq-seg' },
                roleOrder.map(function (rid) {
                  var tpl = templatesMap[rid]
                  if (!tpl) return null
                  var btnLabel = rid === 'companion' ? '填入陪伴模板' : (rid === 'assistant' ? '填入工作助手模板' : '填入机器人模板')
                  return h('button', {
                    key: rid,
                    type: 'button',
                    className: 'dshqq-btn',
                    disabled: busy,
                    onClick: function () {
                      updatePersonaDraft({ enabled: true, roleType: rid, text: tpl })
                    },
                  }, btnLabel)
                }),
              ),
            ),
            h('div', { className: 'dshqq-field dshqq-persona-box' },
              h('div', { className: 'dshqq-label' },
                h('span', null, '人设提示词'),
                h('span', {
                  className: 'dshqq-hint',
                  style: { color: overLimit ? '#dc2626' : undefined, fontWeight: overLimit ? 600 : undefined },
                }, chars + ' / ' + maxChars + ' 字 · ' + bytes + ' / ' + maxBytes + ' B'),
              ),
              h('textarea', {
                className: 'dshqq-textarea dshqq-persona-area',
                value: curText,
                disabled: busy,
                onChange: function (e) { updatePersonaDraft({ text: e.target.value }) },
                placeholder: '例如：写下你希望它的称呼、性格口吻、擅长事项、回复习惯和边界约定…',
              }),
            ),
            h('div', { className: 'dshqq-hint' },
              snap.adoptLiveSession
                ? '提示：当前实例为活会话镜像 / 借用活会话，自定义人设仅在 QQ 侧消息回合注入，不会修改桌面端原有对话设定。'
                : '提示：保存后写入本实例数据目录的 _人设设定.json，下一条 QQ 消息即刻生效（无需重启 DSH，也不会改动 cordis.patch.yml）。',
            ),
          ),
          h('div', { className: 'dshqq-footer' },
            h('button', {
              type: 'button',
              className: 'dshqq-btn',
              disabled: busy,
              onClick: resetPersona,
            }, '清空并关闭'),
            h('div', { className: 'dshqq-btn-row' },
              h('button', {
                type: 'button',
                className: 'dshqq-btn',
                disabled: busy || !isDirtyPersona,
                onClick: function () { setPersonaDraft(null); setToastMsg(''); setErrMsg('') },
              }, '放弃修改'),
              h('button', {
                type: 'button',
                className: 'dshqq-btn dshqq-btn-primary',
                disabled: busy || !isDirtyPersona || overLimit,
                onClick: savePersona,
              }, busy ? '保存中…' : '保存人设'),
            ),
          ),
        )
      }

      function getActiveCredSnap() {
        var list = (data.credentials && data.credentials.instances) || []
        var matched = list.filter(function (x) { return x.instanceId === activeId })
        return matched[0] || list[0] || null
      }

      function credSourceLabel(src) {
        if (src === 'credentials') return 'DSH 加密凭据库'
        if (src === 'config') return '配置文件'
        if (src === 'env') return '环境变量'
        return '未填写'
      }

      function saveCredentialsForm() {
        var cred = getActiveCredSnap()
        if (!cred) return
        var idVal = credAppId.trim()
        var secVal = credAppSecret.trim()
        if (!idVal && !secVal) return
        setToolBusy('creds-save')
        setErrMsg('')
        setToastMsg('')
        setCredConfirmClear(false)
        setCredProbeResult(null)
        postJson('/plugins/dsh-qq/api/credentials', {
          instanceId: cred.instanceId,
          appId: idVal,
          appSecret: secVal,
        })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || '凭据保存失败')
              return
            }
            setCredAppId('')
            setCredAppSecret('')
            setCredShowSecret(false)
            if (json.probe) setCredProbeResult(json.probe)
            if (json.probe && json.probe.ok) {
              setToastMsg('凭据已加密保存并验证连通（' + (json.probe.gatewayHost || 'ok') + ' · ' + json.probe.latencyMs + 'ms）')
            } else if (json.probe && !json.probe.ok) {
              setErrMsg('凭据已保存，但连通校验未通过：' + (json.probe.message || '请核对 AppID / AppSecret'))
            } else if (json.started) {
              setToastMsg('凭据已加密保存，正在自动重连…')
            } else {
              setToastMsg('凭据已加密保存（请补全 AppID 与 AppSecret 后自动连接）')
            }
            fetchJson('credentials', '/plugins/dsh-qq/api/credentials')
            fetchJson('status', '/plugins/dsh-qq/api/status')
            if (data.health) fetchJson('health', '/plugins/dsh-qq/api/health')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setToolBusy('') })
      }

      function clearCredentialsForm() {
        var cred = getActiveCredSnap()
        if (!cred) return
        setToolBusy('creds-clear')
        setErrMsg('')
        setToastMsg('')
        setCredConfirmClear(false)
        setCredProbeResult(null)
        postJson('/plugins/dsh-qq/api/credentials', {
          instanceId: cred.instanceId,
          clear: true,
        })
          .then(function (json) {
            if (!json || !json.ok) {
              setErrMsg((json && json.error) || '清除凭据失败')
              return
            }
            setCredAppId('')
            setCredAppSecret('')
            setToastMsg('已清除本实例在 DSH 凭据库中的 AppID 与 AppSecret')
            fetchJson('credentials', '/plugins/dsh-qq/api/credentials')
            fetchJson('status', '/plugins/dsh-qq/api/status')
            if (data.health) fetchJson('health', '/plugins/dsh-qq/api/health')
          })
          .catch(function (e) { setErrMsg(String((e && e.message) || e)) })
          .finally(function () { setToolBusy('') })
      }

      function renderCredentialsCard() {
        var cred = getActiveCredSnap()
        if (!cred) return null
        var busyCred = toolBusy === 'creds-save' || toolBusy === 'creds-clear'
        var canSave = Boolean(cred.writable && !busyCred && (credAppId.trim() || credAppSecret.trim()))
        return h('div', { className: 'dshqq-panel' },
          h('div', { className: 'dshqq-row-head' },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h('strong', { style: { fontSize: '14px' } }, 'QQ 机器人账号凭据（AppID / AppSecret）'),
              cred.configured
                ? h('span', { className: 'dshqq-chip dshqq-chip-ok' }, '已配置')
                : h('span', { className: 'dshqq-chip dshqq-chip-warn' }, '未配置'),
              h('span', { className: 'dshqq-chip' }, credSourceLabel(cred.source)),
            ),
          ),
          h('div', { className: 'dshqq-cred-summary' },
            h('div', null,
              h('strong', null, 'AppID：'),
              cred.hasAppId ? ('已配置（' + (cred.appIdMasked || '****') + '）') : '未填写',
              h('span', { style: { opacity: 0.7 } }, ' · 键名：' + cred.appIdRef),
            ),
            h('div', null,
              h('strong', null, 'AppSecret：'),
              cred.hasAppSecret ? '已保存（已隐藏）' : '未填写',
              h('span', { style: { opacity: 0.7 } }, ' · 键名：' + cred.appSecretRef),
            ),
          ),
          (cred.source === 'config' || cred.source === 'env') ? h('div', { className: 'dshqq-hint', style: { color: '#b45309', marginBottom: '10px' } },
            '提示：当前实例正在使用' + credSourceLabel(cred.source) + '中的凭据，其优先级高于 DSH 加密凭据库。',
          ) : null,
          cred.writable ? h('div', null,
            h('div', { className: 'dshqq-field' },
              h('label', { className: 'dshqq-label' }, 'QQ 机器人 AppID'),
              h('input', {
                type: 'text',
                className: 'dshqq-input',
                autoComplete: 'off',
                disabled: busyCred,
                value: credAppId,
                onChange: function (e) { setCredAppId(e.target.value) },
                placeholder: cred.hasAppId ? '输入新的 AppID（留空则保持原值）' : '输入 QQ 开放平台 AppID',
              }),
            ),
            h('div', { className: 'dshqq-field' },
              h('label', { className: 'dshqq-label' }, 'QQ 机器人 AppSecret'),
              h('div', { className: 'dshqq-cred-secret-row' },
                h('input', {
                  type: credShowSecret ? 'text' : 'password',
                  className: 'dshqq-input',
                  autoComplete: 'new-password',
                  disabled: busyCred,
                  value: credAppSecret,
                  onChange: function (e) { setCredAppSecret(e.target.value) },
                  placeholder: cred.hasAppSecret ? '输入新的 AppSecret（留空则保持原值）' : '输入 QQ 开放平台 AppSecret',
                }),
                h('button', {
                  type: 'button',
                  className: 'dshqq-btn',
                  disabled: busyCred,
                  onClick: function () { setCredShowSecret(!credShowSecret) },
                }, credShowSecret ? '隐藏' : '显示'),
              ),
            ),
            h('div', { className: 'dshqq-hint', style: { marginBottom: '10px' } },
              '安全说明：凭据直接加密写入 DSH 凭据库，不会以明文写入配置文件或日志；保存后立即验证并自动重连，无需重启 DSH。',
            ),
            credProbeResult ? h('div', {
              className: 'dshqq-hint',
              style: { marginBottom: '10px', color: credProbeResult.ok ? '#15803d' : '#b91c1c', fontWeight: 600 },
            }, credProbeResult.ok
              ? ('连通校验通过：' + (credProbeResult.gatewayHost || 'ok') + '（' + credProbeResult.latencyMs + 'ms）')
              : ('连通校验未通过：' + (credProbeResult.message || '请核对凭据'))) : null,
            h('div', { className: 'dshqq-footer', style: { paddingTop: '4px' } },
              cred.source === 'credentials' || cred.hasAppId || cred.hasAppSecret ? (
                credConfirmClear
                  ? h('div', { className: 'dshqq-btn-row' },
                      h('button', {
                        type: 'button',
                        className: 'dshqq-btn dshqq-btn-danger',
                        disabled: busyCred,
                        onClick: clearCredentialsForm,
                      }, toolBusy === 'creds-clear' ? '清除中…' : '确认清除凭据？'),
                      h('button', {
                        type: 'button',
                        className: 'dshqq-btn',
                        disabled: busyCred,
                        onClick: function () { setCredConfirmClear(false) },
                      }, '取消'),
                    )
                  : h('button', {
                      type: 'button',
                      className: 'dshqq-btn',
                      disabled: busyCred,
                      onClick: function () { setCredConfirmClear(true) },
                    }, '清除凭据')
              ) : h('span', null),
              h('button', {
                type: 'button',
                className: 'dshqq-btn dshqq-btn-primary',
                disabled: !canSave,
                onClick: saveCredentialsForm,
              }, toolBusy === 'creds-save' ? '保存并连接中…' : '保存并连接'),
            ),
          ) : h('div', { className: 'dshqq-hint' },
            '当前运行环境未挂载可写凭据服务，请前往 DSH「设置 → 凭据」手动填写：' + cred.appIdRef + ' 与 ' + cred.appSecretRef + '。',
          ),
        )
      }

      function renderStatus() {
        var list = filterByActive(statusList)
        var extras = (data.status && data.status.extraSections) || []
        return h('div', null,
          renderCredentialsCard(),
          h('div', { style: { display: 'flex', gap: '8px', marginBottom: '10px' } },
            h('button', {
              type: 'button',
              className: 'dshqq-btn',
              disabled: busy,
              onClick: function () { fetchJson('status', '/plugins/dsh-qq/api/status') },
            }, t('refresh')),
            h('button', {
              type: 'button',
              className: 'dshqq-btn',
              disabled: busy,
              onClick: function () { fetchJson('probe', '/plugins/dsh-qq/api/probe' + (activeId ? '?instance=' + encodeURIComponent(activeId) : '')) },
            }, t('probe')),
          ),
          list.length === 0 ? h('div', { className: 'dshqq-panel', style: { opacity: 0.7 } }, t('empty')) : list.map(function (inst) {
            var refs = inst.credentialRefs
            return h('div', { key: inst.instanceId, className: 'dshqq-panel' },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' } },
                h('strong', null, (inst.title || inst.instanceId) + ' (' + inst.instanceId + ' · ' + modeLabel(inst.mode) + ' / ' + (inst.scope || 'per-chat') + ')'),
                Pill(inst.state || 'unknown', inst.state),
              ),
              h('div', { style: { fontSize: '12px', lineHeight: '1.7' } },
                '隐私模式：' + (inst.privacyMode ? '已开启（区分私聊与群聊记忆）' : '已关闭（共用记忆）'),
                h('br'),
                '今日回复：' + (inst.todayReplies || 0) + ' · 发送失败：' + (inst.todaySendFails || 0) + ' · ACL 拦截：' + (inst.todayAclDenies || 0),
                h('br'),
                '最近发言：' + (inst.lastSpokeAt || '暂无') + (inst.adoptLiveSession ? ' · 🔒 借用活会话保护中' : ''),
                refs ? h('div', { style: { opacity: 0.75, marginTop: '4px' } }, '凭据引用：' + refs.appIdRef + ' / ' + refs.appSecretRef) : null,
              ),
            )
          }),
          data.probe && data.probe.results ? h('div', { className: 'dshqq-panel', style: { fontSize: '12px' } },
            h('strong', null, '只读探活结果：'),
            data.probe.results.map(function (r) {
              return h('div', { key: r.instanceId, style: { marginTop: '4px' } },
                r.instanceId + ' — ' + (r.ok ? 'OK (' + r.latencyMs + 'ms, ' + r.gatewayHost + ')' : 'FAIL: ' + r.message))
            }),
          ) : null,
          extras.map(function (sec) {
            return h('div', { key: sec.id, className: 'dshqq-panel', style: { fontSize: '12px' } },
              h('strong', null, sec.title + '：'),
              h('pre', { style: { margin: '6px 0 0', whiteSpace: 'pre-wrap', fontSize: '11px' } }, JSON.stringify(sec.data || sec.error, null, 2)),
            )
          }),
        )
      }

      function renderHealth() {
        var list = filterByActive((data.health && data.health.instances) || [])
        return h('div', null, list.length === 0 ? h('div', { className: 'dshqq-panel', style: { opacity: 0.7 } }, t('empty')) : list.map(function (inst) {
          return h('div', { key: inst.instanceId, className: 'dshqq-panel' },
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '8px' } },
              h('strong', null, inst.title || inst.instanceId),
              Pill(inst.overall, inst.overall),
            ),
            (inst.checks || []).map(function (c) {
              return h('div', { key: c.id, style: { fontSize: '12px', padding: '5px 0', display: 'flex', gap: '8px', alignItems: 'center', borderTop: '1px solid rgba(128,128,128,0.12)' } },
                Pill(c.level, c.level),
                h('span', { style: { fontWeight: 600, minWidth: '100px' } }, c.title),
                h('span', { style: { opacity: 0.85 } }, c.detail),
              )
            }),
          )
        }))
      }

      function renderMemories() {
        var list = filterByActive((data.memories && data.memories.instances) || [])
        return h('div', null, list.length === 0 ? h('div', { className: 'dshqq-panel', style: { opacity: 0.7 } }, t('empty')) : list.map(function (inst) {
          var noManagedMemory = inst.memoryEnabled === false
          return h('div', { key: inst.instanceId, className: 'dshqq-panel' },
            h('div', { className: 'dshqq-row-head' },
              h('div', { style: { fontWeight: 600 } }, (inst.title || inst.instanceId) + '（模式：' + memoryModeLabel(inst.mode) + '）'),
              (!noManagedMemory || inst.privacyEnabled) ? h('button', {
                type: 'button',
                className: 'dshqq-btn',
                disabled: busy || toolBusy === 'archive',
                onClick: function () { archiveMemoryNow(inst.instanceId) },
              }, toolBusy === 'archive' ? '留底中…' : '立即留底备份') : null,
            ),
            noManagedMemory ? h('div', {
              style: {
                fontSize: '12px',
                lineHeight: '1.6',
                padding: '8px 10px',
                borderRadius: '8px',
                marginBottom: (inst.items || []).length > 0 ? '10px' : 0,
                background: 'var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.08))',
                color: 'var(--dsw-alias-label-secondary,#4b5563)',
              },
            }, inst.adoptLiveSession
              ? '该实例借用各自绑定的 DSH 网页活会话，前置记忆与工作区相互独立，不使用 QQ 插件托管的 AGENTS.md，也不会触发会话/记忆轮换。' + (inst.privacyEnabled ? '已开启隐私模式：私聊仅使用该实例数据目录下的 _私聊记忆.md。' : '')
              : '该实例未启用 QQ 记忆托管（不读写 AGENTS.md 或 _共享记忆.md）。') : null,
            (inst.items || []).length === 0
              ? (!noManagedMemory ? h('div', { style: { opacity: 0.65, fontSize: '12px' } }, '暂无记忆文件') : null)
              : (inst.items || []).map(function (item) {
                  var pct = Math.round((item.ratio || 0) * 100)
                  return h('div', {
                    key: item.key,
                    style: { border: '1px solid rgba(128,128,128,0.2)', borderRadius: '8px', padding: '8px 10px', marginBottom: '8px' },
                  },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '12px' } },
                      h('span', { style: { fontWeight: 600 } }, item.label),
                      h('span', { style: { color: item.overBudget ? '#dc2626' : 'inherit' } }, item.bytes + ' / ' + item.maxBytes + 'B (' + pct + '%)'),
                    ),
                    h('div', { style: { height: '5px', background: 'rgba(128,128,128,0.2)', borderRadius: '3px', margin: '5px 0 6px' } },
                      h('div', { style: { width: pct + '%', height: '100%', background: item.overBudget ? '#dc2626' : '#2563eb', borderRadius: '3px' } }),
                    ),
                    item.content ? h('pre', { style: { maxHeight: '160px', overflow: 'auto', fontSize: '11px', margin: 0, whiteSpace: 'pre-wrap' } }, item.content) : null,
                  )
                }),
            (inst.archives || []).length > 0 ? h('div', { style: { fontSize: '11px', opacity: 0.75 } },
              '归档快照：' + inst.archives.length + ' 份（最近：' + inst.archives[0].name + '）',
            ) : null,
          )
        }))
      }

      function renderStickers() {
        var sList = filterByActive((data.stickers && data.stickers.instances) || [])
        var iList = filterByActive((data.identities && data.identities.instances) || [])
        return h('div', null,
          h('div', { className: 'dshqq-panel' },
            h('div', { className: 'dshqq-group-title' }, '图库'),
            sList.map(function (inst) {
              return h('div', { key: inst.instanceId, style: { fontSize: '12px', margin: '4px 0' } },
                (inst.title || inst.instanceId) + '：' + ((inst.buckets || []).length === 0 ? '暂无' : inst.buckets.map(function (b) { return b.bucket + '(' + b.count + ')' }).join('、')),
              )
            }),
          ),
          h('div', { className: 'dshqq-panel' },
            h('div', { className: 'dshqq-group-title' }, '白名单与身份对照'),
            iList.map(function (inst) {
              return h('div', { key: inst.instanceId, style: { fontSize: '12px', marginTop: '4px' } },
                h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, (inst.title || inst.instanceId) + '（群白名单 ' + (inst.groupAllowFrom || []).length + '）'),
                (inst.rows || []).map(function (r) {
                  return h('div', { key: r.openid, style: { opacity: 0.9, padding: '2px 0' } },
                    (r.isOwner ? '★ ' : '') + r.openid + (r.nick ? ' ↔ ' + r.nick : '') + (r.inAllowFrom ? ' [已放行]' : ''),
                  )
                }),
              )
            }),
          ),
        )
      }

      function renderTools() {
        var activeStatus = statusList.filter(function (x) { return x.instanceId === activeId })[0] || null
        var activeIdent = ((data.identities && data.identities.instances) || []).filter(function (x) { return x.instanceId === activeId })[0] || null
        var voiceCfg = (activeStatus && activeStatus.voice) || { maxChars: 160, chain: ['minimax', 'xiaomi', 'local', 'edge'] }
        var maxChars = voiceCfg.maxChars || 160
        var hasOwner = activeStatus
          ? Boolean(activeStatus.hasOwner)
          : Boolean(activeIdent && Array.isArray(activeIdent.ownerOpenids) && activeIdent.ownerOpenids.length > 0)
        var chatNames = (activeIdent && activeIdent.chatNames) || {}
        var groupList = (activeIdent && activeIdent.groupAllowFrom) || []
        var allowUsers = (activeIdent && activeIdent.allowFrom) || []
        var groupHasWildcard = groupList.indexOf('*') >= 0
        var userHasWildcard = allowUsers.indexOf('*') >= 0
        var groupChoices = groupList.filter(function (id) { return id && id !== '*' })
        var userChoices = ((activeIdent && activeIdent.rows) || [])
          .map(function (r) { return { id: r.openid, label: (r.nick || chatNames[r.openid] || r.openid) + (r.isOwner ? ' ★' : '') } })

        function chatNameFor(kind, id) {
          return chatNames['qq:' + kind + ':' + id] || chatNames[id] || id
        }

        return h('div', null,
          h('div', { className: 'dshqq-panel' },
            h('div', { className: 'dshqq-group-title' }, '语音试听与链路自检'),
            h('div', { className: 'dshqq-field' },
              h('div', { className: 'dshqq-label' },
                h('span', null, '试听文本'),
                h('span', { className: 'dshqq-hint', style: { color: voiceText.length > maxChars ? '#dc2626' : undefined } }, voiceText.length + ' / ' + maxChars + ' 字'),
              ),
              h('textarea', {
                className: 'dshqq-textarea',
                style: { minHeight: '60px' },
                value: voiceText,
                onChange: function (e) { setVoiceText(e.target.value) },
                placeholder: '输入一段想试听的话（不会消耗 QQ 主动消息配额）',
              }),
            ),
            h('div', { className: 'dshqq-field' },
              h('label', { className: 'dshqq-label' }, '合成引擎'),
              h('select', {
                className: 'dshqq-select',
                value: voiceProvider,
                onChange: function (e) { setVoiceProvider(e.target.value) },
              },
                h('option', { value: 'auto' }, '自动按配置链 (' + (voiceCfg.chain || []).join(' → ') + ')'),
                h('option', { value: 'minimax' }, 'MiniMax'),
                h('option', { value: 'xiaomi' }, '小米 MiMo'),
                h('option', { value: 'local' }, '本地 IndexTTS2'),
                h('option', { value: 'edge' }, 'Edge TTS（内置免密钥兜底）'),
              ),
            ),
            h('div', { className: 'dshqq-btn-row', style: { flexWrap: 'wrap' } },
              h('button', {
                type: 'button',
                className: 'dshqq-btn dshqq-btn-primary',
                disabled: Boolean(toolBusy) || !activeId || !voiceText.trim() || voiceText.length > maxChars,
                onClick: runVoicePreview,
              }, toolBusy === 'voice-preview' ? '合成中…' : '合成试听（不耗 QQ 配额）'),
              h('button', {
                type: 'button',
                className: 'dshqq-btn',
                disabled: Boolean(toolBusy) || !activeId || !hasOwner || !voiceText.trim() || voiceText.length > maxChars,
                onClick: runVoiceTestToOwner,
              }, toolBusy === 'voice-test' ? '发送中…' : '发语音到管理员 QQ'),
            ),
            !hasOwner ? h('div', { className: 'dshqq-hint', style: { marginTop: '6px' } }, '当前实例未配置管理员 openid，「发语音到管理员 QQ」已禁用。') : null,
            voicePreview && voicePreview.audioBase64 ? h('div', { className: 'dshqq-audio-box' },
              h('div', { style: { fontSize: '12px', fontWeight: 600 } }, '试听就绪：' + voicePreview.provider + ' · ' + voicePreview.bytes + 'B · ' + voicePreview.latencyMs + 'ms'),
              h('audio', {
                className: 'dshqq-audio',
                controls: true,
                src: 'data:' + (voicePreview.mime || 'audio/mpeg') + ';base64,' + voicePreview.audioBase64,
              }),
            ) : null,
          ),
          h('div', { className: 'dshqq-panel' },
            h('div', { className: 'dshqq-group-title' }, '快捷发送 QQ 消息 / 文件'),
            h('div', { className: 'dshqq-field' },
              h('span', { className: 'dshqq-label' }, '发送目标'),
              h('div', { className: 'dshqq-seg' },
                h('button', {
                  type: 'button',
                  className: 'dshqq-seg-btn' + (pushTargetType === 'owner' ? ' is-active' : ''),
                  onClick: function () { setPushTargetType('owner'); setPushTargetId('') },
                }, '管理员私聊'),
                h('button', {
                  type: 'button',
                  className: 'dshqq-seg-btn' + (pushTargetType === 'group' ? ' is-active' : ''),
                  onClick: function () { setPushTargetType('group'); setPushTargetId(groupChoices[0] || '') },
                }, '白名单群聊'),
                h('button', {
                  type: 'button',
                  className: 'dshqq-seg-btn' + (pushTargetType === 'user' ? ' is-active' : ''),
                  onClick: function () { setPushTargetType('user'); setPushTargetId(userChoices[0] ? userChoices[0].id : '') },
                }, '指定私聊 openid'),
              ),
            ),
            pushTargetType === 'group' ? h('div', { className: 'dshqq-field' },
              h('label', { className: 'dshqq-label' }, '目标群聊'),
              groupChoices.length > 0 ? h('select', {
                className: 'dshqq-select',
                value: groupChoices.indexOf(pushTargetId) >= 0 ? pushTargetId : '',
                onChange: function (e) { setPushTargetId(e.target.value) },
              },
                h('option', { value: '' }, '请选择白名单群聊…'),
                groupChoices.map(function (gid) {
                  return h('option', { key: gid, value: gid }, chatNameFor('group', gid) + ' (' + gid + ')')
                }),
              ) : null,
              groupHasWildcard || groupChoices.length === 0 ? h('input', {
                className: 'dshqq-input',
                value: pushTargetId,
                onChange: function (e) { setPushTargetId(e.target.value) },
                placeholder: groupHasWildcard ? '白名单已放行 *，请输入群 openid' : '当前实例暂无群白名单',
              }) : null,
            ) : null,
            pushTargetType === 'user' ? h('div', { className: 'dshqq-field' },
              h('label', { className: 'dshqq-label' }, '目标用户 openid'),
              userChoices.length > 0 ? h('select', {
                className: 'dshqq-select',
                value: userChoices.some(function (u) { return u.id === pushTargetId }) ? pushTargetId : '',
                onChange: function (e) { setPushTargetId(e.target.value) },
              },
                h('option', { value: '' }, '从已知/白名单用户选择…'),
                userChoices.map(function (u) {
                  return h('option', { key: u.id, value: u.id }, u.label + ' (' + u.id + ')')
                }),
              ) : null,
              userHasWildcard || userChoices.length === 0 ? h('input', {
                className: 'dshqq-input',
                value: pushTargetId,
                onChange: function (e) { setPushTargetId(e.target.value) },
                placeholder: userHasWildcard ? '白名单已放行 *，请输入用户 openid' : '输入白名单用户 openid',
              }) : null,
            ) : null,
            h('div', { className: 'dshqq-field' },
              h('span', { className: 'dshqq-label' }, '发送内容类型'),
              h('div', { className: 'dshqq-seg' },
                h('button', {
                  type: 'button',
                  className: 'dshqq-seg-btn' + (pushMode === 'text' ? ' is-active' : ''),
                  onClick: function () { setPushMode('text') },
                }, '发送文字'),
                h('button', {
                  type: 'button',
                  className: 'dshqq-seg-btn' + (pushMode === 'file' ? ' is-active' : ''),
                  onClick: function () { setPushMode('file') },
                }, '发送本地文件（文件 / 图片 / 音频）'),
              ),
            ),
            pushMode === 'text' ? h('div', { className: 'dshqq-field' },
              h('div', { className: 'dshqq-label' },
                h('span', null, '文字内容'),
                h('span', { className: 'dshqq-hint' }, pushText.length + ' / 4000 字'),
              ),
              h('textarea', {
                className: 'dshqq-textarea',
                value: pushText,
                onChange: function (e) { setPushText(e.target.value) },
                placeholder: '输入要主动推送到 QQ 的文字内容…',
              }),
            ) : h('div', null,
              h('div', { className: 'dshqq-field' },
                h('label', { className: 'dshqq-label' }, '媒体类型'),
                h('select', {
                  className: 'dshqq-select',
                  value: pushMediaKind,
                  onChange: function (e) { setPushMediaKind(e.target.value) },
                },
                  h('option', { value: 'file' }, '文件卡片 (file)'),
                  h('option', { value: 'image' }, '图片 (image)'),
                  h('option', { value: 'audio' }, '语音/音频 (audio)'),
                ),
              ),
              h('div', { className: 'dshqq-field' },
                h('label', { className: 'dshqq-label' }, '本地文件路径'),
                h('input', {
                  className: 'dshqq-input',
                  value: pushFilePath,
                  onChange: function (e) { setPushFilePath(e.target.value) },
                  placeholder: '相对工作区路径，或位于允许发送目录内的绝对路径',
                }),
              ),
              h('div', { className: 'dshqq-field' },
                h('label', { className: 'dshqq-label' }, '显示文件名（可选）'),
                h('input', {
                  className: 'dshqq-input',
                  value: pushFileName,
                  onChange: function (e) { setPushFileName(e.target.value) },
                  placeholder: '留空则使用原文件名',
                }),
              ),
              h('div', { className: 'dshqq-hint', style: { marginBottom: '10px' } }, '安全边界：仅允许发送当前实例工作区及配置的 allowedSendDirs 内普通文件（上限 30MB，拒绝符号链接与硬链接）。'),
            ),
            h('div', { className: 'dshqq-hint', style: { marginBottom: '10px' } }, '提示：主动消息受 QQ 平台配额限制，被动窗口内通常更容易送达。'),
            h('button', {
              type: 'button',
              className: 'dshqq-btn dshqq-btn-primary',
              disabled: Boolean(toolBusy)
                || !activeId
                || (pushTargetType === 'owner' && !hasOwner)
                || (pushTargetType !== 'owner' && !pushTargetId.trim())
                || (pushMode === 'text' ? !pushText.trim() : !pushFilePath.trim()),
              onClick: runQuickPush,
            }, toolBusy === 'push' ? '发送中…' : '立即发送'),
          ),
        )
      }

      var tabs = [
        ['switches', t('tabSwitches')],
        ['persona', t('tabPersona')],
        ['status', t('tabStatus')],
        ['memories', t('tabMemories')],
        ['health', t('tabHealth')],
        ['stickers', t('tabStickers')],
        ['tools', t('tabTools')],
      ]

      return h('div', { className: 'dshqq-root ' + (surface === 'page' ? 'dshqq-page' : 'dshqq-settings') },
        surface === 'page' && backToConversation ? h('button', {
          type: 'button',
          className: 'dshqq-back',
          onClick: backToConversation,
        }, '‹ ' + t('backToChat')) : null,
        h('div', { className: 'dshqq-header' },
          h(QqBotIcon, { size: surface === 'page' ? 30 : 24 }),
          h('div', null,
            h('h2', { className: 'dshqq-title' }, t('title')),
            h('p', { className: 'dshqq-desc' }, t('subtitle')),
          ),
        ),
        selectorItems.length > 0 ? h('div', { className: 'dshqq-inst-strip' },
          selectorItems.map(function (inst) {
            var active = inst.instanceId === activeId
            var privacyOn = Boolean(inst.privacyMode)
            if (inst.privacyMode === undefined && Array.isArray(inst.switches)) {
              var pm = inst.switches.filter(function (s) { return s.key === 'privacyMode' })[0]
              privacyOn = Boolean(pm && pm.value)
            }
            return h('button', {
              key: inst.instanceId,
              type: 'button',
              className: 'dshqq-inst-card' + (active ? ' is-active' : ''),
              onClick: function () { selectInstance(inst.instanceId) },
            },
              h('span', { className: 'dshqq-inst-left' },
                h('span', { className: 'dshqq-dot', style: { background: badgeColor(inst.state) } }),
                h('span', { className: 'dshqq-inst-name' }, inst.title || inst.instanceId),
              ),
              h('span', { className: 'dshqq-inst-meta' },
                inst.hasCustomPersona ? h('span', { className: 'dshqq-chip dshqq-chip-persona' }, '人设') : null,
                privacyOn ? h('span', { className: 'dshqq-chip dshqq-chip-privacy' }, '隐私') : null,
                h('span', { className: 'dshqq-chip' }, modeLabel(inst.mode)),
              ),
            )
          }),
        ) : null,
        h('div', { className: 'dshqq-tabs' },
          tabs.map(function (pair) {
            return h('button', {
              key: pair[0],
              type: 'button',
              className: 'dshqq-tab' + (tab === pair[0] ? ' is-active' : ''),
              onClick: function () { setTab(pair[0]); setToastMsg('') },
            }, pair[1])
          }),
        ),
        (function () {
          if (tab === 'status') return null
          var actSt = statusList.filter(function (x) { return x.instanceId === activeId })[0]
          if (!actSt || actSt.state !== 'unconfigured') return null
          return h('div', { className: 'dshqq-callout' },
            h('span', null, '当前实例尚未配置 QQ 机器人账号凭据（AppID / AppSecret），填好后即可自动连接上线。'),
            h('button', {
              type: 'button',
              className: 'dshqq-btn dshqq-btn-primary',
              onClick: function () { setTab('status'); setToastMsg('') },
            }, '前往填写凭据'),
          )
        })(),
        errMsg ? h('div', { className: 'dshqq-toast dshqq-toast-err' }, errMsg) : null,
        toastMsg ? h('div', { className: 'dshqq-toast dshqq-toast-ok' }, toastMsg) : null,
        tab === 'switches' ? renderSwitches()
          : tab === 'persona' ? renderPersona()
          : tab === 'status' ? renderStatus()
          : tab === 'memories' ? renderMemories()
          : tab === 'health' ? renderHealth()
          : tab === 'tools' ? renderTools()
          : renderStickers(),
      )
    }

    function apply(ctx) {
      var disposers = []
      var t = function (key) { return key }
      try {
        if (ctx.locale && typeof ctx.locale.bind === 'function') {
          t = ctx.locale.bind(NS)
        }
      } catch (e) {
        /* ignore */
      }

      var backToConversation = function () {
        try {
          var layout = typeof ctx.get === 'function' ? ctx.get('layout') : ctx.layout
          if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(null)
        } catch (e) {
          /* optional host layout */
        }
      }

      if (typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return ctx.locale.register(NS, {
            zh: {
              navLabel: 'QQ 机器人',
              title: 'QQ 机器人控制中心 (@gsskvn/dsh-qq)',
              subtitle: '按实例管理隐私模式与各项功能开关（保存即时生效，无需重启 DSH），同时提供状态、记忆、体检与图库只读总览。',
              backToChat: '返回会话',
              tabSwitches: '功能开关',
              tabPersona: '人设设定',
              tabStatus: '状态与凭据',
              tabMemories: '记忆浏览',
              tabHealth: '体检诊断',
              tabStickers: '图库与白名单',
              tabTools: '快捷工具',
              refresh: '刷新',
              probe: '只读探活',
              empty: '暂无运行中的实例',
            },
            en: {
              navLabel: 'QQ Bot',
              title: 'QQ Bot Control Center (@gsskvn/dsh-qq)',
              subtitle: 'Manage privacy mode and runtime feature toggles per instance (hot-applied without restarting DSH), plus read-only status, memories, health, and stickers.',
              backToChat: 'Back to Chat',
              tabSwitches: 'Switches',
              tabPersona: 'Persona',
              tabStatus: 'Status & Creds',
              tabMemories: 'Memories',
              tabHealth: 'Health',
              tabStickers: 'Stickers & ACL',
              tabTools: 'Quick Tools',
              refresh: 'Refresh',
              probe: 'Read-only Probe',
              empty: 'No running instances',
            },
          })
        }, '@gsskvn/dsh-qq: locale')
      }

      try {
        disposers.push(ctx.slots.inject('main', function () {
          return ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
              inject: function () {
                return { t: t, surface: 'page', backToConversation: backToConversation }
              },
            },
            ControlCenter,
          )
        }))
      } catch (e) {
        console.error('[@gsskvn/dsh-qq] main page failed to register:', e)
      }

      try {
        disposers.push(ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 24,
              label: function () { return t('navLabel') },
              locale: NS,
            },
            QqBotIcon,
          )
        }))
      } catch (e) {
        console.error('[@gsskvn/dsh-qq] sidebar entry failed to register:', e)
      }

      try {
        disposers.push(ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: PANEL_ID,
              order: 32,
              label: function () { return t('navLabel') },
              locale: NS,
              inject: function () {
                return { t: t, surface: 'settings' }
              },
            },
            ControlCenter,
          )
        }))
      } catch (e) {
        console.error('[@gsskvn/dsh-qq] settings section failed to register:', e)
      }

      try {
        disposers.push(ctx.slots.inject('settings.section.icon', function () {
          return ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: PANEL_ID,
              locale: NS,
            },
            function (iconProps) {
              return h(QqBotIcon, { size: (iconProps && typeof iconProps.size === 'number') ? iconProps.size : 16 })
            },
          )
        }))
      } catch (e) {
        console.error('[@gsskvn/dsh-qq] settings icon failed to register:', e)
      }

      try {
        disposers.push(ctx.slots.inject('plugins.bundle.config', function () {
          return ctx.slots.register(
            {
              name: 'plugins.bundle.config',
              key: '@gsskvn/dsh-qq',
              locale: NS,
              inject: function () {
                return { t: t, surface: 'plugin' }
              },
            },
            ControlCenter,
          )
        }))
      } catch (e) {
        console.error('[@gsskvn/dsh-qq] plugin config card failed to register:', e)
      }

      if (typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return function () {
            for (var i = 0; i < disposers.length; i += 1) {
              try {
                if (typeof disposers[i] === 'function') disposers[i]()
              } catch (e) {
                /* ignore */
              }
            }
          }
        }, '@gsskvn/dsh-qq: slots')
      }
    }

    exports.NS = NS
    exports.PANEL_ID = PANEL_ID
    exports.apply = apply
    exports.inject = ['slots', 'locale']
    return module.exports
  },
})

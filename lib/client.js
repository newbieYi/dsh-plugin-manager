/**
 * Browser half of the DSH plugin manager.
 *
 * Registers one page — 我的插件 — into the Plugins settings section. Unlike the
 * built-in "插件列表" (which shows only names), each card here states the plugin's
 * description, version and origin, and the plugins the user installed themselves
 * (marketplace or local) get a one-click uninstall plus a verified restart.
 *
 * Written as a pre-registered ModuleLoader factory (the same shape the build of
 * a compiled plugin emits) so the package needs no bundler step.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-manager',
  factory: (require) => {
    const React = require('react')

    const STYLE_ID = 'dsh-plugin-manager-styles'
    const CSS = `
.mgr-root { display: flex; flex-direction: column; gap: 14px; padding-bottom: 20px; }
.mgr-head { display: flex; flex-direction: column; gap: 6px; }
.mgr-title { font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.mgr-sub { font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.mgr-list { display: flex; flex-direction: column; gap: 10px; }
.mgr-card {
  display: flex; flex-direction: column; gap: 8px; padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.mgr-card[data-builtin='true'] { background: var(--dsw-alias-bg-layer-2); }
.mgr-card-head { display: flex; align-items: flex-start; gap: 10px; }
.mgr-ident { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; }
.mgr-name {
  font-size: 13px; font-weight: 600; line-height: 1.35;
  color: var(--dsw-alias-label-primary); overflow-wrap: anywhere;
}
.mgr-meta { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.mgr-badge {
  flex: 0 0 auto; padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 600; white-space: nowrap;
}
.mgr-badge-market { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent); }
.mgr-badge-local { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent); }
.mgr-badge-builtin { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-module-platform); }
.mgr-desc { font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-primary); }
.mgr-desc[data-empty='true'] { color: var(--dsw-alias-label-tertiary); }
.mgr-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.mgr-btn {
  padding: 6px 11px; font: inherit; font-size: 12px; font-weight: 500; border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary); cursor: pointer; white-space: nowrap; text-decoration: none;
}
.mgr-btn:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); }
.mgr-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.mgr-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.mgr-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: #fff; }
.mgr-btn-danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1)); }
.mgr-note { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.mgr-note-error { color: var(--dsw-alias-state-error-primary); }
.mgr-note-ok { color: var(--dsw-alias-state-success-primary); }
.mgr-banner {
  padding: 10px 12px; border-radius: 8px; font-size: 12px; line-height: 1.55;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}
.mgr-empty {
  padding: 24px; text-align: center; font-size: 12px; color: var(--dsw-alias-label-secondary);
  border: 1px dashed var(--dsw-alias-border-l1); border-radius: 10px;
}
`

    function ensureStyles() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    /**
     * Read the per-process token the host injected into index.html.
     * @returns the bearer token, or undefined when the host half is absent.
     */
    function readToken() {
      const bootstrap = typeof window === 'undefined' ? undefined : window.__DSH_PLUGIN_MANAGER__
      const token = bootstrap === undefined ? undefined : bootstrap.token
      return typeof token === 'string' && token.length > 0 ? token : undefined
    }

    /**
     * Call one manager route.
     * @param token - the bearer token.
     * @param path - route path under /plugin-manager.
     * @param body - JSON body; omit for GET.
     * @returns the parsed JSON response.
     */
    async function callHost(token, path, body) {
      const response = await fetch(`/plugin-manager/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined
          ? { authorization: `Bearer ${token}` }
          : { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      if (!response.ok) throw new Error(`请求失败：HTTP ${response.status}`)
      return await response.json()
    }

    const SOURCE_LABEL = { builtin: '内置', market: '插件市场', local: '本地插件' }
    const SOURCE_CLASS = { builtin: 'mgr-badge-builtin', market: 'mgr-badge-market', local: 'mgr-badge-local' }

    /**
     * The installed-plugin manager page.
     * @returns the page element.
     */
    function ManagerPage() {
      const token = readToken()
      const [view, setView] = React.useState({ status: 'loading', items: [], profileDir: '' })
      const [reloadKey, setReloadKey] = React.useState(0)
      const [uninstalling, setUninstalling] = React.useState({})
      const [notices, setNotices] = React.useState({})
      const [pendingRestart, setPendingRestart] = React.useState({})
      const [restart, setRestart] = React.useState({ busy: false, text: '', kind: 'info' })

      React.useEffect(() => {
        if (token === undefined) return undefined
        let alive = true
        setView((previous) => ({ ...previous, status: 'loading' }))
        callHost(token, 'list')
          .then((result) => {
            if (!alive) return
            setView({
              status: 'ready',
              items: Array.isArray(result.items) ? result.items : [],
              profileDir: typeof result.profileDir === 'string' ? result.profileDir : '',
            })
          })
          .catch((error) => {
            if (alive) setView({ status: 'error', items: [], profileDir: '', message: String(error.message ?? error) })
          })
        return () => { alive = false }
      }, [token, reloadKey])

      if (token === undefined) {
        return React.createElement('div', { className: 'mgr-banner mgr-note-error' },
          '插件管理器的主机端未就绪，请重启 dsh 后再打开本页。')
      }

      const waitForRestart = (handshake) => {
        let waited = 0
        const poll = () => {
          if (waited > 90000) {
            setRestart({ busy: false, text: '重启超时，请手动确认 dsh 是否已启动。', kind: 'error' })
            return
          }
          waited += 1000
          fetch(`/plugin-manager/probe?t=${Date.now()}`, { method: 'GET', cache: 'no-store' })
            .then((response) => {
              if (!response.ok) throw new Error(`HTTP ${response.status}`)
              return response.json()
            })
            .then((probe) => {
              if (probe.instanceId !== handshake.instanceId && probe.activeRevision === handshake.diskRevision) {
                window.location.reload()
                return
              }
              setTimeout(poll, 1000)
            })
            .catch(() => {
              setRestart({ busy: true, text: '旧进程已退出，等待新进程启动…', kind: 'info' })
              setTimeout(poll, 1000)
            })
        }
        setTimeout(poll, 1000)
      }

      const restartNow = () => {
        let restartHandshake
        setRestart({ busy: true, text: '正在校验新组合…', kind: 'info' })
        callHost(token, 'probe')
          .then((handshake) => {
            restartHandshake = handshake
            return callHost(token, 'restart', { targetRevision: handshake.diskRevision })
              .then((result) => ({ result, handshake }))
          })
          .then(({ result, handshake }) => {
            if (result.ok !== true) {
              setRestart({ busy: false, text: String(result.message ?? '重启失败'), kind: 'error' })
              return
            }
            setRestart({ busy: true, text: String(result.message ?? '正在重启…'), kind: 'info' })
            waitForRestart(handshake)
          })
          .catch(() => {
            if (restartHandshake !== undefined) {
              setRestart({ busy: true, text: '已发出重启指令，等待新进程启动…', kind: 'info' })
              waitForRestart(restartHandshake)
              return
            }
            setRestart({ busy: false, text: '重启请求失败，请重试。', kind: 'error' })
          })
      }

      const uninstall = (item) => {
        if (!window.confirm(`确定卸载 ${item.packageName} 吗？卸载后重启 dsh 生效。`)) return
        setUninstalling((previous) => ({ ...previous, [item.packageName]: true }))
        setNotices((previous) => ({ ...previous, [item.packageName]: { kind: 'info', text: '正在卸载，请稍候…' } }))
        callHost(token, 'uninstall', { packageName: item.packageName })
          .then((result) => {
            const ok = result.ok === true
            setNotices((previous) => ({
              ...previous,
              [item.packageName]: { kind: ok ? 'ok' : 'error', text: String(result.message ?? '卸载结果未知') },
            }))
            if (ok) {
              setPendingRestart((previous) => ({ ...previous, [item.packageName]: true }))
              setView((previous) => ({
                ...previous,
                items: previous.items.map((row) => (
                  row.packageName === item.packageName ? { ...row, uninstalled: true } : row
                )),
              }))
            }
          })
          .catch((error) => {
            setNotices((previous) => ({
              ...previous,
              [item.packageName]: { kind: 'error', text: String(error.message ?? error) },
            }))
          })
          .then(() => {
            setUninstalling((previous) => ({ ...previous, [item.packageName]: false }))
          })
      }

      const header = React.createElement('div', { className: 'mgr-head' }, [
        React.createElement('div', { key: 'title', className: 'mgr-title' }, '我的插件'),
        React.createElement('div', { key: 'sub', className: 'mgr-sub' }, [
          '列出你自己安装的插件及其功能说明。',
          view.profileDir.length > 0 ? `安装目录：${view.profileDir}` : '',
          ' 市场安装 / 本地开发的插件可在此卸载，重启 dsh 后生效。',
        ].join('')),
      ])

      const restartBar = restart.text.length > 0
        ? React.createElement('div', {
          className: `mgr-banner${restart.kind === 'error' ? ' mgr-note-error' : ''}`,
          style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
        }, [
          React.createElement('span', { key: 'text' }, restart.text),
        ])
        : null

      const cards = view.items.map((item) => {
        const notice = notices[item.packageName]
        const busy = uninstalling[item.packageName] === true
        const isBuiltin = item.source === 'builtin'
        const needsRestart = pendingRestart[item.packageName] === true
        const link = item.homepage.length > 0 ? item.homepage : item.repository

        return React.createElement('div', {
          key: item.packageName,
          className: 'mgr-card',
          'data-builtin': String(isBuiltin),
        }, [
          React.createElement('div', { key: 'head', className: 'mgr-card-head' }, [
            React.createElement('div', { key: 'ident', className: 'mgr-ident' }, [
              React.createElement('div', { key: 'name', className: 'mgr-name' }, item.name),
              React.createElement('div', { key: 'meta', className: 'mgr-meta' }, [
                React.createElement('span', {
                  key: 'source',
                  className: `mgr-badge ${SOURCE_CLASS[item.source] ?? 'mgr-badge-builtin'}`,
                }, SOURCE_LABEL[item.source] ?? item.source),
                item.version.length > 0
                  ? React.createElement('span', { key: 'ver' }, `v${item.version}`)
                  : null,
                item.packageName !== item.name
                  ? React.createElement('span', { key: 'pkg' }, item.packageName)
                  : null,
              ]),
            ]),
            item.uninstallable && !needsRestart
              ? React.createElement('button', {
                key: 'uninstall',
                type: 'button',
                className: 'mgr-btn mgr-btn-danger',
                disabled: busy,
                onClick: () => uninstall(item),
              }, busy ? '卸载中…' : '卸载')
              : null,
          ]),
          React.createElement('div', {
            key: 'desc',
            className: 'mgr-desc',
            'data-empty': String(item.description.length === 0),
          }, item.description.length > 0 ? item.description : '该插件未在 package.json 中提供描述。'),
          React.createElement('div', { key: 'actions', className: 'mgr-actions' }, [
            link.length > 0
              ? React.createElement('a', {
                key: 'link',
                className: 'mgr-btn',
                href: link,
                target: '_blank',
                rel: 'noreferrer',
              }, '查看主页')
              : null,
            needsRestart
              ? React.createElement('button', {
                key: 'restart',
                type: 'button',
                className: 'mgr-btn mgr-btn-primary',
                disabled: restart.busy,
                onClick: restartNow,
              }, restart.busy ? '重启中…' : '重启生效')
              : null,
          ]),
          notice !== undefined
            ? React.createElement('div', {
              key: 'notice',
              className: `mgr-note${notice.kind === 'error' ? ' mgr-note-error' : (notice.kind === 'ok' ? ' mgr-note-ok' : '')}`,
            }, notice.text)
            : null,
        ])
      })

      const body = view.status === 'loading'
        ? React.createElement('div', { className: 'mgr-empty' }, '正在读取我的插件…')
        : view.status === 'error'
          ? React.createElement('div', { className: 'mgr-banner mgr-note-error' }, view.message)
          : view.items.length === 0
            ? React.createElement('div', { className: 'mgr-empty' }, '还没有安装任何插件。')
            : React.createElement('div', { className: 'mgr-list' }, cards)

      return React.createElement('div', { className: 'mgr-root' }, [
        React.createElement('div', { key: 'header' }, header),
        React.createElement('div', { key: 'restart' }, restartBar),
        React.createElement('div', { key: 'body' }, body),
      ])
    }

    return {
      name: 'dsh-plugin-manager',
      inject: ['slots'],
      apply(ctx) {
        ensureStyles()
        ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register(
          { name: 'settings.plugins.tab', id: 'manager', order: 5, label: '我的插件' },
          () => React.createElement(ManagerPage, null),
        ))
      },
    }
  },
})

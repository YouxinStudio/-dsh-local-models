window.__ModuleLoader__.load({
  id: 'dsh-local-models',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    const API = '/api/local-models'

    const COPY = {
      nav: '本地模型',
      title: '本地模型',
      intro: '接入手机上或局域网里已经跑着的模型服务，或者导入模型 zip 交给内置引擎运行。',
      endpoints: '本地服务',
      endpointHint: '填 OpenAI 兼容地址（以 /v1 结尾），点「探测并保存」后模型会出现在模型选择器的「本地服务」分组。',
      baseURL: '服务地址',
      name: '显示名（可选）',
      apiKey: 'API Key（可选）',
      context: '上下文',
      probeSave: '探测并保存',
      probing: '探测中…',
      remove: '删除',
      enable: '启用',
      models: '个模型',
      noEndpoints: '还没有接入任何服务。',
      library: '模型库',
      libraryHint: '模型会解压到插件自己的目录（$DSH_HOME/local-models/models）。',
      zipPath: 'zip 的完整路径',
      import: '导入',
      importing: '解压中…',
      run: '运行',
      stop: '停止',
      running: '运行中',
      noModels: '模型库是空的。',
      engine: '内置引擎',
      engineHint: '插件会自动下载本机架构的 llama.cpp（llama-server，约 30MB）。',
      install: '安装引擎',
      installing: '安装中…',
      installed: '已安装',
      missing: '未安装',
      state: '状态',
      port: '端口',
      threads: '线程',
      saveEngine: '保存引擎设置',
      logs: '运行日志',
      app: '手机 App（实验）',
      appHint: 'MNN Chat / Edge Gallery 没有开放 HTTP 接口，只能用屏幕自动化驱动；需要宿主暴露手机工具，速度慢且不稳定。',
      appEnable: '启用 App 驱动',
      error: '出错了',
      saved: '已保存',
    }

    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 18, padding: '4px 0 24px' },
      card: {
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))',
        borderRadius: 12,
        padding: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
      },
      h2: { margin: 0, fontSize: 14, fontWeight: 600 },
      hint: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary, inherit)' },
      row: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
      input: {
        flex: '1 1 160px',
        minWidth: 120,
        padding: '7px 9px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))',
        background: 'var(--dsw-alias-bg-layer-2, transparent)',
        color: 'inherit',
        fontSize: 13,
      },
      button: {
        padding: '7px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))',
        background: 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,.12))',
        color: 'inherit',
        fontSize: 13,
        cursor: 'pointer',
      },
      item: {
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        padding: '8px 10px',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.08))',
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, opacity: 0.7, wordBreak: 'break-all' },
      badge: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, inherit)' },
      log: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11,
        maxHeight: 160,
        overflow: 'auto',
        whiteSpace: 'pre-wrap',
        opacity: 0.75,
      },
      error: { color: 'var(--dsw-alias-state-error-primary, #d9534f)', fontSize: 12 },
      ok: { color: 'var(--dsw-alias-state-success-primary, #3f9c63)', fontSize: 12 },
    }

    async function call(path, body) {
      const response = await fetch(`${API}${path}`, body === undefined
        ? { headers: { accept: 'application/json' } }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
      return data
    }

    function SettingsPage() {
      const [state, setState] = useState(undefined)
      const [busy, setBusy] = useState('')
      const [note, setNote] = useState('')
      const [failure, setFailure] = useState('')
      const [form, setForm] = useState({ baseURL: '', name: '', apiKey: '', contextWindow: '8192' })
      const [zipPath, setZipPath] = useState('')
      const [engineForm, setEngineForm] = useState({ port: '8099', threads: '4', contextSize: '4096' })

      const refresh = useCallback(async () => {
        try {
          const next = await call('/state')
          setState(next)
          setEngineForm(current => ({
            port: String(next.engine.port ?? current.port),
            threads: String(next.engine.threads ?? current.threads),
            contextSize: String(next.engine.contextSize ?? current.contextSize),
          }))
        } catch (error) {
          setFailure(String(error.message ?? error))
        }
      }, [])

      useEffect(() => {
        void refresh()
      }, [refresh])

      const run = useCallback(async (label, action) => {
        setBusy(label)
        setFailure('')
        setNote('')
        try {
          const result = await action()
          if (result !== undefined) setState(result)
          setNote(COPY.saved)
        } catch (error) {
          setFailure(String(error.message ?? error))
        } finally {
          setBusy('')
        }
      }, [])

      const endpoints = state?.endpoints ?? []
      const models = state?.engine?.models ?? []
      const engineState = state?.engine ?? {}

      const header = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('h2', { style: { margin: 0, fontSize: 17 } }, COPY.title),
        h('p', { style: styles.hint }, COPY.intro),
        failure !== '' ? h('div', { style: styles.error }, `${COPY.error}：${failure}`) : null,
        note !== '' && failure === '' ? h('div', { style: styles.ok }, note) : null,
      )

      const endpointCard = h('div', { style: styles.card },
        h('h2', { style: styles.h2 }, COPY.endpoints),
        h('p', { style: styles.hint }, COPY.endpointHint),
        h('div', { style: styles.row },
          h('input', {
            style: styles.input,
            placeholder: 'http://127.0.0.1:8099/v1',
            value: form.baseURL,
            onChange: event => setForm({ ...form, baseURL: event.target.value }),
          }),
          h('input', {
            style: { ...styles.input, flex: '0 1 140px' },
            placeholder: COPY.name,
            value: form.name,
            onChange: event => setForm({ ...form, name: event.target.value }),
          }),
          h('input', {
            style: { ...styles.input, flex: '0 1 140px' },
            placeholder: COPY.apiKey,
            value: form.apiKey,
            onChange: event => setForm({ ...form, apiKey: event.target.value }),
          }),
          h('input', {
            style: { ...styles.input, flex: '0 0 90px' },
            placeholder: COPY.context,
            value: form.contextWindow,
            onChange: event => setForm({ ...form, contextWindow: event.target.value }),
          }),
          h('button', {
            style: styles.button,
            disabled: busy !== '',
            onClick: () => run('probe', async () => {
              const next = await call('/endpoint', {
                baseURL: form.baseURL,
                name: form.name,
                apiKey: form.apiKey,
                contextWindow: Number(form.contextWindow),
              })
              if (next.probeError) setFailure(`已保存，但探测失败：${next.probeError}`)
              return next
            }),
          }, busy === 'probe' ? COPY.probing : COPY.probeSave),
        ),
        endpoints.length === 0
          ? h('p', { style: styles.hint }, COPY.noEndpoints)
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            ...endpoints.map(endpoint => h('div', { key: endpoint.id, style: styles.item },
              h('div', { style: styles.row },
                h('strong', { style: { fontSize: 13 } }, endpoint.name),
                h('span', { style: styles.badge }, `${endpoint.models.length} ${COPY.models}`),
                h('span', { style: styles.badge }, endpoint.enabled ? COPY.enable : '已停用'),
              ),
              h('div', { style: styles.mono }, `${endpoint.baseURL}${endpoint.hasKey ? ' · 带 Key' : ''}`),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                h('span', { style: styles.mono }, endpoint.models.slice(0, 6).join(' , ') || '—'),
                h('button', {
                  style: styles.button,
                  onClick: () => run(`toggle-${endpoint.id}`, () => call('/endpoint/toggle', { id: endpoint.id, enabled: !endpoint.enabled })),
                }, COPY.enable),
                h('button', {
                  style: styles.button,
                  onClick: () => run(`delete-${endpoint.id}`, () => call('/endpoint/delete', { id: endpoint.id })),
                }, COPY.remove),
              ),
            )),
          ),
      )

      const libraryCard = h('div', { style: styles.card },
        h('h2', { style: styles.h2 }, COPY.library),
        h('p', { style: styles.hint }, COPY.libraryHint),
        h('div', { style: styles.row },
          h('input', {
            style: styles.input,
            placeholder: '/sdcard/Download/model.zip',
            value: zipPath,
            onChange: event => setZipPath(event.target.value),
          }),
          h('button', {
            style: styles.button,
            disabled: busy !== '' || zipPath.trim() === '',
            onClick: () => run('import', async () => {
              const next = await call('/import', { zipPath: zipPath.trim() })
              if (next.imported?.warnings?.length > 0) setFailure(next.imported.warnings.join('；'))
              return next
            }),
          }, busy === 'import' ? COPY.importing : COPY.import),
        ),
        models.length === 0
          ? h('p', { style: styles.hint }, COPY.noModels)
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            ...models.map(model => h('div', { key: model.id, style: styles.item },
              h('div', { style: styles.row },
                h('strong', { style: { fontSize: 13 } }, model.name),
                h('span', { style: styles.badge }, model.size),
                engineState.model === model.id && engineState.state === 'running'
                  ? h('span', { style: styles.ok }, COPY.running)
                  : null,
              ),
              h('div', { style: styles.mono }, model.id),
              h('div', { style: styles.row },
                h('button', {
                  style: styles.button,
                  disabled: busy !== '',
                  onClick: () => run(`run-${model.id}`, () => call('/engine/start', { modelId: model.id })),
                }, busy === `run-${model.id}` ? '…' : COPY.run),
                h('button', {
                  style: styles.button,
                  onClick: () => run('stop', () => call('/engine/stop', {})),
                }, COPY.stop),
              ),
            )),
          ),
      )

      const engineCard = h('div', { style: styles.card },
        h('h2', { style: styles.h2 }, COPY.engine),
        h('p', { style: styles.hint }, COPY.engineHint),
        h('div', { style: styles.row },
          h('span', { style: engineState.installed ? styles.ok : styles.error },
            engineState.installed ? COPY.installed : COPY.missing),
          h('span', { style: styles.badge }, `${COPY.state}：${engineState.state ?? 'idle'}`),
          engineState.baseURL ? h('span', { style: styles.mono }, engineState.baseURL) : null,
          h('button', {
            style: styles.button,
            disabled: busy !== '',
            onClick: () => run('install', () => call('/engine/install', {})),
          }, busy === 'install' ? COPY.installing : COPY.install),
        ),
        h('div', { style: styles.row },
          h('input', {
            style: { ...styles.input, flex: '0 0 80px' },
            value: engineForm.port,
            onChange: event => setEngineForm({ ...engineForm, port: event.target.value }),
          }),
          h('input', {
            style: { ...styles.input, flex: '0 0 80px' },
            value: engineForm.threads,
            onChange: event => setEngineForm({ ...engineForm, threads: event.target.value }),
          }),
          h('input', {
            style: { ...styles.input, flex: '0 0 110px' },
            value: engineForm.contextSize,
            onChange: event => setEngineForm({ ...engineForm, contextSize: event.target.value }),
          }),
          h('button', {
            style: styles.button,
            onClick: () => run('engine', () => call('/engine/settings', {
              port: Number(engineForm.port),
              threads: Number(engineForm.threads),
              contextSize: Number(engineForm.contextSize),
            })),
          }, COPY.saveEngine),
        ),
        (engineState.logs ?? []).length === 0
          ? null
          : h('div', { style: styles.log }, (engineState.logs ?? []).join('\n')),
      )

      const appCard = h('div', { style: styles.card },
        h('h2', { style: styles.h2 }, COPY.app),
        h('p', { style: styles.hint }, COPY.appHint),
        h('div', { style: styles.row },
          h('button', {
            style: styles.button,
            onClick: () => run('app', () => call('/app', { enabled: !(state?.app?.enabled === true) })),
          }, `${COPY.appEnable}：${state?.app?.enabled === true ? '开' : '关'}`),
          h('span', { style: state?.app?.available ? styles.ok : styles.badge },
            state?.app?.available ? '手机工具可用' : '手机工具不可用'),
        ),
      )

      return h('div', { style: styles.wrap }, header, endpointCard, libraryCard, engineCard, appCard)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'local-models',
          order: 46,
          label: () => COPY.nav,
        }, props => h(SettingsPage, props)))
      },
    }
  },
})

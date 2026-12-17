/* Страница настроек @local/dsh-hilow-connector в Plugins → строка hilow-connector. */
window.__ModuleLoader__.load({
  id: '@local/dsh-hilow-connector',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;
    const API = 'http://127.0.0.1:17890/api/hilow-connector';
    const LABELS = {
      ru: {
        title: 'HiLow Connector',
        session: 'Сессия',
        gate: 'Gate',
        auto: 'Авто (текущая открытая сессия)',
        current: 'Текущая сессия',
        gateReadOnly: 'read_only — только чтение',
        gateAuto: 'auto — запись по поручению или подтверждению',
        gateFull: 'full — полный доступ',
        save: 'Сохранить',
        saving: 'Сохранение…',
        saved: 'Настройки сохранены',
        loading: 'Загрузка…',
        noSessions: 'Живых сессий пока нет',
        file: 'Файл настроек',
        hilowUrl: 'Адрес HiLow (URL MCP)',
        importantOnly: 'Только важные события (служебные копить и доставлять с важным)',
        hint: 'Сессия «Авто» берётся из последней открытой сессии DSH. Gate применяется коннектором при следующем чтении настроек. Смена адреса HiLow требует перезапуска коннектора и MCP-прокси.'
      },
      en: {
        title: 'HiLow Connector',
        session: 'Session',
        gate: 'Gate',
        auto: 'Auto (current open session)',
        current: 'Current session',
        gateReadOnly: 'read_only — read only',
        gateAuto: 'auto — write by instruction or approval',
        gateFull: 'full — full access',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Settings saved',
        loading: 'Loading…',
        noSessions: 'No live sessions yet',
        file: 'Settings file',
        hilowUrl: 'HiLow URL (MCP)',
        importantOnly: 'Important events only (buffer service events and deliver with an important one)',
        hint: 'Auto session is taken from the last open DSH session. Gate is applied by the connector on its next settings read. Changing the HiLow URL requires restarting the connector and MCP proxy.'
      }
    };

    function Page(props) {
      const t = props.t || ((key) => key);
      const [data, setData] = useState(null);
      const [sessionId, setSessionId] = useState('auto');
      const [gate, setGate] = useState('read_only');
      const [hilowUrl, setHilowUrl] = useState('https://hilow24.ru/mcp');
      const [importantOnly, setImportantOnly] = useState(true);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [saved, setSaved] = useState(false);

      const load = async () => {
        setError('');
        try {
          const response = await fetch(`${API}/state`, { cache: 'no-store' });
          const body = await response.json();
          if (!response.ok) throw new Error(body.error || String(response.status));
          setData(body);
          setSessionId(body.settings?.sessionId || 'auto');
          setGate(body.settings?.gate || 'read_only');
          setHilowUrl(body.settings?.hilowUrl || 'https://hilow24.ru/mcp');
          setImportantOnly(body.settings?.importantOnly !== false);
        } catch (err) {
          setError(String(err.message || err));
        }
      };

      useEffect(() => { load(); }, []);

      const save = async () => {
        setBusy(true);
        setError('');
        setSaved(false);
        try {
          const response = await fetch(`${API}/settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, gate, hilowUrl, importantOnly })
          });
          const body = await response.json();
          if (!response.ok) throw new Error(body.error || String(response.status));
          setData(body);
          setSaved(true);
        } catch (err) {
          setError(String(err.message || err));
        } finally {
          setBusy(false);
        }
      };

      if (!data) {
        return h('div', { style: { padding: 16 } }, error || t('loading'));
      }
      const sessions = [...new Set([...(data.sessions || []), ...(data.currentSession ? [data.currentSession] : [])])];
      return h('div', { style: { maxWidth: 720, padding: '4px 0 20px' } },
        h('div', { style: { fontSize: 13, opacity: 0.75, marginBottom: 14 } }, t('hint')),
        h('label', { style: { display: 'block', marginBottom: 12 } },
          h('div', { style: { marginBottom: 5, fontWeight: 600 } }, t('session')),
          h('select', {
            value: sessionId,
            onChange: (event) => { setSessionId(event.target.value); setSaved(false); },
            style: { width: '100%', padding: '7px 8px' }
          },
            h('option', { value: 'auto' }, t('auto')),
            sessions.map((id) => h('option', { key: id, value: id }, id))
          )
        ),
        data.currentSession
          ? h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 12 } }, `${t('current')}: ${data.currentSession}`)
          : null,
        h('label', { style: { display: 'block', marginBottom: 12 } },
          h('div', { style: { marginBottom: 5, fontWeight: 600 } }, t('gate')),
          h('select', {
            value: gate,
            onChange: (event) => { setGate(event.target.value); setSaved(false); },
            style: { width: '100%', padding: '7px 8px' }
          },
            h('option', { value: 'read_only' }, t('gateReadOnly')),
            h('option', { value: 'auto' }, t('gateAuto')),
            h('option', { value: 'full' }, t('gateFull'))
          )
        ),
        h('label', { style: { display: 'block', marginBottom: 12 } },
          h('div', { style: { marginBottom: 5, fontWeight: 600 } }, t('hilowUrl')),
          h('input', {
            type: 'url',
            value: hilowUrl,
            onChange: (event) => { setHilowUrl(event.target.value); setSaved(false); },
            style: { width: '100%', padding: '7px 8px' }
          })
        ),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 } },
          h('input', {
            type: 'checkbox',
            checked: importantOnly,
            onChange: (event) => { setImportantOnly(event.target.checked); setSaved(false); }
          }),
          h('span', null, t('importantOnly'))
        ),
        data.settingsFile
          ? h('div', { style: { fontSize: 12, opacity: 0.65, marginBottom: 12, wordBreak: 'break-all' } }, `${t('file')}: ${data.settingsFile}`)
          : null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('button', { type: 'button', onClick: save, disabled: busy }, busy ? t('saving') : t('save')),
          saved ? h('span', { role: 'status' }, t('saved')) : null
        ),
        error ? h('div', { role: 'alert', style: { marginTop: 10 } }, error) : null
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dictionaries = [
          ['ru', LABELS.ru],
          ['en', LABELS.en]
        ];
        const disposers = dictionaries.map(([lang, dict]) => {
          try { return ctx.locale.register('hilowConnector', lang, dict); } catch { return () => {}; }
        });
        const t = ctx.locale.bind('hilowConnector');
        const cleanup = () => disposers.forEach((dispose) => { try { dispose(); } catch { /* ignore */ } });
        if (typeof ctx.effect === 'function') ctx.effect(() => cleanup);
        else if (typeof ctx.on === 'function') ctx.on('dispose', cleanup);
        const PageWithT = (props) => h(Page, { ...props, t });
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: '@local/dsh-hilow-connector#hilow-connector'
        }, PageWithT));
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: '@local/dsh-hilow-connector'
        }, PageWithT));
      }
    };
  }
});

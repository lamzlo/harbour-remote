window.__ModuleLoader__.load({
  id: 'dsh-harbour-remote',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const id = 'harbour-remote';
    const en = { title: 'Harbour', intro: 'Open your Harness sessions from another device.', enable: 'Enable Harbour', workspace: 'Workspace', read: 'View only', control: 'Send and manage sessions', label: 'Device name', defaultName: 'My device', create: 'Create connection link', share: 'Open this link on your other device. Anyone with the link can use it for 7 days. Keep it private.', copy: 'Copy link', copied: 'Link copied', open: 'Open in this browser', devices: 'Devices', revoke: 'Revoke', refresh: 'Refresh', empty: 'Create a workspace in Harness first.', loading: 'Loading…', failure: 'Harbour could not complete the action. Refresh and try again.', auth: 'Open this panel in your signed-in Harness browser session.', confirm: 'This device can create sessions, send messages, and stop a running session. Continue?', until: 'Until' };
    const ru = { title: 'Harbour', intro: 'Открывайте свои сессии Harness с другого устройства.', enable: 'Включить Harbour', workspace: 'Рабочая область', read: 'Только просмотр', control: 'Управление сессиями', label: 'Имя устройства', defaultName: 'Моё устройство', create: 'Создать ссылку', share: 'Откройте ссылку на другом устройстве. Она действует 7 дней. Любой, у кого есть ссылка, получит выбранный доступ.', copy: 'Скопировать ссылку', copied: 'Ссылка скопирована', open: 'Открыть здесь', devices: 'Устройства', revoke: 'Отозвать', refresh: 'Обновить', empty: 'Сначала создайте рабочую область в Harness.', loading: 'Загрузка…', failure: 'Не удалось выполнить действие. Обновите панель и попробуйте снова.', auth: 'Откройте панель в браузере, где вы вошли в Harness.', confirm: 'Устройство сможет создавать сессии, отправлять сообщения и останавливать выполнение. Продолжить?', until: 'До' };
    const zh = { title: 'Harbour', intro: '在其他设备上打开 Harness 会话。', enable: '启用 Harbour', workspace: '工作区', read: '仅查看', control: '管理会话', label: '设备名称', defaultName: '我的设备', create: '创建连接链接', share: '在另一台设备上打开链接。链接有效期为 7 天，请妥善保管。', copy: '复制链接', copied: '链接已复制', open: '在此浏览器打开', devices: '设备', revoke: '撤销', refresh: '刷新', empty: '请先在 Harness 中创建工作区。', loading: '加载中…', failure: '操作失败，请刷新后重试。', auth: '请在已登录 Harness 的浏览器中打开面板。', confirm: '此设备可创建会话、发送消息并停止运行中的会话。继续？', until: '有效期至' };
    Object.assign(en, { httpsRequired: 'Open Harness using its HTTPS address to connect another device.', localOnly: 'This address works on this device. Open Harness over HTTPS to connect another device.', reuse: 'To reconnect after refreshing, open the original private link again.', grantFailed: 'The link may have been created. Refresh the device list and revoke any unused access before trying again.' });
    Object.assign(ru, { httpsRequired: 'Чтобы подключить другое устройство, откройте Harness по HTTPS.', localOnly: 'Этот адрес работает здесь. Чтобы подключить другое устройство, откройте Harness по HTTPS.', reuse: 'После перезагрузки вкладки снова откройте исходную ссылку.', grantFailed: 'Ссылка могла быть создана. Обновите список устройств и отзовите неиспользованный доступ, прежде чем создавать новую.' });
    Object.assign(zh, { httpsRequired: '请通过 HTTPS 打开 Harness 以连接其他设备。', localOnly: '当前地址仅供本机使用。请通过 HTTPS 打开 Harness 以连接其他设备。', reuse: '刷新后，请重新打开原始的私密链接。', grantFailed: '链接可能已创建。请刷新设备列表并撤销未使用的访问权限后重试。' });
    en.invitation = 'Open this private link within one hour. You can then bookmark Harbour in that browser.';
    ru.invitation = 'Откройте личную ссылку в течение часа. Затем сохраните Harbour в закладках этого браузера.';
    zh.invitation = '请在一小时内打开此私密链接，之后可将 Harbour 加入当前浏览器的书签。';
    Object.assign(en, { createDesktop: 'Create Desktop invitation', desktopInvitation: 'In Harness Desktop, open Harbour → Connect server and paste this private invitation within one hour.', installer: 'Desktop installation link', installerHint: 'Paste this address in Desktop → Plugins → Add plugin.' });
    Object.assign(ru, { createDesktop: 'Создать приглашение для Desktop', desktopInvitation: 'Вставьте это приглашение в Harbour → Подключить сервер в Harness Desktop. Оно действует один час.', installer: 'Ссылка установки для Desktop', installerHint: 'Вставьте адрес в Harness Desktop → Плагины → Добавить плагин.' });
    Object.assign(zh, { createDesktop: '创建 Desktop 邀请', desktopInvitation: '请在一小时内将此私密链接粘贴到 Harness Desktop 的 Harbour → 连接服务器。', installer: 'Desktop 安装链接', installerHint: '请将地址粘贴到 Desktop → 插件 → 添加插件。' });
    function Icon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, 'aria-hidden': true }, h('path', { d: 'M12 7v14m-5-9h10m-14 4a9 5 0 0 0 18 0M3 16v-3m18 3v-3' }), h('circle', { cx: 12, cy: 4, r: 3 }));
    }
    const styles = `.harbour-native{height:100%;overflow:auto;padding:calc(var(--dsh-frame-top-clearance, 48px) + 16px) clamp(16px,5vw,48px) 32px;box-sizing:border-box}.harbour-native>div{max-width:580px;margin:auto}.harbour-native p{margin:12px 0}.harbour-native form,.harbour-native label{display:grid;gap:8px}.harbour-native form{gap:16px;margin:20px 0}.harbour-native input,.harbour-native select,.harbour-native button,.harbour-native a{font:inherit;color:inherit;background:transparent}.harbour-native input,.harbour-native select,.harbour-native button{padding:8px;border:1px solid var(--dsw-alias-border-base,currentColor);border-radius:8px}.harbour-native input{min-width:0;width:100%;box-sizing:border-box}.harbour-native button{width:fit-content;cursor:pointer}.harbour-native button:disabled{opacity:.55;cursor:default}.harbour-native select option{background:Canvas;color:CanvasText}.harbour-native ul{padding:0;list-style:none}.harbour-native li{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:8px 0;overflow-wrap:anywhere}.harbour-native-actions{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin:12px 0}`;
    function Panel({ translate, subscribe }) {
      const [, redraw] = React.useReducer(n => n + 1, 0);
      React.useEffect(() => subscribe(redraw), [subscribe]);
      const t = translate;
      const canShare = location.protocol === 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
      const [state, setState] = React.useState();
      const [workspace, setWorkspace] = React.useState('');
      const [name, setName] = React.useState('');
      const [scope, setScope] = React.useState('read');
      const [link, setLink] = React.useState('');
      const [grantId, setGrantId] = React.useState('');
      const [linkKind, setLinkKind] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const installerInput = React.useRef(null);
      const inviteInput = React.useRef(null);
      const [pending, setPending] = React.useState(true);
      const request = React.useRef(null);
      async function run(body) {
        if (request.current) return;
        const controller = new AbortController();
        request.current = controller;
        setPending(true);
        setNotice('');
        try {
          const response = await fetch('/api/harbour-setup', {
            method: body ? 'POST' : 'GET', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'strict-origin',
            headers: { 'X-Harbour-Setup': '1', ...(body && { 'Content-Type': 'application/json' }) },
            body: body ? JSON.stringify(body) : undefined, signal: controller.signal,
          });
          const result = await response.json();
          if (result.error === 'secure_origin_required') { setNotice('httpsRequired'); return; }
          if (result.error === 'session_required') { setNotice('auth'); return; }
          if (!response.ok) throw new Error('setup');
          if (body?.action === 'grant') {
            setLinkKind('grant');
            setLink(`${location.origin}/harbour/#pair=${result.token}`);
            setGrantId(result.id);
            setState(prev => ({ ...prev, devices: result.devices }));
          } else if (body?.action === 'invite' || body?.action === 'desktop-invite') {
            const desktop = body.action === 'desktop-invite';
            const format = desktop ? /^hdi1_[A-Za-z0-9_-]{43}$/ : /^hbi1_[A-Za-z0-9_-]{43}$/;
            if (!format.test(result.invite)) throw new Error('invalid invitation');
            setLinkKind(desktop ? 'desktop' : 'browser');
            setGrantId('');
            setLink(`${location.origin}/harbour/#${desktop ? 'desktop' : 'invite'}=${result.invite}`);
          } else {
            setState(result);
            if (body?.action === 'revoke' && body.id === grantId) { setLink(''); setGrantId(''); }
            setWorkspace(previous => result.workspaces?.some(item => item.id === previous) ? previous : (result.workspaces?.length === 1 ? result.workspaces[0].id : ''));
          }
        } catch {
          if (!controller.signal.aborted) setNotice(body?.action === 'grant' ? 'grantFailed' : 'failure');
        } finally {
          if (request.current === controller) { request.current = null; setPending(false); }
        }
      }
      React.useEffect(() => {
        void run();
        return () => { const active = request.current; request.current = null; active?.abort(); };
      }, []);
      async function copy(value, input) {
        try {
          await navigator.clipboard.writeText(value);
          setNotice('copied');
        } catch {
          input.current?.focus();
          input.current?.select();
        }
      }
      const invitations = canShare && state?.invitations;
      const installLink = canShare && typeof state?.installPath === 'string' &&
        /^\/harbour\/download\/dsh-harbour-remote-[\d.]+\.tgz$/.test(state.installPath) ? location.origin + state.installPath : '';
      function createLink(action) {
        if (!workspace || pending) return;
        const workspaceName = state.workspaces.find(item => item.id === workspace)?.name || workspace;
        if (scope === 'control' && !window.confirm(`${t('workspace')} — ${workspaceName}\n${t('confirm')}`)) return;
        void run({ action, workspace, scope, label: name.trim() || t('defaultName') });
      }
      return h('section', { className: 'harbour-native', 'aria-label': t('title') }, h('style', null, styles), h('div', null,
        h('h1', null, t('title')),
        h('p', null, t('intro')),
        pending && !state ? h('p', { role: 'status' }, t('loading')) : null,
        state?.ready === false ? h('button', { disabled: pending, onClick: () => void run({ action: 'enable' }) }, t('enable')) : null,
        state?.ready ? h(React.Fragment, null,
          installLink ? h('section', null,
            h('label', null, t('installer'), h('input', { ref: installerInput, readOnly: true, value: installLink })),
            h('div', { className: 'harbour-native-actions' }, h('button', { onClick: () => void copy(installLink, installerInput) }, t('copy')), h('span', null, t('installerHint')))) : null,
          state.workspaces.length ? h('form', { onSubmit: event => {
            event.preventDefault();
            createLink(invitations ? 'invite' : 'grant');
          } },
          h('label', null, t('workspace'), h('select', { value: workspace, onChange: e => setWorkspace(e.target.value) },
            h('option', { value: '', disabled: true }, '—'),
            state.workspaces.map(item => h('option', { key: item.id, value: item.id }, item.name || item.id)))),
          h('label', null, t('label'), h('input', { value: name, maxLength: 80, placeholder: t('defaultName'), onChange: e => setName(e.target.value) })),
          h('select', { 'aria-label': `${t('read')} / ${t('control')}`, value: scope, onChange: e => setScope(e.target.value) }, h('option', { value: 'read' }, t('read')), h('option', { value: 'control' }, t('control'))),
          h('div', { className: 'harbour-native-actions' },
            invitations ? h('button', { type: 'button', disabled: pending || !workspace, onClick: () => createLink('desktop-invite') }, t('createDesktop')) : null,
            h('button', { type: 'submit', disabled: pending || !workspace }, t('create')))) : h('p', null, t('empty')),
          link ? h('div', null,
            h('label', null, t(linkKind === 'desktop' ? 'desktopInvitation' : linkKind === 'browser' ? 'invitation' : (canShare ? 'share' : 'localOnly')), h('input', { ref: inviteInput, readOnly: true, value: link })),
            linkKind === 'grant' ? h('p', null, t('reuse')) : null,
            h('div', { className: 'harbour-native-actions' },
              h('button', { onClick: () => void copy(link, inviteInput) }, t('copy')),
              linkKind !== 'desktop' ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, t('open')) : null)) : null,
          state.devices.length ? h(React.Fragment, null, h('h2', null, t('devices')), h('ul', null, state.devices.map(device => {
            const names = device.workspaces.map(workspaceId => state.workspaces.find(item => item.id === workspaceId)?.name || workspaceId);
            return h('li', { key: device.id },
              h('span', null, `${device.label} · ${names.join(', ')} · ${t(device.scope)} · ${t('until')} ${new Date(device.expiresAt).toLocaleDateString()}`),
              h('button', { disabled: pending, 'aria-label': `${t('revoke')} ${device.label}`, onClick: () => void run({ action: 'revoke', id: device.id }) }, t('revoke')));
          }))) : null) : null,
        notice ? h('p', { role: 'status' }, t(notice)) : null,
        h('button', { disabled: pending, onClick: () => void run() }, t('refresh'))));
    }
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(id, { en, ru, zh }), 'Harbour locale');
        const translate = ctx.locale.bind(id);
        const subscribe = listener => ctx.locale.subscribe(listener);
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id }, () => h(Panel, { translate, subscribe })));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id, order: 8, label: () => translate('title') }, Icon));
      },
    };
  },
});

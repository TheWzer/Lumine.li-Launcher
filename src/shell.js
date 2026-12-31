'use strict';

const el = id => document.getElementById(id);
const invoke = (name, args = {}) => window.__TAURI__.core.invoke(name, args);
const listen = (name, callback) => window.__TAURI__.event.listen(name, callback);
const defaults = () => ({ram: 6, opacity: 46, blur: 26, accent: 'lumine', check_updates: true, launches: {}, optional_selections: {}});
let saved = defaults(), draft = defaults(), servers = [], selected = 0, running = false;
let viewer = null, autoScroll = true;
let statuses = new Map(), refreshingStatus = false;
let launcherUpdate = null;
const serverKey = server => String(server?.server_key ?? server?.id ?? '');

function renderLauncherUpdate(result) {
    launcherUpdate = result;
    const message = el('launcher-update-message');
    const chip = el('launcher-update-chip');
    const button = el('check-btn');
    const dot = document.createElement('span'); dot.className = 'dot';
    if (result.updateAvailable && result.downloadUrl) {
        const version = result.latestVersion || 'новая версия';
        message.textContent = `Доступно обновление ${version} (${result.artifact || 'установщик'}).`;
        chip.replaceChildren(dot, 'доступно');
        button.textContent = 'Скачать';
    } else {
        message.textContent = `Установлена последняя версия ${result.currentVersion || 'лаунчера'}.`;
        chip.replaceChildren(dot, 'актуально');
        button.textContent = 'Проверить';
    }
    for (const id of ['launcher-version', 'launcher-version-about']) {
        if (el(id)) el(id).textContent = result.currentVersion || '4.1.5';
    }
    el('brand-title').textContent = `Lumine.li - ${result.currentVersion || '4.1.5'}`;
}
async function checkLauncherUpdate({autoInstall = false} = {}) {
    const button = el('check-btn');
    const message = el('launcher-update-message');
    if (button) { button.disabled = true; button.textContent = 'Проверяю…'; }
    if (message) message.textContent = 'Проверяю наличие новой версии…';
    try {
        const result = await invoke('check_launcher_update');
        renderLauncherUpdate(result);
        if (result.updateAvailable && autoInstall) {
            if (message) message.textContent = `Устанавливаю обновление ${result.latestVersion}…`;
            if (button) { button.disabled = true; button.textContent = 'Обновляю…'; }
            const installed = await invoke('install_launcher_update');
            if (!installed && message) message.textContent = 'Обновление уже не требуется.';
        }
    } catch (error) {
        launcherUpdate = null;
        if (message) message.textContent = 'Проверка обновлений сейчас недоступна.';
        if (button) button.textContent = 'Проверить снова';
        console.warn('Проверка обновлений лаунчера не удалась', error);
    } finally {
        if (button) button.disabled = false;
    }
}

function changePanel(name) {
    document.querySelectorAll('.screen').forEach(screen => screen.classList.toggle('active', screen.id === 'screen-' + name));
    if (name === 'account') {
        initViewer();
        if (account) loadProfileTextures(account);
    }
}
function tab(name) {
    document.querySelectorAll('[data-tab]').forEach(button => button.classList.toggle('active', button.dataset.tab === name));
    document.querySelectorAll('.tab-panel').forEach(panel => panel.classList.toggle('active', panel.id === 'tab-' + name));
}
function appearance() {
    const root = document.documentElement.style;
    const alpha = Math.min(.98, .35 + .8 * draft.opacity / 100);
    root.setProperty('--panel-a1', alpha);
    root.setProperty('--panel-a2', Math.min(.98, .25 + .8 * draft.opacity / 100));
    root.setProperty('--panel-blur', draft.blur + 'px');
    const colors = {lumine:['#4FD6EE','#7BE6F7'], ice:['#A9D4EC','#D9F0FA'], graphite:['#9FAAB5','#C9D3DB']};
    const [a,b] = colors[draft.accent] || colors.lumine;
    root.setProperty('--accent', a); root.setProperty('--accent-2', b);
    document.querySelectorAll('[data-accent]').forEach(button => button.classList.toggle('active', button.dataset.accent === draft.accent));
    for (const [id,key,unit] of [['ram-range','ram','ГБ'],['panel-opacity','opacity','%'],['panel-blur','blur','px']]) {
        const input = el(id), value = draft[key];
        input.value = value;
        input.style.setProperty('--p', 100 * (value - input.min) / (input.max - input.min) + '%');
        el(id === 'ram-range' ? 'ram-value' : id + '-value').replaceChildren(String(value), Object.assign(document.createElement('small'), {textContent:' ' + unit}));
    }
}
function selectServer(index) {
    if (!servers[index]) return;
    selected = index;
    const server = servers[index];
    localStorage.setItem('selected-server', serverKey(server));
    el('hero-name').textContent = server.name || 'Сервер';
    el('hero-desc').textContent = server.description || '';
    el('server-version').textContent = server.game_version || '—';
    el('load-server').textContent = server.name || 'Сервер';
    document.querySelectorAll('.server').forEach((card,i) => {
        card.classList.toggle('sel', i === index);
        card.setAttribute('aria-pressed', String(i === index));
    });
    renderStatus();
}
function serverAddress(server) {
    const host = server.status?.ip || server.ip;
    const port = server.status?.port || server.port;
    if (!host || /(^|\.)example\.com$/i.test(host)) return null;
    return port ? host + ':' + port : host;
}
function renderStatus() {
    document.querySelectorAll('.server-online').forEach((node, index) => {
        const status = statuses.get(serverKey(servers[index]));
        node.textContent = status?.online ? String(status.players ?? '—') : status ? 'OFF' : '—';
        node.classList.toggle('off', !!status && !status.online);
    });
    const status = statuses.get(serverKey(servers[selected]));
    const chip = document.querySelector('.status-chip');
    chip.replaceChildren();
    const dot = document.createElement('span'); dot.className = 'dot';
    dot.classList.toggle('off', !status?.online);
    chip.append(dot, status ? (status.online ? 'сервер онлайн' : 'сервер офлайн') : 'нет данных');
    el('status-online').textContent = status?.online ? String(status.players ?? '—') : '—';
    const percent = status?.online && status.max_players && status.players != null
        ? Math.min(100, Math.round(100 * status.players / status.max_players)) : null;
    el('server-capacity-value').textContent = percent === null ? '—' : percent + '%';
    el('server-capacity-fill').style.width = (percent || 0) + '%';
    el('server-ping').textContent = status?.online ? status.elapsed_ms + ' мс' : '—';
    el('server-ping').title = 'Время ответа сервиса статуса';
    const knownStatuses = [...statuses.values()];
    el('total-online').textContent = knownStatuses.length
        ? String(knownStatuses.reduce((total, item) => total + (item.online ? Number(item.players || 0) : 0), 0))
        : '—';
}
async function refreshStatuses() {
    if (refreshingStatus) return;
    refreshingStatus = true;
    try {
        await Promise.all(servers.map(async server => {
            const address = serverAddress(server);
            if (!address) return;
            try {
                const status = await invoke('fetch_server_status', {address});
                statuses.set(serverKey(server), status);
            } catch (error) {
                statuses.delete(serverKey(server)); console.warn('Статус сервера недоступен', error);
            }
        }));
        renderStatus();
    } finally { refreshingStatus = false; }
}
function renderServers() {
    const list = el('servers-list'); list.replaceChildren();
    servers.forEach((server,index) => {
        const card = document.createElement('button'); card.className = 'server';
        const icon = document.createElement('span'); icon.className = 'server-icon';
        icon.innerHTML = '<svg class="ico"><use href="#i-cube"/></svg>';
        if (server.icon) {
            const image = document.createElement('img'); image.className = 'server-icon-image'; image.alt = '';
            image.hidden = true;
            image.onerror = () => image.remove();
            image.src = server.icon; icon.append(image);
            image.onload = () => { image.hidden = false; icon.querySelector('svg')?.remove(); };
        }
        const text = document.createElement('span'); text.className = 'server-text';
        const name = document.createElement('b'); name.textContent = server.name || 'Сервер';
        const desc = document.createElement('span'); desc.className = 'server-desc'; desc.textContent = server.description || '';
        text.append(name,desc);
        const online = document.createElement('span'); online.className = 'server-online'; online.textContent = '—';
        card.append(icon,text,online); card.addEventListener('click', () => selectServer(index)); list.append(card);
    });
    const profileCount = new Set(servers.map(server => server.profile_slug || `server:${server.id}`));
    el('total-servers').textContent = String(profileCount.size);
    const preferred = servers.findIndex(s => serverKey(s) === localStorage.getItem('selected-server'));
    selectServer(preferred >= 0 ? preferred : Math.max(0,servers.findIndex(s => s.is_default)));
    el('play-btn').disabled = !servers.length || running;
    renderStatus();
}
function plainText(value) {
    const doc = new DOMParser().parseFromString(String(value || ''), 'text/html');
    doc.querySelectorAll('script,style').forEach(node => node.remove());
    return doc.body.textContent || '';
}
function renderNews(news) {
    const list = el('news-list'); list.replaceChildren();
    if (!news.length) { list.textContent = 'Новостей пока нет.'; return; }
    for (const item of news) {
        const row = document.createElement('details'); row.className = 'news-item';
        const title = document.createElement('summary'); title.textContent = plainText(item.title) || 'Новость';
        const body = document.createElement('p'); body.textContent = plainText(item.content);
        row.append(title,body); list.append(row);
    }
}
function configureLaunch() {
    const server = servers[selected]; if (!server) return;
    const p = saved.launches?.[server.id] || {};
    el('profile-executable').value = p.executable || '';
    el('profile-directory').value = p.directory || '';
    el('profile-args').value = (p.args || []).join('\n');
    el('profile-error').textContent = ''; el('profile-dialog').showModal();
}
function optionalEntries(server) {
    return Array.isArray(server?.updateOptional) ? server.updateOptional : [];
}
function optionalKey(server) { return server.profile_slug || String(server.id); }
function isOptionalSelected(server, entry) {
    const savedValue=saved.optional_selections?.[optionalKey(server)]?.[String(entry.name||'Дополнительные файлы')];
    return savedValue ?? (entry.mark === true);
}
function openOptionalFiles() {
    const server=servers[selected], entries=optionalEntries(server), list=el('optional-files-list');
    list.replaceChildren();
    el('optional-files-error').textContent='';
    el('optional-files-empty').hidden=entries.length>0;
    for (const entry of entries) {
        const name=String(entry.name||'Дополнительные файлы');
        const label=document.createElement('label'); label.className='optional-file-row';
        const checkbox=document.createElement('input'); checkbox.type='checkbox'; checkbox.checked=isOptionalSelected(server,entry); checkbox.dataset.optionalName=name;
        const copy=document.createElement('span'); copy.className='optional-file-copy';
        const title=document.createElement('b'); title.textContent=name;
        const info=document.createElement('small'); info.textContent=entry.info||'';
        copy.append(title,info); label.append(checkbox,copy); list.append(label);
    }
    el('optional-files-dialog').showModal();
}
el('profile-optionals-btn').onclick=openOptionalFiles;
el('optional-files-cancel').onclick=()=>el('optional-files-dialog').close();
el('optional-files-save').onclick=async()=>{
    const server=servers[selected]; if(!server)return;
    const key=optionalKey(server), selection={...(saved.optional_selections?.[key]||{})};
    el('optional-files-list').querySelectorAll('input[data-optional-name]').forEach(input=>{selection[input.dataset.optionalName]=input.checked;});
    const next={...saved,optional_selections:{...saved.optional_selections,[key]:selection}};
    try {await invoke('save_preferences',{preferences:next});saved=next;el('optional-files-dialog').close();}
    catch(error){el('optional-files-error').textContent=String(error);}
};
function selectedOptionalNames(server) { return optionalEntries(server).filter(entry=>isOptionalSelected(server,entry)).map(entry=>String(entry.name||'Дополнительные файлы')); }
function clearGameConsole() {
    el('loading-console-output').replaceChildren();
}
function appendGameConsole(raw) {
    const output = el('loading-console-output');
    const clean = String(raw ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
    for (const text of clean.split('\n')) {
        if (!text) continue;
        const row = document.createElement('div');
        row.className = 'console-line';
        const match = text.match(/^\[([^\]]+)\]\s+\[([^\]]+?)\/(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\](?:\s+\[([^\]]+)\])?:?\s*(.*)$/i);
        let level = match ? match[3].toLowerCase() : 'output';
        if (level === 'warning') level = 'warn';
        if (!match && /\b(fatal|panic|exception|error|failed)\b/i.test(text)) level = 'error';
        else if (!match && /\b(warn|warning)\b/i.test(text)) level = 'warn';
        else if (!match && /\b(success|installed|complete|готово)\b/i.test(text)) level = 'success';
        row.classList.add('level-' + level);
        if (match) {
            const time = document.createElement('span'); time.className = 'console-time'; time.textContent = match[1]; row.append(time);
            const badge = document.createElement('span'); badge.className = 'console-level'; badge.textContent = level.toUpperCase(); row.append(badge);
            const source = document.createElement('span'); source.className = 'console-source'; source.textContent = match[4] || match[2]; row.append(source);
            const message = document.createElement('span'); message.className = 'console-message'; message.textContent = match[5]; row.append(message);
        } else {
            row.classList.add('plain');
            const message = document.createElement('span'); message.className = 'console-message'; message.textContent = text; row.append(message);
        }
        output.append(row);
    }
    while (output.childElementCount > 1400) output.firstElementChild.remove();
    if (autoScroll) output.scrollTop = output.scrollHeight;
}
async function persist(value) {
    await invoke('save_preferences', {preferences:value}); saved = {...value};
}
el('profile-form').addEventListener('submit', async event => {
    event.preventDefault();
    const p = {executable:el('profile-executable').value.trim(), directory:el('profile-directory').value.trim(),
        args:el('profile-args').value.split(/\r?\n/).filter(Boolean)};
    try {
        await persist({...saved, launches:{...saved.launches,[servers[selected].id]:p}});
        el('profile-dialog').close();
    } catch (error) { el('profile-error').textContent = String(error); }
});
el('profile-cancel').onclick = () => el('profile-dialog').close();
el('play-btn').onclick = async () => {
    const server = servers[selected];
    if (running || !server) return;
    try {
        running = true; el('play-btn').disabled = true;
        clearGameConsole();
        el('loading-progress-card').style.display = '';
        el('loading-status-title').textContent = 'Подготовка файлов';
        el('loading-status-sub').textContent = server.name;
        el('loading-progress-percent').textContent = '0%';
        el('loading-progress-fill').style.width = '0%';
        changePanel('loading');
        const loader = server.loader || {};
        const gameDirectory = await invoke('prepare_game', {
            serverId:String(server.id),
            gameVersion:server.game_version,
            loaderType:server.loader_type || loader.type || '',
            loaderBuild:server.loader_build || loader.build || '',
            loaderEnable:server.loader_enable ?? loader.enable ?? false,
            update:Array.isArray(server.update)?server.update:[],
            updateExclusions:Array.isArray(server.updateExclusions)?server.updateExclusions:[],
            updateOptional:Array.isArray(server.updateOptional)?server.updateOptional:[],
            optionalFiles:selectedOptionalNames(server),
            verifyPaths:Array.isArray(server.updateVerify)?server.updateVerify:[]
        });
        if (!account) throw new Error('Войдите в аккаунт перед запуском Minecraft.');
        el('loading-status-title').textContent = 'Запуск Minecraft';
        el('loading-status-sub').textContent = server.name;
        await invoke('launch_game', {
            gameDirectory,
            gameVersion:server.game_version,
            loaderType:server.loader_type || loader.type || '',
            loaderBuild:server.loader_build || loader.build || '',
            username:account.name,
            uuid:account.uuid,
            ram:saved.ram || 6,
            verifyPaths:Array.isArray(server.updateVerify)?server.updateVerify:[]
        });
        el('loading-status-title').textContent = 'Игра запускается';
        appendGameConsole('Команда запуска передана встроенной Java.');
    } catch (error) {
        running = false; el('play-btn').disabled = false;
        el('loading-status-title').textContent = 'Ошибка подготовки или запуска';
        appendGameConsole(String(error));
        el('loading-progress-card').style.display = '';
        changePanel('loading');
    }
};
let lastProgressBytes = 0, lastProgressStage = '', lastProgressAt = performance.now();
const speedSamples = [];
listen('launch-progress', ({payload}) => {
    const now = performance.now();
    if (payload.stage !== lastProgressStage || payload.downloaded_bytes < lastProgressBytes) speedSamples.length = 0;
    const fill = el('loading-progress-fill');
    const indeterminate = payload.stage === 'forge';
    fill.classList.toggle('indeterminate', indeterminate);
    if (indeterminate) {
        el('loading-status-title').textContent = 'Установка Forge';
        el('loading-status-sub').textContent = `Forge ${payload.file} устанавливается. Это может занять несколько минут.`;
        el('loading-progress-percent').textContent = '…';
        el('loading-files-count').textContent = 'Выполняется установщик';
        el('loading-speed').textContent = '';
        el('loading-size').textContent = '';
        lastProgressBytes = 0;
        lastProgressStage = payload.stage;
        lastProgressAt = now;
        return;
    }
    const elapsed = (now - lastProgressAt) / 1000;
    const delta = payload.downloaded_bytes - lastProgressBytes;
    if (elapsed > 0 && delta > 0) speedSamples.push({bytes:delta, elapsed, at:now});
    while (speedSamples.length && now - speedSamples[0].at > 2000) speedSamples.shift();
    const sampleTime = speedSamples.reduce((sum, sample) => sum + sample.elapsed, 0);
    const sampleBytes = speedSamples.reduce((sum, sample) => sum + sample.bytes, 0);
    const rate = sampleTime > 0 ? sampleBytes / sampleTime : 0;
    const percent = payload.total_bytes
        ? Math.floor(payload.downloaded_bytes * 100 / payload.total_bytes)
        : payload.total ? Math.floor(payload.current * 100 / payload.total) : 0;
    el('loading-progress-percent').textContent = percent + '%';
    fill.style.width = percent + '%';
    const stageNames = {libraries:'библиотек Minecraft',assets:'ресурсов Minecraft',profile:'файлов сервера','forge-done':'библиотек Forge'};
    el('loading-files-count').textContent = payload.total
        ? `${payload.current} / ${payload.total} ${stageNames[payload.stage] || 'файлов'}`
        : 'Этап завершён';
    el('loading-speed').textContent = rate ? formatSpeed(rate) : '';
    el('loading-size').textContent = payload.file;
    el('loading-status-title').textContent = payload.stage === 'forge-done'
        ? 'Forge установлен'
        : payload.stage === 'profile' ? 'Загрузка файлов сервера' : 'Подготовка Minecraft';
    el('loading-status-sub').textContent = stageNames[payload.stage]
        ? `Загрузка ${stageNames[payload.stage]}` : payload.file;
    lastProgressBytes = payload.downloaded_bytes;
    lastProgressStage = payload.stage;
    lastProgressAt = now;
});
function formatSpeed(bytesPerSecond) {
    if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
    if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
    return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}
async function poll() {
    try {
        const events = await invoke('take_game_events');
        for (const event of events) {
            appendGameConsole(event.message);
            if (event.kind === 'finished') {
                running = false; el('play-btn').disabled = !servers.length;
                el('loading-status-title').textContent = event.message;
            }
        }
    } catch (error) { console.error(error); }
    setTimeout(poll, 500);
}
el('nav-settings').onclick = () => { draft = {...saved}; appearance(); tab('general'); changePanel('settings'); };
el('settings-back-btn').onclick = () => { draft = {...saved}; appearance(); changePanel('home'); };
el('settings-reset-btn').onclick = () => { draft = {...defaults(), launches:saved.launches}; appearance(); };
el('settings-save-btn').onclick = async () => {
    try { await persist(draft); changePanel('home'); } catch (error) { console.error(error); }
};
document.querySelectorAll('[data-tab]').forEach(button => button.onclick = () => tab(button.dataset.tab));
document.querySelectorAll('[data-accent]').forEach(button => button.onclick = () => { draft.accent = button.dataset.accent; appearance(); });
for (const [id,key] of [['ram-range','ram'],['panel-opacity','opacity'],['panel-blur','blur']])
    el(id).oninput = event => { draft[key] = Number(event.target.value); appearance(); };
for (const id of ['close-launcher-toggle','tray-toggle'])
    el(id).onclick = () => el(id).classList.toggle('on');
el('check-updates-toggle').onclick = () => {
    draft.check_updates = !draft.check_updates;
    el('check-updates-toggle').classList.toggle('on', draft.check_updates);
};
el('check-btn').onclick = async () => {
    if (launcherUpdate?.updateAvailable && launcherUpdate.downloadUrl) {
        el('launcher-update-message').textContent = `Устанавливаю обновление ${launcherUpdate.latestVersion}…`;
        el('check-btn').disabled = true;
        try {
            const installed = await invoke('install_launcher_update');
            if (!installed) await checkLauncherUpdate();
        }
        catch (error) {
            el('launcher-update-message').textContent = `Не удалось установить обновление: ${error}`;
            el('check-btn').disabled = false;
            el('check-btn').textContent = 'Повторить';
        }
    } else {
        await checkLauncherUpdate();
    }
};
document.querySelectorAll('[data-theme]').forEach(button => button.onclick = () => {
    document.querySelectorAll('[data-theme]').forEach(b => b.classList.toggle('active', b === button));
});
el('player-card-btn').onclick = el('tab-profile-link').onclick = () => changePanel('account');
el('account-back-btn').onclick = () => changePanel('home');
el('loading-back-btn').onclick = () => changePanel('home');
el('loading-collapse-btn').onclick = () => invoke('window_action',{action:'minimize'});
el('loading-cancel-btn').onclick = el('kill-game-btn').onclick = () => invoke('stop_game').catch(console.error);
el('autoscroll-toggle').onclick = () => { autoScroll = !autoScroll; el('autoscroll-toggle').classList.toggle('off',!autoScroll); };
el('minimize').onclick = () => invoke('window_action',{action:'minimize'});
el('close').onclick = () => invoke('window_action',{action:'close'});
document.querySelector('.titlebar').addEventListener('mousedown', event => {
    if (event.button === 0 && !event.target.closest('button')) invoke('window_action',{action:'drag'}).catch(console.error);
});
function initViewer() {
    if (viewer || !window.skinview3d) return;
    try {
        const stage = el('skin-stage');
        const canvas = document.createElement('canvas'); stage.append(canvas);
        viewer = new skinview3d.SkinViewer({canvas, width:stage.clientWidth || 500, height:stage.clientHeight || 350,
            skin:localStorage.getItem('local-skin') || 'assets/images/default-skin.png'});
        viewer.animation = new skinview3d.IdleAnimation(); viewer.animation.speed = .5;
        viewer.controls.enableZoom = false;
        if (localStorage.getItem('local-cape')) viewer.loadCape(localStorage.getItem('local-cape'));
    } catch (error) { console.error(error); }
}
async function loadProfileTextures(value) {
    if (!value?.name) return;
    const skinHint = el('skin-hint');
    const capeHint = el('cape-hint');
    skinHint.textContent = 'Загрузка скина аккаунта…';
    try {
        const [skinUrl, avatarUrl] = await Promise.all([
            invoke('player_texture_url', {username:value.name, texture:'skins'}),
            invoke('player_texture_url', {username:value.name, texture:'avatars'})
        ]);
        if (viewer) await viewer.loadSkin(skinUrl);
        el('skin-thumb').src = avatarUrl;
        skinHint.textContent = 'Скин аккаунта · PNG 64×64';
    } catch (error) {
        skinHint.textContent = 'Не удалось загрузить скин аккаунта';
        console.warn('Не удалось загрузить скин профиля', error);
        if (viewer) {
            try { await viewer.loadSkin('assets/images/default-skin.png'); } catch (_) {}
        }
    }
    try {
        const capeUrl = await invoke('player_texture_url', {username:value.name, texture:'capes'});
        if (viewer) await viewer.loadCape(capeUrl);
        capeHint.textContent = 'Плащ аккаунта';
    } catch (_) {
        if (viewer) {
            try { await viewer.loadCape(null); } catch (_) {}
        }
        capeHint.textContent = 'Плащ не установлен';
    }
}
const localSkin = localStorage.getItem('local-skin');
if (localSkin) el('skin-thumb').src = localSkin;
for (const type of ['skin','cape']) {
    el(type + '-slot-btn').onclick = () => el(type + '-input').click();
    el(type + '-input').onchange = event => {
        const file = event.target.files[0]; if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            try {
                localStorage.setItem('local-' + type, reader.result);
                if (viewer) type === 'skin' ? viewer.loadSkin(reader.result) : viewer.loadCape(reader.result);
                if (type === 'skin') el('skin-thumb').src = reader.result;
            } catch (error) { console.error(error); }
        };
        reader.readAsDataURL(file);
    };
}
el('cape-remove-btn').onclick = () => { localStorage.removeItem('local-cape'); if (viewer) viewer.loadCape(null); };
let account = null;
function showAccount(value) {
    account = value;
    document.querySelectorAll('.player-name').forEach(node => node.textContent = value.name);
    el('profile-name').textContent = value.name;
    el('profile-email').textContent = value.email || '—';
    el('profile-balance').textContent = (value.user_info?.money ?? 0) + ' ₡';
    const role = value.user_info?.role?.name || 'Игрок';
    el('profile-role').textContent = role;
    document.querySelectorAll('.player-role-text').forEach(node => node.textContent = role);
    el('player-avatar').src = 'https://lumine.li/api/skin-api/avatars/' + encodeURIComponent(value.name) + '/';
    el('profile-avatar').src = 'https://lumine.li/api/skin-api/avatars/' + encodeURIComponent(value.name) + '/';
    changePanel('home');
}
function showLoginError(message) {
    const info = document.querySelector('.info-login');
    info.textContent = message;
    info.style.color = '#ff6b6b';
}
el('login-form').onsubmit = async event => {
    event.preventDefault();
    const button = el('login-btn');
    const info = document.querySelector('.info-login');
    button.disabled = true;
    info.textContent = 'Подключение…';
    info.style.color = '#4FD6EE';
    try {
        const result = await invoke('login', {
            username:el('email-input').value,
            password:el('password-input').value,
            code:el('two-factor-field').hidden ? null : el('two-factor-input').value,
            remember:el('remember-checkbox').checked
        });
        if (result.status === 'two_factor_required') {
            el('two-factor-field').hidden = false;
            el('two-factor-cancel').hidden = false;
            el('email-input').closest('.field').hidden = true;
            el('password-input').closest('.field').hidden = true;
            el('login-form').querySelector('.field-row').hidden = true;
            el('login-card-foot').hidden = true;
            info.textContent = 'Введите код двухфакторной аутентификации.';
            info.style.color = '#4FD6EE';
            el('two-factor-input').focus();
        } else if (result.status === 'rejected') {
            showLoginError(result.message || 'Не удалось войти.');
        } else {
            showAccount(result.account);
        }
    } catch (error) {
        showLoginError(String(error));
    } finally { button.disabled = false; }
};
el('two-factor-cancel').onclick = () => {
    el('two-factor-field').hidden = true;
    el('two-factor-cancel').hidden = true;
    el('email-input').closest('.field').hidden = false;
    el('password-input').closest('.field').hidden = false;
    el('login-form').querySelector('.field-row').hidden = false;
    el('login-card-foot').hidden = false;
    el('two-factor-input').value = '';
    document.querySelector('.info-login').textContent = '';
};
el('logout-btn').onclick = async () => {
    try { await invoke('logout'); } catch (error) { console.error(error); }
    account = null;
    el('email-input').value = '';
    el('password-input').value = '';
    el('two-factor-input').value = '';
    el('remember-checkbox').checked = true;
    el('two-factor-field').hidden = true;
    el('two-factor-cancel').hidden = true;
    el('email-input').closest('.field').hidden = false;
    el('password-input').closest('.field').hidden = false;
    el('login-form').querySelector('.field-row').hidden = false;
    el('login-card-foot').hidden = false;
    showLoginError('');
    changePanel('login');
};
const launchRow = document.createElement('div'); launchRow.className = 'row';
launchRow.innerHTML = '<div class="row-text"><b>Запуск игры</b><span>Параметры локальной установки для выбранного сервера.</span></div><div class="row-ctl"><button class="btn btn-ghost" id="configure-launch">Настроить</button></div>';
el('tab-game').querySelector('.group').append(launchRow);
el('configure-launch').onclick = configureLaunch;
el('folder-btn').onclick = () => { el('folder-btn').textContent = 'Недоступно'; };
document.querySelectorAll('a[target="_blank"]').forEach(link => {
    link.addEventListener('click', event => {
        event.preventDefault();
        if (link.classList.contains('active')) changePanel('home');
        else invoke('open_site', {url:link.href}).catch(console.error);
    });
});
async function refreshPublicData() {
    await Promise.all([
        (async () => {
            try {
                const remote = await invoke('fetch_servers');
                servers = remote.filter(s => s.enabled !== false);
                statuses.clear();
                renderServers();
                await refreshStatuses();
            } catch (error) {
                console.warn('Конфигурация API недоступна, используются локальные серверы', error);
                await refreshStatuses();
            }
        })(),
        (async () => {
            try { renderNews(await invoke('fetch_news')); }
            catch (error) {
                console.warn('Новости API недоступны', error);
                const cached = await invoke('list_news');
                renderNews(cached);
                if (!cached.length) el('news-list').textContent = 'Новости сейчас недоступны.';
            }
        })()
    ]);
}
async function initialize() {
    changePanel('login');
    try {
        const version = await invoke('launcher_version');
        el('brand-title').textContent = `Lumine.li - ${version}`;
        el('launcher-version-login').textContent = version;
        el('launcher-version').textContent = version;
        el('launcher-version-about').textContent = version;
    } catch (error) { console.warn('Не удалось прочитать версию лаунчера', error); }
    try {
        const existingAccount = await invoke('current_account');
        if (existingAccount) showAccount(existingAccount);
    } catch (error) { console.warn('Сохранённая сессия недоступна', error); }
    try {
        saved = await invoke('load_preferences'); draft = {...saved}; appearance();
        el('check-updates-toggle').classList.toggle('on', saved.check_updates !== false);
    }
    catch (error) { console.error(error); }
    try {
        servers = (await invoke('list_servers')).filter(s => s.enabled !== false); renderServers();
        renderNews(await invoke('list_news'));
    } catch (error) { console.error(error); }
    if (saved.check_updates !== false) checkLauncherUpdate({autoInstall:true});
    poll();
    refreshPublicData().catch(console.error);
    setInterval(() => refreshStatuses().catch(console.error), 60000);
    setInterval(() => refreshPublicData().catch(console.error), 300000);
    document.body.classList.remove('hide');
    document.querySelector('.preload-content').style.display = 'none';
}
initialize();

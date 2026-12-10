import { createWorkflowUI, stateLabels } from './workflow.js';

const $ = (selector) => document.querySelector(selector);
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const basePath = (document.documentElement.dataset.basePath || '/dev/assets').replace(/\/$/, '');
const options = (values, selected) => Object.entries(values).map(([value, label]) => `<option value="${escape(value)}" ${value === selected ? 'selected' : ''}>${escape(label)}</option>`).join('');
const parameters = new URLSearchParams(location.search);
let tab = ['assets', 'profiles', 'colors'].includes(parameters.get('tab')) ? parameters.get('tab') : 'assets';
let selected = parameters.get('asset') ?? parameters.get('profile');
let data, dirty = false, busy = false;
let stateFilter = 'all';

const labelFor = (profileId) => data?.catalog?.profiles?.[profileId]?.label ?? data?.config?.profileLabels?.[profileId] ?? profileId;

const workflow = createWorkflowUI({
    basePath,
    getData: () => data,
    notify: status,
    onChange: () => { if (data) { renderFilters(); renderList(); renderHeading(); } },
    beforeGenerate: async () => {
        if (busy || !$('#form').reportValidity()) return false;
        return !dirty || await save(assetChange($('#form')));
    },
    canSaveVersion: () => {
        if (busy) return false;
        if (dirty) { status('需求有未保存修改，请先保存需求或撤销修改，再保存版本。', 'error'); return false; }
        return true;
    }
});

function status(message, kind = '') {
    $('#status').textContent = message;
    $('#status').className = kind;
    if (kind === 'error') $('#status').scrollIntoView({ block: 'center' });
}
function canLeave() { return !busy && !workflow.busy && (!dirty || confirm('有尚未保存的修改。放弃这些修改并继续？')); }
function markDirty() {
    dirty = true;
    $('#save').disabled = false;
    status('有未保存的修改。');
}
async function load() {
    busy = true;
    try {
        const response = await fetch(`${basePath}/api/editor`);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        data = result;
        dirty = false;
        $('#category').innerHTML = '<option value="all">全部类别</option>' + options(Object.fromEntries(Object.keys(data.catalog.profiles).map((key) => [key, labelFor(key)])));
        await workflow.refresh(true);
        render();
        status('已读取当前配置。');
    } catch (error) { status(error.message, 'error'); }
    finally { busy = false; }
}
async function save(change) {
    busy = true;
    $('#form fieldset').disabled = true;
    status('正在校验并保存…');
    try {
        const response = await fetch(`${basePath}/api/editor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: data.revision, ...change }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        data = result;
        dirty = false;
        if (change.action === 'save-asset') selected = change.asset.id;
        if (change.action === 'remove-asset') selected = null;
        await workflow.refresh(true);
        render();
        status(change.action === 'remove-asset' ? '已从清单移除。已有图片与任务记录保留。' : '已保存。已有版本保留，可继续生成候选。', 'success');
        return true;
    } catch (error) { status(error.message, 'error'); return false; }
    finally { busy = false; $('#form fieldset').disabled = false; }
}
function select(nextTab, id) {
    if (!canLeave()) return;
    tab = nextTab;
    selected = id;
    dirty = false;
    render();
    if (tab === 'profiles') $('#form [name=prompt]').focus();
    if (!dirty) status('已读取当前配置。');
}
function renderFilters() {
    $('#state-filters').hidden = tab !== 'assets';
    $('#state-filters').innerHTML = Object.entries(stateLabels).map(([key, label]) => {
        const count = data.catalog.assets.filter((asset) => key === 'all' || workflow.stateFor(asset.id)?.state === key).length;
        return `<button class="button" data-state="${key}" aria-pressed="${key === stateFilter}">${label} ${count}</button>`;
    }).join('');
    $('#state-filters').querySelectorAll('button').forEach((button) => { button.onclick = () => { stateFilter = button.dataset.state; renderFilters(); renderList(); }; });
}
function renderHeading() {
    const asset = tab === 'assets' && data.catalog.assets.find((entry) => entry.id === selected);
    $('#asset-heading').hidden = !asset;
    if (!asset) return;
    const summary = workflow.stateFor(asset.id);
    const published = workflow.state.published[asset.id];
    $('#asset-heading').innerHTML = `<div class="candidate-heading"><div><p class="kicker">${escape(labelFor(asset.profile))} / ${escape(asset.id)}</p><h2>${escape(asset.name)}</h2></div><span class="badge">${stateLabels[summary?.state] ?? '待读取'}</span></div>
        <p class="help">${summary?.approved ? `已保存版本：${escape(summary.approved)}` : '尚无符合当前规格的已保存版本'}${published ? `<br>当前发布版本：${escape(published.job)}` : ' · 尚未发布'}</p>`;
}
function renderList() {
    $('#asset-tools').hidden = tab !== 'assets';
    if (tab === 'colors') { $('#list').innerHTML = '<p class="empty">配色与 DESIGN.md 的 YAML 同步。修改色值会影响所有资产的生产规格。</p>'; return; }
    const query = $('#search').value.toLowerCase();
    const category = $('#category').value;
    const entries = tab === 'assets' ? data.catalog.assets.filter((asset) => (stateFilter === 'all' || workflow.stateFor(asset.id)?.state === stateFilter) && (category === 'all' || asset.profile === category) && `${asset.id} ${asset.name}`.toLowerCase().includes(query))
        : Object.entries(data.catalog.profiles).map(([id]) => ({ id, name: labelFor(id) }));
    $('#list').innerHTML = entries.map((entry) => `<button class="button" type="button" data-id="${escape(entry.id)}" aria-current="${entry.id === selected}"><strong>${escape(entry.name)}</strong><small>${escape(entry.id)}${tab === 'assets' ? ' · ' + (stateLabels[workflow.stateFor(entry.id)?.state] ?? '待生成') : ''}</small></button>`).join('') || '<p class="empty">没有匹配的资产。</p>';
    $('#list').querySelectorAll('button').forEach((button) => button.addEventListener('click', () => {
        if (!canLeave()) return;
        dirty = false;
        select(tab, button.dataset.id);
    }));
}
function actions(isAsset, existing) {
    return `<div class="actions"><button id="save" class="button button--primary button--header" type="submit" disabled>保存${tab === 'colors' ? '配色' : tab === 'profiles' ? '共同风格与规格' : '需求'}</button><button id="reset" class="button" type="button">撤销未保存修改</button>${isAsset && existing ? '<button id="copy" class="button" type="button">复制为新资产</button><button id="remove" type="button" class="button danger">从清单移除</button>' : ''}</div>`;
}
function dimensions(prefix, canvas) {
    return `<div class="dimensions"><label class="dev-field">宽度（px）<input class="setup-field__input" name="${prefix}Width" type="number" min="16" max="3840" step="1" required value="${canvas[0]}"></label><label class="dev-field">高度（px）<input class="setup-field__input" name="${prefix}Height" type="number" min="16" max="3840" step="1" required value="${canvas[1]}"></label></div>`;
}
function assetForm(asset, existing) {
    const profile = data.catalog.profiles[asset.profile];
    return `<div class="panel-top"><div><h2>${existing ? '资产需求' : '新增资产'}</h2><p class="help">描述决定画面内容，分类规范提供共同风格。生成前会自动保存当前需求。</p></div></div>
    <form id="form"><fieldset><div class="fields">
        <div class="identity-fields wide">
        <label class="dev-field">资产 ID<input class="setup-field__input" name="id" required pattern="[a-z0-9]+([.\\-][a-z0-9]+)*" value="${escape(asset.id)}" ${existing ? 'readonly' : ''} placeholder="draft.item.recovery-bottle"><span class="help">小写字母、数字、点或连字符。创建后保持稳定。</span></label>
        <label class="dev-field">名称<input class="setup-field__input" name="name" required value="${escape(asset.name)}" placeholder="回复药瓶"></label>
        <label class="dev-field">资产类别<select class="setup-field__input" name="profile">${options(Object.fromEntries(Object.keys(data.catalog.profiles).map((key) => [key, labelFor(key)])), asset.profile)}</select></label>
        </div>
        <label class="dev-field wide">详细画面描述<textarea class="setup-field__input" name="brief" required rows="7" placeholder="主体外形、动作、构图、材质、光照、必须保留的特征、禁止出现的内容。">${escape(asset.brief)}</textarea></label>
        <div class="callout wide"><strong><a id="edit-profile"></a></strong><p id="profile-summary"></p><p class="help" id="profile-impact"></p></div>
        <label class="dev-field">设计来源<select class="setup-field__input" name="source">${options(Object.fromEntries(data.sources.map((entry) => [entry.file, entry.file])), asset.source)}</select></label>
        <label class="dev-field">来源章节（可选）<input class="setup-field__input" name="heading" list="headings" value="${escape(asset.heading)}" placeholder="对应文档的二级标题"><datalist id="headings"></datalist></label>
        <p class="help wide">来源用于追溯与校验，不会自动全文加入提示词。影响画面的要求请写入上方描述。</p>
        <label class="dev-field">生成方式<select class="setup-field__input" name="route">${options({ codex: 'Codex CLI 生图', svg: '按描述生成 SVG' }, asset.route)}</select></label>
        <label class="dev-field check wide"><input name="customCanvas" type="checkbox" ${asset.canvas ? 'checked' : ''}>为这件资产单独设置画布尺寸</label>
        <div class="wide" id="custom-canvas">${dimensions('canvas', asset.canvas ?? profile.canvas)}</div>
    </div>${actions(true, existing)}</fieldset></form>`;
}
function profileForm(id, profile) {
    const count = data.catalog.assets.filter((asset) => asset.profile === id).length;
    return `<p class="kicker">共同风格与规格 / ${escape(id)}</p><h2>${escape(labelFor(id))}</h2><p class="help">本次修改影响此类别的 ${count} 件资产。共同风格会加入每次生成的画面要求；参考图在生成时按需选择。修改风格后，旧候选保留并标记为规格过期。</p>
    <form id="form"><fieldset><div class="fields"><label class="dev-field wide">共同风格描述<textarea class="setup-field__input" name="prompt" required rows="7">${escape(profile.prompt)}</textarea></label>
    <div class="wide">${dimensions('canvas', profile.canvas)}</div>
    <label class="dev-field">背景<select class="setup-field__input" name="background">${options({ transparent: '透明背景', opaque: '完整不透明背景' }, profile.background)}</select></label>
    <label class="dev-field">导出长边尺寸（px）<input class="setup-field__input" name="exports" required value="${escape(profile.exports.join(', '))}" placeholder="32, 48, 64, 96"><span class="help">使用逗号或空格分隔；每项为 16–3840 的整数。</span></label>
    <p class="callout wide">已有单独画布设置的资产保留自己的尺寸。共同风格、背景和导出尺寸仍随本类别更新。</p></div>${actions(false)}</fieldset></form>`;
}
function colorsForm() {
    return `<p class="kicker">项目配色 / DESIGN.md</p><h2>配色规范</h2><p class="help">使用取色器或输入六位十六进制色值。保存只更新 YAML 中的颜色，保留其他配置与正文。</p>
    <form id="form"><fieldset><div class="color-grid">${Object.entries(data.colors).map(([key, value], index) => `<div class="color-row panel"><label class="dev-field" for="color-${index}">${escape(key)}</label><div class="color-inputs"><input class="setup-field__input" type="color" value="${escape(value)}" data-color="${index}" aria-label="${escape(key)} 取色器"><input class="setup-field__input" type="text" id="color-${index}" name="${escape(key)}" value="${escape(value)}" required pattern="#[0-9a-fA-F]{6}" aria-label="${escape(key)} 色值"></div></div>`).join('')}</div>${actions(false)}</fieldset></form>`;
}
function render(draft) {
    document.querySelectorAll('[data-tab]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.tab === tab)));
    let asset;
    if (tab === 'assets') {
        if (selected !== '__new__' && !data.catalog.assets.some((entry) => entry.id === selected)) selected = data.catalog.assets[0]?.id ?? '__new__';
        const profile = data.catalog.profiles.item ? 'item' : Object.keys(data.catalog.profiles)[0];
        const preferredSource = data.config?.defaultSource;
        const defaultSource = preferredSource && data.sources.some((entry) => entry.file === preferredSource)
            ? preferredSource
            : (data.sources[0]?.file ?? 'DESIGN.md');
        asset = draft ?? data.catalog.assets.find((entry) => entry.id === selected) ?? { id: '', name: '', profile, route: 'codex', source: defaultSource, brief: '' };
        $('#panel').innerHTML = assetForm(asset, selected !== '__new__');
    } else if (tab === 'profiles') {
        if (!Object.hasOwn(data.catalog.profiles, selected)) selected = Object.keys(data.catalog.profiles)[0];
        $('#panel').innerHTML = profileForm(selected, data.catalog.profiles[selected]);
    } else $('#panel').innerHTML = colorsForm();
    renderList();
    renderFilters();
    renderHeading();
    const showWorkflow = tab === 'assets' && selected !== '__new__';
    $('#panel').hidden = false;
    $('#workflow-panel').hidden = !showWorkflow;
    if (showWorkflow) workflow.render(asset);
    const url = new URL(location.href);
    url.search = '';
    url.searchParams.set('tab', tab);
    if (tab !== 'colors') url.searchParams.set(tab === 'assets' ? 'asset' : 'profile', selected);
    history.replaceState(null, '', url);
    const form = $('#form');
    form.addEventListener('input', markDirty);
    form.addEventListener('change', markDirty);
    $('#reset').addEventListener('click', () => { if (canLeave()) { dirty = false; render(); status('已撤销未保存的修改。'); } });
    if (tab === 'assets') {
        const sync = () => {
            const profile = data.catalog.profiles[form.elements.profile.value];
            const custom = form.elements.customCanvas.checked;
            $('#custom-canvas').hidden = !custom;
            form.elements.canvasWidth.disabled = !custom;
            form.elements.canvasHeight.disabled = !custom;
            if (!custom) { form.elements.canvasWidth.value = profile.canvas[0]; form.elements.canvasHeight.value = profile.canvas[1]; }
            const source = data.sources.find((entry) => entry.file === form.elements.source.value);
            $('#headings').innerHTML = (source?.headings ?? []).map((heading) => `<option value="${escape(heading)}"></option>`).join('');
            const profileId = form.elements.profile.value;
            $('#edit-profile').textContent = `共同风格 · ${labelFor(profileId)}`;
            $('#edit-profile').href = `${basePath}?tab=profiles&profile=${encodeURIComponent(profileId)}`;
            $('#profile-summary').textContent = `${profile.prompt}\n默认画布 ${profile.canvas.join(' × ')} px · 导出长边 ${profile.exports.join(' / ')} px · ${profile.background === 'transparent' ? '透明背景' : '完整不透明背景'}`;
            $('#profile-impact').textContent = `此类别的 ${data.catalog.assets.filter((entry) => entry.profile === profileId).length} 件资产共用这份风格，修改会影响整个类别。`;
        };
        form.addEventListener('change', sync);
        sync();
        $('#edit-profile').addEventListener('click', (event) => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            select('profiles', form.elements.profile.value);
        });
        $('#copy')?.addEventListener('click', () => {
            if (!canLeave()) return;
            selected = '__new__';
            render({ ...asset, id: '', name: asset.name + '（副本）' });
            markDirty();
            $('#panel').scrollIntoView();
        });
        $('#remove')?.addEventListener('click', () => {
            if (busy || !confirm(`从生产清单移除“${asset.name}”？${dirty ? '未保存的修改将丢弃。' : ''}已有图片、历史任务及发布资源会保留。`)) return;
            save({ action: 'remove-asset', id: asset.id });
        });
    } else if (tab === 'colors') {
        form.querySelectorAll('[data-color]').forEach((picker) => {
            const text = $(`#color-${picker.dataset.color}`);
            picker.addEventListener('input', () => { text.value = picker.value.toUpperCase(); });
            text.addEventListener('input', () => { if (/^#[0-9a-f]{6}$/i.test(text.value)) picker.value = text.value; });
        });
    }
    form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (busy) return;
        const values = Object.fromEntries(new FormData(form));
        const canvas = [Number(values.canvasWidth), Number(values.canvasHeight)];
        if (tab === 'assets') {
            save(assetChange(form));
        } else if (tab === 'profiles') save({ action: 'save-profile', id: selected, profile: { ...data.catalog.profiles[selected], prompt: values.prompt.trim(), canvas, background: values.background, exports: values.exports.trim().split(/[,，\s]+/).map(Number) } });
        else save({ action: 'save-colors', colors: values });
    });
    if (tab === 'assets' && selected === '__new__') markDirty();
}
function assetChange(form) {
    const values = Object.fromEntries(new FormData(form));
    const asset = { id: values.id.trim(), name: values.name.trim(), profile: values.profile, route: values.route, source: values.source, brief: values.brief.trim() };
    if (values.heading.trim()) asset.heading = values.heading.trim();
    if (values.customCanvas) asset.canvas = [Number(values.canvasWidth), Number(values.canvasHeight)];
    return { action: 'save-asset', originalId: selected === '__new__' ? null : selected, asset };
}
document.querySelectorAll('[data-tab]').forEach((button) => button.addEventListener('click', () => {
    if (!data) return;
    const profile = tab === 'assets' ? $('#form [name=profile]').value : tab === 'profiles' ? selected : null;
    select(button.dataset.tab, button.dataset.tab === 'profiles' ? profile : null);
}));
$('#add').addEventListener('click', () => { if (data && canLeave()) select('assets', '__new__'); });
$('#search').addEventListener('input', () => { if (data) renderList(); });
$('#category').addEventListener('change', () => { if (data) renderList(); });
$('#reload').addEventListener('click', () => { if (canLeave()) load(); });
window.addEventListener('beforeunload', (event) => { if (dirty || busy) { event.preventDefault(); event.returnValue = ''; } });
load();
workflow.inspectCli();
setInterval(() => { if (data && !busy && !workflow.busy) workflow.refresh().catch((error) => status(`状态更新失败：${error.message}`, 'error')); }, 3000);

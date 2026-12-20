import { createWorkflowUI, createStoreZip, stateLabels } from './workflow.js';

const $ = (selector) => document.querySelector(selector);
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const basePath = (document.documentElement.dataset.basePath || '/dev/assets').replace(/\/$/, '');
const options = (values, selected) => Object.entries(values).map(([value, label]) => `<option value="${escape(value)}" ${value === selected ? 'selected' : ''}>${escape(label)}</option>`).join('');
const formatLabels = { image: '位图（文生图）', svg: '矢量图（SVG）' };
const parameters = new URLSearchParams(location.search);
let tab = ['assets', 'profiles', 'colors'].includes(parameters.get('tab')) ? parameters.get('tab') : 'assets';
let selected = parameters.get('asset') ?? parameters.get('profile');
let inspectorTab = 'step1';
let data, dirty = false, busy = false;
let stateFilter = 'all';

const labelFor = (profileId) => {
    const label = data?.catalog?.profiles?.[profileId]?.label;
    if (typeof label === 'string' && label.trim()) return label.trim();
    const configured = data?.config?.profileLabels?.[profileId];
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
    return profileId;
};

function gcd(a, b) {
    let x = Math.abs(a);
    let y = Math.abs(b);
    while (y) {
        const t = x % y;
        x = y;
        y = t;
    }
    return x || 1;
}

function formatAspectRatio(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return '—';
    const divisor = gcd(width, height);
    const rw = width / divisor;
    const rh = height / divisor;
    return rw > 32 || rh > 32 ? `${rw}:${rh} (≈${(width / height).toFixed(2)}:1)` : `${rw}:${rh}`;
}

function formatExportDimensions(canvasWidth, canvasHeight, edge) {
    if (!Number.isInteger(canvasWidth) || !Number.isInteger(canvasHeight)
        || canvasWidth < 16 || canvasWidth > 3840 || canvasHeight < 16 || canvasHeight > 3840
        || !Number.isInteger(edge) || edge < 16 || edge > 3840) {
        return '—';
    }
    const ratio = edge / Math.max(canvasWidth, canvasHeight);
    return `${Math.round(canvasWidth * ratio)}×${Math.round(canvasHeight * ratio)}`;
}

function syncCategoryOptions() {
    const selectEl = $('#category');
    if (!selectEl || !data) return;
    const prev = selectEl.value || 'all';
    selectEl.innerHTML = '<option value="all">全部类别</option>'
        + options(Object.fromEntries(Object.keys(data.catalog.profiles).map((key) => [key, labelFor(key)])));
    selectEl.value = prev === 'all' || Object.hasOwn(data.catalog.profiles, prev) ? prev : 'all';
}

function confirmDialog(title, message, acceptLabel = '确认', { cancelLabel = '取消', danger = false } = {}) {
    return new Promise((resolve) => {
        const dialog = document.createElement('dialog');
        dialog.className = 'dev-dialog';
        dialog.setAttribute('aria-label', title);
        const heading = document.createElement('h2');
        heading.textContent = title;
        const body = document.createElement('p');
        body.textContent = message;
        const actionsBar = document.createElement('div');
        actionsBar.className = 'dialog-actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'button button--secondary';
        cancelBtn.textContent = cancelLabel;
        cancelBtn.onclick = () => dialog.close('cancel');
        const acceptBtn = document.createElement('button');
        acceptBtn.type = 'button';
        acceptBtn.className = `button ${danger ? 'button--danger' : 'button--primary'}`;
        acceptBtn.textContent = acceptLabel;
        acceptBtn.onclick = () => dialog.close('accept');
        actionsBar.append(cancelBtn, acceptBtn);
        dialog.append(heading, body, actionsBar);
        document.body.append(dialog);
        dialog.addEventListener('close', () => {
            const accepted = dialog.returnValue === 'accept';
            dialog.remove();
            resolve(accepted);
        }, { once: true });
        dialog.showModal();
    });
}

function setInspectorTab(nextTab) {
    const isAssetDetail = tab === 'assets' && selected !== '__new__';
    if (isAssetDetail && nextTab === 'step2') {
        const form = $('#form');
        if (form && !form.checkValidity()) {
            inspectorTab = 'step1';
            $('#inspector-tabs').hidden = false;
            document.querySelectorAll('[data-inspector]').forEach((btn) => {
                btn.setAttribute('aria-pressed', String(btn.dataset.inspector === 'step1'));
            });
            $('#panel').hidden = false;
            $('#generation-panel').hidden = true;
            form.reportValidity();
            return;
        }
    }
    inspectorTab = nextTab === 'step2' ? 'step2' : 'step1';
    $('#inspector-tabs').hidden = !isAssetDetail;
    document.querySelectorAll('[data-inspector]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.inspector === inspectorTab));
    });
    if (isAssetDetail) {
        $('#panel').hidden = inspectorTab !== 'step1';
        $('#generation-panel').hidden = inspectorTab !== 'step2';
        if (inspectorTab === 'step2') workflow.renderPreview?.();
    } else {
        $('#panel').hidden = false;
        $('#generation-panel').hidden = true;
    }
}

const workflow = createWorkflowUI({
    basePath,
    getData: () => data,
    getAssetDraft: () => {
        const current = tab === 'assets' && selected !== '__new__' && data?.catalog.assets.find((entry) => entry.id === selected);
        if (!current) return null;
        const form = $('#form');
        if (!form || tab !== 'assets') return current;
        const values = Object.fromEntries(new FormData(form));
        return {
            ...current,
            name: (values.name ?? current.name ?? '').trim(),
            profile: values.profile || current.profile,
            format: values.format || current.format || 'image',
            brief: (values.brief ?? current.brief).trim(),
            source: values.source || current.source,
            heading: (values.heading ?? current.heading ?? '').trim(),
            canvas: values.customCanvas ? [Number(values.canvasWidth), Number(values.canvasHeight)] : undefined
        };
    },
    notify: status,
    showMessage,
    confirm: confirmDialog,
    onChange: () => { if (data) { renderFilters(); renderList(); renderHeading(); } },
    onRequestStep: (step) => setInspectorTab(step),
    onRequestRefine: () => {
        setInspectorTab('step1');
        const correction = $('#task-options-slot [name=correction]');
        correction?.focus();
    },
    validateSpec: () => {
        const form = $('#form');
        if (!form) return false;
        if (!form.checkValidity()) {
            setInspectorTab('step1');
            form.reportValidity();
            return false;
        }
        return true;
    },
    beforeGenerate: async () => {
        if (busy) return false;
        const form = $('#form');
        if (!form) return false;
        if (!form.checkValidity()) {
            setInspectorTab('step1');
            form.reportValidity();
            return false;
        }
        return !dirty || await save(assetChange(form));
    },
    canSaveVersion: () => {
        if (busy) return false;
        if (dirty) {
            status('请先保存需求后再保存版本', 'error');
            setInspectorTab('step1');
            return false;
        }
        return true;
    }
});

function status(message, kind = '') {
    const el = $('#status');
    el.textContent = message;
    el.className = `status-pill${kind ? ` status-pill--${kind}` : ''}`;
}

function showMessage(message, kind = 'info', duration = 2600) {
    let container = $('#top-message-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'top-message-container';
        container.className = 'top-message-container';
        container.setAttribute('aria-live', 'polite');
        container.setAttribute('aria-atomic', 'true');
        document.body.append(container);
    }
    const iconMap = { success: '✓', error: '!', warn: '!', info: 'i' };
    const tone = Object.hasOwn(iconMap, kind) ? kind : 'info';
    const toast = document.createElement('div');
    toast.className = `top-message top-message--${tone}`;
    toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    const icon = document.createElement('span');
    icon.className = 'top-message__icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = iconMap[tone];
    const text = document.createElement('span');
    text.textContent = message;
    toast.append(icon, text);
    container.append(toast);
    while (container.children.length > 3) {
        container.firstElementChild?.remove();
    }
    window.setTimeout(() => {
        toast.classList.add('top-message--leaving');
        window.setTimeout(() => toast.remove(), 220);
    }, duration);
}

function scrollSelectedIntoView({ block = 'center' } = {}) {
    if (!['assets', 'profiles'].includes(tab) || !selected || selected === '__new__') return;
    const list = $('#list');
    const activeItem = list?.querySelector('.object-item[aria-current="true"]');
    if (!list || !activeItem) return;
    const listRect = list.getBoundingClientRect();
    const itemRect = activeItem.getBoundingClientRect();
    if (listRect.height <= 0) return;
    const isVisible = itemRect.top >= listRect.top && itemRect.bottom <= listRect.bottom;
    if (isVisible) return;
    const itemOffsetTop = itemRect.top - listRect.top + list.scrollTop;
    const targetTop = block === 'center'
        ? itemOffsetTop - (list.clientHeight - itemRect.height) / 2
        : (itemRect.top < listRect.top ? itemOffsetTop : itemOffsetTop - (list.clientHeight - itemRect.height));
    list.scrollTop = Math.max(0, targetTop);
}

async function canLeave() {
    if (busy || workflow.busy) return false;
    if (!dirty) return true;
    return confirmDialog('未保存修改', '放弃未保存的修改？', '放弃', { cancelLabel: '继续编辑', danger: true });
}

function syncDirtyState(isDirty) {
    dirty = isDirty;
    const saveBtn = $('#save');
    if (saveBtn) saveBtn.disabled = !dirty;
    const resetBtn = $('#reset');
    if (resetBtn) resetBtn.disabled = !dirty;
    const dot = $('#spec-dirty-dot');
    if (dot) dot.hidden = !dirty;
}

function markDirty() {
    syncDirtyState(true);
    status('有未保存修改', 'dirty');
}

async function load() {
    busy = true;
    try {
        const response = await fetch(`${basePath}/api/editor`);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        data = result;
        syncDirtyState(false);
        syncCategoryOptions();
        await workflow.refresh(true);
        render();
        scrollSelectedIntoView({ block: 'center' });
        status('就绪');
    } catch (error) { status(error.message, 'error'); }
    finally { busy = false; }
}

async function save(change) {
    busy = true;
    const fieldset = $('#form fieldset');
    if (fieldset) fieldset.disabled = true;
    status('保存中…');
    try {
        const response = await fetch(`${basePath}/api/editor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: data.revision, ...change }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        data = result;
        syncDirtyState(false);
        if (change.action === 'save-asset') selected = change.asset.id;
        if (change.action === 'remove-asset') selected = null;
        if (change.action === 'save-profile') selected = change.id;
        if (change.action === 'remove-profile') selected = Object.keys(data.catalog.profiles)[0] ?? '__new__';
        syncCategoryOptions();
        await workflow.refresh(true);
        render();
        if (change.action === 'save-asset' || change.action === 'save-profile') {
            scrollSelectedIntoView({ block: 'nearest' });
        }
        const removed = change.action === 'remove-asset' || change.action === 'remove-profile';
        status(removed ? '已删除' : '已保存', 'success');
        return true;
    } catch (error) { status(error.message, 'error'); return false; }
    finally { busy = false; const fs = $('#form fieldset'); if (fs) fs.disabled = false; }
}

function mergeReorderedIds(fullIds, visibleOrderedIds) {
    const visibleSet = new Set(visibleOrderedIds);
    let cursor = 0;
    return fullIds.map((id) => (visibleSet.has(id) ? visibleOrderedIds[cursor++] : id));
}

async function saveReorder(kind, ids) {
    if (busy || workflow.busy) return;
    busy = true;
    const prevStatus = $('#status')?.textContent;
    status('保存排序…');
    try {
        const action = kind === 'assets' ? 'reorder-assets' : 'reorder-profiles';
        const response = await fetch(`${basePath}/api/editor`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ revision: data.revision, action, ids })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        data = result;
        syncCategoryOptions();
        await workflow.refresh(true);
        renderList();
        status(dirty ? prevStatus : '排序已保存', dirty ? 'dirty' : 'success');
    } catch (error) {
        renderList();
        status(error.message, 'error');
    } finally {
        busy = false;
    }
}

async function select(nextTab, id) {
    if (!await canLeave()) return;
    const changedTab = nextTab !== tab;
    tab = nextTab;
    selected = id;
    syncDirtyState(false);
    render();
    if (changedTab) scrollSelectedIntoView({ block: 'center' });
    if (tab === 'profiles') {
        const target = selected === '__new__' ? $('#form [name=id]') : $('#form [name=label]');
        target?.focus();
    }
    if (!dirty) status('就绪');
}

function renderFilters() {
    const show = tab === 'assets';
    $('#state-filters').hidden = !show;
    if (!show || !data) return;
    $('#state-filters').innerHTML = Object.entries(stateLabels).map(([key, label]) => {
        const count = data.catalog.assets.filter((asset) => key === 'all' || workflow.stateFor(asset.id)?.state === key).length;
        return `<button class="filter-chip" type="button" data-state="${key}" aria-pressed="${key === stateFilter}">${label} <span>${count}</span></button>`;
    }).join('');
    $('#state-filters').querySelectorAll('button').forEach((button) => {
        button.onclick = () => { stateFilter = button.dataset.state; renderFilters(); renderList(); };
    });
}

function renderHeading() {
    const asset = tab === 'assets' && selected !== '__new__' && data?.catalog.assets.find((entry) => entry.id === selected);
    $('#asset-heading').hidden = !asset;
    if (!asset) return;
    const summary = workflow.stateFor(asset.id);
    const published = workflow.state.published[asset.id];
    const stateText = stateLabels[summary?.state] ?? '待读取';
    $('#asset-heading').innerHTML = `
        <div class="asset-topbar__info">
            <span class="badge">${escape(labelFor(asset.profile))}</span>
            <h2 class="asset-topbar__title">${escape(asset.name)}</h2>
            <code class="asset-topbar__id">${escape(asset.id)}</code>
            <span class="badge badge--state-${escape(summary?.state ?? 'ready')}">${escape(stateText)}</span>
            ${summary?.approved ? `<span class="asset-topbar__meta">已选版本：${escape(summary.approved)}</span>` : ''}
            ${published ? `<span class="asset-topbar__meta">已发布：${escape(published.job)}</span>` : ''}
        </div>
        <div class="asset-topbar__actions">
            <button id="copy" class="button button--ghost button--sm" type="button">复制</button>
            <button id="remove" class="button button--danger button--sm" type="button">移除</button>
        </div>`;
    $('#copy').addEventListener('click', async () => {
        if (!await canLeave()) return;
        selected = '__new__';
        render({ ...asset, id: '', name: asset.name + '（副本）' });
        markDirty();
    });
    $('#remove').addEventListener('click', async () => {
        if (busy) return;
        const confirmed = await confirmDialog(
            '移除资产',
            `移除“${asset.name}”？历史图片与任务记录不会删除。`,
            '移除',
            { danger: true }
        );
        if (confirmed) save({ action: 'remove-asset', id: asset.id });
    });
}

function renderAssetListItem(entry, { isCurrent = false, dataAttr = 'data-id', draggable = false } = {}) {
    const thumbJob = workflow.jobsFor(entry.id).find((job) => job.preview);
    const stateKey = workflow.stateFor(entry.id)?.state ?? 'ready';
    const stateText = stateLabels[stateKey] ?? '待生成';
    return `<button class="object-item" type="button" ${dataAttr}="${escape(entry.id)}" aria-current="${isCurrent}"${draggable ? ' draggable="true"' : ''}>
        ${draggable ? '<span class="object-item__drag" aria-hidden="true" title="上下拖动排序">⋮⋮</span>' : ''}
        <span class="object-item__thumb">${thumbJob ? `<img src="${escape(thumbJob.preview)}" alt="" draggable="false">` : '<span class="object-item__placeholder"></span>'}</span>
        <span class="object-item__body">
            <strong class="object-item__name">${escape(entry.name)}</strong>
            <small class="object-item__meta"><span class="state-dot state-dot--${escape(stateKey)}"></span>${escape(stateText)} · ${escape(entry.id)}</small>
        </span>
    </button>`;
}

function renderList() {
    $('#asset-tools').hidden = tab !== 'assets';
    $('#profile-tools').hidden = tab !== 'profiles';
    if (tab === 'colors') {
        $('#list').innerHTML = '';
        return;
    }
    if (tab === 'assets') {
        const query = $('#search').value.trim().toLowerCase();
        const category = $('#category').value;
        const entries = data.catalog.assets.filter((asset) =>
            (stateFilter === 'all' || workflow.stateFor(asset.id)?.state === stateFilter)
            && (category === 'all' || asset.profile === category)
            && `${asset.id} ${asset.name}`.toLowerCase().includes(query)
        );
        $('#list').innerHTML = entries.map((entry) => renderAssetListItem(entry, { isCurrent: entry.id === selected, draggable: true })).join('') || '<p class="empty">没有匹配的资产。</p>';
    } else {
        const entries = Object.entries(data.catalog.profiles).map(([id, profile]) => ({
            id,
            name: labelFor(id),
            meta: `${profile.canvas.join('×')} px · ${data.catalog.assets.filter((a) => a.profile === id).length} 项`
        }));
        $('#list').innerHTML = entries.map((entry) => `
            <button class="object-item object-item--compact" type="button" data-id="${escape(entry.id)}" aria-current="${entry.id === selected}" draggable="true">
                <span class="object-item__drag" aria-hidden="true" title="上下拖动排序">⋮⋮</span>
                <span class="object-item__body">
                    <strong class="object-item__name">${escape(entry.name)}</strong>
                    <small class="object-item__meta">${escape(entry.meta)}</small>
                </span>
            </button>`).join('') || '<p class="empty">暂无风格规格。</p>';
    }
    $('#list').querySelectorAll('button').forEach((btn) => btn.addEventListener('click', () => {
        select(tab, btn.dataset.id);
    }));
}

function actions(submitLabel, isNew = false) {
    return `<div class="inspector-footer">
        ${isNew ? '<button id="cancel-new" class="button button--ghost" type="button">取消</button>' : '<button id="reset" class="button button--ghost" type="button" disabled>撤销修改</button>'}
        <button id="save" class="button button--primary" type="submit" disabled>${submitLabel}</button>
    </div>`;
}

function dimensions(prefix, canvas) {
    return `<div class="dimensions"><label class="dev-field">宽度（px）<input class="setup-field__input" name="${prefix}Width" type="number" min="16" max="3840" step="1" required value="${canvas[0]}"></label><label class="dev-field">高度（px）<input class="setup-field__input" name="${prefix}Height" type="number" min="16" max="3840" step="1" required value="${canvas[1]}"></label></div>`;
}

function assetForm(asset, existing) {
    const profile = data.catalog.profiles[asset.profile];
    const supportedFormats = data.config?.supportedFormats ?? ['image', 'svg'];
    const currentFormat = asset.format ?? data.config?.defaultFormat ?? 'image';
    const formatChoices = supportedFormats.includes(currentFormat) ? supportedFormats : [...supportedFormats, currentFormat];
    const fieldsMarkup = `
        <fieldset class="${existing ? 'step1-spec-fieldset' : 'inspector-form__body'}">
            ${!existing ? `<div class="inspector-form__title"><h2>新建资产</h2></div>` : ''}
            <div class="fields">
                ${!existing ? `<label class="dev-field wide">资产 ID<input class="setup-field__input" name="id" required pattern="[a-z0-9]+([.\\-][a-z0-9]+)*" value="${escape(asset.id)}" placeholder="如 item.potion" title="小写字母、数字、点或连字符"></label>` : `<input type="hidden" name="id" value="${escape(asset.id)}">`}
                <label class="dev-field wide">名称<input class="setup-field__input" name="name" required value="${escape(asset.name)}" placeholder="回复药瓶"></label>
                <label class="dev-field">资产类别<select class="setup-field__input" name="profile">${options(Object.fromEntries(Object.keys(data.catalog.profiles).map((key) => [key, labelFor(key)])), asset.profile)}</select></label>
                <label class="dev-field">图像类型<select class="setup-field__input" name="format">${options(Object.fromEntries(formatChoices.map((key) => [key, formatLabels[key] ?? key])), currentFormat)}</select></label>
                <label class="dev-field wide">详细画面描述<textarea class="setup-field__input" name="brief" required rows="7" placeholder="描述主体、构图、材质与风格…">${escape(asset.brief)}</textarea></label>
                <div class="style-callout wide">
                    <div class="style-callout__head">
                        <a id="edit-profile" class="style-callout__link"></a>
                        <span class="style-callout__spec" id="profile-spec"></span>
                    </div>
                    <div class="style-callout__body">
                        <span class="style-callout__label">共同风格提示词</span>
                        <p id="profile-summary"></p>
                    </div>
                </div>
                <section class="inspector-section wide">
                    <h3 class="inspector-section__title">来源追溯与画布覆盖</h3>
                    <div class="fields inspector-section__grid">
                        <label class="dev-field">设计来源<select class="setup-field__input" name="source">${options(Object.fromEntries(data.sources.map((entry) => [entry.file, entry.file])), asset.source)}</select></label>
                        <label class="dev-field">来源章节（可选）<input class="setup-field__input" name="heading" list="headings" value="${escape(asset.heading)}" placeholder="对应文档标题"><datalist id="headings"></datalist></label>
                        <label class="dev-field check wide"><input name="customCanvas" type="checkbox" ${asset.canvas ? 'checked' : ''}>为这件资产单独设置画布尺寸</label>
                        <div class="wide" id="custom-canvas">${dimensions('canvas', asset.canvas ?? profile?.canvas ?? [512, 512])}</div>
                    </div>
                </section>
            </div>
        </fieldset>`;
    if (!existing) {
        return `<form id="form" class="inspector-form">${fieldsMarkup}${actions('创建资产', true)}</form>`;
    }
    return `
    <div class="step1-layout">
        <div class="step1-body">
            <form id="form" class="step1-spec-form">${fieldsMarkup}</form>
            <div id="task-options-slot" class="step1-task-section"></div>
        </div>
        <div class="inspector-footer inspector-footer--split">
            <div class="inspector-footer__group">
                <button id="reset" class="button button--ghost" type="button" disabled>撤销修改</button>
                <button id="save" class="button button--secondary" type="submit" form="form" disabled>保存需求</button>
            </div>
            <button id="go-step2" class="button button--primary" type="button">下一步：预览与输出 →</button>
        </div>
    </div>`;
}

function renderExportRow(edge, canvasWidth, canvasHeight, canRemove) {
    return `<div class="profile-export-row">
        <input class="setup-field__input profile-export-row__input" name="exportEdge" type="number" min="16" max="3840" step="1" required value="${edge === '' ? '' : escape(edge)}" placeholder="如 64" aria-label="导出长边尺寸（px）">
        <span class="profile-export-row__dims" title="自动计算的导出宽高（px）">${escape(formatExportDimensions(canvasWidth, canvasHeight, Number(edge)))}</span>
        <button type="button" class="button button--ghost button--sm profile-export-row__remove" data-remove-export ${canRemove ? '' : 'disabled'} title="${canRemove ? '删除此尺寸' : '至少保留一项导出尺寸'}">删除</button>
    </div>`;
}

function profileForm(id, profile, existing) {
    const linkedAssets = existing ? data.catalog.assets.filter((asset) => asset.profile === id) : [];
    const nameValue = existing ? (profile.label ?? labelFor(id)) : (profile.label ?? '');
    const [canvasW, canvasH] = profile.canvas;
    return `
    <div class="profile-layout">
        <div class="profile-basic-pane">
            <div class="editor-page-head profile-page-head">
                <div>
                    <p class="kicker">共同风格与规格${existing ? ` / ${escape(id)}` : ' / 新增'}</p>
                    <h2>${existing ? escape(labelFor(id)) : '新建风格规格'}</h2>
                    <p class="help">${existing ? `应用于 ${linkedAssets.length} 件资产` : '设置名称、风格描述、背景、画布与导出尺寸'}</p>
                </div>
                ${existing ? `<button type="button" id="remove-profile" class="button button--danger button--sm" ${linkedAssets.length > 0 ? `disabled title="仍有 ${linkedAssets.length} 件资产使用此风格规格，不可删除"` : ''}>删除</button>` : ''}
            </div>
            <form id="form" class="inspector-form">
                <fieldset class="inspector-form__body">
                    <div class="fields">
                        ${existing
                            ? `<input type="hidden" name="id" value="${escape(id)}"><label class="dev-field wide">名称<input class="setup-field__input" name="label" required value="${escape(nameValue)}" placeholder="如 角色立绘"></label>`
                            : `<label class="dev-field">风格规格 ID<input class="setup-field__input" name="id" required pattern="[a-z0-9]+([.\\-][a-z0-9]+)*" value="" placeholder="如 character-still" title="小写字母、数字或连字符"></label><label class="dev-field">名称<input class="setup-field__input" name="label" required value="${escape(nameValue)}" placeholder="如 角色立绘"></label>`}
                        <label class="dev-field wide">共同风格描述<textarea class="setup-field__input" name="prompt" required rows="6" placeholder="描述此类资产共同遵守的画风、构图与材质要求…">${escape(profile.prompt)}</textarea></label>
                        <label class="dev-field wide">背景类型<select class="setup-field__input" name="background">${options({ transparent: '透明背景', opaque: '完整不透明背景' }, profile.background)}</select></label>
                        <div class="wide profile-canvas-row">
                            <label class="dev-field">宽度（px）<input class="setup-field__input" name="canvasWidth" type="number" min="16" max="3840" step="1" required value="${canvasW}"></label>
                            <label class="dev-field">高度（px）<input class="setup-field__input" name="canvasHeight" type="number" min="16" max="3840" step="1" required value="${canvasH}"></label>
                            <div class="dev-field">
                                <span>宽高比</span>
                                <div id="profile-aspect-ratio" class="profile-ratio-box">${escape(formatAspectRatio(canvasW, canvasH))}</div>
                            </div>
                        </div>
                        <div class="wide profile-exports-section">
                            <div class="profile-exports-head">
                                <span class="profile-exports-label">导出长边尺寸（px）</span>
                                <button type="button" id="add-export-edge" class="button button--secondary button--sm">＋ 添加尺寸</button>
                            </div>
                            <div id="profile-exports-list" class="profile-export-list">
                                ${profile.exports.map((edge) => renderExportRow(edge, canvasW, canvasH, profile.exports.length > 1)).join('')}
                            </div>
                        </div>
                    </div>
                </fieldset>
                ${actions(existing ? '保存风格与规格' : '创建风格规格', !existing)}
            </form>
        </div>
        <aside class="profile-assets-pane" aria-label="使用此风格的资产">
            <div class="profile-assets-pane__head">
                <h3>使用此风格的资产</h3>
                <span class="count-pill">${linkedAssets.length}</span>
            </div>
            <div class="profile-assets-pane__list object-list">
                ${linkedAssets.length
                    ? linkedAssets.map((a) => renderAssetListItem(a, { dataAttr: 'data-jump-asset' })).join('')
                    : `<p class="empty">${existing ? '暂无资产使用此风格规格。' : '创建后可在「资产」页将资产关联到此风格规格。'}</p>`}
            </div>
        </aside>
    </div>`;
}

function renderColorCard(key, value, index, isNew) {
    return `
    <div class="color-card">
        <div class="color-card__swatch" style="background:${escape(value)}" data-swatch></div>
        <div class="color-card__body">
            <div class="color-card__head">
                ${isNew
                    ? `<input class="setup-field__input color-card__key-input" type="text" data-color-key value="${escape(key)}" required pattern="[a-zA-Z0-9]+([._-][a-zA-Z0-9]+)*" placeholder="如 accent" aria-label="配色名称" title="字母、数字、点、下划线或连字符">`
                    : `<input type="hidden" data-color-key value="${escape(key)}"><label class="color-card__name" for="color-${index}">${escape(key)}</label>`}
                <button type="button" class="button button--ghost button--sm color-card__remove" data-remove-color aria-label="删除配色${key ? ` ${escape(key)}` : ''}">删除</button>
            </div>
            <div class="color-inputs">
                <input class="setup-field__input" type="color" value="${escape(value)}" data-color-picker aria-label="${key ? `${escape(key)} ` : ''}取色器">
                <input class="setup-field__input" type="text" id="color-${index}" data-color-hex value="${escape(value)}" required pattern="#[0-9a-fA-F]{6}" aria-label="${key ? `${escape(key)} ` : ''}色值">
            </div>
        </div>
    </div>`;
}

function colorsForm() {
    const entries = Object.entries(data.colors);
    const swatches = entries.map(([key, value]) => `<span class="palette-strip__item" style="background:${escape(value)}" title="${escape(key)}: ${escape(value)}"></span>`).join('');
    return `
    <div class="colors-workspace">
        <div class="editor-page-head colors-page-head">
            <div>
                <p class="kicker">项目配色 / DESIGN.md</p>
                <h2>配色规范</h2>
            </div>
            <button type="button" id="add-color" class="button button--primary button--sm">＋ 新增配色</button>
        </div>
        <div class="palette-strip" id="palette-strip" aria-hidden="true">${swatches}</div>
        <form id="form" class="inspector-form">
            <fieldset class="inspector-form__body">
                <div class="color-grid" id="color-grid">${entries.length
                    ? entries.map(([key, value], index) => renderColorCard(key, value, index, false)).join('')
                    : '<p class="empty wide" id="colors-empty">暂无配色，点击右上角「＋ 新增配色」添加。</p>'}
                </div>
            </fieldset>
            ${actions('保存配色')}
        </form>
    </div>`;
}

function render(draft) {
    document.querySelectorAll('[data-tab]').forEach((btn) => btn.setAttribute('aria-pressed', String(btn.dataset.tab === tab)));

    const isColors = tab === 'colors';
    $('#library-rail').hidden = isColors;
    $('#workbench-layout').classList.toggle('workbench-layout--full', isColors);

    let asset;
    if (tab === 'assets') {
        if (selected !== '__new__' && !data.catalog.assets.some((entry) => entry.id === selected)) selected = data.catalog.assets[0]?.id ?? '__new__';
        const profile = data.catalog.profiles.item ? 'item' : Object.keys(data.catalog.profiles)[0];
        const preferredSource = data.config?.defaultSource;
        const defaultSource = preferredSource && data.sources.some((entry) => entry.file === preferredSource)
            ? preferredSource
            : (data.sources[0]?.file ?? 'DESIGN.md');
        const defaultFormat = data.config?.defaultFormat ?? 'image';
        asset = draft ?? data.catalog.assets.find((entry) => entry.id === selected) ?? { id: '', name: '', profile, format: defaultFormat, source: defaultSource, brief: '' };
        $('#panel').innerHTML = assetForm(asset, selected !== '__new__');
    } else if (tab === 'profiles') {
        if (selected !== '__new__' && !Object.hasOwn(data.catalog.profiles, selected)) selected = Object.keys(data.catalog.profiles)[0] ?? '__new__';
        const profile = data.catalog.profiles[selected] ?? { style: '', label: '', prompt: '', canvas: [512, 512], background: 'opaque', exports: [64, 128] };
        $('#panel').innerHTML = profileForm(selected, profile, selected !== '__new__');
    } else {
        $('#panel').innerHTML = colorsForm();
    }

    const showWorkflow = tab === 'assets' && selected !== '__new__';
    $('#workflow-panel').hidden = !showWorkflow;
    $('#workspace-body').classList.toggle('workbench-split--single', !showWorkflow);
    if (showWorkflow) workflow.render(asset);
    setInspectorTab(showWorkflow ? inspectorTab : 'step1');

    renderList();
    renderFilters();
    renderHeading();

    const url = new URL(location.href);
    url.search = '';
    url.searchParams.set('tab', tab);
    if (tab !== 'colors') url.searchParams.set(tab === 'assets' ? 'asset' : 'profile', selected);
    history.replaceState(null, '', url);

    const form = $('#form');
    form.addEventListener('input', markDirty);
    form.addEventListener('change', markDirty);
    $('#reset')?.addEventListener('click', async () => {
        if (await canLeave()) { syncDirtyState(false); render(); status('已撤销修改'); }
    });
    $('#cancel-new')?.addEventListener('click', async () => {
        selected = tab === 'profiles'
            ? (Object.keys(data.catalog.profiles)[0] ?? '__new__')
            : (data.catalog.assets[0]?.id ?? '__new__');
        syncDirtyState(false);
        render();
    });
    $('#go-step2')?.addEventListener('click', () => setInspectorTab('step2'));

    if (tab === 'assets') {
        const sync = () => {
            workflow.setActiveFormat(form.elements.format.value);
            const profile = data.catalog.profiles[form.elements.profile.value];
            const custom = form.elements.customCanvas.checked;
            $('#custom-canvas').hidden = !custom;
            form.elements.canvasWidth.disabled = !custom;
            form.elements.canvasHeight.disabled = !custom;
            if (!custom && profile) { form.elements.canvasWidth.value = profile.canvas[0]; form.elements.canvasHeight.value = profile.canvas[1]; }
            const source = data.sources.find((entry) => entry.file === form.elements.source.value);
            $('#headings').innerHTML = (source?.headings ?? []).map((heading) => `<option value="${escape(heading)}"></option>`).join('');
            const profileId = form.elements.profile.value;
            $('#edit-profile').textContent = profileId ? `共同风格 · ${labelFor(profileId)} ↗` : '共同风格 ↗';
            $('#edit-profile').href = profileId ? `${basePath}?tab=profiles&profile=${encodeURIComponent(profileId)}` : `${basePath}?tab=profiles`;
            $('#profile-spec').textContent = profile ? `${profile.canvas.join('×')} px · 导出 ${profile.exports.join('/')} px · ${profile.background === 'transparent' ? '透明' : '不透明'}` : '未选择风格规格';
            $('#profile-summary').textContent = profile?.prompt ?? '';
        };
        form.addEventListener('change', () => {
            sync();
            if (showWorkflow) workflow.onSpecDraftChange?.();
        });
        sync();
        $('#edit-profile').addEventListener('click', (event) => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            select('profiles', form.elements.profile.value);
        });
    } else if (tab === 'profiles') {
        const exportsList = $('#profile-exports-list');
        const ratioEl = $('#profile-aspect-ratio');
        const syncProfileDimensions = () => {
            const w = Number(form.elements.canvasWidth.value);
            const h = Number(form.elements.canvasHeight.value);
            if (ratioEl) ratioEl.textContent = formatAspectRatio(w, h);
            const rows = [...exportsList.querySelectorAll('.profile-export-row')];
            const canRemove = rows.length > 1;
            for (const row of rows) {
                const input = row.querySelector('[name="exportEdge"]');
                const dims = row.querySelector('.profile-export-row__dims');
                const removeBtn = row.querySelector('[data-remove-export]');
                if (input && dims) {
                    input.setCustomValidity('');
                    dims.textContent = formatExportDimensions(w, h, Number(input.value));
                }
                if (removeBtn) {
                    removeBtn.disabled = !canRemove;
                    removeBtn.title = canRemove ? '删除此尺寸' : '至少保留一项导出尺寸';
                }
            }
        };
        form.elements.canvasWidth.addEventListener('input', syncProfileDimensions);
        form.elements.canvasHeight.addEventListener('input', syncProfileDimensions);
        exportsList?.addEventListener('input', (event) => {
            if (event.target.matches('[name="exportEdge"]')) {
                syncProfileDimensions();
            }
        });
        exportsList?.addEventListener('click', (event) => {
            const removeBtn = event.target.closest('[data-remove-export]');
            if (!removeBtn) return;
            const rows = exportsList.querySelectorAll('.profile-export-row');
            if (rows.length <= 1) return;
            removeBtn.closest('.profile-export-row')?.remove();
            syncProfileDimensions();
            markDirty();
        });
        $('#add-export-edge')?.addEventListener('click', () => {
            const existingEdges = new Set([...exportsList.querySelectorAll('[name="exportEdge"]')].map((el) => Number(el.value)));
            const suggested = [32, 48, 64, 96, 128, 256, 512, 1024].find((value) => !existingEdges.has(value)) ?? '';
            const w = Number(form.elements.canvasWidth.value);
            const h = Number(form.elements.canvasHeight.value);
            exportsList.insertAdjacentHTML('beforeend', renderExportRow(suggested, w, h, true));
            syncProfileDimensions();
            markDirty();
            const inputs = exportsList.querySelectorAll('[name="exportEdge"]');
            inputs[inputs.length - 1]?.focus();
        });
        $('#remove-profile')?.addEventListener('click', async () => {
            if (busy || selected === '__new__') return;
            const confirmed = await confirmDialog(
                '删除风格规格',
                `确认删除“${labelFor(selected)}”（${selected}）？此操作不可撤销。`,
                '删除',
                { danger: true }
            );
            if (confirmed) save({ action: 'remove-profile', id: selected });
        });
        $('#panel').querySelectorAll('[data-jump-asset]').forEach((btn) => {
            btn.addEventListener('click', () => select('assets', btn.dataset.jumpAsset));
        });
    } else if (tab === 'colors') {
        const colorGrid = $('#color-grid');
        const paletteStrip = $('#palette-strip');
        let nextColorIndex = colorGrid ? colorGrid.querySelectorAll('.color-card').length : 0;
        const syncPaletteStrip = () => {
            if (!paletteStrip || !colorGrid) return;
            const cards = [...colorGrid.querySelectorAll('.color-card')];
            paletteStrip.innerHTML = cards.map((card) => {
                const key = card.querySelector('[data-color-key]')?.value.trim() || '未命名';
                const hex = card.querySelector('[data-color-hex]')?.value.trim();
                const bg = /^#[0-9a-f]{6}$/i.test(hex) ? hex : 'transparent';
                return `<span class="palette-strip__item" style="background:${escape(bg)}" title="${escape(key)}: ${escape(hex)}"></span>`;
            }).join('');
        };
        colorGrid?.addEventListener('input', (event) => {
            const card = event.target.closest('.color-card');
            if (!card) return;
            const picker = card.querySelector('[data-color-picker]');
            const hexInput = card.querySelector('[data-color-hex]');
            const swatch = card.querySelector('[data-swatch]');
            if (event.target === picker && hexInput) {
                hexInput.value = picker.value.toUpperCase();
                if (swatch) swatch.style.background = hexInput.value;
                syncPaletteStrip();
            } else if (event.target === hexInput && picker) {
                if (/^#[0-9a-f]{6}$/i.test(hexInput.value)) {
                    picker.value = hexInput.value;
                    if (swatch) swatch.style.background = hexInput.value;
                    syncPaletteStrip();
                }
            } else if (event.target.matches('[data-color-key]')) {
                event.target.setCustomValidity('');
                syncPaletteStrip();
            }
        });
        colorGrid?.addEventListener('click', (event) => {
            const removeBtn = event.target.closest('[data-remove-color]');
            if (!removeBtn) return;
            removeBtn.closest('.color-card')?.remove();
            if (!colorGrid.querySelector('.color-card')) {
                colorGrid.innerHTML = '<p class="empty wide" id="colors-empty">暂无配色，点击右上角「＋ 新增配色」添加。</p>';
            }
            syncPaletteStrip();
            markDirty();
        });
        $('#add-color')?.addEventListener('click', () => {
            if (!colorGrid) return;
            $('#colors-empty')?.remove();
            colorGrid.insertAdjacentHTML('beforeend', renderColorCard('', '#63BDE6', nextColorIndex++, true));
            syncPaletteStrip();
            markDirty();
            const keys = colorGrid.querySelectorAll('[data-color-key]');
            keys[keys.length - 1]?.focus();
        });
    }

    form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (busy) return;
        const values = Object.fromEntries(new FormData(form));
        const canvas = [Number(values.canvasWidth), Number(values.canvasHeight)];
        if (tab === 'assets') {
            save(assetChange(form));
        } else if (tab === 'profiles') {
            const exportInputs = [...form.querySelectorAll('[name="exportEdge"]')];
            const seen = new Set();
            for (const input of exportInputs) {
                input.setCustomValidity('');
                const edge = Number(input.value);
                if (seen.has(edge)) {
                    input.setCustomValidity('导出长边尺寸不能重复');
                    form.reportValidity();
                    return;
                }
                seen.add(edge);
            }
            const exports = exportInputs.map((input) => Number(input.value));
            const isCreate = selected === '__new__';
            const profileId = isCreate ? values.id.trim() : selected;
            const baseProfile = isCreate ? { style: profileId } : data.catalog.profiles[selected];
            save({
                action: 'save-profile',
                originalId: isCreate ? null : selected,
                id: profileId,
                profile: {
                    ...baseProfile,
                    label: values.label.trim(),
                    prompt: values.prompt.trim(),
                    canvas,
                    background: values.background,
                    exports
                }
            });
        } else {
            const colors = {};
            const cards = [...form.querySelectorAll('.color-card')];
            for (const card of cards) {
                const keyInput = card.querySelector('[data-color-key]');
                const hexInput = card.querySelector('[data-color-hex]');
                if (!keyInput || !hexInput) continue;
                keyInput.setCustomValidity('');
                const key = keyInput.value.trim();
                if (Object.hasOwn(colors, key)) {
                    keyInput.setCustomValidity('配色名称不能重复');
                    form.reportValidity();
                    return;
                }
                colors[key] = hexInput.value.trim();
            }
            save({ action: 'save-colors', colors });
        }
    });
    if ((tab === 'assets' || tab === 'profiles') && selected === '__new__') markDirty();
}

function assetChange(form) {
    const values = Object.fromEntries(new FormData(form));
    const asset = { id: values.id.trim(), name: values.name.trim(), profile: values.profile, format: values.format, source: values.source, brief: values.brief.trim() };
    if (values.heading.trim()) asset.heading = values.heading.trim();
    if (values.customCanvas) asset.canvas = [Number(values.canvasWidth), Number(values.canvasHeight)];
    return { action: 'save-asset', originalId: selected === '__new__' ? null : selected, asset };
}

document.querySelectorAll('[data-tab]').forEach((btn) => btn.addEventListener('click', () => {
    if (!data) return;
    const profile = tab === 'assets' ? $('#form [name=profile]')?.value : tab === 'profiles' ? selected : null;
    select(btn.dataset.tab, btn.dataset.tab === 'profiles' ? profile : null);
}));

document.querySelectorAll('[data-inspector]').forEach((btn) => btn.addEventListener('click', () => {
    if (!data || tab !== 'assets' || selected === '__new__') return;
    setInspectorTab(btn.dataset.inspector);
}));

async function fetchExportAsset(target) {
    const { asset, jobId, format } = target;
    let ext = format === 'svg' ? 'svg' : 'png';
    let response = format === 'svg'
        ? await fetch(`${basePath}/source?job=${encodeURIComponent(jobId)}`)
        : await fetch(`${basePath}/image?job=${encodeURIComponent(jobId)}&edge=original`);
    if (format === 'svg' && response.status === 404) {
        ext = 'png';
        response = await fetch(`${basePath}/image?job=${encodeURIComponent(jobId)}&edge=original`);
    }
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return { filename: `${asset.id}.${ext}`, response };
}

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function exportSelectedCategory() {
    if (!data || busy || workflow.busy) return;
    const category = $('#category')?.value || 'all';
    const categoryLabel = category === 'all' ? '全部类别' : labelFor(category);
    const matchingAssets = data.catalog.assets.filter((asset) => category === 'all' || asset.profile === category);
    if (!matchingAssets.length) {
        const msg = `「${categoryLabel}」暂无资产`;
        status(msg);
        showMessage(msg, 'warn');
        return;
    }
    const exportTargets = [];
    let skippedCount = 0;
    for (const asset of matchingAssets) {
        const approvedId = workflow.stateFor(asset.id)?.approved;
        if (!approvedId) {
            skippedCount += 1;
            continue;
        }
        const job = workflow.jobsFor(asset.id).find((entry) => entry.id === approvedId);
        exportTargets.push({ asset, jobId: approvedId, format: job?.spec?.format ?? asset.format ?? 'image' });
    }
    if (!exportTargets.length) {
        const msg = `「${categoryLabel}」暂无可导出的已保存资产`;
        status(msg);
        showMessage(msg, 'warn');
        return;
    }

    const canPickDirectory = typeof window.showDirectoryPicker === 'function';
    let dirHandle = null;
    if (canPickDirectory) {
        try {
            dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        } catch (error) {
            if (error?.name === 'AbortError') return;
            status(`选择目录失败：${error.message}`, 'error');
            showMessage(`选择目录失败：${error.message}`, 'error', 4000);
            return;
        }
    }

    const exportBtn = $('#export-category');
    const originalLabel = exportBtn?.textContent ?? '导出';
    if (exportBtn) {
        exportBtn.disabled = true;
        exportBtn.textContent = canPickDirectory ? '导出中…' : '打包中…';
    }
    let exportedCount = 0;
    const failedAssets = [];
    const zipEntries = [];
    try {
        for (const target of exportTargets) {
            try {
                const { filename, response } = await fetchExportAsset(target);
                if (dirHandle) {
                    const blob = await response.blob();
                    const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
                    const writable = await fileHandle.createWritable();
                    await writable.write(blob);
                    await writable.close();
                } else {
                    const bytes = new Uint8Array(await response.arrayBuffer());
                    zipEntries.push({ name: filename, data: bytes });
                }
                exportedCount += 1;
            } catch (error) {
                failedAssets.push(`${target.asset.id}（${error.message}）`);
            }
        }
        let targetText;
        if (dirHandle) {
            targetText = `已导出 ${exportedCount} 个资产到${dirHandle.name ? `「${dirHandle.name}」` : '所选目录'}`;
        } else {
            const zipFilename = `${category === 'all' ? 'all-assets' : category}.zip`;
            if (exportedCount > 0) {
                const zipBytes = createStoreZip(zipEntries);
                downloadBlob(new Blob([zipBytes], { type: 'application/zip' }), zipFilename);
            }
            targetText = exportedCount > 0
                ? `已打包导出 ${exportedCount} 个资产为「${zipFilename}」`
                : '导出失败，未生成压缩包';
        }
        const parts = [targetText];
        if (skippedCount > 0) parts.push(`跳过 ${skippedCount} 个未保存或已过期`);
        if (failedAssets.length > 0) parts.push(`失败 ${failedAssets.length} 个`);
        const summary = parts.join('，');
        const kind = failedAssets.length > 0 ? (exportedCount > 0 ? 'warn' : 'error') : (exportedCount > 0 ? 'success' : 'warn');
        status(summary, kind === 'warn' ? '' : kind);
        showMessage(summary, kind, failedAssets.length > 0 ? 4500 : 3000);
    } finally {
        if (exportBtn) {
            exportBtn.disabled = false;
            exportBtn.textContent = originalLabel;
        }
    }
}

$('#add').addEventListener('click', async () => { if (data && await canLeave()) select('assets', '__new__'); });
$('#add-profile').addEventListener('click', async () => { if (data && await canLeave()) select('profiles', '__new__'); });
$('#search').addEventListener('input', () => { if (data) renderList(); });
$('#category').addEventListener('change', () => { if (data) renderList(); });
$('#export-category')?.addEventListener('click', exportSelectedCategory);
$('#reload').addEventListener('click', async () => { if (await canLeave()) load(); });

let dragState = null;
const listEl = $('#list');
const clearDropIndicators = () => {
    listEl.querySelectorAll('.object-item--dragging, .object-item--drop-before, .object-item--drop-after')
        .forEach((el) => el.classList.remove('object-item--dragging', 'object-item--drop-before', 'object-item--drop-after'));
};
listEl.addEventListener('dragstart', (event) => {
    if (busy || workflow.busy || !['assets', 'profiles'].includes(tab)) {
        event.preventDefault();
        return;
    }
    const item = event.target.closest('.object-item[draggable="true"]');
    if (!item) return;
    dragState = { id: item.dataset.id, kind: tab, targetId: null, insertAfter: false };
    item.classList.add('object-item--dragging');
    if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', item.dataset.id);
    }
});
listEl.addEventListener('dragover', (event) => {
    if (!dragState || dragState.kind !== tab) return;
    const target = event.target.closest('.object-item[draggable="true"]');
    if (!target) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (target.dataset.id === dragState.id) {
        listEl.querySelectorAll('.object-item--drop-before, .object-item--drop-after')
            .forEach((el) => el.classList.remove('object-item--drop-before', 'object-item--drop-after'));
        dragState.targetId = null;
        return;
    }
    const rect = target.getBoundingClientRect();
    const insertAfter = event.clientY > rect.top + rect.height / 2;
    if (dragState.targetId === target.dataset.id && dragState.insertAfter === insertAfter) return;
    listEl.querySelectorAll('.object-item--drop-before, .object-item--drop-after')
        .forEach((el) => el.classList.remove('object-item--drop-before', 'object-item--drop-after'));
    target.classList.add(insertAfter ? 'object-item--drop-after' : 'object-item--drop-before');
    dragState.targetId = target.dataset.id;
    dragState.insertAfter = insertAfter;
});
listEl.addEventListener('drop', (event) => {
    if (!dragState || dragState.kind !== tab) return;
    event.preventDefault();
    const { id: draggedId, targetId, insertAfter, kind } = dragState;
    clearDropIndicators();
    dragState = null;
    if (!targetId || draggedId === targetId) return;
    const visibleIds = [...listEl.querySelectorAll('.object-item[data-id]')].map((el) => el.dataset.id);
    const fromIndex = visibleIds.indexOf(draggedId);
    const toIndex = visibleIds.indexOf(targetId);
    if (fromIndex < 0 || toIndex < 0) return;
    const reorderedVisible = [...visibleIds];
    const [moved] = reorderedVisible.splice(fromIndex, 1);
    const targetPos = reorderedVisible.indexOf(targetId);
    reorderedVisible.splice(insertAfter ? targetPos + 1 : targetPos, 0, moved);
    if (JSON.stringify(reorderedVisible) === JSON.stringify(visibleIds)) return;
    const fullIds = kind === 'assets'
        ? data.catalog.assets.map((entry) => entry.id)
        : Object.keys(data.catalog.profiles);
    saveReorder(kind, mergeReorderedIds(fullIds, reorderedVisible));
});
listEl.addEventListener('dragend', () => {
    clearDropIndicators();
    dragState = null;
});
listEl.addEventListener('keydown', (event) => {
    if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key) || !['assets', 'profiles'].includes(tab)) return;
    const item = event.target.closest('.object-item[data-id]');
    if (!item) return;
    event.preventDefault();
    const visibleIds = [...listEl.querySelectorAll('.object-item[data-id]')].map((el) => el.dataset.id);
    const index = visibleIds.indexOf(item.dataset.id);
    const nextIndex = event.key === 'ArrowUp' ? index - 1 : index + 1;
    if (index < 0 || nextIndex < 0 || nextIndex >= visibleIds.length) return;
    const reorderedVisible = [...visibleIds];
    [reorderedVisible[index], reorderedVisible[nextIndex]] = [reorderedVisible[nextIndex], reorderedVisible[index]];
    const fullIds = tab === 'assets'
        ? data.catalog.assets.map((entry) => entry.id)
        : Object.keys(data.catalog.profiles);
    saveReorder(tab, mergeReorderedIds(fullIds, reorderedVisible)).then(() => {
        listEl.querySelector(`.object-item[data-id="${CSS.escape(item.dataset.id)}"]`)?.focus();
    });
});
window.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!busy && dirty && $('#form')) $('#form').requestSubmit();
    }
});
window.addEventListener('beforeunload', (event) => { if (dirty || busy) { event.preventDefault(); event.returnValue = ''; } });

load();
workflow.inspectCli();
setInterval(() => { if (data && !busy && !workflow.busy) workflow.refresh().catch((error) => status(`状态更新失败：${error.message}`, 'error')); }, 3000);

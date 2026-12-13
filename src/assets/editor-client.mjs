import { createWorkflowUI, stateLabels } from './workflow.js';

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

const labelFor = (profileId) => data?.catalog?.profiles?.[profileId]?.label ?? data?.config?.profileLabels?.[profileId] ?? profileId;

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
        $('#category').innerHTML = '<option value="all">全部类别</option>' + options(Object.fromEntries(Object.keys(data.catalog.profiles).map((key) => [key, labelFor(key)])));
        await workflow.refresh(true);
        render();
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
        await workflow.refresh(true);
        render();
        status(change.action === 'remove-asset' ? '已移除' : '已保存', 'success');
        return true;
    } catch (error) { status(error.message, 'error'); return false; }
    finally { busy = false; const fs = $('#form fieldset'); if (fs) fs.disabled = false; }
}

async function select(nextTab, id) {
    if (!await canLeave()) return;
    tab = nextTab;
    selected = id;
    syncDirtyState(false);
    render();
    if (tab === 'profiles') $('#form [name=prompt]')?.focus();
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

function renderList() {
    $('#asset-tools').hidden = tab !== 'assets';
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
        $('#list').innerHTML = entries.map((entry) => {
            const thumbJob = workflow.jobsFor(entry.id).find((job) => job.preview);
            const stateKey = workflow.stateFor(entry.id)?.state ?? 'ready';
            const stateText = stateLabels[stateKey] ?? '待生成';
            return `<button class="object-item" type="button" data-id="${escape(entry.id)}" aria-current="${entry.id === selected}">
                <span class="object-item__thumb">${thumbJob ? `<img src="${escape(thumbJob.preview)}" alt="">` : '<span class="object-item__placeholder"></span>'}</span>
                <span class="object-item__body">
                    <strong class="object-item__name">${escape(entry.name)}</strong>
                    <small class="object-item__meta"><span class="state-dot state-dot--${escape(stateKey)}"></span>${escape(stateText)} · ${escape(entry.id)}</small>
                </span>
            </button>`;
        }).join('') || '<p class="empty">没有匹配的资产。</p>';
    } else {
        const entries = Object.entries(data.catalog.profiles).map(([id, profile]) => ({
            id,
            name: labelFor(id),
            meta: `${profile.canvas.join('×')} px · ${data.catalog.assets.filter((a) => a.profile === id).length} 项`
        }));
        $('#list').innerHTML = entries.map((entry) => `
            <button class="object-item object-item--compact" type="button" data-id="${escape(entry.id)}" aria-current="${entry.id === selected}">
                <span class="object-item__body">
                    <strong class="object-item__name">${escape(entry.name)}</strong>
                    <small class="object-item__meta">${escape(entry.meta)}</small>
                </span>
            </button>`).join('') || '<p class="empty">暂无类别。</p>';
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
                        <div class="wide" id="custom-canvas">${dimensions('canvas', asset.canvas ?? profile.canvas)}</div>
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

function profileForm(id, profile) {
    const linkedAssets = data.catalog.assets.filter((asset) => asset.profile === id);
    return `
    <div class="editor-page-head">
        <p class="kicker">共同风格与规格 / ${escape(id)}</p>
        <h2>${escape(labelFor(id))}</h2>
        <p class="help">应用于 ${linkedAssets.length} 件资产</p>
    </div>
    <form id="form" class="inspector-form">
        <fieldset class="inspector-form__body">
            <div class="fields">
                <label class="dev-field wide">共同风格描述<textarea class="setup-field__input" name="prompt" required rows="7">${escape(profile.prompt)}</textarea></label>
                <div class="wide">${dimensions('canvas', profile.canvas)}</div>
                <label class="dev-field">背景<select class="setup-field__input" name="background">${options({ transparent: '透明背景', opaque: '完整不透明背景' }, profile.background)}</select></label>
                <label class="dev-field">导出长边尺寸（px）<input class="setup-field__input" name="exports" required value="${escape(profile.exports.join(', '))}" placeholder="32, 48, 64, 96"></label>
                ${linkedAssets.length ? `<div class="wide linked-assets"><span class="setup-field__label">使用此风格的资产（${linkedAssets.length}）</span><div class="chip-list">${linkedAssets.map((a) => `<button type="button" class="filter-chip" data-jump-asset="${escape(a.id)}">${escape(a.name)}</button>`).join('')}</div></div>` : ''}
            </div>
        </fieldset>
        ${actions('保存风格与规格')}
    </form>`;
}

function colorsForm() {
    const swatches = Object.entries(data.colors).map(([key, value]) => `<span class="palette-strip__item" style="background:${escape(value)}" title="${escape(key)}: ${escape(value)}"></span>`).join('');
    return `
    <div class="colors-workspace">
        <div class="editor-page-head">
            <p class="kicker">项目配色 / DESIGN.md</p>
            <h2>配色规范</h2>
        </div>
        <div class="palette-strip" aria-hidden="true">${swatches}</div>
        <form id="form" class="inspector-form">
            <fieldset class="inspector-form__body">
                <div class="color-grid">${Object.entries(data.colors).map(([key, value], index) => `
                    <div class="color-card">
                        <div class="color-card__swatch" style="background:${escape(value)}" data-swatch="${index}"></div>
                        <div class="color-card__body">
                            <label class="color-card__name" for="color-${index}">${escape(key)}</label>
                            <div class="color-inputs">
                                <input class="setup-field__input" type="color" value="${escape(value)}" data-color="${index}" aria-label="${escape(key)} 取色器">
                                <input class="setup-field__input" type="text" id="color-${index}" name="${escape(key)}" value="${escape(value)}" required pattern="#[0-9a-fA-F]{6}" aria-label="${escape(key)} 色值">
                            </div>
                        </div>
                    </div>`).join('')}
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
        if (!Object.hasOwn(data.catalog.profiles, selected)) selected = Object.keys(data.catalog.profiles)[0];
        $('#panel').innerHTML = profileForm(selected, data.catalog.profiles[selected]);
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
        selected = data.catalog.assets[0]?.id ?? '__new__';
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
            if (!custom) { form.elements.canvasWidth.value = profile.canvas[0]; form.elements.canvasHeight.value = profile.canvas[1]; }
            const source = data.sources.find((entry) => entry.file === form.elements.source.value);
            $('#headings').innerHTML = (source?.headings ?? []).map((heading) => `<option value="${escape(heading)}"></option>`).join('');
            const profileId = form.elements.profile.value;
            $('#edit-profile').textContent = `共同风格 · ${labelFor(profileId)} ↗`;
            $('#edit-profile').href = `${basePath}?tab=profiles&profile=${encodeURIComponent(profileId)}`;
            $('#profile-spec').textContent = `${profile.canvas.join('×')} px · 导出 ${profile.exports.join('/')} px · ${profile.background === 'transparent' ? '透明' : '不透明'}`;
            $('#profile-summary').textContent = profile.prompt;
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
        form.querySelectorAll('[data-jump-asset]').forEach((btn) => {
            btn.addEventListener('click', () => select('assets', btn.dataset.jumpAsset));
        });
    } else if (tab === 'colors') {
        form.querySelectorAll('[data-color]').forEach((picker) => {
            const idx = picker.dataset.color;
            const text = $(`#color-${idx}`);
            const swatch = form.querySelector(`[data-swatch="${idx}"]`);
            picker.addEventListener('input', () => {
                text.value = picker.value.toUpperCase();
                if (swatch) swatch.style.background = text.value;
            });
            text.addEventListener('input', () => {
                if (/^#[0-9a-f]{6}$/i.test(text.value)) {
                    picker.value = text.value;
                    if (swatch) swatch.style.background = text.value;
                }
            });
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
            save({ action: 'save-profile', id: selected, profile: { ...data.catalog.profiles[selected], prompt: values.prompt.trim(), canvas, background: values.background, exports: values.exports.trim().split(/[,，\s]+/).map(Number) } });
        } else {
            save({ action: 'save-colors', colors: values });
        }
    });
    if (tab === 'assets' && selected === '__new__') markDirty();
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

$('#add').addEventListener('click', async () => { if (data && await canLeave()) select('assets', '__new__'); });
$('#search').addEventListener('input', () => { if (data) renderList(); });
$('#category').addEventListener('change', () => { if (data) renderList(); });
$('#reload').addEventListener('click', async () => { if (await canLeave()) load(); });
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

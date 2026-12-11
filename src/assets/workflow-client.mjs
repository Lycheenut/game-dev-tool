const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const stateLabels = { all: '全部', ready: '待生成', running: '生成中', review: '待选择', approved: '已保存', issue: '需处理' };
const jobLabels = { prepared: '待生成', queued: '排队中', running: '生成中', candidate: '候选', approved: '已保存', rejected: '历史退回', unknown: '结果待核对', failed: '技术失败' };
const formatLabels = { image: '文生图', svg: '生成 SVG' };
const backdrops = [
    ['checker', '棋盘'],
    ['white', '白底'],
    ['black', '黑底'],
    ['game', '游戏底'],
    ['gray', '灰度'],
    ['silhouette', '剪影']
];
const options = (items, value) => items.map(([id, name]) => `<option value="${escape(id)}" ${id === value ? 'selected' : ''}>${escape(name)}</option>`).join('');

export function createWorkflowUI({ basePath = '/dev/assets', getData, onChange, onRequestRefine, beforeGenerate, canSaveVersion, notify, confirm: confirmFn }) {
    const normalizedBase = basePath.replace(/\/$/, '');
    const imageUrl = (job, edge) => `${normalizedBase}/image?job=${encodeURIComponent(job.id)}&edge=${edge}`;
    let state = { jobs: [], states: {}, masters: {}, published: {} }, asset, busy = false, cli = null, lastSnapshot = '', activeRoute = 'codex';
    const drafts = new Map();
    const stagePanel = document.querySelector('#workflow-panel');
    const genPanel = document.querySelector('#generation-panel');
    const cliPill = document.querySelector('#cli-pill');
    const genDot = document.querySelector('#gen-active-dot');

    const askConfirm = confirmFn ?? (async (_title, message) => window.confirm(message));

    const draftFor = (id) => {
        if (!drafts.has(id)) drafts.set(id, { correction: '', parent: '', backdrop: 'checker', sizesOpen: false, historyOpen: false });
        return drafts.get(id);
    };
    const jobsFor = (id) => state.jobs.filter((job) => job.spec.assetId === id).reverse();

    const cliMeta = (id) => (getData()?.config?.clis ?? []).find((entry) => entry.id === id);

    function setActiveRoute(route) {
        if (route) activeRoute = route;
        updateCliPill();
    }

    function updateCliPill() {
        if (!cliPill) return;
        const meta = cliMeta(activeRoute);
        if (meta && !meta.hasStatus) {
            cliPill.hidden = true;
            return;
        }
        cliPill.hidden = false;
        const info = cli ? (cli.providers?.[activeRoute] ?? (activeRoute === 'codex' ? cli : null)) : null;
        const name = meta?.label ?? activeRoute;
        const labels = meta?.statusLabels ?? {
            checking: `检查 ${name}…`,
            ready: `${name} 就绪`,
            unready: `${name} 未就绪`,
            readyHint: `${name} 可用`,
            unreadyHint: `请先完成本机 ${name} 登录`
        };
        if (!info) {
            cliPill.className = 'cli-pill';
            cliPill.textContent = labels.checking;
            cliPill.title = `点击重新检查 ${name} 状态`;
        } else if (info.authenticated) {
            cliPill.className = 'cli-pill cli-pill--ok';
            cliPill.textContent = labels.ready;
            cliPill.title = `${info.version ? `${info.version} · ` : ''}${labels.readyHint}（点击重新检查）`;
        } else {
            cliPill.className = 'cli-pill cli-pill--warn';
            cliPill.textContent = labels.unready;
            cliPill.title = `${info.error ?? labels.unreadyHint}（点击重新检查）`;
        }
        cliPill.onclick = inspectCli;
    }

    async function request(body) {
        const response = await fetch(`${normalizedBase}/api/workflow`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        return result;
    }

    async function refresh(force = false) {
        const result = await request();
        const serialized = JSON.stringify(result);
        if (!force && serialized === lastSnapshot) return;
        state = result;
        lastSnapshot = serialized;
        onChange();
        if (asset && !stagePanel.hidden && !busy) render(asset);
    }

    async function inspectCli() {
        updateCliPill();
        try {
            const response = await fetch(`${normalizedBase}/api/status`);
            cli = await response.json();
        } catch (error) { cli = { error: error.message }; }
        updateCliPill();
        if (asset && !stagePanel.hidden && !busy) render(asset);
    }

    async function perform(body, after) {
        if (busy) return;
        busy = true;
        stagePanel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        genPanel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        try {
            if (typeof body === 'function') body = await body();
            if (!body) return;
            const result = await request(body);
            await refresh(true);
            busy = false;
            after?.(result);
        } catch (error) {
            notify(error.message, 'error');
        } finally {
            busy = false;
            if (asset && !stagePanel.hidden) render(asset);
        }
    }

    function history(job) {
        const hasStyleRef = job.spec.references.some((reference) => reference.role === 'style-reference');
        return `<details class="job-record"><summary>${escape(job.name)} · ${escape(jobLabels[job.displayStatus])} · ${escape(job.createdAt)}</summary>
            <p class="job-id">${escape(job.id)}</p><p>方式：${escape(formatLabels[job.spec.format ?? 'image'] ?? job.spec.format)} · ${escape(cliMeta(job.spec.route)?.label ?? job.spec.route)} · ${job.spec.stage === 'production' ? '交付候选' : '视觉探索'}</p>
            ${hasStyleRef ? '<p>风格参考：已附加参考快照</p>' : ''}
            ${job.approval ? `<p>${job.status === 'approved' ? '保存时间' : '历史处理时间'}：${escape(job.approval.at)}</p>${job.approval.note ? `<p>${escape(job.approval.note)}</p>` : ''}` : ''}
            ${job.stale ? `<p class="error">${escape(job.stale)}</p>` : ''}
            ${job.error ? `<p class="error">${escape(job.error)}</p>` : ''}
            ${job.attempts.map((attempt) => `<p>${escape(attempt.at)} · ${escape(attempt.provider)}${attempt.finishedAt ? ' · 已结束' : ''}</p>${attempt.error ? `<p class="error">${escape(attempt.error)}</p>` : ''}`).join('')}
            <details><summary>生成需求快照</summary><pre>${escape(job.prompt)}</pre></details>
            <button class="button button--ghost button--sm" type="button" data-open-job="${escape(job.id)}">在画布查看</button></details>`;
    }

    function render(nextAsset) {
        asset = nextAsset;
        if (asset?.route) activeRoute = asset.route;
        updateCliPill();
        if (!asset) {
            stagePanel.innerHTML = '';
            genPanel.innerHTML = '';
            if (genDot) genDot.hidden = true;
            return;
        }

        const activeEl = document.activeElement;
        const restoreCorrectionFocus = activeEl && genPanel.contains(activeEl) && activeEl.name === 'correction'
            ? { start: activeEl.selectionStart, end: activeEl.selectionEnd }
            : null;

        const draft = draftFor(asset.id);
        const jobs = jobsFor(asset.id);
        const summary = state.states[asset.id];
        const selected = jobs.find((job) => job.id === draft.job)
            ?? (summary?.state === 'review' ? jobs.find((job) => summary.pending.includes(job.id)) : summary?.state === 'approved' ? jobs.find((job) => job.id === summary.approved) : null)
            ?? jobs[0];
        draft.job = selected?.id;
        const previews = jobs.filter((job) => job.preview);
        const parent = previews.find((job) => job.id === draft.parent);
        const profile = getData().catalog.profiles[asset.profile];
        const master = state.masters[profile.style];
        const stage = draft.stage ?? 'production';
        const blockingJob = jobs.find((job) => job.active || ['queued', 'running', 'unknown'].includes(job.status));
        if (genDot) genDot.hidden = !blockingJob;

        const gameBg = state.colors['surface-glass'] ?? state.colors.surface ?? Object.values(state.colors)[0] ?? '#ffffff';
        const backdropClass = `stage-canvas stage-canvas--${escape(draft.backdrop || 'checker')}`;
        const backdropStyle = draft.backdrop === 'game' ? ` style="background:${escape(gameBg)}"` : '';

        stagePanel.innerHTML = `
            <div class="stage-card">
                <div class="stage-canvas-wrap">
                    <div class="${backdropClass}"${backdropStyle}>
                        ${selected?.preview
                            ? `<img src="${escape(selected.preview)}" alt="候选 ${escape(selected.id)}">`
                            : `<div class="stage-empty">${selected ? (selected.active ? '生成中…' : '无预览图') : '暂无候选'}<br><button type="button" class="button button--primary button--sm" id="stage-go-generate">前往生成候选</button></div>`}
                    </div>
                    ${selected?.preview ? `<div class="stage-toolbar">
                        <div class="backdrop-switcher" role="group" aria-label="检查底色">
                            ${backdrops.map(([key, label]) => `<button type="button" class="filter-chip" data-backdrop="${key}" aria-pressed="${(draft.backdrop || 'checker') === key}">${label}</button>`).join('')}
                        </div>
                        <div class="stage-toolbar__right">
                            <button type="button" class="button button--ghost button--sm" id="toggle-sizes" aria-pressed="${Boolean(draft.sizesOpen)}">1:1 尺寸</button>
                            ${selected.spec.format === 'svg' ? `<a class="button button--ghost button--sm" href="${normalizedBase}/source?job=${encodeURIComponent(selected.id)}">下载 SVG</a>` : ''}
                        </div>
                    </div>` : ''}
                </div>
                ${selected?.preview && draft.sizesOpen ? `<div class="sizes-strip">
                    <div class="sizes">${selected.spec.exports.map((edge) => {
                        const ratio = edge / Math.max(...selected.spec.canvas);
                        return `<figure><img src="${imageUrl(selected, edge)}" width="${Math.round(selected.spec.canvas[0] * ratio)}" height="${Math.round(selected.spec.canvas[1] * ratio)}" alt="${edge}px 预览"><figcaption>${edge}px</figcaption></figure>`;
                    }).join('')}</div>
                </div>` : ''}
                ${selected ? `<div class="stage-decision">
                    <div class="stage-decision__meta">
                        <span class="badge">${escape(selected.report?.errors.length ? '技术检查未通过' : jobLabels[selected.displayStatus])}</span>
                        <code class="job-id">${escape(selected.id)}</code>
                    </div>
                    <div class="stage-decision__actions">
                        ${selected.preview ? `<button type="button" class="button button--secondary button--sm" id="refine-selected">基于此图微调</button>` : ''}
                        ${selected.status === 'candidate' ? `<button type="button" class="button button--secondary button--sm" id="save-master" ${selected.stale || selected.report?.errors.length ? 'disabled' : ''}>保存并设为风格参考</button>` : ''}
                        <button type="button" class="button button--primary button--sm" id="save-version" ${selected.status !== 'candidate' || selected.stale || selected.report?.errors.length ? 'disabled' : ''}>${selected.status === 'approved' ? '版本已保存' : '保存选中版本'}</button>
                    </div>
                </div>
                ${selected.stale ? `<p class="callout callout--danger">${escape(selected.stale)} 请按当前需求生成新候选。</p>` : ''}
                ${selected.error ? `<p class="callout callout--danger">${escape(selected.error)}</p>` : ''}
                ${selected.report?.errors.map((message) => `<p class="callout callout--danger">技术检查未通过：${escape(message)}</p>`).join('') ?? ''}
                ${selected.report?.warnings.map((message) => `<p class="callout">${escape(message)}</p>`).join('') ?? ''}
                ${!selected.active && ['unknown', 'running', 'queued'].includes(selected.status) ? `<div class="callout callout--danger">
                    <p>任务中断，请尝试收集结果或结束任务。</p>
                    <div class="dev-menu__actions">
                        ${selected.collectable ? '<button class="button button--sm" type="button" id="collect-result">收集已有结果</button>' : ''}
                        <button class="button button--danger button--sm" type="button" id="dismiss-job">结束此次任务</button>
                    </div>
                </div>` : ''}` : ''}
            </div>
            <div class="filmstrip-section">
                <div class="filmstrip-header">
                    <h3>候选版本（${jobs.length}）</h3>
                </div>
                ${jobs.length ? `<div class="candidate-grid" role="radiogroup" aria-label="选择候选版本">${jobs.map((job) => `
                    <label class="candidate-option">
                        <input type="radio" name="candidate" value="${escape(job.id)}" ${job.id === selected?.id ? 'checked' : ''} aria-label="选择版本 ${escape(job.id)}">
                        <span class="candidate-option__thumb">${job.preview ? `<img src="${escape(job.preview)}" alt="候选 ${escape(job.id)}">` : `<span class="candidate-option__empty">${job.active ? '生成中…' : '无图'}</span>`}</span>
                        <span class="candidate-option__meta">
                            <span class="badge">${escape(job.report?.errors.length ? '未通过' : jobLabels[job.displayStatus])}</span>
                            ${job.stale ? '<span class="stale-tag">过期</span>' : ''}
                        </span>
                        <span class="job-id">${escape(job.id)}</span>
                    </label>`).join('')}</div>` : '<p class="empty">暂无候选</p>'}
            </div>
            <details class="workflow-history" ${draft.historyOpen ? 'open' : ''}>
                <summary>评审与任务记录（${jobs.length}）</summary>
                <div class="history-list">${jobs.map(history).join('') || '<p class="empty">暂无记录</p>'}</div>
            </details>`;

        genPanel.innerHTML = `<form id="generation-form" class="inspector-form">
            <div class="inspector-form__body">
                <div class="fields">
                    <label class="dev-field wide">用途<select class="setup-field__input" name="stage">${options([['production', '交付候选'], ['explore', '视觉探索']], stage)}</select></label>
                    <label class="dev-field wide">风格参考（可选）<select class="setup-field__input" name="styleReference">${options([['none', '不附加'], ...(master ? [['master', `已保存的类别参考 · ${master.job}`]] : [])], master ? draft.styleReference ?? 'none' : 'none')}</select></label>
                    <label class="dev-field wide">参考原图（可选）<select class="setup-field__input" name="parent">${options([['', '从需求重新生成'], ...previews.map((job) => [job.id, `${jobLabels[job.displayStatus]} · ${job.id}`])], draft.parent)}</select></label>
                    ${parent ? `<figure class="reference-preview wide"><div class="preview"><img src="${escape(parent.preview)}" alt="参考原图 ${escape(parent.id)}"></div><figcaption><span>参考原图 · ${escape(parent.id)}</span><button type="button" class="button button--ghost button--sm" id="clear-parent">清除</button></figcaption></figure>` : ''}
                    <label class="dev-field wide">本次修改要求<textarea class="setup-field__input" name="correction" rows="4" placeholder="填写修改要求（需选择参考原图）">${escape(draft.correction)}</textarea></label>
                </div>
                ${blockingJob ? `<div class="callout callout--danger" id="generation-block">${blockingJob.active ? '当前有任务进行中' : '请先处理左侧未结束任务'}<br><code class="job-id">${escape(blockingJob.id)}</code><br><button class="button button--ghost button--sm" type="button" id="show-blocking-job">${blockingJob.active ? '查看进行中的任务' : '定位未结束任务'}</button></div>` : ''}
            </div>
            <div class="inspector-footer">
                <button class="button button--primary" type="submit" ${blockingJob ? 'disabled' : ''} ${blockingJob ? 'aria-describedby="generation-block"' : ''}>${jobs.length ? '生成新候选' : '生成第一个候选'}</button>
            </div>
        </form>`;

        stagePanel.querySelectorAll('[data-backdrop]').forEach((btn) => {
            btn.onclick = () => { draft.backdrop = btn.dataset.backdrop; render(asset); };
        });
        stagePanel.querySelector('#toggle-sizes')?.addEventListener('click', () => {
            draft.sizesOpen = !draft.sizesOpen;
            render(asset);
        });
        stagePanel.querySelector('#stage-go-generate')?.addEventListener('click', () => {
            onRequestRefine?.();
        });
        stagePanel.querySelector('#refine-selected')?.addEventListener('click', () => {
            draft.parent = selected.id;
            render(asset);
            onRequestRefine?.();
        });
        stagePanel.querySelector('.workflow-history').ontoggle = (event) => { draft.historyOpen = event.target.open; };
        stagePanel.querySelectorAll('[name=candidate]').forEach((input) => input.addEventListener('change', () => { draft.job = input.value; render(asset); }));
        stagePanel.querySelectorAll('[data-open-job]').forEach((btn) => {
            btn.onclick = () => {
                draft.job = btn.dataset.openJob;
                render(asset);
                stagePanel.scrollTo({ top: 0, behavior: 'smooth' });
            };
        });
        stagePanel.querySelector('#collect-result')?.addEventListener('click', () => perform({ action: 'collect', job: selected.id, revision: selected.revision }, () => notify('已收集结果', 'success')));
        stagePanel.querySelector('#dismiss-job')?.addEventListener('click', async () => {
            if (await askConfirm('结束任务', '结束此次任务？', '确认结束', { danger: true })) {
                perform({ action: 'dismiss', job: selected.id, revision: selected.revision, confirmed: true }, () => notify('此次任务已结束'));
            }
        });
        const saveVersion = (masterFlag = false) => {
            if (!canSaveVersion()) return;
            perform({ action: 'save', job: selected.id, revision: selected.revision, master: masterFlag }, () => notify(masterFlag ? '已保存并设为风格参考' : '版本已保存', 'success'));
        };
        stagePanel.querySelector('#save-version')?.addEventListener('click', () => saveVersion(false));
        stagePanel.querySelector('#save-master')?.addEventListener('click', () => saveVersion(true));

        genPanel.querySelectorAll('#generation-form select[name],#generation-form textarea[name]').forEach((input) => input.addEventListener('input', () => { draft[input.name] = input.value; }));
        genPanel.querySelector('[name=parent]').onchange = (event) => { draft.parent = event.target.value; render(asset); };
        genPanel.querySelector('#clear-parent')?.addEventListener('click', () => { draft.parent = ''; render(asset); });
        genPanel.querySelector('#show-blocking-job')?.addEventListener('click', () => {
            draft.job = blockingJob.id;
            render(asset);
        });
        genPanel.querySelector('#generation-form').onsubmit = (event) => {
            event.preventDefault();
            const values = Object.fromEntries(new FormData(event.target));
            if (values.correction?.trim() && !values.parent) { notify('请先选择参考原图', 'error'); return; }
            const assetId = asset.id;
            perform(async () => {
                if (!await beforeGenerate()) return null;
                return { action: 'generate', assetId, revision: getData().revision, ...values };
            }, ({ job }) => { draft.job = job; notify('已提交'); });
        };

        if (restoreCorrectionFocus) {
            const textarea = genPanel.querySelector('[name=correction]');
            if (textarea) {
                textarea.focus();
                textarea.setSelectionRange(restoreCorrectionFocus.start, restoreCorrectionFocus.end);
            }
        }
        if (busy) {
            stagePanel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
            genPanel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        }
    }

    return { refresh, inspectCli, setActiveRoute, render, stateFor: (id) => state.states[id], jobsFor, get state() { return state; }, get busy() { return busy; } };
}

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const stateLabels = { all: '全部', ready: '待生成', running: '生成中', review: '待选择', approved: '已保存', issue: '需处理' };
const jobLabels = { prepared: '待生成', queued: '排队中', running: '生成中', candidate: '候选', approved: '已保存', rejected: '历史退回', unknown: '结果待核对', failed: '技术失败' };
const routes = { codex: 'Codex CLI 生图', svg: '按描述生成 SVG' };
const options = (items, value) => items.map(([id, name]) => `<option value="${escape(id)}" ${id === value ? 'selected' : ''}>${escape(name)}</option>`).join('');

export function createWorkflowUI({ basePath = '/dev/assets', getData, onChange, beforeGenerate, canSaveVersion, notify }) {
    const normalizedBase = basePath.replace(/\/$/, '');
    const imageUrl = (job, edge) => `${normalizedBase}/image?job=${encodeURIComponent(job.id)}&edge=${edge}`;
    let state = { jobs: [], states: {}, masters: {}, published: {} }, asset, busy = false, cli = null, lastSnapshot = '';
    const drafts = new Map();
    const panel = document.querySelector('#workflow-panel');
    const draftFor = (id) => {
        if (!drafts.has(id)) drafts.set(id, { correction: '', parent: '', diagnosticsOpen: true });
        return drafts.get(id);
    };
    const jobsFor = (id) => state.jobs.filter((job) => job.spec.assetId === id).reverse();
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
        if (asset && !panel.hidden && !busy) render(asset);
    }
    async function inspectCli() {
        try {
            const response = await fetch(`${normalizedBase}/api/status`);
            cli = await response.json();
        } catch (error) { cli = { error: error.message }; }
        if (asset && !panel.hidden && !busy) render(asset);
    }
    async function perform(body, after) {
        if (busy) return;
        busy = true;
        panel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        try {
            if (typeof body === 'function') body = await body();
            if (!body) return;
            const result = await request(body);
            await refresh(true);
            busy = false;
            after?.(result);
        } catch (error) {
            notify(error.message, 'error');
        }
        finally { busy = false; if (asset && !panel.hidden) render(asset); }
    }
    function history(job) {
        return `<details class="job-record"><summary>${escape(job.name)} · ${escape(jobLabels[job.displayStatus])} · ${escape(job.createdAt)}</summary>
            <p class="job-id">${escape(job.id)}</p><p>方式：${escape(routes[job.spec.route] ?? job.spec.route)} · ${job.spec.stage === 'production' ? '交付候选' : '视觉探索'}</p>
            <p>风格参考：${job.spec.references.some((reference) => reference.role === 'style-reference') ? '已附加参考快照，仅约束画法' : '未附加参考图'}</p>
            ${job.approval ? `<p>${job.status === 'approved' ? '保存时间' : '历史处理时间'}：${escape(job.approval.at)}</p>${job.approval.note ? `<p>${escape(job.approval.note)}</p>` : ''}` : ''}
            ${job.stale ? `<p class="error">${escape(job.stale)}</p>` : ''}
            ${job.error ? `<p class="error">${escape(job.error)}</p>` : ''}
            ${job.attempts.map((attempt) => `<p>${escape(attempt.at)} · ${escape(attempt.provider)}${attempt.finishedAt ? ' · 已结束' : ''}</p>${attempt.error ? `<p class="error">${escape(attempt.error)}</p>` : ''}`).join('')}
            <details><summary>生成需求快照</summary><pre>${escape(job.prompt)}</pre></details>
            <button class="button" data-open-job="${escape(job.id)}">查看此版本</button></details>`;
    }
    function render(nextAsset) {
        asset = nextAsset;
        if (!asset) { panel.innerHTML = ''; return; }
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
        panel.innerHTML = `<section class="generation panel"><form id="generation-form"><h2>生成候选</h2>
            <p class="help">每次生成当前资产的一个独立版本。</p>
            <div class="fields">
            <label class="dev-field">用途<select class="setup-field__input" name="stage">${options([['production', '交付候选'], ['explore', '视觉探索']], stage)}</select></label>
            <label class="dev-field wide">风格参考（可选）<select class="setup-field__input" name="styleReference">${options([['none', '不附加参考图，按当前需求与共同风格生成'], ...(master ? [['master', `已保存的类别参考 · ${master.job}`]] : [])], master ? draft.styleReference ?? 'none' : 'none')}</select><span class="help">参考图仅约束笔触、材质与配色，不继承布局或内容。没有参考图也可直接生产。</span></label>
            <label class="dev-field wide">参考原图（可选）<select class="setup-field__input" name="parent">${options([['', '从需求重新生成'], ...previews.map((job) => [job.id, `${jobLabels[job.displayStatus]} · ${job.id}`])], draft.parent)}</select></label>
            ${parent ? `<figure class="reference-preview wide"><div class="preview"><img src="${escape(parent.preview)}" alt="参考原图 ${escape(parent.id)}"></div><figcaption>参考原图 · ${escape(parent.id)}</figcaption></figure>` : ''}
            <label class="dev-field wide">本次修改要求<textarea class="setup-field__input" name="correction" rows="2" placeholder="选择参考原图后，填写希望修改的地方。">${escape(draft.correction)}</textarea></label></div>
            <p class="help">使用本机 Codex 登录与额度。关闭页面不会取消任务，不会自动重试生成。</p>
            <p class="help">${cli ? cli.authenticated ? `${escape(cli.version)} · ChatGPT 登录可用` : `Codex 未就绪：${escape(cli.error ?? '请先完成本机 Codex 的 ChatGPT 登录。')}` : '正在检查 Codex 环境…'} <button class="button button--ghost" type="button" id="check-cli">重新检查</button></p>
            ${blockingJob ? `<p class="callout" id="generation-block">${blockingJob.active ? '该资产已有任务正在排队或生成，完成后可再次生成。' : '该资产有未结束的历史任务。先收集已有结果，或核对后结束该任务，再生成新候选。'}<br><span class="job-id">${escape(blockingJob.id)}</span><br><button class="button" type="button" id="show-blocking-job">${blockingJob.active ? '查看进行中的任务' : '处理未结束任务'}</button></p>` : ''}
            <button class="button button--primary button--header" type="submit" ${blockingJob ? 'disabled' : ''} ${blockingJob ? 'aria-describedby="generation-block"' : ''}>${jobs.length ? '生成新候选' : '生成第一个候选'}</button></form></section>
            <section class="candidate"><h2>候选版本</h2>
            ${jobs.length ? `<div class="candidate-grid" role="radiogroup" aria-label="选择候选版本">${jobs.map((job) => `<label class="candidate-option"><input type="radio" name="candidate" value="${escape(job.id)}" ${job.id === selected?.id ? 'checked' : ''} aria-label="选择版本 ${escape(job.id)}"><span class="badge">${escape(job.report?.errors.length ? '技术检查未通过' : jobLabels[job.displayStatus])}</span><span class="preview">${job.preview ? `<img src="${escape(job.preview)}" alt="候选 ${escape(job.id)}">` : escape(job.active ? '任务正在后台执行…' : '暂无图片')}</span><span class="job-id">${escape(job.id)}</span>${job.stale ? '<span class="help">规格已过期</span>' : ''}</label>`).join('')}</div>` : '<p class="empty">尚无候选。完善需求后即可开始生成。</p>'}
            ${selected ? `<div class="selected-candidate"><p class="job-id">选中版本：${escape(selected.id)}</p>
            <div class="actions"><button class="button button--primary button--header" id="save-version" ${selected.status !== 'candidate' || selected.stale || selected.report?.errors.length ? 'disabled' : ''}>${selected.status === 'approved' ? '版本已保存' : '保存选中版本'}</button>${selected.status === 'candidate' ? `<button class="button" id="save-master" ${selected.stale || selected.report?.errors.length ? 'disabled' : ''}>保存并设为风格参考</button>` : ''}</div>
            ${selected.stale ? `<p class="error">${escape(selected.stale)} 旧图保留，需按当前需求生成新候选。</p>` : ''}
            ${selected.error ? `<p class="error">${escape(selected.error)}</p>` : ''}
            ${selected.report?.errors.map((message) => `<p class="error">技术检查未通过：${escape(message)}</p>`).join('') ?? ''}
            ${selected.report?.warnings.map((message) => `<p class="help">检查提示：${escape(message)}</p>`).join('') ?? ''}
            ${selected.preview ? `<details class="diagnostics" ${draft.diagnosticsOpen ? 'open' : ''}><summary>实际尺寸、背景与轮廓检查</summary><p class="help">100% 浏览器缩放下按 CSS 像素 1:1 显示，大图可以横向滚动。</p><div class="sizes">${selected.spec.exports.map((edge) => {
                const ratio = edge / Math.max(...selected.spec.canvas);
                return `<figure><img src="${imageUrl(selected, edge)}" width="${Math.round(selected.spec.canvas[0] * ratio)}" height="${Math.round(selected.spec.canvas[1] * ratio)}" alt="${edge}px 预览"><figcaption>长边 ${edge}px · 1:1</figcaption></figure>`;
            }).join('')}</div><div class="backgrounds">${['white', 'black', 'game', 'gray', 'silhouette'].map((bg) => `<figure class="${bg}"><img src="${selected.preview}" alt="${{white:'白底',black:'黑底',game:'游戏底色',gray:'灰度',silhouette:'剪影'}[bg]}检查"></figure>`).join('')}</div></details>
            ${selected.spec.route === 'svg' ? `<p><a class="route-link" href="${normalizedBase}/source?job=${encodeURIComponent(selected.id)}">下载 SVG 源文件</a></p>` : ''}` : `<p class="callout">${selected.active ? '任务在后台排队或生成中，完成后会自动展示结果。' : '此版本没有可评审图片。'}</p>`}
            ${!selected.active && ['unknown', 'running', 'queued'].includes(selected.status) ? `<p class="error">结果尚未确认。先尝试收集已有输出；无法恢复时，核对后结束此次任务。</p><div class="dev-menu__actions">${selected.attempts.at(-1)?.provider === 'codex-cli' ? '<button class="button" id="collect-result">收集已有结果</button>' : ''}<button class="button" id="dismiss-job">已核对，结束此次任务</button></div>` : ''}
            </div>` : ''}</section>
            <details class="workflow-history" ${draft.historyOpen ? 'open' : ''}><summary>评审记录（${jobs.length}）</summary><p class="help">保留每次生成与版本保存的记录。</p>${jobs.map(history).join('') || '<p class="empty">尚无记录。</p>'}</details>`;
        panel.querySelectorAll('#generation-form select[name],#generation-form textarea[name]').forEach((input) => input.addEventListener('input', () => { draft[input.name] = input.value; }));
        panel.querySelector('[name=parent]').onchange = (event) => { draft.parent = event.target.value; render(asset); };
        const diagnostics = panel.querySelector('.diagnostics');
        if (diagnostics) diagnostics.ontoggle = (event) => { draft.diagnosticsOpen = event.target.open; };
        panel.querySelector('.workflow-history').ontoggle = (event) => { draft.historyOpen = event.target.open; };
        const gameBackground = panel.querySelector('.backgrounds .game');
        if (gameBackground) gameBackground.style.backgroundColor = state.colors['surface-glass'] ?? state.colors.surface ?? Object.values(state.colors)[0] ?? '#ffffff';
        panel.querySelector('#check-cli').onclick = inspectCli;
        panel.querySelector('#show-blocking-job')?.addEventListener('click', () => {
            draft.job = blockingJob.id;
            render(asset);
            panel.querySelector('.selected-candidate').scrollIntoView({ block: 'start' });
        });
        panel.querySelector('#generation-form').onsubmit = (event) => {
            event.preventDefault();
            const values = Object.fromEntries(new FormData(event.target));
            if (values.correction?.trim() && !values.parent) { notify('填写修改要求时，请选择参考原图。', 'error'); return; }
            const assetId = asset.id;
            perform(async () => {
                if (!await beforeGenerate()) return null;
                return { action: 'generate', assetId, revision: getData().revision, ...values };
            }, ({ job }) => { draft.job = job; notify('已提交。任务在后台执行，完成后自动展示候选。'); });
        };
        panel.querySelectorAll('[name=candidate]').forEach((input) => input.addEventListener('change', () => { draft.job = input.value; render(asset); }));
        panel.querySelectorAll('[data-open-job]').forEach((button) => { button.onclick = () => {
            draft.job = button.dataset.openJob;
            render(asset);
            panel.querySelector('.selected-candidate').scrollIntoView({ block: 'start' });
        }; });
        panel.querySelector('#collect-result')?.addEventListener('click', () => perform({ action: 'collect', job: selected.id, revision: selected.revision }, () => notify('已收集结果，没有重新生成。')));
        panel.querySelector('#dismiss-job')?.addEventListener('click', () => {
            if (confirm('确认已核对现有输出并结束此任务？记录保留；再次生成将创建新版本并可能消耗额度。')) perform({ action: 'dismiss', job: selected.id, revision: selected.revision, confirmed: true }, () => notify('此次任务已结束，可以创建新候选。'));
        });
        const saveVersion = (master = false) => {
            if (!canSaveVersion()) return;
            perform({ action: 'save', job: selected.id, revision: selected.revision, master }, () => notify(master ? '版本已保存，并设为该类别的可选风格参考。' : '版本已保存。'));
        };
        panel.querySelector('#save-version')?.addEventListener('click', () => saveVersion());
        panel.querySelector('#save-master')?.addEventListener('click', () => saveVersion(true));
        if (busy) panel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    }
    return { refresh, inspectCli, render, stateFor: (id) => state.states[id], jobsFor, get state() { return state; }, get busy() { return busy; } };
}

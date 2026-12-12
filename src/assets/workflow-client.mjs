const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const stateLabels = { all: '全部', ready: '待生成', running: '生成中', review: '待选择', approved: '已保存', issue: '需处理' };
const jobLabels = { prepared: '待生成', queued: '排队中', running: '生成中', candidate: '候选', approved: '已保存', rejected: '历史退回', unknown: '结果待核对', failed: '技术失败' };
const formatLabels = { image: '位图（文生图）', svg: '矢量图（SVG）' };
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const RASTER_IMPORT_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.tif', '.tiff', '.avif'];
const RASTER_ACCEPT = '.png,.jpg,.jpeg,.webp,.gif,.tiff,.tif,.avif,image/png,image/jpeg,image/webp,image/gif,image/tiff,image/avif';
const backdrops = [
    ['checker', '棋盘'],
    ['white', '白底'],
    ['black', '黑底'],
    ['game', '游戏底'],
    ['gray', '灰度'],
    ['silhouette', '剪影']
];
const options = (items, value) => items.map(([id, name]) => `<option value="${escape(id)}" ${id === value ? 'selected' : ''}>${escape(name)}</option>`).join('');

export function createWorkflowUI({ basePath = '/dev/assets', getData, getAssetDraft, onChange, onRequestRefine, beforeGenerate, canSaveVersion, notify, confirm: confirmFn }) {
    const normalizedBase = basePath.replace(/\/$/, '');
    const imageUrl = (job, edge) => `${normalizedBase}/image?job=${encodeURIComponent(job.id)}&edge=${edge}`;
    let state = { jobs: [], states: {}, masters: {}, published: {} }, asset, busy = false, cli = null, lastSnapshot = '', activeRoute = 'codex', formatOverride = null;
    const drafts = new Map();
    const stagePanel = document.querySelector('#workflow-panel');
    const genPanel = document.querySelector('#generation-panel');
    const genDot = document.querySelector('#gen-active-dot');

    const askConfirm = confirmFn ?? (async (_title, message) => window.confirm(message));

    const draftFor = (id) => {
        if (!drafts.has(id)) drafts.set(id, { correction: '', parent: '', backdrop: 'checker', sizesOpen: false, openPrompts: new Set() });
        return drafts.get(id);
    };
    const formatTime = (iso) => {
        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return String(iso ?? '');
        const pad = (value) => String(value).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    };

    async function copyToClipboard(text) {
        if (navigator.clipboard?.writeText) {
            try { await navigator.clipboard.writeText(text); return; } catch { }
        }
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        if (!ok) throw new Error('浏览器未允许写入剪贴板，请手动展开需求快照复制。');
    }

    function buildPromptText(currentAsset, currentDraft) {
        const data = getData();
        const profile = data.catalog.profiles[currentAsset.profile];
        const canvas = currentAsset.canvas ?? profile.canvas;
        const colors = data.colors ?? {};
        const primaryColors = [colors.primary, colors.secondary, colors.surface].filter(Boolean);
        const colorSummary = (primaryColors.length ? primaryColors : Object.values(colors).slice(0, 3)).join('、');
        const stage = currentDraft.stage ?? 'production';
        const format = currentAsset.format ?? data.config?.defaultFormat ?? 'image';
        const references = [];
        if (currentDraft.parent) references.push({ role: 'edit-target' });
        if (currentDraft.styleReference === 'master' && state.masters[profile.style]) references.push({ role: 'style-reference' });
        const correction = currentDraft.correction?.trim() ?? '';
        return [
            `用途：${currentAsset.profile} 资产，${stage === 'explore' ? '视觉探索候选' : '独立交付候选'}。`,
            `主体与画面要求：${currentAsset.brief}`,
            `视觉语言：${profile.prompt}`,
            '仅交付当前资产本身；其他资产、文字、动态数值与交互状态由程序组合，不绘制整套使用界面。',
            `画布：${canvas.join('x')}。背景：${profile.background === 'transparent' ? '真实透明，保留柔和半透明边缘' : '完整不透明背景'}。`,
            `主色参考：${colorSummary}；文本与数字不入画。`,
            ...references.map((ref, index) => `参考图 ${index + 1}：${ref.role === 'edit-target' ? '要修改的原图，保留未要求修改的形状、材质、光源和构图' : '仅作为风格与材质参考，主体按本任务要求'}。`),
            ...(correction ? [`本次只修改：${correction}`] : []),
            ...(format === 'svg' ? ['输出格式：请直接输出单个完整 <svg> 源码（显式设置 width、height 与 viewBox，仅使用呈现属性与基础矢量元素，不包含脚本、外部资源、文字或滤镜）。'] : []),
            '无文字、数字、水印或棋盘格背景。主体轮廓完整，小尺寸关键部件清晰。'
        ].join('\n');
    }
    const jobsFor = (id) => state.jobs.filter((job) => job.spec.assetId === id).reverse();

    const cliMeta = (id) => (getData()?.config?.clis ?? []).find((entry) => entry.id === id);
    const toolLabel = (route) => route === 'external' ? '外部导入' : (cliMeta(route)?.label ?? route);

    function bytesToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        const chunkSize = 0x8000;
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
        }
        return btoa(binary);
    }

    function openImportDialog() {
        if (busy || !asset) return;
        const assetId = asset.id;
        const currentAsset = getAssetDraft?.() ?? asset;
        const currentDraft = draftFor(assetId);
        const effectiveFormat = currentAsset?.format ?? formatOverride ?? getData()?.config?.defaultFormat ?? 'image';
        const isSvg = effectiveFormat === 'svg';
        const dialog = document.createElement('dialog');
        dialog.className = 'dev-dialog import-dialog';
        dialog.setAttribute('aria-label', '导入外部候选');
        const ruleText = isSvg
            ? '当前资产图像类型：矢量图（SVG），仅支持导入 .svg 文件。'
            : '当前资产图像类型：位图（文生图），支持 PNG、JPG/JPEG、WebP、GIF、TIFF、AVIF，确认导入时将全部转换为 PNG。';
        const accept = isSvg ? '.svg,image/svg+xml' : RASTER_ACCEPT;
        const fileHint = isSvg ? '仅支持 .svg，最大 25 MB' : '支持 PNG / JPG / WebP / GIF / TIFF / AVIF，最大 25 MB';
        dialog.innerHTML = `
            <h2>导入外部候选</h2>
            <p>${escape(ruleText)}</p>
            <form method="dialog" id="import-dialog-form">
                <label class="dev-field">选择候选图片（${escape(fileHint)}）
                    <input class="setup-field__input" type="file" name="file" accept="${escape(accept)}" required>
                </label>
                <div class="import-preview" hidden>
                    <div class="import-preview__thumb"><img alt="待导入预览"></div>
                    <div class="import-file-meta"></div>
                </div>
                <p class="import-error" hidden></p>
                <label class="dev-field">用途
                    <select class="setup-field__input" name="stage">${options([['production', '交付候选'], ['explore', '视觉探索']], currentDraft.stage ?? 'production')}</select>
                </label>
                <label class="dev-field">提示词（可选）
                    <textarea class="setup-field__input" name="prompt" rows="4" placeholder="可选：输入在外部工具使用的提示词；留空则自动复制当前需求"></textarea>
                </label>
                <p class="hint">说明：输入提示词为可选项；若未输入，确认导入时将自动复制一份当前资产的完整需求作为本次候选的需求快照。</p>
                <div class="dialog-actions">
                    <button type="button" class="button button--secondary" id="import-cancel">取消</button>
                    <button type="submit" class="button button--primary" id="import-confirm" disabled>确认导入</button>
                </div>
            </form>`;
        document.body.append(dialog);
        const formEl = dialog.querySelector('#import-dialog-form');
        const fileInput = formEl.querySelector('[name=file]');
        const previewBox = formEl.querySelector('.import-preview');
        const previewImg = previewBox.querySelector('img');
        const fileMeta = previewBox.querySelector('.import-file-meta');
        const errorBox = formEl.querySelector('.import-error');
        const confirmBtn = formEl.querySelector('#import-confirm');
        let objectUrl = '';

        const clearPreview = () => {
            if (objectUrl) {
                URL.revokeObjectURL(objectUrl);
                objectUrl = '';
            }
            previewBox.hidden = true;
            previewImg.removeAttribute('src');
            fileMeta.textContent = '';
        };

        const validatePickedFile = (file) => {
            if (!file) return '请选择要导入的图片文件。';
            if (file.size <= 0) return '请选择非空图片文件。';
            if (file.size > MAX_IMPORT_BYTES) return '导入文件超过 25 MB 限制。';
            const dot = file.name.lastIndexOf('.');
            const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
            if (isSvg) {
                if (ext !== '.svg' && file.type !== 'image/svg+xml') {
                    return '当前资产为矢量图（SVG），仅支持导入 .svg 文件。';
                }
                return '';
            }
            if (ext === '.svg' || file.type === 'image/svg+xml') {
                return '当前资产为位图（文生图），不支持导入 SVG，请选择常见位图文件。';
            }
            if (ext && !RASTER_IMPORT_EXTENSIONS.includes(ext)) {
                return '不支持的位图格式，仅支持 PNG、JPG/JPEG、WebP、GIF、TIFF、AVIF。';
            }
            return '';
        };

        fileInput.addEventListener('change', () => {
            clearPreview();
            const file = fileInput.files?.[0];
            const problem = validatePickedFile(file);
            if (problem) {
                errorBox.textContent = problem;
                errorBox.hidden = !file;
                confirmBtn.disabled = true;
                return;
            }
            errorBox.hidden = true;
            errorBox.textContent = '';
            objectUrl = URL.createObjectURL(file);
            previewImg.src = objectUrl;
            const sizeKb = file.size >= 1024 * 1024 ? `${(file.size / (1024 * 1024)).toFixed(2)} MB` : `${Math.max(1, Math.round(file.size / 1024))} KB`;
            fileMeta.innerHTML = `<strong>${escape(file.name)}</strong><span>大小：${escape(sizeKb)}${!isSvg ? ' · 确认后将自动转换为 PNG' : ''}</span>`;
            previewBox.hidden = false;
            confirmBtn.disabled = false;
        });

        formEl.querySelector('#import-cancel').addEventListener('click', () => dialog.close('cancel'));
        formEl.addEventListener('submit', async (event) => {
            event.preventDefault();
            const file = fileInput.files?.[0];
            const problem = validatePickedFile(file);
            if (problem) {
                errorBox.textContent = problem;
                errorBox.hidden = false;
                confirmBtn.disabled = true;
                return;
            }
            const stageValue = formEl.querySelector('[name=stage]').value;
            const promptValue = formEl.querySelector('[name=prompt]').value;
            confirmBtn.disabled = true;
            confirmBtn.textContent = '导入中…';
            try {
                const contentBase64 = bytesToBase64(await file.arrayBuffer());
                dialog.close('submit');
                perform(async () => {
                    if (!await beforeGenerate()) return null;
                    const latestAsset = getAssetDraft?.() ?? asset;
                    const resolvedFormat = latestAsset?.format ?? effectiveFormat;
                    return {
                        action: 'import',
                        assetId,
                        revision: getData().revision,
                        format: resolvedFormat,
                        stage: stageValue,
                        prompt: promptValue,
                        filename: file.name,
                        contentBase64
                    };
                }, (result) => {
                    currentDraft.job = result.job;
                    notify(result.usedDefaultPrompt ? '已导入外部候选（未输入提示词，已自动复制当前需求）' : '已导入外部候选', 'success');
                });
            } catch (error) {
                errorBox.textContent = error.message || '读取文件失败，请重试。';
                errorBox.hidden = false;
                confirmBtn.disabled = false;
                confirmBtn.textContent = '确认导入';
            }
        });
        dialog.addEventListener('close', () => {
            clearPreview();
            dialog.remove();
        }, { once: true });
        dialog.showModal();
    }

    function setActiveRoute(route) {
        if (route) activeRoute = route;
        updateCliPill();
    }

    function setActiveFormat(format) {
        const next = format || null;
        if (asset && !stagePanel.hidden && !busy) {
            const current = formatOverride ?? asset.format ?? getData()?.config?.defaultFormat ?? 'image';
            formatOverride = next;
            if (next && next !== current) {
                render(asset);
                return;
            }
        } else {
            formatOverride = next;
        }
        if (next) {
            const matching = (getData()?.config?.clis ?? []).filter((entry) => entry.formats.includes(next));
            if (matching.length && !matching.some((entry) => entry.id === activeRoute)) {
                activeRoute = matching[0].id;
            }
        }
        updateCliPill();
    }

    function updateCliPill() {
        const cliPill = genPanel?.querySelector('#cli-pill');
        if (!cliPill) return;
        const meta = cliMeta(activeRoute);
        if (!activeRoute || (meta && !meta.hasStatus)) {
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

    function renderCandidateItem(job, selected, draft) {
        const hasStyleRef = job.spec.references.some((reference) => reference.role === 'style-reference');
        const deleteTitle = job.active
            ? '任务运行中，暂不可删除'
            : job.isMaster
                ? '正在作为风格参考使用'
                : job.isPublished
                    ? '已发布到线上清单'
                    : '删除此候选版本';
        const attemptErrors = job.attempts
            .map((attempt) => attempt.error)
            .filter((message, index, list) => message && message !== job.error && list.indexOf(message) === index);
        return `<article class="candidate-item${job.id === selected?.id ? ' candidate-item--selected' : ''}" data-select-job="${escape(job.id)}">
            <div class="candidate-item__thumb">
                <input class="candidate-item__radio" type="radio" name="candidate" value="${escape(job.id)}" ${job.id === selected?.id ? 'checked' : ''} aria-label="选择版本 ${escape(job.id)}">
                ${job.preview ? `<img src="${escape(job.preview)}" alt="候选 ${escape(job.id)}">` : `<span class="candidate-item__empty">${job.active ? '生成中…' : '无图'}</span>`}
            </div>
            <div class="candidate-item__body">
                <div class="candidate-item__head">
                    <div class="candidate-item__title">
                        <code class="candidate-item__key">${escape(job.id)}</code>
                        <span class="badge">${escape(job.report?.errors.length ? '未通过' : jobLabels[job.displayStatus])}</span>
                        ${job.stale ? '<span class="stale-tag">过期</span>' : ''}
                        ${job.isMaster ? '<span class="badge">风格参考</span>' : ''}
                        ${job.isPublished ? '<span class="badge">已发布</span>' : ''}
                    </div>
                    <button type="button" class="button button--ghost button--sm candidate-item__delete" data-delete-job="${escape(job.id)}" ${job.deletable ? '' : 'disabled'} title="${escape(deleteTitle)}">删除</button>
                </div>
                <div class="candidate-item__meta">
                    <span>时间：${escape(formatTime(job.createdAt))}</span>
                    <span>类型：${escape(formatLabels[job.spec.format ?? 'image'] ?? job.spec.format)}</span>
                    <span>工具：${escape(toolLabel(job.spec.route))}</span>
                    <span>用途：${job.spec.stage === 'production' ? '交付候选' : '视觉探索'}</span>
                    ${hasStyleRef ? '<span>已附风格参考</span>' : ''}
                </div>
                ${job.approval ? `<p class="candidate-item__note">${job.status === 'approved' ? '保存时间' : '退回时间'}：${escape(formatTime(job.approval.at))}${job.approval.note ? ` · ${escape(job.approval.note)}` : ''}</p>` : ''}
                ${job.stale ? `<p class="candidate-item__error">${escape(job.stale)}</p>` : ''}
                ${job.error ? `<p class="candidate-item__error">${escape(job.error)}</p>` : ''}
                ${attemptErrors.map((message) => `<p class="candidate-item__error">${escape(message)}</p>`).join('')}
                <details class="candidate-item__prompt" data-prompt-job="${escape(job.id)}" ${draft.openPrompts.has(job.id) ? 'open' : ''}>
                    <summary>需求快照</summary>
                    <div class="candidate-item__prompt-actions">
                        <button type="button" class="button button--ghost button--sm" data-copy-prompt="${escape(job.id)}">复制提示词</button>
                    </div>
                    <pre>${escape(job.prompt)}</pre>
                </details>
            </div>
        </article>`;
    }

    function render(nextAsset) {
        if (nextAsset?.id !== asset?.id) formatOverride = null;
        asset = nextAsset;
        if (!asset) {
            updateCliPill();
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
        const config = getData()?.config;
        const effectiveFormat = formatOverride ?? asset.format ?? config?.defaultFormat ?? 'image';
        const matchingClis = (config?.clis ?? []).filter((entry) => entry.formats.includes(effectiveFormat));
        const route = matchingClis.some((entry) => entry.id === draft.route)
            ? draft.route
            : matchingClis.some((entry) => entry.id === jobs[0]?.spec?.route)
                ? jobs[0].spec.route
                : matchingClis.some((entry) => entry.id === config?.defaultRoute)
                    ? config.defaultRoute
                    : (matchingClis[0]?.id ?? '');
        draft.route = route;
        if (route) activeRoute = route;
        else activeRoute = '';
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
                : `<div class="stage-empty">${selected ? (selected.active ? '生成中…' : '无预览图') : '暂无候选'}<div class="stage-empty__actions"><button type="button" class="button button--primary button--sm" id="stage-go-generate">前往生成候选</button><button type="button" class="button button--secondary button--sm" id="stage-import-external">导入外部候选</button></div></div>`}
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
                    <button type="button" class="button button--secondary button--sm" id="import-external">导入外部候选</button>
                </div>
                ${jobs.length ? `<div class="candidate-list" role="radiogroup" aria-label="选择候选版本">${jobs.map((job) => renderCandidateItem(job, selected, draft)).join('')}</div>` : '<p class="empty">暂无候选</p>'}
            </div>`;

        genPanel.innerHTML = `<form id="generation-form" class="inspector-form">
            <div class="inspector-form__body">
                <div class="fields">
                    <div class="dev-field wide">
                        <div class="dev-field__head">
                            <label for="gen-route">生成工具</label>
                            <button type="button" id="cli-pill" class="cli-pill" hidden></button>
                        </div>
                        <select id="gen-route" class="setup-field__input" name="route" ${matchingClis.length ? '' : 'disabled'}>${matchingClis.length ? options(matchingClis.map((entry) => [entry.id, entry.label]), route) : '<option value="">无匹配工具</option>'}</select>
                    </div>
                    <label class="dev-field wide">用途<select class="setup-field__input" name="stage">${options([['production', '交付候选'], ['explore', '视觉探索']], stage)}</select></label>
                    <label class="dev-field wide">风格参考（可选）<select class="setup-field__input" name="styleReference">${options([['none', '不附加'], ...(master ? [['master', `已保存的类别参考 · ${master.job}`]] : [])], master ? draft.styleReference ?? 'none' : 'none')}</select></label>
                    <label class="dev-field wide">参考原图（可选）<select class="setup-field__input" name="parent">${options([['', '从需求重新生成'], ...previews.map((job) => [job.id, `${jobLabels[job.displayStatus]} · ${job.id}`])], draft.parent)}</select></label>
                    ${parent ? `<figure class="reference-preview wide"><div class="preview"><img src="${escape(parent.preview)}" alt="参考原图 ${escape(parent.id)}"></div><figcaption><span>参考原图 · ${escape(parent.id)}</span><button type="button" class="button button--ghost button--sm" id="clear-parent">清除</button></figcaption></figure>` : ''}
                    <label class="dev-field wide">本次修改要求<textarea class="setup-field__input" name="correction" rows="4" placeholder="填写修改要求（需选择参考原图）">${escape(draft.correction)}</textarea></label>
                </div>
                ${!matchingClis.length ? `<div class="callout callout--danger">当前未在本地检测到支持“${escape(formatLabels[effectiveFormat] ?? effectiveFormat)}”的 CLI 工具；可点击下方“复制提示词”前往网页端平台（如 Google Flow）生成，并通过“导入外部候选”导入结果。</div>` : ''}
                ${blockingJob ? `<div class="callout callout--danger" id="generation-block">${blockingJob.active ? '当前有任务进行中' : '请先处理左侧未结束任务'}<br><code class="job-id">${escape(blockingJob.id)}</code><br><button class="button button--ghost button--sm" type="button" id="show-blocking-job">${blockingJob.active ? '查看进行中的任务' : '定位未结束任务'}</button></div>` : ''}
            </div>
            <div class="inspector-footer">
                <button class="button button--secondary" type="button" id="copy-prompt">复制提示词</button>
                <button class="button button--primary" type="submit" ${blockingJob || !matchingClis.length ? 'disabled' : ''} ${blockingJob ? 'aria-describedby="generation-block"' : ''}>${jobs.length ? '生成新候选' : '生成第一个候选'}</button>
            </div>
        </form>`;
        updateCliPill();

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
        stagePanel.querySelector('#stage-import-external')?.addEventListener('click', openImportDialog);
        stagePanel.querySelector('#import-external')?.addEventListener('click', openImportDialog);
        stagePanel.querySelector('#refine-selected')?.addEventListener('click', () => {
            draft.parent = selected.id;
            render(asset);
            onRequestRefine?.();
        });
        stagePanel.querySelectorAll('[name=candidate]').forEach((input) => input.addEventListener('change', () => { draft.job = input.value; render(asset); }));
        stagePanel.querySelectorAll('[data-select-job]').forEach((item) => {
            item.addEventListener('click', (event) => {
                if (event.target.closest('button, a, details, summary, input')) return;
                draft.job = item.dataset.selectJob;
                render(asset);
            });
        });
        stagePanel.querySelectorAll('[data-prompt-job]').forEach((detailsEl) => {
            detailsEl.addEventListener('toggle', () => {
                if (detailsEl.open) draft.openPrompts.add(detailsEl.dataset.promptJob);
                else draft.openPrompts.delete(detailsEl.dataset.promptJob);
            });
        });
        stagePanel.querySelectorAll('[data-copy-prompt]').forEach((btn) => {
            btn.addEventListener('click', async (event) => {
                event.stopPropagation();
                const target = jobs.find((entry) => entry.id === btn.dataset.copyPrompt);
                if (!target) return;
                try {
                    await copyToClipboard(target.prompt);
                    notify('已复制需求快照', 'success');
                } catch (error) { notify(error.message, 'error'); }
            });
        });
        stagePanel.querySelectorAll('[data-delete-job]').forEach((btn) => {
            btn.addEventListener('click', async (event) => {
                event.stopPropagation();
                const target = jobs.find((entry) => entry.id === btn.dataset.deleteJob);
                if (!target || !target.deletable) return;
                if (await askConfirm('删除候选版本', `确认删除候选版本“${target.id}”？此操作不可撤销。`, '确认删除', { danger: true })) {
                    perform({ action: 'delete', job: target.id, revision: target.revision, confirmed: true }, () => {
                        if (draft.job === target.id) draft.job = undefined;
                        if (draft.parent === target.id) draft.parent = '';
                        draft.openPrompts.delete(target.id);
                        notify('已删除候选版本');
                    });
                }
            });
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
        genPanel.querySelector('[name=route]')?.addEventListener('change', (event) => {
            draft.route = event.target.value;
            activeRoute = event.target.value;
            updateCliPill();
        });
        genPanel.querySelector('[name=parent]').onchange = (event) => { draft.parent = event.target.value; render(asset); };
        genPanel.querySelector('#clear-parent')?.addEventListener('click', () => { draft.parent = ''; render(asset); });
        genPanel.querySelector('#show-blocking-job')?.addEventListener('click', () => {
            draft.job = blockingJob.id;
            render(asset);
        });
        genPanel.querySelector('#copy-prompt')?.addEventListener('click', async () => {
            const values = Object.fromEntries(new FormData(genPanel.querySelector('#generation-form')));
            if (values.correction?.trim() && !values.parent) { notify('请先选择参考原图', 'error'); return; }
            const currentAsset = getAssetDraft?.() ?? asset;
            if (!currentAsset) return;
            try {
                await copyToClipboard(buildPromptText(currentAsset, { ...draft, ...values }));
                notify('已复制完整提示词', 'success');
            } catch (error) { notify(error.message, 'error'); }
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

    return { refresh, inspectCli, setActiveRoute, setActiveFormat, render, stateFor: (id) => state.states[id], jobsFor, get state() { return state; }, get busy() { return busy; } };
}

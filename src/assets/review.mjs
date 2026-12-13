import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { readProject, listJobs, jobDirectory, checkCurrent } from './pipeline.mjs';
import { exportImage } from './images.mjs';
import { createEditorMiddleware } from './editor.mjs';
import { normalizeAssetOptions } from './options.mjs';
import { resolveCliRegistry } from './generators.mjs';

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const statusLabels = { prepared: '待生产', running: '运行中', unknown: '结果待核对', failed: '技术失败', candidate: '待评审', approved: '已批准', rejected: '已退回' };
const providerLabel = (provider) => provider === 'external' ? '外部导入' : provider;

async function dataImage(root, job, edge, opts) {
    const directory = jobDirectory(root, job.id, opts);
    const bytes = edge === 'preview'
        ? await exportImage(await readFile(path.join(directory, 'output.png')), job.spec, 256)
        : await readFile(path.join(directory, `${edge}.png`));
    return `data:image/png;base64,${bytes.toString('base64')}`;
}

export async function renderReview(root, options = {}) {
    const { editable = false, ...rest } = options;
    const opts = normalizeAssetOptions(rest);
    const registry = await resolveCliRegistry(root, opts);
    const project = await readProject(root, { ...opts, registry });
    const jobs = (await listJobs(root, opts)).filter((job) => !job.staged);
    const labelFor = (id) => project.profiles[id]?.label ?? opts.profileLabels[id] ?? id;
    const thumbnails = new Map(await Promise.all(jobs.filter((job) => ['candidate', 'approved', 'rejected'].includes(job.status))
        .map(async (job) => [job.id, await dataImage(root, job, 'preview', opts)])));
    const cards = [];
    for (const asset of project.assets) {
        const history = jobs.filter((job) => job.spec.assetId === asset.id).reverse();
        const job = history[0];
        const previews = history.filter((entry) => ['candidate', 'approved', 'rejected'].includes(entry.status));
        const selected = previews[0];
        let stale = '';
        if (selected ?? job) { try { await checkCurrent(root, selected ?? job, { ...opts, registry }); } catch (error) { stale = error.message; } }
        const profile = project.profiles[asset.profile];
        const thumb = thumbnails.get(selected?.id);
        let small = '';
        if (selected) {
            for (const edge of selected.spec.exports) {
                const ratio = edge / Math.max(...selected.spec.canvas);
                small += `<figure><img src="${await dataImage(root, selected, edge, opts)}" width="${Math.round(selected.spec.canvas[0] * ratio)}" height="${Math.round(selected.spec.canvas[1] * ratio)}" alt="${escape(asset.name)} ${edge}px"><figcaption>长边 ${edge}px · 1:1</figcaption></figure>`;
            }
        }
        const canCollect = Boolean(registry.getByAttemptProvider(job?.attempts.at(-1)?.provider)?.supportsCollect);
        const canRun = Boolean(job && registry.supports(job.spec.route, job.spec.format ?? 'image'));
        const next = job?.status === 'candidate'
            ? `${opts.cliCommand} approve ${job.id} --reviewer "审核人姓名"`
            : job?.status === 'unknown' && canCollect ? `${opts.cliCommand} collect ${job.id}`
            : job?.status === 'running' ? '运行中…'
            : job?.status === 'prepared' && canRun ? `${opts.cliCommand} run ${job.id}` : `${opts.cliCommand} prepare ${asset.id}`;
        const gameBg = project.colors['surface-glass'] ?? project.colors.surface ?? Object.values(project.colors)[0] ?? '#ffffff';
        const effectiveStatus = (selected ?? job)?.status ?? 'unstarted';
        const hasIssue = Boolean(stale || job?.status === 'unknown' || selected?.report.errors.length);
        const statusBucket = hasIssue ? 'issue' : effectiveStatus;
        cards.push(`<article class="panel review-card" data-profile="${escape(asset.profile)}" data-status="${escape(statusBucket)}" data-search="${escape(asset.id + ' ' + asset.name)}">
            <div class="review-card__stage">
                <div class="review-card__badges">
                    <span class="badge">${escape(labelFor(asset.profile))}</span>
                    <span class="tag">${escape(statusLabels[effectiveStatus] ?? '未开始')}</span>
                </div>
                <div class="preview" data-backdrop="checker" data-game-bg="${escape(gameBg)}">${thumb ? `<img src="${thumb}" alt="${escape(asset.name)} 候选">` : '<span class="empty">暂无候选</span>'}</div>
                ${thumb ? `<div class="review-card__backdrops" role="group" aria-label="切换背景检查">${[['checker', '棋盘'], ['white', '白'], ['black', '黑'], ['game', '游戏'], ['gray', '灰'], ['silhouette', '影']].map(([bg, label], idx) => `<button type="button" class="filter-chip" data-bg="${bg}" aria-pressed="${idx === 0}">${label}</button>`).join('')}</div>` : ''}
            </div>
            <div class="review-card__body">
                <div class="review-card__title-row">
                    <div>
                        <h2 class="panel__title">${escape(asset.name)}</h2>
                        <div class="id">${escape(asset.id)}</div>
                    </div>
                    ${editable ? `<a class="button button--ghost button--sm" href="${escape(opts.basePath)}/edit?asset=${encodeURIComponent(asset.id)}">编辑 →</a>` : ''}
                </div>
                ${selected && selected.id !== job?.id ? `<p class="meta">展示：${escape(selected.id)} · 最新：${escape(job.id)}（${escape(statusLabels[job.status] ?? job.status)}）</p>` : ''}
                <p class="meta">${escape(selected?.provenance?.provider ? providerLabel(selected.provenance.provider) : (asset.format === 'svg' ? '矢量图（SVG）' : '位图（文生图）'))}${selected?.provenance?.model ? ' / ' + escape(selected.provenance.model) : ''}</p>
                <p class="brief">${escape(asset.brief)}</p>
                ${stale ? `<p class="issue">${escape(stale)}</p>` : ''}
                ${job?.status === 'unknown' ? `<p class="issue">${escape(job.attempts.at(-1)?.error ?? '结果需要核对，请检查任务日志。')}</p>` : ''}
                ${selected?.report.errors.map((message) => `<p class="issue">${escape(message)}</p>`).join('') ?? ''}
                ${selected?.report.warnings.map((message) => `<p class="warning">${escape(message)}</p>`).join('') ?? ''}
                ${selected ? `<details><summary>实际尺寸检查（1:1）</summary><div class="sizes">${small}</div></details>` : ''}
                <details><summary>任务与评审记录 · ${history.length}</summary><p>来源：${escape(asset.source)}${asset.heading ? ' / ' + escape(asset.heading) : ''}</p><p>母版：${escape(project.masters[profile.style]?.job ?? '尚未批准')}</p>
                <pre>${escape(next)}</pre>
                ${history.map((entry) => `<details><summary>${escape(statusLabels[entry.status])} · ${escape(entry.id)}</summary><p>${escape(entry.spec.stage)} / ${escape(entry.provenance?.provider ? providerLabel(entry.provenance.provider) : '尚未产出')} · ${escape(entry.approval?.reviewer ?? '待审核')}</p>${entry.approval?.note ? `<p>${escape(entry.approval.note)}</p>` : ''}${thumbnails.has(entry.id) ? `<img class="history" src="${thumbnails.get(entry.id)}" alt="历史候选">` : ''}<pre>${escape(entry.prompt)}</pre></details>`).join('')}</details>
            </div>
        </article>`);
    }
    // Offline snapshots embed the shared styles as well as historical images.
    const styles = editable ? `<link rel="stylesheet" href="${escape(opts.styleHref)}">`
        : `<style>${await readFile(new URL('../../style.css', import.meta.url), 'utf8')}</style>`;
    const pageTitle = opts.projectName ? `${escape(opts.projectName)} · 资产评审` : '资产评审';
    const filterButtons = [['all', '全部'], ...Object.keys(project.profiles).map((key) => [key, labelFor(key)])];
    const statusButtons = [['all', '全部状态'], ['candidate', '待评审'], ['approved', '已批准'], ['issue', '需处理']];
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${pageTitle}</title>${styles}</head><body class="asset-review">
    <header class="app-topbar">
        <div class="app-topbar__left">
            ${editable ? `<a class="topbar-back" href="${escape(opts.menuPath)}">← ${escape(opts.menuLabel)}</a>` : ''}
            <h1 class="app-topbar__title">UI 资产评审</h1>
            <div class="review-stats">
                <span class="count-pill">${project.assets.length} 对象</span>
                <span class="count-pill">${jobs.filter((j) => j.status === 'candidate').length} 待审</span>
                <span class="count-pill">${Object.keys(project.masters).length} 母版</span>
            </div>
        </div>
        ${editable ? `<div class="app-topbar__right"><a class="button button--primary button--sm" href="${escape(opts.basePath)}/edit">打开工作台 →</a></div>` : ''}
    </header>
    <div class="review-filterbar">
        <nav class="review-filter-group" aria-label="按类别筛选">${filterButtons.map(([key, label], i) => `<button type="button" data-filter="${escape(key)}" class="filter-chip" aria-pressed="${i === 0}">${escape(label)}</button>`).join('')}</nav>
        <nav class="review-filter-group" aria-label="按状态筛选">${statusButtons.map(([key, label], i) => `<button type="button" data-status-filter="${escape(key)}" class="filter-chip" aria-pressed="${i === 0}">${escape(label)}</button>`).join('')}</nav>
        <input class="setup-field__input review-search" type="search" placeholder="搜索名称或资产 ID" aria-label="搜索名称或资产 ID">
    </div>
    <main class="review-main"><div class="grid">${cards.join('')}</div><footer>快照时间：${escape(new Date().toISOString())}</footer></main>
    <script>
    let activeProfile='all',activeStatus='all';const input=document.querySelector('.review-search');
    function applyFilter(){const q=input.value.toLowerCase();document.querySelectorAll('.review-card').forEach(card=>{const okP=activeProfile==='all'||card.dataset.profile===activeProfile;const okS=activeStatus==='all'||card.dataset.status===activeStatus;const okQ=card.dataset.search.toLowerCase().includes(q);card.hidden=!(okP&&okS&&okQ);});}
    document.querySelectorAll('[data-filter]').forEach(btn=>btn.addEventListener('click',()=>{activeProfile=btn.dataset.filter;document.querySelectorAll('[data-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b===btn)));applyFilter();}));
    document.querySelectorAll('[data-status-filter]').forEach(btn=>btn.addEventListener('click',()=>{activeStatus=btn.dataset.statusFilter;document.querySelectorAll('[data-status-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b===btn)));applyFilter();}));
    input.addEventListener('input',applyFilter);
    document.querySelectorAll('.review-card__backdrops button').forEach(btn=>btn.addEventListener('click',()=>{const stage=btn.closest('.review-card__stage');const preview=stage.querySelector('.preview');const bg=btn.dataset.bg;preview.dataset.backdrop=bg;preview.style.background=bg==='game'?preview.dataset.gameBg:'';stage.querySelectorAll('.review-card__backdrops button').forEach(b=>b.setAttribute('aria-pressed',String(b===btn)));}));
    </script></body></html>`;
    return html;
}

export async function writeReview(root, options = {}) {
    const opts = normalizeAssetOptions(options);
    const html = await renderReview(root, opts);
    const file = path.join(root, opts.workspace, 'review.html');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, html, 'utf8');
    return file;
}

export function assetReviewPlugin(rootOrOptions = {}) {
    return {
        name: 'game-dev-tool-asset-review',
        configureServer(server) {
            server.middlewares.use(createEditorMiddleware(rootOrOptions));
        }
    };
}

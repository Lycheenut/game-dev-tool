import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { readProject, listJobs, jobDirectory, checkCurrent } from './pipeline.mjs';
import { exportImage } from './images.mjs';
import { createEditorMiddleware } from './editor.mjs';
import { normalizeAssetOptions } from './options.mjs';

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const statusLabels = { prepared: '待生产', running: '运行中', unknown: '结果待核对', failed: '技术失败', candidate: '待评审', approved: '已批准', rejected: '已退回' };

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
    const project = await readProject(root, opts);
    const jobs = await listJobs(root, opts);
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
        if (selected ?? job) { try { await checkCurrent(root, selected ?? job, opts); } catch (error) { stale = error.message; } }
        const profile = project.profiles[asset.profile];
        const thumb = thumbnails.get(selected?.id);
        let small = '';
        if (selected) {
            for (const edge of selected.spec.exports) {
                const ratio = edge / Math.max(...selected.spec.canvas);
                small += `<figure><img src="${await dataImage(root, selected, edge, opts)}" width="${Math.round(selected.spec.canvas[0] * ratio)}" height="${Math.round(selected.spec.canvas[1] * ratio)}" alt="${escape(asset.name)} ${edge}px"><figcaption>长边 ${edge}px · 1:1</figcaption></figure>`;
            }
        }
        const next = job?.status === 'candidate'
            ? `${opts.cliCommand} approve ${job.id} --reviewer "审核人姓名"`
            : job?.status === 'unknown' && job.attempts.at(-1)?.provider === 'codex-cli' ? `${opts.cliCommand} collect ${job.id}`
            : job?.status === 'running' ? '任务正在运行；完成后刷新此页。'
            : job?.status === 'prepared' && ['codex', 'svg'].includes(job.spec.route) ? `${opts.cliCommand} run ${job.id}` : `${opts.cliCommand} prepare ${asset.id}`;
        const gameBg = project.colors['surface-glass'] ?? project.colors.surface ?? Object.values(project.colors)[0] ?? '#ffffff';
        cards.push(`<article class="panel" data-profile="${escape(asset.profile)}" data-search="${escape(asset.id + ' ' + asset.name)}">
            <div class="panel__header"><span class="panel__meta">${escape(labelFor(asset.profile))}</span><span class="tag">${escape(statusLabels[(selected ?? job)?.status] ?? '未开始')}</span></div>
            <div class="preview">${thumb ? `<img src="${thumb}" alt="${escape(asset.name)} 候选">` : '<span class="empty">等待第一张候选</span>'}</div>
            <h2 class="panel__title">${escape(asset.name)}</h2><div class="id">${escape(asset.id)}</div>
            ${selected && selected.id !== job?.id ? `<p class="meta">当前展示：${escape(selected.id)}；最新任务：${escape(job.id)} · ${escape(statusLabels[job.status] ?? job.status)}</p>` : ''}
            ${editable ? `<p><a class="route-link" href="${escape(opts.basePath)}/edit?asset=${encodeURIComponent(asset.id)}">编辑需求 →</a></p>` : ''}
            <p class="meta">${escape(selected?.provenance?.provider ?? asset.route)}${selected?.provenance?.model ? ' / ' + escape(selected.provenance.model) : selected?.provenance?.provider === 'codex-cli' ? ' / 图像模型变体未确认' : ''}</p>
            <p class="brief">${escape(asset.brief)}</p>
            ${stale ? `<p class="issue">${escape(stale)}</p>` : ''}
            ${job?.status === 'unknown' ? `<p class="issue">${escape(job.attempts.at(-1)?.error ?? '结果需要核对，请检查任务日志。')}</p>` : ''}
            ${selected?.report.errors.map((message) => `<p class="issue">${escape(message)}</p>`).join('') ?? ''}
            ${selected?.report.warnings.map((message) => `<p class="warning">${escape(message)}</p>`).join('') ?? ''}
            ${selected ? `<details><summary>实际尺寸与背景检查</summary><p class="meta">${escape(selected.id)} · ${escape(statusLabels[selected.status])}。大图仅用于浏览，以以下 1:1 导出图检查可读性。</p><div class="sizes">${small}</div><div class="backgrounds">${['white', 'black', 'game'].map((bg) => `<div class="${bg}"${bg === 'game' ? ` style="background:${escape(gameBg)}"` : ''}><img src="${thumb}" alt="${bg} 背景检查"></div>`).join('')}</div><div class="backgrounds"><div class="white"><img class="gray" src="${thumb}" alt="灰度检查"></div><div class="white"><img class="silhouette" src="${thumb}" alt="剪影检查"></div></div></details>` : ''}
            <details><summary>任务与评审记录 · ${history.length}</summary><p>来源：${escape(asset.source)}${asset.heading ? ' / ' + escape(asset.heading) : ''}</p><p>母版：${escape(project.masters[profile.style]?.job ?? '尚未批准')}</p>
            <pre>${escape(next)}</pre><p class="meta">确认成品后执行审核命令；以 --master 选定风格母版。run 使用 Codex CLI 内置出图和 Codex 额度。</p>
            ${history.map((entry) => `<details><summary>${escape(statusLabels[entry.status])} · ${escape(entry.id)}</summary><p>${escape(entry.spec.stage)} / ${escape(entry.provenance?.provider ?? '尚未产出')} · ${escape(entry.approval?.reviewer ?? '待审核')}</p><p>${escape(entry.approval?.note)}</p>${thumbnails.has(entry.id) ? `<img class="history" src="${thumbnails.get(entry.id)}" alt="历史候选">` : ''}<pre>${escape(entry.prompt)}</pre></details>`).join('')}</details>
        </article>`);
    }
    // Offline snapshots embed the shared styles as well as historical images.
    const styles = editable ? `<link rel="stylesheet" href="${escape(opts.styleHref)}">`
        : `<style>${await readFile(new URL('../../style.css', import.meta.url), 'utf8')}</style>`;
    const pageTitle = opts.projectName ? `${escape(opts.projectName)} · 资产评审` : '资产评审';
    const filterButtons = [['all', '全部'], ...Object.keys(project.profiles).map((key) => [key, labelFor(key)])];
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${pageTitle}</title>${styles}</head><body class="asset-review dev-menu"><header class="dev-menu__header">
    <div class="heading"><div><h1 class="dev-menu__title">UI 资产评审</h1><p class="dev-menu__summary">从设计来源到可交付资源。先检查主体、材质与小尺寸辨识，再确认母版和成品。此处的组件图是自动绘制的结构原型；生成来源与审核状态逐项记录。</p></div>${editable ? `<a class="route-link" href="${escape(opts.menuPath)}">${escape(opts.menuLabel)}</a>` : ''}</div>
    ${editable ? `<div class="dev-menu__actions editor-actions"><a class="route-link" href="${escape(opts.basePath)}/edit">编辑资产清单、风格与配色 →</a></div>` : ''}
    <div class="dev-menu__actions stats"><span class="panel panel__meta">${project.assets.length} 个基础对象</span><span class="panel panel__meta">${jobs.filter((j) => j.status === 'candidate').length} 个待审候选</span><span class="panel panel__meta">${Object.keys(project.masters).length} 组已批准母版</span></div>
    <nav class="dev-menu__actions filters" aria-label="筛选资产">${filterButtons.map(([key, label], i) => `<button data-filter="${escape(key)}" class="button" aria-pressed="${i === 0}">${escape(label)}</button>`).join('')}<input class="setup-field__input" type="search" placeholder="搜索名称或资产 ID" aria-label="搜索名称或资产 ID"></nav></header><main><div class="grid">${cards.join('')}</div><footer>快照：${escape(new Date().toISOString())} · 刷新 ${escape(opts.basePath)} 查看最新任务。游戏发布资源使用独立的版本索引。</footer></main><script>
    let active='all';const input=document.querySelector('input');function filter(){const query=input.value.toLowerCase();document.querySelectorAll('article').forEach(card=>{card.hidden=(active!=='all'&&card.dataset.profile!==active)||!card.dataset.search.toLowerCase().includes(query)})}document.querySelectorAll('[data-filter]').forEach(button=>button.addEventListener('click',()=>{active=button.dataset.filter;document.querySelectorAll('[data-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));filter()}));input.addEventListener('input',filter);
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

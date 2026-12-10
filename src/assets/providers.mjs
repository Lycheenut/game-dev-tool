import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { digest, readJob, saveJob, jobDirectory, importCandidate, checkCurrent } from './pipeline.mjs';
import { normalizeAssetOptions } from './options.mjs';

function serviceUrl(value, fallback) {
    const url = new URL(value || fallback);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search) throw new Error('服务地址须为不含凭据或查询参数的 HTTP(S) 地址。');
    return url.href.replace(/\/$/, '');
}

export async function readInputs(root, job, options = {}) {
    const directory = jobDirectory(root, job.id, options);
    const images = await Promise.all(job.spec.references.map((reference) => readFile(path.join(directory, reference.file))));
    const mask = job.spec.maskHash ? await readFile(path.join(directory, 'mask.png')) : null;
    return { images, mask };
}

// Workflow must use explicit file inputs and SaveImage output, never Krita placeholders.
export async function submitComfy(root, id, workflowFile, { baseUrl = process.env.COMFYUI_URL, fetchImpl = fetch, subfolder, ...rest } = {}) {
    const opts = normalizeAssetOptions(rest);
    const job = await readJob(root, id, opts);
    if (job.status !== 'prepared') throw new Error('只可提交尚未运行的任务。');
    await checkCurrent(root, job, opts);
    const endpoint = serviceUrl(baseUrl, 'http://127.0.0.1:8188');
    const graphText = await readFile(workflowFile, 'utf8');
    const graph = JSON.parse(graphText);
    if (!Object.keys(graph).length || Object.values(graph).some((node) => !node.class_type || /krita/i.test(node.class_type))) throw new Error('请提供不依赖 Krita 占位节点的 ComfyUI API 工作流。');
    if (Object.values(graph).filter((node) => node.class_type === 'SaveImage').length !== 1) throw new Error('工作流需包含且只包含一个 SaveImage 输出节点，batch_size 设为 1。');
    const { images, mask } = await readInputs(root, job, opts);
    const substitutions = { '{{prompt}}': job.prompt };
    const uploadSubfolder = subfolder ?? opts.comfySubfolder;
    for (const [index, bytes] of [...images, ...(mask ? [mask] : [])].entries()) {
        const filename = `${job.id}-${index}.png`;
        const form = new FormData();
        form.set('image', new Blob([bytes], { type: 'image/png' }), filename);
        form.set('subfolder', uploadSubfolder);
        const response = await fetchImpl(`${endpoint}/upload/image`, { method: 'POST', body: form, signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error(`ComfyUI 上传失败：HTTP ${response.status}`);
        const saved = await response.json();
        substitutions[index < images.length ? `{{image:${index}}}` : '{{mask}}'] = [saved.subfolder, saved.name].filter(Boolean).join('/');
    }
    function replace(value) {
        if (Array.isArray(value)) return value.map(replace);
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replace(item)]));
        if (typeof value === 'string' && /^\{\{.*\}\}$/.test(value)) {
            if (!(value in substitutions)) throw new Error(`缺少工作流输入：${value}`);
            return substitutions[value];
        }
        return value;
    }
    const resolvedGraph = replace(graph);
    const attempt = { provider: 'comfyui', endpoint, workflowHash: digest(graphText), workflow: resolvedGraph, at: new Date().toISOString() };
    job.status = 'running';
    job.attempts.push(attempt);
    await saveJob(root, job, opts);
    try {
        const response = await fetchImpl(`${endpoint}/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: resolvedGraph }), signal: AbortSignal.timeout(15000) });
        if (!response.ok) { job.status = response.status >= 500 ? 'unknown' : 'failed'; throw new Error(`ComfyUI 提交失败：HTTP ${response.status}`); }
        const result = await response.json();
        if (!result.prompt_id) throw new Error('ComfyUI 未返回任务 ID。');
        attempt.promptId = result.prompt_id;
        await saveJob(root, job, opts);
        return job;
    } catch (error) {
        if (!attempt.promptId && job.status === 'running') job.status = 'unknown';
        await saveJob(root, job, opts);
        throw error;
    }
}

export async function collectComfy(root, id, { fetchImpl = fetch, ...rest } = {}) {
    const opts = normalizeAssetOptions(rest);
    const job = await readJob(root, id, opts);
    const attempt = job.attempts.at(-1);
    if (job.status !== 'running' || attempt?.provider !== 'comfyui' || !attempt.promptId) throw new Error('此任务没有可查询的 ComfyUI 作业。');
    const response = await fetchImpl(`${attempt.endpoint}/history/${encodeURIComponent(attempt.promptId)}`, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`读取 ComfyUI 历史失败：HTTP ${response.status}`);
    const history = (await response.json())[attempt.promptId];
    if (!history) return job;
    if (history.status?.status_str === 'error') { job.status = 'failed'; await saveJob(root, job, opts); throw new Error('ComfyUI 工作流执行失败，请查看服务历史。'); }
    if (!history.status?.completed) return job;
    const images = Object.values(history.outputs ?? {}).flatMap((output) => output.images ?? []).filter((entry) => entry.type === 'output');
    if (images.length !== 1) throw new Error('工作流必须输出一张成品；请检查历史并手动 import 所选结果。');
    const [image] = images;
    const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder ?? '', type: 'output' });
    const output = await fetchImpl(`${attempt.endpoint}/view?${query}`, { signal: AbortSignal.timeout(15000) });
    if (!output.ok) throw new Error(`读取 ComfyUI 图片失败：HTTP ${output.status}`);
    return importCandidate(root, id, Buffer.from(await output.arrayBuffer()), { provider: 'comfyui', model: null, workflowHash: attempt.workflowHash, promptId: attempt.promptId }, opts);
}

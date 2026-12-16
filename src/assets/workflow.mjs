import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { readProject, listJobs, readJob, saveJob, prepare, importExternalCandidate, decide, checkCurrent, withLock, digest, readJson, jobDirectory, localPath } from './pipeline.mjs';
import { resolveCliRegistry, runCli, collectCli, allCliStatus } from './generators.mjs';
import { exportImage, validateExternalImport } from './images.mjs';
import { normalizeAssetOptions } from './options.mjs';

export { runCli, collectCli };

const fail = (message, status = 409) => Object.assign(new Error(message), { status });
function parseCropParam(crop) {
    if (crop === undefined || crop === null) return undefined;
    if (typeof crop !== 'object' || Array.isArray(crop)
        || !Number.isFinite(crop.scale) || !Number.isFinite(crop.offsetX) || !Number.isFinite(crop.offsetY)) {
        throw fail('裁切参数格式无效。', 400);
    }
    return { scale: crop.scale, offsetX: crop.offsetX, offsetY: crop.offsetY };
}
const alive = (pid) => {
    if (!Number.isInteger(pid) || pid < 1) return false;
    try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};
const revision = (job) => digest(JSON.stringify(job));
export const imageUrl = (id, edge = 'preview', basePath = '/dev/assets') => `${basePath}/image?job=${encodeURIComponent(id)}&edge=${edge}`;

export function createAssetWorkflow(root, { run, collect, status, ...rest } = {}) {
    const opts = normalizeAssetOptions(rest);
    const runner = run ?? ((r, id, options) => runCli(r, id, options));
    const collector = collect ?? ((r, id, options) => collectCli(r, id, options));
    const inspectStatus = status ?? (() => allCliStatus(root, opts));
    const active = new Set();
    let queue = Promise.resolve();
    const isActive = (job) => active.has(job.id) || (['queued', 'running'].includes(job.status)
        && !job.attempts.at(-1)?.finishedAt && alive(job.childPid ?? job.runnerPid));

    // Only short commits wait for a competing writer; generation never holds this lock.
    async function transaction(action) {
        for (let attempt = 0; ; attempt++) {
            try { return await withLock(root, action, opts); }
            catch (error) {
                if (!error.message.startsWith('已有资产操作') || attempt >= 40) throw error;
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        }
    }

    async function snapshot() {
        const registry = await resolveCliRegistry(root, { ...opts, detectLocal: false });
        const project = await readProject(root, { ...opts, registry });
        const manifest = await readJson(localPath(root, `${opts.publicDir}/${opts.releasePrefix}/manifest.json`), null);
        const masterJobs = new Set(Object.values(project.masters ?? {}).map((entry) => entry?.job).filter(Boolean));
        const publishedJobs = new Set(Object.values(manifest?.assets ?? {}).map((entry) => entry?.job).filter(Boolean));
        const allJobs = await Promise.all((await listJobs(root, opts)).map(async (job) => {
            let stale = '';
            try { await checkCurrent(root, job, { ...opts, registry }); } catch (error) { stale = error.message; }
            const running = isActive(job);
            const collectable = Boolean(registry.getByAttemptProvider(job.attempts.at(-1)?.provider)?.supportsCollect);
            const isMaster = masterJobs.has(job.id);
            const isPublished = publishedJobs.has(job.id);
            return {
                ...job,
                revision: revision(job),
                stale,
                active: running,
                collectable,
                isMaster,
                isPublished,
                deletable: !running && !isMaster && !isPublished,
                displayStatus: ['queued', 'running'].includes(job.status) && !running ? 'unknown' : job.status,
                preview: job.sha256 ? imageUrl(job.id, 'preview', opts.basePath) : null,
                original: job.sha256 ? imageUrl(job.id, 'original', opts.basePath) : null
            };
        }));
        const jobs = allJobs.filter((job) => !job.staged);
        const stagedJobs = allJobs.filter((job) => Boolean(job.staged));
        const states = Object.fromEntries(project.assets.map((asset) => {
            const history = jobs.filter((job) => job.spec.assetId === asset.id);
            const latest = history.at(-1);
            const pending = history.filter((job) => job.status === 'candidate' && !job.stale && !job.report?.errors.length);
            const approved = history.filter((job) => job.status === 'approved' && !job.stale)
                .sort((a, b) => a.approval.at.localeCompare(b.approval.at)).at(-1);
            const needsSelection = pending.some((job) => !approved || job.createdAt > approved.approval.at);
            const unresolved = history.some((job) => ['queued', 'running', 'unknown'].includes(job.status) && !job.active);
            const state = history.some((job) => job.active) ? 'running' : unresolved ? 'issue' : needsSelection ? 'review'
                : latest && (latest.stale || ['failed', 'rejected'].includes(latest.displayStatus) || latest.report?.errors.length) ? 'issue'
                : approved ? 'approved' : 'ready';
            return [asset.id, { state, latest: latest?.id ?? null, pending: pending.map((job) => job.id), approved: approved?.id ?? null }];
        }));
        return { jobs, stagedJobs, states, masters: project.masters, colors: project.colors, published: manifest?.assets ?? {} };
    }

    function enqueue(job) {
        active.add(job.id);
        queue = queue.then(async () => {
            try {
                await runner(root, job.id, { transaction, ...opts });
            } catch (error) {
                await transaction(async () => {
                    const current = await readJob(root, job.id, opts);
                    if (['queued', 'prepared', 'running', 'unknown'].includes(current.status)) {
                        current.status = current.attempts.length ? 'unknown' : 'failed';
                        current.error = error.message;
                        await saveJob(root, current, opts);
                    }
                });
            } finally { active.delete(job.id); }
        }).catch(() => { active.delete(job.id); }); // Persisted running state remains recoverable if a commit fails.
    }

    async function action(body) {
        if (body.action === 'generate') {
            const staged = body.staged === true;
            const job = await transaction(async () => {
                const jobs = await listJobs(root, opts);
                const [catalog, design] = await Promise.all([opts.catalogPath, opts.designPath].map((file) => readFile(localPath(root, file), 'utf8')));
                if (body.revision !== digest(catalog + '\0' + design)) throw fail('需求已变化，请重新加载后生成。');
                if (!staged) {
                    const history = jobs.filter((entry) => !entry.staged && entry.spec.assetId === body.assetId);
                    if (history.some((entry) => isActive(entry))) throw fail('该资产已有任务排队或运行中。');
                    if (history.some((entry) => ['running', 'queued', 'unknown'].includes(entry.status))) throw fail('先收集或确认结束结果待核对的任务，再生成新候选。');
                }
                const registry = await resolveCliRegistry(root, opts);
                const asset = JSON.parse(catalog).assets.find((entry) => entry.id === body.assetId);
                const format = body.format ?? asset?.format ?? 'image';
                const defaultRoute = registry.supports(registry.defaultRoute, format) ? registry.defaultRoute : registry.forFormat(format)[0]?.id;
                const route = body.route ?? defaultRoute;
                if (!['image', 'svg'].includes(format) || !route || !registry.supports(route, format)) {
                    throw fail('请选择受支持的图像类型与生成工具。', 422);
                }
                if (body.referenceImages !== undefined && !Array.isArray(body.referenceImages)) {
                    throw fail('参考原图列表格式无效。', 400);
                }
                if (body.selectedColors !== undefined && !Array.isArray(body.selectedColors)) {
                    throw fail('配色选择列表格式无效。', 400);
                }
                const prepared = await prepare(root, body.assetId, {
                    ...opts,
                    registry,
                    format,
                    route,
                    stage: body.stage ?? 'production',
                    styleReference: body.styleReference,
                    variant: randomUUID(),
                    edit: body.parent || undefined,
                    referenceImages: body.referenceImages,
                    selectedColors: body.selectedColors,
                    correction: body.correction || ''
                });
                if (staged) prepared.staged = true;
                prepared.status = 'queued';
                prepared.runnerPid = process.pid;
                await saveJob(root, prepared, opts);
                enqueue(prepared);
                return prepared;
            });
            return staged ? { job: job.id, staged: true } : { job: job.id };
        }
        if (body.action === 'commit-candidates') {
            const rawStagedIds = body.stagedJobIds === undefined ? [] : body.stagedJobIds;
            const rawExternal = body.externalImports === undefined ? [] : body.externalImports;
            if (!Array.isArray(rawStagedIds) || !Array.isArray(rawExternal)) {
                throw fail('待添加候选列表格式无效。', 400);
            }
            const stagedJobIds = [...new Set(rawStagedIds)];
            if (stagedJobIds.some((id) => typeof id !== 'string' || !id.trim())) {
                throw fail('无效的预览任务 ID。', 400);
            }
            if (stagedJobIds.length + rawExternal.length === 0) {
                throw fail('请先生成或导入至少一个候选。', 400);
            }
            return transaction(async () => {
                const [catalog, design] = await Promise.all([opts.catalogPath, opts.designPath].map((file) => readFile(localPath(root, file), 'utf8')));
                if (body.revision !== digest(catalog + '\0' + design)) throw fail('需求已变化，请重新加载后再添加候选。');
                const asset = JSON.parse(catalog).assets.find((entry) => entry.id === body.assetId);
                if (!asset) throw fail(`未知资产：${body.assetId}`, 404);

                const stagedJobsToPromote = [];
                for (const jobId of stagedJobIds) {
                    const job = await readJob(root, jobId, opts);
                    if (!job.staged || job.spec.assetId !== body.assetId || isActive(job) || job.status !== 'candidate') {
                        throw fail('存在尚未完成或无效的生成预览，无法添加。', 409);
                    }
                    stagedJobsToPromote.push(job);
                }

                const validatedExternal = [];
                for (const item of rawExternal) {
                    if (!item || typeof item !== 'object') throw fail('外部候选数据无效。', 400);
                    if (typeof item.contentBase64 !== 'string' || !item.contentBase64.trim()) {
                        throw fail('请选择要导入的图片文件。', 400);
                    }
                    const bytes = Buffer.from(item.contentBase64, 'base64');
                    if (!bytes.length) throw fail('请选择非空图片文件。', 400);
                    const format = item.format ?? body.format ?? asset.format ?? 'image';
                    if (!['image', 'svg'].includes(format)) throw fail('图像类型只能是 image 或 svg。', 422);
                    const crop = parseCropParam(item.crop);
                    try {
                        await validateExternalImport(bytes, format);
                    } catch (error) {
                        if (error.status) throw error;
                        throw fail(error.message, 422);
                    }
                    validatedExternal.push({ item, bytes, format, crop });
                }

                const promoted = [];
                for (const job of stagedJobsToPromote) {
                    delete job.staged;
                    await saveJob(root, job, opts);
                    promoted.push(job.id);
                }

                const imported = [];
                for (const { item, bytes, format, crop } of validatedExternal) {
                    try {
                        const result = await importExternalCandidate(root, body.assetId, bytes, {
                            ...opts,
                            format,
                            stage: item.stage ?? body.stage ?? 'production',
                            styleReference: 'none',
                            variant: randomUUID(),
                            crop,
                            enforceCanvasFit: true,
                            prompt: typeof item.prompt === 'string' ? item.prompt : '',
                            filename: typeof item.filename === 'string' ? item.filename : ''
                        });
                        imported.push(result.job.id);
                    } catch (error) {
                        if (error.status) throw error;
                        throw fail(error.message, 422);
                    }
                }
                return { jobs: [...promoted, ...imported], promoted, imported };
            });
        }
        if (body.action === 'import') {
            if (typeof body.contentBase64 !== 'string' || !body.contentBase64.trim()) {
                throw fail('请选择要导入的图片文件。', 400);
            }
            const bytes = Buffer.from(body.contentBase64, 'base64');
            if (!bytes.length) throw fail('请选择非空图片文件。', 400);
            return transaction(async () => {
                const [catalog, design] = await Promise.all([opts.catalogPath, opts.designPath].map((file) => readFile(localPath(root, file), 'utf8')));
                if (body.revision !== digest(catalog + '\0' + design)) throw fail('需求已变化，请重新加载后导入。');
                const asset = JSON.parse(catalog).assets.find((entry) => entry.id === body.assetId);
                if (!asset) throw fail(`未知资产：${body.assetId}`, 404);
                const format = body.format ?? asset.format ?? 'image';
                if (!['image', 'svg'].includes(format)) throw fail('图像类型只能是 image 或 svg。', 422);
                try {
                    const imported = await importExternalCandidate(root, body.assetId, bytes, {
                        ...opts,
                        format,
                        stage: body.stage ?? 'production',
                        styleReference: body.styleReference ?? 'none',
                        variant: randomUUID(),
                        edit: body.parent || undefined,
                        correction: body.correction || '',
                        crop: parseCropParam(body.crop),
                        prompt: typeof body.prompt === 'string' ? body.prompt : '',
                        filename: typeof body.filename === 'string' ? body.filename : ''
                    });
                    return { job: imported.job.id, usedDefaultPrompt: imported.usedDefaultPrompt };
                } catch (error) {
                    if (error.status) throw error;
                    throw fail(error.message, 422);
                }
            });
        }
        return transaction(async () => {
            const job = await readJob(root, body.job, opts);
            if (body.revision !== revision(job)) throw fail('该候选状态已变化，请刷新后操作。');
            if (isActive(job)) throw fail('任务仍在运行，完成后才能操作。');
            if (body.action === 'collect') {
                if (!['running', 'unknown'].includes(job.status)) throw fail('此任务没有待收集的结果。');
                await collector(root, job.id, { allowStale: true, ...opts });
            } else if (body.action === 'dismiss') {
                if (!['queued', 'running', 'unknown'].includes(job.status) || body.confirmed !== true) throw fail('请先核对已有输出，并确认结束此次任务。');
                job.status = 'failed';
                job.error = '已核对并结束；再次生成将创建新候选。';
                await saveJob(root, job, opts);
            } else if (body.action === 'discard-staged') {
                if (!job.staged) throw fail('只能移除暂存区的预览。', 409);
                const jobsRoot = path.resolve(root, opts.workspace, 'jobs');
                const targetDir = path.resolve(jobDirectory(root, job.id, opts));
                if (path.dirname(targetDir) !== jobsRoot) throw fail('无效任务目录。', 400);
                await rm(targetDir, { recursive: true, force: true });
                return { job: job.id, discarded: true };
            } else if (body.action === 'delete') {
                if (body.confirmed !== true) throw fail('请确认删除此候选版本。', 400);
                const masters = await readJson(localPath(root, opts.mastersPath), {});
                if (Object.values(masters).some((entry) => entry?.job === job.id)) {
                    throw fail('此版本正在作为风格参考使用，请先切换其他风格参考后再删除。', 409);
                }
                const manifest = await readJson(localPath(root, `${opts.publicDir}/${opts.releasePrefix}/manifest.json`), null);
                if (Object.values(manifest?.assets ?? {}).some((entry) => entry?.job === job.id)) {
                    throw fail('此版本已发布到线上清单，无法删除。', 409);
                }
                const jobsRoot = path.resolve(root, opts.workspace, 'jobs');
                const targetDir = path.resolve(jobDirectory(root, job.id, opts));
                if (path.dirname(targetDir) !== jobsRoot) throw fail('无效任务目录。', 400);
                await rm(targetDir, { recursive: true, force: true });
                if (job.approvedFile) {
                    const approvedRoot = localPath(root, opts.approvedDir);
                    const approvedDir = path.dirname(localPath(root, job.approvedFile));
                    if (path.basename(approvedDir) === job.id && !path.relative(approvedRoot, approvedDir).startsWith('..')) {
                        await rm(approvedDir, { recursive: true, force: true });
                    }
                }
                return { job: job.id, deleted: true };
            } else if (body.action === 'save') {
                await decide(root, job.id, { master: body.master === true, ...opts });
            } else if (['approve', 'reject', 'master'].includes(body.action)) {
                await decide(root, job.id, { reviewer: body.reviewer, note: body.note, reject: body.action === 'reject', master: body.action === 'master', ...opts });
            } else throw fail('不支持的工作台操作。', 400);
            return { job: job.id };
        });
    }

    async function image(id, edge) {
        const job = await readJob(root, id, opts);
        if (!job.sha256) throw fail('此任务尚无候选图片。', 404);
        if (edge === 'original') return readFile(path.join(jobDirectory(root, id, opts), 'output.png'));
        if (edge === 'preview') return exportImage(await readFile(path.join(jobDirectory(root, id, opts), 'output.png')), job.spec, 256);
        if (!job.spec.exports.includes(Number(edge)) || !/^\d+$/.test(edge)) throw fail('无效预览尺寸。', 400);
        return readFile(path.join(jobDirectory(root, id, opts), `${edge}.png`));
    }

    return { snapshot, action, image, status: inspectStatus, idle: () => queue };
}

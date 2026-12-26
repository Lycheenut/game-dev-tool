import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir, rename, open, unlink, access, rm } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { inspectImage, normalizeImage, exportImage, compositeEdit, validateExternalImport, normalizeReferenceImageBytes, applyCropTransform } from './images.mjs';
import { normalizeAssetOptions } from './options.mjs';
import { readSliceConfig, exportAssetSlices } from './slices.mjs';

export const workspace = '.asset-work';
export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const jsonText = (value) => JSON.stringify(value, null, 2) + '\n';
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;

export function assertId(value) {
    if (typeof value !== 'string' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(value)) throw new Error(`无效标识：${value}`);
    return value;
}

export function localPath(root, relative) {
    const resolved = path.resolve(root, relative);
    const difference = path.relative(path.resolve(root), resolved);
    if (difference.startsWith('..') || path.isAbsolute(difference)) throw new Error('路径超出项目目录。');
    return resolved;
}

export async function readJson(file, fallback) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}

async function retryWindowsFileOperation(action) {
    // Windows can briefly retain a just-replaced/deleted file. Never retry the business operation.
    for (let attempt = 0; ; attempt++) {
        try { return await action(); }
        catch (error) {
            if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 5) throw error;
            await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
        }
    }
}

export async function saveJson(file, value) {
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, jsonText(value), 'utf8');
    await retryWindowsFileOperation(() => rename(temporary, file));
}

export async function withLock(root, action, options = {}) {
    const opts = normalizeAssetOptions(options);
    await mkdir(path.join(root, opts.workspace), { recursive: true });
    const lockPath = path.join(root, opts.workspace, 'lock');
    let lock;
    try { lock = await retryWindowsFileOperation(() => open(lockPath, 'wx')); }
    catch (error) {
        if (error.code === 'EEXIST') throw new Error(`已有资产操作运行中；若进程已结束，删除 ${opts.workspace}/lock 后重试。`);
        throw error;
    }
    try { await lock.writeFile(String(process.pid)); return await action(); }
    finally { await lock.close(); await unlink(lockPath); }
}

async function getRegistry(root, options = {}) {
    if (options?.registry) return options.registry;
    const { resolveCliRegistry } = await import('./generators.mjs');
    return resolveCliRegistry(root, options);
}

export async function validateProject(root, catalog, design) {
    if (catalog?.version !== 1 || !Array.isArray(catalog.assets) || !catalog.profiles || typeof catalog.profiles !== 'object') throw new Error('不支持的资产清单。');
    const frontMatter = design.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!frontMatter) throw new Error('DESIGN.md 缺少 YAML token。');
    const { colors } = parseYaml(frontMatter[1]);
    if (!colors || typeof colors !== 'object' || Array.isArray(colors) || Object.values(colors).some((color) => !/^#[0-9a-f]{6}$/i.test(color))) throw new Error('颜色必须使用六位十六进制值。');
    const hasText = (value) => typeof value === 'string' && value.trim().length > 0;
    const validEdge = (value) => Number.isInteger(value) && value >= 16 && value <= 3840;
    const validCanvas = (value) => Array.isArray(value) && value.length === 2 && value.every(validEdge);
    for (const [id, profile] of Object.entries(catalog.profiles)) {
        assertId(id);
        if (!profile || !hasText(profile.style) || !hasText(profile.prompt)) throw new Error(`请填写类别风格与描述：${id}`);
        if (profile.label !== undefined && !hasText(profile.label)) throw new Error(`请填写风格规格名称：${id}`);
        if (!validCanvas(profile.canvas)) throw new Error(`无效画布：${id}`);
        if (!Array.isArray(profile.exports) || !profile.exports.length || !profile.exports.every(validEdge)
            || new Set(profile.exports).size !== profile.exports.length) throw new Error(`无效导出尺寸：${id}`);
        if (!['transparent', 'opaque'].includes(profile.background)) throw new Error(`无效背景：${id}`);
    }
    const ids = new Set();
    for (const asset of catalog.assets) {
        assertId(asset.id);
        if (ids.has(asset.id)) throw new Error(`重复资产：${asset.id}`);
        ids.add(asset.id);
        const profile = Object.hasOwn(catalog.profiles, asset.profile) && catalog.profiles[asset.profile];
        if (!profile) throw new Error(`未定义类别：${asset.profile}`);
        if (!hasText(asset.name) || !hasText(asset.brief)) throw new Error(`请填写名称与画面描述：${asset.id}`);
        if (!validCanvas(asset.canvas ?? profile.canvas)) throw new Error(`无效画布：${asset.id}`);
        const canvas = asset.canvas ?? profile.canvas;
        if (profile.exports.some((edge) => Math.round(Math.min(...canvas) * edge / Math.max(...canvas)) < 1)) throw new Error(`画布过窄，最小导出图的短边不足 1px：${asset.id}`);
        const format = asset.format ?? 'image';
        if (!['image', 'svg'].includes(format)) throw new Error(`无效图像类型：${asset.id}`);
        if (!hasText(asset.source)) throw new Error(`请选择设计来源：${asset.id}`);
        const source = await readFile(localPath(root, asset.source), 'utf8');
        if (asset.heading && !source.split(/\r?\n/).some((line) => line === `## ${asset.heading}` || line === `### ${asset.heading}`)) throw new Error(`设计来源中找不到标题：${asset.heading}`);
    }
    return colors;
}

export async function readProject(root, options = {}) {
    const opts = normalizeAssetOptions(options);
    const catalog = await readJson(localPath(root, opts.catalogPath));
    const colors = await validateProject(root, catalog, await readFile(localPath(root, opts.designPath), 'utf8'));
    return { ...catalog, colors, masters: await readJson(localPath(root, opts.mastersPath), {}) };
}

export async function listJobs(root, options = {}) {
    const opts = normalizeAssetOptions(options);
    let entries;
    try { entries = await readdir(path.join(root, opts.workspace, 'jobs')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return (await Promise.all(entries.map((id) => readJob(root, id, opts)))).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export const jobDirectory = (root, id, options = {}) => path.join(root, normalizeAssetOptions(options).workspace, 'jobs', assertId(id));
export const readJob = (root, id, options = {}) => readJson(path.join(jobDirectory(root, id, options), 'job.json'));
export const saveJob = (root, job, options = {}) => saveJson(path.join(jobDirectory(root, job.id, options), 'job.json'), job);

export async function checkCurrent(root, job, options = {}) {
    const project = await readProject(root, options);
    const asset = project.assets.find((entry) => entry.id === job.spec.assetId);
    if (!asset) throw new Error('资产已移除。');
    const profile = project.profiles[asset.profile];
    const currentColors = Array.isArray(job.spec.selectedColors)
        ? Object.fromEntries(job.spec.selectedColors
            .filter((token) => Object.hasOwn(project.colors, token))
            .map((token) => [token, project.colors[token]]))
        : project.colors;
    const current = {
        profile: asset.profile, style: profile.style,
        canvas: asset.canvas ?? profile.canvas, exports: profile.exports, background: profile.background,
        colors: currentColors, brief: asset.brief, stylePrompt: profile.prompt
    };
    for (const [key, value] of Object.entries(current)) {
        if (JSON.stringify(canonical(value)) !== JSON.stringify(canonical(job.spec[key]))) throw new Error(`任务规格已过期（${key}），请按当前需求生成新候选。`);
    }
    if (job.spec.styleReference === 'master') {
        const master = project.masters[job.spec.style];
        const reference = job.spec.references.find((entry) => entry.role === 'style-reference');
        const expectedHash = master?.job === job.id ? job.sha256 : reference?.sha256;
        if (!master || master.sha256 !== expectedHash) throw new Error('风格母版已变化，请按当前母版生成新候选。');
    }
    return asset;
}

export function buildAssetPrompt({
    asset,
    profile,
    profileLabel,
    colors = {},
    selectedColors,
    stage = 'production',
    format,
    references = [],
    correction = '',
    includeFormatRules = false
}) {
    const canvas = asset.canvas ?? profile.canvas;
    const resolvedFormat = format ?? asset.format ?? 'image';
    const resolvedProfileLabel = (typeof profileLabel === 'string' && profileLabel.trim())
        ? profileLabel.trim()
        : (typeof profile?.label === 'string' && profile.label.trim() ? profile.label.trim() : asset.profile);
    const selectedTokens = Array.isArray(selectedColors)
        ? selectedColors.filter((token) => typeof token === 'string' && Object.hasOwn(colors, token))
        : [];
    const colorSummary = selectedTokens.map((token) => `${token} (${colors[token]})`).join('、');
    return [
        `用途：${resolvedProfileLabel} 资产，${stage === 'explore' ? '视觉探索候选' : '独立交付候选'}。`,
        `主体与画面要求：${asset.brief}`,
        `视觉语言：${profile.prompt}`,
        '仅交付当前资产本身；其他资产、文字、动态数值与交互状态由程序组合，不绘制整套使用界面。',
        `画布：${canvas.join('x')}。背景：${profile.background === 'transparent' ? '真实透明，保留柔和半透明边缘' : '完整不透明背景'}。`,
        ...(colorSummary ? [`配色参考：${colorSummary}；文本与数字不入画。`] : []),
        ...references.map((ref, index) => `参考图 ${index + 1}：${ref.role === 'edit-target' ? '要修改的原图，保留未要求修改的形状、材质、光源和构图' : '仅作为风格与材质参考，主体按本任务要求'}。`),
        ...(correction ? [`本次只修改：${correction}`] : []),
        ...(includeFormatRules && resolvedFormat === 'svg'
            ? ['输出格式：请直接输出单个完整 <svg> 源码（显式设置 width、height 与 viewBox，仅使用呈现属性与基础矢量元素，不包含脚本、外部资源、文字或滤镜）。']
            : []),
        '无文字、数字、水印或棋盘格背景。主体轮廓完整，小尺寸关键部件清晰。'
    ].join('\n');
}

/**
 * Resolve one or more edit-target reference images from candidates, project files, or uploads.
 */
export async function resolveEditReferences(root, assetId, options = {}) {
    const opts = normalizeAssetOptions(options);
    const editReferences = [];
    let primaryParentId = null;
    if (Array.isArray(options.referenceImages)) {
        for (const item of options.referenceImages) {
            if (!item || typeof item !== 'object') throw new Error('无效的参考原图项。');
            if (item.kind === 'candidate') {
                if (typeof item.jobId !== 'string' || !item.jobId.trim()) throw new Error('请选择有效的候选任务。');
                const job = await readJob(root, item.jobId, opts);
                if (!['candidate', 'approved', 'rejected'].includes(job.status)) {
                    throw new Error('参考候选必须是有效的已完成候选。');
                }
                const bytes = await readFile(path.join(jobDirectory(root, job.id, opts), 'output.png'));
                const sameAsset = job.spec.assetId === assetId;
                if (sameAsset && !primaryParentId) primaryParentId = job.id;
                editReferences.push({
                    role: 'edit-target',
                    bytes,
                    label: sameAsset
                        ? `已有候选 · ${job.id}`
                        : `其他资产候选 · ${job.name || job.spec.assetId} · ${job.id}`,
                    source: { kind: 'candidate', jobId: job.id, assetId: job.spec.assetId }
                });
            } else if (item.kind === 'upload') {
                let raw = null;
                if (item.bytes instanceof Uint8Array) raw = item.bytes;
                else if (typeof item.contentBase64 === 'string' && item.contentBase64.trim()) {
                    raw = Buffer.from(item.contentBase64, 'base64');
                }
                if (!raw || !raw.length) throw new Error('请上传非空的本地参考图片。');
                const safeFilename = path.basename(String(item.filename || 'upload.png'));
                const bytes = await normalizeReferenceImageBytes(raw, safeFilename);
                editReferences.push({
                    role: 'edit-target',
                    bytes,
                    label: `本地文件 · ${safeFilename}`,
                    source: { kind: 'upload', filename: safeFilename }
                });
            } else {
                throw new Error('不支持的参考原图来源。');
            }
        }
    } else if (options.edit) {
        const parent = await readJob(root, options.edit, opts);
        if (parent.spec.assetId !== assetId || !['candidate', 'approved', 'rejected'].includes(parent.status)) {
            throw new Error('返修原图必须是同一资产的有效候选。');
        }
        const bytes = await readFile(path.join(jobDirectory(root, parent.id, opts), 'output.png'));
        primaryParentId = parent.id;
        editReferences.push({ role: 'edit-target', bytes });
    }
    return { editReferences, primaryParentId };
}

export async function prepare(root, assetId, options = {}) {
    const opts = normalizeAssetOptions(options);
    const registry = await getRegistry(root, opts);
    const project = await readProject(root, { ...opts, registry });
    const asset = project.assets.find((entry) => entry.id === assetId);
    if (!asset) throw new Error(`未知资产：${assetId}`);
    const profile = project.profiles[asset.profile];
    const stage = options.stage ?? 'explore';
    if (!['explore', 'production'].includes(stage)) throw new Error('stage 只能是 explore 或 production。');
    const format = options.format ?? asset.format ?? 'image';
    if (!['image', 'svg'].includes(format)) throw new Error('图像类型只能是 image 或 svg。');
    const defaultRoute = registry.supports(registry.defaultRoute, format) ? registry.defaultRoute : registry.forFormat(format)[0]?.id;
    const route = options.route ?? defaultRoute;
    const isExternal = route === 'external';
    if (!route || (!isExternal && !registry.supports(route, format))) throw new Error('所选工具不支持当前图像类型。');
    const { editReferences, primaryParentId } = await resolveEditReferences(root, assetId, {
        ...opts,
        edit: options.edit,
        referenceImages: options.referenceImages
    });
    if ((options.mask || options.correction) && editReferences.length === 0) throw new Error('使用蒙版与修改要求时，需要选择参考原图。');
    const references = [...editReferences];
    const styleReference = options.styleReference ?? 'none';
    if (!['none', 'master'].includes(styleReference)) throw new Error('风格参考只能选择不附加或已批准的类别参考图。');
    const master = styleReference === 'master' ? project.masters[profile.style] : null;
    if (styleReference === 'master' && !master) throw new Error('此类别尚无已批准的风格参考图，可选择不附加参考直接生产。');
    if (master) {
        const bytes = await readFile(localPath(root, master.file));
        references.push({ role: 'style-reference', bytes });
    }
    const mask = options.mask ? await readFile(path.resolve(root, options.mask)) : null;
    if (mask) await compositeEdit(references[0].bytes, references[0].bytes, mask);
    const selectedColors = Array.isArray(options.selectedColors)
        ? Object.keys(project.colors).filter((token) => options.selectedColors.includes(token))
        : [];
    const appliedColors = Object.fromEntries(selectedColors.map((token) => [token, project.colors[token]]));
    const profileLabel = (typeof profile.label === 'string' && profile.label.trim())
        ? profile.label.trim()
        : (typeof opts.profileLabels?.[asset.profile] === 'string' && opts.profileLabels[asset.profile].trim()
            ? opts.profileLabels[asset.profile].trim()
            : asset.profile);
    const spec = {
        assetId, profile: asset.profile, style: profile.style,
        canvas: asset.canvas ?? profile.canvas, exports: profile.exports, background: profile.background,
        format, route, model: null, stage, styleReference,
        variant: options.variant ?? '1', colors: appliedColors, selectedColors,
        brief: asset.brief,
        stylePrompt: profile.prompt, correction: options.correction ?? '', parent: primaryParentId ?? null,
        references: references.map((ref, index) => ({
            role: ref.role,
            sha256: digest(ref.bytes),
            file: `reference-${index}.png`,
            ...(ref.source ? { source: ref.source } : {})
        })),
        maskHash: mask ? digest(mask) : null
    };
    const fingerprint = digest(JSON.stringify(canonical(spec)));
    const existing = (await listJobs(root, opts)).find((job) => !job.staged && job.fingerprint === fingerprint && job.status !== 'rejected');
    if (existing) return existing;
    const id = `${assetId}-${fingerprint.slice(0, 10)}-${randomUUID().slice(0, 8)}`;
    const directory = jobDirectory(root, id, opts);
    await mkdir(directory, { recursive: true });
    const customPrompt = typeof options.prompt === 'string' ? options.prompt.trim() : '';
    const prompt = customPrompt || buildAssetPrompt({
        asset,
        profile,
        profileLabel,
        colors: project.colors,
        selectedColors,
        stage,
        format,
        references: spec.references,
        correction: spec.correction,
        includeFormatRules: false
    });
    const job = {
        id, name: asset.name, fingerprint, spec, prompt,
        source: { file: asset.source, heading: asset.heading ?? null, sha256: digest(await readFile(localPath(root, asset.source))) },
        status: 'prepared', createdAt: new Date().toISOString(), attempts: [], approval: null
    };
    await writeFile(path.join(directory, 'prompt.txt'), prompt, 'utf8');
    for (let i = 0; i < references.length; i++) await writeFile(path.join(directory, `reference-${i}.png`), references[i].bytes);
    if (mask) await writeFile(path.join(directory, 'mask.png'), mask);
    await saveJob(root, job, opts);
    return job;
}

export async function importCandidate(root, id, bytes, provenance = { provider: 'external', model: null }, options = {}) {
    const opts = normalizeAssetOptions(options);
    const job = await readJob(root, id, opts);
    if (!['prepared', 'queued', 'running', 'unknown', 'failed'].includes(job.status)) throw new Error('候选已存在，返修请创建新任务。');
    const directory = jobDirectory(root, id, opts);
    await writeFile(path.join(directory, 'raw.bin'), options.rawBytes ?? bytes);
    let output = await normalizeImage(bytes);
    if (job.spec.maskHash) output = await compositeEdit(await readFile(path.join(directory, 'reference-0.png')), output, await readFile(path.join(directory, 'mask.png')));
    await writeFile(path.join(directory, 'output.png'), output);
    const report = await inspectImage(output, job.spec);
    for (const edge of job.spec.exports) await writeFile(path.join(directory, `${edge}.png`), await exportImage(output, job.spec, edge));
    Object.assign(job, { status: 'candidate', provenance, sha256: digest(output), report });
    await saveJob(root, job, opts);
    return job;
}

export async function importExternalCandidate(root, assetId, bytes, options = {}) {
    const opts = normalizeAssetOptions(options);
    const registry = await getRegistry(root, { ...opts, detectLocal: false });
    const project = await readProject(root, { ...opts, registry });
    const asset = project.assets.find((entry) => entry.id === assetId);
    if (!asset) throw new Error(`未知资产：${assetId}`);
    const format = options.format ?? asset.format ?? 'image';
    const validated = await validateExternalImport(bytes, format);
    const profile = project.profiles[asset.profile];
    const canvas = asset.canvas ?? profile.canvas;
    let candidateBytes = validated.bytes;
    let appliedCrop = null;
    if (format === 'image') {
        const ratioMismatch = validated.width > 0 && validated.height > 0
            && Math.abs(validated.width / validated.height - canvas[0] / canvas[1]) > 0.01;
        if (options.crop || (options.enforceCanvasFit && ratioMismatch)) {
            const transformed = await applyCropTransform(
                validated.bytes,
                { canvas, background: profile.background },
                options.crop ?? {}
            );
            candidateBytes = transformed.bytes;
            appliedCrop = transformed.crop;
        }
    }
    const customPrompt = typeof options.prompt === 'string' ? options.prompt.trim() : '';
    const prepared = await prepare(root, assetId, {
        ...opts,
        registry,
        format,
        route: 'external',
        stage: options.stage ?? 'production',
        styleReference: options.styleReference ?? 'none',
        variant: options.variant ?? randomUUID(),
        edit: options.edit || undefined,
        correction: options.correction || '',
        prompt: customPrompt
    });
    const isNewPrepared = prepared.status === 'prepared';
    try {
        if (format === 'svg') {
            await writeFile(path.join(jobDirectory(root, prepared.id, opts), 'source.svg'), validated.bytes);
        }
        const provenance = {
            provider: 'external',
            model: null,
            originalFormat: validated.sourceFormat,
            ...(options.filename ? { originalFilename: path.basename(String(options.filename)) } : {}),
            ...(appliedCrop ? { crop: appliedCrop } : {}),
            promptSource: customPrompt ? 'custom' : 'requirement'
        };
        const candidate = await importCandidate(root, prepared.id, candidateBytes, provenance, { ...opts, rawBytes: bytes });
        return { job: candidate, usedDefaultPrompt: !customPrompt };
    } catch (error) {
        if (isNewPrepared) {
            await rm(jobDirectory(root, prepared.id, opts), { recursive: true, force: true }).catch(() => {});
        }
        throw error;
    }
}

export async function decide(root, id, { reviewer, reject = false, note = '', master = false, ...rest } = {}) {
    const opts = normalizeAssetOptions(rest);
    if (reject && !reviewer?.trim()) throw new Error('请填写实际审核人 --reviewer。');
    const job = await readJob(root, id, opts);
    if (job.staged) throw new Error('请先将该预览添加到候选列表。');
    if (job.status !== 'candidate') throw new Error('只能审核候选状态的任务。');
    if (reject) {
        if (!note.trim()) throw new Error('退回需要填写 --note 原因。');
        job.status = 'rejected';
        job.approval = { reviewer, note, at: new Date().toISOString() };
        await saveJob(root, job, opts);
        return job;
    }
    await checkCurrent(root, job, opts);
    const bytes = await readFile(path.join(jobDirectory(root, id, opts), 'output.png'));
    const report = await inspectImage(bytes, job.spec);
    if (report.errors.length) throw new Error('规格检查未通过。');
    const approval = { ...(reviewer ? { reviewer } : {}), note, at: new Date().toISOString(), master };
    const target = `${opts.approvedDir}/${job.spec.assetId}/${id}`;
    await mkdir(localPath(root, target), { recursive: true });
    await writeFile(localPath(root, `${target}/source.png`), bytes);
    await writeFile(localPath(root, `${target}/prompt.txt`), job.prompt, 'utf8');
    for (const reference of job.spec.references) {
        await writeFile(localPath(root, `${target}/${reference.file}`), await readFile(path.join(jobDirectory(root, id, opts), reference.file)));
    }
    if (job.spec.maskHash) {
        await writeFile(localPath(root, `${target}/mask.png`), await readFile(path.join(jobDirectory(root, id, opts), 'mask.png')));
    }
    const registry = await getRegistry(root, { ...opts, detectLocal: false });
    const generator = registry.getByProvenanceProvider(job.provenance?.provider);
    for (const file of generator?.archiveFiles ?? []) {
        try { await writeFile(localPath(root, `${target}/${file}`), await readFile(path.join(jobDirectory(root, id, opts), file))); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    try {
        await writeFile(localPath(root, `${target}/source.svg`), await readFile(path.join(jobDirectory(root, id, opts), 'source.svg')));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    job.status = 'approved';
    job.approval = approval;
    job.approvedFile = `${target}/source.png`;
    await saveJson(localPath(root, `${target}/asset.json`), job);
    if (master) {
        const masters = await readJson(localPath(root, opts.mastersPath), {});
        masters[job.spec.style] = { file: job.approvedFile, sha256: job.sha256, job: id, approval };
        await saveJson(localPath(root, opts.mastersPath), masters);
    }
    await saveJob(root, job, opts);
    return job;
}

export async function release(root, version, ids, reviewer, options = {}) {
    const opts = normalizeAssetOptions(options);
    assertId(version);
    if (!reviewer?.trim() || !ids.length) throw new Error('发布需要候选列表与发布确认人 --reviewer。');
    const base = `${opts.publicDir}/${opts.releasePrefix}/releases/${version}`;
    try { await access(localPath(root, `${base}/manifest.json`)); throw new Error('此发布版本已存在。'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const manifestPath = localPath(root, `${opts.publicDir}/${opts.releasePrefix}/manifest.json`);
    const current = await readJson(manifestPath, null);
    const entries = { ...current?.assets };
    const included = new Set();
    const jobs = [];
    for (const id of ids) {
        const job = await readJob(root, id, opts);
        await checkCurrent(root, job, opts);
        if (job.status !== 'approved' || job.spec.stage !== 'production') throw new Error('发布只接受已审核的 production 交付候选；探索图保留在评审区。');
        if (included.has(job.spec.assetId)) throw new Error('一次发布不能包含同一资产的两个版本。');
        included.add(job.spec.assetId);
        const bytes = await readFile(localPath(root, job.approvedFile));
        entries[job.spec.assetId] = { job: id, sha256: job.sha256, canvas: job.spec.canvas, files: {} };
        jobs.push({ job, bytes });
    }
    const sliceConfig = await readSliceConfig(root, opts);
    for (const { job, bytes } of jobs) {
        for (const edge of job.spec.exports) {
            const file = `${job.spec.assetId}-${edge}.png`;
            await mkdir(localPath(root, base), { recursive: true });
            const output = await exportImage(bytes, job.spec, edge);
            await writeFile(localPath(root, `${base}/${file}`), output);
            entries[job.spec.assetId].files[edge] = `/${opts.releasePrefix}/releases/${version}/${file}`;
        }
        const sliceRule = sliceConfig?.assets?.[job.spec.assetId];
        if (sliceRule) {
            entries[job.spec.assetId].slice = await exportAssetSlices(root, version, job.spec.assetId, bytes, sliceRule, opts);
        }
    }
    const manifest = { version, reviewer, at: new Date().toISOString(), assets: entries };
    await saveJson(localPath(root, `${base}/manifest.json`), manifest);
    await activateRelease(root, version, opts);
    return manifest;
}

export async function activateRelease(root, version, options = {}) {
    const opts = normalizeAssetOptions(options);
    assertId(version);
    const manifest = await readJson(localPath(root, `${opts.publicDir}/${opts.releasePrefix}/releases/${version}/manifest.json`));
    for (const entry of Object.values(manifest.assets)) {
        for (const file of Object.values(entry.files)) {
            await access(localPath(root, `${opts.publicDir}${file}`));
        }
        if (entry.slice?.parts && typeof entry.slice.parts === 'object') {
            for (const file of Object.values(entry.slice.parts)) {
                await access(localPath(root, `${opts.publicDir}${file}`));
            }
        }
    }
    const manifestPath = localPath(root, `${opts.publicDir}/${opts.releasePrefix}/manifest.json`);
    const current = await readJson(manifestPath, null);
    await saveJson(manifestPath, { ...manifest, previousVersion: current?.version ?? null });
    return manifest;
}

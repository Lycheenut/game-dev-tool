import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { digest, saveJson, validateProject, withLock, readJob, jobDirectory, localPath } from './pipeline.mjs';
import { createAssetWorkflow } from './workflow.mjs';
import { normalizeAssetOptions } from './options.mjs';
import { resolveCliRegistry } from './generators.mjs';
import { buildBriefDocument, renderBriefDocx, renderBriefPdf } from './brief-export.mjs';

const styleFilePath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../style.css');
const fail = (message, status = 422) => Object.assign(new Error(message), { status });
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

async function readInputs(root, opts) {
    const [catalogText, design] = await Promise.all([opts.catalogPath, opts.designPath].map((file) => readFile(localPath(root, file), 'utf8')));
    return { catalog: JSON.parse(catalogText), design, revision: digest(catalogText + '\0' + design) };
}

async function sources(root, opts) {
    const files = new Set();
    for (const file of opts.sourceFiles) {
        try {
            await readFile(localPath(root, file), 'utf8');
            files.add(file);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    async function walk(relative, extension) {
        let entries;
        try { entries = await readdir(localPath(root, relative), { withFileTypes: true }); }
        catch (error) { if (error.code === 'ENOENT') return; throw error; }
        for (const entry of entries) {
            const file = `${relative}/${entry.name}`;
            if (entry.isDirectory()) await walk(file, extension);
            else if (entry.isFile() && file.endsWith(extension)) files.add(file);
        }
    }
    await Promise.all(opts.sourceDirs.map(({ dir, ext }) => walk(dir, ext)));
    return Promise.all([...files].sort().map(async (file) => ({
        file,
        headings: (await readFile(localPath(root, file), 'utf8')).split(/\r?\n/).flatMap((line) => line.startsWith('## ') ? [line.slice(3)] : line.startsWith('### ') ? [line.slice(4)] : [])
    })));
}

export async function readEditor(root, options = {}) {
    const opts = normalizeAssetOptions(options);
    const registry = await resolveCliRegistry(root, opts);
    const { catalog, design, revision } = await readInputs(root, opts);
    const colors = await validateProject(root, catalog, design);
    return {
        catalog,
        colors,
        revision,
        sources: await sources(root, opts),
        config: {
            projectName: opts.projectName,
            basePath: opts.basePath,
            menuPath: opts.menuPath,
            menuLabel: opts.menuLabel,
            profileLabels: opts.profileLabels,
            defaultSource: opts.defaultSource,
            clis: registry.describe(),
            supportedFormats: registry.supportedFormats,
            defaultFormat: registry.defaultFormat,
            defaultRoute: registry.defaultRoute
        }
    };
}

// Replace only color scalar ranges; comments, line endings and the rest of DESIGN.md stay byte-for-byte intact.
function updateColors(design, colors, previous) {
    if (!colors || typeof colors !== 'object' || Array.isArray(colors)
        || JSON.stringify(Object.keys(colors).sort()) !== JSON.stringify(Object.keys(previous).sort())
        || Object.values(colors).some((value) => typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value))) {
        throw fail('请保留全部配色名称，并填写六位十六进制色值，例如 #63BDE6。');
    }
    const match = design.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
    const document = parseDocument(match[2]);
    const edits = Object.entries(colors).filter(([key, value]) => value !== previous[key]).map(([key, value]) => {
        const node = document.getIn(['colors', key], true);
        if (!node?.range) throw fail(`无法定位配色：${key}`);
        return { start: match[1].length + node.range[0], end: match[1].length + node.range[1], text: JSON.stringify(value) };
    });
    for (const edit of edits.sort((a, b) => b.start - a.start)) design = design.slice(0, edit.start) + edit.text + design.slice(edit.end);
    return design;
}

export async function saveEditor(root, request, options = {}) {
    const opts = normalizeAssetOptions(options);
    const registry = await resolveCliRegistry(root, opts);
    return withLock(root, async () => {
        const current = await readInputs(root, opts);
        if (request.revision !== current.revision) throw fail('文件已被其他页面或工具修改。请复制未保存的内容，再重新加载后保存。', 409);
        const catalog = current.catalog;
        let design = current.design;
        if (request.action === 'save-asset') {
            const asset = request.asset;
            if (!asset || typeof asset !== 'object' || Array.isArray(asset)) throw fail('缺少资产内容。');
            const index = request.originalId == null ? -1 : catalog.assets.findIndex((entry) => entry.id === request.originalId);
            if (request.originalId != null && index < 0) throw fail('资产已不存在，请重新加载。', 409);
            if (index >= 0 && asset.id !== request.originalId) throw fail('已有资产的 ID 不可修改；请新增条目以保留历史关联。');
            if (!(await sources(root, opts)).some((source) => source.file === asset.source)) throw fail('设计来源须从项目允许的来源中选择。');
            const allowed = ['id', 'name', 'profile', 'format', 'source', 'heading', 'brief', 'canvas'];
            if (Object.keys(asset).some((key) => !allowed.includes(key))) throw fail('资产包含不支持的字段。');
            const format = asset.format ?? 'image';
            if (!['image', 'svg'].includes(format)) throw fail('请选择位图（文生图）或矢量图（SVG）。');
            if (index < 0) catalog.assets.push(asset); else catalog.assets[index] = asset;
        } else if (request.action === 'remove-asset') {
            const index = catalog.assets.findIndex((asset) => asset.id === request.id);
            if (index < 0) throw fail('资产已不存在，请重新加载。', 409);
            catalog.assets.splice(index, 1);
        } else if (request.action === 'save-profile') {
            if (!Object.hasOwn(catalog.profiles, request.id)) throw fail('未定义的资产类别。');
            const profile = request.profile;
            if (!profile || Object.keys(profile).some((key) => !['style', 'prompt', 'canvas', 'exports', 'background', 'label'].includes(key))) throw fail('类别包含不支持的字段。');
            if (profile.style !== catalog.profiles[request.id].style) throw fail('风格母版分组不可修改。');
            catalog.profiles[request.id] = profile;
        } else if (request.action === 'save-colors') {
            design = updateColors(design, request.colors, await validateProject(root, catalog, design));
        } else throw fail('不支持的编辑操作。');
        await validateProject(root, catalog, design);
        if (request.action === 'save-colors') {
            await writeFile(localPath(root, opts.designPath), design, 'utf8');
        } else await saveJson(localPath(root, opts.catalogPath), catalog);
        return readEditor(root, { ...opts, registry });
    }, opts);
}

export function createEditorMiddleware(rootOrOptions = {}, workflowArg) {
    const isStringRoot = typeof rootOrOptions === 'string';
    const rawOptions = isStringRoot ? { root: rootOrOptions } : (rootOrOptions || {});
    const root = path.resolve(rawOptions.root ?? process.cwd());
    const opts = normalizeAssetOptions(rawOptions);
    const workflow = workflowArg ?? rawOptions.workflow ?? createAssetWorkflow(root, opts);
    const basePath = opts.basePath;

    const htmlRoutes = new Set([basePath, `${basePath}/edit`]);
    const staticFiles = {
        [`${basePath}/editor.js`]: ['editor-client.mjs', 'text/javascript'],
        [`${basePath}/workflow.js`]: ['workflow-client.mjs', 'text/javascript']
    };

    const renderHtml = async () => {
        let html = await readFile(new URL('./editor.html', import.meta.url), 'utf8');
        const title = opts.projectName ? `${opts.projectName} · 资产工作台` : '资产工作台';
        const replacements = {
            '{{title}}': escapeHtml(title),
            '{{styleHref}}': escapeHtml(opts.styleHref),
            '{{basePath}}': escapeHtml(basePath),
            '{{menuPath}}': escapeHtml(opts.menuPath),
            '{{menuLabel}}': escapeHtml(opts.menuLabel)
        };
        for (const [token, value] of Object.entries(replacements)) {
            html = html.replaceAll(token, value);
        }
        return html;
    };

    return async (request, response, next) => {
        const pathname = (request.url?.split('?')[0] || '/').replace(/\/$/, '') || '/';

        if (request.method === 'GET' && pathname === '/__game-dev-tool/style.css') {
            response.setHeader('Cache-Control', 'no-store');
            response.setHeader('Content-Type', 'text/css; charset=utf-8');
            response.end(await readFile(styleFilePath, 'utf8'));
            return;
        }

        const isHtml = htmlRoutes.has(pathname);
        const file = staticFiles[pathname];
        const editorApi = pathname === `${basePath}/api/editor`;
        const workflowApi = pathname === `${basePath}/api/workflow`;
        const statusApi = pathname === `${basePath}/api/status`;
        const exportApi = pathname === `${basePath}/api/export`;
        const image = pathname === `${basePath}/image`;
        const source = pathname === `${basePath}/source`;
        const api = editorApi || workflowApi;
        if (!isHtml && !file && !api && !image && !source && !statusApi && !exportApi) return next?.();

        const json = (status, value) => {
            response.statusCode = status;
            response.setHeader('Content-Type', 'application/json; charset=utf-8');
            response.end(JSON.stringify(value));
        };
        response.setHeader('Cache-Control', 'no-store');
        try {
            if (request.method === 'GET') {
                if (editorApi) return json(200, await readEditor(root, opts));
                if (workflowApi) return json(200, await workflow.snapshot());
                if (statusApi) {
                    const sanitizeStatus = (entry) => ({
                        authenticated: Boolean(entry?.authenticated),
                        ...(entry?.version ? { version: entry.version } : {}),
                        ...(entry?.error ? { error: entry.error } : {})
                    });
                    try {
                        const result = await workflow.status();
                        const payload = sanitizeStatus(result);
                        if (result?.providers && typeof result.providers === 'object') {
                            payload.providers = Object.fromEntries(
                                Object.entries(result.providers).map(([key, value]) => [key, sanitizeStatus(value)])
                            );
                        }
                        return json(200, payload);
                    } catch (error) { return json(200, { authenticated: false, error: error.message }); }
                }
                if (image) {
                    const query = new URL(request.url, 'http://localhost').searchParams;
                    const bytes = await workflow.image(query.get('job'), query.get('edge'));
                    response.setHeader('Content-Type', 'image/png');
                    response.end(bytes);
                    return;
                }
                if (source) {
                    const id = new URL(request.url, 'http://localhost').searchParams.get('job');
                    const job = await readJob(root, id, opts);
                    if (!job.sha256 || job.spec.format !== 'svg') throw fail('此候选没有 SVG 源文件。', 404);
                    const bytes = await readFile(path.join(jobDirectory(root, id, opts), 'source.svg'));
                    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
                    response.setHeader('Content-Disposition', `attachment; filename="${id}.svg"`);
                    response.end(bytes);
                    return;
                }
                if (isHtml) {
                    response.setHeader('Content-Type', 'text/html; charset=utf-8');
                    response.end(await renderHtml());
                    return;
                }
                const content = await readFile(new URL(file[0], import.meta.url), 'utf8');
                response.setHeader('Content-Type', `${file[1]}; charset=utf-8`);
                response.end(content);
                return;
            }
            if ((!api && !exportApi) || request.method !== 'POST') return json(405, { error: '不支持的请求方法。' });
            const MAX_BODY_BYTES = 64 * 1024 * 1024;
            const chunks = [];
            let totalBytes = 0;
            for await (const chunk of request) {
                totalBytes += chunk.length;
                if (totalBytes > MAX_BODY_BYTES) throw fail('上传内容超过大小限制。', 413);
                chunks.push(chunk);
            }
            let body;
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail('请求不是有效 JSON。', 400); }
            if (exportApi) {
                if (!['docx', 'pdf'].includes(body?.format)) throw fail('仅支持导出 .docx 或 .pdf 格式。', 400);
                const doc = await buildBriefDocument(root, body, opts);
                const bytes = body.format === 'docx' ? await renderBriefDocx(doc) : await renderBriefPdf(doc);
                const asciiSafeId = doc.asset.id.replace(/[^a-zA-Z0-9._-]+/g, '-') || 'asset';
                const filename = `${asciiSafeId}-brief.${body.format}`;
                response.statusCode = 200;
                response.setHeader(
                    'Content-Type',
                    body.format === 'docx'
                        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                        : 'application/pdf'
                );
                response.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
                response.end(bytes);
                return;
            }
            json(200, editorApi ? await saveEditor(root, body, opts) : await workflow.action(body));
        } catch (error) {
            json(error.status ?? (error.message.includes('已有资产操作') ? 409 : 422), { error: error.message });
        }
    };
}

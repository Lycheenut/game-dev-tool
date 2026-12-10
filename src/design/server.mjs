import { createHash } from 'node:crypto';
import { readFile, writeFile, unlink, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createWorkbookSchema, normalizeWorkbookConfig, serializePublicWorkbookConfig } from './schema.mjs';

const require = createRequire(import.meta.url);
const markdownItBrowserPath = path.join(path.dirname(require.resolve('markdown-it/package.json')), 'dist/browser/markdown-it.esm.min.mjs');
const styleFilePath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../style.css');

const fail = (message, status = 422) => Object.assign(new Error(message), { status });
const digest = (text) => createHash('sha256').update(text).digest('hex');
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const locks = new Set();

function resolveBookPath(root, config, bookId) {
    if (!Object.hasOwn(config.books, bookId)) throw fail('没有这本作业。', 404);
    return path.join(root, config.workbooksDir, `${bookId}.json`);
}

export async function readBook(root, bookId, rawConfig) {
    const config = normalizeWorkbookConfig(rawConfig);
    const text = await readFile(resolveBookPath(root, config, bookId), 'utf8');
    const data = JSON.parse(text);
    const warnings = [];
    for (const source of data.sources || []) {
        if (source.archived) continue;
        try {
            if (digest(await readFile(path.join(root, source.file))) !== source.sha256) {
                warnings.push(`迁移来源 ${source.file} 已改变，当前表单不会自动合并这些修改。请核对两个版本。`);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            warnings.push(`迁移来源 ${source.file} 已移走，表单中的内容仍然保留。`);
        }
    }
    return { ...data, revision: digest(text), warnings };
}

export async function saveBook(root, bookId, request, rawConfig) {
    const config = normalizeWorkbookConfig(rawConfig);
    const schema = createWorkbookSchema(config);
    const key = resolveBookPath(root, config, bookId);
    if (locks.has(key)) throw fail('另一项保存正在进行，请稍后重试。', 409);
    locks.add(key);
    try {
        const current = await readBook(root, bookId, config);
        if (request.revision !== current.revision) throw fail('项目文件已被其他页面修改。当前输入仍在页面中，请下载草稿后重新加载，核对再保存。', 409);
        const previousFiles = current.records.filter((record) => record.parentId === null).map(schema.exportFileName);
        const data = { ...current };
        delete data.revision;
        delete data.warnings;
        const now = new Date().toISOString();
        let selectedId = request.id;

        if (request.action === 'create') {
            const template = Object.hasOwn(config.templates, request.kind) && config.templates[request.kind];
            if (!template || template.group !== bookId) throw fail('不支持的作业类型。');
            const parent = data.records.find((record) => record.id === request.parentId);
            if (template.parent && parent?.kind !== template.parent) throw fail('请先选择这份作业所属的条目。');
            if (typeof request.name !== 'string' || !request.name.trim() || request.name.length > 200) throw fail('请填写 1～200 字的名称。');
            const idPattern = new RegExp(`^${request.kind}-(\\d+)$`);
            const nextId = Math.max(0, ...data.records.map((record) => Number(record.id.match(idPattern)?.[1]) || 0)) + 1;
            selectedId = `${request.kind}-${nextId}`;
            const metadata = {};

            if (template.autoMetaId) {
                const { field: metaField, prefix } = template.autoMetaId;
                const occupied = new Set(data.records.filter((record) => record.kind === request.kind).map(schema.exportFileName));
                let number = 1;
                while (occupied.has(`${prefix}${number}.md`)) number++;
                metadata[metaField] = String(number);
            }
            if (template.recordTypes) {
                const rt = template.recordTypes;
                const requestedType = request.recordType ?? request[rt.field] ?? rt.defaultValue;
                if (!Object.hasOwn(rt.options, requestedType)) throw fail(`请选择有效的${rt.label}。`);
                metadata[rt.field] = requestedType;
                if (rt.uniqueNonDefault && requestedType !== rt.defaultValue
                    && data.records.some((record) => record.kind === request.kind && record[rt.field] === requestedType)) {
                    throw fail(`已有${rt.options[requestedType]}，请在现有条目中编辑。`);
                }
                if (rt.sequenceField) {
                    metadata[rt.sequenceField] = requestedType === rt.defaultValue
                        ? Math.max(0, ...data.records.filter((record) => record.kind === request.kind && record[rt.field] === rt.defaultValue).map((record) => record[rt.sequenceField] || 0)) + 1
                        : null;
                }
            }
            const values = { ...schema.emptyValues(request.kind), name: request.name.trim() };
            if (Object.hasOwn(values, 'number')) values.number = request.number ?? '';
            if (!schema.validValues(request.kind, values)) throw fail('编号须为不超过 200 字的单行文字；若为必填编号请填写。');
            data.records.push({
                id: selectedId,
                kind: request.kind,
                parentId: template.parent ? parent.id : null,
                ...metadata,
                values,
                updatedAt: now
            });
        } else if (request.action === 'save') {
            const record = data.records.find((entry) => entry.id === request.id);
            if (!record) throw fail('条目已不存在，请重新加载。', 409);
            if (!schema.validValues(record.kind, request.values)) throw fail('字段不完整、名称为空或内容过长。');
            if (JSON.stringify(record.values) !== JSON.stringify(request.values)) {
                record.values = request.values;
                record.updatedAt = now;
            }
        } else {
            throw fail('不支持的操作。');
        }

        const directory = path.join(path.dirname(key), bookId);
        const exports = schema.exportMarkdownFiles(data, bookId);
        const exportedNames = new Set(exports.map(({ file }) => file));
        await mkdir(directory, { recursive: true });
        for (const oldFile of previousFiles) {
            if (!exportedNames.has(oldFile)) {
                await unlink(path.join(directory, oldFile)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
            }
        }
        for (const { file, content } of exports) {
            const target = path.join(directory, file);
            const existing = await readFile(target, 'utf8').catch(() => undefined);
            if (existing !== content) await writeFile(target, content, 'utf8');
        }
        await writeFile(key, JSON.stringify(data, null, 2) + '\n', 'utf8');
        return { ...await readBook(root, bookId, config), selectedId };
    } finally {
        locks.delete(key);
    }
}

export function createDesignWorkbook(root, rawConfig) {
    const config = normalizeWorkbookConfig(rawConfig);
    const schema = createWorkbookSchema(config);
    return {
        config,
        schema,
        readBook: (bookId) => readBook(root, bookId, config),
        saveBook: (bookId, request) => saveBook(root, bookId, request, config)
    };
}

export function createDesignMiddleware(options = {}) {
    const root = path.resolve(options.root ?? process.cwd());
    const rawConfig = options.config ?? options;
    const config = normalizeWorkbookConfig(rawConfig);
    const basePath = config.basePath;
    const bookIds = Object.keys(config.books);
    const defaultBookId = bookIds[0] || '';

    const staticFiles = {
        [`${basePath}/client.mjs`]: [new URL('./client.mjs', import.meta.url), 'text/javascript'],
        [`${basePath}/schema.mjs`]: [new URL('./schema.mjs', import.meta.url), 'text/javascript'],
        [`${basePath}/markdown-core.mjs`]: [new URL('./markdown-core.mjs', import.meta.url), 'text/javascript'],
        [`${basePath}/markdown-editor.mjs`]: [new URL('./markdown-editor.mjs', import.meta.url), 'text/javascript'],
        [`${basePath}/markdown.mjs`]: [new URL('./markdown-browser.mjs', import.meta.url), 'text/javascript'],
        [`${basePath}/vendor/markdown-it.esm.min.mjs`]: [markdownItBrowserPath, 'text/javascript']
    };

    const renderIndex = async () => {
        let html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
        const replacements = {
            '{{title}}': escapeHtml(config.title),
            '{{heading}}': escapeHtml(config.heading),
            '{{summary}}': escapeHtml(config.summary),
            '{{styleHref}}': escapeHtml(config.styleHref),
            '{{menuPath}}': escapeHtml(config.menuPath),
            '{{menuLabel}}': escapeHtml(config.menuLabel),
            '{{basePath}}': escapeHtml(basePath)
        };
        for (const [token, value] of Object.entries(replacements)) {
            html = html.replaceAll(token, value);
        }
        return html;
    };

    return async (request, response, next) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        const route = url.pathname.replace(/\/$/, '') || '/';

        if (request.method === 'GET' && route === '/__game-dev-tool/style.css') {
            response.setHeader('Cache-Control', 'no-store');
            response.setHeader('Content-Type', 'text/css; charset=utf-8');
            response.end(await readFile(styleFilePath, 'utf8'));
            return;
        }

        if (!Object.hasOwn(staticFiles, route) && route !== basePath && !route.startsWith(`${basePath}/`)) {
            return next?.();
        }

        const json = (status, value) => {
            response.statusCode = status;
            response.setHeader('Content-Type', 'application/json; charset=utf-8');
            response.end(JSON.stringify(value));
        };
        response.setHeader('Cache-Control', 'no-store');

        try {
            const book = url.searchParams.get('book') || defaultBookId;
            if (request.method === 'GET') {
                if (route === basePath) {
                    response.setHeader('Content-Type', 'text/html; charset=utf-8');
                    response.end(await renderIndex());
                    return;
                }
                if (route === `${basePath}/config`) {
                    return json(200, serializePublicWorkbookConfig(config));
                }
                if (Object.hasOwn(staticFiles, route)) {
                    const [target, type] = staticFiles[route];
                    const text = await readFile(target, 'utf8');
                    response.setHeader('Content-Type', `${type}; charset=utf-8`);
                    response.end(text);
                    return;
                }
                if (route === `${basePath}/api`) {
                    return json(200, await readBook(root, book, config));
                }
                if (route === `${basePath}/source`) {
                    const file = url.searchParams.get('file');
                    if (!config.allowedSources.includes(file)) {
                        return json(404, { error: '没有这份参考资料。' });
                    }
                    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
                    response.end(await readFile(path.join(root, file)));
                    return;
                }
                return json(404, { error: '页面不存在。' });
            }

            if (route !== `${basePath}/api` || request.method !== 'POST') {
                return json(405, { error: '不支持的请求方法。' });
            }
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            let body;
            try {
                body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
                throw fail('请求不是有效 JSON。', 400);
            }
            json(200, await saveBook(root, book, body, config));
        } catch (error) {
            json(error.status || (error.code === 'ENOENT' ? 404 : 500), { error: error.message });
        }
    };
}

export function designWorkbookPlugin(options = {}) {
    return {
        name: 'game-dev-tool-design-workbook',
        configureServer(server) {
            server.middlewares.use(createDesignMiddleware(options));
        }
    };
}

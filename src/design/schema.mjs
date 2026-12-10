import { fieldMarkdown } from './markdown.mjs';

export const field = (id, label, hint, type = 'textarea', options = {}) => ({ id, label, hint, type, required: true, ...options });
export const question = (id, label, hint, type = 'textarea', options = {}) => ({ ...field(id, label, hint, type, options), required: false });
export const step = (id, title, goal, fields) => ({ id, title, goal, fields });
export const group = (id, title, fields) => ({ title, fields: fields.map((item) => ({ ...item, id: `${id}.${item.id}` })) });
export const groupedStep = (id, title, goal, groups) => ({ id, title, goal, groups });
export const overview = (hint = '保留尚未拆分的叙述和确认范围；也可逐步整理到下面的具体问题。') => question('overview', '分组说明', hint);

function normalizeBasePath(value) {
    const trimmed = String(value || '/dev/design').trim();
    const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    return withSlash.replace(/\/+$/, '') || '/dev/design';
}

export function normalizeWorkbookConfig(rawConfig = {}) {
    const books = rawConfig.books && typeof rawConfig.books === 'object' ? rawConfig.books : {};
    const templates = rawConfig.templates && typeof rawConfig.templates === 'object' ? rawConfig.templates : {};
    const referenceFiles = Object.values(books).flatMap((book) => (book.references || []).map((entry) => entry.file));
    const allowedSources = Array.from(new Set([...(rawConfig.allowedSources || []), ...referenceFiles].filter(Boolean)));

    return {
        basePath: normalizeBasePath(rawConfig.basePath ?? '/dev/design'),
        workbooksDir: rawConfig.workbooksDir ?? 'docs/design/workbooks',
        title: rawConfig.title ?? '设定作业本',
        heading: rawConfig.heading ?? '设定作业本',
        summary: rawConfig.summary ?? '选一份设定，从眼前这一步开始。每次保存都会更新 Markdown 文档。',
        menuPath: rawConfig.menuPath ?? '/dev',
        menuLabel: rawConfig.menuLabel ?? '返回开发工具',
        styleHref: rawConfig.styleHref ?? '/__game-dev-tool/style.css',
        storagePrefix: rawConfig.storagePrefix ?? 'game-dev-tool-design',
        books,
        templates,
        allowedSources
    };
}

export function serializePublicWorkbookConfig(rawConfig) {
    const config = normalizeWorkbookConfig(rawConfig);
    return {
        basePath: config.basePath,
        workbooksDir: config.workbooksDir,
        title: config.title,
        heading: config.heading,
        summary: config.summary,
        menuPath: config.menuPath,
        menuLabel: config.menuLabel,
        styleHref: config.styleHref,
        storagePrefix: config.storagePrefix,
        books: config.books,
        templates: config.templates
    };
}

export function getValue(values, id) {
    return id.split('.').reduce((value, key) => value?.[key], values);
}

export function setValue(values, id, value) {
    const keys = id.split('.');
    let target = values;
    for (const key of keys.slice(0, -1)) target = target[key] ??= {};
    target[keys.at(-1)] = value;
}

export function valueText(values) {
    if (typeof values === 'string') return values;
    return Object.entries(values).map(([key, value]) => `${key}: ${valueText(value)}`).join('\n\n');
}

export function createWorkbookSchema(rawConfig) {
    const config = normalizeWorkbookConfig(rawConfig);
    const { templates, books, basePath } = config;
    const rootKinds = new Set(Object.entries(templates).filter(([, template]) => !template.parent).map(([kind]) => kind));

    const stepGroups = (part) => part.groups || [{ title: '', fields: part.fields }];
    const stepFields = (part) => stepGroups(part).flatMap((section) => section.fields);
    const recordFields = (kind) => [...(templates[kind].globalFields || []), ...templates[kind].steps.flatMap(stepFields)];

    function emptyValues(kind) {
        const values = {};
        for (const { id, defaultValue } of recordFields(kind)) setValue(values, id, defaultValue ?? '');
        return values;
    }

    function fieldMaxLength(kind, id) {
        const defined = recordFields(kind).find((item) => item.id === id)?.maxLength ?? templates[kind]?.fieldMaxLengths?.[id];
        if (typeof defined === 'number' && defined > 0) return defined;
        return ['name', 'number'].includes(id) ? 200 : 50000;
    }

    function validValues(kind, values, draft = false) {
        if (!Object.hasOwn(templates, kind)) return false;
        const template = templates[kind];
        const shape = emptyValues(kind);
        function matches(expected, actual, id = '') {
            if (typeof expected === 'string') return typeof actual === 'string' && actual.length <= fieldMaxLength(kind, id);
            return actual !== null && typeof actual === 'object' && !Array.isArray(actual)
                && Object.keys(expected).length === Object.keys(actual).length
                && Object.keys(expected).every((key) => Object.hasOwn(actual, key) && matches(expected[key], actual[key], id ? `${id}.${key}` : key));
        }
        return matches(shape, values) && (draft || !!values.name.trim()) && values.name.length <= 200
            && (!Object.hasOwn(values, 'number') || (values.number.length <= 200 && !/[\r\n]/.test(values.number)))
            && (draft || !template.numberRequired || !!values.number?.trim())
            && recordFields(kind).every((item) => !item.options || item.options.includes(getValue(values, item.id)));
    }

    function recordMetaId(record) {
        const template = templates[record.kind];
        const keys = [...(template?.metaIdFields || []), template?.metaIdField].filter(Boolean);
        for (const key of keys) {
            if (record[key] !== undefined && record[key] !== null && record[key] !== '') {
                return record[key];
            }
        }
        return '';
    }

    function recordTitle(record) {
        const template = templates[record.kind];
        const name = record.values.name?.trim() || template?.label || record.kind;
        const number = record.values.number?.trim();
        return number && template?.titleStyle !== 'name-only' ? `${number}｜${name}` : name;
    }

    function compareRecordNumbers(left, right) {
        const leftTemplate = templates[left.kind];
        if (left.kind === right.kind && leftTemplate?.sortBy === 'metaId' && leftTemplate.metaIdField) {
            const fieldName = leftTemplate.metaIdField;
            return Number(left[fieldName] || Number.MAX_SAFE_INTEGER) - Number(right[fieldName] || Number.MAX_SAFE_INTEGER);
        }
        const a = left.values.number || '', b = right.values.number || '';
        return a < b ? -1 : a > b ? 1 : 0;
    }

    function exportRoot(book, recordId) {
        let record = book.records.find((item) => item.id === recordId);
        const visited = new Set();
        while (record?.parentId && !visited.has(record.id)) {
            visited.add(record.id);
            record = book.records.find((item) => item.id === record.parentId);
        }
        if (!record || record.parentId || !rootKinds.has(record.kind)) {
            throw Object.assign(new Error('找不到这份条目所属的顶层记录。'), { status: 404 });
        }
        return record;
    }

    function exportFileName(record) {
        const template = templates[record.kind];
        const naming = template?.exportNaming;
        if (naming?.strategy === 'metaId') {
            const fieldName = naming.field;
            const prefix = naming.prefix ?? '';
            if (record[fieldName] != null && record[fieldName] !== '') {
                const number = Number(record[fieldName]);
                if (!Number.isSafeInteger(number) || number < 1 || (record[fieldName] !== number && record[fieldName] !== String(number))) {
                    throw Object.assign(new Error(naming.invalidMessage || '编号须为正整数。'), { status: 422 });
                }
                return `${prefix}${number}.md`;
            }
        }
        if (naming?.strategy === 'number') {
            const number = record.values?.number;
            if (typeof number !== 'string' || !number || number.length > 200 || number.trim() !== number
                || /[<>:"/\\|?*\u0000-\u001f]/.test(number) || /^readme$/i.test(number)) {
                throw Object.assign(new Error(naming.invalidMessage || '编号须为 1～200 字的有效文件名，不能含路径分隔符、文件名禁用字符、首尾空格或使用 README。'), { status: 422 });
            }
            return `${number}.md`;
        }
        if (!/^[a-zA-Z0-9_-]+$/.test(record.id)) {
            throw new Error('条目编号不能用于导出文件名。');
        }
        return `${record.id}.md`;
    }

    function exportMarkdown(book, recordId) {
        const root = exportRoot(book, recordId);
        const lines = [`# ${recordTitle(root)}`, '', `> 由设定作业本自动生成，请通过 ${basePath} 编辑；直接修改本文件会在下次保存时被覆盖。`, '', '> 保存不代表设定已确认；正文中的 TODO 和确认标记保持原意。', ''];
        for (const warning of book.notices || []) lines.push(`> ${warning}`, '');
        function ordered(parentId) {
            return book.records.filter((record) => record.parentId === parentId).sort(compareRecordNumbers).flatMap((record) => [record, ...ordered(record.id)]);
        }
        for (const record of [root, ...ordered(root.id)]) {
            const template = templates[record.kind];
            const parent = book.records.find((item) => item.id === record.parentId);
            lines.push(`## ${record.id === root.id ? template.label : recordTitle(record)}`, '', `类型：${template.label}${parent ? `；所属：${recordTitle(parent)}` : ''}`, '');
            if (template.recordTypes) {
                const rt = template.recordTypes;
                const typeLabel = rt.options[record[rt.field]] ?? record[rt.field];
                lines.push(`${rt.label}：${typeLabel}；${rt.numberLabel ?? '编号'}：${record.values.number}`, '');
            }
            for (const item of template.globalFields || []) lines.push(`${item.label}：${getValue(record.values, item.id)}`, '');
            const metaId = recordMetaId(record);
            if (metaId) lines.push(`编号：${metaId}`, '');
            for (const key of template.extraMetaFields || []) {
                if (record[key]) lines.push(record[key], '');
            }
            for (const warning of record.notices || []) lines.push(`> 注意：${warning}`, '');
            for (const part of template.steps) {
                for (const section of stepGroups(part)) {
                    if (section.title) lines.push(`### ${section.title}`, '');
                    if (section.fields.every((item) => !getValue(record.values, item.id)?.trim())) lines.push('（待填写）', '');
                    for (const item of section.fields) {
                        if (['name', 'number'].includes(item.id)) continue;
                        const value = getValue(record.values, item.id);
                        if (!value?.trim() && !item.required) continue;
                        lines.push(`${section.title ? '####' : '###'} ${item.label}`, '', fieldMarkdown(value || '（待填写）'), '');
                    }
                }
            }
        }
        return lines.join('\n');
    }

    function exportMarkdownFiles(book, bookId) {
        const roots = book.records.filter((record) => record.parentId === null).sort(compareRecordNumbers);
        const resolvedBookId = bookId || (roots[0] ? templates[roots[0].kind]?.group : undefined);
        const bookConfig = resolvedBookId ? books[resolvedBookId] : undefined;
        const filenames = roots.map(exportFileName);
        if (new Set(filenames.map((file) => file.toLowerCase())).size !== filenames.length) {
            throw Object.assign(new Error('编号重复（不区分大小写），无法导出同名文件。'), { status: 422 });
        }
        const note = bookConfig?.indexNote || '';
        const index = [`# ${book.title} · 目录`, '', `> 自动生成的阅读索引；请通过 ${basePath} 编辑正文。${note}`, ''];
        for (const record of roots) {
            const title = recordTitle(record).replace(/[\\[\]]/g, '\\$&').replace(/[\r\n]/g, ' ');
            const file = encodeURIComponent(exportFileName(record)).replace(/[()]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
            index.push(`- [${title}](${file})`);
        }
        return [
            { file: 'README.md', content: index.join('\n') + '\n' },
            ...roots.map((record) => ({ file: exportFileName(record), content: exportMarkdown(book, record.id) }))
        ];
    }

    return {
        config,
        templates,
        books,
        emptyValues,
        stepGroups,
        stepFields,
        recordFields,
        fieldMaxLength,
        getValue,
        setValue,
        validValues,
        valueText,
        recordMetaId,
        recordTitle,
        compareRecordNumbers,
        exportRoot,
        exportFileName,
        exportMarkdown,
        exportMarkdownFiles
    };
}

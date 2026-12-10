import { createWorkbookSchema, getValue, setValue, valueText } from './schema.mjs';
import { createMarkdownEditor } from './markdown-editor.mjs';

const $ = (selector) => document.querySelector(selector);
const basePath = (document.documentElement.dataset.basePath || '/dev/design').replace(/\/$/, '');

let config, schema, bookIds = [], bookId = '';
let book, current, selectedStep = 0, dirty = false, busy = false;
const expandedRecords = new Map();
let markdownEditors = [];

const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
};
const button = (text, action, className = '') => {
    const variant = { primary: 'button--primary button--header', secondary: 'button--secondary' }[className] || className;
    const node = make('button', text, `button ${variant}`);
    node.type = 'button';
    node.onclick = action;
    return node;
};
const notice = (message, error = false) => {
    $('#notice').textContent = message;
    $('#notice').className = error ? 'error' : '';
};
const draftKey = (id) => `${config.storagePrefix}:${bookId}:${id}`;
const lastKey = () => `${config.storagePrefix}:last:${bookId}`;
const valuesChanged = (kind, values, saved) => schema.recordFields(kind).some(({ id }) => getValue(values, id) !== getValue(saved, id));

async function request(options) {
    const response = await fetch(`${basePath}/api?book=${encodeURIComponent(bookId)}`, options);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '读取失败，请重试。');
    return data;
}

function setBusy(value) {
    busy = value;
    document.querySelectorAll('button, input, textarea, select').forEach((node) => { node.disabled = value; });
    updateChangeActions();
}

function updateChangeActions() {
    document.querySelectorAll('[data-change-action]').forEach((node) => { node.disabled = busy || !dirty; });
}

function rememberDraft() {
    dirty = valuesChanged(current.kind, current.values, book.records.find((record) => record.id === current.id).values);
    updateChangeActions();
    try {
        if (dirty) localStorage.setItem(draftKey(current.id), JSON.stringify({ revision: book.revision, values: current.values }));
        else localStorage.removeItem(draftKey(current.id));
    } catch {
        notice(dirty ? '有未保存修改；浏览器无法保留临时草稿，请及时保存到项目。' : '内容已还原，但浏览器临时草稿未能清除。', true);
        return;
    }
    notice(dirty ? '有未保存修改 · 已在此浏览器保留临时草稿，点击保存后写入项目。' : '内容与已保存版本一致。');
}

async function revertChanges() {
    if (busy || !dirty) return;
    if (!await choose(`将丢弃“${schema.recordTitle(current)}”的全部未保存修改，并恢复为上次加载或成功保存的内容。确定回退吗？`, '确认回退', '取消', { title: '回退修改', danger: true })) return;
    current = structuredClone(book.records.find((record) => record.id === current.id));
    rememberDraft();
    render();
}

function choose(message, accept, cancel, { title = '保留你的修改', danger = false } = {}) {
    return new Promise((resolve) => {
        const dialog = make('dialog', undefined, 'dev-dialog');
        dialog.setAttribute('aria-label', title);
        dialog.append(make('h2', title), make('p', message));
        const actions = make('div', undefined, 'dialog-actions');
        actions.append(button(cancel, () => dialog.close('cancel'), 'secondary'), button(accept, () => dialog.close('accept'), danger ? 'button--danger' : 'primary'));
        dialog.append(actions);
        document.body.append(dialog);
        dialog.addEventListener('close', () => { const accepted = dialog.returnValue === 'accept'; dialog.remove(); resolve(accepted); }, { once: true });
        dialog.showModal();
    });
}

async function mayLeave() {
    return !busy && (!dirty || await choose('当前修改尚未保存到项目。离开后，浏览器临时草稿仍会保留。', '离开并保留临时草稿', '继续填写'));
}

function populateStatusFilter() {
    const bookConfig = config.books[bookId];
    const filter = $('#status-filter');
    filter.replaceChildren(make('option', '全部状态'));
    filter.firstChild.value = '';
    const statuses = bookConfig?.statusFilter || [];
    for (const status of statuses) {
        const option = make('option', status);
        option.value = status;
        filter.append(option);
    }
    $('#status-filter-label').hidden = statuses.length === 0;
}

async function load(preferredId) {
    setBusy(true);
    try {
        const loaded = await request();
        book = loaded;
        document.querySelectorAll('[data-book]').forEach((node) => node.setAttribute('aria-current', String(node.dataset.book === bookId)));
        populateStatusFilter();
        let savedId;
        try { savedId = localStorage.getItem(lastKey()); } catch { /* Browser storage is optional. */ }
        setBusy(false);
        await selectRecord(preferredId || savedId || book.records[0]?.id, false);
    } catch (error) {
        if (book?.records?.[0]) bookId = config.templates[book.records[0].kind].group;
        notice(error.message, true);
    } finally {
        setBusy(false);
    }
}

async function selectRecord(id, guard = true) {
    if (guard && !await mayLeave()) return;
    const record = book.records.find((entry) => entry.id === id) || book.records[0];
    if (!record) {
        current = null;
        render();
        return;
    }
    current = structuredClone(record);
    dirty = false;
    let recovered = false;
    try {
        const draft = JSON.parse(localStorage.getItem(draftKey(record.id)) || 'null');
        if (draft && schema.validValues(record.kind, draft.values, true)
            && valuesChanged(record.kind, draft.values, record.values)
            && await choose(`找到“${schema.recordTitle(record)}”未保存的浏览器草稿${draft.revision !== book.revision ? '。项目版本已改变，恢复后请先核对内容' : ''}。`, '恢复临时草稿', '使用项目版本')) {
            current.values = draft.values;
            dirty = true;
            recovered = true;
        }
        localStorage.setItem(lastKey(), current.id);
    } catch { /* A malformed browser draft must not prevent opening project data. */ }
    selectedStep = 0;
    history.replaceState(null, '', `${basePath}?book=${encodeURIComponent(bookId)}&record=${encodeURIComponent(current.id)}`);
    render();
    notice(recovered ? '已恢复浏览器草稿，尚未保存到项目；请核对内容后保存。' : '已读取项目文件 · 保存后自动更新 Markdown。');
}

function renderList() {
    const bookConfig = config.books[bookId];
    const search = $('#search').value.trim().toLowerCase();
    const statuses = bookConfig?.statusFilter || [];
    const status = statuses.length ? $('#status-filter').value : '';
    $('#status-filter-label').hidden = statuses.length === 0;
    const shortcutKinds = bookConfig?.numberSearchKinds || [];
    const numberSearch = shortcutKinds.length ? new RegExp(`^(${shortcutKinds.join('|')})-(\\d+)$`).exec(search) : null;

    const matches = (record) => {
        if (statuses.length && status && record.values.status !== status) return false;
        const metaId = schema.recordMetaId(record) || record.id;
        if (numberSearch) return numberSearch[1] === record.kind && numberSearch[2] === String(metaId);
        return !search || `${schema.recordTitle(record)} ${metaId} ${valueText(record.values)}`.toLowerCase().includes(search);
    };

    const visible = new Set(book.records.filter(matches).map((record) => record.id));
    for (const record of book.records) {
        if (!visible.has(record.id)) continue;
        let parent = book.records.find((entry) => entry.id === record.parentId);
        while (parent) { visible.add(parent.id); parent = book.records.find((entry) => entry.id === parent.parentId); }
    }
    const ancestors = new Set();
    let ancestor = current;
    while (ancestor) { ancestors.add(ancestor.id); ancestor = book.records.find((entry) => entry.id === ancestor.parentId); }

    const container = $('#records');
    container.replaceChildren();
    function appendTree(parentId, target) {
        for (const record of book.records.filter((entry) => entry.parentId === parentId && visible.has(entry.id)).sort(schema.compareRecordNumbers)) {
            const children = book.records.some((entry) => entry.parentId === record.id && visible.has(entry.id));
            const link = button('', () => selectRecord(record.id), 'record');
            link.setAttribute('aria-current', String(current?.id === record.id));
            link.append(
                make('span', schema.recordTitle(record)),
                make('small', `${config.templates[record.kind].label}${record.values.status ? ` · ${record.values.status}` : ''}`)
            );
            const row = make('div', undefined, 'record-row');
            target.append(row);
            if (children) {
                const key = `${bookId}:${record.id}`;
                const nested = make('div', undefined, 'nested');
                nested.id = `children-${record.id}`;
                const toggle = button('', () => {
                    expandedRecords.set(key, nested.hidden);
                    setExpanded(nested.hidden);
                }, 'button--ghost record-toggle');
                toggle.setAttribute('aria-controls', nested.id);
                function setExpanded(expanded) {
                    nested.hidden = !expanded;
                    toggle.textContent = expanded ? '▾' : '▸';
                    toggle.setAttribute('aria-expanded', String(expanded));
                    toggle.setAttribute('aria-label', `${expanded ? '收起' : '展开'}“${schema.recordTitle(record)}”的子条目`);
                }
                setExpanded(!!search || !!status || (expandedRecords.get(key) ?? ancestors.has(record.id)));
                row.append(toggle);
                appendTree(record.id, nested);
                target.append(nested);
            }
            row.append(link);
            const child = Object.entries(config.templates).find(([, template]) => template.parent === record.kind);
            if (child) {
                const add = button('＋', () => openNewDialog(child[0], record), 'button--ghost record-add');
                add.title = `在“${schema.recordTitle(record)}”下新建${child[1].label}`;
                add.setAttribute('aria-label', add.title);
                row.append(add);
            }
        }
    }
    appendTree(null, container);
    if (!container.childElementCount) container.append(make('p', '没有符合条件的作业。', 'muted'));
    $('#counts').textContent = `${book.records.length} 份作业`;
    $('#library-title').textContent = bookConfig?.libraryTitle || '我的作业';
}

function renderEditor() {
    markdownEditors.forEach((editor) => editor.destroy());
    markdownEditors = [];
    const panel = $('#editor');
    panel.replaceChildren();
    if (!current) {
        panel.append(make('p', '当前作业本暂无条目，点击左侧“＋ 新建”开始填写。', 'muted'));
        return;
    }
    const bookConfig = config.books[bookId];
    const template = config.templates[current.kind];
    const singlePage = bookConfig?.layout === 'sections';
    panel.setAttribute('aria-label', singlePage ? '分组填写' : '分步填写');
    const parent = book.records.find((entry) => entry.id === current.parentId);
    const breadcrumb = make('div', undefined, 'breadcrumb');
    breadcrumb.append(make('span', template.label));
    if (parent) {
        const link = make('a', schema.recordTitle(parent));
        link.href = `${basePath}?book=${encodeURIComponent(bookId)}&record=${encodeURIComponent(parent.id)}`;
        link.onclick = (event) => {
            if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            selectRecord(parent.id);
        };
        breadcrumb.append(make('span', '/'), link);
    }
    const metaId = schema.recordMetaId(current);
    if (metaId) breadcrumb.append(make('span', `编号 ${metaId}`));
    if (template.recordTypes) {
        const rt = template.recordTypes;
        const typeLabel = rt.options[current[rt.field]];
        if (typeLabel) breadcrumb.append(make('span', typeLabel));
    }
    for (const key of template.extraMetaFields || []) {
        if (current[key]) breadcrumb.append(make('span', current[key]));
    }
    panel.append(breadcrumb, make('h2', schema.recordTitle(current), 'record-title'));

    if (!singlePage) {
        const steps = make('nav', undefined, 'steps');
        steps.setAttribute('aria-label', '填写步骤');
        template.steps.forEach((item, index) => {
            const node = button('', () => { selectedStep = index; renderEditor(); });
            node.setAttribute('aria-current', index === selectedStep ? 'step' : 'false');
            node.append(make('span', String(index + 1).padStart(2, '0'), 'step-number'), make('span', item.title));
            steps.append(node);
        });
        panel.append(steps);
    }

    for (const [index, part] of template.steps.entries()) {
        if (!singlePage && index !== selectedStep) continue;
        const content = singlePage ? make('section', undefined, 'workbook-section') : panel;
        const intro = make('div', undefined, 'step-intro');
        const heading = make('h3', part.title);
        heading.id = `section-${part.id}`;
        intro.append(make('p', singlePage ? String(index + 1).padStart(2, '0') : `第 ${index + 1} / ${template.steps.length} 步`, 'eyebrow'), heading, make('p', part.goal));
        content.append(intro);
        const fields = make('div', undefined, 'fields');
        for (const section of schema.stepGroups(part)) {
            const groupNode = make(section.title ? 'fieldset' : 'div', undefined, 'dev-fieldset');
            if (section.title) groupNode.append(make('legend', section.title));
            for (const item of section.fields) {
                const container = make('div', undefined, 'dev-field');
                const label = make('label', `${item.label}${item.required ? ' *' : ''}`, 'setup-field__label');
                label.htmlFor = `field-${item.id}`;
                const hint = make('span', item.hint, 'hint');
                hint.id = `hint-${item.id}`;
                container.append(label, hint);
                const input = make(item.type === 'text' ? 'input' : 'textarea', undefined, 'setup-field__input');
                input.id = `field-${item.id}`;
                input.value = getValue(current.values, item.id) || '';
                input.setAttribute('aria-describedby', hint.id);
                input.setAttribute('aria-required', String(item.required));
                input.maxLength = schema.fieldMaxLength(current.kind, item.id);
                input.placeholder = item.required ? '请填写；未确认的内容保留 TODO。' : '可以后补；未确认的内容保留 TODO。';
                input.oninput = () => {
                    setValue(current.values, item.id, input.value);
                    rememberDraft();
                };
                if (item.type === 'text') container.append(input);
                else {
                    const editor = createMarkdownEditor(input);
                    markdownEditors.push(editor);
                    container.append(editor.element);
                }
                groupNode.append(container);
            }
            fields.append(groupNode);
        }
        content.append(fields);
        if (singlePage) {
            content.setAttribute('aria-labelledby', heading.id);
            panel.append(content);
        }
    }

    const actions = make('div', undefined, 'actions');
    for (const item of template.globalFields || []) {
        const label = make('label', undefined, 'global-status');
        label.htmlFor = `field-${item.id}`;
        label.append(make('span', item.label));
        const select = make('select', undefined, 'setup-field__input');
        select.id = `field-${item.id}`;
        select.title = item.hint;
        for (const value of item.options) {
            const option = make('option', value);
            option.value = value;
            select.append(option);
        }
        select.value = getValue(current.values, item.id);
        select.onchange = () => { setValue(current.values, item.id, select.value); rememberDraft(); };
        label.append(select);
        actions.append(label);
    }
    const advance = !singlePage && selectedStep < template.steps.length - 1;
    if (!singlePage && selectedStep > 0) actions.append(button('← 上一步', () => { selectedStep--; renderEditor(); }, 'secondary'));
    const changeActions = [
        button('回退修改', revertChanges, 'button--danger'),
        button('保存草稿', () => save(false), 'secondary'),
        button(advance ? '保存并下一步 →' : '保存本份作业', () => save(advance), 'primary')
    ];
    for (const node of changeActions) node.dataset.changeAction = '';
    actions.append(...changeActions);
    panel.append(actions, make('p', '* 为必填项，其他问题可后补。保存会自动更新 Markdown 文档；历史变更通过 Git 查阅。', 'save-help'));
    updateChangeActions();
}

function referenceBlock(title, content) {
    const details = make('details');
    details.append(make('summary', title), make('pre', content));
    return details;
}

function renderReference() {
    const panel = $('#reference');
    panel.replaceChildren();
    panel.append(make('p', 'REFERENCE', 'eyebrow'), make('h2', '写作时放在手边'));
    if (!current) return;
    const bookConfig = config.books[bookId];
    for (const warning of book.warnings || []) panel.append(make('p', warning, 'warning'));
    const lineage = [];
    let item = current;
    while (item) {
        lineage.unshift(item);
        item = book.records.find((entry) => entry.id === item.parentId);
    }
    for (const ancestor of lineage) {
        for (const warning of ancestor.notices || []) panel.append(make('p', warning, 'warning'));
        if (ancestor.context) panel.append(referenceBlock('已有上下文参考', ancestor.context));
        const ancestorTemplate = config.templates[ancestor.kind];
        if (ancestorTemplate?.referenceAncestor && ancestor.id !== current.id) {
            const content = schema.recordFields(ancestor.kind).map((field) => {
                const value = getValue(ancestor.values, field.id);
                return value ? `${field.label}\n${value}` : '';
            }).filter(Boolean).join('\n\n');
            panel.append(referenceBlock(`${ancestorTemplate.label}共用设定 · ${schema.recordTitle(ancestor)}`, content));
        }
    }
    if (bookConfig?.guidance) panel.append(make('p', bookConfig.guidance, 'guidance'));
    for (const { label, file } of bookConfig?.references || []) {
        const link = make('a', `${label} ↗`);
        link.href = `${basePath}/source?file=${encodeURIComponent(file)}`;
        link.target = '_blank';
        link.rel = 'noopener';
        panel.append(link);
    }
    const root = schema.exportRoot(book, current.id);
    const targetNoun = bookConfig?.exportTargetNoun ? `，包含所属${bookConfig.exportTargetNoun}` : '';
    panel.append(make('p', `保存时自动写入仓库中的 ${config.workbooksDir}/${bookId}/${schema.exportFileName(root)}${targetNoun}。请在表单中编辑，Markdown 的直接修改会在下次保存时被覆盖。`, 'storage-note'));
}

function render() {
    renderList();
    renderEditor();
    renderReference();
}

async function save(advance) {
    if (busy || !dirty) return;
    setBusy(true);
    try {
        book = await request({
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'save', id: current.id, revision: book.revision, values: current.values })
        });
        current = structuredClone(book.records.find((record) => record.id === current.id));
        dirty = false;
        try { localStorage.removeItem(draftKey(current.id)); } catch { /* The project save succeeded. */ }
        if (advance && selectedStep < config.templates[current.kind].steps.length - 1) selectedStep++;
        render();
        notice(`已保存到项目 · 已自动导出 ${config.workbooksDir}/${bookId}/${schema.exportFileName(schema.exportRoot(book, current.id))}。`);
    } catch (error) {
        notice(error.message, true);
    } finally {
        setBusy(false);
    }
}

async function openNewDialog(kind, parent = null) {
    if (!await mayLeave()) return;
    const template = config.templates[kind];
    $('#new-dialog-title').textContent = `新建${template.label}`;
    $('#new-kind').value = kind;
    $('#new-parent').value = parent?.id || '';
    $('#parent-label').hidden = !parent;
    $('#parent-label').textContent = parent ? `所属${config.templates[parent.kind].label}：${schema.recordTitle(parent)}` : '';

    const typeSelect = $('#new-record-type');
    typeSelect.replaceChildren();
    if (template.recordTypes) {
        $('#record-type-title').textContent = template.recordTypes.label;
        for (const [type, title] of Object.entries(template.recordTypes.options)) {
            const option = make('option', title);
            option.value = type;
            typeSelect.append(option);
        }
        typeSelect.value = template.recordTypes.defaultValue;
        $('#record-type-label').hidden = false;
    } else {
        $('#record-type-label').hidden = true;
    }

    const showNumber = Boolean(template.showNumberInNewDialog || template.numberRequired);
    $('#new-number-label').hidden = !showNumber;
    $('#new-number').value = '';
    $('#new-number').required = Boolean(template.numberRequired);
    $('#new-number').placeholder = template.numberPlaceholder || '';
    $('#new-name').value = '';
    $('#create-error').textContent = '';
    $('#new-dialog').showModal();
}

async function initialize() {
    try {
        const response = await fetch(`${basePath}/config`);
        config = await response.json();
        if (!response.ok) throw new Error(config.error || '加载作业本配置失败。');
        schema = createWorkbookSchema(config);
        bookIds = Object.keys(config.books);
        const requestedBook = new URLSearchParams(location.search).get('book');
        bookId = bookIds.includes(requestedBook) ? requestedBook : bookIds[0];

        const tabs = $('#book-tabs');
        tabs.replaceChildren();
        for (const id of bookIds) {
            const tabButton = make('button', config.books[id].label, 'button');
            tabButton.dataset.book = id;
            tabButton.setAttribute('aria-current', String(id === bookId));
            tabButton.onclick = async () => {
                if (id === bookId || !await mayLeave()) return;
                bookId = id;
                $('#search').value = '';
                $('#status-filter').value = '';
                load();
            };
            tabs.append(tabButton);
        }

        $('#new').onclick = () => openNewDialog(config.books[bookId].rootKind);
        $('#close-dialog').onclick = () => $('#new-dialog').close();
        $('#new-form').onsubmit = async (event) => {
            event.preventDefault();
            if (busy) return;
            setBusy(true);
            try {
                const kind = $('#new-kind').value;
                const template = config.templates[kind];
                book = await request({
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        action: 'create',
                        revision: book.revision,
                        kind,
                        number: $('#new-number').value,
                        name: $('#new-name').value,
                        parentId: $('#new-parent').value,
                        ...(template.recordTypes ? { recordType: $('#new-record-type').value } : {})
                    })
                });
                const created = book.records.find((record) => record.id === book.selectedId);
                let parent = book.records.find((record) => record.id === created.parentId);
                while (parent) {
                    expandedRecords.set(`${bookId}:${parent.id}`, true);
                    parent = book.records.find((record) => record.id === parent.parentId);
                }
                $('#new-dialog').close();
                $('#search').value = '';
                $('#status-filter').value = '';
                await selectRecord(book.selectedId, false);
                notice(`新作业已保存，已自动导出 ${config.workbooksDir}/${bookId}/${schema.exportFileName(schema.exportRoot(book, current.id))}。`);
            } catch (error) {
                $('#create-error').textContent = error.message;
            } finally {
                setBusy(false);
            }
        };
        $('#search').oninput = () => { if (book) renderList(); };
        $('#status-filter').onchange = () => { if (book) renderList(); };
        $('#reload').onclick = async () => { if (await mayLeave()) load(current?.id); };
        $('#draft-download').onclick = () => {
            if (!current) return;
            const blob = new Blob([JSON.stringify({ book: bookId, revision: book.revision, record: current }, null, 2)], { type: 'application/json;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const link = make('a');
            link.href = url;
            link.download = `draft-${current.id}.json`;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        };
        window.addEventListener('beforeunload', (event) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });

        await load(new URLSearchParams(location.search).get('record'));
    } catch (error) {
        notice(error.message, true);
    }
}

initialize();

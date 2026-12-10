import { createWorkbookSchema, getValue, setValue, valueText } from './schema.mjs';
import { createMarkdownEditor } from './markdown-editor.mjs';

const $ = (selector) => document.querySelector(selector);
const basePath = (document.documentElement.dataset.basePath || '/dev/design').replace(/\/$/, '');

let config, schema, bookIds = [], bookId = '';
let book, current, selectedStep = 0, dirty = false, busy = false;
let referencePref = null;
const expandedRecords = new Map();
let markdownEditors = [];

const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
};
const button = (text, action, className = '') => {
    const variant = { primary: 'button--primary', secondary: 'button--secondary' }[className] || className;
    const node = make('button', text, `button ${variant}`);
    node.type = 'button';
    node.onclick = action;
    return node;
};
const notice = (message, kind = '') => {
    const el = $('#notice');
    el.textContent = message;
    el.className = `status-pill${kind === true || kind === 'error' ? ' status-pill--error' : kind ? ` status-pill--${kind}` : ''}`;
};
const draftKey = (id) => `${config.storagePrefix}:${bookId}:${id}`;
const lastKey = () => `${config.storagePrefix}:last:${bookId}`;
const refPrefKey = () => `${config.storagePrefix}:refOpen`;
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
    const footerState = $('#editor-save-state');
    if (footerState) {
        footerState.textContent = dirty ? '未保存 · Ctrl+S' : '已保存';
        footerState.classList.toggle('footer-status--dirty', dirty);
    }
    const activeDirtyDot = document.querySelector('[data-active-dirty]');
    if (activeDirtyDot) activeDirtyDot.hidden = !dirty;
}

function rememberDraft() {
    dirty = valuesChanged(current.kind, current.values, book.records.find((record) => record.id === current.id).values);
    updateChangeActions();
    try {
        if (dirty) localStorage.setItem(draftKey(current.id), JSON.stringify({ revision: book.revision, values: current.values }));
        else localStorage.removeItem(draftKey(current.id));
    } catch {
        notice(dirty ? '有未保存修改（无法写入浏览器临时草稿）' : '内容已还原', 'error');
        return;
    }
    notice(dirty ? '未保存' : '已同步', dirty ? 'dirty' : '');
}

async function revertChanges() {
    if (busy || !dirty) return;
    if (!await choose(`放弃“${schema.recordTitle(current)}”的未保存修改？`, '确认回退', '取消', { title: '回退修改', danger: true })) return;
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
    return !busy && (!dirty || await choose('当前修改尚未保存，确认离开？', '离开', '取消'));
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
    filter.hidden = statuses.length === 0;
}

async function load(preferredId) {
    setBusy(true);
    try {
        const loaded = await request();
        book = loaded;
        document.querySelectorAll('[data-book]').forEach((node) => node.setAttribute('aria-pressed', String(node.dataset.book === bookId)));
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
            && await choose(`存在未保存的本地草稿${draft.revision !== book.revision ? '（项目版本已更新）' : ''}，是否恢复？`, '恢复草稿', '使用项目版本')) {
            current.values = draft.values;
            dirty = true;
            recovered = true;
        }
        localStorage.setItem(lastKey(), current.id);
    } catch { /* A malformed browser draft must not prevent opening project data. */ }
    selectedStep = 0;
    history.replaceState(null, '', `${basePath}?book=${encodeURIComponent(bookId)}&record=${encodeURIComponent(current.id)}`);
    render();
    notice(recovered ? '已恢复草稿' : '就绪', recovered ? 'dirty' : '');
}

function renderList() {
    const bookConfig = config.books[bookId];
    const search = $('#search').value.trim().toLowerCase();
    const statuses = bookConfig?.statusFilter || [];
    const status = statuses.length ? $('#status-filter').value : '';
    $('#status-filter').hidden = statuses.length === 0;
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
            const isActive = current?.id === record.id;
            link.setAttribute('aria-current', String(isActive));
            const titleLine = make('span', undefined, 'record__title-row');
            titleLine.append(make('span', schema.recordTitle(record)));
            if (isActive) {
                const dot = make('span', undefined, 'dirty-dot');
                dot.dataset.activeDirty = '';
                dot.hidden = !dirty;
                titleLine.append(dot);
            }
            link.append(
                titleLine,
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
    if (!container.childElementCount) container.append(make('p', '无匹配项', 'muted'));
    $('#counts').textContent = `${book.records.length}`;
    $('#library-title').textContent = bookConfig?.libraryTitle || '我的作业';
}

function stepProgress(part) {
    const fields = schema.stepGroups(part).flatMap((section) => section.fields);
    const filled = fields.filter((item) => Boolean((getValue(current.values, item.id) || '').trim())).length;
    return { filled, total: fields.length };
}

function renderEditor() {
    markdownEditors.forEach((editor) => editor.destroy());
    markdownEditors = [];
    const panel = $('#editor');
    panel.replaceChildren();
    if (!current) {
        panel.append(make('div', '暂无条目', 'empty-state'));
        return;
    }
    const bookConfig = config.books[bookId];
    const template = config.templates[current.kind];
    const singlePage = bookConfig?.layout === 'sections';
    panel.setAttribute('aria-label', singlePage ? '分组填写' : '分步填写');

    const scrollArea = make('div', undefined, 'workbook-editor__scroll');
    const doc = make('div', undefined, 'workbook-doc');

    const parent = book.records.find((entry) => entry.id === current.parentId);
    const docMeta = make('div', undefined, 'doc-meta-bar');
    const breadcrumb = make('div', undefined, 'breadcrumb');
    breadcrumb.append(make('span', template.label, 'badge'));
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
    if (metaId) breadcrumb.append(make('span', `编号 ${metaId}`, 'badge'));
    if (template.recordTypes) {
        const rt = template.recordTypes;
        const typeLabel = rt.options[current[rt.field]];
        if (typeLabel) breadcrumb.append(make('span', typeLabel, 'badge'));
    }
    for (const key of template.extraMetaFields || []) {
        if (current[key]) breadcrumb.append(make('span', current[key], 'badge'));
    }
    docMeta.append(breadcrumb);

    if ((template.globalFields || []).length > 0) {
        const globalControls = make('div', undefined, 'doc-global-fields');
        for (const item of template.globalFields) {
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
            globalControls.append(label);
        }
        docMeta.append(globalControls);
    }

    doc.append(docMeta, make('h2', schema.recordTitle(current), 'record-title'));

    if (!singlePage) {
        const steps = make('nav', undefined, 'steps');
        steps.setAttribute('aria-label', '填写步骤');
        template.steps.forEach((item, index) => {
            const { filled, total } = stepProgress(item);
            const node = button('', () => { selectedStep = index; renderEditor(); });
            node.setAttribute('aria-current', index === selectedStep ? 'step' : 'false');
            node.append(
                make('span', String(index + 1).padStart(2, '0'), 'step-number'),
                make('span', item.title, 'step-title'),
                make('span', `${filled}/${total}`, 'step-count')
            );
            steps.append(node);
        });
        doc.append(steps);
    } else if (template.steps.length > 1) {
        const jumpNav = make('nav', undefined, 'section-jump-nav');
        jumpNav.setAttribute('aria-label', '章节跳转');
        template.steps.forEach((part, index) => {
            const jumpBtn = button(`${String(index + 1).padStart(2, '0')} ${part.title}`, () => {
                const target = document.getElementById(`section-${part.id}`);
                target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }, 'filter-chip');
            jumpNav.append(jumpBtn);
        });
        doc.append(jumpNav);
    }

    for (const [index, part] of template.steps.entries()) {
        if (!singlePage && index !== selectedStep) continue;
        const content = singlePage ? make('section', undefined, 'workbook-section') : make('div', undefined, 'workbook-step-body');
        if (singlePage) {
            const intro = make('div', undefined, 'step-intro');
            const heading = make('h3', `${String(index + 1).padStart(2, '0')} · ${part.title}`);
            heading.id = `section-${part.id}`;
            intro.append(heading);
            if (part.goal) intro.append(make('p', part.goal));
            content.append(intro);
            content.setAttribute('aria-labelledby', heading.id);
        } else if (part.goal) {
            content.append(make('p', part.goal, 'step-goal'));
        }
        const fields = make('div', undefined, 'fields');
        for (const section of schema.stepGroups(part)) {
            const groupNode = make(section.title ? 'fieldset' : 'div', undefined, 'dev-fieldset');
            if (section.title) groupNode.append(make('legend', section.title));
            for (const item of section.fields) {
                const container = make('div', undefined, 'dev-field');
                const label = make('label', `${item.label}${item.required ? ' *' : ''}`, 'setup-field__label');
                label.htmlFor = `field-${item.id}`;
                container.append(label);
                if (item.hint) {
                    const hint = make('span', item.hint, 'hint');
                    hint.id = `hint-${item.id}`;
                    container.append(hint);
                }
                const input = make(item.type === 'text' ? 'input' : 'textarea', undefined, 'setup-field__input');
                input.id = `field-${item.id}`;
                input.value = getValue(current.values, item.id) || '';
                if (item.hint) input.setAttribute('aria-describedby', `hint-${item.id}`);
                input.setAttribute('aria-required', String(item.required));
                input.maxLength = schema.fieldMaxLength(current.kind, item.id);
                input.placeholder = '';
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
        doc.append(content);
    }

    scrollArea.append(doc);

    const actions = make('div', undefined, 'workbook-editor__footer actions');
    const footerStatus = make('span', '', 'footer-status');
    footerStatus.id = 'editor-save-state';
    const actionButtons = make('div', undefined, 'footer-buttons');

    const advance = !singlePage && selectedStep < template.steps.length - 1;
    if (!singlePage && selectedStep > 0) actionButtons.append(button('← 上一步', () => { selectedStep--; renderEditor(); }, 'secondary'));
    const changeActions = [
        button('回退修改', revertChanges, 'button--danger'),
        button('保存草稿', () => save(false), 'secondary'),
        button(advance ? '保存并下一步 →' : '保存本份作业', () => save(advance), 'primary')
    ];
    for (const node of changeActions) node.dataset.changeAction = '';
    actionButtons.append(...changeActions);
    actions.append(footerStatus, actionButtons);

    panel.append(scrollArea, actions);
    updateChangeActions();
}

function referenceBlock(title, content) {
    const details = make('details');
    details.append(make('summary', title), make('pre', content));
    return details;
}

function applyReferenceDrawerState(hasWarnings, refCount) {
    const open = referencePref !== null ? referencePref : hasWarnings;
    const toggle = $('#toggle-reference');
    const drawer = $('#reference');
    const layout = $('#workbook-layout');
    if (toggle) {
        toggle.setAttribute('aria-pressed', String(open));
        toggle.textContent = hasWarnings ? `参考 (!)` : refCount > 0 ? `参考 (${refCount})` : '参考';
        toggle.classList.toggle('button--warn', hasWarnings);
    }
    if (drawer) drawer.hidden = !open;
    if (layout) layout.classList.toggle('workbook-layout--ref-open', open);
}

function renderReference() {
    const panel = $('#reference');
    panel.replaceChildren();
    const header = make('div', undefined, 'reference-drawer__header');
    header.append(
        make('h2', '参考资料'),
        button('×', () => {
            referencePref = false;
            try { localStorage.setItem(refPrefKey(), '0'); } catch { /* ignore */ }
            applyReferenceDrawerState(Number(panel.dataset.warningCount || 0) > 0, Number(panel.dataset.refCount || 0));
        }, 'button--ghost button--sm')
    );
    panel.append(header);

    if (!current) {
        panel.dataset.warningCount = '0';
        panel.dataset.refCount = '0';
        applyReferenceDrawerState(false, 0);
        return;
    }

    const body = make('div', undefined, 'reference-drawer__body');
    const bookConfig = config.books[bookId];
    let warningCount = 0;
    let refCount = 0;

    for (const warning of book.warnings || []) {
        body.append(make('p', warning, 'warning'));
        warningCount++;
    }
    const lineage = [];
    let item = current;
    while (item) {
        lineage.unshift(item);
        item = book.records.find((entry) => entry.id === item.parentId);
    }
    for (const ancestor of lineage) {
        for (const warning of ancestor.notices || []) {
            body.append(make('p', warning, 'warning'));
            warningCount++;
        }
        if (ancestor.context) {
            body.append(referenceBlock('已有上下文参考', ancestor.context));
            refCount++;
        }
        const ancestorTemplate = config.templates[ancestor.kind];
        if (ancestorTemplate?.referenceAncestor && ancestor.id !== current.id) {
            const content = schema.recordFields(ancestor.kind).map((field) => {
                const value = getValue(ancestor.values, field.id);
                return value ? `${field.label}\n${value}` : '';
            }).filter(Boolean).join('\n\n');
            body.append(referenceBlock(`${ancestorTemplate.label}共用设定 · ${schema.recordTitle(ancestor)}`, content));
            refCount++;
        }
    }
    if (bookConfig?.guidance) {
        body.append(make('p', bookConfig.guidance, 'guidance'));
        refCount++;
    }
    for (const { label, file } of bookConfig?.references || []) {
        const link = make('a', `${label} ↗`);
        link.href = `${basePath}/source?file=${encodeURIComponent(file)}`;
        link.target = '_blank';
        link.rel = 'noopener';
        body.append(link);
        refCount++;
    }
    const root = schema.exportRoot(book, current.id);
    body.append(make('p', `导出：${config.workbooksDir}/${bookId}/${schema.exportFileName(root)}`, 'storage-note'));
    panel.append(body);
    panel.dataset.warningCount = String(warningCount);
    panel.dataset.refCount = String(refCount + warningCount);
    applyReferenceDrawerState(warningCount > 0, refCount + warningCount);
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
        notice(`已保存 · ${schema.exportFileName(schema.exportRoot(book, current.id))}`, 'success');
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

        try {
            const savedRef = localStorage.getItem(refPrefKey());
            if (savedRef === '0') referencePref = false;
            else if (savedRef === '1') referencePref = true;
        } catch { /* ignore */ }

        const tabs = $('#book-tabs');
        tabs.replaceChildren();
        for (const id of bookIds) {
            const tabButton = make('button', config.books[id].label, 'segmented-tabs__item');
            tabButton.type = 'button';
            tabButton.dataset.book = id;
            tabButton.setAttribute('aria-pressed', String(id === bookId));
            tabButton.onclick = async () => {
                if (id === bookId || !await mayLeave()) return;
                bookId = id;
                $('#search').value = '';
                $('#status-filter').value = '';
                load();
            };
            tabs.append(tabButton);
        }

        $('#toggle-reference').onclick = () => {
            const isOpen = !$('#reference').hidden;
            referencePref = !isOpen;
            try { localStorage.setItem(refPrefKey(), referencePref ? '1' : '0'); } catch { /* ignore */ }
            applyReferenceDrawerState(Number($('#reference').dataset.warningCount || 0) > 0, Number($('#reference').dataset.refCount || 0));
        };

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
                notice(`已创建 · ${schema.exportFileName(schema.exportRoot(book, current.id))}`, 'success');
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
        window.addEventListener('keydown', (event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                if (!busy && dirty && current) save(false);
            }
        });
        window.addEventListener('beforeunload', (event) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });

        await load(new URLSearchParams(location.search).get('record'));
    } catch (error) {
        notice(error.message, true);
    }
}

initialize();

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
    field,
    question,
    step,
    group,
    groupedStep,
    createWorkbookSchema,
    valueText,
    fieldMarkdown,
    renderFieldMarkdown,
    formatSelection,
    readBook,
    saveBook,
    createDesignMiddleware
} from '../src/design/index.mjs';

const statuses = ['待设计', 'TODO', '部分确认', '已确认'];
const chapterTypes = { main: '正篇', prologue: '序章', interlude: '间章', epilogue: '终章' };
const globalStatus = { ...question('status', '设定状态', '适用于整份设定', 'select'), options: statuses, defaultValue: '待设计' };

const sampleConfig = {
    title: '通用设定作业本',
    storagePrefix: 'test-design',
    workbooksDir: 'docs/workbooks',
    books: {
        catalog: {
            label: '图鉴设定',
            libraryTitle: '图鉴档案',
            rootKind: 'group',
            statusFilter: statuses,
            numberSearchKinds: ['group', 'item'],
            guidance: '先分组，后条目。',
            exportTargetNoun: '条目',
            indexNote: '每个分组独立成文，包含其下全部条目。'
        },
        scripts: {
            label: '脚本剧本',
            libraryTitle: '章节与场景',
            rootKind: 'chapter',
            layout: 'sections',
            guidance: '先章节，再场景，最后段落。',
            references: [{ label: '参考设定', file: 'docs/reference.md' }],
            exportTargetNoun: '场景与段落',
            indexNote: '每个章节独立成文，包含其下全部条目。'
        }
    },
    templates: {
        group: {
            label: '分组设定',
            group: 'catalog',
            sortBy: 'metaId',
            metaIdField: 'groupId',
            autoMetaId: { field: 'groupId', prefix: 'group-' },
            referenceAncestor: true,
            exportNaming: { strategy: 'metaId', field: 'groupId', prefix: 'group-', invalidMessage: '分组编号须为正整数。' },
            globalFields: [globalStatus],
            steps: [
                groupedStep('concept', '概念', '先确定共同概念。', [
                    { title: '档案', fields: [field('name', '分组名称', '名称', 'text'), question('grouping', '编组', '说明')] },
                    group('concept', '共同概念', [question('overview', '分组说明', '说明')])
                ]),
                groupedStep('personality', '性格', '说明性格与习惯。', [
                    group('personality', '性格与习性', [question('habits', '日常行为', '说明')])
                ]),
                groupedStep('notes', '备注', '记录待确认事项。', [
                    { title: '待确认事项', fields: [question('notes', '档案说明与待办', '备注')] }
                ])
            ]
        },
        item: {
            label: '子条目',
            group: 'catalog',
            parent: 'group',
            metaIdField: 'itemId',
            globalFields: [globalStatus],
            steps: [
                groupedStep('identity', '身份', '填写名称和备注。', [
                    { title: '基础信息', fields: [field('name', '条目名称', '名称', 'text')] },
                    { title: '待确认事项', fields: [question('notes', '问题与备注', '备注')] }
                ])
            ]
        },
        chapter: {
            label: '章节剧本',
            group: 'scripts',
            titleStyle: 'name-only',
            numberRequired: true,
            showNumberInNewDialog: true,
            exportNaming: { strategy: 'number' },
            recordTypes: {
                field: 'chapterType',
                label: '章节类型',
                numberLabel: '章节编号',
                defaultValue: 'main',
                options: chapterTypes,
                uniqueNonDefault: true,
                sequenceField: 'chapterId'
            },
            steps: [
                step('intent', '章节任务', '明确目的。', [
                    field('number', '章节编号', '唯一文件名', 'text'),
                    field('name', '章节名称', '标题', 'text'),
                    field('purpose', '章节定位', '定位')
                ]),
                step('outline', '场景安排', '列出场景。', [
                    question('notes', '待确认事项', '备注')
                ])
            ]
        },
        scene: {
            label: '场景',
            group: 'scripts',
            parent: 'chapter',
            showNumberInNewDialog: true,
            steps: [
                step('setup', '场景设置', '说明场景。', [
                    question('number', '场景编号', '编号', 'text'),
                    field('name', '场景名称', '名称', 'text'),
                    field('info', '场景信息', '信息')
                ])
            ]
        },
        beat: {
            label: '演出段落',
            group: 'scripts',
            parent: 'scene',
            showNumberInNewDialog: true,
            steps: [
                step('purpose', '段落目的', '目的', [
                    question('number', '段落编号', '编号', 'text'),
                    field('name', '段落名称', '名称', 'text'),
                    field('purpose', '段落目的与节奏', '节奏')
                ]),
                step('performance', '写演出脚本', '脚本', [
                    field('script', '演出脚本', '脚本', 'textarea', { maxLength: 100200 })
                ])
            ]
        }
    }
};

const schema = createWorkbookSchema(sampleConfig);

async function fixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'game-dev-tool-design-'));
    t.after(async () => {
        const resolved = path.resolve(root);
        assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
        assert.ok(path.basename(resolved).startsWith('game-dev-tool-design-'));
        await rm(resolved, { recursive: true, force: true });
    });
    await mkdir(path.join(root, 'docs/workbooks'), { recursive: true });
    await writeFile(path.join(root, 'docs/reference.md'), '# Reference\n', 'utf8');
    for (const [book, kind] of [['catalog', 'group'], ['scripts', 'chapter']]) {
        const values = { ...schema.emptyValues(kind), name: '测试设定' };
        if (kind === 'group') {
            values.concept.overview = 'TODO：概念';
            values.grouping = '第一批';
        } else {
            values.number = 'chapter-01';
        }
        const data = {
            version: 1,
            title: book === 'catalog' ? '图鉴设定作业本' : '脚本剧本作业本',
            sources: [{ file: 'docs/reference.md', sha256: 'original-source' }],
            records: [{
                id: `${kind}-test`,
                kind,
                parentId: null,
                ...(kind === 'chapter' ? { chapterType: 'main', chapterId: 1 } : {}),
                values
            }],
            history: [],
            sourceSnapshot: {}
        };
        await writeFile(path.join(root, `docs/workbooks/${book}.json`), JSON.stringify(data, null, 2) + '\n', 'utf8');
    }
    return root;
}

const change = (book, record = book.records[0], values = record.values) => ({
    action: 'save',
    revision: book.revision,
    id: record.id,
    values
});

async function assertExports(root, id, book) {
    const directory = path.join(root, 'docs/workbooks', id);
    const exports = schema.exportMarkdownFiles(book, id);
    assert.deepEqual((await readdir(directory)).sort(), exports.map((entry) => entry.file).sort());
    for (const { file, content } of exports) {
        assert.equal(await readFile(path.join(directory, file), 'utf8'), content);
        assert.doesNotMatch(content, /\[object Object\]/);
    }
    await assert.rejects(readFile(path.join(root, `docs/workbooks/${id}.md`)), { code: 'ENOENT' });
}

test('new special chapters do not consume IDs, and save or rename keeps chapter filenames stable', async (t) => {
    const root = await fixture(t);
    let book = await readBook(root, 'scripts', sampleConfig);
    for (const chapterType of ['prologue', 'interlude', 'epilogue', 'main']) {
        book = await saveBook(root, 'scripts', {
            action: 'create',
            revision: book.revision,
            kind: 'chapter',
            chapterType,
            number: `${chapterType}-custom`,
            name: chapterType
        }, sampleConfig);
        const record = book.records.find((entry) => entry.id === book.selectedId);
        assert.equal(record.chapterId, chapterType === 'main' ? 2 : null);
        const file = schema.exportFileName(record);
        assert.equal(file, `${chapterType}-custom.md`);
        book = await saveBook(root, 'scripts', change(book, record, { ...record.values, name: '新标题' }), sampleConfig);
        assert.equal(schema.exportFileName(book.records.find((entry) => entry.id === record.id)), file);
        await assertExports(root, 'scripts', book);
    }
    const before = await readFile(path.join(root, 'docs/workbooks/scripts.json'), 'utf8');
    for (const chapterType of ['interlude', '../escape', '__proto__']) {
        await assert.rejects(saveBook(root, 'scripts', {
            action: 'create',
            revision: book.revision,
            kind: 'chapter',
            chapterType,
            name: '无效章节'
        }, sampleConfig), { status: 422 });
    }
    assert.equal(await readFile(path.join(root, 'docs/workbooks/scripts.json'), 'utf8'), before);
    const first = book.records[0];
    assert.throws(() => schema.exportMarkdownFiles({ ...book, records: [...book.records, { ...first, id: 'chapter-duplicate' }] }, 'scripts'), /重复/);
    for (const number of ['', ' ', '../escape', 'x/y', 'x\\y', 'x:y', 'README', 'readme', 'x ', 'x*', 'x?', 'x\n']) {
        assert.throws(() => schema.exportFileName({ ...first, values: { ...first.values, number } }), { status: 422 });
    }
    assert.equal(schema.exportFileName({ ...first, chapterId: 99, values: { ...first.values, number: '第一章(上)' } }), '第一章(上).md');
    const encoded = schema.exportMarkdownFiles({ ...book, records: [{ ...first, values: { ...first.values, number: '第一章(上)' } }] }, 'scripts');
    assert.ok(encoded[0].content.includes('%E7%AC%AC%E4%B8%80%E7%AB%A0%28%E4%B8%8A%29.md'));
});

test('chapter renumbering moves exports cleanly without touching unrelated records', async (t) => {
    const root = await fixture(t);
    let state = await readBook(root, 'scripts', sampleConfig);
    state = await saveBook(root, 'scripts', change(state), sampleConfig);
    state = await saveBook(root, 'scripts', { action: 'create', revision: state.revision, kind: 'scene', number: 'SC-01', name: '场景', parentId: state.records[0].id }, sampleConfig);
    const sceneId = state.selectedId;
    state = await saveBook(root, 'scripts', { action: 'create', revision: state.revision, kind: 'beat', number: 'PRO-010', name: '段落', parentId: sceneId }, sampleConfig);
    const originalFile = schema.exportFileName(state.records[0]);
    for (const record of [...state.records]) {
        const currentRecord = state.records.find((entry) => entry.id === record.id);
        state = await saveBook(root, 'scripts', change(state, currentRecord, { ...currentRecord.values, number: `自由-${record.kind}`, name: `新${record.kind}名称` }), sampleConfig);
        const updated = state.records.find((entry) => entry.id === record.id);
        assert.equal(updated.values.number, `自由-${record.kind}`);
        assert.equal(updated.values.name, `新${record.kind}名称`);
        assert.ok(schema.exportMarkdown(state, record.id).includes(schema.recordTitle(updated)));
    }
    await assert.rejects(readFile(path.join(root, 'docs/workbooks/scripts', originalFile)), { code: 'ENOENT' });
    await assertExports(root, 'scripts', state);
});

test('invalid story numbers are rejected without writing, and blank numbers remain valid drafts', async (t) => {
    const root = await fixture(t);
    const state = await readBook(root, 'scripts', sampleConfig);
    const file = path.join(root, 'docs/workbooks/scripts.json');
    const original = await readFile(file, 'utf8');
    for (const number of ['', ' ', 42, {}, 'x'.repeat(201), '第一行\n第二行', '../escape', 'README']) {
        await assert.rejects(saveBook(root, 'scripts', { action: 'create', revision: state.revision, kind: 'chapter', number, name: '名称' }, sampleConfig), { status: 422 });
        await assert.rejects(saveBook(root, 'scripts', change(state, state.records[0], { ...state.records[0].values, number }), sampleConfig), { status: 422 });
    }
    assert.equal(await readFile(file, 'utf8'), original);
    for (const kind of ['chapter', 'scene', 'beat']) {
        const values = { ...schema.emptyValues(kind), name: '暂名' };
        assert.ok(schema.validValues(kind, values, true));
        assert.equal(schema.validValues(kind, values), kind !== 'chapter');
    }
});

test('prose newlines become paragraphs without multiplying blank lines or damaging Markdown blocks', () => {
    const prose = '第一段\r\n第二段\r\n\r\n第三段\n\n\n第四段';
    const expected = '第一段\n\n第二段\n\n第三段\n\n\n第四段';
    assert.equal(fieldMarkdown(prose), expected);
    assert.equal(fieldMarkdown(expected), expected);
    assert.equal(fieldMarkdown(''), '');
    assert.equal(renderFieldMarkdown('第一段\n第二段'), '<p>第一段</p>\n<p>第二段</p>\n');
    for (const block of [
        '- 第一项\n  延续说明\n  - 子项\n- 第二项',
        '1. 第一项\n2. 第二项', '> 引用一行\n> 引用二行',
        '```js\nconst a = 1;\nconst b = 2;\n```', '~~~\n甲\n乙\n~~~', '    第一行代码\n    第二行代码',
        '| 名称 | 属性 |\n| --- | --- |\n| 样品 | 水 |',
        '标题\n====', '第一行  \n第二行', '第一行\\\n第二行', '`跨行\n代码`',
        '[资料]: https://example.com\n  "标题"'
    ]) assert.equal(fieldMarkdown(block), block);
    assert.equal(fieldMarkdown('**第一段**\n第二段\n\n- 项目一\n- 项目二'), '**第一段**\n\n第二段\n\n- 项目一\n- 项目二');
});

test('Markdown preview renders formatting while treating HTML and unsafe links as text', () => {
    const html = renderFieldMarkdown('### 标题\n\n**重点**与*斜体*、`代码`\n\n- 甲\n- 乙\n\n[资料](https://example.com)');
    assert.match(html, /<h3>标题<\/h3>/);
    assert.match(html, /<strong>重点<\/strong>与<em>斜体<\/em>、<code>代码<\/code>/);
    assert.match(html, /<li>甲<\/li>\n<li>乙<\/li>/);
    assert.match(html, /href="https:\/\/example.com"/);
    const unsafe = renderFieldMarkdown('<img src=x onerror=alert(1)>\n<script>alert(1)</script>\n[执行](javascript:alert(1))');
    assert.doesNotMatch(unsafe, /<img|<script|href="javascript:/);
    assert.match(unsafe, /&lt;img/);
});

test('formatting selected Chinese text and whole lines leaves surrounding source intact', () => {
    const source = '前文\n第一项\n第二项\n后文';
    const apply = (start, end, format) => {
        const edit = formatSelection(source, start, end, format);
        return source.slice(0, edit.start) + edit.text + source.slice(edit.end);
    };
    assert.equal(apply(3, 6, 'bold'), '前文\n**第一项**\n第二项\n后文');
    assert.equal(apply(4, 11, 'ordered'), '前文\n1. 第一项\n2. 第二项\n后文');
    assert.equal(apply(0, 0, 'heading'), '### 前文\n第一项\n第二项\n后文');
    const empty = formatSelection('', 0, 0, 'link');
    assert.equal(empty.text, '[链接](https://)');
    assert.equal(empty.text.slice(empty.selectionStart, empty.selectionEnd), '链接');
    const firstBlankLine = formatSelection('\n下一行', 0, 0, 'heading');
    assert.deepEqual([firstBlankLine.start, firstBlankLine.end, firstBlankLine.text], [0, 0, '### ']);
});

test('saving persists UTF-8 edits and global status without appending history, and keeps other records intact', async (t) => {
    const root = await fixture(t);
    const before = await readBook(root, 'catalog', sampleConfig);
    const otherBook = await readFile(path.join(root, 'docs/workbooks/scripts.json'), 'utf8');
    const record = before.records[0];
    const values = structuredClone(record.values);
    values.personality.habits = 'TODO：新的性格。\n喜欢停下来听别人说话。\n<img src=x onerror=alert(1)>';
    values.status = '部分确认';
    const saved = await saveBook(root, 'catalog', change(before, record, values), sampleConfig);
    assert.deepEqual(saved.records[0].values.personality, values.personality);
    assert.equal(saved.records[0].values.status, '部分确认');
    assert.match(schema.exportMarkdown(saved, record.id), /设定状态：部分确认/);
    assert.deepEqual(saved.records.slice(1), before.records.slice(1));
    assert.deepEqual(saved.sourceSnapshot, before.sourceSnapshot);
    assert.deepEqual(saved.history, before.history);
    assert.equal((await readBook(root, 'catalog', sampleConfig)).revision, saved.revision);
    assert.equal(await readFile(path.join(root, 'docs/workbooks/scripts.json'), 'utf8'), otherBook);
    assert.ok(schema.exportMarkdown(saved, record.id).includes('TODO：新的性格。\n\n喜欢停下来听别人说话。\n\n<img src=x onerror=alert(1)>'));
    const markdownPath = path.join(root, 'docs/workbooks/catalog/group-test.md');
    assert.equal(await readFile(markdownPath, 'utf8'), schema.exportMarkdown(saved, record.id));
    await writeFile(markdownPath, 'outdated export', 'utf8');
    const repeated = await saveBook(root, 'catalog', change(saved), sampleConfig);
    assert.deepEqual(repeated.history, before.history);
    await assertExports(root, 'catalog', repeated);
});

test('new group, item, chapter, scene and beat have stable IDs and correct parents', async (t) => {
    const root = await fixture(t);
    for (const [book, kinds] of [['catalog', ['group', 'item']], ['scripts', ['chapter', 'scene', 'beat']]]) {
        let state = await readBook(root, book, sampleConfig), parentId = null;
        for (const kind of kinds) {
            const number = book === 'scripts' ? { chapter: 'CH-01', scene: '', beat: '' }[kind] : undefined;
            state = await saveBook(root, book, { action: 'create', revision: state.revision, kind, number, name: `新${sampleConfig.templates[kind].label}`, parentId }, sampleConfig);
            const entry = state.records.find((record) => record.id === state.selectedId);
            assert.equal(entry.parentId, parentId);
            assert.equal(entry.kind, kind);
            assert.equal(Object.hasOwn(entry, 'completedSteps'), false);
            if (book === 'catalog') assert.equal(entry.values.status, '待设计');
            else assert.equal(entry.values.number, number);
            assert.equal(entry.id, `${kind}-1`);
            assert.ok(schema.validValues(kind, entry.values));
            const renamed = { ...entry.values, name: '改名后的设定', ...(book === 'scripts' ? { number: `${kind}-renumbered` } : {}) };
            state = await saveBook(root, book, change(state, entry, renamed), sampleConfig);
            assert.deepEqual(state.records.find((record) => record.id === entry.id).values, renamed);
            state = await saveBook(root, book, { action: 'create', revision: state.revision, kind, number, name: '另一份设定', parentId }, sampleConfig);
            assert.equal(state.selectedId, `${kind}-2`);
            assert.equal(state.records.find((record) => record.id === state.selectedId).parentId, parentId);
            assert.equal(new Set(state.records.map((record) => record.id)).size, state.records.length);
            await assertExports(root, book, state);
            parentId = entry.id;
        }
    }
});

test('short IDs advance past existing numeric IDs and concurrent creates cannot reuse them', async (t) => {
    const root = await fixture(t);
    const file = path.join(root, 'docs/workbooks/catalog.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    data.records.push(...['group-2', 'group-7', 'group-imported-99'].map((id) => ({ ...structuredClone(data.records[0]), id })));
    await writeFile(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
    let state = await readBook(root, 'catalog', sampleConfig);
    state = await saveBook(root, 'catalog', { action: 'create', revision: state.revision, kind: 'group', name: '新分组' }, sampleConfig);
    assert.equal(state.selectedId, 'group-8');
    assert.deepEqual(state.records.slice(0, data.records.length), data.records);
    state = await readBook(root, 'catalog', sampleConfig);
    const outcomes = await Promise.allSettled(['另一分组', '同时新建'].map((name) => saveBook(root, 'catalog', { action: 'create', revision: state.revision, kind: 'group', name }, sampleConfig)));
    assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find((result) => result.status === 'rejected').reason.status, 409);
    assert.equal(outcomes.find((result) => result.status === 'fulfilled').value.selectedId, 'group-9');
    const saved = await readBook(root, 'catalog', sampleConfig);
    assert.equal(saved.records.length, data.records.length + 2);
    assert.equal(new Set(saved.records.map((record) => record.id)).size, saved.records.length);
});

test('renumbered groups keep draft and parent IDs and fill open numbers before appending', async (t) => {
    const root = await fixture(t);
    const directory = path.join(root, 'docs/workbooks');
    const file = path.join(directory, 'catalog.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    const baseGroup = data.records[0];
    data.records = Array.from({ length: 29 }, (_, index) => {
        const id = index + 1;
        const groupId = String(id === 17 ? 30 : id);
        return { ...baseGroup, id: `group-${id}`, groupId, values: { ...baseGroup.values, name: `分组 ${groupId}` } };
    });
    data.records.push({ id: 'item-1701', kind: 'item', parentId: 'group-17', itemId: '3001', values: { ...schema.emptyValues('item'), name: '已编号条目' } });
    await writeFile(file, JSON.stringify(data), 'utf8');

    let state = await readBook(root, 'catalog', sampleConfig);
    const draftTarget = state.records.find((record) => record.id === 'item-1701');
    state = await saveBook(root, 'catalog', change(state, draftTarget, { ...draftTarget.values, notes: '浏览器草稿' }), sampleConfig);
    assert.equal(schema.exportRoot(state, draftTarget.id).id, 'group-17');
    assert.match(await readFile(path.join(directory, 'catalog/group-30.md'), 'utf8'), /浏览器草稿/);
    await assert.rejects(readFile(path.join(directory, 'catalog/group-17.md')), { code: 'ENOENT' });

    const newGroup = () => saveBook(root, 'catalog', { action: 'create', revision: state.revision, kind: 'group', name: '新分组' }, sampleConfig);
    state = await newGroup();
    assert.equal(state.selectedId, 'group-30');
    assert.equal(state.records.find((record) => record.id === state.selectedId).groupId, '17');
    assert.match(await readFile(path.join(directory, 'catalog/README.md'), 'utf8'), /group-16\.md\)\n- \[新分组\]\(group-17\.md\)\n- .*group-18\.md\)/);
    state = await saveBook(root, 'catalog', { action: 'create', revision: state.revision, kind: 'item', name: '待编号条目', parentId: state.selectedId }, sampleConfig);
    const item = state.records.find((record) => record.id === state.selectedId);
    assert.equal(item.itemId, undefined);
    assert.equal(schema.exportFileName(schema.exportRoot(state, item.id)), 'group-17.md');
    assert.doesNotMatch(schema.exportMarkdown(state, item.id), /浏览器草稿/);
    state = await newGroup();
    assert.equal(state.records.find((record) => record.id === state.selectedId).groupId, '31');
    await assertExports(root, 'catalog', state);
});

test('invalid fields, missing parents, invalid status and path traversal never write files', async (t) => {
    const root = await fixture(t), state = await readBook(root, 'catalog', sampleConfig);
    const original = await readFile(path.join(root, 'docs/workbooks/catalog.json'), 'utf8');
    for (const invalid of [
        { ...change(state), values: { ...state.records[0].values, name: '' } },
        { ...change(state), values: { ...state.records[0].values, surprise: 'unknown' } },
        { ...change(state), values: { ...state.records[0].values, status: 'unknown' } },
        { ...change(state), values: { ...state.records[0].values, concept: '' } },
        { ...change(state), values: { ...state.records[0].values, concept: { ...state.records[0].values.concept, overview: 42 } } },
        { ...change(state), values: { ...state.records[0].values, concept: { ...state.records[0].values.concept, overview: 'x'.repeat(50001) } } },
        { action: 'create', revision: state.revision, kind: 'item', name: '无所属条目', parentId: 'missing' },
        { action: 'create', revision: state.revision, kind: 'scene', name: '错作业本' },
        { action: 'create', revision: state.revision, kind: '__proto__', name: '无效类型' }
    ]) await assert.rejects(saveBook(root, 'catalog', invalid, sampleConfig), { status: 422 });
    await assert.rejects(saveBook(root, '../other', change(state), sampleConfig), { status: 404 });
    assert.equal(await readFile(path.join(root, 'docs/workbooks/catalog.json'), 'utf8'), original);
});

test('changed migration sources are visible without overwriting source or workbook', async (t) => {
    const root = await fixture(t);
    await writeFile(path.join(root, 'docs/reference.md'), 'an externally changed source', 'utf8');
    const state = await readBook(root, 'catalog', sampleConfig);
    assert.match(state.warnings[0], /已改变/);
    await saveBook(root, 'catalog', change(state), sampleConfig);
    assert.equal(await readFile(path.join(root, 'docs/reference.md'), 'utf8'), 'an externally changed source');
});

test('an export failure does not save JSON', async (t) => {
    const root = await fixture(t), state = await readBook(root, 'catalog', sampleConfig);
    const directory = path.join(root, 'docs/workbooks');
    const original = await readFile(path.join(directory, 'catalog.json'), 'utf8');
    await mkdir(path.join(directory, 'catalog/group-test.md'), { recursive: true });
    await assert.rejects(saveBook(root, 'catalog', { ...change(state), values: { ...state.records[0].values, notes: '不应写入' } }, sampleConfig));
    assert.equal(await readFile(path.join(directory, 'catalog.json'), 'utf8'), original);
    await rmdir(path.join(directory, 'catalog/group-test.md'));
    const saved = await saveBook(root, 'catalog', change(state), sampleConfig);
    await assertExports(root, 'catalog', saved);
});

test('story exports sort each level by number strings while keeping descendants with their parents', () => {
    const record = (id, kind, number, parentId = null) => ({ id, kind, parentId, values: { ...schema.emptyValues(kind), number, name: id }, ...(kind === 'chapter' ? { chapterType: 'main' } : {}) });
    const book = {
        title: '排序验证',
        records: [
            record('chapter-two', 'chapter', 'CH-2'),
            record('scene-two', 'scene', 'SC-2', 'chapter-two'),
            record('beat-two', 'beat', 'B-2', 'scene-ten'),
            record('chapter-ten', 'chapter', 'CH-10'),
            record('beat-other-scene', 'beat', 'B-01', 'scene-two'),
            record('scene-ten', 'scene', 'SC-10', 'chapter-two'),
            record('beat-ten', 'beat', 'B-10', 'scene-ten')
        ]
    };
    const before = structuredClone(book);
    const files = schema.exportMarkdownFiles(book, 'scripts');
    assert.deepEqual(files.map(({ file }) => file), ['README.md', 'CH-10.md', 'CH-2.md']);
    assert.ok(files[0].content.indexOf('[chapter-ten]') < files[0].content.indexOf('[chapter-two]'));
    assert.deepEqual([...files[2].content.matchAll(/^## (.+)$/gm)].map((match) => match[1]), [
        '章节剧本', 'SC-10｜scene-ten', 'B-10｜beat-ten', 'B-2｜beat-two', 'SC-2｜scene-two', 'B-01｜beat-other-scene'
    ]);
    assert.deepEqual(book, before);
});

test('chapter number collisions are rejected before writing', async (t) => {
    const root = await fixture(t);
    const initial = await readBook(root, 'scripts', sampleConfig);
    let state = await saveBook(root, 'scripts', change(initial), sampleConfig);
    state = await saveBook(root, 'scripts', { action: 'create', revision: state.revision, kind: 'chapter', number: 'chapter-02', name: '第二章' }, sampleConfig);
    const second = state.records.find((record) => record.values.number === 'chapter-02');
    await assert.rejects(saveBook(root, 'scripts', { action: 'create', revision: state.revision, kind: 'chapter', number: 'CHAPTER-01', name: '重复编号' }, sampleConfig), { status: 422 });
    await assert.rejects(saveBook(root, 'scripts', change(state, second, { ...second.values, number: 'CHAPTER-01' }), sampleConfig), { status: 422 });
    await assertExports(root, 'scripts', state);
});

test('HTTP routes serve the editor, config, vendor markdown-it and persist workbook saves', async (t) => {
    const root = await fixture(t);
    const middleware = createDesignMiddleware({ root, config: sampleConfig });
    const server = createServer((req, res) => middleware(req, res, () => { res.statusCode = 404; res.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const page = await fetch(origin + '/dev/design/');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /href="\/__game-dev-tool\/style\.css"/);
    assert.doesNotMatch(html, /\{\{title\}\}/);

    const cfg = await (await fetch(origin + '/dev/design/config')).json();
    assert.deepEqual(Object.keys(cfg.books), ['catalog', 'scripts']);

    const css = await fetch(origin + '/__game-dev-tool/style.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);

    const state = await (await fetch(origin + '/dev/design/api')).json();
    const headers = { 'Content-Type': 'application/json' };
    const post = (body = JSON.stringify(change(state))) => fetch(origin + '/dev/design/api', { method: 'POST', headers, body });
    assert.equal((await post('not-json')).status, 400);
    assert.equal((await fetch(origin + '/dev/design/api', { method: 'DELETE' })).status, 405);
    assert.equal((await fetch(origin + '/dev/design/source?file=package.json')).status, 404);
    assert.equal((await fetch(origin + '/dev/design/source?file=docs/reference.md')).status, 200);

    const savedResponse = await post();
    assert.equal(savedResponse.status, 200);
    await assertExports(root, 'catalog', await readBook(root, 'catalog', sampleConfig));
    const story = await (await fetch(origin + '/dev/design/api?book=scripts')).json();
    const storySave = await fetch(origin + '/dev/design/api?book=scripts', { method: 'POST', headers, body: JSON.stringify(change(story)) });
    assert.equal(storySave.status, 200);
    await assertExports(root, 'scripts', await storySave.json());
    assert.match(await readFile(path.join(root, 'docs/workbooks/scripts/chapter-01.md'), 'utf8'), /章节编号：chapter-01/);

    for (const route of ['/dev/design/schema.mjs', '/dev/design/client.mjs', '/dev/design/markdown.mjs', '/dev/design/markdown-core.mjs', '/dev/design/markdown-editor.mjs', '/dev/design/vendor/markdown-it.esm.min.mjs']) {
        const response = await fetch(origin + route);
        assert.equal(response.status, 200, route);
        assert.match(response.headers.get('content-type'), /text\/javascript/);
    }
    assert.match(valueText({ a: 'hello' }), /hello/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
    readEditor,
    saveEditor,
    createEditorMiddleware,
    prepare,
    checkCurrent,
    readJob,
    saveJson,
    readJson,
    withLock
} from '../src/assets/index.mjs';

async function fixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'game-dev-tool-editor-'));
    t.after(async () => {
        const resolved = path.resolve(root);
        assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
        assert.ok(path.basename(resolved).startsWith('game-dev-tool-editor-'));
        await rm(resolved, { recursive: true, force: true });
    });
    await mkdir(path.join(root, 'art'));
    await mkdir(path.join(root, 'docs/game'), { recursive: true });
    await writeFile(path.join(root, 'docs/game/moves.md'), '## 抱抱\n费用：2\n', 'utf8');
    await writeFile(path.join(root, 'DESIGN.md'), '---\r\nname: Test\r\ncolors:\r\n  primary: "#63BDE6" # 主色\r\n  secondary: "#72D6B7"\r\n  surface: "#F8FDFF"\r\ntypography: {size: 12}\r\n---\r\n# 设计正文\r\n不能改写。\r\n', 'utf8');
    await saveJson(path.join(root, 'art/catalog.json'), {
        version: 1,
        profiles: {
            skill: { style: 'skills', canvas: [1024, 1024], exports: [32, 64], background: 'opaque', prompt: '彩铅与蜡笔。' }
        },
        assets: [{ id: 'move.1.art', name: '抱抱', profile: 'skill', format: 'image', source: 'docs/game/moves.md', heading: '抱抱', brief: '两位伙伴拥抱。' }]
    });
    return root;
}

const assetChange = (state, changes = {}) => ({ revision: state.revision, action: 'save-asset', originalId: state.catalog.assets[0].id, asset: { ...state.catalog.assets[0], ...changes } });

test('editor: prepare from a saved brief, invalidate old specs and retain history on removal', async (t) => {
    const root = await fixture(t);
    let state = await readEditor(root);
    assert.deepEqual(state.sources.find((entry) => entry.file === 'docs/game/moves.md').headings, ['抱抱']);
    const original = await prepare(root, 'move.1.art', { detectLocal: false });
    await checkCurrent(root, original);
    state = await saveEditor(root, assetChange(state, { brief: '蓝色伙伴张开双臂拥抱薄荷绿伙伴。' }));
    await assert.rejects(checkCurrent(root, original), /过期/);
    const job = await prepare(root, 'move.1.art', { detectLocal: false });
    assert.ok(job.prompt.includes('蓝色伙伴张开双臂'));
    state = await saveEditor(root, assetChange(state, { brief: '坐在一起，张开双臂。' }));
    await assert.rejects(checkCurrent(root, job), /过期/);
    await saveEditor(root, { revision: state.revision, action: 'remove-asset', id: 'move.1.art' });
    assert.equal((await readEditor(root)).catalog.assets.length, 0);
    assert.equal((await readJob(root, job.id)).prompt, job.prompt);
});

test('editor: add assets, reject duplicate IDs and stable-ID changes without touching files', async (t) => {
    const root = await fixture(t);
    let state = await readEditor(root);
    state = await saveEditor(root, { ...assetChange(state, { id: 'move.2.art', name: '第二张' }), originalId: null });
    assert.equal(state.catalog.assets.length, 2);
    const previous = await readFile(path.join(root, 'art/catalog.json'), 'utf8');
    await assert.rejects(saveEditor(root, { ...assetChange(state), originalId: null }), /重复/);
    await assert.rejects(saveEditor(root, assetChange(state, { id: 'move.renamed' })), /ID 不可修改/);
    assert.equal(await readFile(path.join(root, 'art/catalog.json'), 'utf8'), previous);
});

test('editor: save format without persisting route, filter local CLIs and allow zero detected CLIs', async (t) => {
    const root = await fixture(t);
    const state = await readEditor(root);
    const saved = await saveEditor(root, assetChange(state, { format: 'svg' }));
    assert.equal(saved.catalog.assets[0].format, 'svg');
    assert.equal(Object.hasOwn(saved.catalog.assets[0], 'route'), false);
    assert.equal((await readJson(path.join(root, 'art/catalog.json'))).assets[0].format, 'svg');
    await assert.rejects(saveEditor(root, assetChange(saved, { route: 'antigravity' })), /不支持的字段/);
    await assert.rejects(saveEditor(root, assetChange(saved, { route: 'codex' })), /不支持的字段/);

    const missingCli = {
        id: 'missing-cli',
        label: '未安装工具',
        formats: ['image'],
        executable: 'nonexistent-custom-bin-xyz',
        buildInvocation: ({ outputPath }) => ({ args: [outputPath] })
    };
    const installedCli = {
        id: 'custom-cli',
        label: '自定义生图',
        formats: ['image'],
        executable: process.execPath,
        buildInvocation: ({ outputPath }) => ({ args: [outputPath] })
    };
    const withLocal = await readEditor(root, { builtins: { codex: false }, clis: [missingCli, installedCli] });
    assert.equal(withLocal.config.clis.some((entry) => entry.id === 'codex'), false);
    assert.equal(withLocal.config.clis.some((entry) => entry.id === 'missing-cli'), false);
    assert.ok(withLocal.config.clis.some((entry) => entry.id === 'custom-cli'));

    const withNone = await readEditor(root, { detect: () => false });
    assert.deepEqual(withNone.config.clis, []);
    assert.deepEqual(withNone.config.supportedFormats, ['image', 'svg']);
    assert.equal(withNone.config.defaultRoute, null);
});

test('editor: bad descriptions, sizes, sources, formats and chapters fail before writes', async (t) => {
    const root = await fixture(t);
    const state = await readEditor(root);
    const previous = await readFile(path.join(root, 'art/catalog.json'), 'utf8');
    for (const changes of [{ brief: '' }, { brief: ' \n ' }, { canvas: [1, 1024] }, { canvas: [3840, 16] }, { heading: '不存在' }, { source: '../secret.md' }, { source: 'package.json' }, { format: 'vector' }, { route: 'api' }, { route: 'vector', component: 'missing' }, { profile: 'missing' }, { maturity: 'configured' }]) {
        await assert.rejects(saveEditor(root, assetChange(state, changes)));
        assert.equal(await readFile(path.join(root, 'art/catalog.json'), 'utf8'), previous);
    }
});

test('editor: two tabs and a running producer cannot overwrite each other', async (t) => {
    const root = await fixture(t);
    const state = await readEditor(root);
    await saveEditor(root, assetChange(state, { name: '新名称' }));
    await assert.rejects(saveEditor(root, assetChange(state)), (error) => error.status === 409);
    const fresh = await readEditor(root);
    await withLock(root, async () => { await assert.rejects(saveEditor(root, assetChange(fresh)), /已有资产操作/); });
    assert.equal((await readEditor(root)).catalog.assets[0].name, '新名称');
});

test('editor: profile save affects derived job dimensions and invalidates existing jobs', async (t) => {
    const root = await fixture(t);
    const state = await readEditor(root);
    const old = await prepare(root, 'move.1.art', { detectLocal: false });
    const profile = { ...state.catalog.profiles.skill, canvas: [512, 512], exports: [48, 96], prompt: '柔和蜡笔，简洁构图。' };
    await assert.rejects(saveEditor(root, { revision: state.revision, action: 'save-profile', id: 'skill', profile: { ...profile, exports: [48, 48] } }), /导出/);
    await saveEditor(root, { revision: state.revision, action: 'save-profile', id: 'skill', profile });
    await assert.rejects(checkCurrent(root, old), /过期/);
    const job = await prepare(root, 'move.1.art', { detectLocal: false });
    assert.deepEqual(job.spec.canvas, [512, 512]);
    assert.deepEqual(job.spec.exports, [48, 96]);
    assert.ok(job.prompt.includes(profile.prompt));
});

test('editor: color save preserves YAML comments, line endings, other tokens and Markdown exactly', async (t) => {
    const root = await fixture(t);
    const state = await readEditor(root);
    const previous = await readFile(path.join(root, 'DESIGN.md'), 'utf8');
    const catalog = await readFile(path.join(root, 'art/catalog.json'), 'utf8');
    const colors = { ...state.colors, primary: '#123ABC' };
    const saved = await saveEditor(root, { revision: state.revision, action: 'save-colors', colors });
    assert.equal(saved.colors.primary, '#123ABC');
    assert.equal(await readFile(path.join(root, 'DESIGN.md'), 'utf8'), previous.replace('#63BDE6', '#123ABC'));
    assert.equal(await readFile(path.join(root, 'art/catalog.json'), 'utf8'), catalog);
    await assert.rejects(saveEditor(root, { revision: saved.revision, action: 'save-colors', colors: { primary: '#123ABC' } }), /全部配色/);
    await assert.rejects(saveEditor(root, { revision: saved.revision, action: 'save-colors', colors: { ...colors, primary: 'red' } }), /六位/);
});

test('editor HTTP: local page, API validation and persistent round-trip', async (t) => {
    const root = await fixture(t);
    const middleware = createEditorMiddleware({ root, projectName: 'SampleGame', profileLabels: { skill: '技能插图' } });
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const html = await (await fetch(origin + '/dev/assets/edit')).text();
    assert.match(html, /SampleGame · 资产工作台/);
    assert.match(html, /\/__game-dev-tool\/style\.css/);
    const client = await fetch(origin + '/dev/assets/editor.js');
    assert.match(client.headers.get('content-type'), /javascript/);
    const state = await (await fetch(origin + '/dev/assets/api/editor')).json();
    assert.equal(state.config.profileLabels.skill, '技能插图');
    const headers = { 'Content-Type': 'application/json' };
    const post = (body = JSON.stringify(assetChange(state, { brief: '</script><img src=x onerror=alert(1)>' }))) => fetch(origin + '/dev/assets/api/editor', { method: 'POST', headers, body });
    assert.equal((await post('bad json')).status, 400);
    assert.equal((await fetch(origin + '/dev/assets/api/editor', { method: 'DELETE', headers })).status, 405);
    const saved = await post();
    assert.equal(saved.status, 200);
    assert.equal((await readJson(path.join(root, 'art/catalog.json'))).assets[0].brief, '</script><img src=x onerror=alert(1)>');
    assert.equal((await post()).status, 409);
});

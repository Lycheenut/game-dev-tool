import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
    createAssetWorkflow,
    readEditor,
    saveEditor,
    createEditorMiddleware,
    readJob,
    saveJob,
    saveJson,
    jobDirectory,
    listJobs,
    prepare,
    runCodex,
    runAntigravity,
    createCliGenerator,
    validateSvg
} from '../src/assets/index.mjs';

async function fixture(t, route = 'codex', format = 'svg') {
    const root = await mkdtemp(path.join(os.tmpdir(), 'game-dev-tool-workflow-'));
    t.after(async () => {
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('game-dev-tool-workflow-'));
        await rm(root, { recursive: true, force: true });
    });
    await mkdir(path.join(root, 'art'));
    await mkdir(path.join(root, 'docs'));
    await writeFile(path.join(root, 'docs/art.md'), '## 测试\n', 'utf8');
    const colors = { primary: '#63BDE6', secondary: '#72D6B7', surface: '#F8FDFF', highlight: '#FFFFFF', border: '#315F6D', 'surface-glass': '#D8F6FF' };
    await writeFile(path.join(root, 'DESIGN.md'), `---\ncolors:\n${Object.entries(colors).map(([key, value]) => `  ${key}: "${value}"`).join('\n')}\n---\n`, 'utf8');
    await saveJson(path.join(root, 'art/catalog.json'), {
        version: 1,
        profiles: {
            ui: { style: 'interface', canvas: [128, 128], exports: [32, 64], background: 'opaque', prompt: '清晰几何形状' }
        },
        assets: ['ui.first', 'ui.second'].map((id) => ({ id, name: id, profile: 'ui', format, route, source: 'docs/art.md', heading: '测试', brief: '蓝色面板' }))
    });
    return root;
}
async function generation(root, _workflow, extra = {}) {
    const editor = await readEditor(root);
    const assetId = extra.assetId ?? 'ui.first';
    return { action: 'generate', assetId, revision: editor.revision, stage: 'explore', ...extra };
}
async function decision(workflow, id, action = 'approve', extra = {}) {
    const job = (await workflow.snapshot()).jobs.find((entry) => entry.id === id);
    return workflow.action({ action, job: id, revision: job.revision, reviewer: '测试审核人', note: '', ...extra });
}
const cliStatus = async () => ({ authenticated: true, version: 'test', cli: { command: 'unused', prefix: [] } });
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" fill="#63BDE6"/></svg>';
async function output(directory, isSvg = false) {
    const file = path.join(directory, isSvg ? 'source.svg' : 'cli-output.png');
    await writeFile(file, isSvg ? svg : await sharp({ create: { width: 128, height: 128, channels: 4, background: '#63BDE6' } }).png().toBuffer());
    await saveJson(path.join(directory, 'cli-result.json'), { output_path: file, source_path: null, error: null });
    await writeFile(path.join(directory, 'cli-events.jsonl'), '{"type":"turn.completed"}\n', 'utf8');
}
const svgRunner = (root, id, options) => runCodex(root, id, {
    ...options,
    status: cliStatus,
    execute: async ({ directory }) => { await output(directory, true); return { code: 0 }; }
});

test('workbench: saving a selected version needs no reviewer, preserves alternatives and tracks the last choice', async (t) => {
    const root = await fixture(t);
    const workflow = createAssetWorkflow(root, { run: svgRunner });
    const first = await workflow.action(await generation(root, workflow)); await workflow.idle();
    const second = await workflow.action(await generation(root, workflow)); await workflow.idle();
    const save = async (id, master = false) => {
        const job = (await workflow.snapshot()).jobs.find((entry) => entry.id === id);
        return workflow.action({ action: 'save', job: id, revision: job.revision, master });
    };
    const original = await readFile(path.join(jobDirectory(root, first.job), 'job.json'), 'utf8');
    await save(second.job);
    assert.equal(await readFile(path.join(jobDirectory(root, first.job), 'job.json'), 'utf8'), original);
    const saved = await readJob(root, second.job);
    assert.equal(saved.status, 'approved');
    assert.equal(Object.hasOwn(saved.approval, 'reviewer'), false);
    assert.equal(saved.approval.note, '');
    assert.equal(await readFile(path.join(root, 'art/approved/ui.first', second.job, 'source.svg'), 'utf8'), svg);
    assert.equal((await workflow.snapshot()).states['ui.first'].state, 'approved');
    await assert.rejects(save(second.job), /候选状态/);
    await save(first.job, true);
    const state = await workflow.snapshot();
    assert.equal(state.states['ui.first'].approved, first.job);
    assert.equal(state.masters.interface.job, first.job);
    assert.deepEqual(state.published, {});
    assert.equal((await readJob(root, second.job)).status, 'approved');
    await workflow.action(await generation(root, workflow)); await workflow.idle();
    assert.equal((await workflow.snapshot()).states['ui.first'].state, 'review');
});

test('workbench: saving a version still checks revision, current requirements and output integrity', async (t) => {
    const root = await fixture(t);
    const workflow = createAssetWorkflow(root, { run: svgRunner });
    const submitted = await workflow.action(await generation(root, workflow)); await workflow.idle();
    const job = (await workflow.snapshot()).jobs[0];
    const save = { action: 'save', job: submitted.job, revision: job.revision };
    await assert.rejects(workflow.action({ ...save, revision: 'old' }), /状态已变化/);
    const editor = await readEditor(root);
    const updated = await saveEditor(root, { revision: editor.revision, action: 'save-asset', originalId: 'ui.first', asset: { ...editor.catalog.assets[0], brief: '粉色面板' } });
    await assert.rejects(workflow.action(save), /过期/);
    await saveEditor(root, { revision: updated.revision, action: 'save-asset', originalId: 'ui.first', asset: editor.catalog.assets[0] });
    await writeFile(path.join(jobDirectory(root, job.id), 'output.png'), Buffer.from('invalid'));
    await assert.rejects(workflow.action(save));
    assert.equal((await readJob(root, job.id)).status, 'candidate');
});

test('workbench: rejection lineage, approval and master are tied to exact versions', async (t) => {
    const root = await fixture(t);
    const workflow = createAssetWorkflow(root, { run: svgRunner });
    const firstResult = await workflow.action(await generation(root, workflow));
    await workflow.idle();
    assert.equal((await listJobs(root)).length, 1);
    const first = await readJob(root, firstResult.job);
    assert.equal(first.status, 'candidate', first.error);
    assert.equal((await workflow.snapshot()).states['ui.first'].state, 'review');
    const oldDecision = { action: 'approve', job: firstResult.job, revision: (await workflow.snapshot()).jobs[0].revision, reviewer: '测试', note: '' };
    await assert.rejects(decision(workflow, firstResult.job, 'reject'), /原因/);
    await decision(workflow, firstResult.job, 'reject', { note: '边缘需要更圆润' });
    await assert.rejects(workflow.action(oldDecision), /状态已变化/);
    await assert.rejects(workflow.action(await generation(root, workflow, { route: 'vector' })), /请选择/);
    const replacement = await workflow.action(await generation(root, workflow, { format: 'svg', route: 'codex', parent: firstResult.job, correction: '边缘需要更圆润' }));
    await workflow.idle();
    assert.equal((await readJob(root, replacement.job)).spec.parent, firstResult.job);
    assert.equal((await readJob(root, firstResult.job)).status, 'rejected');
    await decision(workflow, replacement.job, 'master');
    const state = await workflow.snapshot();
    assert.equal(state.states['ui.first'].approved, replacement.job);
    assert.equal(state.masters.interface.job, replacement.job);
    assert.deepEqual(state.published, {});
});

test('workbench: generation releases project lock, changing requirements keeps output but blocks stale approval', async (t) => {
    const root = await fixture(t, 'codex', 'image');
    let unlock, started;
    const gate = new Promise((resolve) => { unlock = resolve; });
    const entered = new Promise((resolve) => { started = resolve; });
    let calls = 0;
    const workflow = createAssetWorkflow(root, {
        run: (project, id, options) => runCodex(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory }) => { calls++; started(); await gate; await output(directory); return { code: 0 }; }
        })
    });
    const submitted = await workflow.action(await generation(root, workflow));
    t.after(() => unlock());
    await entered;
    const editor = await readEditor(root);
    await saveEditor(root, { revision: editor.revision, action: 'save-asset', originalId: 'ui.first', asset: { ...editor.catalog.assets[0], brief: '新的粉色面板' } });
    await assert.rejects(workflow.action(await generation(root, workflow)), /排队或运行/);
    unlock(); await workflow.idle();
    assert.equal(calls, 1);
    assert.equal((await readJob(root, submitted.job)).status, 'candidate');
    const state = await workflow.snapshot();
    assert.ok(state.jobs[0].stale);
    assert.equal(state.states['ui.first'].state, 'issue');
    await assert.rejects(decision(workflow, submitted.job), /过期/);
    assert.ok((await workflow.image(submitted.job, 'preview')).length > 0);
});

test('workbench: uncertain result is collected after restart without invoking Codex again', async (t) => {
    const root = await fixture(t, 'codex', 'image');
    let calls = 0;
    const workflow = createAssetWorkflow(root, {
        run: (project, id, options) => runCodex(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory }) => { calls++; await output(directory); throw new Error('connection interrupted'); }
        })
    });
    const request = await generation(root, workflow);
    const submitted = await workflow.action(request); await workflow.idle();
    const recovered = createAssetWorkflow(root);
    await assert.rejects(recovered.action(await generation(root, recovered)), /先收集/);
    await decision(recovered, submitted.job, 'collect');
    assert.equal(calls, 1);
    assert.equal((await readJob(root, submitted.job)).status, 'candidate');
});

test('workbench: interrupted queue requires explicit resolution and technical failures cannot be approved', async (t) => {
    const root = await fixture(t);
    const workflow = createAssetWorkflow(root, { run: svgRunner });
    const result = await workflow.action(await generation(root, workflow)); await workflow.idle();
    const job = await readJob(root, result.job);
    job.status = 'queued'; job.runnerPid = 0; delete job.sha256;
    await saveJob(root, job);
    assert.equal((await workflow.snapshot()).jobs[0].displayStatus, 'unknown');
    await assert.rejects(decision(workflow, job.id, 'dismiss'), /确认/);
    await decision(workflow, job.id, 'dismiss', { confirmed: true });
    const next = await workflow.action(await generation(root, workflow)); await workflow.idle();
    const current = await readJob(root, next.job);
    assert.equal(current.status, 'candidate', current.error);
    current.report.errors.push('测试技术失败'); await saveJob(root, current);
    assert.equal((await workflow.snapshot()).states['ui.first'].state, 'issue');
    await writeFile(path.join(jobDirectory(root, next.job), 'output.png'), Buffer.from('invalid'));
    await assert.rejects(decision(workflow, next.job));
});

test('workbench: an older unresolved task blocks generation until explicitly ended, preserving newer candidates', async (t) => {
    const root = await fixture(t);
    const workflow = createAssetWorkflow(root, { run: svgRunner });
    const old = await prepare(root, 'ui.first', { variant: 'interrupted' });
    old.status = 'unknown'; old.attempts = [{ provider: 'codex-cli', error: 'connection failed' }];
    await saveJob(root, old);
    const newer = await workflow.action(await generation(root, workflow, { assetId: 'ui.second' }));
    await workflow.idle();
    const current = await prepare(root, 'ui.first', { variant: 'later-success' });
    await svgRunner(root, current.id, {});
    const currentFile = path.join(jobDirectory(root, current.id), 'job.json');
    const currentRecord = await readFile(currentFile, 'utf8');
    assert.equal((await workflow.snapshot()).states['ui.first'].state, 'issue');
    await assert.rejects(workflow.action(await generation(root, workflow)), /先收集/);
    await decision(workflow, old.id, 'dismiss', { confirmed: true });
    assert.equal((await readJob(root, old.id)).status, 'failed');
    assert.equal((await readJob(root, old.id)).attempts[0].error, 'connection failed');
    assert.equal(await readFile(currentFile, 'utf8'), currentRecord);
    assert.equal((await readJob(root, newer.job)).status, 'candidate');
    const next = await workflow.action(await generation(root, workflow)); await workflow.idle();
    assert.equal((await readJob(root, next.job)).status, 'candidate');
});

test('SVG code generation: isolated delivery, original source archive and unsafe SVG rejection', async (t) => {
    const root = await fixture(t, 'codex', 'svg');
    const workflow = createAssetWorkflow(root, {
        run: (project, id, options) => runCodex(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory, prompt, args }) => {
                assert.match(prompt, /writing SVG code/);
                assert.ok(!prompt.includes('BUILT-IN TOOL'));
                assert.ok(args.includes('workspace-write'));
                await output(directory, true); return { code: 0 };
            }
        })
    });
    const result = await workflow.action(await generation(root, workflow)); await workflow.idle();
    assert.equal((await readJob(root, result.job)).provenance.provider, 'codex-svg');
    await decision(workflow, result.job);
    assert.equal(await readFile(path.join(root, 'art/approved/ui.first', result.job, 'source.svg'), 'utf8'), svg);
    validateSvg(Buffer.from(`<?xml version="1.0"?><!-- comment -->${svg}`));
    for (const unsafe of [
        svg.replace('<rect ', '<script '),
        svg.replace('<rect ', '<foreignObject '),
        svg.replace('fill="#63BDE6"', 'fill="url(https://example.com/image)"'),
        svg.replace('<rect ', '<image href="file:///secret" '),
        '<div>not svg</div>'
    ]) {
        assert.throws(() => validateSvg(Buffer.from(unsafe)), /SVG/);
    }
});

test('workbench: promoting a production candidate to master does not invalidate the new master itself', async (t) => {
    const root = await fixture(t, 'codex', 'svg');
    let count = 0;
    const workflow = createAssetWorkflow(root, {
        run: (project, id, options) => runCodex(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory }) => {
                await output(directory, true);
                await writeFile(path.join(directory, 'source.svg'), svg.replace('#63BDE6', ++count === 1 ? '#0000FF' : '#FF0000'), 'utf8');
                return { code: 0 };
            }
        })
    });
    const first = await workflow.action(await generation(root, workflow)); await workflow.idle();
    await decision(workflow, first.job, 'master');
    const second = await workflow.action(await generation(root, workflow, { stage: 'production', styleReference: 'master' })); await workflow.idle();
    await decision(workflow, second.job, 'master');
    const state = await workflow.snapshot();
    assert.equal(state.masters.interface.job, second.job);
    assert.equal(state.jobs.find((job) => job.id === second.job).stale, '');
    assert.equal(state.states['ui.first'].approved, second.job);
});

test('workbench HTTP: workflow serves UI, fixed PNG routes and source attachments', async (t) => {
    const root = await fixture(t);
    const workflow = createAssetWorkflow(root, { status: cliStatus, run: svgRunner });
    const middleware = createEditorMiddleware(root, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const page = await fetch(origin + '/dev/assets');
    assert.equal(page.status, 200);
    const client = await (await fetch(origin + '/dev/assets/editor.js')).text();
    assert.ok(!client.includes('组件模板'));
    const body = await generation(root, workflow);
    const submitted = await fetch(origin + '/dev/assets/api/workflow', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const result = await submitted.json();
    assert.equal(submitted.status, 200, JSON.stringify(result));
    await workflow.idle();
    const candidate = await readJob(root, result.job);
    assert.equal(candidate.status, 'candidate', candidate.error);
    const preview = await fetch(origin + `/dev/assets/image?job=${result.job}&edge=preview`);
    assert.equal(preview.status, 200, preview.status === 200 ? undefined : await preview.text());
    assert.equal(preview.headers.get('content-type'), 'image/png');
    assert.equal((await fetch(origin + `/dev/assets/image?job=${result.job}&edge=../../DESIGN.md`)).status, 400);
    assert.notEqual((await fetch(origin + '/dev/assets/image?job=../secret&edge=preview')).status, 200);
    const source = await fetch(origin + `/dev/assets/source?job=${result.job}`);
    assert.match(source.headers.get('content-disposition'), /attachment/);
    assert.match(source.headers.get('content-type'), /text\/plain/);
    assert.match(await source.text(), /<svg/);
});

test('workbench: antigravity route generation, interrupted collect, archive and HTTP status', async (t) => {
    const root = await fixture(t, 'antigravity', 'image');
    const agyOk = async () => ({ authenticated: true, version: 'agy 1.5.28', cli: { command: 'unused', prefix: [] } });
    const agyRunOutput = async (directory) => {
        const file = path.join(directory, 'cli-output.png');
        await writeFile(file, await sharp({ create: { width: 128, height: 128, channels: 4, background: '#63BDE6' } }).png().toBuffer());
        await writeFile(path.join(directory, 'cli-events.jsonl'), JSON.stringify({
            event: 'result',
            result: {
                conversation_id: 'conv-wf-1',
                status: 'SUCCESS',
                structured_output: { output_path: file, source_path: null, error: null },
                usage: { total_tokens: 100 }
            }
        }) + '\n', 'utf8');
    };
    let calls = 0;
    const workflow = createAssetWorkflow(root, {
        status: async () => ({
            authenticated: false,
            error: 'no codex',
            providers: {
                codex: { authenticated: false, error: 'no codex', cli: { command: 'secret-codex-path' } },
                antigravity: { authenticated: true, version: 'agy 1.5.28', cli: { command: 'secret-agy-path' } }
            }
        }),
        run: (project, id, options) => runAntigravity(project, id, {
            ...options,
            status: agyOk,
            execute: async ({ directory }) => {
                calls++;
                await agyRunOutput(directory);
                if (calls === 1) throw new Error('connection interrupted');
                return { code: 0 };
            }
        })
    });
    const first = await workflow.action(await generation(root, workflow));
    await workflow.idle();
    assert.equal((await readJob(root, first.job)).status, 'unknown');
    await decision(workflow, first.job, 'collect');
    assert.equal((await readJob(root, first.job)).status, 'candidate');
    await decision(workflow, first.job, 'approve');
    const approvedDir = path.join(root, 'art/approved/ui.first', first.job);
    assert.ok(await readFile(path.join(approvedDir, 'cli-prompt.txt'), 'utf8'));
    assert.ok(await readFile(path.join(approvedDir, 'cli-result.json'), 'utf8'));
    assert.ok(await readFile(path.join(approvedDir, 'cli-events.jsonl'), 'utf8'));

    const middleware = createEditorMiddleware(root, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const statusPayload = await (await fetch(origin + '/dev/assets/api/status')).json();
    assert.equal(statusPayload.providers.codex.authenticated, false);
    assert.equal(statusPayload.providers.antigravity.authenticated, true);
    assert.equal(statusPayload.providers.antigravity.version, 'agy 1.5.28');
    assert.equal(Object.hasOwn(statusPayload.providers.codex, 'cli'), false);
    assert.equal(Object.hasOwn(statusPayload.providers.antigravity, 'cli'), false);
    const editorClient = await (await fetch(origin + '/dev/assets/editor.js')).text();
    const workflowClient = await (await fetch(origin + '/dev/assets/workflow.js')).text();
    assert.ok(editorClient.includes('name="format"'));
    assert.ok(editorClient.includes('name="route"'));
    assert.ok(editorClient.indexOf('name="format"') < editorClient.indexOf('name="route"'));
    assert.ok(workflowClient.includes('文生图'));
    assert.ok(workflowClient.includes('生成 SVG'));
});

test('workbench: antigravity SVG generation writes source.svg and serves source attachment', async (t) => {
    const root = await fixture(t, 'antigravity', 'svg');
    const workflow = createAssetWorkflow(root, {
        run: (project, id, options) => runAntigravity(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory, prompt }) => {
                assert.match(prompt, /writing SVG code/);
                assert.ok(!prompt.includes('generate_image'));
                const file = path.join(directory, 'source.svg');
                await writeFile(file, svg, 'utf8');
                await writeFile(path.join(directory, 'cli-events.jsonl'), JSON.stringify({
                    event: 'result',
                    result: { conversation_id: 'agy-svg-1', status: 'SUCCESS', structured_output: { output_path: file, source_path: null, error: null } }
                }) + '\n', 'utf8');
                return { code: 0 };
            }
        })
    });
    const middleware = createEditorMiddleware(root, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const result = await workflow.action(await generation(root, workflow));
    await workflow.idle();
    const job = await readJob(root, result.job);
    assert.equal(job.provenance.provider, 'antigravity-svg');
    const source = await fetch(origin + `/dev/assets/source?job=${result.job}`);
    assert.equal(source.status, 200);
    assert.match(await source.text(), /<svg/);
});

test('workbench: custom CLI from options and project config file runs end-to-end and filters formats', async (t) => {
    const root = await fixture(t, 'image-only-cli', 'image');
    const fakeCli = path.join(root, 'fake-custom-cli.mjs');
    const pngBase64 = (await sharp({ create: { width: 128, height: 128, channels: 4, background: '#63BDE6' } }).png().toBuffer()).toString('base64');
    await writeFile(fakeCli, `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], Buffer.from('${pngBase64}', 'base64'));\n`, 'utf8');
    const configSource = `
        export default {
            defaultFormat: 'image',
            defaultRoute: 'image-only-cli',
            clis: [{
                id: 'image-only-cli',
                label: '自定义生图 CLI',
                formats: ['image'],
                executable: { command: ${JSON.stringify(process.execPath)}, prefix: [${JSON.stringify(fakeCli)}] },
                buildInvocation: ({ outputPath, job }) => ({ args: [outputPath], promptText: job.prompt })
            }]
        };
    `;
    await writeFile(path.join(root, 'art/asset-tool.config.mjs'), configSource, 'utf8');
    const editor = await readEditor(root);
    assert.ok(editor.config.clis.some((entry) => entry.id === 'image-only-cli' && entry.label === '自定义生图 CLI'));
    assert.equal(editor.config.defaultRoute, 'image-only-cli');

    const extraCli = createCliGenerator({
        id: 'extra-cli',
        label: '代码注入 CLI',
        formats: ['image'],
        executable: { command: process.execPath, prefix: [fakeCli] },
        buildInvocation: ({ outputPath, job }) => ({ args: [outputPath], promptText: job.prompt })
    });
    const workflow = createAssetWorkflow(root, { clis: [extraCli] });
    const middleware = createEditorMiddleware({ root, clis: [extraCli] }, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const editorState = await (await fetch(origin + '/dev/assets/api/editor')).json();
    assert.ok(editorState.config.clis.some((entry) => entry.id === 'extra-cli'));
    assert.deepEqual(editorState.config.supportedFormats, ['image', 'svg']);

    await assert.rejects(workflow.action(await generation(root, workflow, { format: 'svg', route: 'image-only-cli' })), /生成工具/);
    const created = await workflow.action(await generation(root, workflow, { format: 'image', route: 'image-only-cli' }));
    await workflow.idle();
    const job = await readJob(root, created.job);
    assert.equal(job.status, 'candidate', job.error);
    assert.equal(job.provenance.provider, 'image-only-cli-cli');
    await decision(workflow, created.job, 'save');
    assert.ok(await readFile(path.join(root, 'art/approved/ui.first', created.job, 'cli-prompt.txt'), 'utf8'));
});

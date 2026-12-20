import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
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
    release,
    runCodex,
    runAntigravity,
    createCliGenerator,
    validateSvg,
    renderReview,
    inspectImage,
    computeCropLayout,
    applyCropTransform,
    buildBriefDocument,
    renderBriefDocx,
    renderBriefPdf
} from '../src/assets/index.mjs';
import { computeDefaultZoomScale } from '../src/assets/workflow-client.mjs';

async function fixture(t, format = 'svg') {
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
        assets: ['ui.first', 'ui.second'].map((id) => ({ id, name: id, profile: 'ui', format, source: 'docs/art.md', heading: '测试', brief: '蓝色面板' }))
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
    const workflow = createAssetWorkflow(root, { detectLocal: false, defaultRoute: 'codex', run: svgRunner });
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
    const workflow = createAssetWorkflow(root, { detectLocal: false, defaultRoute: 'codex', run: svgRunner });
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
    const workflow = createAssetWorkflow(root, { detectLocal: false, defaultRoute: 'codex', run: svgRunner });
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
    const root = await fixture(t, 'image');
    let unlock, started;
    const gate = new Promise((resolve) => { unlock = resolve; });
    const entered = new Promise((resolve) => { started = resolve; });
    let calls = 0;
    const workflow = createAssetWorkflow(root, {
        detectLocal: false,
        defaultRoute: 'codex',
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
    const root = await fixture(t, 'image');
    let calls = 0;
    const workflow = createAssetWorkflow(root, {
        detectLocal: false,
        defaultRoute: 'codex',
        run: (project, id, options) => runCodex(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory }) => { calls++; await output(directory); throw new Error('connection interrupted'); }
        })
    });
    const request = await generation(root, workflow);
    const submitted = await workflow.action(request); await workflow.idle();
    const recovered = createAssetWorkflow(root, { detectLocal: false });
    await assert.rejects(recovered.action(await generation(root, recovered)), /先收集/);
    await decision(recovered, submitted.job, 'collect');
    assert.equal(calls, 1);
    assert.equal((await readJob(root, submitted.job)).status, 'candidate');
});

test('workbench: interrupted queue requires explicit resolution and technical failures cannot be approved', async (t) => {
    const root = await fixture(t);
    const workflow = createAssetWorkflow(root, { detectLocal: false, defaultRoute: 'codex', run: svgRunner });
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
    const workflow = createAssetWorkflow(root, { detectLocal: false, defaultRoute: 'codex', run: svgRunner });
    const old = await prepare(root, 'ui.first', { detectLocal: false, route: 'codex', variant: 'interrupted' });
    old.status = 'unknown'; old.attempts = [{ provider: 'codex-cli', error: 'connection failed' }];
    await saveJob(root, old);
    const newer = await workflow.action(await generation(root, workflow, { assetId: 'ui.second' }));
    await workflow.idle();
    const current = await prepare(root, 'ui.first', { detectLocal: false, route: 'codex', variant: 'later-success' });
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
    const root = await fixture(t, 'svg');
    const workflow = createAssetWorkflow(root, {
        detectLocal: false,
        defaultRoute: 'codex',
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
    const root = await fixture(t, 'svg');
    let count = 0;
    const workflow = createAssetWorkflow(root, {
        detectLocal: false,
        defaultRoute: 'codex',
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
    const workflow = createAssetWorkflow(root, { detectLocal: false, defaultRoute: 'codex', status: cliStatus, run: svgRunner });
    const middleware = createEditorMiddleware({ root, detectLocal: false }, workflow);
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
    const root = await fixture(t, 'image');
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
        detectLocal: false,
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
    const first = await workflow.action(await generation(root, workflow, { route: 'antigravity' }));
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
    const editorPage = await (await fetch(origin + '/dev/assets')).text();
    const editorClient = await (await fetch(origin + '/dev/assets/editor.js')).text();
    const workflowClient = await (await fetch(origin + '/dev/assets/workflow.js')).text();
    assert.equal(editorPage.includes('id="cli-pill"'), false);
    assert.ok(editorClient.includes('图像类型'));
    assert.ok(editorClient.includes('name="format"'));
    assert.ok(editorClient.includes('位图（文生图）'));
    assert.ok(editorClient.includes('矢量图（SVG）'));
    assert.equal(editorClient.includes('name="route"'), false);
    assert.equal(editorClient.includes('<details class="style-callout__details">'), false);
    assert.equal(editorClient.includes('<details class="inspector-section'), false);
    assert.ok(editorClient.includes('getAssetDraft'));
    assert.ok(workflowClient.includes('id="cli-pill"'));
    assert.ok(workflowClient.includes('id="copy-prompt"'));
    assert.ok(workflowClient.includes('复制提示词'));
    assert.ok(workflowClient.includes('data-copy-prompt'));
    assert.ok(workflowClient.includes('生成工具'));
    assert.ok(workflowClient.includes('name="route"'));
    assert.ok(workflowClient.includes('位图（文生图）'));
    assert.ok(workflowClient.includes('矢量图（SVG）'));
    assert.equal(workflowClient.includes('评审与任务记录'), false);
    assert.equal(workflowClient.includes('workflow-history'), false);
    assert.equal(workflowClient.includes('candidate-grid'), false);
    assert.ok(workflowClient.includes('candidate-list'));
    assert.ok(workflowClient.includes('candidate-item'));
    assert.ok(workflowClient.includes('需求快照'));
    assert.ok(workflowClient.includes('data-delete-job'));
    assert.ok(workflowClient.includes("action: 'delete'"));
});

test('workbench: antigravity SVG generation writes source.svg and serves source attachment', async (t) => {
    const root = await fixture(t, 'svg');
    const workflow = createAssetWorkflow(root, {
        detectLocal: false,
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
    const result = await workflow.action(await generation(root, workflow, { route: 'antigravity' }));
    await workflow.idle();
    const job = await readJob(root, result.job);
    assert.equal(job.provenance.provider, 'antigravity-svg');
    const source = await fetch(origin + `/dev/assets/source?job=${result.job}`);
    assert.equal(source.status, 200);
    assert.match(await source.text(), /<svg/);
});

test('workbench: custom CLI from options and project config file runs end-to-end and filters formats', async (t) => {
    const root = await fixture(t, 'image');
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
    // Omitting route uses defaultRoute ('image-only-cli') from art/asset-tool.config.mjs.
    const created = await workflow.action(await generation(root, workflow, { format: 'image' }));
    await workflow.idle();
    const job = await readJob(root, created.job);
    assert.equal(job.status, 'candidate', job.error);
    assert.equal(job.provenance.provider, 'image-only-cli-cli');
    await decision(workflow, created.job, 'save');
    assert.ok(await readFile(path.join(root, 'art/approved/ui.first', created.job, 'cli-prompt.txt'), 'utf8'));
});

test('workbench HTTP: /api/editor returns only locally detected CLIs', async (t) => {
    const root = await fixture(t, 'image');
    const middleware = createEditorMiddleware({
        root,
        detect: (cli) => cli.id === 'dreamina-canvas'
    });
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const state = await (await fetch(origin + '/dev/assets/api/editor')).json();
    assert.deepEqual(state.config.clis.map((entry) => entry.id), ['dreamina-canvas']);
    assert.equal(state.config.defaultRoute, 'dreamina-canvas');
});

test('workbench: deleting past candidates enforces confirmation, protects active/master/published versions and cleans approved archives', async (t) => {
    const root = await fixture(t, 'svg');
    const workflow = createAssetWorkflow(root, { detectLocal: false, defaultRoute: 'codex', run: svgRunner });
    const cand1 = await workflow.action(await generation(root, workflow)); await workflow.idle();
    const cand2 = await workflow.action(await generation(root, workflow, { stage: 'production' })); await workflow.idle();
    const cand3 = await workflow.action(await generation(root, workflow, { stage: 'production' })); await workflow.idle();
    const cand4 = await workflow.action(await generation(root, workflow)); await workflow.idle();

    await decision(workflow, cand2.job, 'save');
    await decision(workflow, cand3.job, 'save');
    await release(root, 'v1', [cand3.job], 'test-reviewer');
    await decision(workflow, cand4.job, 'save', { master: true });

    const snap = await workflow.snapshot();
    const byId = Object.fromEntries(snap.jobs.map((entry) => [entry.id, entry]));
    assert.equal(byId[cand1.job].deletable, true);
    assert.equal(byId[cand2.job].deletable, true);
    assert.equal(byId[cand3.job].isPublished, true);
    assert.equal(byId[cand3.job].deletable, false);
    assert.equal(byId[cand4.job].isMaster, true);
    assert.equal(byId[cand4.job].deletable, false);

    await assert.rejects(workflow.action({ action: 'delete', job: cand1.job, revision: byId[cand1.job].revision }), /确认删除/);
    await assert.rejects(workflow.action({ action: 'delete', job: cand1.job, revision: 'old', confirmed: true }), /状态已变化/);
    await assert.rejects(workflow.action({ action: 'delete', job: cand3.job, revision: byId[cand3.job].revision, confirmed: true }), /已发布/);
    await assert.rejects(workflow.action({ action: 'delete', job: cand4.job, revision: byId[cand4.job].revision, confirmed: true }), /风格参考/);

    await workflow.action({ action: 'delete', job: cand1.job, revision: byId[cand1.job].revision, confirmed: true });
    await workflow.action({ action: 'delete', job: cand2.job, revision: byId[cand2.job].revision, confirmed: true });

    await assert.rejects(access(jobDirectory(root, cand1.job)), { code: 'ENOENT' });
    await assert.rejects(access(jobDirectory(root, cand2.job)), { code: 'ENOENT' });
    await assert.rejects(access(path.join(root, 'art/approved/ui.first', cand2.job)), { code: 'ENOENT' });

    const after = await workflow.snapshot();
    assert.deepEqual(after.jobs.map((entry) => entry.id), [cand3.job, cand4.job]);
});

test('workbench HTTP: external candidate import converts raster to PNG, accepts SVG on svg assets, works with zero CLIs, and exposes UI cues', async (t) => {
    const rasterRoot = await fixture(t, 'image');
    const workflow = createAssetWorkflow(rasterRoot, { detect: () => false });
    const middleware = createEditorMiddleware({ root: rasterRoot, detect: () => false }, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;

    const clientJs = await (await fetch(origin + '/dev/assets/workflow.js')).text();
    assert.ok(clientJs.includes('导入外部候选'));
    assert.ok(clientJs.includes('外部导入'));
    assert.ok(clientJs.includes('自动复制一份当前资产的完整需求'));

    const editorData = await (await fetch(origin + '/dev/assets/api/editor')).json();
    assert.deepEqual(editorData.config.clis, []);

    const webpBytes = await sharp({ create: { width: 128, height: 128, channels: 4, background: '#63BDE6' } }).webp().toBuffer();
    const importRes = await fetch(origin + '/dev/assets/api/workflow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'import',
            assetId: 'ui.first',
            revision: editorData.revision,
            stage: 'production',
            filename: 'external-panel.webp',
            contentBase64: webpBytes.toString('base64')
        })
    });
    const imported = await importRes.json();
    assert.equal(importRes.status, 200, JSON.stringify(imported));
    assert.equal(imported.usedDefaultPrompt, true);
    const job = await readJob(rasterRoot, imported.job);
    assert.equal(job.status, 'candidate');
    assert.equal(job.spec.route, 'external');
    assert.equal(job.provenance.provider, 'external');
    assert.equal((await sharp(path.join(jobDirectory(rasterRoot, imported.job), 'output.png')).metadata()).format, 'png');

    const badSvgRes = await fetch(origin + '/dev/assets/api/workflow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'import',
            assetId: 'ui.first',
            revision: editorData.revision,
            filename: 'bad.svg',
            contentBase64: Buffer.from(svg, 'utf8').toString('base64')
        })
    });
    assert.equal(badSvgRes.status, 422);

    const svgRoot = await fixture(t, 'svg');
    const svgWorkflow = createAssetWorkflow(svgRoot, { detect: () => false });
    const svgMiddleware = createEditorMiddleware({ root: svgRoot, detect: () => false }, svgWorkflow);
    const svgServer = createServer((request, response) => svgMiddleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => svgServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { svgServer.close(resolve); svgServer.closeAllConnections(); }));
    const svgOrigin = `http://127.0.0.1:${svgServer.address().port}`;
    const svgEditor = await (await fetch(svgOrigin + '/dev/assets/api/editor')).json();

    const badPngRes = await fetch(svgOrigin + '/dev/assets/api/workflow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'import',
            assetId: 'ui.first',
            revision: svgEditor.revision,
            filename: 'wrong.webp',
            contentBase64: webpBytes.toString('base64')
        })
    });
    assert.equal(badPngRes.status, 422);

    const okSvgRes = await fetch(svgOrigin + '/dev/assets/api/workflow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'import',
            assetId: 'ui.first',
            revision: svgEditor.revision,
            prompt: '  Custom Flow SVG prompt  ',
            filename: 'vector.svg',
            contentBase64: Buffer.from(svg, 'utf8').toString('base64')
        })
    });
    const okSvg = await okSvgRes.json();
    assert.equal(okSvgRes.status, 200, JSON.stringify(okSvg));
    assert.equal(okSvg.usedDefaultPrompt, false);
    const svgSourceRes = await fetch(svgOrigin + `/dev/assets/source?job=${okSvg.job}`);
    assert.equal(svgSourceRes.status, 200);
    assert.match(await svgSourceRes.text(), /<svg/);
});

function parseZipEntries(zipBuffer) {
    assert.equal(zipBuffer.subarray(0, 4).toString('binary'), 'PK\x03\x04');
    let eocdOffset = -1;
    for (let i = zipBuffer.length - 22; i >= 0; i--) {
        if (zipBuffer.readUInt32LE(i) === 0x06054B50) {
            eocdOffset = i;
            break;
        }
    }
    assert.ok(eocdOffset >= 0, 'EOCD record missing');
    const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
    const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
    const files = new Map();
    let cursor = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
        assert.equal(zipBuffer.readUInt32LE(cursor), 0x02014B50);
        const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
        const nameLen = zipBuffer.readUInt16LE(cursor + 28);
        const extraLen = zipBuffer.readUInt16LE(cursor + 30);
        const commentLen = zipBuffer.readUInt16LE(cursor + 32);
        const localOffset = zipBuffer.readUInt32LE(cursor + 42);
        const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
        assert.equal(zipBuffer.readUInt32LE(localOffset), 0x04034B50);
        const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
        const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLen + localExtraLen;
        const compressedData = zipBuffer.subarray(dataStart, dataStart + compressedSize);
        files.set(name, zlib.inflateRawSync(compressedData));
        cursor += 46 + nameLen + extraLen + commentLen;
    }
    return files;
}

test('multi-reference generation: mixes current candidate, other-asset candidate, local upload, and master style reference, and enforces >=1 edit target for correction', async (t) => {
    const root = await fixture(t, 'image');
    const pngC = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#F8FDFF' } }).png().toBuffer();

    const workflow = createAssetWorkflow(root, {
        detectLocal: false,
        defaultRoute: 'codex',
        run: (project, id, options) => runCodex(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory }) => { await output(directory, false); return { code: 0 }; }
        })
    });

    const first = await workflow.action(await generation(root, workflow, { assetId: 'ui.first' }));
    await workflow.idle();
    await decision(workflow, first.job, 'master');

    const other = await workflow.action(await generation(root, workflow, { assetId: 'ui.second' }));
    await workflow.idle();

    await assert.rejects(
        workflow.action(await generation(root, workflow, {
            referenceImages: [],
            correction: '没有参考图不应允许提交修改要求'
        })),
        /需要选择参考原图/
    );

    await assert.rejects(
        workflow.action(await generation(root, workflow, {
            referenceImages: [{ kind: 'project', path: 'refs/board.png' }]
        })),
        /不支持的参考原图来源/
    );

    const multi = await workflow.action(await generation(root, workflow, {
        assetId: 'ui.first',
        stage: 'production',
        styleReference: 'master',
        correction: '合并构图并提亮高光',
        referenceImages: [
            { kind: 'candidate', jobId: first.job },
            { kind: 'candidate', jobId: other.job },
            { kind: 'upload', filename: 'local-sketch.png', contentBase64: pngC.toString('base64') }
        ]
    }));
    await workflow.idle();

    const job = await readJob(root, multi.job);
    assert.equal(job.status, 'candidate');
    assert.equal(job.spec.parent, first.job);
    assert.equal(job.spec.references.length, 4);
    assert.deepEqual(job.spec.references.map((r) => r.role), ['edit-target', 'edit-target', 'edit-target', 'style-reference']);
    assert.equal(job.spec.references[1].source.assetId, 'ui.second');
    assert.match(job.prompt, /参考图 1：要修改的原图/);
    assert.match(job.prompt, /参考图 2：要修改的原图/);
    assert.match(job.prompt, /参考图 3：要修改的原图/);
    assert.match(job.prompt, /参考图 4：仅作为风格与材质参考/);
    assert.match(job.prompt, /本次只修改：合并构图并提亮高光/);
    for (let i = 0; i < 4; i++) {
        await access(path.join(jobDirectory(root, multi.job), `reference-${i}.png`));
    }
});

test('brief export: renders valid DOCX and multi-page PDF with embedded other-asset candidate & upload references via API', async (t) => {
    const root = await fixture(t, 'image');
    const refPng1 = await sharp({ create: { width: 400, height: 320, channels: 4, background: '#63BDE6' } }).png().toBuffer();
    const refPng2 = await sharp({ create: { width: 420, height: 360, channels: 4, background: '#72D6B7' } }).png().toBuffer();

    const workflow = createAssetWorkflow(root, {
        detectLocal: false,
        defaultRoute: 'codex',
        run: (project, id, options) => runCodex(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory }) => { await output(directory, false); return { code: 0 }; }
        })
    });
    const firstCand = await workflow.action(await generation(root, workflow, { assetId: 'ui.first' }));
    await workflow.idle();
    const otherCand = await workflow.action(await generation(root, workflow, { assetId: 'ui.second' }));
    await workflow.idle();

    const docNoRefs = await buildBriefDocument(root, {
        asset: { id: 'ui.first', name: '测试 <面板> & "引号"', brief: '主面板描述\n第二行要求', format: 'svg' },
        stage: 'explore',
        referenceImages: [],
        selectedColors: [],
        correction: '不应出现在无参考图的导出中'
    }, { profileLabels: { ui: '界面面板' } });
    assert.equal(docNoRefs.correction, '');
    assert.equal(docNoRefs.references.length, 0);
    assert.deepEqual(docNoRefs.colors, {});

    const docxNoRefs = await renderBriefDocx(docNoRefs);
    const noRefZip = parseZipEntries(docxNoRefs);
    const noRefXml = noRefZip.get('word/document.xml').toString('utf8');
    assert.ok(noRefXml.includes('测试 &lt;面板&gt; &amp; &quot;引号&quot;'));
    assert.ok(noRefXml.includes('界面面板'));
    assert.equal(noRefXml.includes('界面面板 (ui)'), false);
    assert.equal(noRefXml.includes('项目配色参考'), false);
    assert.equal(noRefXml.includes('63BDE6'), false);
    assert.equal(noRefXml.includes('本次修改要求'), false);
    assert.equal(noRefXml.includes('不应出现在无参考图的导出中'), false);
    const pdfNoColors = await renderBriefPdf(docNoRefs);
    assert.ok(pdfNoColors.toString('latin1').startsWith('%PDF-1.4'));

    const docSelectedColor = await buildBriefDocument(root, {
        assetId: 'ui.first',
        selectedColors: ['border']
    }, { profileLabels: { ui: '界面面板' } });
    assert.deepEqual(docSelectedColor.colors, { border: '#315F6D' });
    const docxSelectedColorXml = parseZipEntries(await renderBriefDocx(docSelectedColor)).get('word/document.xml').toString('utf8');
    assert.ok(docxSelectedColorXml.includes('项目配色参考'));
    assert.ok(docxSelectedColorXml.includes('315F6D'));
    assert.equal(docxSelectedColorXml.includes('63BDE6'), false);

    const docWithRefs = await buildBriefDocument(root, {
        assetId: 'ui.first',
        stage: 'production',
        referenceImages: [
            { kind: 'candidate', jobId: firstCand.job },
            { kind: 'candidate', jobId: otherCand.job },
            { kind: 'upload', filename: 'hand-drawn.png', contentBase64: refPng1.toString('base64') },
            { kind: 'upload', filename: 'detail.png', contentBase64: refPng2.toString('base64') }
        ],
        correction: '将高光改成柔和青色'
    });
    assert.equal(docWithRefs.references.length, 4);
    assert.equal(docWithRefs.correction, '将高光改成柔和青色');
    assert.match(docWithRefs.references[1].label, /其他资产候选/);

    const docxBytes = await renderBriefDocx(docWithRefs);
    const zipFiles = parseZipEntries(docxBytes);
    assert.ok(zipFiles.has('[Content_Types].xml'));
    assert.ok(zipFiles.has('_rels/.rels'));
    assert.ok(zipFiles.has('word/styles.xml'));
    assert.ok(zipFiles.has('word/_rels/document.xml.rels'));
    assert.ok(zipFiles.has('word/document.xml'));
    assert.ok(zipFiles.has('word/media/image1.png'));
    assert.ok(zipFiles.has('word/media/image2.png'));
    assert.ok(zipFiles.has('word/media/image3.png'));
    assert.ok(zipFiles.has('word/media/image4.png'));
    const docXml = zipFiles.get('word/document.xml').toString('utf8');
    assert.match(docXml, /ui\.first/);
    assert.match(docXml, /63BDE6/);
    assert.match(docXml, /其他资产候选/);
    assert.match(docXml, /本次修改要求/);
    assert.match(docXml, /将高光改成柔和青色/);

    const pdfBytes = await renderBriefPdf(docWithRefs);
    const pdfText = pdfBytes.toString('latin1');
    assert.ok(pdfText.startsWith('%PDF-1.4'));
    assert.ok(pdfText.includes('/Type /Pages'));
    assert.ok(pdfText.includes('xref'));
    assert.ok(pdfText.includes('trailer'));
    assert.ok(pdfText.trimEnd().endsWith('%%EOF'));

    const middleware = createEditorMiddleware({ root, detectLocal: false }, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;

    assert.equal((await fetch(origin + '/dev/assets/api/project-images')).status, 404);

    const exportDocxRes = await fetch(origin + '/dev/assets/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            format: 'docx',
            assetId: 'ui.first',
            referenceImages: [{ kind: 'candidate', jobId: otherCand.job }],
            correction: '测试导出接口'
        })
    });
    assert.equal(exportDocxRes.status, 200);
    assert.match(exportDocxRes.headers.get('content-type'), /wordprocessingml\.document/);
    assert.match(exportDocxRes.headers.get('content-disposition'), /ui\.first-brief\.docx/);
    parseZipEntries(Buffer.from(await exportDocxRes.arrayBuffer()));

    const exportPdfRes = await fetch(origin + '/dev/assets/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            format: 'pdf',
            assetId: 'ui.first',
            referenceImages: [{ kind: 'candidate', jobId: otherCand.job }]
        })
    });
    assert.equal(exportPdfRes.status, 200);
    assert.equal(exportPdfRes.headers.get('content-type'), 'application/pdf');
    assert.match(exportPdfRes.headers.get('content-disposition'), /ui\.first-brief\.pdf/);
    assert.ok((await exportPdfRes.text()).startsWith('%PDF-1.4'));

    const badExportRes = await fetch(origin + '/dev/assets/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'txt', assetId: 'ui.first' })
    });
    assert.equal(badExportRes.status, 400);
});

test('two-step UI: exposes step tabs, multi-ref controls with other-asset candidates, conditional correction, adjacent tool button, export actions, and text-only copy', async (t) => {
    const root = await fixture(t, 'image');
    const workflow = createAssetWorkflow(root, { detectLocal: false });
    const middleware = createEditorMiddleware({ root, detectLocal: false }, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;

    const html = await (await fetch(origin + '/dev/assets')).text();
    const editorJs = await (await fetch(origin + '/dev/assets/editor.js')).text();
    const workflowJs = await (await fetch(origin + '/dev/assets/workflow.js')).text();

    assert.ok(html.includes('1. 需求配置'));
    assert.ok(html.includes('2. 预览与输出'));
    assert.ok(html.includes('data-inspector="step1"'));
    assert.ok(html.includes('data-inspector="step2"'));

    assert.ok(editorJs.includes('id="task-options-slot"'));
    assert.ok(editorJs.includes('id="go-step2"'));
    assert.ok(editorJs.includes('下一步：预览与输出'));
    assert.ok(editorJs.includes('onSpecDraftChange'));
    assert.ok(editorJs.includes('validateSpec'));

    assert.ok(workflowJs.includes('id="add-ref-candidate"'));
    assert.ok(workflowJs.includes('id="add-ref-other-asset"'));
    assert.ok(workflowJs.includes('其他资产候选'));
    assert.ok(workflowJs.includes('id="add-ref-local"'));
    assert.ok(workflowJs.includes('id="ref-local-input"'));
    assert.equal(workflowJs.includes('add-ref-project'), false);
    assert.equal(workflowJs.includes('/api/project-images'), false);
    assert.ok(workflowJs.includes("${hasRefs ? '' : 'disabled'}"));
    assert.ok(workflowJs.includes('tool-generate-row'));
    assert.ok(workflowJs.includes('id="run-generate"'));
    assert.ok(workflowJs.includes('id="staging-section"'));
    assert.ok(workflowJs.includes('添加候选'));
    assert.ok(workflowJs.includes('id="add-external-candidate"'));
    assert.ok(workflowJs.includes('id="staging-external-input"'));
    assert.ok(workflowJs.includes('id="commit-candidates"'));
    assert.ok(workflowJs.includes('staged: true'));
    assert.ok(workflowJs.includes("action: 'commit-candidates'"));
    assert.ok(workflowJs.includes("action: 'discard-staged'"));
    assert.equal(workflowJs.includes('import-dialog-form'), false);
    assert.ok(workflowJs.includes('id="export-docx"'));
    assert.ok(workflowJs.includes('id="export-pdf"'));
    assert.ok(workflowJs.includes('复制文本'));
    assert.ok(workflowJs.includes('buildTextOnlyPrompt'));

    const textOnlyMatch = workflowJs.match(/function buildTextOnlyPrompt[\s\S]*?\n    \}/);
    assert.ok(textOnlyMatch, 'buildTextOnlyPrompt function should exist');
    assert.equal(textOnlyMatch[0].includes('参考图'), false);
    assert.equal(textOnlyMatch[0].includes('本次只修改'), false);
    assert.equal(textOnlyMatch[0].includes('correction'), false);
    assert.equal(textOnlyMatch[0].includes('主色参考'), false);
    assert.ok(textOnlyMatch[0].includes('profileLabel'));
    assert.ok(textOnlyMatch[0].includes('selectedTokens'));

    assert.ok(workflowJs.includes('colorsExpanded: false'));
    assert.ok(workflowJs.includes('id="brief-colors-section"'));
    assert.ok(workflowJs.includes('id="toggle-colors-expand"'));
    assert.ok(workflowJs.includes('id="colors-all-on"'));
    assert.ok(workflowJs.includes('id="colors-all-off"'));
    assert.ok(workflowJs.includes('data-toggle-color='));
    assert.ok(workflowJs.includes('selectedColors: getSelectedColorTokens(draft, colors)'));
});

test('staged previews & mixed batch commit: stages multiple generated previews, discards one, atomically rejects bad batch, and commits mixed generated + external candidates', async (t) => {
    const root = await fixture(t, 'image');
    const workflow = createAssetWorkflow(root, {
        detectLocal: false,
        defaultRoute: 'codex',
        run: (project, id, options) => runCodex(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory }) => { await output(directory, false); return { code: 0 }; }
        })
    });

    const s1 = await workflow.action(await generation(root, workflow, { staged: true }));
    const s2 = await workflow.action(await generation(root, workflow, { staged: true }));
    const s3 = await workflow.action(await generation(root, workflow, { staged: true }));
    assert.equal(s1.staged, true);
    assert.equal(s2.staged, true);
    await workflow.idle();

    let snap = await workflow.snapshot();
    assert.equal(snap.jobs.length, 0);
    assert.equal(snap.stagedJobs.length, 3);
    assert.equal(snap.states['ui.first'].state, 'ready');
    assert.equal((await renderReview(root, { detectLocal: false })).includes(s1.job), false);

    const stagedMeta = snap.stagedJobs.find((entry) => entry.id === s1.job);
    await assert.rejects(
        workflow.action({ action: 'save', job: s1.job, revision: stagedMeta.revision }),
        /添加到候选列表/
    );

    const s3Meta = snap.stagedJobs.find((entry) => entry.id === s3.job);
    await workflow.action({ action: 'discard-staged', job: s3.job, revision: s3Meta.revision });
    await assert.rejects(access(jobDirectory(root, s3.job)), { code: 'ENOENT' });

    snap = await workflow.snapshot();
    assert.equal(snap.stagedJobs.length, 2);

    const webpBytes = await sharp({ create: { width: 128, height: 128, channels: 4, background: '#63BDE6' } }).webp().toBuffer();
    const pngBytes = await sharp({ create: { width: 128, height: 128, channels: 4, background: '#72D6B7' } }).png().toBuffer();
    const editor = await readEditor(root);

    // Atomic validation failure: invalid SVG in externalImports leaves s1 & s2 staged untouched.
    await assert.rejects(
        workflow.action({
            action: 'commit-candidates',
            assetId: 'ui.first',
            revision: editor.revision,
            format: 'image',
            stage: 'production',
            stagedJobIds: [s1.job, s2.job],
            externalImports: [{ filename: 'bad.svg', format: 'image', contentBase64: Buffer.from(svg, 'utf8').toString('base64') }]
        }),
        /SVG/
    );
    snap = await workflow.snapshot();
    assert.equal(snap.jobs.length, 0);
    assert.equal(snap.stagedJobs.length, 2);

    const middleware = createEditorMiddleware({ root, detectLocal: false }, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;

    const commitRes = await fetch(origin + '/dev/assets/api/workflow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'commit-candidates',
            assetId: 'ui.first',
            revision: editor.revision,
            format: 'image',
            stage: 'production',
            stagedJobIds: [s1.job, s2.job],
            externalImports: [
                { filename: 'ext-1.webp', format: 'image', prompt: 'Custom external prompt', contentBase64: webpBytes.toString('base64') },
                { filename: 'ext-2.png', format: 'image', prompt: '', contentBase64: pngBytes.toString('base64') }
            ]
        })
    });
    const committed = await commitRes.json();
    assert.equal(commitRes.status, 200, JSON.stringify(committed));
    assert.deepEqual(committed.promoted, [s1.job, s2.job]);
    assert.equal(committed.imported.length, 2);
    assert.equal(committed.jobs.length, 4);

    snap = await workflow.snapshot();
    assert.equal(snap.stagedJobs.length, 0);
    assert.equal(snap.jobs.length, 4);
    assert.equal(snap.states['ui.first'].state, 'review');

    const firstExt = await readJob(root, committed.imported[0]);
    const secondExt = await readJob(root, committed.imported[1]);
    assert.equal(firstExt.prompt, 'Custom external prompt');
    assert.equal(firstExt.provenance.promptSource, 'custom');
    assert.equal(secondExt.provenance.promptSource, 'requirement');
});

test('external candidate crop & zoom: handles transparent pad/crop, opaque full-bleed clamping, no upscaling for low-res, and preserves raw.bin', async (t) => {
    const wideOpaque = await sharp({ create: { width: 400, height: 200, channels: 4, background: { r: 99, g: 189, b: 230, alpha: 1 } } }).png().toBuffer();
    const tinyOpaque = await sharp({ create: { width: 60, height: 30, channels: 4, background: { r: 99, g: 189, b: 230, alpha: 1 } } }).png().toBuffer();

    // 1. Transparent: default contain pads top & bottom transparently to 1:1
    const transContain = await applyCropTransform(wideOpaque, { canvas: [1024, 1024], background: 'transparent' }, { scale: 1, offsetX: 0, offsetY: 0 });
    assert.equal(transContain.width, 400);
    assert.equal(transContain.height, 400);
    const transReport = await inspectImage(transContain.bytes, { canvas: [1024, 1024], exports: [32, 64], background: 'transparent' });
    assert.deepEqual(transReport.errors, []);
    assert.ok(transReport.transparent > 0);

    // 2. Transparent: cover preset produces 200x200 full-bleed
    const transCover = await applyCropTransform(wideOpaque, { canvas: [1024, 1024], background: 'transparent' }, { scale: 2, offsetX: 0, offsetY: 0 });
    assert.equal(transCover.width, 200);
    assert.equal(transCover.height, 200);

    // 3. Transparent: custom zoom & offset works cleanly
    const transCustom = await applyCropTransform(wideOpaque, { canvas: [1024, 1024], background: 'transparent' }, { scale: 0.7, offsetX: 0.1, offsetY: -0.05 });
    assert.equal(transCustom.width, transCustom.height);
    assert.ok(Math.abs(transCustom.crop.scale - 0.7) < 0.001);

    // 4. Opaque: invalid low zoom & out-of-bounds pan are strictly clamped to full-bleed opaque
    const opaqueClamped = await applyCropTransform(wideOpaque, { canvas: [1024, 1024], background: 'opaque' }, { scale: 0.5, offsetX: 5, offsetY: -5 });
    assert.equal(opaqueClamped.width, 200);
    assert.equal(opaqueClamped.height, 200);
    assert.equal(opaqueClamped.crop.scale, 2);
    const opaqueReport = await inspectImage(opaqueClamped.bytes, { canvas: [1024, 1024], exports: [32, 64], background: 'opaque' });
    assert.deepEqual(opaqueReport.errors, []);
    assert.equal(opaqueReport.transparent, 0);

    // 5. Low-resolution source: never upscaled to fake passing maxExport
    const lowLayout = computeCropLayout({ srcWidth: 60, srcHeight: 30, canvas: [128, 128], background: 'opaque', crop: { scale: 2, offsetX: 0, offsetY: 0 } });
    assert.equal(lowLayout.outWidth, 30);
    assert.equal(lowLayout.outHeight, 30);
    const lowRes = await applyCropTransform(tinyOpaque, { canvas: [128, 128], background: 'opaque' }, { scale: 2, offsetX: 0, offsetY: 0 });
    const lowReport = await inspectImage(lowRes.bytes, { canvas: [128, 128], exports: [32, 96], background: 'opaque' });
    assert.ok(lowReport.errors.some((msg) => msg.includes('源图小于最大交付尺寸')));

    // 6. End-to-end HTTP commit-candidates on opaque and transparent assets + raw.bin preservation + UI checks
    const root = await fixture(t, 'image');
    const catalogPath = path.join(root, 'art/catalog.json');
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
    catalog.profiles.icon = { style: 'icons', canvas: [128, 128], exports: [32, 64], background: 'transparent', prompt: '透明图标' };
    catalog.assets.push({ id: 'icon.badge', name: '徽章', profile: 'icon', format: 'image', source: 'docs/art.md', heading: '测试', brief: '蓝色徽章' });
    await saveJson(catalogPath, catalog);

    const workflow = createAssetWorkflow(root, { detectLocal: false });
    const middleware = createEditorMiddleware({ root, detectLocal: false }, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const editor = await readEditor(root);

    // Invalid crop param rejected with 400
    const badCropRes = await fetch(origin + '/dev/assets/api/workflow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'commit-candidates',
            assetId: 'ui.first',
            revision: editor.revision,
            externalImports: [{ filename: 'wide.png', format: 'image', crop: { scale: 'bad' }, contentBase64: wideOpaque.toString('base64') }]
        })
    });
    assert.equal(badCropRes.status, 400);

    // Opaque asset with explicit crop
    const opaqueCommit = await (await fetch(origin + '/dev/assets/api/workflow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'commit-candidates',
            assetId: 'ui.first',
            revision: editor.revision,
            externalImports: [{
                filename: 'wide-opaque.png',
                format: 'image',
                crop: { scale: 2.2, offsetX: 0.04, offsetY: 0 },
                contentBase64: wideOpaque.toString('base64')
            }]
        })
    })).json();
    const opaqueJob = await readJob(root, opaqueCommit.imported[0]);
    assert.deepEqual(opaqueJob.report.errors, []);
    assert.equal(opaqueJob.report.width, opaqueJob.report.height);
    assert.ok(opaqueJob.provenance.crop);
    const rawMeta = await sharp(path.join(jobDirectory(root, opaqueJob.id), 'raw.bin')).metadata();
    assert.equal(rawMeta.width, 400);
    assert.equal(rawMeta.height, 200);

    // Transparent asset without explicit crop still auto-fits via default transparent contain
    const transCommit = await (await fetch(origin + '/dev/assets/api/workflow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'commit-candidates',
            assetId: 'icon.badge',
            revision: editor.revision,
            externalImports: [{
                filename: 'wide-icon.png',
                format: 'image',
                contentBase64: wideOpaque.toString('base64')
            }]
        })
    })).json();
    const transJob = await readJob(root, transCommit.imported[0]);
    assert.deepEqual(transJob.report.errors, []);
    assert.equal(transJob.report.width, 128);
    assert.equal(transJob.report.height, 128);
    assert.ok(transJob.report.transparent > 0);

    // UI markers for avatar-style crop editor
    const workflowJs = await (await fetch(origin + '/dev/assets/workflow.js')).text();
    assert.ok(workflowJs.includes('openCropEditorDialog'));
    assert.ok(workflowJs.includes('id="crop-preset-contain"'));
    assert.ok(workflowJs.includes('id="crop-preset-cover"'));
    assert.ok(workflowJs.includes('id="crop-zoom-slider"'));
    assert.ok(workflowJs.includes('data-edit-crop'));
    assert.ok(workflowJs.includes('分辨率不足'));
});

test('workbench preview split, zoom modal, candidate row radio placement, and original image route', async (t) => {
    // 1. Default zoom scale formula: min(image 100%, container 100%)
    assert.ok(Math.abs(computeDefaultZoomScale(1024, 1024, 800, 600) - 600 / 1024) < 1e-6);
    assert.ok(Math.abs(computeDefaultZoomScale(2000, 500, 800, 600) - 0.4) < 1e-6);
    assert.equal(computeDefaultZoomScale(128, 128, 800, 600), 1);
    assert.equal(computeDefaultZoomScale(0, 128, 800, 600), 1);
    assert.equal(computeDefaultZoomScale(128, 128, 0, 600), 1);

    // 2. Full-resolution original image route vs 256px preview route
    const root = await fixture(t, 'image');
    const catalogPath = path.join(root, 'art/catalog.json');
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
    catalog.profiles.ui.canvas = [512, 512];
    await saveJson(catalogPath, catalog);

    const png512 = await sharp({ create: { width: 512, height: 512, channels: 4, background: '#63BDE6' } }).png().toBuffer();
    const workflow = createAssetWorkflow(root, {
        detectLocal: false,
        defaultRoute: 'codex',
        run: (project, id, options) => runCodex(project, id, {
            ...options,
            status: cliStatus,
            execute: async ({ directory }) => {
                const file = path.join(directory, 'cli-output.png');
                await writeFile(file, png512);
                await saveJson(path.join(directory, 'cli-result.json'), { output_path: file, source_path: null, error: null });
                await writeFile(path.join(directory, 'cli-events.jsonl'), '{"type":"turn.completed"}\n', 'utf8');
                return { code: 0 };
            }
        })
    });
    const created = await workflow.action(await generation(root, workflow));
    await workflow.idle();

    const snap = await workflow.snapshot();
    assert.equal(snap.jobs[0].original, `/dev/assets/image?job=${encodeURIComponent(created.job)}&edge=original`);

    const middleware = createEditorMiddleware({ root, detectLocal: false }, workflow);
    const server = createServer((request, response) => middleware(request, response, () => { response.statusCode = 404; response.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;

    const previewRes = await fetch(origin + `/dev/assets/image?job=${encodeURIComponent(created.job)}&edge=preview`);
    assert.equal(previewRes.status, 200);
    const previewMeta = await sharp(Buffer.from(await previewRes.arrayBuffer())).metadata();
    assert.equal(previewMeta.width, 256);
    assert.equal(previewMeta.height, 256);

    const originalRes = await fetch(origin + `/dev/assets/image?job=${encodeURIComponent(created.job)}&edge=original`);
    assert.equal(originalRes.status, 200);
    const originalMeta = await sharp(Buffer.from(await originalRes.arrayBuffer())).metadata();
    assert.equal(originalMeta.width, 512);
    assert.equal(originalMeta.height, 512);

    // 3. Served workflow.js and style.css structure checks
    const workflowJs = await (await fetch(origin + '/dev/assets/workflow.js')).text();
    assert.ok(workflowJs.includes('stage-preview-split'));
    assert.ok(workflowJs.includes('compareBackdrops'));
    assert.ok(workflowJs.includes("backdrop: 'game'"));
    assert.ok(workflowJs.includes('openImageZoomDialog'));
    assert.ok(workflowJs.includes('image-zoom-dialog'));
    assert.ok(workflowJs.includes('data-zoom-job'));
    assert.ok(workflowJs.includes('candidate-item__selector'));
    assert.ok(workflowJs.includes('candidate-item__thumb--zoomable'));
    assert.ok(workflowJs.includes('id="stage-prev"'));
    assert.ok(workflowJs.includes('id="stage-next"'));
    assert.ok(workflowJs.includes('id="zoom-prev"'));
    assert.ok(workflowJs.includes('id="zoom-next"'));
    assert.ok(workflowJs.includes('id="zoom-index"'));
    assert.ok(workflowJs.includes('ArrowLeft'));
    assert.ok(workflowJs.includes('ArrowRight'));
    assert.equal(workflowJs.includes('toggle-sizes'), false);
    assert.equal(workflowJs.includes('sizes-strip'), false);
    assert.equal(workflowJs.includes('1:1 尺寸'), false);

    const styleCss = await (await fetch(origin + '/__game-dev-tool/style.css')).text();
    const radioBlockMatch = styleCss.match(/\.candidate-item__radio\s*\{[^}]*\}/);
    assert.ok(radioBlockMatch, '.candidate-item__radio rule should exist');
    assert.equal(radioBlockMatch[0].includes('position: absolute'), false);
    assert.ok(styleCss.includes('.image-zoom-dialog[open]'));
    assert.ok(styleCss.includes('.image-zoom-stage'));
    assert.ok(styleCss.includes('.image-zoom-nav'));
    assert.ok(styleCss.includes('.stage-nav'));
});

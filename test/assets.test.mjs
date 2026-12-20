import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
    readProject,
    buildAssetPrompt,
    prepare,
    importCandidate,
    importExternalCandidate,
    validateExternalImport,
    decide,
    release,
    activateRelease,
    readJson,
    saveJson,
    readJob,
    jobDirectory,
    digest,
    checkCurrent,
    withLock,
    inspectImage,
    compositeEdit,
    submitComfy,
    collectComfy,
    runCodex,
    collectCodex,
    runAntigravity,
    collectAntigravity,
    selectDreaminaRatio,
    runDreamina,
    collectDreamina,
    createCliGenerator,
    resolveCliRegistry,
    runCli,
    runBatch,
    executeCodex,
    executeAntigravity,
    renderReview
} from '../src/assets/index.mjs';

async function fixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'game-dev-tool-assets-'));
    t.after(async () => {
        const resolved = path.resolve(root);
        assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
        assert.ok(path.basename(resolved).startsWith('game-dev-tool-assets-'));
        await rm(resolved, { recursive: true, force: true });
    });
    await mkdir(path.join(root, 'art'));
    await writeFile(path.join(root, 'DESIGN.md'), '---\ncolors:\n  primary: "#63BDE6"\n  secondary: "#72D6B7"\n  surface: "#F8FDFF"\n---\n', 'utf8');
    await writeFile(path.join(root, 'moves.md'), '## 拥抱\n费用：2\n', 'utf8');
    await saveJson(path.join(root, 'art/catalog.json'), {
        version: 1,
        profiles: {
            skill: { style: 'skills', canvas: [1024, 1024], exports: [32, 64], background: 'opaque', prompt: '彩色铅笔，动作清楚。' }
        },
        assets: ['move.1.art', 'move.2.art'].map((id) => ({ id, name: '拥抱', profile: 'skill', format: 'image', source: 'moves.md', heading: '拥抱', brief: '两个伙伴拥抱。' }))
    });
    return root;
}
const picture = (color = '#63BDE6') => sharp({ create: { width: 128, height: 128, channels: 4, background: color } }).png().toBuffer();
const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'x-request-id': 'test-request' } });
const prep = (root, id, options = {}) => prepare(root, id, { detectLocal: false, ...options });
async function approved(t, root, id = 'move.1.art', options = {}) {
    const job = await prep(root, id, options);
    await importCandidate(root, job.id, await picture());
    return decide(root, job.id, { reviewer: 'test-reviewer', master: options.stage !== 'production' });
}

test('asset catalog: YAML values, unique IDs and source headings are validated', async (t) => {
    const root = await fixture(t);
    const project = await readProject(root);
    assert.equal(project.colors.primary, '#63BDE6');
    await writeFile(path.join(root, 'DESIGN.md'), '---\ncolors:\n  primary: "#FFFFFF"\n  primary: "#000000"\n---\n', 'utf8');
    await assert.rejects(readProject(root), /unique/i);
});

test('asset jobs: identical recipe reuses work; numerical doc edits do not regenerate art', async (t) => {
    const root = await fixture(t);
    const catalog = await readJson(path.join(root, 'art/catalog.json'));
    catalog.assets[0].needsBrief = true;
    await saveJson(path.join(root, 'art/catalog.json'), catalog);
    const first = await prep(root, 'move.1.art');
    await checkCurrent(root, first);
    await writeFile(path.join(root, 'moves.md'), '## 拥抱\n费用：3\n', 'utf8');
    assert.equal((await prep(root, 'move.1.art')).id, first.id);
    assert.notEqual((await prep(root, 'move.1.art', { variant: '2' })).id, first.id);
    await assert.rejects(prep(root, '../x'), /未知/);
    assert.throws(() => readJob(root, '../../x'), /无效/);
    catalog.assets[0].brief = ' ';
    await saveJson(path.join(root, 'art/catalog.json'), catalog);
    await assert.rejects(prep(root, 'move.1.art'), /画面描述/);
});

test('asset style references: optional for production, only explicitly referenced jobs follow master changes', async (t) => {
    const root = await fixture(t);
    const independent = await prep(root, 'move.1.art', { stage: 'production' });
    assert.deepEqual(independent.spec.references, []);
    await importCandidate(root, independent.id, await picture());
    await decide(root, independent.id, { reviewer: 'test' });
    await release(root, 'without-reference', [independent.id], 'test');
    await assert.rejects(prep(root, 'move.1.art', { stage: 'production', styleReference: 'master' }), /参考/);
    const master = await approved(t, root);
    const job = await prep(root, 'move.2.art', { stage: 'production', styleReference: 'master' });
    assert.equal(job.spec.references[0].sha256, master.sha256);
    const withoutReference = await prep(root, 'move.2.art', { stage: 'production' });
    assert.deepEqual(withoutReference.spec.references, []);
    assert.notEqual(withoutReference.id, job.id);
    const newMaster = await prep(root, 'move.1.art', { variant: '2' });
    await importCandidate(root, newMaster.id, await picture('#FF0000'));
    await decide(root, newMaster.id, { reviewer: 'test-reviewer', master: true });
    await assert.rejects(checkCurrent(root, job), /母版/);
    await checkCurrent(root, independent);
    await checkCurrent(root, withoutReference);
});

test('asset checks: reject fake transparency, partial opaque backgrounds and empty images', async () => {
    const spec = { canvas: [128, 128], exports: [64], background: 'transparent' };
    assert.match((await inspectImage(await picture(), spec)).errors.join(), /透明/);
    assert.match((await inspectImage(await picture('#00000000'), spec)).errors.join(), /完全透明/);
    assert.match((await inspectImage(await picture('#63BDE680'), { ...spec, background: 'opaque' })).errors.join(), /完整背景/);
});

test('asset repair: mask preserves original pixels and feathers in premultiplied alpha', async () => {
    const png = (data) => sharp(Buffer.from(data), { raw: { width: 3, height: 1, channels: 4 } }).png().toBuffer();
    const original = [10, 20, 30, 0, 200, 0, 0, 128, 1, 2, 3, 255];
    const edit = [99, 88, 77, 255, 0, 100, 0, 255, 44, 55, 66, 128];
    const mask = [0, 0, 0, 255, 0, 0, 0, 128, 0, 0, 0, 0];
    const output = await sharp(await compositeEdit(await png(original), await png(edit), await png(mask))).raw().toBuffer();
    assert.deepEqual([...output.subarray(0, 4)], original.slice(0, 4));
    assert.deepEqual([...output.subarray(8, 12)], edit.slice(8, 12));
    assert.deepEqual([...output.subarray(4, 8)], [67, 66, 0, 191]);
});

test('asset approvals: actual provenance and stale recipe checks', async (t) => {
    const root = await fixture(t);
    const job = await prep(root, 'move.1.art');
    const candidate = await importCandidate(root, job.id, await picture(), { provider: 'krita', model: null });
    assert.equal(candidate.provenance.model, null);
    const catalog = await readJson(path.join(root, 'art/catalog.json'));
    catalog.assets[0].brief = '改变构图';
    await saveJson(path.join(root, 'art/catalog.json'), catalog);
    await assert.rejects(decide(root, job.id), /过期/);
});

test('asset releases: approval gates publishing without game-integration metadata; rollback checks integrity', async (t) => {
    const root = await fixture(t);
    const master = await approved(t, root);
    await assert.rejects(release(root, 'bad', [master.id], 'test'), /production/);
    const pending = await prep(root, 'move.1.art', { stage: 'production' });
    await assert.rejects(release(root, 'unapproved', [pending.id], 'test'), /已审核/);
    const first = await approved(t, root, 'move.1.art', { stage: 'production' });
    assert.equal(Object.hasOwn(first, 'maturity'), false);
    const catalog = await readJson(path.join(root, 'art/catalog.json'));
    catalog.assets[0].maturity = 'design';
    await saveJson(path.join(root, 'art/catalog.json'), catalog);
    await release(root, 'v1', [first.id], 'test');
    const second = await approved(t, root, 'move.2.art', { stage: 'production' });
    const v2 = await release(root, 'v2', [second.id], 'test');
    assert.deepEqual(Object.keys(v2.assets), ['move.1.art', 'move.2.art']);
    assert.match(v2.assets['move.1.art'].files[32], /\/v1\//);
    await activateRelease(root, 'v1');
    assert.equal((await readJson(path.join(root, 'public/assets/manifest.json'))).version, 'v1');
    await unlink(path.join(root, 'public' + v2.assets['move.2.art'].files[32]));
    await assert.rejects(activateRelease(root, 'v2'), { code: 'ENOENT' });
    assert.equal((await readJson(path.join(root, 'public/assets/manifest.json'))).version, 'v1');
});

test('ComfyUI adapter: API workflow submission, pending history and single output collection', async (t) => {
    const root = await fixture(t);
    const job = await prep(root, 'move.1.art');
    const workflow = path.join(root, 'workflow.json');
    await saveJson(workflow, { 1: { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } }, 2: { class_type: 'SaveImage', inputs: {} } });
    await submitComfy(root, job.id, workflow, {
        subfolder: 'test-project',
        fetchImpl: async (url, request) => {
            assert.match(url, /\/prompt$/);
            assert.equal(JSON.parse(request.body).prompt[1].inputs.text, job.prompt);
            return jsonResponse({ prompt_id: 'p1' });
        }
    });
    assert.equal((await collectComfy(root, job.id, { fetchImpl: async () => jsonResponse({}) })).status, 'running');
    const result = await collectComfy(root, job.id, {
        fetchImpl: async (url) => url.includes('/history/')
            ? jsonResponse({ p1: { status: { completed: true }, outputs: { 2: { images: [{ filename: 'output.png', type: 'output' }] } } } })
            : new Response(await picture())
    });
    assert.equal(result.provenance.provider, 'comfyui');
    assert.equal(result.provenance.model, null);
});

test('asset review: prompts are escaped, candidate images are embedded, configurable labels and links', async (t) => {
    const root = await fixture(t);
    const catalog = await readJson(path.join(root, 'art/catalog.json'));
    catalog.assets[0].brief = '<script>alert("bad")</script>';
    await saveJson(path.join(root, 'art/catalog.json'), catalog);
    const job = await prep(root, 'move.1.art');
    await importCandidate(root, job.id, await picture());
    const html = await renderReview(root, { projectName: 'SampleGame', profileLabels: { skill: '技能插图' } });
    assert.ok(html.includes('SampleGame · 资产评审'));
    assert.ok(html.includes('技能插图'));
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(!html.includes('<script>alert'));
    assert.ok(html.includes('data:image/png;base64,'));
    assert.ok(html.includes('长边 32px · 1:1'));
    assert.ok(!html.includes('href="/dev/assets/edit'));
    assert.ok((await renderReview(root, { editable: true })).includes('href="/dev/assets/edit?asset=move.1.art"'));
});

test('asset workspace: a competing writer cannot enter a locked workspace', async (t) => {
    const root = await fixture(t);
    await withLock(root, async () => { await assert.rejects(withLock(root, async () => {}), /已有资产操作/); });
    await withLock(root, async () => {});
});

const cliStatus = async () => ({ authenticated: true, version: 'codex-cli test', cli: { command: 'unused', prefix: [] } });
async function cliOutput(directory, options = {}) {
    const file = path.join(directory, 'cli-output.png');
    await writeFile(file, options.bytes ?? await picture());
    await saveJson(path.join(directory, 'cli-result.json'), { output_path: options.output ?? file, source_path: null, error: null });
    await writeFile(path.join(directory, 'cli-events.jsonl'), JSON.stringify({ type: 'thread.started', thread_id: 'test-thread' }) + '\n'
        + JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 123 } }) + '\n', 'utf8');
}

test('Codex adapter: native CLI contract, exact output collection and truthful model provenance', async (t) => {
    const root = await fixture(t);
    const job = await prep(root, 'move.1.art', { route: 'codex' });
    let calls = 0;
    const options = {
        status: cliStatus,
        execute: async ({ directory, args, prompt }) => {
            calls++;
            assert.equal(args[0], 'exec');
            assert.ok(args.includes('--json'));
            assert.ok(args.includes('workspace-write'));
            assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
            assert.ok(prompt.includes('BUILT-IN TOOL'));
            assert.ok(prompt.includes(job.spec.brief));
            await cliOutput(directory);
            return { code: 0, timedOut: false };
        }
    };
    const result = await runCodex(root, job.id, options);
    assert.equal(result.provenance.provider, 'codex-cli');
    assert.equal(result.provenance.model, null);
    assert.equal(result.provenance.usage.input_tokens, 123);
    await assert.rejects(runCodex(root, job.id, options), /尚未提交/);
    assert.equal(calls, 1);
});

test('Codex adapter: login failure does not consume a job, uncertain runs are never resubmitted', async (t) => {
    const root = await fixture(t);
    const job = await prep(root, 'move.1.art', { route: 'codex' });
    await assert.rejects(runCodex(root, job.id, { status: async () => ({ authenticated: false }) }), /ChatGPT 登录/);
    assert.equal((await readJob(root, job.id)).status, 'prepared');
    let calls = 0;
    const options = { status: cliStatus, execute: async () => { calls++; throw new Error('process disconnected'); } };
    await assert.rejects(runCodex(root, job.id, options), /disconnected/);
    assert.equal((await readJob(root, job.id)).status, 'unknown');
    await assert.rejects(runCodex(root, job.id, options), /尚未提交/);
    await cliOutput(jobDirectory(root, job.id));
    assert.equal((await collectCodex(root, job.id)).status, 'candidate');
    assert.equal(calls, 1);
});

test('Codex adapter: output outside the contracted task path is rejected', async (t) => {
    const root = await fixture(t);
    const job = await prep(root, 'move.1.art', { route: 'codex' });
    await assert.rejects(runCodex(root, job.id, {
        status: cliStatus,
        execute: async ({ directory }) => {
            await cliOutput(directory, { output: path.join(root, 'unrelated.png') });
            return { code: 0 };
        }
    }), /文件路径/);
    assert.equal((await readJob(root, job.id)).status, 'unknown');
});

test('Codex edits: reference order, mask attachment and protected pixels survive collection', async (t) => {
    const root = await fixture(t);
    const parent = await approved(t, root);
    const maskFile = path.join(root, 'mask.png');
    await writeFile(maskFile, await picture());
    const job = await prep(root, 'move.1.art', { route: 'codex', stage: 'production', styleReference: 'master', edit: parent.id, mask: maskFile });
    const result = await runCodex(root, job.id, {
        status: cliStatus,
        execute: async ({ directory, args }) => {
            const images = args.flatMap((arg, index) => arg === '--image' ? [args[index + 1]] : []);
            assert.deepEqual(images.map((file) => path.basename(file)), ['reference-0.png', 'reference-1.png', 'mask.png']);
            assert.equal(digest(await readFile(images[0])), parent.sha256);
            await cliOutput(directory, { bytes: await picture('#FF0000') });
            return { code: 0 };
        }
    });
    assert.equal(result.sha256, parent.sha256);
});

test('Codex batches: enforce cap before work, skip existing outputs and stop on first failure', async (t) => {
    const root = await fixture(t);
    const first = await prep(root, 'move.1.art');
    const second = await prep(root, 'move.2.art');
    let calls = 0;
    const run = async () => { calls++; throw new Error('stop'); };
    await assert.rejects(runBatch(root, [first.id, second.id], 1, { run, detectLocal: false }), /上限/);
    assert.equal(calls, 0);
    await assert.rejects(runBatch(root, [first.id, second.id], 2, { run, detectLocal: false }), /stop/);
    assert.equal(calls, 1);
    await importCandidate(root, first.id, await picture());
    await runBatch(root, [first.id], 1, { run, detectLocal: false });
    assert.equal(calls, 1);
});

test('Codex process: UTF-8 prompt travels on stdin and output streams finish before return', async (t) => {
    const root = await fixture(t);
    const script = path.join(root, 'fake-cli.mjs');
    await writeFile(script, "let input='';process.stdin.setEncoding('utf8');for await(const part of process.stdin)input+=part;process.stdout.write(JSON.stringify({input}));process.stderr.write('diagnostic');", 'utf8');
    const prompt = '彩铅图；literal $() `quotes` " & | < >';
    const result = await executeCodex({ cli: { command: process.execPath, prefix: [script] }, directory: root, args: [], prompt, timeoutMs: 5000 });
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(await readFile(path.join(root, 'cli-events.jsonl'), 'utf8')).input, prompt);
    assert.equal(await readFile(path.join(root, 'cli-stderr.log'), 'utf8'), 'diagnostic');
});

const agyStatus = async () => ({ authenticated: true, version: 'agy 1.5.28', cli: { command: 'unused', prefix: [] } });
async function agyOutput(directory, options = {}) {
    const file = path.join(directory, 'cli-output.png');
    await writeFile(file, options.bytes ?? await picture());
    const structured = { output_path: options.output ?? file, source_path: null, error: null };
    await writeFile(path.join(directory, 'cli-events.jsonl'),
        JSON.stringify({ event: 'init', conversation_id: 'agy-conv-1' }) + '\n'
        + JSON.stringify({
            event: 'result',
            result: {
                conversation_id: 'agy-conv-1',
                status: 'SUCCESS',
                response: JSON.stringify(structured),
                structured_output: structured,
                usage: { input_tokens: 200, output_tokens: 45, total_tokens: 245 }
            }
        }) + '\n', 'utf8');
}

test('Antigravity adapter: CLI contract, exact output collection and truthful model provenance', async (t) => {
    const root = await fixture(t);
    const job = await prep(root, 'move.1.art', { route: 'antigravity' });
    let calls = 0;
    const options = {
        status: agyStatus,
        execute: async ({ directory, args, prompt }) => {
            calls++;
            assert.ok(args.includes('--output-format'));
            assert.ok(args.includes('stream-json'));
            assert.ok(args.includes('--json-schema'));
            assert.ok(args.includes('--mode'));
            assert.ok(args.includes('auto'));
            assert.ok(args.includes('--sandbox'));
            assert.ok(args.includes('--disable-slash-commands'));
            assert.ok(args.includes('--print'));
            assert.ok(!args.includes('--dangerously-skip-permissions'));
            assert.equal(args[args.indexOf('--print') + 1], prompt);
            assert.ok(prompt.includes('generate_image'));
            assert.ok(prompt.includes(job.spec.brief));
            await agyOutput(directory);
            return { code: 0, timedOut: false };
        }
    };
    const result = await runAntigravity(root, job.id, options);
    assert.equal(result.provenance.provider, 'antigravity-cli');
    assert.equal(result.provenance.model, null);
    assert.equal(result.provenance.conversationId, 'agy-conv-1');
    assert.equal(result.provenance.usage.total_tokens, 245);
    assert.equal((await readJson(path.join(jobDirectory(root, job.id), 'cli-result.json'))).output_path, path.join(jobDirectory(root, job.id), 'cli-output.png'));
    await assert.rejects(runAntigravity(root, job.id, options), /尚未提交/);
    assert.equal(calls, 1);
});

test('Antigravity adapter: login failure does not consume a job, uncertain runs are never resubmitted', async (t) => {
    const root = await fixture(t);
    const job = await prep(root, 'move.1.art', { route: 'antigravity' });
    await assert.rejects(runAntigravity(root, job.id, { status: async () => ({ authenticated: false }) }), /Antigravity 登录/);
    assert.equal((await readJob(root, job.id)).status, 'prepared');
    let calls = 0;
    const options = { status: agyStatus, execute: async () => { calls++; throw new Error('process disconnected'); } };
    await assert.rejects(runAntigravity(root, job.id, options), /disconnected/);
    assert.equal((await readJob(root, job.id)).status, 'unknown');
    await assert.rejects(runAntigravity(root, job.id, options), /尚未提交/);
    await agyOutput(jobDirectory(root, job.id));
    assert.equal((await collectAntigravity(root, job.id)).status, 'candidate');
    assert.equal(calls, 1);
});

test('Antigravity adapter: output outside the contracted task path is rejected', async (t) => {
    const root = await fixture(t);
    const job = await prep(root, 'move.1.art', { route: 'antigravity' });
    await assert.rejects(runAntigravity(root, job.id, {
        status: agyStatus,
        execute: async ({ directory }) => {
            await agyOutput(directory, { output: path.join(root, 'unrelated.png') });
            return { code: 0 };
        }
    }), /文件路径/);
    assert.equal((await readJob(root, job.id)).status, 'unknown');
});

test('Antigravity edits: reference paths, mask attachment and protected pixels survive collection', async (t) => {
    const root = await fixture(t);
    const parent = await approved(t, root);
    const maskFile = path.join(root, 'mask.png');
    await writeFile(maskFile, await picture());
    const job = await prep(root, 'move.1.art', { route: 'antigravity', stage: 'production', styleReference: 'master', edit: parent.id, mask: maskFile });
    const result = await runAntigravity(root, job.id, {
        status: agyStatus,
        execute: async ({ directory, prompt }) => {
            assert.ok(prompt.includes(path.join(directory, 'reference-0.png')));
            assert.ok(prompt.includes(path.join(directory, 'reference-1.png')));
            assert.ok(prompt.includes(path.join(directory, 'mask.png')));
            await agyOutput(directory, { bytes: await picture('#FF0000') });
            return { code: 0 };
        }
    });
    assert.equal(result.sha256, parent.sha256);
});

test('Antigravity process: UTF-8 prompt travels safely via argv and output streams finish before return', async (t) => {
    const root = await fixture(t);
    const script = path.join(root, 'fake-agy.mjs');
    await writeFile(script, "process.stdout.write(JSON.stringify({event:'result',result:{status:'SUCCESS',arg:process.argv[3]}})+'\\n');process.stderr.write('diagnostic');", 'utf8');
    const prompt = '彩铅图；literal $() `quotes` " & | < >';
    const result = await executeAntigravity({ cli: { command: process.execPath, prefix: [script] }, directory: root, args: ['--print', prompt], timeoutMs: 5000 });
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(await readFile(path.join(root, 'cli-events.jsonl'), 'utf8')).result.arg, prompt);
    assert.equal(await readFile(path.join(root, 'cli-stderr.log'), 'utf8'), 'diagnostic');
});

test('Antigravity batches: runBatch accepts antigravity route jobs', async (t) => {
    const root = await fixture(t);
    const first = await prep(root, 'move.1.art', { route: 'antigravity' });
    const second = await prep(root, 'move.2.art', { route: 'antigravity' });
    const ran = [];
    const results = await runBatch(root, [first.id, second.id], 2, {
        detectLocal: false,
        run: async (project, id) => {
            ran.push(id);
            return importCandidate(project, id, await picture(), { provider: 'antigravity-cli', model: null });
        }
    });
    assert.deepEqual(ran, [first.id, second.id]);
    assert.equal(results.length, 2);
});

test('Custom CLI generator: minimal config, default collection, batch, archive and config file loading', async (t) => {
    const root = await fixture(t);
    const script = path.join(root, 'custom-runner.mjs');
    const pngBase64 = (await picture()).toString('base64');
    await writeFile(script, `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], Buffer.from('${pngBase64}', 'base64'));\n`, 'utf8');
    await writeFile(path.join(root, 'art/asset-tool.config.mjs'), `
        export default {
            clis: [{
                id: 'studio-cli',
                label: '工作室 CLI',
                formats: ['image'],
                executable: { command: ${JSON.stringify(process.execPath)}, prefix: [${JSON.stringify(script)}] },
                buildInvocation: ({ outputPath, job }) => ({ args: [outputPath], promptText: job.prompt })
            }]
        };
    `, 'utf8');

    const registry = await resolveCliRegistry(root);
    assert.ok(registry.supports('studio-cli', 'image'));
    assert.equal(registry.supports('studio-cli', 'svg'), false);
    await assert.rejects(resolveCliRegistry(root, { configFile: 'missing.config.mjs' }), /未找到/);

    const first = await prepare(root, 'move.1.art', { format: 'image', route: 'studio-cli' });
    const ran = await runCli(root, first.id);
    assert.equal(ran.status, 'candidate');
    assert.equal(ran.provenance.provider, 'studio-cli-cli');
    await decide(root, first.id, { reviewer: 'tester' });
    assert.ok(await readFile(path.join(root, 'art/approved/move.1.art', first.id, 'cli-prompt.txt'), 'utf8'));

    const second = await prepare(root, 'move.2.art', { format: 'image', route: 'studio-cli' });
    const batched = await runBatch(root, [second.id], 1);
    assert.equal(batched[0].status, 'candidate');

    const badGenerator = createCliGenerator({
        id: 'bad-path-cli',
        label: '越界路径 CLI',
        formats: ['image'],
        executable: { command: process.execPath, prefix: [script] },
        buildInvocation: ({ outputPath }) => ({ args: [outputPath] }),
        collect: async () => ({ outputPath: path.join(root, 'outside.png'), sourcePath: null })
    });
    const third = await prepare(root, 'move.1.art', { variant: 'bad', format: 'image', route: 'bad-path-cli', clis: [badGenerator] });
    await assert.rejects(runCli(root, third.id, { clis: [badGenerator] }), /文件路径/);
});

test('buildAssetPrompt: uses profile label, omits unselected colors, and formats references and corrections', () => {
    const profile = { style: 'skills', label: '技能插图', canvas: [1024, 576], exports: [64], background: 'transparent', prompt: '手绘水彩' };
    const asset = { id: 'a.1', profile: 'character-still', format: 'image', brief: '一只蓝色小猫' };
    const colors = { primary: '#63BDE6', secondary: '#72D6B7', surface: '#F8FDFF' };
    const imagePrompt = buildAssetPrompt({
        asset,
        profile,
        colors,
        stage: 'production',
        format: 'image',
        references: [{ role: 'edit-target' }, { role: 'style-reference' }],
        correction: '耳朵再大一点',
        includeFormatRules: true
    });
    assert.match(imagePrompt, /用途：技能插图 资产/);
    assert.equal(imagePrompt.includes('character-still'), false);
    assert.equal(imagePrompt.includes('主色参考'), false);
    assert.equal(imagePrompt.includes('#63BDE6'), false);
    assert.match(imagePrompt, /1024x576/);
    assert.match(imagePrompt, /参考图 1：要修改的原图/);
    assert.match(imagePrompt, /参考图 2：仅作为风格与材质参考/);
    assert.match(imagePrompt, /本次只修改：耳朵再大一点/);
    assert.equal(imagePrompt.includes('<svg>'), false);

    const coloredPrompt = buildAssetPrompt({
        asset,
        profile: { ...profile, label: undefined },
        profileLabel: '角色立绘',
        colors,
        selectedColors: ['secondary'],
        format: 'svg',
        includeFormatRules: true
    });
    assert.match(coloredPrompt, /用途：角色立绘 资产/);
    assert.equal(coloredPrompt.includes('character-still'), false);
    assert.match(coloredPrompt, /配色参考：secondary \(#72D6B7\)/);
    assert.equal(coloredPrompt.includes('#63BDE6'), false);
    assert.match(coloredPrompt, /<svg>/);
});

test('Dreamina Canvas adapter: ratio mapping, model selection, i2i uploads, recovery and credit confirmation', async (t) => {
    assert.equal(selectDreaminaRatio([1024, 1024]), '1:1');
    assert.equal(selectDreaminaRatio([1920, 1080]), '16:9');
    assert.equal(selectDreaminaRatio([600, 800]), '3:4');

    const root = await fixture(t);
    const catalog = await readJson(path.join(root, 'art/catalog.json'));
    catalog.profiles['transparent-skill'] = { ...catalog.profiles.skill, background: 'transparent' };
    catalog.assets.push({ id: 'move.3.art', name: '透明拥抱', profile: 'transparent-skill', format: 'image', source: 'moves.md', heading: '拥抱', brief: '透明背景拥抱。' });
    await saveJson(path.join(root, 'art/catalog.json'), catalog);

    const dreaminaStatusOk = async () => ({ authenticated: true, version: 'dreamina-canvas 1.5.3', cli: { command: 'dreamina-canvas', prefix: [] } });
    const makeExecutor = ({ isVip = false, confirmCredits = false, interruptAfterCreate = false, commands = [] } = {}) => async ({ args }) => {
        commands.push(args);
        const key = args.slice(0, 3).join(' ');
        if (key.startsWith('canvas current')) return { code: 0, json: { ok: true, data: { currentCanvas: null } } };
        if (key.startsWith('canvas create')) return { code: 0, json: { ok: true, data: { project: { projectId: 'proj-1' } } } };
        if (key.startsWith('auth account')) return { code: 0, json: { ok: true, data: { isVip } } };
        if (key.startsWith('resource upload')) return { code: 0, json: { ok: true, data: { resourceId: `res-${commands.length}` } } };
        if (key.startsWith('node create')) {
            if (confirmCredits) return { code: 10, json: { ok: false, data: { quote: { confirmationRequired: true } } } };
            const submitIdx = args.indexOf('--submit-id');
            return { code: 0, json: { ok: true, data: { node: { nodeId: 'node_1' }, submission: { submitId: args[submitIdx + 1] } }, meta: { requestId: 'req-1' } } };
        }
        if (key.startsWith('operation wait')) {
            if (interruptAfterCreate) throw new Error('wait interrupted');
            return { code: 0, json: { ok: true, data: { resources: [{ resourceId: 'res-final', state: 'SUCCEEDED' }] } } };
        }
        if (key.startsWith('resource download')) {
            const outIdx = args.indexOf('--output');
            await writeFile(args[outIdx + 1], await picture());
            return { code: 0, json: { ok: true, data: { resourceId: 'res-final' } } };
        }
        throw new Error(`Unexpected command: ${args.join(' ')}`);
    };

    const opaqueJob = await prep(root, 'move.1.art', { route: 'dreamina-canvas' });
    const opaqueCmds = [];
    const opaqueRes = await runDreamina(root, opaqueJob.id, { status: dreaminaStatusOk, execCommand: makeExecutor({ isVip: false, commands: opaqueCmds }) });
    assert.equal(opaqueRes.provenance.provider, 'dreamina-canvas-cli');
    assert.equal(opaqueRes.provenance.model, 'seedream_5.0_lite');
    const opaqueCreate = opaqueCmds.find((args) => args[0] === 'node');
    assert.ok(opaqueCreate.includes('--mode'));
    assert.equal(opaqueCreate[opaqueCreate.indexOf('--mode') + 1], 't2i');
    assert.equal(opaqueCreate.includes('--background'), false);

    const transJob = await prep(root, 'move.3.art', { route: 'dreamina-canvas' });
    const transCmds = [];
    const transRes = await runDreamina(root, transJob.id, { status: dreaminaStatusOk, execCommand: makeExecutor({ isVip: false, commands: transCmds }) });
    assert.equal(transRes.provenance.model, 'seedream_5.5');
    const transCreate = transCmds.find((args) => args[0] === 'node');
    assert.equal(transCreate[transCreate.indexOf('--resolution') + 1], '1.5K');
    assert.equal(transCreate[transCreate.indexOf('--background') + 1], 'transparent');

    const parent = await approved(t, root, 'move.1.art', { variant: 'parent' });
    const i2iJob = await prep(root, 'move.1.art', { route: 'dreamina-canvas', stage: 'production', styleReference: 'master', edit: parent.id });
    const i2iCmds = [];
    await assert.rejects(runDreamina(root, i2iJob.id, {
        status: dreaminaStatusOk,
        execCommand: makeExecutor({ interruptAfterCreate: true, commands: i2iCmds })
    }), /interrupted/);
    assert.equal((await readJob(root, i2iJob.id)).status, 'unknown');
    const i2iCreate = i2iCmds.find((args) => args[0] === 'node');
    assert.equal(i2iCreate[i2iCreate.indexOf('--mode') + 1], 'i2i');
    assert.equal(i2iCreate.filter((arg) => arg === '--ref').length, 2);

    const recovered = await collectDreamina(root, i2iJob.id, { cli: { command: 'dreamina-canvas', prefix: [] }, execCommand: makeExecutor() });
    assert.equal(recovered.status, 'candidate');

    const unauthJob = await prep(root, 'move.2.art', { route: 'dreamina-canvas' });
    await assert.rejects(runDreamina(root, unauthJob.id, { status: async () => ({ authenticated: false }) }), /即梦登录/);
    assert.equal((await readJob(root, unauthJob.id)).status, 'prepared');

    await assert.rejects(runDreamina(root, unauthJob.id, { status: dreaminaStatusOk, execCommand: makeExecutor({ confirmCredits: true }) }), /积分消耗/);
});

test('Local CLI detection: default list includes codex/antigravity/dreamina-canvas and hides missing tools', async (t) => {
    const root = await fixture(t);
    const seen = [];
    const onlyDreamina = await resolveCliRegistry(root, {
        detect: (cli) => {
            seen.push(cli.id);
            return cli.id === 'dreamina-canvas';
        }
    });
    assert.deepEqual(seen, ['antigravity', 'codex', 'dreamina-canvas']);
    assert.deepEqual(onlyDreamina.clis.map((cli) => cli.id), ['dreamina-canvas']);
    assert.equal(onlyDreamina.defaultRoute, 'dreamina-canvas');

    const none = await resolveCliRegistry(root, { detect: () => false });
    assert.deepEqual(none.clis, []);
    assert.deepEqual(none.supportedFormats, ['image', 'svg']);
    assert.equal(none.defaultRoute, null);

    const real = await resolveCliRegistry(root, {
        builtins: { codex: false, antigravity: false, 'dreamina-canvas': false },
        clis: [
            { id: 'missing-tool', label: 'Missing', executable: 'nonexistent-cli-bin-xyz', buildInvocation: () => ({ args: [] }) },
            { id: 'node-tool', label: 'Node', executable: process.execPath, buildInvocation: () => ({ args: [] }) }
        ]
    });
    assert.deepEqual(real.clis.map((cli) => cli.id), ['node-tool']);
});

test('External candidate import: raster formats normalize to PNG, SVG stays strict, optional prompt copies requirements', async (t) => {
    const root = await fixture(t);
    const catalog = await readJson(path.join(root, 'art/catalog.json'));
    catalog.assets.push({ id: 'icon.svg', name: '矢量图标', profile: 'skill', format: 'svg', source: 'moves.md', heading: '拥抱', brief: '纯矢量图标。' });
    await saveJson(path.join(root, 'art/catalog.json'), catalog);

    const rasterImg = sharp({ create: { width: 128, height: 128, channels: 4, background: { r: 99, g: 189, b: 230, alpha: 1 } } });
    const samples = {
        jpeg: await rasterImg.clone().jpeg().toBuffer(),
        webp: await rasterImg.clone().webp().toBuffer(),
        gif: await rasterImg.clone().gif().toBuffer(),
        tiff: await rasterImg.clone().tiff().toBuffer(),
        avif: await rasterImg.clone().avif().toBuffer()
    };
    for (const [ext, buf] of Object.entries(samples)) {
        const res = await importExternalCandidate(root, 'move.1.art', buf, { detect: () => false, filename: `picked.${ext}` });
        assert.equal(res.usedDefaultPrompt, true);
        assert.equal(res.job.spec.route, 'external');
        assert.equal(res.job.provenance.provider, 'external');
        assert.equal(res.job.provenance.originalFormat, ext);
        assert.equal(res.job.provenance.originalFilename, `picked.${ext}`);
        const outMeta = await sharp(path.join(jobDirectory(root, res.job.id), 'output.png')).metadata();
        assert.equal(outMeta.format, 'png');
    }

    const custom = await importExternalCandidate(root, 'move.1.art', samples.webp, {
        detect: () => false,
        prompt: 'Custom web prompt used in Google Flow',
        filename: 'flow.webp'
    });
    assert.equal(custom.usedDefaultPrompt, false);
    assert.equal(custom.job.prompt, 'Custom web prompt used in Google Flow');
    assert.equal(await readFile(path.join(jobDirectory(root, custom.job.id), 'prompt.txt'), 'utf8'), 'Custom web prompt used in Google Flow');

    const copied = await importExternalCandidate(root, 'move.1.art', samples.webp, { detect: () => false, prompt: '   ' });
    assert.equal(copied.usedDefaultPrompt, true);
    const project = await readProject(root, { detect: () => false });
    const expectedPrompt = buildAssetPrompt({
        asset: project.assets.find((a) => a.id === 'move.1.art'),
        profile: project.profiles.skill,
        colors: project.colors,
        stage: 'production',
        format: 'image'
    });
    assert.equal(copied.job.prompt, expectedPrompt);

    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" fill="#63BDE6"/></svg>', 'utf8');
    await assert.rejects(importExternalCandidate(root, 'move.1.art', svgBytes, { detect: () => false }), /不支持导入 SVG/);
    await assert.rejects(importExternalCandidate(root, 'icon.svg', samples.webp, { detect: () => false }), /仅支持导入 \.svg/);
    await assert.rejects(validateExternalImport(Buffer.from('<svg width="10" height="10"><script>alert(1)</script></svg>'), 'svg'), /脚本/);

    const jobsBeforeSvg = (await import('../src/assets/index.mjs')).listJobs(root);
    const beforeCount = (await jobsBeforeSvg).length;
    await assert.rejects(importExternalCandidate(root, 'move.2.art', Buffer.from('not-an-image'), { detect: () => false }), /无法解析图片/);
    const jobsAfterBad = await (await import('../src/assets/index.mjs')).listJobs(root);
    assert.equal(jobsAfterBad.length, beforeCount);

    const svgImported = await importExternalCandidate(root, 'icon.svg', svgBytes, { detect: () => false, filename: 'icon.svg' });
    assert.equal(svgImported.job.spec.route, 'external');
    assert.equal(svgImported.job.spec.format, 'svg');
    assert.equal(await readFile(path.join(jobDirectory(root, svgImported.job.id), 'source.svg'), 'utf8'), svgBytes.toString('utf8'));
    const approvedSvg = await decide(root, svgImported.job.id, { detectLocal: false });
    assert.equal(await readFile(path.join(root, 'art/approved/icon.svg', svgImported.job.id, 'source.svg'), 'utf8'), svgBytes.toString('utf8'));
    assert.equal(approvedSvg.status, 'approved');
});

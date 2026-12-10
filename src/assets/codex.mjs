import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWriteStream } from 'node:fs';
import { readFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { readJob, saveJob, readJson, saveJson, jobDirectory, importCandidate, checkCurrent, withLock } from './pipeline.mjs';
import { readInputs } from './providers.mjs';
import { validateSvg } from './svg.mjs';

const exec = promisify(execFile);
const resultSchema = {
    type: 'object',
    properties: {
        output_path: { type: ['string', 'null'] },
        source_path: { type: ['string', 'null'] },
        error: { type: ['string', 'null'] }
    },
    required: ['output_path', 'source_path', 'error'],
    additionalProperties: false
};

// Invoke the npm JS entry directly on Windows: no cmd.exe interpolation of paths or prompts.
export async function findCodex() {
    if (process.env.CODEX_EXECUTABLE) return { command: process.env.CODEX_EXECUTABLE, prefix: [] };
    if (process.platform !== 'win32') return { command: 'codex', prefix: [] };
    const { stdout } = await exec('where.exe', ['codex'], { windowsHide: true });
    for (const file of stdout.trim().split(/\r?\n/)) {
        if (file.endsWith('.exe')) return { command: file, prefix: [] };
        if (!file.endsWith('.cmd')) continue;
        const entry = path.join(path.dirname(file), 'node_modules/@openai/codex/bin/codex.js');
        try { await access(entry); return { command: process.execPath, prefix: [entry] }; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    throw new Error('未找到可调用的 Codex CLI；安装官方 CLI 或用 CODEX_EXECUTABLE 指定 codex.exe。');
}

function cliEnvironment() {
    const env = { ...process.env };
    // This provider deliberately uses the saved ChatGPT login, never API-key authentication.
    for (const name of Object.keys(env)) if (/^(OPENAI_API_KEY|CODEX_API_KEY|OPENAI_BASE_URL)$/i.test(name)) delete env[name];
    return env;
}

export async function codexStatus() {
    const cli = await findCodex();
    const options = { windowsHide: true, env: cliEnvironment(), timeout: 15000 };
    const { stdout: version } = await exec(cli.command, [...cli.prefix, '--version'], options);
    let login;
    try { login = await exec(cli.command, [...cli.prefix, 'login', 'status'], options); }
    catch (error) { login = error; }
    const authenticated = /Logged in using ChatGPT/i.test(`${login.stdout ?? ''}\n${login.stderr ?? ''}`);
    return { cli, version: version.trim(), authenticated };
}

export function readEvents(contents) {
    const events = contents.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
    return {
        threadId: events.find((event) => event.type === 'thread.started')?.thread_id ?? null,
        completed: events.some((event) => event.type === 'turn.completed'),
        failed: events.some((event) => event.type === 'turn.failed' || event.type === 'error'),
        usage: events.findLast((event) => event.type === 'turn.completed')?.usage ?? null
    };
}

export async function executeCodex({ cli, directory, args, prompt, timeoutMs = 900000, onSpawn = async () => {} }) {
    const stdout = createWriteStream(path.join(directory, 'cli-events.jsonl'));
    const stderr = createWriteStream(path.join(directory, 'cli-stderr.log'));
    return new Promise((resolve, reject) => {
        const child = spawn(cli.command, [...cli.prefix, ...args], {
            cwd: directory, env: cliEnvironment(), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe']
        });
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            if (process.platform === 'win32' && child.pid) {
                execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
            } else child.kill('SIGTERM');
        }, timeoutMs);
        child.stdout.pipe(stdout);
        child.stderr.pipe(stderr);
        child.stdin.on('error', () => {}); // Early CLI exit is handled by close/error below.
        child.once('error', (error) => { clearTimeout(timer); stdout.end(); stderr.end(); reject(error); });
        child.once('close', (code) => {
            clearTimeout(timer);
            Promise.all([
                stdout.closed ? undefined : new Promise((done) => stdout.once('close', done)),
                stderr.closed ? undefined : new Promise((done) => stderr.once('close', done))
            ]).then(() => resolve({ code, timedOut }));
        });
        Promise.resolve(onSpawn(child.pid)).then(() => child.stdin.end(prompt, 'utf8')).catch((error) => {
            child.kill();
            reject(error);
        });
    });
}

export async function collectCodex(root, id, { allowStale = false, ...rest } = {}) {
    const job = await readJob(root, id, rest);
    const attempt = job.attempts.at(-1);
    if (!['running', 'unknown'].includes(job.status) || attempt?.provider !== 'codex-cli') throw new Error('此任务没有待收集的 CLI 运行。');
    const directory = jobDirectory(root, id, rest);
    const result = await readJson(path.join(directory, 'cli-result.json'));
    const events = readEvents(await readFile(path.join(directory, 'cli-events.jsonl'), 'utf8'));
    if (!events.completed || events.failed || result.error) throw new Error(result.error || 'CLI 未确认成功完成；请核对日志，不会重新生成。');
    const svg = job.spec.route === 'svg';
    const expected = path.join(directory, svg ? 'source.svg' : 'cli-output.png');
    if (typeof result.output_path !== 'string' || path.resolve(result.output_path) !== expected) throw new Error('CLI 返回的文件路径与任务交付路径不一致。');
    // File existence, decoding, alpha and dimensions are checked by the deterministic importer.
    const bytes = await readFile(expected);
    if (!allowStale) await checkCurrent(root, job, rest);
    await readInputs(root, job, rest);
    if (svg) validateSvg(bytes);
    Object.assign(attempt, { threadId: events.threadId, usage: events.usage, finishedAt: new Date().toISOString(), sourcePath: result.source_path });
    await saveJob(root, job, rest);
    return importCandidate(root, id, bytes, {
        provider: svg ? 'codex-svg' : 'codex-cli',
        model: null,
        modelEvidence: svg ? 'Codex 编写 SVG 源码，未使用图像模型。' : 'CLI 内置工具未返回具体图像模型或变体。',
        cliVersion: attempt.cliVersion,
        threadId: events.threadId,
        usage: events.usage
    }, rest);
}

export async function runCodex(root, id, { status = codexStatus, execute = executeCodex, transaction = (action) => withLock(root, action, rest), ...rest } = {}) {
    let job = await readJob(root, id, rest);
    const assertPrepared = () => {
        if (!['prepared', 'queued'].includes(job.status) || !['codex', 'svg'].includes(job.spec.route)) throw new Error('只可运行尚未提交的 Codex 任务；请创建新候选。');
    };
    assertPrepared();
    await checkCurrent(root, job, rest);
    await readInputs(root, job, rest);
    const installation = await status();
    if (!installation.authenticated) throw new Error('当前进程无法读取 ChatGPT 登录；请在普通终端运行 codex login status，必要时 codex login。');
    const directory = jobDirectory(root, id, rest);
    const schema = path.join(directory, 'cli-schema.json');
    const svg = job.spec.route === 'svg';
    const output = path.join(directory, svg ? 'source.svg' : 'cli-output.png');
    const result = path.join(directory, 'cli-result.json');
    const prompt = [
        ...(svg ? [
            'Create exactly ONE original SVG from the brief by writing SVG code. Do not use image generation, APIs, external resources, packages or subagents.',
            'Use a single <svg> root with explicit width, height and viewBox. Allowed elements: svg g defs title desc path rect circle ellipse line polyline polygon linearGradient radialGradient stop clipPath mask.',
            'Use presentation attributes only. No style, scripts, events, href, image, foreignObject, text, filters, entities, XML declarations or comments. Only local url(#id) references are allowed.',
            `Write the UTF-8 SVG directly to ${output}. Render at the requested dimensions; source_path must be null.`
        ] : [
            'Use the imagegen skill in BUILT-IN TOOL mode. This is Codex CLI orchestration, NOT the Python/API fallback.',
            'Generate or edit exactly ONE image using the built-in image_gen tool. Do not call any image API, use API keys, scripts/image_gen.py, or substitute SVG/programmatic drawing. Do not spawn subagents. Do not retry generation.',
            `After using the built-in tool, copy the returned generated image file byte-for-byte to ${output}. Do not resize or repaint it yourself.`
        ]),
        'Only read the attached inputs and write delivery files in this task directory. Do not change game files, approve art, or publish assets.',
        job.prompt,
        ...job.spec.references.map((reference, index) => `Attached image ${index + 1}: ${reference.role}. Local file: ${path.join(directory, reference.file)}`),
        ...(job.spec.maskHash ? ['The last attachment is an alpha mask: opaque protects original pixels, transparent allows editing. The importer performs the final mask composite. Preserve original framing and dimensions.'] : []),
        'Requested dimensions are a target, not a reason to discard a valid output. Save the original returned image; deterministic import checks dimensions and exports delivery sizes.',
        'Verify the saved file exists. Return JSON: output_path = the saved absolute path; source_path = the actual local file returned by the tool, or null; error = null on successful generation and save.',
        'If generation or saving failed, stop and report error. Never invent a file or a backend model name.'
    ].join('\n');
    await saveJson(schema, resultSchema);
    await writeFile(path.join(directory, 'cli-prompt.txt'), prompt, 'utf8');
    const args = ['exec', '--json', '--ephemeral', '--sandbox', 'workspace-write', '-c', 'model_provider="openai"',
        '--output-schema', schema, '--output-last-message', result, '-C', directory];
    for (const reference of job.spec.references) args.push('--image', path.join(directory, reference.file));
    if (job.spec.maskHash) args.push('--image', path.join(directory, 'mask.png'));
    args.push('-');
    const attempt = { provider: 'codex-cli', cliVersion: installation.version, at: new Date().toISOString() };
    await transaction(async () => {
        job = await readJob(root, id, rest);
        assertPrepared();
        await checkCurrent(root, job, rest);
        job.status = 'running';
        job.attempts.push(attempt);
        job.runnerPid = process.pid;
        await saveJob(root, job, rest);
    });
    try {
        Object.assign(attempt, await execute({
            cli: installation.cli,
            directory,
            args,
            prompt,
            onSpawn: async (pid) => {
                if (pid) { job.childPid = pid; await transaction(() => saveJob(root, job, rest)); }
            }
        }));
        attempt.finishedAt = new Date().toISOString();
        await transaction(() => saveJob(root, job, rest));
        if (attempt.timedOut || attempt.code !== 0) throw new Error('CLI 未正常退出；请先收集已有结果或核对评审记录，不会自动重试。');
        return await transaction(() => collectCodex(root, id, { allowStale: true, ...rest }));
    } catch (error) {
        job.status = 'unknown';
        attempt.error = error.message;
        attempt.finishedAt = new Date().toISOString();
        await transaction(() => saveJob(root, job, rest));
        throw error;
    }
}

export async function runBatch(root, ids, limit, { run = runCodex, progress = () => {}, ...rest } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || !ids.length || ids.length > limit) throw new Error('batch 必须提供正整数 --limit，任务数不得超过上限。');
    if (new Set(ids).size !== ids.length) throw new Error('批次不能包含重复任务。');
    const jobs = [];
    for (const id of ids) {
        const job = await readJob(root, id, rest);
        if (!['prepared', 'candidate', 'approved'].includes(job.status) || job.spec.route !== 'codex') throw new Error('批次含失败、未知、运行中或非 CLI 任务；先核对原结果。');
        await checkCurrent(root, job, rest);
        jobs.push(job);
    }
    const results = [];
    for (const job of jobs) {
        const result = job.status === 'prepared' ? await run(root, job.id, rest) : job;
        results.push(result);
        progress(result);
        if (result.report?.errors.length) throw new Error(`批次停止：${job.id} 未通过规格检查，请先处理候选。`);
    }
    return results;
}

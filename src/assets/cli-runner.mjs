import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWriteStream } from 'node:fs';
import { readFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { assertId, readJob, saveJob, saveJson, jobDirectory, importCandidate, checkCurrent, withLock } from './pipeline.mjs';
import { readInputs } from './providers.mjs';
import { validateSvg } from './svg.mjs';

const exec = promisify(execFile);

export async function commandExists(command) {
    if (typeof command !== 'string' || !command.trim()) return false;
    const trimmed = command.trim();
    if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
        try { await access(trimmed); return true; }
        catch { return false; }
    }
    try {
        const locator = process.platform === 'win32' ? 'where.exe' : 'which';
        const { stdout } = await exec(locator, [trimmed], { windowsHide: true, timeout: 5000 });
        return stdout.trim().length > 0;
    } catch {
        return false;
    }
}

export function svgPromptLines(output) {
    return [
        'Create exactly ONE original SVG from the brief by writing SVG code. Do not use image generation, APIs, external resources, packages or subagents.',
        'Use a single <svg> root with explicit width, height and viewBox. Allowed elements: svg g defs title desc path rect circle ellipse line polyline polygon linearGradient radialGradient stop clipPath mask.',
        'Use presentation attributes only. No style, scripts, events, href, image, foreignObject, text, filters, entities, XML declarations or comments. Only local url(#id) references are allowed.',
        `Write the UTF-8 SVG directly to ${output}. Render at the requested dimensions; source_path must be null.`
    ];
}

export async function executeCliProcess({ cli, directory, args, stdin, env = process.env, timeoutMs = 900000, onSpawn = async () => {} }) {
    const stdout = createWriteStream(path.join(directory, 'cli-events.jsonl'));
    const stderr = createWriteStream(path.join(directory, 'cli-stderr.log'));
    return new Promise((resolve, reject) => {
        const child = spawn(cli.command, [...(cli.prefix ?? []), ...args], {
            cwd: directory, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe']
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
        child.stdin.on('error', () => {});
        child.once('error', (error) => { clearTimeout(timer); stdout.end(); stderr.end(); reject(error); });
        child.once('close', (code) => {
            clearTimeout(timer);
            Promise.all([
                stdout.closed ? undefined : new Promise((done) => stdout.once('close', done)),
                stderr.closed ? undefined : new Promise((done) => stderr.once('close', done))
            ]).then(() => resolve({ code, timedOut }));
        });
        Promise.resolve(onSpawn(child.pid)).then(() => {
            if (stdin !== undefined && stdin !== null) child.stdin.end(stdin, 'utf8');
            else child.stdin.end();
        }).catch((error) => {
            child.kill();
            reject(error);
        });
    });
}

function normalizeExecutable(value) {
    if (typeof value === 'string' && value.trim()) return { command: value.trim(), prefix: [] };
    if (value && typeof value === 'object' && typeof value.command === 'string' && value.command.trim()) {
        return { command: value.command.trim(), prefix: Array.isArray(value.prefix) ? value.prefix : [] };
    }
    throw new Error('CLI executable 配置须为非空命令字符串或 { command, prefix } 对象。');
}

export function createCliGenerator(config) {
    if (!config || typeof config !== 'object') throw new Error('CLI 配置须为对象。');
    const id = assertId(config.id);
    if (typeof config.label !== 'string' || !config.label.trim()) throw new Error(`CLI 工具缺少名称 label：${id}`);
    const label = config.label.trim();
    const rawFormats = config.formats ?? ['image'];
    if (!Array.isArray(rawFormats) || !rawFormats.length || rawFormats.some((item) => !['image', 'svg'].includes(item))) {
        throw new Error(`CLI 工具 ${id} 的 formats 须为包含 image 或 svg 的非空数组。`);
    }
    const formats = [...new Set(rawFormats)];
    if (!config.executable || (typeof config.executable !== 'string' && typeof config.executable !== 'object' && typeof config.executable !== 'function')) {
        throw new Error(`CLI 工具 ${id} 缺少 executable 配置。`);
    }
    if (typeof config.buildInvocation !== 'function') {
        throw new Error(`CLI 工具 ${id} 缺少 buildInvocation 函数。`);
    }

    const attemptProvider = config.attemptProvider ?? `${id}-cli`;
    const providerFor = typeof config.provider === 'function'
        ? config.provider
        : (format) => (format === 'svg' ? `${id}-svg` : (config.provider ?? `${id}-cli`));
    const supportsBatch = config.supportsBatch ?? formats.includes('image');
    const supportsCollect = config.supportsCollect ?? (typeof config.collect === 'function');
    const timeoutMs = config.timeoutMs ?? 900000;
    const archiveFiles = Array.isArray(config.archiveFiles)
        ? [...config.archiveFiles]
        : ['cli-prompt.txt', 'cli-result.json', 'cli-events.jsonl', 'cli-stderr.log'];
    const hasStatus = typeof config.status === 'function';
    const statusLabels = {
        checking: `检查 ${label}…`,
        ready: `${label} 就绪`,
        unready: `${label} 未就绪`,
        readyHint: `${label} 可用`,
        unreadyHint: `请先完成本机 ${label} 登录`,
        ...(config.statusLabels ?? {})
    };
    const unauthenticatedMessage = config.unauthenticatedMessage ?? `当前进程无法读取 ${label} 登录状态；请在普通终端核对登录。`;
    const notPreparedMessage = config.notPreparedMessage ?? `只可运行尚未提交的 ${label} 任务；请创建新候选。`;

    function resolveEnv() {
        if (typeof config.env === 'function') return config.env({ ...process.env });
        if (config.env && typeof config.env === 'object') return { ...process.env, ...config.env };
        return { ...process.env };
    }

    async function resolveCli() {
        const resolved = typeof config.executable === 'function' ? await config.executable() : config.executable;
        return normalizeExecutable(resolved);
    }

    async function isAvailable() {
        try {
            const cli = await resolveCli();
            return await commandExists(cli.command);
        } catch {
            return false;
        }
    }

    async function checkStatus() {
        const cli = await resolveCli();
        if (!hasStatus) return { cli, version: null, authenticated: true };
        const result = await config.status({ cli, exec, env: resolveEnv() });
        return {
            cli,
            version: result?.version ?? null,
            authenticated: Boolean(result?.authenticated),
            ...(result?.error ? { error: result.error } : {})
        };
    }

    async function collect(root, jobId, { allowStale = false, ...rest } = {}) {
        const job = await readJob(root, jobId, rest);
        const attempt = job.attempts.at(-1);
        if (!['running', 'unknown'].includes(job.status) || attempt?.provider !== attemptProvider) {
            throw new Error('此任务没有待收集的 CLI 运行。');
        }
        const format = job.spec.format ?? 'image';
        const svg = format === 'svg';
        const directory = jobDirectory(root, jobId, rest);
        const expected = path.join(directory, svg ? 'source.svg' : 'cli-output.png');
        const collected = typeof config.collect === 'function'
            ? await config.collect({ directory, outputPath: expected, job, format, svg, attempt })
            : {
                outputPath: expected,
                sourcePath: null,
                model: null,
                modelEvidence: svg ? `${label} 编写 SVG 源码，未使用图像模型。` : `${label} 未返回具体图像模型或变体。`
            };
        if (!collected || typeof collected.outputPath !== 'string' || path.resolve(collected.outputPath) !== expected) {
            throw new Error('CLI 返回的文件路径与任务交付路径不一致。');
        }
        const bytes = await readFile(expected);
        if (!allowStale) await checkCurrent(root, job, rest);
        await readInputs(root, job, rest);
        if (svg) validateSvg(bytes);
        Object.assign(attempt, {
            finishedAt: new Date().toISOString(),
            sourcePath: collected.sourcePath ?? null,
            ...(collected.attemptPatch ?? {})
        });
        await saveJob(root, job, rest);
        return importCandidate(root, jobId, bytes, {
            provider: providerFor(format),
            model: collected.model ?? null,
            modelEvidence: collected.modelEvidence ?? (svg ? `${label} 编写 SVG 源码，未使用图像模型。` : `${label} 未返回具体图像模型或变体。`),
            cliVersion: attempt.cliVersion ?? null,
            ...(collected.provenanceExtra ?? {})
        }, rest);
    }

    async function run(root, jobId, { status, execute, transaction = (action) => withLock(root, action, rest), ...rest } = {}) {
        let job = await readJob(root, jobId, rest);
        const assertPrepared = () => {
            const format = job.spec.format ?? 'image';
            if (!['prepared', 'queued'].includes(job.status) || job.spec.route !== id || !formats.includes(format)) {
                throw new Error(notPreparedMessage);
            }
        };
        assertPrepared();
        await checkCurrent(root, job, rest);
        await readInputs(root, job, rest);
        const installation = status ? await status() : await checkStatus();
        if ((status || hasStatus) && !installation.authenticated) {
            throw new Error(unauthenticatedMessage);
        }
        const directory = jobDirectory(root, jobId, rest);
        const format = job.spec.format ?? 'image';
        const svg = format === 'svg';
        const outputPath = path.join(directory, svg ? 'source.svg' : 'cli-output.png');
        const schemaPath = path.join(directory, 'cli-schema.json');
        const resultPath = path.join(directory, 'cli-result.json');
        const references = job.spec.references.map((reference) => ({
            ...reference,
            path: path.join(directory, reference.file)
        }));
        const maskPath = job.spec.maskHash ? path.join(directory, 'mask.png') : null;
        const invocation = await config.buildInvocation({
            job, directory, outputPath, format, svg, references, maskPath, schemaPath, resultPath
        });
        if (!invocation || !Array.isArray(invocation.args)) {
            throw new Error(`CLI 工具 ${id} 的 buildInvocation 必须返回包含 args 数组的对象。`);
        }
        if (invocation.schema !== undefined) await saveJson(schemaPath, invocation.schema);
        if (invocation.promptText !== undefined) {
            await writeFile(path.join(directory, 'cli-prompt.txt'), invocation.promptText, 'utf8');
        }
        const attempt = { provider: attemptProvider, cliVersion: installation.version ?? null, at: new Date().toISOString() };
        await transaction(async () => {
            job = await readJob(root, jobId, rest);
            assertPrepared();
            await checkCurrent(root, job, rest);
            job.status = 'running';
            job.attempts.push(attempt);
            job.runnerPid = process.pid;
            await saveJob(root, job, rest);
        });
        try {
            const executor = execute ?? executeCliProcess;
            Object.assign(attempt, await executor({
                cli: installation.cli,
                directory,
                args: invocation.args,
                stdin: invocation.stdin,
                prompt: invocation.promptText,
                env: invocation.env ?? resolveEnv(),
                timeoutMs,
                onSpawn: async (pid) => {
                    if (pid) { job.childPid = pid; await transaction(() => saveJob(root, job, rest)); }
                }
            }));
            attempt.finishedAt = new Date().toISOString();
            await transaction(() => saveJob(root, job, rest));
            if (attempt.timedOut || attempt.code !== 0) {
                throw new Error('CLI 未正常退出；请先收集已有结果或核对评审记录，不会自动重试。');
            }
            return await transaction(() => collect(root, jobId, { allowStale: true, ...rest }));
        } catch (error) {
            job.status = 'unknown';
            attempt.error = error.message;
            attempt.finishedAt = new Date().toISOString();
            await transaction(() => saveJob(root, job, rest));
            throw error;
        }
    }

    return Object.freeze({
        id,
        label,
        formats: Object.freeze(formats),
        attemptProvider,
        providerFor,
        supportsBatch,
        supportsCollect,
        hasStatus,
        statusLabels: Object.freeze(statusLabels),
        archiveFiles: Object.freeze(archiveFiles),
        isAvailable,
        checkStatus,
        run,
        collect
    });
}

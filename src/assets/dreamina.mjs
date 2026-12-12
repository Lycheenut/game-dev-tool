import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { appendFile, readFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { readJob, saveJob, readJson, saveJson, jobDirectory, importCandidate, checkCurrent, withLock } from './pipeline.mjs';
import { readInputs } from './providers.mjs';
import { commandExists } from './cli-runner.mjs';

const exec = promisify(execFile);

const DREAMINA_RATIOS = [
    ['1:1', 1 / 1],
    ['3:4', 3 / 4],
    ['16:9', 16 / 9],
    ['4:3', 4 / 3],
    ['9:16', 9 / 16],
    ['2:3', 2 / 3],
    ['3:2', 3 / 2],
    ['21:9', 21 / 9]
];

export function selectDreaminaRatio(canvas) {
    const [width = 1, height = 1] = Array.isArray(canvas) ? canvas : [1, 1];
    const target = width / Math.max(1, height);
    let best = DREAMINA_RATIOS[0][0];
    let bestDiff = Infinity;
    for (const [label, ratio] of DREAMINA_RATIOS) {
        const diff = Math.abs(Math.log(target / ratio));
        if (diff < bestDiff) {
            bestDiff = diff;
            best = label;
        }
    }
    return best;
}

export async function findDreamina() {
    const configured = process.env.DREAMINA_CANVAS_EXECUTABLE || process.env.DREAMINA_EXECUTABLE;
    if (configured) return { command: configured, prefix: [] };
    if (process.platform !== 'win32') return { command: 'dreamina-canvas', prefix: [] };
    try {
        const { stdout } = await exec('where.exe', ['dreamina-canvas'], { windowsHide: true });
        for (const file of stdout.trim().split(/\r?\n/)) {
            if (file.toLowerCase().endsWith('.exe')) return { command: file, prefix: [] };
        }
    } catch (error) {
        if (error.code !== 1 && error.code !== 'ENOENT') throw error;
    }
    if (process.env.USERPROFILE) {
        const fallback = path.join(process.env.USERPROFILE, 'bin', 'dreamina-canvas.exe');
        try { await access(fallback); return { command: fallback, prefix: [] }; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    throw new Error('未找到可调用的 Dreamina Canvas CLI；请安装 dreamina-canvas 或用 DREAMINA_CANVAS_EXECUTABLE 指定路径。');
}

function parseJsonOutput(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return null;
    try { return JSON.parse(trimmed); }
    catch {
        const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        for (let index = lines.length - 1; index >= 0; index--) {
            try { return JSON.parse(lines[index]); } catch {}
        }
        return null;
    }
}

async function runDreaminaCommand({ cli, directory, args, timeoutMs = 60000 }) {
    return new Promise((resolve, reject) => {
        const child = spawn(cli.command, [...(cli.prefix ?? []), ...args], {
            cwd: directory,
            env: { ...process.env },
            windowsHide: true,
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            if (process.platform === 'win32' && child.pid) {
                execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
            } else child.kill('SIGTERM');
        }, timeoutMs);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', (error) => { clearTimeout(timer); reject(error); });
        child.once('close', async (code) => {
            clearTimeout(timer);
            try {
                if (directory && stdout) await appendFile(path.join(directory, 'cli-events.jsonl'), stdout.endsWith('\n') ? stdout : `${stdout}\n`, 'utf8');
                if (directory && stderr) await appendFile(path.join(directory, 'cli-stderr.log'), stderr.endsWith('\n') ? stderr : `${stderr}\n`, 'utf8');
            } catch {}
            resolve({ code, timedOut, stdout, stderr, json: parseJsonOutput(stdout) });
        });
    });
}

export async function dreaminaStatus() {
    const cli = await findDreamina();
    const authRes = await runDreaminaCommand({ cli, args: ['auth', 'status', '--format', 'json'], timeoutMs: 15000 });
    const authenticated = Boolean(authRes.json?.ok && authRes.json?.data?.loggedIn);
    let version = authRes.json?.data?.version ?? null;
    if (!version) {
        try {
            const verRes = await runDreaminaCommand({ cli, args: ['version', '--format', 'json'], timeoutMs: 15000 });
            version = verRes.json?.data?.version ?? null;
        } catch {}
    }
    return {
        cli,
        version: version ? `dreamina-canvas ${version}` : 'dreamina-canvas',
        authenticated
    };
}

async function resolveProjectId({ cli, directory, job, execCommand }) {
    if (process.env.DREAMINA_PROJECT_ID) return process.env.DREAMINA_PROJECT_ID;
    const current = await execCommand({ cli, directory, args: ['canvas', 'current', '--format', 'json'] });
    const existingId = current.json?.ok ? current.json?.data?.currentCanvas?.canvas?.projectId : null;
    if (existingId) return existingId;
    const created = await execCommand({
        cli,
        directory,
        args: ['canvas', 'create', `game-dev-tool-${job.spec.assetId}`, '--use', '--non-interactive', '--format', 'json']
    });
    const projectId = created.json?.data?.project?.projectId;
    if (!created.json?.ok || !projectId) {
        throw new Error(created.json?.error?.message || created.stderr || 'Dreamina Canvas 创建项目画布失败。');
    }
    return projectId;
}

async function resolveModelAndResolution({ cli, directory, spec, execCommand }) {
    if (process.env.DREAMINA_MODEL) {
        return {
            model: process.env.DREAMINA_MODEL,
            resolution: process.env.DREAMINA_RESOLUTION ?? '2K',
            background: process.env.DREAMINA_MODEL === 'seedream_5.5' ? spec.background : null
        };
    }
    let isVip = false;
    try {
        const account = await execCommand({ cli, directory, args: ['auth', 'account', '--format', 'json'] });
        isVip = Boolean(account.json?.ok && account.json?.data?.isVip);
    } catch {}
    if (spec.background === 'transparent') {
        return {
            model: 'seedream_5.5',
            resolution: process.env.DREAMINA_RESOLUTION ?? (isVip ? '2K' : '1.5K'),
            background: 'transparent'
        };
    }
    if (isVip) {
        return {
            model: 'seedream_5.5',
            resolution: process.env.DREAMINA_RESOLUTION ?? '2K',
            background: 'opaque'
        };
    }
    return {
        model: 'seedream_5.0_lite',
        resolution: process.env.DREAMINA_RESOLUTION ?? '2K',
        background: null
    };
}

export async function collectDreamina(root, id, { allowStale = false, cli, execCommand = runDreaminaCommand, ...rest } = {}) {
    const job = await readJob(root, id, rest);
    const attempt = job.attempts.at(-1);
    if (!['running', 'unknown'].includes(job.status) || attempt?.provider !== 'dreamina-canvas-cli') {
        throw new Error('此任务没有待收集的 CLI 运行。');
    }
    const directory = jobDirectory(root, id, rest);
    const state = await readJson(path.join(directory, 'cli-result.json'));
    if (!state?.submitId || !state?.projectId) {
        throw new Error('Dreamina Canvas 任务缺少 submitId 或 projectId，无法收集结果。');
    }
    const resolvedCli = cli ?? await findDreamina();
    const waitRes = await execCommand({
        cli: resolvedCli,
        directory,
        args: ['operation', 'wait', state.submitId, '--project-id', state.projectId, '--timeout', '10m', '--format', 'json'],
        timeoutMs: 660000
    });
    const resources = waitRes.json?.data?.resources ?? [];
    const resource = resources.find((entry) => entry?.resourceId && (!entry.state || /succeed|success|done|complete/i.test(entry.state))) ?? resources[0];
    if (waitRes.timedOut || waitRes.code !== 0 || !waitRes.json?.ok || !resource?.resourceId) {
        throw new Error(
            waitRes.json?.data?.submissionError?.message
            || waitRes.json?.error?.message
            || waitRes.stderr
            || 'Dreamina Canvas 未确认生成成功；请核对日志。'
        );
    }
    const outputPath = path.join(directory, 'cli-output.png');
    const downloadRes = await execCommand({
        cli: resolvedCli,
        directory,
        args: ['resource', 'download', resource.resourceId, '--project-id', state.projectId, '--output', outputPath, '--format', 'json']
    });
    if (downloadRes.timedOut || downloadRes.code !== 0 || !downloadRes.json?.ok) {
        throw new Error(downloadRes.json?.error?.message || downloadRes.stderr || 'Dreamina Canvas 下载成品失败。');
    }
    await saveJson(path.join(directory, 'cli-result.json'), { ...state, resourceId: resource.resourceId, output_path: outputPath });
    const bytes = await readFile(outputPath);
    if (!allowStale) await checkCurrent(root, job, rest);
    await readInputs(root, job, rest);
    Object.assign(attempt, {
        finishedAt: new Date().toISOString(),
        projectId: state.projectId,
        nodeId: state.nodeId ?? null,
        submitId: state.submitId,
        resourceId: resource.resourceId
    });
    await saveJob(root, job, rest);
    return importCandidate(root, id, bytes, {
        provider: 'dreamina-canvas-cli',
        model: state.model ?? null,
        modelEvidence: state.model ? `Dreamina Canvas CLI（模型 ${state.model}）。` : 'Dreamina Canvas CLI 未返回具体模型。',
        cliVersion: attempt.cliVersion ?? null,
        projectId: state.projectId,
        nodeId: state.nodeId ?? null,
        submitId: state.submitId,
        resourceId: resource.resourceId
    }, rest);
}

export async function runDreamina(root, id, { status = dreaminaStatus, execCommand = runDreaminaCommand, transaction = (action) => withLock(root, action, rest), ...rest } = {}) {
    let job = await readJob(root, id, rest);
    const assertPrepared = () => {
        if (!['prepared', 'queued'].includes(job.status) || job.spec.route !== 'dreamina-canvas' || (job.spec.format ?? 'image') !== 'image') {
            throw new Error('只可运行尚未提交的 Dreamina Canvas 任务；请创建新候选。');
        }
    };
    assertPrepared();
    await checkCurrent(root, job, rest);
    await readInputs(root, job, rest);
    const installation = await status();
    if (!installation.authenticated) {
        throw new Error('当前进程无法读取即梦登录；请在普通终端运行 dreamina-canvas auth status 或 dreamina-canvas auth login。');
    }
    const directory = jobDirectory(root, id, rest);
    await writeFile(path.join(directory, 'cli-prompt.txt'), job.prompt, 'utf8');
    const attempt = { provider: 'dreamina-canvas-cli', cliVersion: installation.version ?? null, at: new Date().toISOString() };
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
        const projectId = await resolveProjectId({ cli: installation.cli, directory, job, execCommand });
        const { model, resolution, background } = await resolveModelAndResolution({ cli: installation.cli, directory, spec: job.spec, execCommand });
        const ratio = selectDreaminaRatio(job.spec.canvas);
        const refs = [];
        for (const reference of job.spec.references) {
            const uploadRes = await execCommand({
                cli: installation.cli,
                directory,
                args: [
                    'resource', 'upload',
                    '--file', path.join(directory, reference.file),
                    '--type', 'image',
                    '--project-id', projectId,
                    '--import-kind', 'local_upload',
                    '--non-interactive',
                    '--format', 'json'
                ]
            });
            const resourceId = uploadRes.json?.data?.resourceId;
            if (!uploadRes.json?.ok || !resourceId) {
                throw new Error(uploadRes.json?.error?.message || uploadRes.stderr || 'Dreamina Canvas 上传参考图失败。');
            }
            refs.push(`res:${resourceId}`);
        }
        const mode = refs.length ? 'i2i' : 't2i';
        const submitId = randomUUID();
        const state = { projectId, submitId, model, resolution, ratio, mode, nodeId: null, resourceId: null };
        await saveJson(path.join(directory, 'cli-result.json'), state);
        const createArgs = [
            'node', 'create', 'image',
            '--project-id', projectId,
            '--mode', mode,
            '--model', model,
            '--ratio', ratio,
            '--resolution', resolution,
            ...(background ? ['--background', background] : []),
            '--count', '1',
            '--title', job.name || job.spec.assetId,
            '--prompt', job.prompt,
            ...refs.flatMap((ref) => ['--ref', ref]),
            '--submit-id', submitId,
            '--run',
            '--non-interactive',
            '--format', 'json'
        ];
        const createRes = await execCommand({ cli: installation.cli, directory, args: createArgs });
        if (createRes.code === 10 || (createRes.json?.data?.quote?.confirmationRequired && !createRes.json?.data?.submission)) {
            throw new Error('Dreamina Canvas 需要确认积分消耗，请确认预算或配置积分策略后重试。');
        }
        if (createRes.timedOut || createRes.code !== 0 || !createRes.json?.ok) {
            throw new Error(createRes.json?.error?.message || createRes.stderr || 'Dreamina Canvas 提交生图任务失败。');
        }
        state.nodeId = createRes.json?.data?.node?.nodeId ?? null;
        state.submitId = createRes.json?.data?.submission?.submitId ?? submitId;
        state.operationRef = createRes.json?.meta?.operationRef ?? null;
        state.requestId = createRes.json?.meta?.requestId ?? null;
        await saveJson(path.join(directory, 'cli-result.json'), state);
        attempt.projectId = state.projectId;
        attempt.nodeId = state.nodeId;
        attempt.submitId = state.submitId;
        await transaction(() => saveJob(root, job, rest));
        return await transaction(() => collectDreamina(root, id, { allowStale: true, cli: installation.cli, execCommand, ...rest }));
    } catch (error) {
        job.status = 'unknown';
        attempt.error = error.message;
        attempt.finishedAt = new Date().toISOString();
        await transaction(() => saveJob(root, job, rest));
        throw error;
    }
}

const statusLabels = Object.freeze({
    checking: '检查即梦 CLI…',
    ready: '即梦 CLI 就绪',
    unready: '即梦 CLI 未就绪',
    readyHint: '即梦登录可用',
    unreadyHint: '请先完成本机即梦 CLI 登录（dreamina-canvas auth login）'
});

export const dreaminaGenerator = Object.freeze({
    id: 'dreamina-canvas',
    label: 'Dreamina Canvas CLI',
    formats: Object.freeze(['image']),
    attemptProvider: 'dreamina-canvas-cli',
    providerFor: () => 'dreamina-canvas-cli',
    supportsBatch: true,
    supportsCollect: true,
    hasStatus: true,
    statusLabels,
    archiveFiles: Object.freeze(['cli-prompt.txt', 'cli-result.json', 'cli-events.jsonl', 'cli-stderr.log']),
    async isAvailable() {
        try {
            const cli = await findDreamina();
            return await commandExists(cli.command);
        } catch {
            return false;
        }
    },
    checkStatus: dreaminaStatus,
    run: runDreamina,
    collect: collectDreamina
});

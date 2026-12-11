import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { readJson } from './pipeline.mjs';
import { createCliGenerator, executeCliProcess, svgPromptLines } from './cli-runner.mjs';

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

export function executeCodex({ cli, directory, args, prompt, timeoutMs = 900000, onSpawn = async () => {} }) {
    return executeCliProcess({ cli, directory, args, stdin: prompt, env: cliEnvironment(), timeoutMs, onSpawn });
}

export const codexGenerator = createCliGenerator({
    id: 'codex',
    label: 'Codex CLI',
    formats: ['image', 'svg'],
    attemptProvider: 'codex-cli',
    provider: (format) => (format === 'svg' ? 'codex-svg' : 'codex-cli'),
    supportsBatch: true,
    supportsCollect: true,
    notPreparedMessage: '只可运行尚未提交的 Codex 任务；请创建新候选。',
    unauthenticatedMessage: '当前进程无法读取 ChatGPT 登录；请在普通终端运行 codex login status，必要时 codex login。',
    statusLabels: {
        checking: '检查 Codex…',
        ready: 'Codex 就绪',
        unready: 'Codex 未就绪',
        readyHint: 'ChatGPT 登录可用',
        unreadyHint: '请先完成本机 Codex 的 ChatGPT 登录'
    },
    executable: findCodex,
    env: cliEnvironment,
    status: async () => codexStatus(),
    buildInvocation({ job, directory, outputPath, svg, references, maskPath, schemaPath, resultPath }) {
        const promptText = [
            ...(svg ? svgPromptLines(outputPath) : [
                'Use the imagegen skill in BUILT-IN TOOL mode. This is Codex CLI orchestration, NOT the Python/API fallback.',
                'Generate or edit exactly ONE image using the built-in image_gen tool. Do not call any image API, use API keys, scripts/image_gen.py, or substitute SVG/programmatic drawing. Do not spawn subagents. Do not retry generation.',
                `After using the built-in tool, copy the returned generated image file byte-for-byte to ${outputPath}. Do not resize or repaint it yourself.`
            ]),
            'Only read the attached inputs and write delivery files in this task directory. Do not change game files, approve art, or publish assets.',
            job.prompt,
            ...references.map((reference, index) => `Attached image ${index + 1}: ${reference.role}. Local file: ${reference.path}`),
            ...(maskPath ? ['The last attachment is an alpha mask: opaque protects original pixels, transparent allows editing. The importer performs the final mask composite. Preserve original framing and dimensions.'] : []),
            'Requested dimensions are a target, not a reason to discard a valid output. Save the original returned image; deterministic import checks dimensions and exports delivery sizes.',
            'Verify the saved file exists. Return JSON: output_path = the saved absolute path; source_path = the actual local file returned by the tool, or null; error = null on successful generation and save.',
            'If generation or saving failed, stop and report error. Never invent a file or a backend model name.'
        ].join('\n');
        const args = ['exec', '--json', '--ephemeral', '--sandbox', 'workspace-write', '-c', 'model_provider="openai"',
            '--output-schema', schemaPath, '--output-last-message', resultPath, '-C', directory];
        for (const reference of references) args.push('--image', reference.path);
        if (maskPath) args.push('--image', maskPath);
        args.push('-');
        return { args, stdin: promptText, promptText, schema: resultSchema, env: cliEnvironment() };
    },
    async collect({ directory, svg }) {
        const result = await readJson(path.join(directory, 'cli-result.json'));
        const events = readEvents(await readFile(path.join(directory, 'cli-events.jsonl'), 'utf8'));
        if (!events.completed || events.failed || result.error) {
            throw new Error(result.error || 'CLI 未确认成功完成；请核对日志，不会重新生成。');
        }
        return {
            outputPath: result.output_path,
            sourcePath: result.source_path,
            model: null,
            modelEvidence: svg ? 'Codex 编写 SVG 源码，未使用图像模型。' : 'CLI 内置工具未返回具体图像模型或变体。',
            attemptPatch: { threadId: events.threadId, usage: events.usage },
            provenanceExtra: { threadId: events.threadId, usage: events.usage }
        };
    }
});

export const collectCodex = (root, id, options) => codexGenerator.collect(root, id, options);
export const runCodex = (root, id, { status = codexStatus, execute = executeCodex, ...rest } = {}) =>
    codexGenerator.run(root, id, { status, execute, ...rest });

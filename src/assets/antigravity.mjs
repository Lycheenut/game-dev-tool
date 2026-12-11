import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { readJson, saveJson } from './pipeline.mjs';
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

export async function findAntigravity() {
    const configured = process.env.ANTIGRAVITY_EXECUTABLE || process.env.AGY_EXECUTABLE;
    if (configured) return { command: configured, prefix: [] };
    if (process.platform !== 'win32') return { command: 'agy', prefix: [] };
    try {
        const { stdout } = await exec('where.exe', ['agy'], { windowsHide: true });
        for (const file of stdout.trim().split(/\r?\n/)) {
            if (file.toLowerCase().endsWith('.exe')) return { command: file, prefix: [] };
        }
    } catch (error) {
        if (error.code !== 1 && error.code !== 'ENOENT') throw error;
    }
    if (process.env.LOCALAPPDATA) {
        const fallback = path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
        try { await access(fallback); return { command: fallback, prefix: [] }; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    throw new Error('未找到可调用的 Antigravity CLI；安装官方 CLI（agy）或用 ANTIGRAVITY_EXECUTABLE 指定 agy.exe。');
}

export async function antigravityStatus() {
    const cli = await findAntigravity();
    const options = { windowsHide: true, env: { ...process.env }, timeout: 15000 };
    const { stdout: rawVersion } = await exec(cli.command, [...cli.prefix, '--version'], options);
    const trimmed = rawVersion.trim();
    const version = /^(agy|antigravity)/i.test(trimmed) ? trimmed : `agy ${trimmed}`;
    let authenticated = false;
    try {
        const login = await exec(cli.command, [...cli.prefix, 'login', '--status'], options);
        authenticated = !/not signed in/i.test(`${login.stdout ?? ''}\n${login.stderr ?? ''}`);
    } catch {
        authenticated = false;
    }
    return { cli, version, authenticated };
}

export function readAntigravityEvents(contents) {
    const events = contents.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
    const initEvent = events.find((event) => event.event === 'init') ?? null;
    const resultEvent = events.findLast((event) => event.event === 'result')?.result ?? null;
    return {
        conversationId: resultEvent?.conversation_id || initEvent?.conversation_id || null,
        completed: resultEvent?.status === 'SUCCESS',
        failed: resultEvent?.status === 'ERROR' || Boolean(resultEvent?.error),
        error: resultEvent?.error ?? null,
        usage: resultEvent?.usage ?? null,
        structuredOutput: resultEvent?.structured_output && typeof resultEvent.structured_output === 'object' && !Array.isArray(resultEvent.structured_output)
            ? resultEvent.structured_output
            : null,
        response: typeof resultEvent?.response === 'string' ? resultEvent.response : null
    };
}

export function executeAntigravity({ cli, directory, args, timeoutMs = 900000, onSpawn = async () => {} }) {
    return executeCliProcess({ cli, directory, args, env: { ...process.env }, timeoutMs, onSpawn });
}

function parseJsonResponse(text) {
    const trimmed = text.trim();
    const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    const parsed = JSON.parse(fenced ? fenced[1] : trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

export const antigravityGenerator = createCliGenerator({
    id: 'antigravity',
    label: 'Antigravity CLI',
    formats: ['image', 'svg'],
    attemptProvider: 'antigravity-cli',
    provider: (format) => (format === 'svg' ? 'antigravity-svg' : 'antigravity-cli'),
    supportsBatch: true,
    supportsCollect: true,
    notPreparedMessage: '只可运行尚未提交的 Antigravity 任务；请创建新候选。',
    unauthenticatedMessage: '当前进程无法读取 Antigravity 登录；请在普通终端运行 agy login --status，必要时运行 agy login。',
    statusLabels: {
        checking: '检查 Antigravity…',
        ready: 'Antigravity 就绪',
        unready: 'Antigravity 未就绪',
        readyHint: 'Google 登录可用',
        unreadyHint: '请先完成本机 Antigravity CLI 登录（agy login）'
    },
    executable: findAntigravity,
    status: async () => antigravityStatus(),
    buildInvocation({ job, outputPath, svg, references, maskPath, schemaPath }) {
        const promptText = [
            ...(svg ? svgPromptLines(outputPath) : [
                'Generate or edit exactly ONE image using the built-in generate_image tool. Do not call any external image API, use API keys, run scripts, or substitute SVG/programmatic drawing. Do not retry generation.',
                `After generating the image, copy or save the generated image file byte-for-byte to ${outputPath}. Do not resize or repaint it yourself.`
            ]),
            'Only read the attached inputs and write delivery files in this task directory. Do not change game files, approve art, or publish assets.',
            job.prompt,
            ...references.map((reference, index) => `Reference image ${index + 1} (${reference.role}): ${reference.path} — inspect or pass this local file as an input/reference image.`),
            ...(maskPath ? [`Alpha mask image: ${maskPath} — opaque protects original pixels, transparent allows editing. The importer performs the final mask composite. Preserve original framing and dimensions.`] : []),
            'Requested dimensions are a target, not a reason to discard a valid output. Save the original returned image; deterministic import checks dimensions and exports delivery sizes.',
            'Verify the saved file exists. Return JSON: output_path = the saved absolute path; source_path = the actual local file returned by the tool, or null; error = null on successful generation and save.',
            'If generation or saving failed, stop and report error. Never invent a file or a backend model name.'
        ].join('\n');
        const args = [
            '--output-format', 'stream-json',
            '--json-schema', schemaPath,
            '--mode', 'auto',
            '--sandbox',
            '--disable-slash-commands',
            '--print', promptText
        ];
        return { args, promptText, schema: resultSchema };
    },
    async collect({ directory, svg }) {
        const events = readAntigravityEvents(await readFile(path.join(directory, 'cli-events.jsonl'), 'utf8'));
        const resultPath = path.join(directory, 'cli-result.json');
        let result = events.structuredOutput;
        if (result) {
            await saveJson(resultPath, result);
        } else {
            try {
                result = await readJson(resultPath);
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
                if (events.response) {
                    try {
                        result = parseJsonResponse(events.response);
                        if (result) await saveJson(resultPath, result);
                    } catch {
                        result = null;
                    }
                }
            }
        }
        if (!events.completed || events.failed || !result || result.error) {
            throw new Error(result?.error || events.error || 'CLI 未确认成功完成；请核对日志，不会重新生成。');
        }
        return {
            outputPath: result.output_path,
            sourcePath: result.source_path,
            model: null,
            modelEvidence: svg ? 'Antigravity 编写 SVG 源码，未使用图像模型。' : 'CLI 内置工具未返回具体图像模型或变体。',
            attemptPatch: { conversationId: events.conversationId, usage: events.usage },
            provenanceExtra: { conversationId: events.conversationId, usage: events.usage }
        };
    }
});

export const collectAntigravity = (root, id, options) => antigravityGenerator.collect(root, id, options);
export const runAntigravity = (root, id, { status = antigravityStatus, execute = executeAntigravity, ...rest } = {}) =>
    antigravityGenerator.run(root, id, { status, execute, ...rest });

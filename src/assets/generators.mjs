import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeAssetOptions } from './options.mjs';
import { localPath, readJob, checkCurrent } from './pipeline.mjs';
import { createCliGenerator } from './cli-runner.mjs';
import { codexGenerator } from './codex.mjs';
import { antigravityGenerator } from './antigravity.mjs';
import { dreaminaGenerator } from './dreamina.mjs';

const builtinGenerators = [codexGenerator, antigravityGenerator, dreaminaGenerator];

export async function loadProjectAssetConfig(root, opts) {
    if (opts.configFile === false || !opts.configFile) return {};
    const resolved = opts.allowExternalConfig && path.isAbsolute(opts.configFile)
        ? path.resolve(opts.configFile)
        : localPath(root, opts.configFile);
    let info;
    try {
        info = await stat(resolved);
    } catch (error) {
        if (error.code === 'ENOENT') {
            if (opts.requireConfigFile) throw new Error(`未找到生图工具配置文件：${opts.configFile}`);
            return {};
        }
        throw error;
    }
    const mod = await import(`${pathToFileURL(resolved).href}?t=${info.mtimeMs}`);
    let exported = mod.default ?? mod;
    if (typeof exported === 'function') exported = await exported({ root, options: opts });
    if (!exported || typeof exported !== 'object' || Array.isArray(exported)) {
        throw new Error(`生图工具配置文件必须导出对象或返回对象的函数：${opts.configFile}`);
    }
    return exported;
}

export async function resolveCliRegistry(root, options = {}) {
    if (options?.registry) return options.registry;
    const opts = normalizeAssetOptions(options);
    const fileConfig = await loadProjectAssetConfig(root, opts);
    const builtins = {
        codex: true,
        antigravity: true,
        'dreamina-canvas': true,
        ...(fileConfig.builtins && typeof fileConfig.builtins === 'object' ? fileConfig.builtins : {}),
        ...(opts.builtins ?? {})
    };
    const map = new Map();
    for (const generator of builtinGenerators) {
        if (builtins[generator.id] !== false) map.set(generator.id, generator);
    }
    const customEntries = [
        ...(Array.isArray(fileConfig.clis) ? fileConfig.clis : []),
        ...(opts.clis ?? [])
    ];
    for (const entry of customEntries) {
        const generator = typeof entry?.run === 'function' && typeof entry?.providerFor === 'function'
            ? entry
            : createCliGenerator(entry);
        map.set(generator.id, generator);
    }
    const configuredClis = [...map.values()];
    let clis = configuredClis;
    if (opts.detectLocal !== false) {
        const detector = opts.detect ?? ((cli) => (typeof cli.isAvailable === 'function' ? cli.isAvailable() : true));
        const checks = await Promise.all(configuredClis.map(async (cli) => {
            try { return [cli, Boolean(await detector(cli))]; }
            catch { return [cli, false]; }
        }));
        clis = checks.filter(([, available]) => available).map(([cli]) => cli);
    }

    const supportedFormats = ['image', 'svg'];
    const defaultFormat = opts.defaultFormat ?? fileConfig.defaultFormat ?? 'image';
    if (!supportedFormats.includes(defaultFormat)) {
        throw new Error(`默认生成方式不可用：${defaultFormat}`);
    }
    const requestedDefaultRoute = opts.defaultRoute ?? fileConfig.defaultRoute ?? null;
    let defaultRoute = null;
    if (requestedDefaultRoute) {
        if (clis.some((cli) => cli.id === requestedDefaultRoute && cli.formats.includes(defaultFormat))) {
            defaultRoute = requestedDefaultRoute;
        } else if (opts.detectLocal === false) {
            throw new Error(`默认生成工具不可用或不支持 ${defaultFormat}：${requestedDefaultRoute}`);
        } else {
            defaultRoute = clis.find((cli) => cli.formats.includes(defaultFormat))?.id ?? null;
        }
    } else {
        defaultRoute = clis.find((cli) => cli.formats.includes(defaultFormat))?.id ?? null;
    }

    const activeMap = new Map(clis.map((cli) => [cli.id, cli]));
    const get = (id) => activeMap.get(id) ?? null;
    const forFormat = (format) => clis.filter((cli) => cli.formats.includes(format));
    const supports = (id, format) => Boolean(get(id)?.formats.includes(format));
    const getByAttemptProvider = (provider) => configuredClis.find((cli) => cli.attemptProvider === provider) ?? null;
    const getByProvenanceProvider = (provider) => configuredClis.find((cli) => cli.formats.some((format) => cli.providerFor(format) === provider)) ?? null;
    const describe = () => clis.map(({ id, label, formats, hasStatus, supportsCollect, statusLabels }) => ({
        id, label, formats: [...formats], hasStatus, supportsCollect, statusLabels: { ...statusLabels }
    }));

    return {
        clis,
        supportedFormats,
        defaultFormat,
        defaultRoute,
        get,
        forFormat,
        supports,
        getByAttemptProvider,
        getByProvenanceProvider,
        describe
    };
}

export async function allCliStatus(root, options = {}) {
    const registry = await resolveCliRegistry(root, options);
    const entries = await Promise.all(registry.clis.filter((cli) => cli.hasStatus).map(async (cli) => {
        try {
            const result = await cli.checkStatus();
            return [cli.id, {
                authenticated: Boolean(result.authenticated),
                ...(result.version ? { version: result.version } : {}),
                ...(result.error ? { error: result.error } : {})
            }];
        } catch (error) {
            return [cli.id, { authenticated: false, error: error.message }];
        }
    }));
    const providers = Object.fromEntries(entries);
    const primary = providers[registry.defaultRoute] ?? Object.values(providers)[0] ?? { authenticated: true };
    return { ...primary, providers };
}

export async function runCli(root, id, options = {}) {
    const registry = await resolveCliRegistry(root, options);
    const job = await readJob(root, id, options);
    const generator = registry.get(job.spec.route);
    if (!generator) throw new Error(`未注册的生成工具：${job.spec.route}`);
    return generator.run(root, id, { ...options, registry });
}

export async function collectCli(root, id, options = {}) {
    const registry = await resolveCliRegistry(root, options);
    const job = await readJob(root, id, options);
    const generator = registry.getByAttemptProvider(job.attempts.at(-1)?.provider);
    if (!generator || !generator.supportsCollect) throw new Error('此任务没有待收集的 CLI 运行。');
    return generator.collect(root, id, { ...options, registry });
}

export async function runBatch(root, ids, limit, { run, progress = () => {}, ...rest } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || !ids.length || ids.length > limit) {
        throw new Error('batch 必须提供正整数 --limit，任务数不得超过上限。');
    }
    if (new Set(ids).size !== ids.length) throw new Error('批次不能包含重复任务。');
    const registry = await resolveCliRegistry(root, rest);
    const jobs = [];
    for (const id of ids) {
        const job = await readJob(root, id, rest);
        const format = job.spec.format ?? 'image';
        const generator = registry.get(job.spec.route);
        if (!['prepared', 'candidate', 'approved'].includes(job.status)
            || !generator || !generator.supportsBatch || !generator.formats.includes(format)) {
            throw new Error('批次含失败、未知、运行中或非 CLI 任务；先核对原结果。');
        }
        await checkCurrent(root, job, { ...rest, registry });
        jobs.push({ job, generator });
    }
    const results = [];
    for (const { job, generator } of jobs) {
        const runner = run ?? ((r, jobId, opts) => generator.run(r, jobId, opts));
        const result = job.status === 'prepared' ? await runner(root, job.id, { ...rest, registry }) : job;
        results.push(result);
        progress(result);
        if (result.report?.errors.length) throw new Error(`批次停止：${job.id} 未通过规格检查，请先处理候选。`);
    }
    return results;
}

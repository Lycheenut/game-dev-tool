#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readProject, listJobs, buildAssetPrompt, prepare, importCandidate, decide, release, activateRelease, withLock, jobDirectory } from './pipeline.mjs';
import { inspectSliceCandidates, exportSlices } from './slices.mjs';
import { submitComfy, collectComfy } from './providers.mjs';
import { resolveCliRegistry, runCli, collectCli, runBatch } from './generators.mjs';
import { writeReview } from './review.mjs';

try {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: Object.fromEntries([
            ...['root', 'project', 'config', 'slices', 'comfy-subfolder', 'stage', 'format', 'route', 'variant', 'edit', 'mask', 'correction', 'styleReference', 'file', 'origin', 'workflow', 'reviewer', 'note', 'limit'].map((key) => [key, { type: 'string' }]),
            ['master', { type: 'boolean' }],
            ['help', { type: 'boolean', short: 'h' }]
        ])
    });

    const root = path.resolve(values.root || process.cwd());
    const assetOptions = {
        ...(values.project ? { projectName: values.project } : {}),
        ...(values['comfy-subfolder'] ? { comfySubfolder: values['comfy-subfolder'] } : {}),
        ...(values.slices ? { slicesPath: values.slices } : {}),
        ...(values.config ? { configFile: values.config, allowExternalConfig: true, requireConfigFile: true } : {})
    };
    const [command, ...args] = positionals;
    const registry = !command || values.help
        ? await resolveCliRegistry(root, assetOptions).catch(() => resolveCliRegistry(root, { ...assetOptions, configFile: false, requireConfigFile: false }))
        : await resolveCliRegistry(root, assetOptions);
    const routeList = registry.clis.map((cli) => cli.id).join('|') || '(未检测到本地 CLI)';
    const label = values.project ? `${values.project} ` : '';
    const help = `${label}资产生产工具（在项目根目录运行，或通过 --root 指定）
  game-asset-tool list                         清单与最新任务
  game-asset-tool doctor                       检查 token、清单与接入环境
  game-asset-tool prompt <asset>               导出完整提示词，便于复制到网页平台（如 Google Flow）
    [--stage production|explore] [--format image|svg] [--styleReference master] [--edit <job> --correction "..."]
  game-asset-tool prepare <asset>              生成任务包，默认 explore
    --stage production --format image|svg --route ${routeList} --variant 2
    --styleReference master                    可选：附加已批准的类别风格参考
    --edit <job> --mask <png> --correction "仅修改局部细节"
  game-asset-tool run <job>                    按配置调用 CLI 内置出图
  game-asset-tool collect <job>                收集 CLI 已生成结果，不重新出图
  game-asset-tool batch <job...> --limit <次数> 按顺序运行有限任务，遇到问题停止
  game-asset-tool import <job> --file <png> --origin krita|image-tool|external
  game-asset-tool comfy-submit <job> --workflow <api.json>
  game-asset-tool comfy-collect <job>          查询并收集一次，未完成可再次查询
  game-asset-tool approve <job> [--master] [--reviewer "姓名"] [--note "评审说明"]
  game-asset-tool reject <job> --reviewer "姓名" --note "退回原因"
  game-asset-tool release <version> <job...> --reviewer "发布确认人"
  game-asset-tool rollback <version>           切换至已有发布版本
  game-asset-tool slice-inspect <png...>       探测位图 UI 包围盒与可拉伸平直带
  game-asset-tool slice-export [--slices path] 按切分表增量导出非 SVG UI 切片至当前发布版
  game-asset-tool review                       保存只读评审页（开发站点 /dev/assets）

全局选项：--root <dir> --project <name> --config <file> --comfy-subfolder <name>
任务包 .asset-work/jobs/<job>/ 含提示词、参考图与蒙版，可交给 Krita 或外部工具。
配置文件：默认自动读取 art/asset-tool.config.mjs（可用 --config 指定）。
环境变量：可选 CODEX_EXECUTABLE、ANTIGRAVITY_EXECUTABLE、DREAMINA_CANVAS_EXECUTABLE、COMFYUI_URL。CLI 使用现有登录状态，不读取 API 密钥。
相同配方复用现有任务；新候选用 --variant。批次必须明确次数上限，没有自动重试。`;

    if (!command || values.help) {
        console.log(help);
    } else if (command === 'list') {
        const project = await readProject(root, { ...assetOptions, registry });
        const jobs = await listJobs(root, assetOptions);
        for (const asset of project.assets) {
            const job = jobs.filter((entry) => entry.spec.assetId === asset.id).at(-1);
            console.log(`${asset.id}\t${asset.name}\t${asset.format ?? 'image'}\t${job?.status ?? '未开始'}${job ? '\t' + job.id : ''}`);
        }
    } else if (command === 'prompt') {
        const project = await readProject(root, { ...assetOptions, registry });
        const asset = project.assets.find((entry) => entry.id === args[0]);
        if (!asset) throw new Error(`未知资产：${args[0]}`);
        const profile = project.profiles[asset.profile];
        const stage = values.stage ?? 'production';
        if (!['explore', 'production'].includes(stage)) throw new Error('stage 只能是 explore 或 production。');
        const format = values.format ?? asset.format ?? 'image';
        if (!['image', 'svg'].includes(format)) throw new Error('图像类型只能是 image 或 svg。');
        const references = [];
        if (values.edit) references.push({ role: 'edit-target' });
        if (values.styleReference === 'master') {
            if (!project.masters[profile.style]) throw new Error('此类别尚无已批准的风格参考图。');
            references.push({ role: 'style-reference' });
        }
        console.log(buildAssetPrompt({
            asset,
            profile,
            profileLabel: profile.label ?? assetOptions.profileLabels?.[asset.profile] ?? asset.profile,
            colors: project.colors,
            stage,
            format,
            references,
            correction: values.correction ?? '',
            includeFormatRules: true
        }));
    } else if (command === 'slice-inspect') {
        if (!args.length) throw new Error('slice-inspect 需要至少一个 PNG 图片路径。');
        for (const fileArg of args) {
            const fullPath = path.resolve(root, fileArg);
            const info = await inspectSliceCandidates(await readFile(fullPath));
            console.log(`=== ${fileArg} (${info.width}x${info.height}) ===`);
            if (!info.visibleCrop) {
                console.log('  空画布（全透明）');
                continue;
            }
            console.log(`  visibleCrop: x=${info.visibleCrop.x}, y=${info.visibleCrop.y}, width=${info.visibleCrop.width}, height=${info.visibleCrop.height}`);
            if (info.opaqueBbox) {
                console.log(`  opaqueBbox:  x=${info.opaqueBbox.x}, y=${info.opaqueBbox.y}, width=${info.opaqueBbox.width}, height=${info.opaqueBbox.height}`);
            }
            console.log(`  horizontalFlatSpans: ${JSON.stringify(info.horizontalFlatSpans)}`);
            console.log(`  verticalFlatSpans:   ${JSON.stringify(info.verticalFlatSpans)}`);
        }
    } else if (command === 'doctor') {
        const project = await readProject(root, { ...assetOptions, registry });
        console.log(`YAML 与清单通过：${project.assets.length} 项；母版 ${Object.keys(project.masters).length} 组。`);
        if (!registry.clis.length) {
            console.log('未在本地检测到可用生图 CLI（默认探测：antigravity、codex、dreamina-canvas）；可通过网页工作台“复制提示词”或 game-asset-tool prompt 导出提示词。');
        }
        for (const cli of registry.clis) {
            if (!cli.hasStatus) {
                console.log(`${cli.label}（${cli.id}）：已注册（${cli.formats.join('/')}，无状态检测）`);
                continue;
            }
            try {
                const status = await cli.checkStatus();
                console.log(`${cli.label}（${cli.id}）：${status.version ?? '已定位'}；登录：${status.authenticated ? '可用' : '当前进程不可用，请在普通终端核对登录'}`);
            } catch (error) { console.log(`${cli.label}（${cli.id}）：${error.message}`); }
        }
        try {
            const response = await fetch(`${(process.env.COMFYUI_URL || 'http://127.0.0.1:8188').replace(/\/$/, '')}/system_stats`, { signal: AbortSignal.timeout(3000) });
            console.log(`ComfyUI：${response.ok ? '可连接（模型兼容性需另行验证）' : '响应异常'}`);
        } catch { console.log('ComfyUI：未连接；仍可使用 Krita 手动返修后导入。'); }
    } else {
        const perform = async () => {
            const callOptions = { ...assetOptions, registry };
            switch (command) {
                case 'prepare': return prepare(root, args[0], { ...values, ...callOptions });
                case 'run': return runCli(root, args[0], callOptions);
                case 'collect': return collectCli(root, args[0], callOptions);
                case 'batch': return runBatch(root, args, Number(values.limit), { progress: (job) => console.log(`${job.id}: ${job.status}`), ...callOptions });
                case 'import': {
                    if (!values.file || !['krita', 'image-tool', 'external'].includes(values.origin ?? 'external')) throw new Error('import 需要 --file，origin 为 krita、image-tool 或 external。');
                    return importCandidate(root, args[0], await readFile(path.resolve(root, values.file)), { provider: values.origin ?? 'external', model: null }, assetOptions);
                }
                case 'comfy-submit':
                    if (!values.workflow) throw new Error('请提供 --workflow API 工作流文件。');
                    return submitComfy(root, args[0], path.resolve(root, values.workflow), assetOptions);
                case 'comfy-collect': return collectComfy(root, args[0], assetOptions);
                case 'approve':
                case 'reject': return decide(root, args[0], { ...values, ...assetOptions, reject: command === 'reject' });
                case 'release': return release(root, args[0], args.slice(1), values.reviewer, assetOptions);
                case 'rollback': return activateRelease(root, args[0], assetOptions);
                case 'slice-export': return exportSlices(root, assetOptions);
                case 'review': return writeReview(root, assetOptions);
                default: throw new Error(`未知命令：${command}；使用 --help 查看说明。`);
            }
        };
        const result = ['run', 'batch'].includes(command) ? await perform() : await withLock(root, perform, assetOptions);
        for (const entry of Array.isArray(result) ? result : [result]) {
            if (typeof entry === 'string') console.log(entry);
            else if (entry.id) console.log(`${entry.id}\n状态：${entry.status}\n任务包：${jobDirectory(root, entry.id, assetOptions)}${entry.report?.errors.length ? '\n检查未通过：' + entry.report.errors.join('；') : ''}`);
            else if (Array.isArray(entry.exported)) console.log(`已同步 ${entry.exported.length} 项 UI 切片至版本：${entry.version}${entry.skipped.length ? `（跳过未发布：${entry.skipped.join(', ')}）` : ''}`);
            else console.log(`已激活资产版本：${entry.version}`);
        }
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}

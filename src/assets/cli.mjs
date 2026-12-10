#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readProject, listJobs, prepare, importCandidate, decide, release, activateRelease, withLock, jobDirectory } from './pipeline.mjs';
import { submitComfy, collectComfy } from './providers.mjs';
import { runCodex, collectCodex, codexStatus } from './codex.mjs';
import { writeReview } from './review.mjs';

try {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: Object.fromEntries([
            ...['root', 'project', 'comfy-subfolder', 'stage', 'route', 'variant', 'edit', 'mask', 'correction', 'styleReference', 'file', 'origin', 'workflow', 'reviewer', 'note', 'limit'].map((key) => [key, { type: 'string' }]),
            ['master', { type: 'boolean' }],
            ['help', { type: 'boolean', short: 'h' }]
        ])
    });

    const root = path.resolve(values.root || process.cwd());
    const assetOptions = {
        ...(values.project ? { projectName: values.project } : {}),
        ...(values['comfy-subfolder'] ? { comfySubfolder: values['comfy-subfolder'] } : {})
    };
    const label = values.project ? `${values.project} ` : '';
    const help = `${label}资产生产工具（在项目根目录运行，或通过 --root 指定）
  game-asset-tool list                         清单与最新任务
  game-asset-tool doctor                       检查 token、清单与接入环境
  game-asset-tool prepare <asset>              生成任务包，默认 explore
    --stage production --route codex|svg --variant 2
    --styleReference master                    可选：附加已批准的类别风格参考
    --edit <job> --mask <png> --correction "仅修改局部细节"
  game-asset-tool run <job>                    Codex CLI 内置出图（使用 Codex 额度）
  game-asset-tool collect <job>                收集 CLI 已生成结果，不重新出图
  game-asset-tool batch <job...> --limit <次数> 按顺序运行有限任务，遇到问题停止
  game-asset-tool import <job> --file <png> --origin krita|image-tool|external
  game-asset-tool comfy-submit <job> --workflow <api.json>
  game-asset-tool comfy-collect <job>          查询并收集一次，未完成可再次查询
  game-asset-tool approve <job> [--master] [--reviewer "姓名"] [--note "评审说明"]
  game-asset-tool reject <job> --reviewer "姓名" --note "退回原因"
  game-asset-tool release <version> <job...> --reviewer "发布确认人"
  game-asset-tool rollback <version>           切换至已有发布版本
  game-asset-tool review                       保存只读评审页（开发站点 /dev/assets）

全局选项：--root <dir> --project <name> --comfy-subfolder <name>
任务包 .asset-work/jobs/<job>/ 含提示词、参考图与蒙版，可交给 Krita 或外部工具。
环境变量：可选 CODEX_EXECUTABLE、COMFYUI_URL。CLI 使用现有 ChatGPT 登录，不读取 API 密钥。
相同配方复用现有任务；新候选用 --variant。批次必须明确次数上限，没有自动重试。`;

    const [command, ...args] = positionals;
    if (!command || values.help) {
        console.log(help);
    } else if (command === 'list') {
        const project = await readProject(root, assetOptions);
        const jobs = await listJobs(root, assetOptions);
        for (const asset of project.assets) {
            const job = jobs.filter((entry) => entry.spec.assetId === asset.id).at(-1);
            console.log(`${asset.id}\t${asset.name}\t${asset.route}\t${job?.status ?? '未开始'}${job ? '\t' + job.id : ''}`);
        }
    } else if (command === 'doctor') {
        const project = await readProject(root, assetOptions);
        console.log(`YAML 与清单通过：${project.assets.length} 项；母版 ${Object.keys(project.masters).length} 组。`);
        try {
            const cli = await codexStatus();
            console.log(`${cli.version}；ChatGPT 登录：${cli.authenticated ? '可用' : '当前进程不可用，请在普通终端核对 codex login status'}`);
        } catch (error) { console.log(`Codex CLI：${error.message}`); }
        try {
            const response = await fetch(`${(process.env.COMFYUI_URL || 'http://127.0.0.1:8188').replace(/\/$/, '')}/system_stats`, { signal: AbortSignal.timeout(3000) });
            console.log(`ComfyUI：${response.ok ? '可连接（模型兼容性需另行验证）' : '响应异常'}`);
        } catch { console.log('ComfyUI：未连接；仍可使用 Krita 手动返修后导入。'); }
    } else {
        const perform = async () => {
            switch (command) {
                case 'prepare': return prepare(root, args[0], { ...values, ...assetOptions });
                case 'run': return runCodex(root, args[0], assetOptions);
                case 'collect': return collectCodex(root, args[0], assetOptions);
                case 'batch': {
                    const { runBatch } = await import('./codex.mjs');
                    return runBatch(root, args, Number(values.limit), { progress: (job) => console.log(`${job.id}: ${job.status}`), ...assetOptions });
                }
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
                case 'review': return writeReview(root, assetOptions);
                default: throw new Error(`未知命令：${command}；使用 --help 查看说明。`);
            }
        };
        const result = ['run', 'batch'].includes(command) ? await perform() : await withLock(root, perform, assetOptions);
        for (const entry of Array.isArray(result) ? result : [result]) {
            if (typeof entry === 'string') console.log(entry);
            else if (entry.id) console.log(`${entry.id}\n状态：${entry.status}\n任务包：${jobDirectory(root, entry.id, assetOptions)}${entry.report?.errors.length ? '\n检查未通过：' + entry.report.errors.join('；') : ''}`);
            else console.log(`已激活资产版本：${entry.version}`);
        }
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}

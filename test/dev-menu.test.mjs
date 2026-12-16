import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

import { createDevToolsMiddleware } from '../src/node.mjs';
import { field, step } from '../src/design/index.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createDomStub() {
    class FakeElement {
        constructor(tagName) {
            this.tagName = tagName.toUpperCase();
            this.className = '';
            this.textContent = '';
            this.href = '';
            this.attributes = {};
            this.children = [];
        }
        setAttribute(name, value) {
            this.attributes[name] = String(value);
        }
        append(...nodes) {
            this.children.push(...nodes);
        }
        replaceChildren(...nodes) {
            this.children = [...nodes];
        }
    }
    const prevDocument = globalThis.document;
    globalThis.document = {
        createElement(tag) {
            return new FakeElement(tag);
        }
    };
    return {
        FakeElement,
        createContainer() {
            return new FakeElement('div');
        },
        restore() {
            globalThis.document = prevDocument;
        }
    };
}

function collectNodes(root, predicate, results = []) {
    if (predicate(root)) results.push(root);
    for (const child of root.children ?? []) {
        if (typeof child === 'object' && child !== null) collectNodes(child, predicate, results);
    }
    return results;
}

async function loadDevMenuModule(t) {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'game-dev-tool-menu-'));
    t.after(async () => {
        await rm(tempDir, { recursive: true, force: true });
    });
    const transpile = async (filename, transform = (code) => code) => {
        const source = transform(await readFile(path.join(projectRoot, 'src', filename), 'utf8'));
        const { outputText } = ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.ES2020,
                target: ts.ScriptTarget.ES2020,
                useDefineForClassFields: true
            }
        });
        const outFile = path.join(tempDir, filename.replace(/\.ts$/, '.mjs'));
        await writeFile(outFile, outputText, 'utf8');
        return outFile;
    };
    await transpile('ConfigTool.ts');
    const devMenuFile = await transpile('DevMenu.ts', (code) => code.replace("'./ConfigTool'", "'./ConfigTool.mjs'"));
    return import(pathToFileURL(devMenuFile).href);
}

test('dev menu renders visible tools, filters devOnly in prod, and supports custom tool injection', async (t) => {
    const {
        createDevTools,
        createConfigToolEntry,
        createDesignWorkbookEntry,
        createAssetWorkbenchEntry
    } = await loadDevMenuModule(t);

    const dom = createDomStub();
    t.after(() => dom.restore());

    const prodTools = createDevTools({
        basePath: '/dev',
        title: '测试工具箱',
        summary: '工具汇总',
        isDev: false,
        tools: [
            createConfigToolEntry(),
            createDesignWorkbookEntry(),
            createAssetWorkbenchEntry()
        ]
    });

    let simulatorMounted = 0;
    let simulatorDestroyed = 0;
    prodTools.register({
        id: 'battle-simulator',
        label: '战斗模拟器',
        path: '/dev/sim/',
        description: '回放与调试战斗状态',
        mount({ container, pathname, menuPath }) {
            simulatorMounted += 1;
            const node = dom.createContainer();
            node.textContent = `sim:${pathname}:${menuPath}`;
            container.replaceChildren(node);
            return {
                destroy() {
                    simulatorDestroyed += 1;
                }
            };
        }
    });

    const container = dom.createContainer();
    assert.equal(prodTools.matches('/dev'), true);
    assert.equal(prodTools.matches('/dev/sim'), true);
    assert.equal(prodTools.matches('/dev/design'), false);
    assert.equal(prodTools.matches('/'), false);

    assert.equal(await prodTools.mount(container, '/dev/'), true);
    const sections = collectNodes(container, (node) => node.tagName === 'SECTION');
    assert.equal(sections.length, 2);
    assert.equal(sections[0].className, 'dev-menu__section dev-menu__section--builtin');
    assert.equal(sections[1].className, 'dev-menu__section dev-menu__section--injected');
    assert.deepEqual(
        collectNodes(sections[0], (node) => node.tagName === 'A').map((link) => [link.textContent, link.href]),
        [['配置工具', '/dev/config']]
    );
    assert.deepEqual(
        collectNodes(sections[1], (node) => node.tagName === 'A').map((link) => [link.textContent, link.href]),
        [['战斗模拟器', '/dev/sim']]
    );

    const links = collectNodes(container, (node) => node.tagName === 'A');
    assert.deepEqual(links.map((link) => [link.textContent, link.href]), [
        ['配置工具', '/dev/config'],
        ['战斗模拟器', '/dev/sim']
    ]);
    const descriptions = collectNodes(container, (node) => node.className === 'dev-menu__item-desc');
    assert.deepEqual(descriptions.map((item) => item.textContent), ['回放与调试战斗状态']);

    assert.equal(await prodTools.mount(container, '/dev/sim'), true);
    assert.equal(simulatorMounted, 1);
    assert.equal(container.children[0].textContent, 'sim:/dev/sim:/dev');

    assert.equal(await prodTools.mount(container, '/unknown'), false);
    assert.equal(simulatorDestroyed, 1);
});

test('dev menu places built-in tools on top and injected tools below regardless of registration order, and renders empty states', async (t) => {
    const {
        mountDevMenu,
        createConfigToolEntry,
        createAssetWorkbenchEntry
    } = await loadDevMenuModule(t);

    const dom = createDomStub();
    t.after(() => dom.restore());

    const container = dom.createContainer();
    mountDevMenu({
        container,
        tools: [
            { id: 'host-profiler', label: '性能采样', path: '/dev/profiler' },
            createConfigToolEntry(),
            createAssetWorkbenchEntry()
        ],
        builtinSection: { title: '内置模块', summary: '框架自带' },
        injectedSection: { title: '业务扩展', emptyText: '无扩展' }
    });

    const sections = collectNodes(container, (node) => node.tagName === 'SECTION');
    assert.equal(sections.length, 2);
    assert.equal(collectNodes(sections[0], (node) => node.className === 'dev-menu__section-title')[0].textContent, '内置模块');
    assert.equal(collectNodes(sections[0], (node) => node.className === 'count-pill')[0].textContent, '2');
    assert.deepEqual(
        collectNodes(sections[0], (node) => node.tagName === 'A').map((link) => link.textContent),
        ['配置工具', '资产工作台']
    );
    assert.equal(collectNodes(sections[1], (node) => node.className === 'dev-menu__section-title')[0].textContent, '业务扩展');
    assert.equal(collectNodes(sections[1], (node) => node.className === 'count-pill')[0].textContent, '1');
    assert.deepEqual(
        collectNodes(sections[1], (node) => node.tagName === 'A').map((link) => link.textContent),
        ['性能采样']
    );

    const emptyContainer = dom.createContainer();
    mountDevMenu({
        container: emptyContainer,
        tools: [createConfigToolEntry()],
        injectedSection: { emptyText: '暂未注入' }
    });
    const emptySections = collectNodes(emptyContainer, (node) => node.tagName === 'SECTION');
    assert.equal(collectNodes(emptySections[0], (node) => node.className === 'dev-menu__empty').length, 0);
    assert.deepEqual(
        collectNodes(emptySections[1], (node) => node.className === 'dev-menu__empty').map((node) => node.textContent),
        ['暂未注入']
    );
});

test('dev tools controller enables devOnly tools when isDev is true and replaces duplicate ids', async (t) => {
    const {
        createDevTools,
        createConfigToolEntry,
        createDesignWorkbookEntry,
        createAssetWorkbenchEntry
    } = await loadDevMenuModule(t);

    const devTools = createDevTools({
        isDev: true,
        tools: [
            createConfigToolEntry(),
            createDesignWorkbookEntry(),
            createAssetWorkbenchEntry()
        ]
    });
    devTools.register({ id: 'design', label: '自定义作业本', path: '/dev/design', devOnly: true });
    assert.deepEqual(devTools.getVisibleTools().map((tool) => tool.label), ['配置工具', '自定义作业本', '资产工作台']);
    assert.equal(devTools.matches('/dev/design'), true);
    assert.equal(devTools.matches('/dev/assets/edit'), true);
});

test('unified middleware serves shared style, config, design workbook and asset workbench together', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'game-dev-tool-unified-'));
    t.after(async () => {
        await rm(root, { recursive: true, force: true });
    });

    await mkdir(path.join(root, 'public/config'), { recursive: true });
    await writeFile(path.join(root, 'public/config/manifest.json'), '{"modules":{}}\n', 'utf8');
    await writeFile(path.join(root, 'public/config/schema.json'), '{"version":1,"tables":{},"constants":{},"structures":{},"enums":{}}\n', 'utf8');
    await mkdir(path.join(root, 'docs/design/workbooks'), { recursive: true });
    await writeFile(path.join(root, 'docs/design/workbooks/notes.json'), '{"version":1,"title":"Notes","sources":[],"records":[]}\n', 'utf8');
    await mkdir(path.join(root, 'art'), { recursive: true });
    await writeFile(path.join(root, 'DESIGN.md'), '---\ncolors:\n  primary: "#63BDE6"\n---\n', 'utf8');
    await writeFile(path.join(root, 'art/catalog.json'), '{"version":1,"profiles":{},"assets":[]}\n', 'utf8');

    const middleware = createDevToolsMiddleware({
        root,
        design: {
            books: {
                notes: { label: 'Notes', libraryTitle: 'Notes', rootKind: 'note' }
            },
            templates: {
                note: {
                    label: 'Note',
                    group: 'notes',
                    steps: [step('main', 'Main', 'Goal', [field('name', 'Name', 'Hint', 'text')])]
                }
            }
        }
    });

    const server = createServer((req, res) => middleware(req, res, () => { res.statusCode = 404; res.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const origin = `http://127.0.0.1:${server.address().port}`;

    assert.equal((await fetch(origin + '/__game-dev-tool/style.css')).status, 200);
    assert.equal((await fetch(origin + '/__config-tool/api/config')).status, 200);
    assert.equal((await fetch(origin + '/dev/design')).status, 200);
    assert.equal((await fetch(origin + '/dev/design/api?book=notes')).status, 200);
    assert.equal((await fetch(origin + '/dev/assets')).status, 200);
    assert.equal((await fetch(origin + '/dev/assets/api/editor')).status, 200);
});

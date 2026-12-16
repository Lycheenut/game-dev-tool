import {
    newConfigTool,
    type ConfigToolCodegenRequestOptions
} from './ConfigTool';

export type DevToolSource = 'builtin' | 'injected';

export interface DevToolHandle {
    destroy?(): void;
}

export interface DevToolMountContext {
    container: HTMLElement;
    pathname: string;
    menuPath: string;
    tool: DevToolDefinition;
}

export interface DevToolDefinition {
    id: string;
    label: string;
    path: string;
    description?: string;
    devOnly?: boolean;
    hidden?: boolean;
    source?: DevToolSource;
    mount?: (context: DevToolMountContext) => void | DevToolHandle | Promise<void | DevToolHandle>;
}

export interface DevMenuSectionOptions {
    title?: string;
    summary?: string;
    emptyText?: string;
}

export interface DevMenuOptions {
    container: HTMLElement;
    title?: string;
    summary?: string;
    tools: DevToolDefinition[];
    isDev?: boolean;
    builtinSection?: DevMenuSectionOptions;
    injectedSection?: DevMenuSectionOptions;
}

export interface DevToolsOptions {
    basePath?: string;
    title?: string;
    summary?: string;
    isDev?: boolean;
    tools?: DevToolDefinition[];
    builtinSection?: DevMenuSectionOptions;
    injectedSection?: DevMenuSectionOptions;
}

export interface DevToolsController {
    readonly basePath: string;
    register(tool: DevToolDefinition): void;
    getTools(): DevToolDefinition[];
    getVisibleTools(): DevToolDefinition[];
    matches(pathname: string): boolean;
    isMenuRoute(pathname: string): boolean;
    findTool(pathname: string): DevToolDefinition | undefined;
    mount(container: HTMLElement, pathname?: string): Promise<boolean>;
    destroy(): void;
}

export interface ConfigToolEntryOptions {
    id?: string;
    label?: string;
    path?: string;
    description?: string;
    devOnly?: boolean;
    hidden?: boolean;
    source?: DevToolSource;
    configPath?: string;
    codegen?: boolean | ConfigToolCodegenRequestOptions;
}

export interface StaticRouteToolEntryOptions {
    id?: string;
    label?: string;
    path?: string;
    description?: string;
    devOnly?: boolean;
    hidden?: boolean;
    source?: DevToolSource;
}

function normalizeRoutePath(pathname: string): string {
    const trimmed = pathname.trim();
    if (!trimmed) {
        return '/';
    }
    const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    return withLeadingSlash.replace(/\/+$/, '') || '/';
}

function normalizeToolDefinition(tool: DevToolDefinition): DevToolDefinition {
    const id = tool.id?.trim();
    const label = tool.label?.trim();
    const routePath = tool.path?.trim();
    if (!id) {
        throw new Error('Dev tool definition requires a non-empty id.');
    }
    if (!label) {
        throw new Error(`Dev tool "${id}" requires a non-empty label.`);
    }
    if (!routePath) {
        throw new Error(`Dev tool "${id}" requires a non-empty path.`);
    }
    return {
        ...tool,
        id,
        label,
        path: normalizeRoutePath(routePath),
        source: tool.source ?? 'injected'
    };
}

function isToolVisible(tool: DevToolDefinition, isDev: boolean): boolean {
    if (tool.hidden) {
        return false;
    }
    if (tool.devOnly && !isDev) {
        return false;
    }
    return true;
}

function createElement<K extends keyof HTMLElementTagNameMap>(
    tagName: K,
    className = '',
    text?: string
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tagName);
    if (className) {
        node.className = className;
    }
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
}

const BUILTIN_SECTION_DEFAULTS: Required<DevMenuSectionOptions> = {
    title: '内置工具',
    summary: '框架提供的基础开发与调试工具',
    emptyText: '当前环境暂无可用的内置工具'
};

const INJECTED_SECTION_DEFAULTS: Required<DevMenuSectionOptions> = {
    title: '自定义工具',
    summary: '按项目需求注册的扩展工具',
    emptyText: '暂无自定义功能，可通过 register() 注册自定义工具'
};

function createToolCard(tool: DevToolDefinition): HTMLElement {
    const item = createElement('article', 'dev-menu__item');
    const head = createElement('div', 'dev-menu__item-head');
    const link = createElement('a', 'route-link', tool.label);
    link.href = tool.path;
    const routePath = createElement('span', 'dev-menu__item-path', tool.path);
    head.append(link, routePath);
    item.append(head);
    if (tool.description) {
        item.append(createElement('p', 'dev-menu__item-desc', tool.description));
    }
    return item;
}

function renderMenuSection(
    kind: DevToolSource,
    tools: DevToolDefinition[],
    defaults: Required<DevMenuSectionOptions>,
    overrides?: DevMenuSectionOptions
): HTMLElement {
    const titleText = overrides?.title ?? defaults.title;
    const summaryText = overrides?.summary ?? defaults.summary;
    const emptyText = overrides?.emptyText ?? defaults.emptyText;

    const section = createElement('section', `dev-menu__section dev-menu__section--${kind}`);
    section.setAttribute('aria-label', titleText);

    const sectionHead = createElement('div', 'dev-menu__section-head');
    const titleRow = createElement('div', 'dev-menu__section-title-row');
    titleRow.append(
        createElement('h2', 'dev-menu__section-title', titleText),
        createElement('span', 'count-pill', String(tools.length))
    );
    sectionHead.append(titleRow);
    if (summaryText) {
        sectionHead.append(createElement('p', 'dev-menu__section-summary', summaryText));
    }
    section.append(sectionHead);

    if (tools.length > 0) {
        const actions = createElement('nav', 'dev-menu__actions');
        actions.setAttribute('aria-label', titleText);
        for (const tool of tools) {
            actions.append(createToolCard(tool));
        }
        section.append(actions);
    } else {
        section.append(createElement('p', 'dev-menu__empty', emptyText));
    }

    return section;
}

/**
 * Renders the development tool menu shell split into framework built-in tools (top)
 * and caller-injected tools (bottom).
 */
export function mountDevMenu(options: DevMenuOptions): void {
    const isDev = options.isDev ?? true;
    const shell = createElement('main', 'dev-menu');
    const container = createElement('div', 'dev-menu__shell');
    const header = createElement('header', 'dev-menu__header');
    header.append(
        createElement('h1', 'dev-menu__title', options.title ?? '开发工具'),
        createElement('p', 'dev-menu__summary', options.summary ?? '项目开发与调试工具入口')
    );

    const visibleTools = options.tools
        .map((rawTool) => normalizeToolDefinition(rawTool))
        .filter((tool) => isToolVisible(tool, isDev));

    const builtinTools = visibleTools.filter((tool) => tool.source === 'builtin');
    const injectedTools = visibleTools.filter((tool) => tool.source !== 'builtin');

    const sections = createElement('div', 'dev-menu__sections');
    sections.append(
        renderMenuSection('builtin', builtinTools, BUILTIN_SECTION_DEFAULTS, options.builtinSection),
        renderMenuSection('injected', injectedTools, INJECTED_SECTION_DEFAULTS, options.injectedSection)
    );

    container.append(header, sections);
    shell.append(container);
    options.container.replaceChildren(shell);
}

/**
 * Creates a registry and router controller for built-in and host-injected dev tools.
 */
export function createDevTools(options: DevToolsOptions = {}): DevToolsController {
    const basePath = normalizeRoutePath(options.basePath ?? '/dev');
    const isDev = options.isDev ?? true;
    const tools: DevToolDefinition[] = [];
    let activeHandle: DevToolHandle | null = null;

    const register = (tool: DevToolDefinition): void => {
        const normalized = normalizeToolDefinition(tool);
        const existingIndex = tools.findIndex((item) => item.id === normalized.id);
        if (existingIndex >= 0) {
            tools[existingIndex] = normalized;
        } else {
            tools.push(normalized);
        }
    };

    for (const tool of options.tools ?? []) {
        register(tool);
    }

    const getTools = (): DevToolDefinition[] => tools.map((tool) => ({ ...tool }));
    const getVisibleTools = (): DevToolDefinition[] =>
        tools.filter((tool) => isToolVisible(tool, isDev)).map((tool) => ({ ...tool }));

    const isMenuRoute = (pathname: string): boolean => normalizeRoutePath(pathname) === basePath;

    const findTool = (pathname: string): DevToolDefinition | undefined => {
        const route = normalizeRoutePath(pathname);
        let bestMatch: DevToolDefinition | undefined;
        for (const tool of tools) {
            if (!isToolVisible(tool, isDev)) {
                continue;
            }
            if (route === tool.path || route.startsWith(`${tool.path}/`)) {
                if (!bestMatch || tool.path.length > bestMatch.path.length) {
                    bestMatch = tool;
                }
            }
        }
        return bestMatch ? { ...bestMatch } : undefined;
    };

    const matches = (pathname: string): boolean => {
        return isMenuRoute(pathname) || Boolean(findTool(pathname));
    };

    const destroy = (): void => {
        activeHandle?.destroy?.();
        activeHandle = null;
    };

    const mount = async (container: HTMLElement, pathname = window.location.pathname): Promise<boolean> => {
        destroy();
        const route = normalizeRoutePath(pathname);
        if (route === basePath) {
            mountDevMenu({
                container,
                title: options.title,
                summary: options.summary,
                tools,
                isDev,
                builtinSection: options.builtinSection,
                injectedSection: options.injectedSection
            });
            return true;
        }
        const tool = findTool(route);
        if (!tool?.mount) {
            return false;
        }
        const handle = await tool.mount({
            container,
            pathname: route,
            menuPath: basePath,
            tool
        });
        if (handle && typeof handle === 'object') {
            activeHandle = handle;
        }
        return true;
    };

    return {
        basePath,
        register,
        getTools,
        getVisibleTools,
        matches,
        isMenuRoute,
        findTool,
        mount,
        destroy
    };
}

/**
 * Built-in tool entry for the configuration editor.
 */
export function createConfigToolEntry(options: ConfigToolEntryOptions = {}): DevToolDefinition {
    return {
        id: options.id ?? 'config',
        label: options.label ?? '配置工具',
        path: options.path ?? '/dev/config',
        description: options.description,
        devOnly: options.devOnly,
        hidden: options.hidden,
        source: options.source ?? 'builtin',
        mount({ container }) {
            const handle = newConfigTool({
                container,
                path: options.configPath ?? '/config',
                codegen: options.codegen
            });
            void handle.load();
            return handle;
        }
    };
}

/**
 * Built-in server-rendered tool entry for the design workbook.
 */
export function createDesignWorkbookEntry(options: StaticRouteToolEntryOptions = {}): DevToolDefinition {
    return {
        id: options.id ?? 'design',
        label: options.label ?? '设定作业本',
        path: options.path ?? '/dev/design',
        description: options.description,
        devOnly: options.devOnly ?? true,
        hidden: options.hidden,
        source: options.source ?? 'builtin'
    };
}

/**
 * Built-in server-rendered tool entry for the asset workbench & review page.
 */
export function createAssetWorkbenchEntry(options: StaticRouteToolEntryOptions = {}): DevToolDefinition {
    return {
        id: options.id ?? 'assets',
        label: options.label ?? '资产工作台',
        path: options.path ?? '/dev/assets',
        description: options.description,
        devOnly: options.devOnly ?? true,
        hidden: options.hidden,
        source: options.source ?? 'builtin'
    };
}

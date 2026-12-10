import {
    newConfigTool,
    type ConfigToolCodegenRequestOptions
} from './ConfigTool';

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
    mount?: (context: DevToolMountContext) => void | DevToolHandle | Promise<void | DevToolHandle>;
}

export interface DevMenuOptions {
    container: HTMLElement;
    title?: string;
    summary?: string;
    tools: DevToolDefinition[];
    isDev?: boolean;
}

export interface DevToolsOptions {
    basePath?: string;
    title?: string;
    summary?: string;
    isDev?: boolean;
    tools?: DevToolDefinition[];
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
        path: normalizeRoutePath(routePath)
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

/**
 * Renders the development tool menu shell and links for each visible tool.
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

    const actions = createElement('nav', 'dev-menu__actions');
    actions.setAttribute('aria-label', options.title ?? '开发工具');
    for (const rawTool of options.tools) {
        const tool = normalizeToolDefinition(rawTool);
        if (!isToolVisible(tool, isDev)) {
            continue;
        }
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
        actions.append(item);
    }

    container.append(header, actions);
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
                isDev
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
        hidden: options.hidden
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
        hidden: options.hidden
    };
}

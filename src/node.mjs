import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createConfigToolMiddleware } from './nodeMiddleware.mjs';
import { createDesignMiddleware, designWorkbookPlugin } from './design/server.mjs';
import { createEditorMiddleware } from './assets/editor.mjs';
import { assetReviewPlugin } from './assets/review.mjs';

const styleFilePath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../style.css');

export function createStyleMiddleware(stylePath = '/__game-dev-tool/style.css') {
    const normalizedPath = (stylePath.startsWith('/') ? stylePath : `/${stylePath}`).replace(/\/$/, '');
    return async (request, response, next) => {
        const pathname = (request.url?.split('?')[0] || '/').replace(/\/$/, '') || '/';
        if (request.method === 'GET' && pathname === normalizedPath) {
            response.setHeader('Cache-Control', 'no-store');
            response.setHeader('Content-Type', 'text/css; charset=utf-8');
            response.end(await readFile(styleFilePath, 'utf8'));
            return;
        }
        return next?.();
    };
}

function composeMiddlewares(middlewares) {
    return async (request, response, next) => {
        let index = 0;
        const dispatch = async () => {
            if (response.writableEnded) return;
            const current = middlewares[index++];
            if (!current) return next?.();
            await current(request, response, dispatch);
        };
        await dispatch();
    };
}

export function createDevToolsMiddleware(options = {}) {
    const root = path.resolve(options.root ?? process.cwd());
    const stylePath = options.stylePath ?? '/__game-dev-tool/style.css';
    const middlewares = [createStyleMiddleware(stylePath)];

    if (options.config !== false) {
        const configOptions = options.config && typeof options.config === 'object' ? options.config : {};
        middlewares.push(createConfigToolMiddleware({
            configRoot: path.join(root, 'public/config'),
            ...configOptions
        }));
    }

    if (options.design && options.design !== false) {
        const designOptions = options.design.config
            ? { root, styleHref: stylePath, ...options.design }
            : { root, styleHref: stylePath, config: options.design };
        middlewares.push(createDesignMiddleware(designOptions));
    }

    if (options.assets !== false) {
        const assetOptions = options.assets && typeof options.assets === 'object' ? options.assets : {};
        middlewares.push(createEditorMiddleware({
            root,
            styleHref: stylePath,
            ...assetOptions
        }));
    }

    if (Array.isArray(options.middlewares)) {
        middlewares.push(...options.middlewares);
    }

    return composeMiddlewares(middlewares);
}

export function gameDevToolsPlugin(options = {}) {
    return {
        name: 'game-dev-tool',
        configureServer(server) {
            server.middlewares.use(createDevToolsMiddleware(options));
        }
    };
}

export {
    createConfigToolMiddleware,
    createDesignMiddleware,
    designWorkbookPlugin,
    createEditorMiddleware,
    assetReviewPlugin
};

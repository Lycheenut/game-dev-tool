# @lycheenut/game-dev-tool

A modular suite of browser and Node development tools for game projects:

- **Dev Menu & Tool Registry (`createDevTools`, `mountDevMenu`)**: Unified `/dev` tool menu and router supporting built-in tools and host-injected custom tools (e.g. battle simulators).
- **Config Tool (`newConfigTool`, `createConfigToolMiddleware`, `game-config-codegen`)**: Browser editor and TypeScript code generator for CSV tables and JSON constants.
- **Design Workbook (`@lycheenut/game-dev-tool/design`)**: Schema-driven multi-book Markdown workbook editor with live preview, revision conflict checks, and deterministic Markdown export.
- **Asset Workbench & Review (`@lycheenut/game-dev-tool/assets`, `game-asset-tool`)**: Asset catalog/style/color editor, prompt export (`复制提示词` / `game-asset-tool prompt`), image validation/normalization, auto-detected local CLI generation workflow (`Codex CLI`, `Antigravity CLI`, `Dreamina Canvas CLI`, or custom CLIs via `createCliGenerator` / `art/asset-tool.config.mjs`) & ComfyUI support, approval/release pipeline, declarative raster UI 3-slice / 9-slice / tight-crop export (`art/ui-slices.json`), and review page renderer.

## Exports

- `.` — Browser UI entries (`newConfigTool`, `createDevTools`, `mountDevMenu`, `createConfigToolEntry`, `createDesignWorkbookEntry`, `createAssetWorkbenchEntry`, `computeRasterSliceMetrics`, `createRasterSliceElement`) and TypeScript types.
- `./style.css` — Shared stylesheet for dev menu, config tool, design workbook, and asset workbench/review pages.
- `./node` — Unified Node/Vite middleware & plugin (`createDevToolsMiddleware`, `gameDevToolsPlugin`, `createStyleMiddleware`, plus individual tool middlewares).
- `./codegen` — Config TypeScript code generator API.
- `./design` — Configurable design workbook engine (`createWorkbookSchema`, `createDesignWorkbook`, `createDesignMiddleware`, `designWorkbookPlugin`, `field`, `question`, `step`, `group`, `groupedStep`, `overview`).
- `./assets` — Asset pipeline, raster UI slicing (`inspectSliceCandidates`, `sliceImageBytes`, `exportSlices`), review renderer, workflow, and editor middleware (`readProject`, `prepare`, `decide`, `release`, `renderReview`, `createAssetWorkflow`, `createEditorMiddleware`, `assetReviewPlugin`, etc.).

## Quick Start (Vite)

```js
import { gameDevToolsPlugin } from '@lycheenut/game-dev-tool/node';

export default {
  plugins: [
    gameDevToolsPlugin({
      root: process.cwd(),
      config: {
        configRoot: 'public/config',
        codegen: { outputRoot: 'src/generated/config', staticBaseUrl: '/config' }
      },
      design: designWorkbookConfig,
      assets: { projectName: 'MyGame', comfySubfolder: 'my-game' }
    })
  ]
};
```

## Quick Start (Browser Menu + Custom Tool Injection)

```ts
import '@lycheenut/game-dev-tool/style.css';
import {
  createDevTools,
  createConfigToolEntry,
  createDesignWorkbookEntry,
  createAssetWorkbenchEntry
} from '@lycheenut/game-dev-tool';

const devTools = createDevTools({
  isDev: import.meta.env.DEV,
  tools: [
    createConfigToolEntry({ codegen: true }),
    createDesignWorkbookEntry(),
    createAssetWorkbenchEntry()
  ]
});

devTools.register({
  id: 'battle-simulator',
  label: 'Battle Simulator',
  path: '/dev/sim',
  async mount({ container }) {
    // mount custom tool into container
  }
});
```

## CLI Binaries

- `game-config-codegen --input public/config --output src/generated/config`
- `game-asset-tool --project MyGame <command>` (`list`, `doctor`, `prompt`, `prepare`, `run`, `collect`, `batch`, `import`, `comfy-submit`, `comfy-collect`, `approve`, `reject`, `release`, `rollback`, `slice-inspect`, `slice-export`, `review`)

## Development

```sh
npm install
npm run typecheck
npm test
npm run test:page
```

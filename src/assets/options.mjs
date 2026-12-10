function normalizeBasePath(value) {
    const trimmed = String(value || '/dev/assets').trim();
    const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    return withSlash.replace(/\/+$/, '') || '/dev/assets';
}

export function normalizeAssetOptions(raw = {}) {
    return {
        workspace: raw.workspace ?? '.asset-work',
        catalogPath: raw.catalogPath ?? 'art/catalog.json',
        designPath: raw.designPath ?? 'DESIGN.md',
        mastersPath: raw.mastersPath ?? 'art/masters.json',
        approvedDir: raw.approvedDir ?? 'art/approved',
        publicDir: raw.publicDir ?? 'public',
        releasePrefix: raw.releasePrefix ?? 'assets',
        basePath: normalizeBasePath(raw.basePath ?? '/dev/assets'),
        menuPath: raw.menuPath ?? '/dev',
        menuLabel: raw.menuLabel ?? '返回开发工具',
        styleHref: raw.styleHref ?? '/__game-dev-tool/style.css',
        sourceFiles: Array.isArray(raw.sourceFiles) ? raw.sourceFiles : ['DESIGN.md'],
        sourceDirs: Array.isArray(raw.sourceDirs) ? raw.sourceDirs : [{ dir: 'docs', ext: '.md' }, { dir: 'public/config', ext: '.csv' }],
        profileLabels: raw.profileLabels && typeof raw.profileLabels === 'object' ? raw.profileLabels : {},
        defaultSource: raw.defaultSource ?? '',
        comfySubfolder: raw.comfySubfolder ?? 'game-dev-tool',
        cliCommand: raw.cliCommand ?? 'npm run assets --',
        projectName: raw.projectName ?? ''
    };
}

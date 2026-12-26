import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { normalizeAssetOptions } from './options.mjs';
import { assertId, localPath, readJson, saveJson } from './pipeline.mjs';

export const SLICE_MODES = ['h3', 'v3', '9', 'crop'];

const isPositiveInt = (value) => Number.isInteger(value) && value > 0;
const isNonNegativeInt = (value) => Number.isInteger(value) && value >= 0;

function validateSplitPair(pair, label) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isPositiveInt(pair[0]) || !isPositiveInt(pair[1]) || pair[0] >= pair[1]) {
        throw new Error(`无效切分线 ${label}：需要两个递增正整数 [start, end]。`);
    }
}

export function validateSliceRule(assetId, rule) {
    assertId(assetId);
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
        throw new Error(`无效切分规则：${assetId}`);
    }
    if (!SLICE_MODES.includes(rule.mode)) {
        throw new Error(`不支持的切分模式（${assetId}）：${rule.mode}`);
    }
    if (rule.crop !== undefined) {
        const { x, y, width, height } = rule.crop ?? {};
        if (!isNonNegativeInt(x) || !isNonNegativeInt(y) || !isPositiveInt(width) || !isPositiveInt(height)) {
            throw new Error(`无效裁切框（${assetId}）：需要非负整数 x/y 与正整数 width/height。`);
        }
    }
    if (rule.mode === 'h3' || rule.mode === '9') {
        validateSplitPair(rule.splits?.x, `${assetId}.splits.x`);
    }
    if (rule.mode === 'v3' || rule.mode === '9') {
        validateSplitPair(rule.splits?.y, `${assetId}.splits.y`);
    }
    return rule;
}

export function validateSliceConfig(config) {
    if (!config || typeof config !== 'object' || config.version !== 1 || !config.assets || typeof config.assets !== 'object' || Array.isArray(config.assets)) {
        throw new Error('不支持的 UI 切分配置（需要 version: 1 与 assets 映射）。');
    }
    for (const [assetId, rule] of Object.entries(config.assets)) {
        validateSliceRule(assetId, rule);
    }
    return config;
}

export function computeSliceRegions(mode, width, height, splits = {}) {
    if (!isPositiveInt(width) || !isPositiveInt(height)) {
        throw new Error(`无效切分源图尺寸：${width}x${height}`);
    }
    if (mode === 'crop') {
        return {
            insets: { left: 0, right: 0, top: 0, bottom: 0 },
            regions: { full: [0, 0, width, height] }
        };
    }
    if (mode === 'h3') {
        const [x1, x2] = splits?.x ?? [];
        if (!isPositiveInt(x1) || !isPositiveInt(x2) || x1 >= x2 || x2 >= width) {
            throw new Error(`无效 h3 切分线 splits.x=${JSON.stringify(splits?.x)}（宽度 ${width}）。`);
        }
        return {
            insets: { left: x1, right: width - x2, top: 0, bottom: 0 },
            regions: {
                left: [0, 0, x1, height],
                center: [x1, 0, x2 - x1, height],
                right: [x2, 0, width - x2, height]
            }
        };
    }
    if (mode === 'v3') {
        const [y1, y2] = splits?.y ?? [];
        if (!isPositiveInt(y1) || !isPositiveInt(y2) || y1 >= y2 || y2 >= height) {
            throw new Error(`无效 v3 切分线 splits.y=${JSON.stringify(splits?.y)}（高度 ${height}）。`);
        }
        return {
            insets: { left: 0, right: 0, top: y1, bottom: height - y2 },
            regions: {
                top: [0, 0, width, y1],
                middle: [0, y1, width, y2 - y1],
                bottom: [0, y2, width, height - y2]
            }
        };
    }
    if (mode === '9') {
        const [x1, x2] = splits?.x ?? [];
        const [y1, y2] = splits?.y ?? [];
        if (!isPositiveInt(x1) || !isPositiveInt(x2) || x1 >= x2 || x2 >= width) {
            throw new Error(`无效九宫格切分线 splits.x=${JSON.stringify(splits?.x)}（宽度 ${width}）。`);
        }
        if (!isPositiveInt(y1) || !isPositiveInt(y2) || y1 >= y2 || y2 >= height) {
            throw new Error(`无效九宫格切分线 splits.y=${JSON.stringify(splits?.y)}（高度 ${height}）。`);
        }
        const xs = [0, x1, x2, width];
        const ys = [0, y1, y2, height];
        const grid = [
            ['tl', 'tc', 'tr'],
            ['ml', 'mc', 'mr'],
            ['bl', 'bc', 'br']
        ];
        const regions = {};
        for (let r = 0; r < 3; r++) {
            for (let c = 0; c < 3; c++) {
                regions[grid[r][c]] = [xs[c], ys[r], xs[c + 1] - xs[c], ys[r + 1] - ys[r]];
            }
        }
        return {
            insets: { left: x1, right: width - x2, top: y1, bottom: height - y2 },
            regions
        };
    }
    throw new Error(`不支持的切分模式：${mode}`);
}

function collectFlatSpans(diffs, threshold, minSpan, offset) {
    const spans = [];
    let start = -1;
    for (let i = 0; i < diffs.length; i++) {
        if (diffs[i] < threshold) {
            if (start < 0) start = i;
        } else if (start >= 0) {
            if (i - start >= minSpan) spans.push([start + offset, i + offset]);
            start = -1;
        }
    }
    if (start >= 0 && diffs.length - start >= minSpan) {
        spans.push([start + offset, diffs.length + offset]);
    }
    return spans;
}

/**
 * Inspect visible/opaque bounding boxes and horizontally/vertically uniform flat bands
 * on a raster PNG to assist choosing tight-crop and 3-slice/9-slice coordinates.
 */
export async function inspectSliceCandidates(bytes, options = {}) {
    const dxThreshold = Number.isFinite(options.dxThreshold) ? options.dxThreshold : 1.6;
    const dyThreshold = Number.isFinite(options.dyThreshold) ? options.dyThreshold : 1.0;
    const minSpanH = Number.isInteger(options.minSpanH) ? options.minSpanH : 20;
    const minSpanV = Number.isInteger(options.minSpanV) ? options.minSpanV : 16;

    const { data, info } = await sharp(bytes, { limitInputPixels: 32_000_000 })
        .toColourspace('srgb')
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height } = info;
    let vx0 = width; let vy0 = height; let vx1 = -1; let vy1 = -1;
    let ox0 = width; let oy0 = height; let ox1 = -1; let oy1 = -1;

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const a = data[(y * width + x) * 4 + 3];
            if (a >= 1) {
                if (x < vx0) vx0 = x;
                if (x > vx1) vx1 = x;
                if (y < vy0) vy0 = y;
                if (y > vy1) vy1 = y;
            }
            if (a >= 240) {
                if (x < ox0) ox0 = x;
                if (x > ox1) ox1 = x;
                if (y < oy0) oy0 = y;
                if (y > oy1) oy1 = y;
            }
        }
    }

    if (vx1 < vx0 || vy1 < vy0) {
        return {
            width,
            height,
            visibleCrop: null,
            opaqueBbox: null,
            horizontalFlatSpans: [],
            verticalFlatSpans: []
        };
    }

    const cw = vx1 - vx0 + 1;
    const ch = vy1 - vy0 + 1;

    const colDiffs = new Float64Array(Math.max(0, cw - 1));
    for (let x = 0; x < cw - 1; x++) {
        let sum = 0;
        for (let y = 0; y < ch; y++) {
            const i1 = ((vy0 + y) * width + (vx0 + x)) * 4;
            const i2 = i1 + 4;
            sum += Math.abs(data[i2] - data[i1])
                + Math.abs(data[i2 + 1] - data[i1 + 1])
                + Math.abs(data[i2 + 2] - data[i1 + 2])
                + Math.abs(data[i2 + 3] - data[i1 + 3]);
        }
        colDiffs[x] = sum / (ch * 4);
    }

    const rowDiffs = new Float64Array(Math.max(0, ch - 1));
    for (let y = 0; y < ch - 1; y++) {
        let sum = 0;
        for (let x = 0; x < cw; x++) {
            const i1 = ((vy0 + y) * width + (vx0 + x)) * 4;
            const i2 = ((vy0 + y + 1) * width + (vx0 + x)) * 4;
            sum += Math.abs(data[i2] - data[i1])
                + Math.abs(data[i2 + 1] - data[i1 + 1])
                + Math.abs(data[i2 + 2] - data[i1 + 2])
                + Math.abs(data[i2 + 3] - data[i1 + 3]);
        }
        rowDiffs[y] = sum / (cw * 4);
    }

    return {
        width,
        height,
        visibleCrop: { x: vx0, y: vy0, width: cw, height: ch },
        opaqueBbox: ox1 >= ox0 ? { x: ox0, y: oy0, width: ox1 - ox0 + 1, height: oy1 - oy0 + 1 } : null,
        horizontalFlatSpans: collectFlatSpans(colDiffs, dxThreshold, minSpanH, vx0),
        verticalFlatSpans: collectFlatSpans(rowDiffs, dyThreshold, minSpanV, vy0)
    };
}

/**
 * Crop and slice a raster PNG buffer according to a validated slice rule.
 */
export async function sliceImageBytes(bytes, rule) {
    const metadata = await sharp(bytes, { limitInputPixels: 32_000_000 }).metadata();
    const imgW = metadata.width ?? 0;
    const imgH = metadata.height ?? 0;
    const crop = rule.crop ?? { x: 0, y: 0, width: imgW, height: imgH };
    if (crop.x < 0 || crop.y < 0 || crop.width <= 0 || crop.height <= 0 || crop.x + crop.width > imgW || crop.y + crop.height > imgH) {
        throw new Error(`裁切框 (${crop.x},${crop.y},${crop.width}x${crop.height}) 超出源图尺寸 (${imgW}x${imgH})。`);
    }

    const baseBuffer = (crop.x === 0 && crop.y === 0 && crop.width === imgW && crop.height === imgH)
        ? await sharp(bytes, { limitInputPixels: 32_000_000 }).toColourspace('srgb').ensureAlpha().png().toBuffer()
        : await sharp(bytes, { limitInputPixels: 32_000_000 })
            .toColourspace('srgb')
            .ensureAlpha()
            .extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height })
            .png()
            .toBuffer();

    const { insets, regions } = computeSliceRegions(rule.mode, crop.width, crop.height, rule.splits);
    const buffers = {};
    for (const [partName, [rx, ry, rw, rh]] of Object.entries(regions)) {
        buffers[partName] = (rx === 0 && ry === 0 && rw === crop.width && rh === crop.height)
            ? baseBuffer
            : await sharp(baseBuffer)
                .extract({ left: rx, top: ry, width: rw, height: rh })
                .png()
                .toBuffer();
    }

    return {
        mode: rule.mode,
        sourceSize: [crop.width, crop.height],
        insets,
        buffers
    };
}

export async function readSliceConfig(root, options = {}) {
    const opts = normalizeAssetOptions(options);
    const configPath = localPath(root, opts.slicesPath);
    const data = await readJson(configPath, null);
    if (data === null) return null;
    return validateSliceConfig(data);
}

export async function exportAssetSlices(root, version, assetId, sourceBytes, rule, options = {}) {
    const opts = normalizeAssetOptions(options);
    assertId(version);
    validateSliceRule(assetId, rule);
    const sliced = await sliceImageBytes(sourceBytes, rule);
    const relDir = `${opts.publicDir}/${opts.releasePrefix}/releases/${version}/slices/${assetId}`;
    await mkdir(localPath(root, relDir), { recursive: true });
    const parts = {};
    for (const [partName, buf] of Object.entries(sliced.buffers)) {
        const fileName = `${partName}.png`;
        await writeFile(localPath(root, `${relDir}/${fileName}`), buf);
        parts[partName] = `/${opts.releasePrefix}/releases/${version}/slices/${assetId}/${fileName}`;
    }
    return {
        mode: sliced.mode,
        sourceSize: sliced.sourceSize,
        insets: sliced.insets,
        parts
    };
}

/**
 * Export or re-export declared raster UI slices from `slicesPath` into the currently active release
 * and update both release and active manifest.json files.
 */
export async function exportSlices(root, options = {}) {
    const opts = normalizeAssetOptions(options);
    const sliceConfig = await readSliceConfig(root, opts);
    if (!sliceConfig) {
        throw new Error(`找不到 UI 切分配置文件：${opts.slicesPath}`);
    }

    const activeManifestPath = localPath(root, `${opts.publicDir}/${opts.releasePrefix}/manifest.json`);
    const activeManifest = await readJson(activeManifestPath);
    const version = activeManifest?.version;
    if (typeof version !== 'string' || !version) {
        throw new Error('当前发布清单缺少有效 version。');
    }

    const releaseManifestPath = localPath(root, `${opts.publicDir}/${opts.releasePrefix}/releases/${version}/manifest.json`);
    const releaseManifest = await readJson(releaseManifestPath);

    const exported = [];
    const skipped = [];
    for (const [assetId, rule] of Object.entries(sliceConfig.assets)) {
        const entry = activeManifest.assets?.[assetId];
        if (!entry || typeof entry.job !== 'string') {
            skipped.push(assetId);
            continue;
        }
        const sourcePngPath = localPath(root, `${opts.approvedDir}/${assetId}/${entry.job}/source.png`);
        const sourceBytes = await readFile(sourcePngPath);
        const sliceMeta = await exportAssetSlices(root, version, assetId, sourceBytes, rule, opts);
        entry.slice = sliceMeta;
        if (releaseManifest.assets?.[assetId]) {
            releaseManifest.assets[assetId].slice = sliceMeta;
        }
        exported.push({ assetId, mode: sliceMeta.mode, sourceSize: sliceMeta.sourceSize, parts: Object.keys(sliceMeta.parts).length });
    }

    await saveJson(releaseManifestPath, releaseManifest);
    await saveJson(activeManifestPath, activeManifest);
    return { version, exported, skipped };
}

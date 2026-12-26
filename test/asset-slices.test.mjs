import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
    prepare,
    importCandidate,
    decide,
    release,
    activateRelease,
    readJson,
    saveJson,
    validateSliceConfig,
    computeSliceRegions,
    inspectSliceCandidates,
    sliceImageBytes,
    exportSlices
} from '../src/assets/index.mjs';

async function createPanelPng(width = 120, height = 60, pad = 10) {
    const raw = Buffer.alloc(width * height * 4, 0);
    for (let y = pad; y < height - pad; y++) {
        for (let x = pad; x < width - pad; x++) {
            const idx = (y * width + x) * 4;
            const isBorder = x < pad + 12 || x >= width - pad - 12 || y < pad + 8 || y >= height - pad - 8;
            raw[idx] = isBorder ? 120 : 240;
            raw[idx + 1] = isBorder ? 180 : 244;
            raw[idx + 2] = isBorder ? 200 : 248;
            raw[idx + 3] = 255;
        }
    }
    return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

async function fixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'game-dev-tool-slices-'));
    t.after(async () => {
        const resolved = path.resolve(root);
        assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
        assert.ok(path.basename(resolved).startsWith('game-dev-tool-slices-'));
        await rm(resolved, { recursive: true, force: true });
    });
    await mkdir(path.join(root, 'art'));
    await writeFile(path.join(root, 'DESIGN.md'), '---\ncolors:\n  primary: "#63BDE6"\n---\n', 'utf8');
    await writeFile(path.join(root, 'ui.md'), '## Top Bar\n', 'utf8');
    await saveJson(path.join(root, 'art/catalog.json'), {
        version: 1,
        profiles: {
            ui: { style: 'ui', canvas: [120, 60], exports: [60, 120], background: 'transparent', prompt: 'Clean panel.' }
        },
        assets: [
            { id: 'ui.bar', name: 'Top Bar', profile: 'ui', format: 'image', source: 'ui.md', heading: 'Top Bar', brief: 'Horizontal hanging sign.' },
            { id: 'ui.tag', name: 'Tag Plate', profile: 'ui', format: 'image', source: 'ui.md', heading: 'Top Bar', brief: 'Linked 9-slice plate.' }
        ]
    });
    return root;
}

test('slice config validation and region computation reject invalid rules', () => {
    assert.throws(() => validateSliceConfig({ version: 2, assets: {} }), /切分配置/);
    assert.throws(() => validateSliceConfig({ version: 1, assets: { 'ui.bar': { mode: 'unknown' } } }), /不支持的切分模式/);
    assert.throws(() => validateSliceConfig({ version: 1, assets: { 'ui.bar': { mode: 'h3', splits: { x: [80, 40] } } } }), /递增正整数/);
    assert.throws(() => computeSliceRegions('9', 100, 50, { x: [20, 110], y: [10, 40] }), /无效九宫格切分线/);

    const h3 = computeSliceRegions('h3', 100, 40, { x: [25, 75] });
    assert.deepEqual(h3.insets, { left: 25, right: 25, top: 0, bottom: 0 });
    assert.deepEqual(h3.regions, {
        left: [0, 0, 25, 40],
        center: [25, 0, 50, 40],
        right: [75, 0, 25, 40]
    });

    const nine = computeSliceRegions('9', 100, 60, { x: [20, 80], y: [15, 45] });
    assert.deepEqual(nine.insets, { left: 20, right: 20, top: 15, bottom: 15 });
    assert.equal(Object.keys(nine.regions).length, 9);
    assert.deepEqual(nine.regions.mc, [20, 15, 60, 30]);
});

test('inspectSliceCandidates detects visible bounds and flat stretchable bands', async () => {
    const png = await createPanelPng(120, 60, 10);
    const info = await inspectSliceCandidates(png, { minSpanH: 16, minSpanV: 12 });
    assert.equal(info.width, 120);
    assert.equal(info.height, 60);
    assert.deepEqual(info.visibleCrop, { x: 10, y: 10, width: 100, height: 40 });
    assert.deepEqual(info.opaqueBbox, { x: 10, y: 10, width: 100, height: 40 });
    assert.ok(info.horizontalFlatSpans.some(([x0, x1]) => x0 <= 25 && x1 >= 95));
    assert.ok(info.verticalFlatSpans.some(([y0, y1]) => y0 <= 20 && y1 >= 40));
});

test('sliceImageBytes produces exact cropped h3, v3, 9, and crop buffers', async () => {
    const png = await createPanelPng(120, 60, 10);

    const h3 = await sliceImageBytes(png, { mode: 'h3', crop: { x: 10, y: 10, width: 100, height: 40 }, splits: { x: [20, 80] } });
    assert.deepEqual(h3.sourceSize, [100, 40]);
    assert.deepEqual(Object.keys(h3.buffers).sort(), ['center', 'left', 'right']);
    assert.equal((await sharp(h3.buffers.left).metadata()).width, 20);
    assert.equal((await sharp(h3.buffers.center).metadata()).width, 60);
    assert.equal((await sharp(h3.buffers.right).metadata()).width, 20);

    const v3 = await sliceImageBytes(png, { mode: 'v3', crop: { x: 10, y: 10, width: 100, height: 40 }, splits: { y: [10, 30] } });
    assert.deepEqual(Object.keys(v3.buffers).sort(), ['bottom', 'middle', 'top']);
    assert.equal((await sharp(v3.buffers.middle).metadata()).height, 20);

    const nine = await sliceImageBytes(png, { mode: '9', crop: { x: 10, y: 10, width: 100, height: 40 }, splits: { x: [20, 80], y: [10, 30] } });
    assert.equal(Object.keys(nine.buffers).length, 9);
    assert.equal((await sharp(nine.buffers.tl).metadata()).width, 20);
    assert.equal((await sharp(nine.buffers.tl).metadata()).height, 10);

    const cropped = await sliceImageBytes(png, { mode: 'crop', crop: { x: 10, y: 10, width: 100, height: 40 } });
    assert.deepEqual(Object.keys(cropped.buffers), ['full']);
    assert.equal((await sharp(cropped.buffers.full).metadata()).width, 100);
});

test('release automatically exports declared slices, activateRelease validates them, and exportSlices re-syncs updates', async (t) => {
    const root = await fixture(t);
    await saveJson(path.join(root, 'art/ui-slices.json'), {
        version: 1,
        assets: {
            'ui.bar': { mode: 'h3', crop: { x: 10, y: 10, width: 100, height: 40 }, splits: { x: [22, 78] } },
            'ui.tag': { mode: '9', crop: { x: 10, y: 10, width: 100, height: 40 }, splits: { x: [20, 80], y: [10, 30] } }
        }
    });

    const panel = await createPanelPng(120, 60, 10);
    const barJob = await prepare(root, 'ui.bar', { detectLocal: false, stage: 'production' });
    await importCandidate(root, barJob.id, panel);
    await decide(root, barJob.id, { reviewer: 'tester' });

    const tagJob = await prepare(root, 'ui.tag', { detectLocal: false, stage: 'production' });
    await importCandidate(root, tagJob.id, panel);
    await decide(root, tagJob.id, { reviewer: 'tester' });

    const manifest = await release(root, 'v1', [barJob.id, tagJob.id], 'tester');
    assert.equal(manifest.assets['ui.bar'].slice.mode, 'h3');
    assert.deepEqual(manifest.assets['ui.bar'].slice.insets, { left: 22, right: 22, top: 0, bottom: 0 });
    assert.equal(manifest.assets['ui.tag'].slice.mode, '9');
    assert.equal(Object.keys(manifest.assets['ui.tag'].slice.parts).length, 9);

    // Update splits without bumping release version and re-export via exportSlices
    await saveJson(path.join(root, 'art/ui-slices.json'), {
        version: 1,
        assets: {
            'ui.bar': { mode: 'h3', crop: { x: 10, y: 10, width: 100, height: 40 }, splits: { x: [26, 74] } },
            'ui.tag': { mode: '9', crop: { x: 10, y: 10, width: 100, height: 40 }, splits: { x: [20, 80], y: [10, 30] } }
        }
    });
    const resync = await exportSlices(root);
    assert.equal(resync.version, 'v1');
    assert.equal(resync.exported.length, 2);
    const active = await readJson(path.join(root, 'public/assets/manifest.json'));
    assert.deepEqual(active.assets['ui.bar'].slice.insets, { left: 26, right: 26, top: 0, bottom: 0 });

    // activateRelease verifies slice files exist on disk
    await unlink(path.join(root, 'public', active.assets['ui.bar'].slice.parts.center));
    await assert.rejects(activateRelease(root, 'v1'), { code: 'ENOENT' });
});

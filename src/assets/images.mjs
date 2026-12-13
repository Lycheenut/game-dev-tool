import path from 'node:path';
import sharp from 'sharp';
import { validateSvg } from './svg.mjs';

export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
export const EXTERNAL_RASTER_FORMATS = ['png', 'jpeg', 'webp', 'gif', 'tiff', 'avif'];

export async function validateExternalImport(bytes, format) {
    if (!(bytes instanceof Uint8Array)) throw new Error('请选择有效的图片文件。');
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (!buffer.length) throw new Error('请选择非空图片文件。');
    if (buffer.length > MAX_IMPORT_BYTES) throw new Error('导入文件超过 25 MB 限制。');
    if (!['image', 'svg'].includes(format)) throw new Error('图像类型只能是 image 或 svg。');
    if (format === 'svg') {
        if (!/<svg[\s>]/i.test(buffer.toString('utf8'))) {
            throw new Error('当前资产为矢量图（SVG），仅支持导入 .svg 文件。');
        }
        validateSvg(buffer);
        let metadata;
        try { metadata = await sharp(buffer, { limitInputPixels: 32_000_000 }).metadata(); }
        catch { throw new Error('当前资产为矢量图（SVG），仅支持导入有效的 .svg 文件。'); }
        if (metadata.format !== 'svg') {
            throw new Error('当前资产为矢量图（SVG），仅支持导入有效的 .svg 文件。');
        }
        return { sourceFormat: 'svg', bytes: buffer, width: metadata.width ?? null, height: metadata.height ?? null };
    }
    let metadata;
    try { metadata = await sharp(buffer, { limitInputPixels: 32_000_000 }).metadata(); }
    catch { throw new Error('无法解析图片文件，请选择有效的 PNG、JPG/JPEG、WebP、GIF、TIFF 或 AVIF 图片。'); }
    if (metadata.format === 'svg') {
        throw new Error('当前资产为位图（文生图），不支持导入 SVG，请选择 PNG、JPG/JPEG、WebP、GIF、TIFF 或 AVIF 图片。');
    }
    const isAvif = metadata.format === 'heif' && metadata.compression === 'av1';
    if (!['png', 'jpeg', 'webp', 'gif', 'tiff'].includes(metadata.format) && !isAvif) {
        throw new Error('不支持的位图格式，仅支持 PNG、JPG/JPEG、WebP、GIF、TIFF、AVIF。');
    }
    const pngBytes = await normalizeImage(buffer);
    return { sourceFormat: isAvif ? 'avif' : metadata.format, bytes: pngBytes, width: metadata.width ?? null, height: metadata.height ?? null };
}

export async function inspectImage(bytes, spec) {
    const metadata = await sharp(bytes, { limitInputPixels: 32_000_000 }).metadata();
    const { data, info } = await sharp(bytes).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const errors = [];
    const warnings = [];
    let transparent = 0;
    let visible = 0;
    let partial = 0;
    let edge = 0;
    for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
            const alpha = data[(y * info.width + x) * 4 + 3];
            if (alpha === 0) transparent++;
            if (alpha > 0) visible++;
            if (alpha > 0 && alpha < 255) partial++;
            if (alpha > 8 && (x === 0 || y === 0 || x === info.width - 1 || y === info.height - 1)) edge++;
        }
    }
    if (!visible) errors.push('图像完全透明。');
    if (spec.background === 'transparent' && (!metadata.hasAlpha || !transparent)) errors.push('缺少真实透明背景。');
    if (spec.background === 'opaque' && (transparent || partial)) errors.push('此插图需要完整背景。');
    if (Math.abs(info.width / info.height - spec.canvas[0] / spec.canvas[1]) > 0.01) errors.push('画布宽高比与任务规格不一致。');
    if (Math.max(info.width, info.height) < Math.max(...spec.exports)) errors.push('源图小于最大交付尺寸。');
    if (spec.background === 'transparent' && edge) warnings.push('主体或投影触及画布边缘，请检查裁边。');
    return { width: info.width, height: info.height, format: metadata.format, transparent, partial, errors, warnings };
}

export async function normalizeImage(bytes) {
    return sharp(bytes, { limitInputPixels: 32_000_000 }).toColourspace('srgb').ensureAlpha().png().toBuffer();
}

/**
 * Validate and normalize an uploaded or reference image buffer to PNG bytes.
 */
export async function normalizeReferenceImageBytes(bytes, filenameOrExt = '') {
    const fail = (message, status = 422) => Object.assign(new Error(message), { status });
    if (!(bytes instanceof Uint8Array)) {
        throw fail('请选择有效的图片文件。', 422);
    }
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (!buffer.length) {
        throw fail('请选择非空图片文件。', 422);
    }
    if (buffer.length > MAX_IMPORT_BYTES) {
        throw fail('参考图片超过 25 MB 限制。', 422);
    }

    const ext = path.extname(String(filenameOrExt || '')).toLowerCase();
    const headText = buffer.subarray(0, 512).toString('utf8').trimStart();
    const looksLikeSvg = ext === '.svg' || /^(?:<\?xml\b[\s\S]*?)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(headText);
    if (looksLikeSvg) {
        validateSvg(buffer);
    }

    let metadata;
    try {
        metadata = await sharp(buffer, { limitInputPixels: 32_000_000 }).metadata();
    } catch {
        throw fail('无法解析参考图片，请选择有效的 PNG、JPG/JPEG、WebP、GIF、TIFF、AVIF 或 SVG 图片。', 422);
    }

    if (metadata.format === 'svg' && !looksLikeSvg) {
        validateSvg(buffer);
    }

    const isAvif = metadata.format === 'heif' && metadata.compression === 'av1';
    const supported = ['png', 'jpeg', 'webp', 'gif', 'tiff', 'svg'];
    if (!supported.includes(metadata.format) && !isAvif) {
        throw fail('不支持的参考图片格式，仅支持 PNG、JPG/JPEG、WebP、GIF、TIFF、AVIF、SVG。', 422);
    }

    return normalizeImage(buffer);
}

export async function exportImage(bytes, spec, edge) {
    const ratio = edge / Math.max(...spec.canvas);
    return sharp(bytes).toColourspace('srgb').resize(
        Math.round(spec.canvas[0] * ratio), Math.round(spec.canvas[1] * ratio),
        { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }
    ).png().toBuffer();
}

// Mask alpha: opaque preserves the original, transparent accepts the edit.
export async function compositeEdit(original, edited, mask) {
    const images = await Promise.all([original, edited, mask].map((bytes) =>
        sharp(bytes).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })));
    const [base, change, selection] = images;
    if (images.some(({ info }) => info.width !== base.info.width || info.height !== base.info.height)) {
        throw new Error('原图、修改图和蒙版必须尺寸一致。');
    }
    const output = Buffer.from(base.data);
    for (let i = 0; i < output.length; i += 4) {
        const keep = selection.data[i + 3] / 255;
        if (keep === 1) continue;
        if (keep === 0) { change.data.copy(output, i, i, i + 4); continue; }
        const baseAlpha = base.data[i + 3] / 255 * keep;
        const editAlpha = change.data[i + 3] / 255 * (1 - keep);
        const alpha = baseAlpha + editAlpha;
        for (let channel = 0; channel < 3; channel++) {
            output[i + channel] = alpha ? Math.round((base.data[i + channel] * baseAlpha + change.data[i + channel] * editAlpha) / alpha) : 0;
        }
        output[i + 3] = Math.round(alpha * 255);
    }
    return sharp(output, { raw: base.info }).png().toBuffer();
}

/**
 * Compute clamped crop/fit transform geometry in normalized frame coordinates.
 */
export function computeCropLayout({ srcWidth, srcHeight, canvas, background = 'transparent', crop = {} }) {
    if (!Number.isFinite(srcWidth) || !Number.isFinite(srcHeight) || srcWidth <= 0 || srcHeight <= 0) {
        throw new Error('无效的源图尺寸。');
    }
    const [canvasW, canvasH] = canvas ?? [];
    if (!Number.isFinite(canvasW) || !Number.isFinite(canvasH) || canvasW <= 0 || canvasH <= 0) {
        throw new Error('无效的目标画布尺寸。');
    }

    const kContain = Math.min(canvasW / srcWidth, canvasH / srcHeight);
    const kCover = Math.max(canvasW / srcWidth, canvasH / srcHeight);
    const coverScale = kCover / kContain;
    const isOpaque = background === 'opaque';
    const minScale = isOpaque ? coverScale : 0.25;
    const maxScale = Math.max(coverScale * 4, 4);

    const rawScale = Number.isFinite(crop?.scale) ? crop.scale : (isOpaque ? coverScale : 1);
    const scale = Math.min(maxScale, Math.max(minScale, rawScale));
    const dispW = (srcWidth * kContain * scale) / canvasW;
    const dispH = (srcHeight * kContain * scale) / canvasH;

    const maxOffsetX = isOpaque ? Math.max(0, (dispW - 1) / 2) : (dispW + 0.6) / 2;
    const maxOffsetY = isOpaque ? Math.max(0, (dispH - 1) / 2) : (dispH + 0.6) / 2;
    const rawOffsetX = Number.isFinite(crop?.offsetX) ? crop.offsetX : 0;
    const rawOffsetY = Number.isFinite(crop?.offsetY) ? crop.offsetY : 0;
    const offsetX = Math.min(maxOffsetX, Math.max(-maxOffsetX, rawOffsetX));
    const offsetY = Math.min(maxOffsetY, Math.max(-maxOffsetY, rawOffsetY));

    const naturalFrameW = srcWidth / dispW;
    const naturalFrameH = srcHeight / dispH;

    // Never upscale past source resolution so low-res sources still trigger resolution errors.
    const fitsTargetCanvas = naturalFrameW >= canvasW && naturalFrameH >= canvasH;
    const outWidth = fitsTargetCanvas ? Math.round(canvasW) : Math.max(1, Math.round(naturalFrameW));
    const outHeight = fitsTargetCanvas ? Math.round(canvasH) : Math.max(1, Math.round(naturalFrameH));

    let scaledWidth = Math.max(1, Math.round(dispW * outWidth));
    let scaledHeight = Math.max(1, Math.round(dispH * outHeight));
    if (isOpaque) {
        scaledWidth = Math.max(outWidth, scaledWidth);
        scaledHeight = Math.max(outHeight, scaledHeight);
    }

    let imgLeft = Math.round((0.5 + offsetX - dispW / 2) * outWidth);
    let imgTop = Math.round((0.5 + offsetY - dispH / 2) * outHeight);
    if (isOpaque) {
        imgLeft = Math.min(0, Math.max(outWidth - scaledWidth, imgLeft));
        imgTop = Math.min(0, Math.max(outHeight - scaledHeight, imgTop));
    }

    const cropLeft = Math.max(0, -imgLeft);
    const cropTop = Math.max(0, -imgTop);
    const destLeft = Math.max(0, imgLeft);
    const destTop = Math.max(0, imgTop);
    const copyWidth = Math.min(scaledWidth - cropLeft, outWidth - destLeft);
    const copyHeight = Math.min(scaledHeight - cropTop, outHeight - destTop);

    return {
        scale,
        offsetX,
        offsetY,
        coverScale,
        minScale,
        maxScale,
        dispW,
        dispH,
        naturalFrameW,
        naturalFrameH,
        outWidth,
        outHeight,
        scaledWidth,
        scaledHeight,
        imgLeft,
        imgTop,
        cropLeft,
        cropTop,
        destLeft,
        destTop,
        copyWidth,
        copyHeight
    };
}

/**
 * Apply normalized zoom/pan crop or transparent-pad framing to a raster image using sharp.
 */
export async function applyCropTransform(bytes, spec, crop = {}) {
    const metadata = await sharp(bytes, { limitInputPixels: 32_000_000 }).metadata();
    const layout = computeCropLayout({
        srcWidth: metadata.width,
        srcHeight: metadata.height,
        canvas: spec.canvas,
        background: spec.background,
        crop
    });
    if (layout.copyWidth <= 0 || layout.copyHeight <= 0) {
        throw new Error('裁切区域未包含任何图像内容。');
    }

    const extracted = await sharp(bytes, { limitInputPixels: 32_000_000 })
        .toColourspace('srgb')
        .ensureAlpha()
        .resize(layout.scaledWidth, layout.scaledHeight, { fit: 'fill' })
        .extract({
            left: layout.cropLeft,
            top: layout.cropTop,
            width: layout.copyWidth,
            height: layout.copyHeight
        })
        .png()
        .toBuffer();

    const output = (layout.destLeft === 0 && layout.destTop === 0
        && layout.copyWidth === layout.outWidth && layout.copyHeight === layout.outHeight)
        ? extracted
        : await sharp({
            create: {
                width: layout.outWidth,
                height: layout.outHeight,
                channels: 4,
                background: { r: 0, g: 0, b: 0, alpha: 0 }
            }
        })
            .composite([{ input: extracted, left: layout.destLeft, top: layout.destTop }])
            .png()
            .toBuffer();

    return {
        bytes: output,
        crop: { scale: layout.scale, offsetX: layout.offsetX, offsetY: layout.offsetY },
        width: layout.outWidth,
        height: layout.outHeight
    };
}

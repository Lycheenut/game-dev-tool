import sharp from 'sharp';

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

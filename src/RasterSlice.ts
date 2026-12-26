export type AssetSliceMode = 'h3' | 'v3' | '9' | 'crop';

export interface AssetSliceInsets {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

export interface AssetSliceMeta {
    mode: AssetSliceMode;
    sourceSize: [number, number];
    insets: AssetSliceInsets;
    parts: Record<string, string>;
}

export interface RasterSliceRenderOptions {
    className?: string;
    /** Explicit pixel scale applied to fixed caps/corners. */
    scale?: number;
    /** Target CSS height (px) used to derive scale for h3 or 9-slice when `scale` is omitted. */
    targetHeight?: number;
    /** Target CSS width (px) used to derive scale for v3 or 9-slice when `scale` is omitted. */
    targetWidth?: number;
    /** Sub-pixel overlap factor on stretchable middle tracks to hide hairline seams under scaling (default 1.012). */
    seamOverlap?: number;
    /** Optional document instance for SSR / custom DOM environments. */
    doc?: Document;
}

export interface RasterSliceMetrics {
    mode: AssetSliceMode;
    scale: number;
    leftPx: number;
    rightPx: number;
    topPx: number;
    bottomPx: number;
}

/**
 * Computes scaled fixed cap/corner track pixel sizes for a sliced raster UI asset.
 */
export function computeRasterSliceMetrics(
    slice: AssetSliceMeta,
    options: Pick<RasterSliceRenderOptions, 'scale' | 'targetWidth' | 'targetHeight'> = {}
): RasterSliceMetrics {
    const [srcW, srcH] = slice.sourceSize;
    const { left, right, top, bottom } = slice.insets;

    if (slice.mode === 'crop') {
        const scale = options.scale
            ?? (options.targetWidth && srcW > 0 ? options.targetWidth / srcW
                : options.targetHeight && srcH > 0 ? options.targetHeight / srcH : 1);
        return { mode: 'crop', scale, leftPx: 0, rightPx: 0, topPx: 0, bottomPx: 0 };
    }

    let scale = options.scale;
    if (scale === undefined) {
        if (slice.mode === 'h3') {
            scale = options.targetHeight && srcH > 0 ? options.targetHeight / srcH : 1;
        } else if (slice.mode === 'v3') {
            scale = options.targetWidth && srcW > 0 ? options.targetWidth / srcW : 1;
        } else {
            if (options.targetWidth && options.targetHeight && srcW > 0 && srcH > 0) {
                scale = Math.min(options.targetWidth / srcW, options.targetHeight / srcH);
            } else if (options.targetWidth && srcW > 0) {
                scale = options.targetWidth / srcW;
            } else if (options.targetHeight && srcH > 0) {
                scale = options.targetHeight / srcH;
            } else {
                scale = 1;
            }
        }
    }

    return {
        mode: slice.mode,
        scale,
        leftPx: left > 0 ? Math.max(1, Math.round(left * scale)) : 0,
        rightPx: right > 0 ? Math.max(1, Math.round(right * scale)) : 0,
        topPx: top > 0 ? Math.max(1, Math.round(top * scale)) : 0,
        bottomPx: bottom > 0 ? Math.max(1, Math.round(bottom * scale)) : 0
    };
}

function createSliceImg(
    doc: Document,
    src: string,
    role: 'cap' | 'stretch-x' | 'stretch-y' | 'stretch-xy',
    overlap: number
): HTMLImageElement {
    const img = doc.createElement('img');
    img.className = `gdt-raster-slice__img gdt-raster-slice__${role}`;
    img.src = src;
    img.alt = '';
    img.draggable = false;
    img.style.display = 'block';
    img.style.width = '100%';
    img.style.height = '100%';
    img.style.minWidth = '0';
    img.style.minHeight = '0';
    img.style.objectFit = 'fill';
    img.style.pointerEvents = 'none';
    img.style.userSelect = 'none';
    img.style.position = 'relative';

    if (role === 'cap') {
        img.style.zIndex = '1';
    } else {
        img.style.zIndex = '0';
        img.style.transformOrigin = 'center center';
        if (overlap > 1) {
            if (role === 'stretch-x') {
                img.style.transform = `scaleX(${overlap})`;
            } else if (role === 'stretch-y') {
                img.style.transform = `scaleY(${overlap})`;
            } else {
                img.style.transform = `scale(${overlap}, ${overlap})`;
            }
        }
    }
    return img;
}

/**
 * Renders a distortion-free 3-slice / 9-slice / tight-crop raster UI element using
 * CSS Grid with inline layout defaults (zero external stylesheet dependency).
 */
export function createRasterSliceElement(
    slice: AssetSliceMeta,
    options: RasterSliceRenderOptions = {}
): HTMLElement {
    const doc = options.doc ?? document;
    const overlap = options.seamOverlap ?? 1.012;

    if (slice.mode === 'crop' && slice.parts.full) {
        const img = doc.createElement('img');
        img.className = options.className ? `gdt-raster-slice gdt-raster-slice--crop ${options.className}` : 'gdt-raster-slice gdt-raster-slice--crop';
        img.src = slice.parts.full;
        img.alt = '';
        img.draggable = false;
        img.setAttribute('aria-hidden', 'true');
        img.style.display = 'block';
        img.style.pointerEvents = 'none';
        img.style.userSelect = 'none';
        return img;
    }

    const metrics = computeRasterSliceMetrics(slice, options);
    const wrap = doc.createElement('div');
    wrap.className = options.className
        ? `gdt-raster-slice gdt-raster-slice--${slice.mode} ${options.className}`
        : `gdt-raster-slice gdt-raster-slice--${slice.mode}`;
    wrap.setAttribute('aria-hidden', 'true');
    wrap.style.display = 'grid';
    wrap.style.overflow = 'hidden';
    wrap.style.pointerEvents = 'none';
    wrap.style.userSelect = 'none';

    if (slice.mode === 'h3') {
        wrap.style.gridTemplateColumns = `${metrics.leftPx}px minmax(0, 1fr) ${metrics.rightPx}px`;
        wrap.style.gridTemplateRows = '100%';
        wrap.append(
            createSliceImg(doc, slice.parts.left, 'cap', overlap),
            createSliceImg(doc, slice.parts.center, 'stretch-x', overlap),
            createSliceImg(doc, slice.parts.right, 'cap', overlap)
        );
        return wrap;
    }

    if (slice.mode === 'v3') {
        wrap.style.gridTemplateColumns = '100%';
        wrap.style.gridTemplateRows = `${metrics.topPx}px minmax(0, 1fr) ${metrics.bottomPx}px`;
        wrap.append(
            createSliceImg(doc, slice.parts.top, 'cap', overlap),
            createSliceImg(doc, slice.parts.middle, 'stretch-y', overlap),
            createSliceImg(doc, slice.parts.bottom, 'cap', overlap)
        );
        return wrap;
    }

    wrap.style.gridTemplateColumns = `${metrics.leftPx}px minmax(0, 1fr) ${metrics.rightPx}px`;
    wrap.style.gridTemplateRows = `${metrics.topPx}px minmax(0, 1fr) ${metrics.bottomPx}px`;
    const order: ReadonlyArray<readonly [string, 'cap' | 'stretch-x' | 'stretch-y' | 'stretch-xy']> = [
        ['tl', 'cap'],
        ['tc', 'stretch-x'],
        ['tr', 'cap'],
        ['ml', 'stretch-y'],
        ['mc', 'stretch-xy'],
        ['mr', 'stretch-y'],
        ['bl', 'cap'],
        ['bc', 'stretch-x'],
        ['br', 'cap']
    ];
    for (const [partKey, role] of order) {
        wrap.append(createSliceImg(doc, slice.parts[partKey], role, overlap));
    }
    return wrap;
}

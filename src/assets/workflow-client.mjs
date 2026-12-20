const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const stateLabels = { all: '全部', ready: '待生成', running: '生成中', review: '待选择', approved: '已保存', issue: '需处理' };
const jobLabels = { prepared: '待生成', queued: '排队中', running: '生成中', candidate: '候选', approved: '已保存', rejected: '历史退回', unknown: '结果待核对', failed: '技术失败' };
const formatLabels = { image: '位图（文生图）', svg: '矢量图（SVG）' };
const stageLabels = { production: '交付候选', explore: '视觉探索' };
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const RASTER_IMPORT_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.tif', '.tiff', '.avif'];
const REFERENCE_EXTENSIONS = [...RASTER_IMPORT_EXTENSIONS, '.svg'];
const RASTER_ACCEPT = '.png,.jpg,.jpeg,.webp,.gif,.tiff,.tif,.avif,image/png,image/jpeg,image/webp,image/gif,image/tiff,image/avif';
const REFERENCE_ACCEPT = '.png,.jpg,.jpeg,.webp,.gif,.tiff,.tif,.avif,.svg,image/png,image/jpeg,image/webp,image/gif,image/tiff,image/avif,image/svg+xml';
const compareBackdrops = [
    ['game', '游戏底'],
    ['white', '白底'],
    ['black', '黑底'],
    ['gray', '灰度'],
    ['silhouette', '剪影']
];
const options = (items, value) => items.map(([id, name]) => `<option value="${escape(id)}" ${id === value ? 'selected' : ''}>${escape(name)}</option>`).join('');

export function computeDefaultZoomScale(imgWidth, imgHeight, containerWidth, containerHeight) {
    if (!(imgWidth > 0 && imgHeight > 0 && containerWidth > 0 && containerHeight > 0)) return 1;
    return Math.min(1, containerWidth / imgWidth, containerHeight / imgHeight);
}

const ZIP_CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table[i] = c >>> 0;
    }
    return table;
})();

function zipCrc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
        crc = ZIP_CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function zipDosDateTime(date = new Date()) {
    const year = Math.min(2107, Math.max(1980, date.getFullYear()));
    const dosTime = ((date.getHours() & 0x1F) << 11)
        | ((date.getMinutes() & 0x3F) << 5)
        | (Math.floor(date.getSeconds() / 2) & 0x1F);
    const dosDate = (((year - 1980) & 0x7F) << 9)
        | (((date.getMonth() + 1) & 0x0F) << 5)
        | (date.getDate() & 0x1F);
    return { dosTime, dosDate };
}

/**
 * Build a standards-compliant uncompressed (STORE) ZIP archive in memory for browser fallback downloads.
 */
export function createStoreZip(entries, now = new Date()) {
    const encoder = new TextEncoder();
    const { dosTime, dosDate } = zipDosDateTime(now);
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBytes = encoder.encode(entry.name);
        const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
        const checksum = zipCrc32(data);

        const local = new Uint8Array(30 + nameBytes.length);
        const localView = new DataView(local.buffer);
        localView.setUint32(0, 0x04034B50, true);
        localView.setUint16(4, 20, true);
        localView.setUint16(6, 0x0800, true);
        localView.setUint16(8, 0, true);
        localView.setUint16(10, dosTime, true);
        localView.setUint16(12, dosDate, true);
        localView.setUint32(14, checksum, true);
        localView.setUint32(18, data.byteLength, true);
        localView.setUint32(22, data.byteLength, true);
        localView.setUint16(26, nameBytes.length, true);
        localView.setUint16(28, 0, true);
        local.set(nameBytes, 30);
        localParts.push(local, data);

        const central = new Uint8Array(46 + nameBytes.length);
        const centralView = new DataView(central.buffer);
        centralView.setUint32(0, 0x02014B50, true);
        centralView.setUint16(4, 20, true);
        centralView.setUint16(6, 20, true);
        centralView.setUint16(8, 0x0800, true);
        centralView.setUint16(10, 0, true);
        centralView.setUint16(12, dosTime, true);
        centralView.setUint16(14, dosDate, true);
        centralView.setUint32(16, checksum, true);
        centralView.setUint32(20, data.byteLength, true);
        centralView.setUint32(24, data.byteLength, true);
        centralView.setUint16(28, nameBytes.length, true);
        centralView.setUint16(30, 0, true);
        centralView.setUint16(32, 0, true);
        centralView.setUint16(34, 0, true);
        centralView.setUint16(36, 0, true);
        centralView.setUint32(38, 0, true);
        centralView.setUint32(42, offset, true);
        central.set(nameBytes, 46);
        centralParts.push(central);

        offset += local.byteLength + data.byteLength;
    }

    const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);
    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, 0x06054B50, true);
    eocdView.setUint16(4, 0, true);
    eocdView.setUint16(6, 0, true);
    eocdView.setUint16(8, entries.length, true);
    eocdView.setUint16(10, entries.length, true);
    eocdView.setUint32(12, centralSize, true);
    eocdView.setUint32(16, offset, true);
    eocdView.setUint16(20, 0, true);

    const output = new Uint8Array(offset + centralSize + eocd.byteLength);
    let cursor = 0;
    for (const part of [...localParts, ...centralParts, eocd]) {
        output.set(part, cursor);
        cursor += part.byteLength;
    }
    return output;
}

export function createWorkflowUI({ basePath = '/dev/assets', getData, getAssetDraft, onChange, onRequestStep, onRequestRefine, validateSpec, beforeGenerate, canSaveVersion, notify, showMessage, confirm: confirmFn }) {
    const normalizedBase = basePath.replace(/\/$/, '');
    const flashMessage = (message, kind = 'info', duration) => { showMessage?.(message, kind, duration); };
    const imageUrl = (job, edge) => `${normalizedBase}/image?job=${encodeURIComponent(job.id)}&edge=${edge}`;
    let state = { jobs: [], stagedJobs: [], states: {}, masters: {}, published: {} }, asset, busy = false, cli = null, lastSnapshot = '', activeRoute = 'codex', formatOverride = null;
    const drafts = new Map();
    const stagePanel = document.querySelector('#workflow-panel');
    const genPanel = document.querySelector('#generation-panel');
    const genDot = document.querySelector('#gen-active-dot');

    const askConfirm = confirmFn ?? (async (_title, message) => window.confirm(message));

    const draftFor = (id) => {
        if (!drafts.has(id)) {
            drafts.set(id, {
                stage: 'production',
                styleReference: 'none',
                referenceImages: [],
                stagedExternal: [],
                correction: '',
                backdrop: 'game',
                openPrompts: new Set(),
                colorsExpanded: false,
                selectedColors: new Set()
            });
        }
        return drafts.get(id);
    };

    const formatTime = (iso) => {
        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return String(iso ?? '');
        const pad = (value) => String(value).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    };

    async function copyToClipboard(text) {
        if (navigator.clipboard?.writeText) {
            try { await navigator.clipboard.writeText(text); return; } catch { }
        }
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        if (!ok) throw new Error('浏览器未允许写入剪贴板，请手动展开需求快照复制。');
    }

    const getSelectedColorTokens = (currentDraft, colors = {}) =>
        Object.keys(colors ?? {}).filter((token) => currentDraft?.selectedColors?.has(token));

    /**
     * Build the text-only prompt for clipboard copy, excluding image references and modification instructions.
     */
    function buildTextOnlyPrompt(currentAsset, currentDraft) {
        const data = getData();
        const profile = data.catalog.profiles[currentAsset.profile];
        const profileLabel = (typeof profile?.label === 'string' && profile.label.trim())
            ? profile.label.trim()
            : (typeof data.config?.profileLabels?.[currentAsset.profile] === 'string' && data.config.profileLabels[currentAsset.profile].trim()
                ? data.config.profileLabels[currentAsset.profile].trim()
                : currentAsset.profile);
        const canvas = currentAsset.canvas ?? profile.canvas;
        const colors = data.colors ?? {};
        const selectedTokens = getSelectedColorTokens(currentDraft, colors);
        const colorSummary = selectedTokens.map((token) => `${token} (${colors[token]})`).join('、');
        const stage = currentDraft.stage ?? 'production';
        const format = currentAsset.format ?? data.config?.defaultFormat ?? 'image';
        return [
            `用途：${profileLabel} 资产，${stage === 'explore' ? '视觉探索候选' : '独立交付候选'}。`,
            `主体与画面要求：${currentAsset.brief}`,
            `视觉语言：${profile.prompt}`,
            '仅交付当前资产本身；其他资产、文字、动态数值与交互状态由程序组合，不绘制整套使用界面。',
            `画布：${canvas.join('x')}。背景：${profile.background === 'transparent' ? '真实透明，保留柔和半透明边缘' : '完整不透明背景'}。`,
            ...(colorSummary ? [`配色参考：${colorSummary}；文本与数字不入画。`] : []),
            ...(format === 'svg' ? ['输出格式：请直接输出单个完整 <svg> 源码（显式设置 width、height 与 viewBox，仅使用呈现属性与基础矢量元素，不包含脚本、外部资源、文字或滤镜）。'] : []),
            '无文字、数字、水印或棋盘格背景。主体轮廓完整，小尺寸关键部件清晰。'
        ].join('\n');
    }

    const jobsFor = (id) => state.jobs.filter((job) => job.spec.assetId === id).reverse();
    const stagedJobsFor = (id) => (state.stagedJobs ?? []).filter((job) => job.spec.assetId === id);
    const cliMeta = (id) => (getData()?.config?.clis ?? []).find((entry) => entry.id === id);
    const toolLabel = (route) => route === 'external' ? '外部导入' : (cliMeta(route)?.label ?? route);
    const formatFileSize = (size) => size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(2)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`;
    const refSourceLabel = (ref) => {
        if (ref.kind === 'candidate') {
            return ref.assetId && ref.assetId !== asset?.id ? '其他资产候选' : '已有候选';
        }
        return '本地文件';
    };

    function bytesToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        const chunkSize = 0x8000;
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
        }
        return btoa(binary);
    }

    function revokeRefPreview(ref) {
        if (ref?.kind === 'upload' && ref.previewUrl) {
            URL.revokeObjectURL(ref.previewUrl);
        }
    }

    function revokeExternalPreview(item) {
        if (item?.previewUrl) {
            URL.revokeObjectURL(item.previewUrl);
        }
    }

    function loadImageDimensions(url) {
        return new Promise((resolve) => {
            const img = new Image();
            img.onload = () => resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null);
            img.onerror = () => resolve(null);
            img.src = url;
        });
    }

    function computeClientCrop(srcW, srcH, canvas, background, crop) {
        const [canvasW, canvasH] = canvas;
        const kContain = Math.min(canvasW / srcW, canvasH / srcH);
        const kCover = Math.max(canvasW / srcW, canvasH / srcH);
        const coverScale = kCover / kContain;
        const isOpaque = background === 'opaque';
        const minScale = isOpaque ? coverScale : 0.25;
        const maxScale = Math.max(coverScale * 4, 4);
        const ratioMismatch = Math.abs(srcW / srcH - canvasW / canvasH) > 0.01;
        const rawScale = Number.isFinite(crop?.scale) ? crop.scale : (isOpaque ? coverScale : 1);
        const scale = Math.min(maxScale, Math.max(minScale, rawScale));
        const dispW = (srcW * kContain * scale) / canvasW;
        const dispH = (srcH * kContain * scale) / canvasH;
        const maxOffsetX = isOpaque ? Math.max(0, (dispW - 1) / 2) : (dispW + 0.6) / 2;
        const maxOffsetY = isOpaque ? Math.max(0, (dispH - 1) / 2) : (dispH + 0.6) / 2;
        const rawOffsetX = Number.isFinite(crop?.offsetX) ? crop.offsetX : 0;
        const rawOffsetY = Number.isFinite(crop?.offsetY) ? crop.offsetY : 0;
        const offsetX = Math.min(maxOffsetX, Math.max(-maxOffsetX, rawOffsetX));
        const offsetY = Math.min(maxOffsetY, Math.max(-maxOffsetY, rawOffsetY));
        const naturalFrameW = srcW / dispW;
        const naturalFrameH = srcH / dispH;
        const fitsCanvas = naturalFrameW >= canvasW && naturalFrameH >= canvasH;
        const outWidth = fitsCanvas ? Math.round(canvasW) : Math.max(1, Math.round(naturalFrameW));
        const outHeight = fitsCanvas ? Math.round(canvasH) : Math.max(1, Math.round(naturalFrameH));
        return {
            ratioMismatch,
            coverScale,
            minScale,
            maxScale,
            scale,
            offsetX,
            offsetY,
            dispW,
            dispH,
            naturalFrameW,
            naturalFrameH,
            outWidth,
            outHeight
        };
    }

    function syncExternalItemCrop(item, canvas, background) {
        if (item.isSvg || !item.width || !item.height || !canvas?.[0] || !canvas?.[1]) return null;
        const specKey = `${canvas[0]}x${canvas[1]}:${background}`;
        const ratioMismatch = Math.abs(item.width / item.height - canvas[0] / canvas[1]) > 0.01;
        if (ratioMismatch) {
            if (!item.crop || item.cropSpecKey !== specKey) {
                const defaults = computeClientCrop(item.width, item.height, canvas, background, null);
                item.crop = { scale: defaults.scale, offsetX: 0, offsetY: 0 };
                item.cropSpecKey = specKey;
            } else {
                const clamped = computeClientCrop(item.width, item.height, canvas, background, item.crop);
                item.crop = { scale: clamped.scale, offsetX: clamped.offsetX, offsetY: clamped.offsetY };
            }
        } else if (item.crop) {
            if (item.cropSpecKey !== specKey) {
                item.crop = null;
                item.cropSpecKey = specKey;
            } else {
                const clamped = computeClientCrop(item.width, item.height, canvas, background, item.crop);
                item.crop = { scale: clamped.scale, offsetX: clamped.offsetX, offsetY: clamped.offsetY };
            }
        } else {
            item.cropSpecKey = specKey;
        }
        return computeClientCrop(item.width, item.height, canvas, background, item.crop ?? { scale: 1, offsetX: 0, offsetY: 0 });
    }

    function openCropEditorDialog(item, { canvas, exports: exportSizes, background }) {
        if (busy || !item || item.isSvg || !item.width || !item.height) return;
        const isTransparent = background === 'transparent';
        const maxExport = Math.max(...(exportSizes ?? [0]));
        const initialMetrics = syncExternalItemCrop(item, canvas, background);
        let working = item.crop
            ? { ...item.crop }
            : { scale: isTransparent ? 1 : initialMetrics.coverScale, offsetX: 0, offsetY: 0 };

        const maxStageW = 420;
        const maxStageH = 320;
        const stageScale = Math.min(maxStageW / canvas[0], maxStageH / canvas[1]);
        const stageW = Math.max(120, Math.round(canvas[0] * stageScale));
        const stageH = Math.max(120, Math.round(canvas[1] * stageScale));

        const dialog = document.createElement('dialog');
        dialog.className = 'dev-dialog crop-dialog';
        dialog.setAttribute('aria-label', isTransparent ? '调整缩放与位置' : '裁切与缩放调整');
        dialog.innerHTML = `
            <h2>${isTransparent ? '调整缩放与位置' : '裁切与缩放调整'}</h2>
            <p>${isTransparent
                ? '拖动画面调整位置，使用滑块或滚轮缩放；支持一键回到「等比居中补透明边」或「等比居中裁切」。'
                : '拖动画面调整裁切区域，使用滑块或滚轮缩放；画面将始终完整覆盖画布，支持一键回到「等比居中裁切」。'}</p>
            <div class="crop-stage-wrap">
                <div class="crop-stage" id="crop-stage" style="width:${stageW}px;height:${stageH}px">
                    <img class="crop-stage__img" id="crop-stage-img" src="${escape(item.previewUrl)}" alt="${escape(item.filename)}" draggable="false">
                    <div class="crop-stage__grid" aria-hidden="true"></div>
                </div>
            </div>
            <div class="crop-zoom-row">
                <button type="button" class="button button--ghost button--sm" id="crop-zoom-out" aria-label="缩小">−</button>
                <input type="range" id="crop-zoom-slider" min="${initialMetrics.minScale}" max="${initialMetrics.maxScale}" step="0.01" value="${working.scale}" aria-label="缩放比例">
                <button type="button" class="button button--ghost button--sm" id="crop-zoom-in" aria-label="放大">＋</button>
                <span class="crop-zoom-value" id="crop-zoom-value"></span>
            </div>
            <div class="crop-presets">
                ${isTransparent ? '<button type="button" class="filter-chip" id="crop-preset-contain">等比居中补透明边</button>' : ''}
                <button type="button" class="filter-chip" id="crop-preset-cover">等比居中裁切</button>
            </div>
            <div class="crop-meta-bar" id="crop-meta-bar"></div>
            <div class="dialog-actions">
                <button type="button" class="button button--secondary" id="crop-cancel">取消</button>
                <button type="button" class="button button--primary" id="crop-apply">应用调整</button>
            </div>`;
        document.body.append(dialog);

        const stageEl = dialog.querySelector('#crop-stage');
        const imgEl = dialog.querySelector('#crop-stage-img');
        const sliderEl = dialog.querySelector('#crop-zoom-slider');
        const zoomValueEl = dialog.querySelector('#crop-zoom-value');
        const containBtn = dialog.querySelector('#crop-preset-contain');
        const coverBtn = dialog.querySelector('#crop-preset-cover');
        const metaBar = dialog.querySelector('#crop-meta-bar');

        const updateStage = () => {
            const m = computeClientCrop(item.width, item.height, canvas, background, working);
            working = { scale: m.scale, offsetX: m.offsetX, offsetY: m.offsetY };
            imgEl.style.width = `${m.dispW * 100}%`;
            imgEl.style.height = `${m.dispH * 100}%`;
            imgEl.style.left = `${(0.5 + m.offsetX - m.dispW / 2) * 100}%`;
            imgEl.style.top = `${(0.5 + m.offsetY - m.dispH / 2) * 100}%`;
            sliderEl.value = String(m.scale);
            zoomValueEl.textContent = `${Math.round(m.scale * 100)}%`;

            const isCentered = Math.abs(m.offsetX) < 0.005 && Math.abs(m.offsetY) < 0.005;
            if (containBtn) containBtn.setAttribute('aria-pressed', String(isCentered && Math.abs(m.scale - 1) < 0.01));
            if (coverBtn) coverBtn.setAttribute('aria-pressed', String(isCentered && Math.abs(m.scale - m.coverScale) < 0.01));

            const effectiveMax = Math.max(m.outWidth, m.outHeight);
            const lowRes = maxExport > 0 && effectiveMax < maxExport;
            metaBar.innerHTML = `
                <span>原图：${item.width}×${item.height} px · 画布：${canvas[0]}×${canvas[1]} px · 输出：${m.outWidth}×${m.outHeight} px</span>
                ${lowRes ? `<span class="crop-meta-bar__warn">分辨率不足：输出长边 ${effectiveMax}px 小于最大导出尺寸 ${maxExport}px（不会自动放大，导入后无法保存为交付版本）</span>` : ''}`;
        };

        let dragging = null;
        stageEl.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            stageEl.setPointerCapture(event.pointerId);
            stageEl.classList.add('crop-stage--dragging');
            dragging = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                startOffsetX: working.offsetX,
                startOffsetY: working.offsetY
            };
        });
        stageEl.addEventListener('pointermove', (event) => {
            if (!dragging || event.pointerId !== dragging.pointerId) return;
            const rect = stageEl.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            working.offsetX = dragging.startOffsetX + (event.clientX - dragging.startX) / rect.width;
            working.offsetY = dragging.startOffsetY + (event.clientY - dragging.startY) / rect.height;
            updateStage();
        });
        const stopDrag = (event) => {
            if (!dragging || event.pointerId !== dragging.pointerId) return;
            dragging = null;
            stageEl.classList.remove('crop-stage--dragging');
        };
        stageEl.addEventListener('pointerup', stopDrag);
        stageEl.addEventListener('pointercancel', stopDrag);
        stageEl.addEventListener('wheel', (event) => {
            event.preventDefault();
            const factor = event.deltaY < 0 ? 1.08 : 1 / 1.08;
            working.scale = working.scale * factor;
            updateStage();
        }, { passive: false });

        sliderEl.addEventListener('input', () => {
            working.scale = Number(sliderEl.value);
            updateStage();
        });
        dialog.querySelector('#crop-zoom-out').onclick = () => {
            working.scale = working.scale / 1.1;
            updateStage();
        };
        dialog.querySelector('#crop-zoom-in').onclick = () => {
            working.scale = working.scale * 1.1;
            updateStage();
        };
        containBtn?.addEventListener('click', () => {
            working = { scale: 1, offsetX: 0, offsetY: 0 };
            updateStage();
        });
        coverBtn?.addEventListener('click', () => {
            working = { scale: initialMetrics.coverScale, offsetX: 0, offsetY: 0 };
            updateStage();
        });

        dialog.querySelector('#crop-cancel').onclick = () => dialog.close('cancel');
        dialog.querySelector('#crop-apply').onclick = () => {
            const finalMetrics = computeClientCrop(item.width, item.height, canvas, background, working);
            item.crop = { scale: finalMetrics.scale, offsetX: finalMetrics.offsetX, offsetY: finalMetrics.offsetY };
            item.cropSpecKey = `${canvas[0]}x${canvas[1]}:${background}`;
            dialog.close('apply');
            renderPreview(asset);
        };
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        updateStage();
        dialog.showModal();
    }

    function openImageZoomDialog({ items, initialIndex = 0 }) {
        const list = (items ?? []).filter((item) => item?.src);
        if (!list.length) return;
        let currentIndex = Math.min(list.length - 1, Math.max(0, initialIndex));
        const hasMultiple = list.length > 1;

        const dialog = document.createElement('dialog');
        dialog.className = 'dev-dialog image-zoom-dialog';
        dialog.setAttribute('aria-label', '放大查看图片');
        dialog.innerHTML = `
            <div class="image-zoom-dialog__head">
                <div class="image-zoom-dialog__title-group">
                    <h2>放大查看</h2>
                    <span class="badge" id="zoom-index"${hasMultiple ? '' : ' hidden'}></span>
                    <code class="job-id" id="zoom-title"></code>
                    <span class="image-zoom-dialog__dims" id="zoom-dims">加载中…</span>
                </div>
                <button type="button" class="button button--ghost button--sm" id="zoom-close">关闭</button>
            </div>
            <div class="image-zoom-stage">
                <div class="image-zoom-viewport" id="zoom-viewport">
                    <div class="image-zoom-inner" id="zoom-inner">
                        <img class="image-zoom-img" id="zoom-img" alt="" draggable="false" hidden>
                    </div>
                    <p class="image-zoom-status" id="zoom-status">正在加载原图…</p>
                </div>
                <button type="button" class="image-zoom-nav image-zoom-nav--prev" id="zoom-prev" aria-label="上一张" title="上一张 (←)"${hasMultiple ? '' : ' hidden'}>‹</button>
                <button type="button" class="image-zoom-nav image-zoom-nav--next" id="zoom-next" aria-label="下一张" title="下一张 (→)"${hasMultiple ? '' : ' hidden'}>›</button>
            </div>
            <div class="image-zoom-toolbar">
                <div class="image-zoom-controls">
                    <button type="button" class="button button--ghost button--sm" id="zoom-out" aria-label="缩小" disabled>−</button>
                    <input type="range" id="zoom-slider" min="0.1" max="8" step="0.01" value="1" aria-label="缩放比例" disabled>
                    <button type="button" class="button button--ghost button--sm" id="zoom-in" aria-label="放大" disabled>＋</button>
                    <span class="image-zoom-percent" id="zoom-percent">—</span>
                </div>
                <div class="image-zoom-presets">
                    <button type="button" class="filter-chip" id="zoom-default" disabled>默认</button>
                    <button type="button" class="filter-chip" id="zoom-100" disabled>100%</button>
                    <button type="button" class="filter-chip" id="zoom-fit" disabled>适应窗口</button>
                </div>
            </div>`;
        document.body.append(dialog);

        const VIEWPORT_PADDING = 48;
        const viewport = dialog.querySelector('#zoom-viewport');
        const imgEl = dialog.querySelector('#zoom-img');
        const statusEl = dialog.querySelector('#zoom-status');
        const titleEl = dialog.querySelector('#zoom-title');
        const indexEl = dialog.querySelector('#zoom-index');
        const dimsEl = dialog.querySelector('#zoom-dims');
        const prevBtn = dialog.querySelector('#zoom-prev');
        const nextBtn = dialog.querySelector('#zoom-next');
        const sliderEl = dialog.querySelector('#zoom-slider');
        const percentEl = dialog.querySelector('#zoom-percent');
        const zoomOutBtn = dialog.querySelector('#zoom-out');
        const zoomInBtn = dialog.querySelector('#zoom-in');
        const defaultBtn = dialog.querySelector('#zoom-default');
        const fullBtn = dialog.querySelector('#zoom-100');
        const fitBtn = dialog.querySelector('#zoom-fit');
        const closeBtn = dialog.querySelector('#zoom-close');

        let naturalW = 0;
        let naturalH = 0;
        let minScale = 0.1;
        let maxScale = 8;
        let currentScale = 1;
        let loaded = false;
        let initialized = false;
        let loadToken = 0;
        let panning = null;

        const getAvailSize = () => ({
            availW: Math.max(1, viewport.clientWidth - VIEWPORT_PADDING),
            availH: Math.max(1, viewport.clientHeight - VIEWPORT_PADDING)
        });
        const getFitScale = () => {
            if (!naturalW || !naturalH) return 1;
            const { availW, availH } = getAvailSize();
            return Math.min(availW / naturalW, availH / naturalH);
        };
        const getDefaultScale = () => {
            const { availW, availH } = getAvailSize();
            return computeDefaultZoomScale(naturalW, naturalH, availW, availH);
        };

        const setScale = (nextScale, anchor) => {
            if (!naturalW || !naturalH) return;
            const clamped = Math.min(maxScale, Math.max(minScale, nextScale));
            let anchorClientX = 0;
            let anchorClientY = 0;
            let relX = 0.5;
            let relY = 0.5;
            if (initialized) {
                const vpRect = viewport.getBoundingClientRect();
                const imgRect = imgEl.getBoundingClientRect();
                anchorClientX = anchor?.clientX ?? (vpRect.left + viewport.clientWidth / 2);
                anchorClientY = anchor?.clientY ?? (vpRect.top + viewport.clientHeight / 2);
                relX = imgRect.width > 0 ? (anchorClientX - imgRect.left) / imgRect.width : 0.5;
                relY = imgRect.height > 0 ? (anchorClientY - imgRect.top) / imgRect.height : 0.5;
            }
            currentScale = clamped;
            imgEl.style.width = `${Math.max(1, Math.round(naturalW * currentScale))}px`;
            imgEl.style.height = `${Math.max(1, Math.round(naturalH * currentScale))}px`;
            if (initialized) {
                const nextImgRect = imgEl.getBoundingClientRect();
                const desiredLeft = anchorClientX - relX * nextImgRect.width;
                const desiredTop = anchorClientY - relY * nextImgRect.height;
                viewport.scrollLeft += nextImgRect.left - desiredLeft;
                viewport.scrollTop += nextImgRect.top - desiredTop;
            }
            initialized = true;
            sliderEl.value = String(currentScale);
            percentEl.textContent = `${Math.round(currentScale * 100)}%`;
            defaultBtn.setAttribute('aria-pressed', String(Math.abs(currentScale - getDefaultScale()) < 0.005));
            fullBtn.setAttribute('aria-pressed', String(Math.abs(currentScale - 1) < 0.005));
            fitBtn.setAttribute('aria-pressed', String(Math.abs(currentScale - getFitScale()) < 0.005));
            const pannable = viewport.scrollWidth > viewport.clientWidth + 1 || viewport.scrollHeight > viewport.clientHeight + 1;
            viewport.classList.toggle('image-zoom-viewport--pannable', pannable);
        };

        const handleLoad = (token = loadToken) => {
            if (loaded || token !== loadToken) return;
            naturalW = imgEl.naturalWidth;
            naturalH = imgEl.naturalHeight;
            if (!(naturalW > 0 && naturalH > 0)) return;
            loaded = true;
            const defaultScale = getDefaultScale();
            minScale = Math.max(0.01, Math.min(0.1, defaultScale));
            maxScale = Math.max(8, defaultScale * 8);
            sliderEl.min = String(minScale);
            sliderEl.max = String(maxScale);
            sliderEl.step = '0.01';
            [zoomOutBtn, sliderEl, zoomInBtn, defaultBtn, fullBtn, fitBtn].forEach((el) => { el.disabled = false; });
            statusEl.hidden = true;
            imgEl.hidden = false;
            dimsEl.textContent = `${naturalW} × ${naturalH} px`;
            setScale(defaultScale);
        };

        const showItem = (nextIndex) => {
            if (nextIndex < 0 || nextIndex >= list.length) return;
            currentIndex = nextIndex;
            const item = list[currentIndex];
            loadToken += 1;
            const activeToken = loadToken;
            loaded = false;
            initialized = false;
            naturalW = 0;
            naturalH = 0;
            panning = null;
            viewport.scrollLeft = 0;
            viewport.scrollTop = 0;
            viewport.classList.remove('image-zoom-viewport--pannable', 'image-zoom-viewport--dragging');

            if (hasMultiple) {
                indexEl.textContent = `${currentIndex + 1} / ${list.length}`;
                prevBtn.disabled = currentIndex <= 0;
                nextBtn.disabled = currentIndex >= list.length - 1;
            }
            titleEl.textContent = item.title || '';
            titleEl.hidden = !item.title;
            dimsEl.textContent = '加载中…';
            percentEl.textContent = '—';
            [zoomOutBtn, sliderEl, zoomInBtn, defaultBtn, fullBtn, fitBtn].forEach((el) => { el.disabled = true; });
            statusEl.hidden = false;
            statusEl.textContent = '正在加载原图…';
            imgEl.hidden = true;
            imgEl.style.width = '';
            imgEl.style.height = '';
            imgEl.alt = item.alt || item.title || '放大查看';
            imgEl.src = item.src;
            if (imgEl.complete && imgEl.naturalWidth > 0) handleLoad(activeToken);
        };

        imgEl.addEventListener('load', () => handleLoad(loadToken));
        imgEl.addEventListener('error', () => {
            statusEl.hidden = false;
            statusEl.textContent = '图片加载失败';
            dimsEl.textContent = '加载失败';
        });

        viewport.addEventListener('pointerdown', (event) => {
            if (!loaded || event.button !== 0) return;
            const pannable = viewport.scrollWidth > viewport.clientWidth + 1 || viewport.scrollHeight > viewport.clientHeight + 1;
            if (!pannable) return;
            event.preventDefault();
            viewport.setPointerCapture(event.pointerId);
            viewport.classList.add('image-zoom-viewport--dragging');
            panning = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                startScrollLeft: viewport.scrollLeft,
                startScrollTop: viewport.scrollTop
            };
        });
        viewport.addEventListener('pointermove', (event) => {
            if (!panning || event.pointerId !== panning.pointerId) return;
            viewport.scrollLeft = panning.startScrollLeft - (event.clientX - panning.startX);
            viewport.scrollTop = panning.startScrollTop - (event.clientY - panning.startY);
        });
        const stopPan = (event) => {
            if (!panning || event.pointerId !== panning.pointerId) return;
            panning = null;
            viewport.classList.remove('image-zoom-viewport--dragging');
        };
        viewport.addEventListener('pointerup', stopPan);
        viewport.addEventListener('pointercancel', stopPan);
        viewport.addEventListener('wheel', (event) => {
            if (!loaded) return;
            event.preventDefault();
            const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
            setScale(currentScale * factor, { clientX: event.clientX, clientY: event.clientY });
        }, { passive: false });

        prevBtn.addEventListener('click', () => showItem(currentIndex - 1));
        nextBtn.addEventListener('click', () => showItem(currentIndex + 1));
        sliderEl.addEventListener('input', () => setScale(Number(sliderEl.value)));
        zoomOutBtn.addEventListener('click', () => setScale(currentScale / 1.2));
        zoomInBtn.addEventListener('click', () => setScale(currentScale * 1.2));
        defaultBtn.addEventListener('click', () => setScale(getDefaultScale()));
        fullBtn.addEventListener('click', () => setScale(1));
        fitBtn.addEventListener('click', () => setScale(getFitScale()));
        closeBtn.addEventListener('click', () => dialog.close());

        dialog.addEventListener('keydown', (event) => {
            if (hasMultiple && event.target !== sliderEl) {
                if (event.key === 'ArrowLeft') {
                    event.preventDefault();
                    showItem(currentIndex - 1);
                    return;
                }
                if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    showItem(currentIndex + 1);
                    return;
                }
            }
            if (!loaded) return;
            if (event.key === '+' || event.key === '=') {
                event.preventDefault();
                setScale(currentScale * 1.2);
            } else if (event.key === '-' || event.key === '_') {
                event.preventDefault();
                setScale(currentScale / 1.2);
            } else if (event.key === '0') {
                event.preventDefault();
                setScale(getDefaultScale());
            } else if (event.key === '1') {
                event.preventDefault();
                setScale(1);
            }
        });
        dialog.addEventListener('click', (event) => {
            if (event.target === dialog) dialog.close();
        });
        dialog.addEventListener('close', () => dialog.remove(), { once: true });

        dialog.showModal();
        showItem(currentIndex);
    }

    function serializeReferenceImages(draft) {
        return (draft.referenceImages ?? []).map((ref) => {
            if (ref.kind === 'candidate') return { kind: 'candidate', jobId: ref.jobId };
            return { kind: 'upload', filename: ref.filename, contentBase64: ref.contentBase64 };
        });
    }

    function collectPreviewReferences(currentAsset, draft) {
        const list = (draft.referenceImages ?? []).map((ref) => ({
            role: 'edit-target',
            roleLabel: '参考原图',
            sourceLabel: refSourceLabel(ref),
            label: ref.label,
            previewUrl: ref.previewUrl
        }));
        const profile = getData()?.catalog?.profiles?.[currentAsset.profile];
        const master = profile ? state.masters[profile.style] : null;
        if (draft.styleReference === 'master' && master) {
            list.push({
                role: 'style-reference',
                roleLabel: '风格参考',
                sourceLabel: '类别参考',
                label: master.job,
                previewUrl: imageUrl({ id: master.job }, 'preview')
            });
        }
        return list;
    }

    function openCandidateRefDialog(previews, draft) {
        if (busy || !previews.length) return;
        const selectedKeys = new Set(
            draft.referenceImages
                .filter((ref) => ref.kind === 'candidate' && (!ref.assetId || ref.assetId === asset.id))
                .map((ref) => ref.jobId)
        );
        const dialog = document.createElement('dialog');
        dialog.className = 'dev-dialog picker-dialog';
        dialog.setAttribute('aria-label', '选择已有候选作为参考原图');
        dialog.innerHTML = `
            <h2>选择已有候选</h2>
            <p>勾选需要作为参考原图的候选版本（可多选）。</p>
            <div class="picker-grid">
                ${previews.map((job) => `
                    <label class="picker-item">
                        <input type="checkbox" value="${escape(job.id)}" ${selectedKeys.has(job.id) ? 'checked' : ''}>
                        <span class="picker-item__thumb"><img src="${escape(job.preview)}" alt="${escape(job.id)}"></span>
                        <span class="picker-item__meta">
                            <strong>${escape(jobLabels[job.displayStatus] ?? job.status)}</strong>
                            <code>${escape(job.id)}</code>
                        </span>
                    </label>`).join('')}
            </div>
            <div class="dialog-actions">
                <button type="button" class="button button--secondary" id="picker-cancel">取消</button>
                <button type="button" class="button button--primary" id="picker-confirm">确认选择</button>
            </div>`;
        document.body.append(dialog);
        dialog.querySelector('#picker-cancel').onclick = () => dialog.close('cancel');
        dialog.querySelector('#picker-confirm').onclick = () => {
            const checkedIds = new Set([...dialog.querySelectorAll('input[type=checkbox]:checked')].map((el) => el.value));
            const preserved = draft.referenceImages.filter((ref) =>
                ref.kind !== 'candidate' || (ref.assetId && ref.assetId !== asset.id) || checkedIds.has(ref.jobId)
            );
            const existingIds = new Set(preserved.filter((ref) => ref.kind === 'candidate').map((ref) => ref.jobId));
            for (const job of previews) {
                if (checkedIds.has(job.id) && !existingIds.has(job.id)) {
                    preserved.push({
                        key: `candidate:${job.id}`,
                        kind: 'candidate',
                        jobId: job.id,
                        assetId: asset.id,
                        label: job.id,
                        previewUrl: job.preview
                    });
                }
            }
            draft.referenceImages = preserved;
            dialog.close('confirm');
            render(asset);
        };
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        dialog.showModal();
    }

    function openOtherAssetRefDialog(otherPreviews, draft) {
        if (busy || !otherPreviews.length) return;
        const catalogAssets = new Map((getData()?.catalog?.assets ?? []).map((entry) => [entry.id, entry.name]));
        const assetTitleFor = (job) => catalogAssets.get(job.spec.assetId) || job.name || job.spec.assetId;
        const distinctAssets = [...new Map(otherPreviews.map((job) => [job.spec.assetId, assetTitleFor(job)])).entries()];
        const checkedIds = new Set(
            draft.referenceImages
                .filter((ref) => ref.kind === 'candidate' && ref.assetId && ref.assetId !== asset.id)
                .map((ref) => ref.jobId)
        );
        const dialog = document.createElement('dialog');
        dialog.className = 'dev-dialog picker-dialog';
        dialog.setAttribute('aria-label', '选择其他资产候选作为参考原图');
        dialog.innerHTML = `
            <h2>选择其他资产候选</h2>
            <p>从工作台其他美术资产的候选中选择参考原图（可多选）。</p>
            <div class="picker-filters">
                <input type="search" class="setup-field__input" id="other-asset-search" placeholder="搜索资产名称、ID 或候选 ID…">
                <select class="setup-field__input" id="other-asset-filter" aria-label="按资产筛选">
                    <option value="">全部其他资产</option>
                    ${distinctAssets.map(([id, name]) => `<option value="${escape(id)}">${escape(name)}（${escape(id)}）</option>`).join('')}
                </select>
            </div>
            <div class="picker-grid" id="other-asset-grid"></div>
            <div class="dialog-actions">
                <button type="button" class="button button--secondary" id="picker-cancel">取消</button>
                <button type="button" class="button button--primary" id="picker-confirm">确认选择</button>
            </div>`;
        document.body.append(dialog);
        const grid = dialog.querySelector('#other-asset-grid');
        const search = dialog.querySelector('#other-asset-search');
        const filter = dialog.querySelector('#other-asset-filter');

        const renderGrid = () => {
            const q = search.value.trim().toLowerCase();
            const targetAssetId = filter.value;
            const filtered = otherPreviews.filter((job) => {
                if (targetAssetId && job.spec.assetId !== targetAssetId) return false;
                if (!q) return true;
                const haystack = `${assetTitleFor(job)} ${job.spec.assetId} ${job.id}`.toLowerCase();
                return haystack.includes(q);
            });
            if (!filtered.length) {
                grid.innerHTML = '<p class="empty">没有匹配的其他资产候选。</p>';
                return;
            }
            grid.innerHTML = filtered.map((job) => {
                const title = assetTitleFor(job);
                return `<label class="picker-item" title="${escape(`${title} (${job.spec.assetId}) · ${job.id}`)}">
                    <input type="checkbox" value="${escape(job.id)}" ${checkedIds.has(job.id) ? 'checked' : ''}>
                    <span class="picker-item__thumb"><img loading="lazy" src="${escape(job.preview)}" alt="${escape(title)}"></span>
                    <span class="picker-item__meta">
                        <strong>${escape(title)} · ${escape(jobLabels[job.displayStatus] ?? job.status)}</strong>
                        <code>${escape(job.id)}</code>
                    </span>
                </label>`;
            }).join('');
            grid.querySelectorAll('input[type=checkbox]').forEach((box) => {
                box.addEventListener('change', () => {
                    if (box.checked) checkedIds.add(box.value);
                    else checkedIds.delete(box.value);
                });
            });
        };

        renderGrid();
        search.addEventListener('input', renderGrid);
        filter.addEventListener('change', renderGrid);
        dialog.querySelector('#picker-cancel').onclick = () => dialog.close('cancel');
        dialog.querySelector('#picker-confirm').onclick = () => {
            const preserved = draft.referenceImages.filter((ref) =>
                ref.kind !== 'candidate' || !ref.assetId || ref.assetId === asset.id || checkedIds.has(ref.jobId)
            );
            const existingIds = new Set(preserved.filter((ref) => ref.kind === 'candidate').map((ref) => ref.jobId));
            for (const job of otherPreviews) {
                if (checkedIds.has(job.id) && !existingIds.has(job.id)) {
                    preserved.push({
                        key: `candidate:${job.id}`,
                        kind: 'candidate',
                        jobId: job.id,
                        assetId: job.spec.assetId,
                        label: `${assetTitleFor(job)} · ${job.id}`,
                        previewUrl: job.preview
                    });
                }
            }
            draft.referenceImages = preserved;
            dialog.close('confirm');
            render(asset);
        };
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        dialog.showModal();
    }

    function setActiveRoute(route) {
        if (route) activeRoute = route;
        updateCliPill();
    }

    function setActiveFormat(format) {
        const next = format || null;
        if (asset && !stagePanel.hidden && !busy) {
            const current = formatOverride ?? asset.format ?? getData()?.config?.defaultFormat ?? 'image';
            formatOverride = next;
            if (next && next !== current) {
                render(asset);
                return;
            }
        } else {
            formatOverride = next;
        }
        if (next) {
            const matching = (getData()?.config?.clis ?? []).filter((entry) => entry.formats.includes(next));
            if (matching.length && !matching.some((entry) => entry.id === activeRoute)) {
                activeRoute = matching[0].id;
            }
        }
        updateCliPill();
    }

    function updateCliPill() {
        const cliPill = genPanel?.querySelector('#cli-pill');
        if (!cliPill) return;
        const meta = cliMeta(activeRoute);
        if (!activeRoute || (meta && !meta.hasStatus)) {
            cliPill.hidden = true;
            return;
        }
        cliPill.hidden = false;
        const info = cli ? (cli.providers?.[activeRoute] ?? (activeRoute === 'codex' ? cli : null)) : null;
        const name = meta?.label ?? activeRoute;
        const labels = meta?.statusLabels ?? {
            checking: `检查 ${name}…`,
            ready: `${name} 就绪`,
            unready: `${name} 未就绪`,
            readyHint: `${name} 可用`,
            unreadyHint: `请先完成本机 ${name} 登录`
        };
        if (!info) {
            cliPill.className = 'cli-pill';
            cliPill.textContent = labels.checking;
            cliPill.title = `点击重新检查 ${name} 状态`;
        } else if (info.authenticated) {
            cliPill.className = 'cli-pill cli-pill--ok';
            cliPill.textContent = labels.ready;
            cliPill.title = `${info.version ? `${info.version} · ` : ''}${labels.readyHint}（点击重新检查）`;
        } else {
            cliPill.className = 'cli-pill cli-pill--warn';
            cliPill.textContent = labels.unready;
            cliPill.title = `${info.error ?? labels.unreadyHint}（点击重新检查）`;
        }
        cliPill.onclick = inspectCli;
    }

    async function request(body) {
        const response = await fetch(`${normalizedBase}/api/workflow`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        return result;
    }

    async function refresh(force = false) {
        const result = await request();
        const serialized = JSON.stringify(result);
        if (!force && serialized === lastSnapshot) return;
        state = result;
        lastSnapshot = serialized;
        onChange();
        if (asset && !stagePanel.hidden && !busy) render(asset);
    }

    async function inspectCli() {
        updateCliPill();
        try {
            const response = await fetch(`${normalizedBase}/api/status`);
            cli = await response.json();
        } catch (error) { cli = { error: error.message }; }
        updateCliPill();
        if (asset && !stagePanel.hidden && !busy) render(asset);
    }

    async function perform(body, after) {
        if (busy) return;
        busy = true;
        const taskSlot = document.querySelector('#task-options-slot');
        stagePanel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        genPanel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        taskSlot?.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        try {
            if (typeof body === 'function') body = await body();
            if (!body) return;
            const result = await request(body);
            await refresh(true);
            busy = false;
            after?.(result);
        } catch (error) {
            notify(error.message, 'error');
        } finally {
            busy = false;
            if (asset && !stagePanel.hidden) render(asset);
        }
    }

    function renderCandidateItem(job, selected, draft) {
        const hasStyleRef = job.spec.references.some((reference) => reference.role === 'style-reference');
        const deleteTitle = job.active
            ? '任务运行中，暂不可删除'
            : job.isMaster
                ? '正在作为风格参考使用'
                : job.isPublished
                    ? '已发布到线上清单'
                    : '删除此候选版本';
        const attemptErrors = job.attempts
            .map((attempt) => attempt.error)
            .filter((message, index, list) => message && message !== job.error && list.indexOf(message) === index);
        return `<article class="candidate-item${job.id === selected?.id ? ' candidate-item--selected' : ''}" data-select-job="${escape(job.id)}">
            <div class="candidate-item__selector">
                <input class="candidate-item__radio" type="radio" name="candidate" value="${escape(job.id)}" ${job.id === selected?.id ? 'checked' : ''} aria-label="选择版本 ${escape(job.id)}">
            </div>
            ${job.preview
                ? `<button type="button" class="candidate-item__thumb candidate-item__thumb--zoomable" data-zoom-job="${escape(job.id)}" aria-label="放大查看 ${escape(job.id)}" title="点击放大查看"><img src="${escape(job.preview)}" alt="候选 ${escape(job.id)}"></button>`
                : `<div class="candidate-item__thumb"><span class="candidate-item__empty">${job.active ? '生成中…' : '无图'}</span></div>`}
            <div class="candidate-item__body">
                <div class="candidate-item__head">
                    <div class="candidate-item__title">
                        <code class="candidate-item__key">${escape(job.id)}</code>
                        <span class="badge">${escape(job.report?.errors.length ? '未通过' : jobLabels[job.displayStatus])}</span>
                        ${job.stale ? '<span class="stale-tag">过期</span>' : ''}
                        ${job.isMaster ? '<span class="badge">风格参考</span>' : ''}
                        ${job.isPublished ? '<span class="badge">已发布</span>' : ''}
                    </div>
                    <button type="button" class="button button--ghost button--sm candidate-item__delete" data-delete-job="${escape(job.id)}" ${job.deletable ? '' : 'disabled'} title="${escape(deleteTitle)}">删除</button>
                </div>
                <div class="candidate-item__meta">
                    <span>时间：${escape(formatTime(job.createdAt))}</span>
                    <span>类型：${escape(formatLabels[job.spec.format ?? 'image'] ?? job.spec.format)}</span>
                    <span>工具：${escape(toolLabel(job.spec.route))}</span>
                    <span>用途：${job.spec.stage === 'production' ? '交付候选' : '视觉探索'}</span>
                    ${hasStyleRef ? '<span>已附风格参考</span>' : ''}
                </div>
                ${job.approval ? `<p class="candidate-item__note">${job.status === 'approved' ? '保存时间' : '退回时间'}：${escape(formatTime(job.approval.at))}${job.approval.note ? ` · ${escape(job.approval.note)}` : ''}</p>` : ''}
                ${job.stale ? `<p class="candidate-item__error">${escape(job.stale)}</p>` : ''}
                ${job.error ? `<p class="candidate-item__error">${escape(job.error)}</p>` : ''}
                ${attemptErrors.map((message) => `<p class="candidate-item__error">${escape(message)}</p>`).join('')}
                <details class="candidate-item__prompt" data-prompt-job="${escape(job.id)}" ${draft.openPrompts.has(job.id) ? 'open' : ''}>
                    <summary>需求快照</summary>
                    <div class="candidate-item__prompt-actions">
                        <button type="button" class="button button--ghost button--sm" data-copy-prompt="${escape(job.id)}">复制提示词</button>
                    </div>
                    <pre>${escape(job.prompt)}</pre>
                </details>
            </div>
        </article>`;
    }

    function renderTaskOptions(targetAsset, draft, jobs) {
        const slot = document.querySelector('#task-options-slot');
        if (!slot || !targetAsset) return;
        const activeEl = document.activeElement;
        const restoreCorrectionFocus = activeEl && slot.contains(activeEl) && activeEl.name === 'correction'
            ? { start: activeEl.selectionStart, end: activeEl.selectionEnd }
            : null;

        const previews = jobs.filter((job) => job.preview);
        const allPreviewIds = new Set(state.jobs.filter((job) => job.preview).map((job) => job.id));
        draft.referenceImages = (draft.referenceImages ?? []).filter((ref) => ref.kind !== 'candidate' || allPreviewIds.has(ref.jobId));
        const otherPreviews = state.jobs
            .filter((job) => job.spec.assetId !== targetAsset.id && job.preview && ['candidate', 'approved', 'rejected'].includes(job.status))
            .reverse();

        const currentAsset = getAssetDraft?.() ?? targetAsset;
        const profile = getData()?.catalog?.profiles?.[currentAsset.profile];
        const master = profile ? state.masters[profile.style] : null;
        const effectiveStyleRef = master ? (draft.styleReference ?? 'none') : 'none';
        const stage = draft.stage ?? 'production';
        const refs = draft.referenceImages;
        const hasRefs = refs.length > 0;

        slot.innerHTML = `
            <h3 class="inspector-section__title">生成与参考设置</h3>
            <div class="fields inspector-section__grid">
                <label class="dev-field">用途<select class="setup-field__input" name="stage">${options([['production', '交付候选'], ['explore', '视觉探索']], stage)}</select></label>
                <label class="dev-field">风格参考（可选）<select class="setup-field__input" name="styleReference">${options([['none', '不附加'], ...(master ? [['master', `已保存的类别参考 · ${master.job}`]] : [])], effectiveStyleRef)}</select></label>
                ${effectiveStyleRef === 'master' && master ? `<figure class="reference-preview wide"><div class="preview"><img src="${escape(imageUrl({ id: master.job }, 'preview'))}" alt="风格参考 ${escape(master.job)}"></div><figcaption><span>风格参考 · ${escape(master.job)}</span></figcaption></figure>` : ''}
                <div class="dev-field wide">
                    <div class="dev-field__head">
                        <span>参考原图（可选，可添加多张）</span>
                        ${hasRefs ? `<span class="badge">已选 ${refs.length} 张</span>` : ''}
                    </div>
                    <div class="ref-toolbar">
                        <button type="button" class="button button--secondary button--sm" id="add-ref-candidate" ${previews.length ? '' : 'disabled'}>＋ 已有候选</button>
                        <button type="button" class="button button--secondary button--sm" id="add-ref-other-asset" ${otherPreviews.length ? '' : 'disabled'}>＋ 其他资产候选</button>
                        <button type="button" class="button button--secondary button--sm" id="add-ref-local">＋ 本地文件</button>
                        ${hasRefs ? '<button type="button" class="button button--ghost button--sm" id="clear-refs">清空</button>' : ''}
                        <input type="file" id="ref-local-input" multiple accept="${escape(REFERENCE_ACCEPT)}" hidden>
                    </div>
                    ${hasRefs ? `<div class="ref-list">${refs.map((ref, idx) => `
                        <div class="ref-card">
                            <div class="ref-card__thumb"><img src="${escape(ref.previewUrl)}" alt="参考图 ${idx + 1}"></div>
                            <div class="ref-card__info">
                                <div class="ref-card__tags">
                                    <span class="badge">参考图 ${idx + 1}</span>
                                    <span class="badge">${escape(refSourceLabel(ref))}</span>
                                </div>
                                <strong class="ref-card__label" title="${escape(ref.label)}">${escape(ref.label)}</strong>
                            </div>
                            <button type="button" class="button button--ghost button--sm" data-remove-ref="${escape(ref.key)}">移除</button>
                        </div>`).join('')}</div>` : '<p class="hint">未选择参考原图；添加至少 1 张参考原图后，可填写「本次修改要求」。</p>'}
                </div>
                <label class="dev-field wide">本次修改要求
                    <textarea class="setup-field__input" name="correction" rows="3" ${hasRefs ? '' : 'disabled'} placeholder="${hasRefs ? '描述基于上述参考原图需要修改的细节…' : '需先添加至少 1 张参考原图后才可填写'}">${escape(draft.correction)}</textarea>
                </label>
            </div>`;

        slot.querySelector('[name=stage]')?.addEventListener('change', (event) => {
            draft.stage = event.target.value;
            renderPreview(asset);
        });
        slot.querySelector('[name=styleReference]')?.addEventListener('change', (event) => {
            draft.styleReference = event.target.value;
            renderTaskOptions(asset, draft, jobsFor(asset.id));
            renderPreview(asset);
        });
        slot.querySelector('[name=correction]')?.addEventListener('input', (event) => {
            draft.correction = event.target.value;
        });
        slot.querySelector('#add-ref-candidate')?.addEventListener('click', () => openCandidateRefDialog(previews, draft));
        slot.querySelector('#add-ref-other-asset')?.addEventListener('click', () => openOtherAssetRefDialog(otherPreviews, draft));
        slot.querySelector('#add-ref-local')?.addEventListener('click', () => slot.querySelector('#ref-local-input')?.click());
        slot.querySelector('#ref-local-input')?.addEventListener('change', async (event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = '';
            if (!files.length) return;
            const errors = [];
            for (const file of files) {
                const dot = file.name.lastIndexOf('.');
                const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
                if (file.size <= 0) {
                    errors.push(`${file.name} 为空文件`);
                    continue;
                }
                if (file.size > MAX_IMPORT_BYTES) {
                    errors.push(`${file.name} 超过 25 MB 限制`);
                    continue;
                }
                if (!REFERENCE_EXTENSIONS.includes(ext)) {
                    errors.push(`${file.name} 格式不支持`);
                    continue;
                }
                const key = `upload:${file.name}:${file.size}:${file.lastModified}`;
                if (draft.referenceImages.some((item) => item.key === key)) continue;
                try {
                    const contentBase64 = bytesToBase64(await file.arrayBuffer());
                    const previewUrl = URL.createObjectURL(file);
                    draft.referenceImages.push({
                        key,
                        kind: 'upload',
                        filename: file.name,
                        contentBase64,
                        label: file.name,
                        previewUrl
                    });
                } catch {
                    errors.push(`${file.name} 读取失败`);
                }
            }
            if (errors.length) notify(errors.join('；'), 'error');
            render(asset);
        });
        slot.querySelectorAll('[data-remove-ref]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const key = btn.dataset.removeRef;
                const removed = draft.referenceImages.find((item) => item.key === key);
                revokeRefPreview(removed);
                draft.referenceImages = draft.referenceImages.filter((item) => item.key !== key);
                render(asset);
            });
        });
        slot.querySelector('#clear-refs')?.addEventListener('click', () => {
            draft.referenceImages.forEach(revokeRefPreview);
            draft.referenceImages = [];
            render(asset);
        });

        if (restoreCorrectionFocus && hasRefs) {
            const textarea = slot.querySelector('[name=correction]');
            if (textarea && !textarea.disabled) {
                textarea.focus();
                textarea.setSelectionRange(restoreCorrectionFocus.start, restoreCorrectionFocus.end);
            }
        }
        if (busy) {
            slot.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        }
    }

    function renderPreview(targetAsset = asset) {
        if (!targetAsset || !genPanel) return;
        const activeEl = document.activeElement;
        const restorePromptFocus = activeEl && genPanel.contains(activeEl) && activeEl.dataset?.externalPrompt
            ? { key: activeEl.dataset.externalPrompt, start: activeEl.selectionStart, end: activeEl.selectionEnd }
            : null;

        const draft = draftFor(targetAsset.id);
        const jobs = jobsFor(targetAsset.id);
        const stagedJobs = stagedJobsFor(targetAsset.id);
        const data = getData();
        const config = data?.config;
        const currentAsset = getAssetDraft?.() ?? targetAsset;
        const profile = data?.catalog?.profiles?.[currentAsset.profile];
        const profileLabel = (typeof profile?.label === 'string' && profile.label.trim())
            ? profile.label.trim()
            : (typeof config?.profileLabels?.[currentAsset.profile] === 'string' && config.profileLabels[currentAsset.profile].trim()
                ? config.profileLabels[currentAsset.profile].trim()
                : currentAsset.profile);
        const canvas = currentAsset.canvas ?? profile?.canvas ?? [0, 0];
        const effectiveFormat = formatOverride ?? currentAsset.format ?? config?.defaultFormat ?? 'image';
        const isSvg = effectiveFormat === 'svg';
        const matchingClis = (config?.clis ?? []).filter((entry) => entry.formats.includes(effectiveFormat));
        const route = matchingClis.some((entry) => entry.id === draft.route)
            ? draft.route
            : matchingClis.some((entry) => entry.id === jobs[0]?.spec?.route)
                ? jobs[0].spec.route
                : matchingClis.some((entry) => entry.id === config?.defaultRoute)
                    ? config.defaultRoute
                    : (matchingClis[0]?.id ?? '');
        draft.route = route;
        activeRoute = route || '';

        const stage = draft.stage ?? 'production';
        const master = profile ? state.masters[profile.style] : null;
        const effectiveStyleRef = master && draft.styleReference === 'master' ? 'master' : 'none';
        const previewRefs = collectPreviewReferences(currentAsset, { ...draft, styleReference: effectiveStyleRef });
        const activeCorrection = draft.referenceImages.length >= 1 ? (draft.correction?.trim() ?? '') : '';
        const blockingJob = jobs.find((job) => job.active || ['queued', 'running', 'unknown'].includes(job.status));
        const colors = data?.colors ?? {};
        const allColorEntries = Object.entries(colors);
        const selectedColorTokens = getSelectedColorTokens(draft, colors);
        const selectedColorEntries = selectedColorTokens.map((token) => [token, colors[token]]);
        const colorsExpanded = Boolean(draft.colorsExpanded);
        const deliveryRules = [
            '仅交付当前资产本身；其他资产、文字、动态数值与交互状态由程序组合，不绘制整套使用界面。',
            '无文字、数字、水印或棋盘格背景。主体轮廓完整，小尺寸关键部件清晰。',
            ...(isSvg ? ['输出格式：请直接输出单个完整 <svg> 源码（显式设置 width、height 与 viewBox，仅使用呈现属性与基础矢量元素，不包含脚本、外部资源、文字或滤镜）。'] : [])
        ];

        const externalItems = draft.stagedExternal ?? [];
        const background = profile?.background ?? 'opaque';
        const maxExport = Math.max(...(profile?.exports ?? [0]));
        const isItemCompatible = (item) => (isSvg ? item.isSvg : !item.isSvg);
        const validExternal = externalItems.filter(isItemCompatible);
        const hasIncompatibleExternal = externalItems.some((item) => !isItemCompatible(item));
        const readyGenerated = stagedJobs.filter((job) => job.status === 'candidate' && job.preview);
        const activeStagedCount = stagedJobs.filter((job) => job.active).length;
        const readyTotal = readyGenerated.length + validExternal.length;
        const totalStaged = stagedJobs.length + externalItems.length;
        const externalAccept = isSvg ? '.svg,image/svg+xml' : RASTER_ACCEPT;
        const externalRuleHint = isSvg
            ? '外部导入仅支持 .svg（可多选，单文件 ≤ 25 MB）；未填写提示词时将自动复制一份当前资产的完整需求。'
            : '外部导入支持 PNG / JPG / WebP / GIF / TIFF / AVIF（可多选，单文件 ≤ 25 MB，确认后自动转为 PNG）；未填写提示词时将自动复制一份当前资产的完整需求。';

        genPanel.innerHTML = `<div class="inspector-form">
            <div class="inspector-form__body">
                <div class="brief-preview">
                    <div class="brief-preview__head">
                        <div>
                            <h3 class="brief-preview__title">${escape(currentAsset.name || currentAsset.id)}</h3>
                            <p class="brief-preview__subtitle">需求信息预览 · <code>${escape(currentAsset.id)}</code></p>
                        </div>
                        <span class="badge">${escape(stageLabels[stage] ?? stage)}</span>
                    </div>
                    <dl class="brief-meta-grid">
                        <div><dt>资产类别</dt><dd>${escape(profileLabel)}</dd></div>
                        <div><dt>图像类型</dt><dd>${escape(formatLabels[effectiveFormat] ?? effectiveFormat)}</dd></div>
                        <div><dt>画布尺寸</dt><dd>${escape(`${canvas[0]} × ${canvas[1]} px`)}</dd></div>
                        <div><dt>背景要求</dt><dd>${escape(profile?.background === 'transparent' ? '真实透明' : '完整不透明背景')}</dd></div>
                        <div><dt>导出尺寸</dt><dd>${escape((profile?.exports ?? []).join(' / '))} px</dd></div>
                        <div><dt>设计来源</dt><dd>${escape(currentAsset.source ? `${currentAsset.source}${currentAsset.heading ? ` · ${currentAsset.heading}` : ''}` : '—')}</dd></div>
                    </dl>
                    <section class="brief-section">
                        <h4>主体与画面描述</h4>
                        <p class="brief-prose">${escape(currentAsset.brief || '（未填写）')}</p>
                    </section>
                    <section class="brief-section">
                        <h4>共同风格描述</h4>
                        <p class="brief-prose">${escape(profile?.prompt ?? '')}</p>
                    </section>
                    <section class="brief-section brief-colors" id="brief-colors-section">
                        <div class="brief-colors__head">
                            <div class="brief-colors__title-group">
                                <h4>项目配色参考</h4>
                                <span class="badge">${selectedColorEntries.length ? `已选 ${selectedColorEntries.length}/${allColorEntries.length}` : '未选'}</span>
                            </div>
                            <div class="brief-colors__controls">
                                ${colorsExpanded && allColorEntries.length ? `
                                    <button type="button" class="button button--ghost button--sm" id="colors-all-on" ${selectedColorEntries.length === allColorEntries.length ? 'disabled' : ''}>全部开启</button>
                                    <button type="button" class="button button--ghost button--sm" id="colors-all-off" ${selectedColorEntries.length === 0 ? 'disabled' : ''}>全部关闭</button>
                                ` : ''}
                                <button type="button" class="button button--ghost button--sm" id="toggle-colors-expand" aria-expanded="${colorsExpanded ? 'true' : 'false'}">${colorsExpanded ? '收起' : '展开'}</button>
                            </div>
                        </div>
                        ${colorsExpanded
                            ? (allColorEntries.length
                                ? `<div class="brief-swatches">
                                    ${allColorEntries.map(([token, hex]) => {
                                        const active = draft.selectedColors.has(token);
                                        return `<button type="button" class="brief-swatch brief-swatch--toggle" data-toggle-color="${escape(token)}" aria-pressed="${active ? 'true' : 'false'}">
                                            <i class="brief-swatch__dot" style="background:${escape(hex)}"></i>
                                            <span>${escape(token)}</span>
                                            <code>${escape(hex)}</code>
                                        </button>`;
                                    }).join('')}
                                </div>`
                                : '<p class="hint">当前项目未配置配色。</p>')
                            : (selectedColorEntries.length
                                ? `<div class="brief-swatches">
                                    ${selectedColorEntries.map(([token, hex]) => `
                                        <span class="brief-swatch">
                                            <i class="brief-swatch__dot" style="background:${escape(hex)}"></i>
                                            <span>${escape(token)}</span>
                                            <code>${escape(hex)}</code>
                                        </span>`).join('')}
                                </div>`
                                : '<p class="hint">未选择配色参考（默认不包含颜色；展开后可选中所需配色）。</p>')}
                    </section>
                    <section class="brief-section">
                        <h4>交付规范</h4>
                        <ul class="brief-rules">${deliveryRules.map((rule) => `<li>${escape(rule)}</li>`).join('')}</ul>
                    </section>
                    <section class="brief-section">
                        <h4>参考图像（${previewRefs.length}）</h4>
                        ${previewRefs.length ? `<div class="brief-ref-grid">${previewRefs.map((ref, idx) => `
                            <figure class="brief-ref-card">
                                <div class="brief-ref-card__thumb"><img src="${escape(ref.previewUrl)}" alt="参考图 ${idx + 1}"></div>
                                <figcaption>
                                    <div class="ref-card__tags">
                                        <span class="badge">参考图 ${idx + 1}</span>
                                        <span class="badge">${escape(ref.roleLabel)}</span>
                                    </div>
                                    <span class="brief-ref-card__label" title="${escape(ref.label)}">${escape(ref.sourceLabel)} · ${escape(ref.label)}</span>
                                </figcaption>
                            </figure>`).join('')}</div>` : '<p class="hint">未附加参考图像</p>'}
                    </section>
                    ${activeCorrection ? `<section class="brief-section"><h4>本次修改要求</h4><p class="brief-prose">${escape(activeCorrection)}</p></section>` : ''}
                </div>
                <div class="step2-tool-section">
                    ${matchingClis.length ? `
                        <div class="dev-field">
                            <div class="dev-field__head">
                                <label for="gen-route">生成工具</label>
                                <button type="button" id="cli-pill" class="cli-pill" hidden></button>
                            </div>
                            <div class="tool-generate-row">
                                <select id="gen-route" class="setup-field__input" name="route">${options(matchingClis.map((entry) => [entry.id, entry.label]), route)}</select>
                                <button class="button button--primary" type="button" id="run-generate">生成预览</button>
                            </div>
                        </div>` : `
                        <div class="callout">当前未在本地检测到支持「${escape(formatLabels[effectiveFormat] ?? effectiveFormat)}」的 CLI 工具；可导出 .docx / .pdf 或复制纯文本交付人工或网页端制作，并在下方「添加候选」区导入外部候选。</div>`}
                    ${blockingJob ? `<div class="callout callout--danger" id="generation-block">${blockingJob.active ? '左侧候选列表当前有任务进行中' : '左侧候选列表有未结束任务'}<br><code class="job-id">${escape(blockingJob.id)}</code><br><button class="button button--ghost button--sm" type="button" id="show-blocking-job">${blockingJob.active ? '查看进行中的任务' : '定位未结束任务'}</button></div>` : ''}
                </div>
                <section id="staging-section" class="step2-staging-section" aria-label="添加候选">
                    <div class="staging-head">
                        <div class="staging-head__title">
                            <h4>添加候选</h4>
                            ${activeStagedCount ? `<span class="badge">生成中 ${activeStagedCount} 项</span>` : readyTotal ? `<span class="badge">可添加 ${readyTotal} 项</span>` : ''}
                        </div>
                        <div class="staging-head__actions">
                            <button type="button" class="button button--secondary button--sm" id="add-external-candidate">＋ 导入外部候选</button>
                            ${totalStaged > 0 ? '<button type="button" class="button button--ghost button--sm" id="clear-staged">清空</button>' : ''}
                            <input type="file" id="staging-external-input" multiple accept="${escape(externalAccept)}" hidden>
                        </div>
                    </div>
                    <p class="hint">${escape(externalRuleHint)}</p>
                    ${totalStaged ? `<div class="staging-list">
                        ${stagedJobs.map((job) => {
                            const statusBadge = job.status === 'candidate'
                                ? (job.report?.errors.length ? '未通过检查' : '可添加')
                                : (jobLabels[job.displayStatus] ?? job.status);
                            return `<article class="staging-card">
                                <div class="staging-card__thumb">
                                    ${job.preview ? `<img src="${escape(job.preview)}" alt="生成预览 ${escape(job.id)}">` : `<span>${job.active ? '生成中…' : '无图'}</span>`}
                                </div>
                                <div class="staging-card__body">
                                    <div class="staging-card__meta">
                                        <span class="badge">现场生成</span>
                                        <span class="badge">${escape(toolLabel(job.spec.route))}</span>
                                        <span class="badge">${escape(statusBadge)}</span>
                                    </div>
                                    <code class="job-id">${escape(job.id)}</code>
                                    ${job.error ? `<p class="candidate-item__error">${escape(job.error)}</p>` : ''}
                                    ${job.report?.errors.map((m) => `<p class="candidate-item__error">${escape(m)}</p>`).join('') ?? ''}
                                    ${job.report?.warnings.map((m) => `<p class="hint">${escape(m)}</p>`).join('') ?? ''}
                                    <div class="staging-card__actions">
                                        ${!job.active && ['unknown', 'running', 'queued'].includes(job.status) && job.collectable ? `<button type="button" class="button button--secondary button--sm" data-collect-staged="${escape(job.id)}">收集结果</button>` : ''}
                                        ${!job.active ? `<button type="button" class="button button--ghost button--sm" data-discard-staged="${escape(job.id)}">移除</button>` : ''}
                                    </div>
                                </div>
                            </article>`;
                        }).join('')}
                        ${externalItems.map((item) => {
                            const compatible = isItemCompatible(item);
                            const cropInfo = compatible ? syncExternalItemCrop(item, canvas, background) : null;
                            const ratioMismatch = Boolean(cropInfo?.ratioMismatch);
                            const srcTooSmall = Boolean(item.width && item.height && maxExport > 0 && Math.max(item.width, item.height) < maxExport);
                            const outTooSmall = Boolean(cropInfo && maxExport > 0 && Math.max(cropInfo.outWidth, cropInfo.outHeight) < maxExport);
                            const tooSmall = srcTooSmall || outTooSmall;
                            const canEditCrop = compatible && !item.isSvg && Boolean(item.width && item.height);
                            const thumbScale = canvas[0] && canvas[1] ? Math.min(72 / canvas[0], 72 / canvas[1]) : 1;
                            const thumbW = Math.max(24, Math.round(canvas[0] * thumbScale));
                            const thumbH = Math.max(24, Math.round(canvas[1] * thumbScale));
                            const thumbMarkup = canEditCrop && item.crop && cropInfo
                                ? `<div class="staging-card__thumb staging-card__thumb--clickable" data-edit-crop="${escape(item.key)}" title="点击调整裁切与缩放"><div class="staging-card__frame" style="width:${thumbW}px;height:${thumbH}px"><img src="${escape(item.previewUrl)}" alt="${escape(item.filename)}" style="width:${cropInfo.dispW * 100}%;height:${cropInfo.dispH * 100}%;left:${(0.5 + cropInfo.offsetX - cropInfo.dispW / 2) * 100}%;top:${(0.5 + cropInfo.offsetY - cropInfo.dispH / 2) * 100}%"></div></div>`
                                : `<div class="staging-card__thumb${canEditCrop ? ' staging-card__thumb--clickable' : ''}"${canEditCrop ? ` data-edit-crop="${escape(item.key)}" title="点击调整裁切与缩放"` : ''}><img src="${escape(item.previewUrl)}" alt="${escape(item.filename)}"></div>`;
                            return `<article class="staging-card${(!compatible || tooSmall) ? ' staging-card--warn' : ''}">
                                ${thumbMarkup}
                                <div class="staging-card__body">
                                    <div class="staging-card__meta">
                                        <span class="badge">外部导入</span>
                                        <span class="badge">${escape(formatFileSize(item.size))}</span>
                                        ${item.width && item.height ? `<span class="badge">${item.width}×${item.height}</span>` : ''}
                                        <span class="badge">${item.isSvg ? 'SVG' : '转 PNG'}</span>
                                        ${!compatible ? '<span class="stale-tag">类型不匹配</span>' : ''}
                                        ${compatible && !item.isSvg && item.width && item.height && !ratioMismatch && !tooSmall ? '<span class="badge">比例一致</span>' : ''}
                                        ${compatible && ratioMismatch && background === 'transparent' ? '<span class="badge badge--warn">比例不匹配 · 透明适配</span>' : ''}
                                        ${compatible && ratioMismatch && background === 'opaque' ? '<span class="badge badge--warn">比例不匹配 · 裁切适配</span>' : ''}
                                        ${compatible && tooSmall ? `<span class="badge badge--danger">分辨率不足（&lt; ${maxExport}px）</span>` : ''}
                                    </div>
                                    <strong class="staging-card__name" title="${escape(item.filename)}">${escape(item.filename)}</strong>
                                    ${compatible && tooSmall ? `<p class="candidate-item__error">分辨率不足：${srcTooSmall ? `原图长边 ${Math.max(item.width, item.height)}px` : `裁切后长边 ${Math.max(cropInfo.outWidth, cropInfo.outHeight)}px`} 小于最大导出尺寸 ${maxExport}px（不会自动放大，导入后仅作对比，不可保存为交付版本）。</p>` : ''}
                                    <input type="text" class="setup-field__input staging-card__prompt" data-external-prompt="${escape(item.key)}" value="${escape(item.prompt)}" placeholder="可选：输入提示词；留空则自动复制当前需求">
                                    <div class="staging-card__actions">
                                        ${canEditCrop ? `<button type="button" class="button ${ratioMismatch ? 'button--secondary' : 'button--ghost'} button--sm" data-edit-crop="${escape(item.key)}">${ratioMismatch ? (background === 'transparent' ? '调整缩放与位置' : '调整裁切') : '裁切调整'}</button>` : ''}
                                        <button type="button" class="button button--ghost button--sm" data-remove-external="${escape(item.key)}">移除</button>
                                    </div>
                                </div>
                            </article>`;
                        }).join('')}
                    </div>
                    <div class="staging-commit-bar">
                        <span class="staging-commit-bar__summary">
                            可添加 ${readyTotal} 项（现场生成 ${readyGenerated.length} · 外部导入 ${validExternal.length}）${hasIncompatibleExternal ? ' · 请移除类型不匹配的文件' : ''}
                        </span>
                        <button type="button" class="button button--primary" id="commit-candidates" ${readyTotal === 0 || hasIncompatibleExternal || busy ? 'disabled' : ''}>确认添加候选（${readyTotal}）</button>
                    </div>` : '<p class="hint">暂无待添加项；可在上方点击「生成预览」或点击「＋ 导入外部候选」多选文件，再统一添加到左侧候选列表。</p>'}
                </section>
            </div>
            <div class="inspector-footer inspector-footer--split">
                <button class="button button--ghost" type="button" id="back-step1">← 上一步</button>
                <div class="inspector-footer__group">
                    <button class="button button--secondary" type="button" id="copy-prompt" title="仅复制不涉及参考图像的纯文本需求">复制文本</button>
                    <button class="button button--secondary" type="button" id="export-docx">导出 .docx</button>
                    <button class="button button--secondary" type="button" id="export-pdf">导出 .pdf</button>
                </div>
            </div>
        </div>`;

        updateCliPill();

        genPanel.querySelector('#toggle-colors-expand')?.addEventListener('click', () => {
            draft.colorsExpanded = !draft.colorsExpanded;
            render(asset);
        });
        genPanel.querySelector('#colors-all-on')?.addEventListener('click', () => {
            if (!draft.colorsExpanded) return;
            draft.selectedColors = new Set(Object.keys(colors));
            render(asset);
        });
        genPanel.querySelector('#colors-all-off')?.addEventListener('click', () => {
            if (!draft.colorsExpanded) return;
            draft.selectedColors.clear();
            render(asset);
        });
        genPanel.querySelectorAll('[data-toggle-color]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (!draft.colorsExpanded) return;
                const token = btn.dataset.toggleColor;
                if (!token) return;
                if (draft.selectedColors.has(token)) draft.selectedColors.delete(token);
                else draft.selectedColors.add(token);
                render(asset);
            });
        });

        genPanel.querySelector('[name=route]')?.addEventListener('change', (event) => {
            draft.route = event.target.value;
            activeRoute = event.target.value;
            updateCliPill();
        });
        genPanel.querySelector('#show-blocking-job')?.addEventListener('click', () => {
            draft.job = blockingJob.id;
            render(asset);
        });
        genPanel.querySelector('#back-step1')?.addEventListener('click', () => onRequestStep?.('step1'));
        genPanel.querySelector('#copy-prompt')?.addEventListener('click', async () => {
            if (validateSpec && !validateSpec()) return;
            const latestAsset = getAssetDraft?.() ?? asset;
            if (!latestAsset) return;
            try {
                await copyToClipboard(buildTextOnlyPrompt(latestAsset, draft));
                notify('已复制纯文本需求（不含图像引用内容）', 'success');
                flashMessage('已复制纯文本需求（不含图像引用内容）', 'success');
            } catch (error) {
                notify(error.message, 'error');
                flashMessage(error.message, 'error');
            }
        });

        const exportBrief = async (ext, button) => {
            if (validateSpec && !validateSpec()) return;
            const latestAsset = getAssetDraft?.() ?? asset;
            if (!latestAsset) return;
            const originalText = button.textContent;
            button.disabled = true;
            button.textContent = `导出 ${ext.toUpperCase()}…`;
            try {
                const response = await fetch(`${normalizedBase}/api/export`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        format: ext,
                        asset: latestAsset,
                        assetId: asset.id,
                        stage,
                        styleReference: effectiveStyleRef,
                        referenceImages: serializeReferenceImages(draft),
                        selectedColors: getSelectedColorTokens(draft, colors),
                        correction: activeCorrection
                    })
                });
                if (!response.ok) {
                    const err = await response.json().catch(() => ({}));
                    throw new Error(err.error || `导出 .${ext} 失败`);
                }
                const blob = await response.blob();
                const downloadUrl = URL.createObjectURL(blob);
                const anchor = document.createElement('a');
                anchor.href = downloadUrl;
                anchor.download = `${latestAsset.id || asset.id}-brief.${ext}`;
                document.body.append(anchor);
                anchor.click();
                anchor.remove();
                setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
                notify(`已导出 .${ext}`, 'success');
                flashMessage(`已导出 .${ext}`, 'success');
            } catch (error) {
                notify(error.message, 'error');
                flashMessage(error.message, 'error');
            } finally {
                button.disabled = busy;
                button.textContent = originalText;
            }
        };

        genPanel.querySelector('#export-docx')?.addEventListener('click', (event) => exportBrief('docx', event.currentTarget));
        genPanel.querySelector('#export-pdf')?.addEventListener('click', (event) => exportBrief('pdf', event.currentTarget));

        genPanel.querySelector('#run-generate')?.addEventListener('click', () => {
            if (busy || !matchingClis.length) return;
            const selectedRoute = genPanel.querySelector('[name=route]')?.value || route;
            const assetId = asset.id;
            const refPayload = serializeReferenceImages(draft);
            const correctionText = refPayload.length ? (draft.correction ?? '') : '';
            perform(async () => {
                if (!await beforeGenerate()) return null;
                return {
                    action: 'generate',
                    staged: true,
                    assetId,
                    revision: getData().revision,
                    route: selectedRoute,
                    format: effectiveFormat,
                    stage,
                    styleReference: effectiveStyleRef,
                    referenceImages: refPayload,
                    selectedColors: getSelectedColorTokens(draft, colors),
                    correction: correctionText
                };
            }, () => { notify('已提交预览生成'); });
        });

        genPanel.querySelector('#add-external-candidate')?.addEventListener('click', () => {
            genPanel.querySelector('#staging-external-input')?.click();
        });

        genPanel.querySelector('#staging-external-input')?.addEventListener('change', async (event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = '';
            if (!files.length) return;
            const errors = [];
            const addedItems = [];
            for (const file of files) {
                const dot = file.name.lastIndexOf('.');
                const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
                const fileIsSvg = ext === '.svg' || file.type === 'image/svg+xml';
                if (file.size <= 0) {
                    errors.push(`${file.name} 为空文件`);
                    continue;
                }
                if (file.size > MAX_IMPORT_BYTES) {
                    errors.push(`${file.name} 超过 25 MB 限制`);
                    continue;
                }
                if (isSvg && !fileIsSvg) {
                    errors.push(`${file.name} 非 .svg 文件`);
                    continue;
                }
                if (!isSvg && (fileIsSvg || (ext && !RASTER_IMPORT_EXTENSIONS.includes(ext)))) {
                    errors.push(`${file.name} 格式不支持`);
                    continue;
                }
                const key = `ext:${file.name}:${file.size}:${file.lastModified}`;
                if (draft.stagedExternal.some((entry) => entry.key === key)) continue;
                try {
                    const contentBase64 = bytesToBase64(await file.arrayBuffer());
                    const previewUrl = URL.createObjectURL(file);
                    const dims = await loadImageDimensions(previewUrl);
                    const entry = {
                        key,
                        filename: file.name,
                        size: file.size,
                        ext,
                        isSvg: fileIsSvg,
                        width: dims?.width ?? null,
                        height: dims?.height ?? null,
                        crop: null,
                        cropSpecKey: '',
                        contentBase64,
                        previewUrl,
                        prompt: ''
                    };
                    syncExternalItemCrop(entry, canvas, background);
                    draft.stagedExternal.push(entry);
                    addedItems.push(entry);
                } catch {
                    errors.push(`${file.name} 读取失败`);
                }
            }
            if (errors.length) notify(errors.join('；'), 'error');
            renderPreview(asset);
            if (addedItems.length === 1 && !addedItems[0].isSvg && addedItems[0].width && addedItems[0].height && background === 'opaque') {
                const metrics = syncExternalItemCrop(addedItems[0], canvas, background);
                if (metrics?.ratioMismatch) {
                    openCropEditorDialog(addedItems[0], { canvas, exports: profile?.exports ?? [], background });
                }
            }
        });

        genPanel.querySelectorAll('[data-edit-crop]').forEach((el) => {
            el.addEventListener('click', () => {
                const entry = draft.stagedExternal.find((item) => item.key === el.dataset.editCrop);
                if (entry) openCropEditorDialog(entry, { canvas, exports: profile?.exports ?? [], background });
            });
        });

        genPanel.querySelectorAll('[data-external-prompt]').forEach((input) => {
            input.addEventListener('input', () => {
                const entry = draft.stagedExternal.find((item) => item.key === input.dataset.externalPrompt);
                if (entry) entry.prompt = input.value;
            });
        });

        genPanel.querySelectorAll('[data-remove-external]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const key = btn.dataset.removeExternal;
                const removed = draft.stagedExternal.find((item) => item.key === key);
                revokeExternalPreview(removed);
                draft.stagedExternal = draft.stagedExternal.filter((item) => item.key !== key);
                renderPreview(asset);
            });
        });

        genPanel.querySelectorAll('[data-collect-staged]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const target = stagedJobs.find((entry) => entry.id === btn.dataset.collectStaged);
                if (!target) return;
                perform({ action: 'collect', job: target.id, revision: target.revision }, () => notify('已收集预览结果', 'success'));
            });
        });

        genPanel.querySelectorAll('[data-discard-staged]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const target = stagedJobs.find((entry) => entry.id === btn.dataset.discardStaged);
                if (!target) return;
                perform({ action: 'discard-staged', job: target.id, revision: target.revision }, () => notify('已移除预览'));
            });
        });

        genPanel.querySelector('#clear-staged')?.addEventListener('click', async () => {
            if (busy) return;
            draft.stagedExternal.forEach(revokeExternalPreview);
            draft.stagedExternal = [];
            const removable = stagedJobs.filter((job) => !job.active);
            if (!removable.length) {
                renderPreview(asset);
                return;
            }
            busy = true;
            genPanel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
            try {
                for (const job of removable) {
                    await request({ action: 'discard-staged', job: job.id, revision: job.revision });
                }
                await refresh(true);
                notify('已清空待添加项');
            } catch (error) {
                notify(error.message, 'error');
            } finally {
                busy = false;
                if (asset && !stagePanel.hidden) render(asset);
            }
        });

        genPanel.querySelector('#commit-candidates')?.addEventListener('click', () => {
            if (busy || readyTotal === 0 || hasIncompatibleExternal) return;
            const stagedIds = readyGenerated.map((job) => job.id);
            const extBatch = validExternal.map((item) => {
                syncExternalItemCrop(item, canvas, background);
                return {
                    filename: item.filename,
                    format: item.isSvg ? 'svg' : 'image',
                    stage,
                    prompt: item.prompt,
                    ...(item.crop ? { crop: item.crop } : {}),
                    contentBase64: item.contentBase64
                };
            });
            const committedKeys = new Set(validExternal.map((item) => item.key));
            const assetId = asset.id;
            perform(async () => {
                if (!await beforeGenerate()) return null;
                return {
                    action: 'commit-candidates',
                    assetId,
                    revision: getData().revision,
                    format: effectiveFormat,
                    stage,
                    stagedJobIds: stagedIds,
                    externalImports: extBatch
                };
            }, (result) => {
                draft.stagedExternal.forEach((item) => {
                    if (committedKeys.has(item.key)) revokeExternalPreview(item);
                });
                draft.stagedExternal = draft.stagedExternal.filter((item) => !committedKeys.has(item.key));
                if (result.jobs?.length) draft.job = result.jobs.at(-1);
                notify(`已添加 ${result.jobs?.length ?? readyTotal} 个候选（现场生成 ${result.promoted?.length ?? 0} · 外部导入 ${result.imported?.length ?? 0}）`, 'success');
            });
        });

        if (restorePromptFocus) {
            const input = [...genPanel.querySelectorAll('[data-external-prompt]')].find((el) => el.dataset.externalPrompt === restorePromptFocus.key);
            if (input) {
                input.focus();
                input.setSelectionRange(restorePromptFocus.start, restorePromptFocus.end);
            }
        }
        if (busy) {
            genPanel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        }
    }

    function render(nextAsset) {
        if (nextAsset?.id !== asset?.id) formatOverride = null;
        asset = nextAsset;
        if (!asset) {
            updateCliPill();
            stagePanel.innerHTML = '';
            genPanel.innerHTML = '';
            const slot = document.querySelector('#task-options-slot');
            if (slot) slot.innerHTML = '';
            if (genDot) genDot.hidden = true;
            return;
        }

        const draft = draftFor(asset.id);
        const jobs = jobsFor(asset.id);
        const stagedJobs = stagedJobsFor(asset.id);
        const summary = state.states[asset.id];
        const selected = jobs.find((job) => job.id === draft.job)
            ?? (summary?.state === 'review' ? jobs.find((job) => summary.pending.includes(job.id)) : summary?.state === 'approved' ? jobs.find((job) => job.id === summary.approved) : null)
            ?? jobs[0];
        draft.job = selected?.id;
        const blockingJob = jobs.find((job) => job.active || ['queued', 'running', 'unknown'].includes(job.status));
        if (genDot) genDot.hidden = !(blockingJob || stagedJobs.some((job) => job.active));

        const gameBg = state.colors['surface-glass'] ?? state.colors.surface ?? Object.values(state.colors)[0] ?? '#ffffff';
        const compareBackdrop = compareBackdrops.some(([key]) => key === draft.backdrop) ? draft.backdrop : 'game';
        const compareBackdropLabel = compareBackdrops.find(([key]) => key === compareBackdrop)?.[1] ?? '游戏底';
        const compareBackdropStyle = compareBackdrop === 'game' ? ` style="background:${escape(gameBg)}"` : '';
        const previewJobs = jobs.filter((entry) => entry.preview);
        const previewIndex = selected?.preview ? previewJobs.findIndex((entry) => entry.id === selected.id) : -1;

        stagePanel.innerHTML = `
            <div class="stage-card">
                ${selected?.preview ? `<div class="stage-preview-split">
                    <div class="stage-preview-pane">
                        <button type="button" class="stage-canvas stage-canvas--checker stage-canvas--zoomable" data-zoom-job="${escape(selected.id)}" aria-label="放大查看 ${escape(selected.id)}" title="点击放大查看">
                            <img src="${escape(selected.preview)}" alt="候选 ${escape(selected.id)}（棋盘格透明底）">
                        </button>
                        <div class="stage-preview-pane__bar">
                            <span class="stage-preview-pane__label">棋盘格透明底</span>
                            <div class="stage-preview-pane__actions">
                                <button type="button" class="button button--ghost button--sm" data-zoom-job="${escape(selected.id)}">放大查看</button>
                                ${selected.spec.format === 'svg' ? `<a class="button button--ghost button--sm" href="${normalizedBase}/source?job=${encodeURIComponent(selected.id)}">下载 SVG</a>` : ''}
                            </div>
                        </div>
                    </div>
                    <div class="stage-preview-pane">
                        <div class="stage-canvas stage-canvas--${escape(compareBackdrop)}"${compareBackdropStyle}>
                            <img src="${escape(selected.preview)}" alt="候选 ${escape(selected.id)}（${escape(compareBackdropLabel)}）">
                        </div>
                        <div class="stage-preview-pane__bar">
                            <div class="backdrop-switcher" role="group" aria-label="对比底色">
                                ${compareBackdrops.map(([key, label]) => `<button type="button" class="filter-chip" data-backdrop="${key}" aria-pressed="${compareBackdrop === key}">${label}</button>`).join('')}
                            </div>
                        </div>
                    </div>
                </div>` : `<div class="stage-canvas-wrap">
                    <div class="stage-canvas stage-canvas--checker">
                        <div class="stage-empty">${selected ? (selected.active ? '生成中…' : '无预览图') : '暂无候选'}<div class="stage-empty__actions"><button type="button" class="button button--primary button--sm" id="stage-go-generate">前往添加候选</button></div></div>
                    </div>
                </div>`}
                ${selected ? `<div class="stage-decision">
                    <div class="stage-decision__meta">
                        ${previewJobs.length > 1 && previewIndex >= 0 ? `<div class="stage-nav" role="group" aria-label="切换候选预览">
                            <button type="button" class="button button--ghost button--sm" id="stage-prev" ${previewIndex <= 0 ? 'disabled' : ''} title="上一张">← 上一张</button>
                            <span class="stage-nav__count">${previewIndex + 1} / ${previewJobs.length}</span>
                            <button type="button" class="button button--ghost button--sm" id="stage-next" ${previewIndex >= previewJobs.length - 1 ? 'disabled' : ''} title="下一张">下一张 →</button>
                        </div>` : ''}
                        <span class="badge">${escape(selected.report?.errors.length ? '技术检查未通过' : jobLabels[selected.displayStatus])}</span>
                        <code class="job-id">${escape(selected.id)}</code>
                    </div>
                    <div class="stage-decision__actions">
                        ${selected.preview ? `<button type="button" class="button button--secondary button--sm" id="refine-selected">基于此图微调</button>` : ''}
                        ${selected.status === 'candidate' ? `<button type="button" class="button button--secondary button--sm" id="save-master" ${selected.stale || selected.report?.errors.length ? 'disabled' : ''}>保存并设为风格参考</button>` : ''}
                        <button type="button" class="button button--primary button--sm" id="save-version" ${selected.status !== 'candidate' || selected.stale || selected.report?.errors.length ? 'disabled' : ''}>${selected.status === 'approved' ? '版本已保存' : '保存选中版本'}</button>
                    </div>
                </div>
                ${selected.stale ? `<p class="callout callout--danger">${escape(selected.stale)}</p>` : ''}
                ${selected.error ? `<p class="callout callout--danger">${escape(selected.error)}</p>` : ''}
                ${selected.report?.errors.map((message) => `<p class="callout callout--danger">技术检查未通过：${escape(message)}</p>`).join('') ?? ''}
                ${selected.report?.warnings.map((message) => `<p class="callout">${escape(message)}</p>`).join('') ?? ''}
                ${!selected.active && ['unknown', 'running', 'queued'].includes(selected.status) ? `<div class="callout callout--danger">
                    <p>任务中断，请尝试收集结果或结束任务。</p>
                    <div class="dev-menu__actions">
                        ${selected.collectable ? '<button class="button button--sm" type="button" id="collect-result">收集已有结果</button>' : ''}
                        <button class="button button--danger button--sm" type="button" id="dismiss-job">结束此次任务</button>
                    </div>
                </div>` : ''}` : ''}
            </div>
            <div class="filmstrip-section">
                <div class="filmstrip-header">
                    <h3>候选版本（${jobs.length}）</h3>
                    <button type="button" class="button button--secondary button--sm" id="go-add-candidate">＋ 添加候选</button>
                </div>
                ${jobs.length ? `<div class="candidate-list" role="radiogroup" aria-label="选择候选版本">${jobs.map((job) => renderCandidateItem(job, selected, draft)).join('')}</div>` : '<p class="empty">暂无候选</p>'}
            </div>`;

        stagePanel.querySelectorAll('[data-backdrop]').forEach((btn) => {
            btn.onclick = () => { draft.backdrop = btn.dataset.backdrop; render(asset); };
        });
        stagePanel.querySelector('#stage-prev')?.addEventListener('click', () => {
            if (previewIndex > 0) {
                draft.job = previewJobs[previewIndex - 1].id;
                render(asset);
            }
        });
        stagePanel.querySelector('#stage-next')?.addEventListener('click', () => {
            if (previewIndex >= 0 && previewIndex < previewJobs.length - 1) {
                draft.job = previewJobs[previewIndex + 1].id;
                render(asset);
            }
        });
        stagePanel.querySelectorAll('[data-zoom-job]').forEach((el) => {
            el.addEventListener('click', (event) => {
                event.stopPropagation();
                const zoomItems = previewJobs.map((entry) => ({
                    id: entry.id,
                    src: entry.original ?? imageUrl(entry, 'original'),
                    title: entry.id,
                    alt: `候选 ${entry.id}`
                }));
                const initialIndex = zoomItems.findIndex((entry) => entry.id === el.dataset.zoomJob);
                if (initialIndex < 0) return;
                openImageZoomDialog({ items: zoomItems, initialIndex });
            });
        });
        const goToStaging = () => {
            onRequestStep?.('step2');
            document.querySelector('#staging-section')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        };
        stagePanel.querySelector('#stage-go-generate')?.addEventListener('click', goToStaging);
        stagePanel.querySelector('#go-add-candidate')?.addEventListener('click', goToStaging);
        stagePanel.querySelector('#refine-selected')?.addEventListener('click', () => {
            if (!draft.referenceImages.some((ref) => ref.kind === 'candidate' && ref.jobId === selected.id)) {
                draft.referenceImages.push({
                    key: `candidate:${selected.id}`,
                    kind: 'candidate',
                    jobId: selected.id,
                    assetId: asset.id,
                    label: selected.id,
                    previewUrl: selected.preview
                });
            }
            render(asset);
            onRequestRefine?.();
        });
        stagePanel.querySelectorAll('[name=candidate]').forEach((input) => input.addEventListener('change', () => { draft.job = input.value; render(asset); }));
        stagePanel.querySelectorAll('[data-select-job]').forEach((item) => {
            item.addEventListener('click', (event) => {
                if (event.target.closest('button, a, details, summary, input')) return;
                draft.job = item.dataset.selectJob;
                render(asset);
            });
        });
        stagePanel.querySelectorAll('[data-prompt-job]').forEach((detailsEl) => {
            detailsEl.addEventListener('toggle', () => {
                if (detailsEl.open) draft.openPrompts.add(detailsEl.dataset.promptJob);
                else draft.openPrompts.delete(detailsEl.dataset.promptJob);
            });
        });
        stagePanel.querySelectorAll('[data-copy-prompt]').forEach((btn) => {
            btn.addEventListener('click', async (event) => {
                event.stopPropagation();
                const target = jobs.find((entry) => entry.id === btn.dataset.copyPrompt);
                if (!target) return;
                try {
                    await copyToClipboard(target.prompt);
                    notify('已复制需求快照', 'success');
                    flashMessage('已复制需求快照', 'success');
                } catch (error) {
                    notify(error.message, 'error');
                    flashMessage(error.message, 'error');
                }
            });
        });
        stagePanel.querySelectorAll('[data-delete-job]').forEach((btn) => {
            btn.addEventListener('click', async (event) => {
                event.stopPropagation();
                const target = jobs.find((entry) => entry.id === btn.dataset.deleteJob);
                if (!target || !target.deletable) return;
                if (await askConfirm('删除候选版本', `确认删除候选版本“${target.id}”？此操作不可撤销。`, '确认删除', { danger: true })) {
                    perform({ action: 'delete', job: target.id, revision: target.revision, confirmed: true }, () => {
                        if (draft.job === target.id) draft.job = undefined;
                        draft.referenceImages = draft.referenceImages.filter((ref) => !(ref.kind === 'candidate' && ref.jobId === target.id));
                        draft.openPrompts.delete(target.id);
                        notify('已删除候选版本');
                    });
                }
            });
        });
        stagePanel.querySelector('#collect-result')?.addEventListener('click', () => perform({ action: 'collect', job: selected.id, revision: selected.revision }, () => notify('已收集结果', 'success')));
        stagePanel.querySelector('#dismiss-job')?.addEventListener('click', async () => {
            if (await askConfirm('结束任务', '结束此次任务？', '确认结束', { danger: true })) {
                perform({ action: 'dismiss', job: selected.id, revision: selected.revision, confirmed: true }, () => notify('此次任务已结束'));
            }
        });
        const saveVersion = (masterFlag = false) => {
            if (!canSaveVersion()) return;
            perform({ action: 'save', job: selected.id, revision: selected.revision, master: masterFlag }, () => notify(masterFlag ? '已保存并设为风格参考' : '版本已保存', 'success'));
        };
        stagePanel.querySelector('#save-version')?.addEventListener('click', () => saveVersion(false));
        stagePanel.querySelector('#save-master')?.addEventListener('click', () => saveVersion(true));

        renderTaskOptions(asset, draft, jobs);
        renderPreview(asset);

        if (busy) {
            stagePanel.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        }
    }

    function onSpecDraftChange() {
        if (!asset || stagePanel.hidden || busy) return;
        const draft = draftFor(asset.id);
        renderTaskOptions(asset, draft, jobsFor(asset.id));
        renderPreview(asset);
    }

    return {
        refresh,
        inspectCli,
        setActiveRoute,
        setActiveFormat,
        render,
        renderPreview: () => renderPreview(asset),
        onSpecDraftChange,
        stateFor: (id) => state.states[id],
        jobsFor,
        get state() { return state; },
        get busy() { return busy; }
    };
}

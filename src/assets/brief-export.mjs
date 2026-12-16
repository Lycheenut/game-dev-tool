import { readFile } from 'node:fs/promises';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { normalizeAssetOptions } from './options.mjs';
import { localPath, readProject, resolveEditReferences } from './pipeline.mjs';
import { normalizeReferenceImageBytes } from './images.mjs';

const fail = (message, status = 422) => Object.assign(new Error(message), { status });

const STAGE_LABELS = {
    production: '交付候选',
    explore: '视觉探索'
};

const FORMAT_LABELS = {
    image: '位图（文生图）',
    svg: '矢量图（SVG）'
};

const BACKGROUND_LABELS = {
    transparent: '真实透明（保留柔和半透明边缘）',
    opaque: '完整不透明背景'
};

const ROLE_LABELS = {
    'edit-target': '参考原图',
    'style-reference': '风格参考'
};

const stripControlChars = (value) => String(value ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');

const escapeXml = (value) => stripControlChars(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

const escapePango = (value) => stripControlChars(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

function formatDisplayTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso ?? '');
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Assemble a complete brief payload from saved catalog state plus live Step 1 overrides.
 */
export async function buildBriefDocument(root, payload = {}, options = {}) {
    const opts = normalizeAssetOptions(options);
    const project = await readProject(root, opts);
    const rawAsset = payload?.asset && typeof payload.asset === 'object' && !Array.isArray(payload.asset) ? payload.asset : {};
    const assetId = String(rawAsset.id ?? payload?.assetId ?? '').trim();
    if (!assetId) throw fail('缺少资产 ID。', 400);

    const savedAsset = project.assets.find((entry) => entry.id === assetId);
    if (!savedAsset && !rawAsset.id) throw fail(`未知资产：${assetId}`, 404);

    const asset = {
        ...(savedAsset ?? {}),
        ...rawAsset,
        id: assetId
    };

    const profile = Object.hasOwn(project.profiles, asset.profile) ? project.profiles[asset.profile] : null;
    if (!profile) throw fail(`未定义类别：${asset.profile}`, 422);

    const name = String(asset.name ?? '').trim();
    const brief = String(asset.brief ?? '').trim();
    if (!name || !brief) throw fail('请填写资产名称与详细画面描述。', 422);

    const format = asset.format ?? opts.defaultFormat ?? 'image';
    if (!['image', 'svg'].includes(format)) throw fail('图像类型只能是 image 或 svg。', 422);

    const canvas = Array.isArray(asset.canvas) ? asset.canvas : profile.canvas;
    const validEdge = (v) => Number.isInteger(v) && v >= 16 && v <= 3840;
    if (!Array.isArray(canvas) || canvas.length !== 2 || !canvas.every(validEdge)) {
        throw fail('画布尺寸必须是 16 到 3840 之间的整数。', 422);
    }

    const stage = payload?.stage === 'explore' ? 'explore' : 'production';
    const profileLabel = (typeof profile.label === 'string' && profile.label.trim())
        ? profile.label.trim()
        : (typeof opts.profileLabels[asset.profile] === 'string' && opts.profileLabels[asset.profile].trim()
            ? opts.profileLabels[asset.profile].trim()
            : asset.profile);

    if (payload?.selectedColors !== undefined && !Array.isArray(payload.selectedColors)) {
        throw fail('配色选择列表格式无效。', 400);
    }
    const colors = Array.isArray(payload?.selectedColors)
        ? Object.fromEntries(Object.entries(project.colors).filter(([token]) => payload.selectedColors.includes(token)))
        : project.colors;

    const rawRefs = payload?.referenceImages === undefined ? [] : payload.referenceImages;
    if (!Array.isArray(rawRefs)) throw fail('参考原图列表格式无效。', 400);
    const { editReferences } = await resolveEditReferences(root, assetId, { ...opts, referenceImages: rawRefs });

    const allRefs = [...editReferences];
    if (payload?.styleReference === 'master') {
        const master = project.masters[profile.style];
        if (!master) throw fail('此类别尚无已批准的风格参考图。', 422);
        const masterRaw = await readFile(localPath(root, master.file));
        const masterBytes = await normalizeReferenceImageBytes(masterRaw, master.file);
        allRefs.push({
            role: 'style-reference',
            bytes: masterBytes,
            label: `风格参考 · ${master.job}`,
            source: { kind: 'master', jobId: master.job, file: master.file }
        });
    }

    const references = await Promise.all(allRefs.map(async (ref) => {
        const meta = await sharp(ref.bytes).metadata();
        return {
            role: ref.role,
            label: ref.label,
            source: ref.source,
            bytes: ref.bytes,
            width: meta.width ?? canvas[0],
            height: meta.height ?? canvas[1]
        };
    }));

    const rawCorrection = typeof payload?.correction === 'string' ? payload.correction.trim() : '';
    const correction = editReferences.length >= 1 ? rawCorrection : '';

    const deliveryRules = [
        '仅交付当前资产本身；其他资产、文字、动态数值与交互状态由程序组合，不绘制整套使用界面。',
        '无文字、数字、水印或棋盘格背景。主体轮廓完整，小尺寸关键部件清晰。',
        ...(format === 'svg'
            ? ['输出格式：请直接输出单个完整 <svg> 源码（显式设置 width、height 与 viewBox，仅使用呈现属性与基础矢量元素，不包含脚本、外部资源、文字或滤镜）。']
            : [])
    ];

    return {
        asset: {
            ...asset,
            name,
            brief,
            format,
            source: String(asset.source ?? ''),
            heading: String(asset.heading ?? '')
        },
        profile,
        profileLabel,
        canvas,
        colors,
        stage,
        format,
        deliveryRules,
        references,
        editTargetCount: editReferences.length,
        correction,
        generatedAt: new Date().toISOString()
    };
}

// ---------------------------------------------------------------------------
// Minimal CRC32 + Deflate ZIP writer for OOXML (.docx)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buffer) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function createZip(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
        const compressed = zlib.deflateRawSync(raw);
        const checksum = crc32(raw);

        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034B50, 0);
        local.writeUInt16LE(20, 4); // version needed
        local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
        local.writeUInt16LE(8, 8); // deflate
        local.writeUInt16LE(0, 10); // mod time
        local.writeUInt16LE(0x5421, 12); // mod date
        local.writeUInt32LE(checksum, 14);
        local.writeUInt32LE(compressed.length, 18);
        local.writeUInt32LE(raw.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);

        localParts.push(local, compressed);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014B50, 0);
        central.writeUInt16LE(20, 4); // version made by
        central.writeUInt16LE(20, 6); // version needed
        central.writeUInt16LE(0x0800, 8); // UTF-8
        central.writeUInt16LE(8, 10); // deflate
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0x5421, 14);
        central.writeUInt32LE(checksum, 16);
        central.writeUInt32LE(compressed.length, 20);
        central.writeUInt32LE(raw.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);

        centralParts.push(central);
        offset += local.length + compressed.length;
    }

    const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054B50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function docxRun(text, { bold = false, sizeHalfPt = 21, color = '1F2937', fontAscii = 'Segoe UI', fontEastAsia = 'Microsoft YaHei' } = {}) {
    return `<w:r><w:rPr><w:rFonts w:ascii="${fontAscii}" w:hAnsi="${fontAscii}" w:eastAsia="${fontEastAsia}"/>${bold ? '<w:b/>' : ''}<w:color w:val="${color}"/><w:sz w:val="${sizeHalfPt}"/><w:szCs w:val="${sizeHalfPt}"/></w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function docxParagraph(runsXml, { spaceBefore = 0, spaceAfter = 100, line = 320, borderBottom = false } = {}) {
    const pBdr = borderBottom ? '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="D1D5DB"/></w:pBdr>' : '';
    return `<w:p><w:pPr>${pBdr}<w:spacing w:before="${spaceBefore}" w:after="${spaceAfter}" w:line="${line}" w:lineRule="auto"/></w:pPr>${runsXml}</w:p>`;
}

function docxHeading(title) {
    return docxParagraph(docxRun(title, { bold: true, sizeHalfPt: 26, color: '0F172A' }), {
        spaceBefore: 220,
        spaceAfter: 90,
        line: 300,
        borderBottom: true
    });
}

function docxMultilineParagraphs(text, opts = {}) {
    const lines = stripControlChars(text).split(/\r?\n/);
    return lines.map((line) => docxParagraph(docxRun(line || ' ', opts), { spaceAfter: 60 })).join('');
}

function docxCell(contentXml, { widthDxa = 4500, fill = null } = {}) {
    const shd = fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : '';
    return `<w:tc><w:tcPr><w:tcW w:w="${widthDxa}" w:type="dxa"/>${shd}<w:tcMar><w:top w:w="90" w:type="dxa"/><w:left w:w="130" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:right w:w="130" w:type="dxa"/></w:tcMar></w:tcPr>${contentXml}</w:tc>`;
}

function docxTable(rowsXml, colWidthsDxa) {
    const grid = colWidthsDxa.map((w) => `<w:gridCol w:w="${w}"/>`).join('');
    return `<w:tbl><w:tblPr><w:tblW w:w="${colWidthsDxa.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/></w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rowsXml}</w:tbl>`;
}

function docxInlineImage(rId, docPrId, widthPx, heightPx, name) {
    const maxW = 5200000;
    const maxH = 3400000;
    const rawW = Math.max(1, widthPx) * 9525;
    const rawH = Math.max(1, heightPx) * 9525;
    const scale = Math.min(1, maxW / rawW, maxH / rawH);
    const cx = Math.max(9525, Math.round(rawW * scale));
    const cy = Math.max(9525, Math.round(rawH * scale));
    const safeName = escapeXml(name);
    return docxParagraph(
        `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${docPrId}" name="${safeName}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${docPrId}" name="${safeName}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`,
        { spaceAfter: 120 }
    );
}

/**
 * Render a brief document to an OOXML (.docx) Buffer.
 */
export async function renderBriefDocx(doc) {
    const metaRows = [
        ['资产名称', doc.asset.name],
        ['资产 ID', doc.asset.id],
        ['资产类别', doc.profileLabel],
        ['图像类型', FORMAT_LABELS[doc.format] ?? doc.format],
        ['用途', STAGE_LABELS[doc.stage] ?? doc.stage],
        ['画布尺寸', `${doc.canvas[0]} × ${doc.canvas[1]} px`],
        ['背景要求', BACKGROUND_LABELS[doc.profile.background] ?? doc.profile.background],
        ['导出尺寸', `${doc.profile.exports.join(' / ')} px`],
        ['设计来源', doc.asset.source ? `${doc.asset.source}${doc.asset.heading ? ` · ${doc.asset.heading}` : ''}` : '—']
    ];

    const metaTableXml = docxTable(
        metaRows.map(([k, v]) => `<w:tr>${docxCell(docxParagraph(docxRun(k, { bold: true, sizeHalfPt: 20, color: '334155' }), { spaceAfter: 0 }), { widthDxa: 2300, fill: 'F3F6FA' })}${docxCell(docxParagraph(docxRun(v, { sizeHalfPt: 20, color: '0F172A' }), { spaceAfter: 0 }), { widthDxa: 6700 })}</w:tr>`).join(''),
        [2300, 6700]
    );

    const colorEntries = Object.entries(doc.colors);
    const colorSectionXml = colorEntries.length
        ? `${docxHeading('项目配色参考')}${docxTable(
            [
                `<w:tr>${docxCell(docxParagraph(docxRun('色块', { bold: true, sizeHalfPt: 19, color: '334155' }), { spaceAfter: 0 }), { widthDxa: 1400, fill: 'F3F6FA' })}${docxCell(docxParagraph(docxRun('配色名称', { bold: true, sizeHalfPt: 19, color: '334155' }), { spaceAfter: 0 }), { widthDxa: 4200, fill: 'F3F6FA' })}${docxCell(docxParagraph(docxRun('色值', { bold: true, sizeHalfPt: 19, color: '334155' }), { spaceAfter: 0 }), { widthDxa: 3400, fill: 'F3F6FA' })}</w:tr>`,
                ...colorEntries.map(([token, hex]) => {
                    const hexClean = String(hex).replace('#', '').toUpperCase();
                    return `<w:tr>${docxCell(docxParagraph(docxRun(' ', { sizeHalfPt: 19 }), { spaceAfter: 0 }), { widthDxa: 1400, fill: hexClean })}${docxCell(docxParagraph(docxRun(token, { sizeHalfPt: 20 }), { spaceAfter: 0 }), { widthDxa: 4200 })}${docxCell(docxParagraph(docxRun(hex, { sizeHalfPt: 20, fontAscii: 'Consolas' }), { spaceAfter: 0 }), { widthDxa: 3400 })}</w:tr>`;
                })
            ].join(''),
            [1400, 4200, 3400]
        )}`
        : '';

    const imageRels = doc.references.map((ref, idx) => ({
        rId: `rId${idx + 2}`,
        target: `media/image${idx + 1}.png`,
        bytes: ref.bytes
    }));

    const refsXml = doc.references.length
        ? doc.references.map((ref, idx) => {
            const rel = imageRels[idx];
            const roleLabel = ROLE_LABELS[ref.role] ?? ref.role;
            const caption = `参考图 ${idx + 1} · ${roleLabel} · ${ref.label}（${ref.width}×${ref.height} px）`;
            return docxParagraph(docxRun(caption, { bold: true, sizeHalfPt: 20, color: '334155' }), { spaceBefore: 100, spaceAfter: 60 })
                + docxInlineImage(rel.rId, idx + 1, ref.width, ref.height, `reference-${idx + 1}.png`);
        }).join('')
        : docxParagraph(docxRun('未附加参考图像', { sizeHalfPt: 20, color: '64748B' }));

    const correctionXml = doc.correction
        ? docxHeading('本次修改要求') + docxMultilineParagraphs(doc.correction)
        : '';

    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>
    ${docxParagraph(docxRun(`${doc.asset.name} · 美术资产需求单`, { bold: true, sizeHalfPt: 34, color: '0F172A' }), { spaceAfter: 60, line: 340 })}
    ${docxParagraph(docxRun(`资产 ID：${doc.asset.id}  |  导出时间：${formatDisplayTime(doc.generatedAt)}`, { sizeHalfPt: 18, color: '64748B' }), { spaceAfter: 180 })}
    ${metaTableXml}
    ${docxHeading('主体与画面描述')}
    ${docxMultilineParagraphs(doc.asset.brief)}
    ${docxHeading('共同风格描述')}
    ${docxMultilineParagraphs(doc.profile.prompt)}
    ${colorSectionXml}
    ${docxHeading('交付规范')}
    ${doc.deliveryRules.map((rule) => docxParagraph(docxRun(`• ${rule}`, { sizeHalfPt: 20 }), { spaceAfter: 60 })).join('')}
    ${docxHeading('参考图像')}
    ${refsXml}
    ${correctionXml}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

    const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

    const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

    const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  ${imageRels.map((rel) => `<Relationship Id="${rel.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${rel.target}"/>`).join('\n  ')}
</Relationships>`;

    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr>
      <w:rFonts w:ascii="Segoe UI" w:hAnsi="Segoe UI" w:eastAsia="Microsoft YaHei"/>
      <w:sz w:val="21"/>
      <w:szCs w:val="21"/>
    </w:rPr>
  </w:style>
</w:styles>`;

    return createZip([
        { name: '[Content_Types].xml', data: contentTypesXml },
        { name: '_rels/.rels', data: rootRelsXml },
        { name: 'word/styles.xml', data: stylesXml },
        { name: 'word/_rels/document.xml.rels', data: docRelsXml },
        { name: 'word/document.xml', data: documentXml },
        ...imageRels.map((rel) => ({ name: `word/${rel.target}`, data: rel.bytes }))
    ]);
}

// ---------------------------------------------------------------------------
// Multi-page A4 PDF renderer using Sharp Pango text + JPEG page streams
// ---------------------------------------------------------------------------

const PAGE_W = 1240;
const PAGE_H = 1754;
const MARGIN_X = 80;
const MARGIN_TOP = 76;
const MARGIN_BOTTOM = 84;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const A4_PT_W = 595.28;
const A4_PT_H = 841.89;

async function renderTextImage(markup, width, font = 'sans 11') {
    const result = await sharp({
        text: {
            text: markup,
            width,
            rgba: true,
            dpi: 150,
            font
        }
    }).png().toBuffer({ resolveWithObject: true });
    return { buffer: result.data, width: result.info.width, height: result.info.height };
}

function pdfStringHexUtf16(value) {
    const str = stripControlChars(value);
    const bytes = [0xFE, 0xFF];
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        bytes.push((code >> 8) & 0xFF, code & 0xFF);
    }
    return `<${Buffer.from(bytes).toString('hex').toUpperCase()}>`;
}

function buildPdfFromJpegs(jpegPages, title) {
    const objects = [];
    const addObject = (body) => {
        objects.push(body);
        return objects.length;
    };

    const pageIds = [];
    const pagesPlaceholderId = addObject(null); // obj 1: /Pages
    const catalogId = addObject(`<< /Type /Catalog /Pages ${pagesPlaceholderId} 0 R >>`); // obj 2
    const infoId = addObject(`<< /Title ${pdfStringHexUtf16(title)} /Producer (game-dev-tool) >>`); // obj 3

    for (let i = 0; i < jpegPages.length; i++) {
        const jpeg = jpegPages[i];
        const imName = `Im${i + 1}`;
        const imageStream = Buffer.concat([
            Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${PAGE_W} /Height ${PAGE_H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, 'ascii'),
            jpeg,
            Buffer.from('\nendstream', 'ascii')
        ]);
        const imageId = addObject(imageStream);
        const contentText = `q ${A4_PT_W} 0 0 ${A4_PT_H} 0 0 cm /${imName} Do Q\n`;
        const contentId = addObject(`<< /Length ${Buffer.byteLength(contentText, 'ascii')} >>\nstream\n${contentText}endstream`);
        const pageId = addObject(`<< /Type /Page /Parent ${pagesPlaceholderId} 0 R /MediaBox [0 0 ${A4_PT_W} ${A4_PT_H}] /Resources << /XObject << /${imName} ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`);
        pageIds.push(pageId);
    }

    objects[pagesPlaceholderId - 1] = `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`;

    const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
    const offsets = [0];
    let currentOffset = chunks[0].length;

    for (let i = 0; i < objects.length; i++) {
        offsets.push(currentOffset);
        const head = Buffer.from(`${i + 1} 0 obj\n`, 'ascii');
        const body = Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'ascii');
        const tail = Buffer.from('\nendobj\n', 'ascii');
        chunks.push(head, body, tail);
        currentOffset += head.length + body.length + tail.length;
    }

    const xrefOffset = currentOffset;
    const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
    for (let i = 1; i < offsets.length; i++) {
        xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
    }
    const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    chunks.push(Buffer.from(xrefLines.join('') + trailer, 'ascii'));

    return Buffer.concat(chunks);
}

/**
 * Render a brief document to an A4 multi-page PDF Buffer.
 */
export async function renderBriefPdf(doc) {
    const pages = [[]];
    let y = MARGIN_TOP;

    const currentPage = () => pages[pages.length - 1];
    const newPage = () => {
        pages.push([]);
        y = MARGIN_TOP;
    };
    const ensureSpace = (neededHeight) => {
        if (y + neededHeight > PAGE_H - MARGIN_BOTTOM && currentPage().length > 0) {
            newPage();
        }
    };
    const pushLayer = (input, left, top) => {
        currentPage().push({ input, left: Math.round(left), top: Math.round(top) });
    };

    // Page 1 banner & title
    const headerBarSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${CONTENT_W}" height="6"><rect width="${CONTENT_W}" height="6" rx="3" fill="#2563EB"/></svg>`);
    pushLayer(headerBarSvg, MARGIN_X, y);
    y += 18;

    const titleImg = await renderTextImage(
        `<span foreground="#0F172A"><b>${escapePango(`${doc.asset.name} · 美术资产需求单`)}</b></span>`,
        CONTENT_W,
        'sans 18'
    );
    pushLayer(titleImg.buffer, MARGIN_X, y);
    y += titleImg.height + 8;

    const subtitleImg = await renderTextImage(
        `<span foreground="#64748B">${escapePango(`资产 ID：${doc.asset.id}   |   导出时间：${formatDisplayTime(doc.generatedAt)}`)}</span>`,
        CONTENT_W,
        'sans 9.5'
    );
    pushLayer(subtitleImg.buffer, MARGIN_X, y);
    y += subtitleImg.height + 24;

    const addSectionHeading = async (title, minFollowing = 64) => {
        const headingImg = await renderTextImage(
            `<span foreground="#0F172A"><b>${escapePango(title)}</b></span>`,
            CONTENT_W,
            'sans 13'
        );
        const totalNeed = headingImg.height + 16 + minFollowing;
        ensureSpace(totalNeed);
        pushLayer(headingImg.buffer, MARGIN_X, y);
        y += headingImg.height + 6;
        const ruleSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${CONTENT_W}" height="2"><rect width="${CONTENT_W}" height="2" fill="#E2E8F0"/></svg>`);
        pushLayer(ruleSvg, MARGIN_X, y);
        y += 14;
    };

    const addTextParagraph = async (text, font = 'sans 10.5', color = '#1F2937') => {
        const lines = stripControlChars(text).split(/\r?\n/);
        for (const line of lines) {
            const safe = escapePango(line || ' ');
            const img = await renderTextImage(`<span foreground="${color}">${safe}</span>`, CONTENT_W, font);
            ensureSpace(img.height + 8);
            pushLayer(img.buffer, MARGIN_X, y);
            y += img.height + 8;
        }
    };

    // Metadata table
    const metaRows = [
        ['资产名称', doc.asset.name],
        ['资产 ID', doc.asset.id],
        ['资产类别', doc.profileLabel],
        ['图像类型', FORMAT_LABELS[doc.format] ?? doc.format],
        ['用途', STAGE_LABELS[doc.stage] ?? doc.stage],
        ['画布尺寸', `${doc.canvas[0]} × ${doc.canvas[1]} px`],
        ['背景要求', BACKGROUND_LABELS[doc.profile.background] ?? doc.profile.background],
        ['导出尺寸', `${doc.profile.exports.join(' / ')} px`],
        ['设计来源', doc.asset.source ? `${doc.asset.source}${doc.asset.heading ? ` · ${doc.asset.heading}` : ''}` : '—']
    ];
    const keyColW = 240;
    const valColW = CONTENT_W - keyColW;
    for (const [k, v] of metaRows) {
        const keyImg = await renderTextImage(`<span foreground="#334155"><b>${escapePango(k)}</b></span>`, keyColW - 28, 'sans 10');
        const valImg = await renderTextImage(`<span foreground="#0F172A">${escapePango(v)}</span>`, valColW - 28, 'sans 10');
        const rowH = Math.max(keyImg.height, valImg.height) + 20;
        ensureSpace(rowH);
        const rowBg = Buffer.from(
            `<svg xmlns="http://www.w3.org/2000/svg" width="${CONTENT_W}" height="${rowH}">
                <rect x="0" y="0" width="${keyColW}" height="${rowH}" fill="#F8FAFC"/>
                <rect x="${keyColW}" y="0" width="${valColW}" height="${rowH}" fill="#FFFFFF"/>
                <rect x="0.5" y="0.5" width="${CONTENT_W - 1}" height="${rowH - 1}" fill="none" stroke="#CBD5E1"/>
                <line x1="${keyColW}" y1="0" x2="${keyColW}" y2="${rowH}" stroke="#E2E8F0"/>
            </svg>`
        );
        pushLayer(rowBg, MARGIN_X, y);
        pushLayer(keyImg.buffer, MARGIN_X + 14, y + 10);
        pushLayer(valImg.buffer, MARGIN_X + keyColW + 14, y + 10);
        y += rowH - 1;
    }
    y += 24;

    await addSectionHeading('主体与画面描述');
    await addTextParagraph(doc.asset.brief);
    y += 12;

    await addSectionHeading('共同风格描述');
    await addTextParagraph(doc.profile.prompt);
    y += 12;

    const colorEntries = Object.entries(doc.colors);
    if (colorEntries.length > 0) {
        await addSectionHeading('项目配色参考', 76);
        const swatchCardW = (CONTENT_W - 24) / 2;
        for (let i = 0; i < colorEntries.length; i += 2) {
            const pair = colorEntries.slice(i, i + 2);
            const cardH = 58;
            ensureSpace(cardH + 10);
            for (let col = 0; col < pair.length; col++) {
                const [token, hex] = pair[col];
                const cardX = MARGIN_X + col * (swatchCardW + 24);
                const cardBg = Buffer.from(
                    `<svg xmlns="http://www.w3.org/2000/svg" width="${swatchCardW}" height="${cardH}">
                        <rect x="0.5" y="0.5" width="${swatchCardW - 1}" height="${cardH - 1}" rx="8" fill="#F8FAFC" stroke="#E2E8F0"/>
                        <rect x="12" y="11" width="36" height="36" rx="6" fill="${escapeXml(hex)}" stroke="#CBD5E1"/>
                    </svg>`
                );
                const labelImg = await renderTextImage(
                    `<span foreground="#0F172A"><b>${escapePango(token)}</b></span>\n<span foreground="#64748B">${escapePango(hex)}</span>`,
                    swatchCardW - 72,
                    'sans 9.5'
                );
                pushLayer(cardBg, cardX, y);
                pushLayer(labelImg.buffer, cardX + 60, y + Math.max(8, (cardH - labelImg.height) / 2));
            }
            y += cardH + 10;
        }
        y += 14;
    }

    await addSectionHeading('交付规范');
    for (const rule of doc.deliveryRules) {
        await addTextParagraph(`• ${rule}`, 'sans 10');
    }
    y += 12;

    await addSectionHeading('参考图像');
    if (!doc.references.length) {
        await addTextParagraph('未附加参考图像', 'sans 10', '#64748B');
    } else {
        for (let idx = 0; idx < doc.references.length; idx++) {
            const ref = doc.references[idx];
            const roleLabel = ROLE_LABELS[ref.role] ?? ref.role;
            const captionImg = await renderTextImage(
                `<span foreground="#334155"><b>${escapePango(`参考图 ${idx + 1} · ${roleLabel} · ${ref.label}（${ref.width}×${ref.height} px）`)}</b></span>`,
                CONTENT_W - 32,
                'sans 10'
            );
            const resized = await sharp(ref.bytes)
                .resize({ width: 960, height: 480, fit: 'inside', withoutEnlargement: true })
                .png()
                .toBuffer({ resolveWithObject: true });
            const boxH = Math.max(120, resized.info.height + 32);
            const cardH = captionImg.height + 24 + boxH + 16;
            ensureSpace(cardH + 16);

            const cardBg = Buffer.from(
                `<svg xmlns="http://www.w3.org/2000/svg" width="${CONTENT_W}" height="${cardH}">
                    <defs>
                        <pattern id="chk-${idx}" width="20" height="20" patternUnits="userSpaceOnUse">
                            <rect width="20" height="20" fill="#F1F5F9"/>
                            <rect width="10" height="10" fill="#FFFFFF"/>
                            <rect x="10" y="10" width="10" height="10" fill="#FFFFFF"/>
                        </pattern>
                    </defs>
                    <rect x="0.5" y="0.5" width="${CONTENT_W - 1}" height="${cardH - 1}" rx="10" fill="#F8FAFC" stroke="#CBD5E1"/>
                    <rect x="16" y="${captionImg.height + 24}" width="${CONTENT_W - 32}" height="${boxH}" rx="6" fill="url(#chk-${idx})" stroke="#E2E8F0"/>
                </svg>`
            );
            pushLayer(cardBg, MARGIN_X, y);
            pushLayer(captionImg.buffer, MARGIN_X + 16, y + 14);
            pushLayer(
                resized.data,
                MARGIN_X + 16 + Math.round((CONTENT_W - 32 - resized.info.width) / 2),
                y + captionImg.height + 24 + Math.round((boxH - resized.info.height) / 2)
            );
            y += cardH + 16;
        }
    }

    if (doc.correction) {
        y += 8;
        await addSectionHeading('本次修改要求');
        await addTextParagraph(doc.correction);
    }

    const totalPages = pages.length;
    const jpegPages = [];
    for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
        const footerImg = await renderTextImage(
            `<span foreground="#64748B">${escapePango(`${doc.asset.id} · 第 ${pageIdx + 1} / ${totalPages} 页`)}</span>`,
            CONTENT_W,
            'sans 9'
        );
        pages[pageIdx].push({
            input: footerImg.buffer,
            left: MARGIN_X,
            top: PAGE_H - MARGIN_BOTTOM + 24
        });
        const pageJpeg = await sharp({
            create: {
                width: PAGE_W,
                height: PAGE_H,
                channels: 3,
                background: { r: 255, g: 255, b: 255 }
            }
        })
            .composite(pages[pageIdx])
            .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
            .toBuffer();
        jpegPages.push(pageJpeg);
    }

    return buildPdfFromJpegs(jpegPages, `${doc.asset.name} · 美术资产需求单`);
}

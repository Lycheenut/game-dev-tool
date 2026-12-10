// Generated SVG is rasterized on the server by sharp, never inserted into the page DOM.
export function validateSvg(bytes) {
    const svg = bytes.toString('utf8').trim();
    if (!/<svg[\s>]/i.test(svg) || !svg.endsWith('</svg>')) {
        throw new Error('SVG 必须包含有效的根元素。');
    }
    const withoutXmlns = svg.replace(/\bxmlns\s*=\s*["']http:\/\/www\.w3\.org\/2000\/svg["']/gi, '');
    if (/<(?:script|foreignObject)\b/i.test(withoutXmlns) || /\b(?:https?:|file:|data:)/i.test(withoutXmlns)) {
        throw new Error('SVG 不能包含脚本或外部资源引用。');
    }
    return svg;
}

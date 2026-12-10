import { renderFieldMarkdown } from './markdown.mjs';

const formats = [
    ['bold', '加粗', '**', '**'], ['italic', '斜体', '*', '*'],
    ['heading', '标题', '### '], ['list', '列表', '- '], ['ordered', '编号', '1. '],
    ['quote', '引用', '> '], ['code', '代码', '`', '`'], ['link', '链接', '[', '](https://)']
];

// Hand-drawn paths share a 24px grid and inherit the current theme color.
const icons = {
    bold: 'M7 4h6a4 4 0 0 1 0 8H7V4Zm0 8h7a4 4 0 0 1 0 8H7v-8Z',
    italic: 'M10 4h9M5 20h9M15 4 9 20',
    heading: 'M6 4v16M18 4v16M6 12h12',
    list: 'M4 6h.01M4 12h.01M4 18h.01M9 6h11M9 12h11M9 18h11',
    ordered: 'M3 4h1v6M2 10h4M2 15a2 2 0 0 1 4 0c0 2-4 3-4 5h4M10 7h10M10 17h10',
    quote: 'M5 5h5v7H5V5Zm5 7c0 4-2 6-5 7M15 5h5v7h-5V5Zm5 7c0 4-2 6-5 7',
    code: 'm8 6-6 6 6 6m8-12 6 6-6 6m-3-14-2 16',
    link: 'M14 9a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1M10 15a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1',
    edit: 'm4 16 12-12 4 4L8 20H4v-4Zm9-9 4 4',
    preview: 'M2 12C6 4 18 4 22 12c-4 8-16 8-20 0Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z'
};

export function formatSelection(value, start, end, format) {
    const [, label, prefix, suffix] = formats.find(([id]) => id === format);
    if (suffix !== undefined) {
        const selection = value.slice(start, end) || label;
        return { start, end, text: prefix + selection + suffix, selectionStart: start + prefix.length, selectionEnd: start + prefix.length + selection.length };
    }
    start = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1;
    const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
    end = value.indexOf('\n', last);
    if (end === -1) end = value.length;
    const text = value.slice(start, end).split('\n').map((line, index) => `${format === 'ordered' ? `${index + 1}. ` : prefix}${line}`).join('\n');
    return { start, end, text, selectionStart: start, selectionEnd: start + text.length };
}

export function createMarkdownEditor(input) {
    const element = document.createElement('div'); element.className = 'markdown-editor';
    const toolbar = document.createElement('div'); toolbar.className = 'markdown-toolbar';
    toolbar.setAttribute('role', 'group'); toolbar.setAttribute('aria-label', 'Markdown 格式与预览');
    const preview = document.createElement('div'); preview.className = 'markdown-preview'; preview.hidden = true;
    preview.id = `${input.id}-preview`; preview.setAttribute('role', 'region'); preview.setAttribute('aria-label', 'Markdown 排版预览'); preview.tabIndex = 0;
    const help = document.createElement('p'); help.className = 'markdown-help'; help.hidden = true;
    let previewing = false;
    function resize() {
        if (input.hidden || !input.isConnected) return;
        // Measure out of flow so the focused textarea never collapses or moves the page.
        measurement.style.width = `${input.getBoundingClientRect().width}px`;
        measurement.value = input.value;
        input.style.height = `${measurement.scrollHeight + input.offsetHeight - input.clientHeight}px`;
    }
    function addButton(id, label, action, target = toolbar) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'button button--ghost';
        button.title = label; button.setAttribute('aria-label', label);
        button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${icons[id]}"/></svg>`;
        button.onclick = action; target.append(button); return button;
    }
    function apply(format) {
        if (input.disabled || previewing) return;
        const edit = formatSelection(input.value, input.selectionStart, input.selectionEnd, format);
        if (input.value.length - (edit.end - edit.start) + edit.text.length > input.maxLength) {
            help.textContent = `格式标记会超过 ${input.maxLength} 字上限，请先缩短内容。`;
            help.hidden = false;
            return;
        }
        input.focus(); input.setSelectionRange(edit.start, edit.end);
        // Native insertion keeps formatting changes in the textarea's undo history.
        if (!document.execCommand('insertText', false, edit.text)) {
            input.setRangeText(edit.text, edit.start, edit.end, 'end');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        input.setSelectionRange(edit.selectionStart, edit.selectionEnd);
    }
    const formatButtons = formats.map(([id, label]) => {
        const button = addButton(id, label, () => apply(id));
        if (id === 'bold' || id === 'italic') button.title += `（Ctrl/Cmd+${id === 'bold' ? 'B' : 'I'}）`;
        button.onmousedown = (event) => event.preventDefault();
        return button;
    });
    function setMode(value) {
        previewing = value;
        if (value) {
            preview.innerHTML = renderFieldMarkdown(input.value);
            if (!input.value.trim()) preview.textContent = '暂无内容';
        }
        input.hidden = value; preview.hidden = !value;
        formatButtons.forEach((button) => { button.hidden = value; });
        editButton.setAttribute('aria-pressed', String(!value)); previewButton.setAttribute('aria-pressed', String(value));
        if (!value) { resize(); input.focus(); }
    }
    const modeGroup = document.createElement('div'); modeGroup.className = 'markdown-mode';
    const editButton = addButton('edit', '编辑', () => setMode(false), modeGroup);
    const previewButton = addButton('preview', '预览', () => setMode(true), modeGroup);
    toolbar.append(modeGroup);
    editButton.setAttribute('aria-pressed', 'true'); previewButton.setAttribute('aria-pressed', 'false');
    editButton.setAttribute('aria-controls', input.id); previewButton.setAttribute('aria-controls', preview.id);
    function onInput() { resize(); help.hidden = true; }
    function onKeydown(event) {
        if (event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return;
        const format = { b: 'bold', i: 'italic' }[event.key.toLowerCase()];
        if (format) { event.preventDefault(); apply(format); }
    }
    input.addEventListener('input', onInput); input.addEventListener('keydown', onKeydown);
    input.classList.add('markdown-source'); input.rows = 3;
    const measurement = input.cloneNode();
    measurement.removeAttribute('id'); measurement.setAttribute('aria-hidden', 'true'); measurement.tabIndex = -1;
    measurement.style.cssText = 'position:absolute;top:0;left:0;height:0;min-height:0;visibility:hidden;pointer-events:none;overflow:hidden;resize:none';
    element.append(toolbar, input, preview, help, measurement);
    let width;
    const observer = new ResizeObserver(([entry]) => {
        if (entry.contentRect.width !== width) { width = entry.contentRect.width; resize(); }
    });
    observer.observe(input);
    return { element, destroy() { observer.disconnect(); input.removeEventListener('input', onInput); input.removeEventListener('keydown', onKeydown); } };
}

export function createMarkdownHelpers(MarkdownIt) {
    const markdown = new MarkdownIt({ html: false });

    function fieldMarkdown(value) {
        const source = value.replace(/\r\n?/g, '\n');
        const lines = source.split('\n');
        const tokens = markdown.parse(source, {});
        for (let index = 0; index < tokens.length; index++) {
            const token = tokens[index];
            // Only prose paragraphs: lists, quotes, tables and code retain their syntax.
            if (token.type !== 'paragraph_open' || token.level !== 0) continue;
            const [start, end] = token.map;
            const breaks = tokens[index + 1].children.filter((child) => ['softbreak', 'hardbreak'].includes(child.type));
            // A multiline inline code span or link can also consume source newlines.
            if (breaks.length !== end - start - 1) continue;
            breaks.forEach((br, offset) => { if (br.type === 'softbreak') lines[start + offset] += '\n'; });
        }
        return lines.join('\n');
    }

    const renderFieldMarkdown = (value) => markdown.render(fieldMarkdown(value));

    return { fieldMarkdown, renderFieldMarkdown };
}

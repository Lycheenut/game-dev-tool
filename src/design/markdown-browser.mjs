import MarkdownIt from './vendor/markdown-it.esm.min.mjs';
import { createMarkdownHelpers } from './markdown-core.mjs';

export const { fieldMarkdown, renderFieldMarkdown } = createMarkdownHelpers(MarkdownIt);

import MarkdownIt from 'markdown-it';
import { createMarkdownHelpers } from './markdown-core.mjs';

export const { fieldMarkdown, renderFieldMarkdown } = createMarkdownHelpers(MarkdownIt);

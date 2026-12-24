import { Fragment, Schema } from "prosemirror-model";
import { Plugin } from "prosemirror-state";
import { MarkdownParser, MarkdownSerializer, defaultMarkdownParser, defaultMarkdownSerializer, schema as markdownSchema, } from "prosemirror-markdown";
import { gapStyle, isAllowedLink, markdown } from "../markdown.js";
// The editor's document holds only what descriptions allow (see markdown.ts).
// Pasted headings, images and the like fall back to plain paragraphs.
const node = (name) => markdownSchema.spec.nodes.get(name);
const mark = (name) => markdownSchema.spec.marks.get(name);
export const schema = new Schema({
    nodes: {
        doc: node("doc"),
        paragraph: {
            ...node("paragraph"),
            attrs: { align: { default: null } },
            parseDOM: [
                {
                    tag: "p",
                    getAttrs: (dom) => {
                        const align = dom.style.textAlign;
                        return { align: /^(center|right)$/.test(align) ? align : null };
                    },
                },
            ],
            toDOM: ({ attrs }) => [
                "p",
                attrs.align ? { style: `text-align:${attrs.align}` } : {},
                0,
            ],
        },
        // Lists are always tight (no blank lines between items) when written.
        bullet_list: { ...node("bullet_list"), attrs: {} },
        ordered_list: { ...node("ordered_list"), attrs: { order: { default: 1 } } },
        list_item: node("list_item"),
        text: node("text"),
        hard_break: node("hard_break"),
        // A space this many em wider than usual (see markdown.ts).
        gap: {
            inline: true,
            group: "inline",
            atom: true,
            attrs: { width: { default: 0 } },
            leafText: () => " ",
            parseDOM: [
                {
                    tag: "span[data-gap]",
                    getAttrs: (dom) => ({
                        width: gapWidth(Number(dom.dataset.gap)),
                    }),
                },
            ],
            toDOM: ({ attrs }) => [
                "span",
                { "data-gap": attrs.width, style: gapStyle(attrs.width) },
                " ",
            ],
        },
    },
    marks: {
        em: mark("em"),
        strong: mark("strong"),
        underline: {
            parseDOM: [
                { tag: "u" },
                { tag: "ins" },
                {
                    style: "text-decoration",
                    getAttrs: (value) => /\bunderline\b/.test(value) && null,
                },
            ],
            toDOM: () => ["u", 0],
        },
        link: {
            ...mark("link"),
            // Pasted links to anything but the web or email lose the link.
            parseDOM: [
                {
                    tag: "a[href]",
                    getAttrs: (dom) => {
                        const href = linkHref(dom.getAttribute("href"));
                        return href ? { href } : false;
                    },
                },
            ],
        },
    },
});
// A width Markdown can hold: 0 to 99em, in hundredths.
export const gapWidth = (em) => Math.round(Math.min(99, Math.max(0, em || 0)) * 100) / 100;
// Turns what an editor types into a link address, or null if it isn't one.
export function linkHref(input) {
    const value = input?.trim() ?? "";
    const href = /^[^\s@/:]+@[^\s@]+\.[^\s@]+$/.test(value)
        ? `mailto:${value}`
        : /^[a-z][a-z0-9+.-]*:/i.test(value)
            ? value
            : `https://${value}`;
    return value && isAllowedLink(href) ? href : null;
}
const tokens = defaultMarkdownParser.tokens;
const parser = new MarkdownParser(schema, markdown, {
    paragraph: {
        block: "paragraph",
        getAttrs: (token) => ({ align: token.meta?.align ?? null }),
    },
    gap: {
        node: "gap",
        getAttrs: (token) => ({ width: Number(token.attrGet("width")) }),
    },
    bullet_list: tokens.bullet_list,
    ordered_list: tokens.ordered_list,
    list_item: tokens.list_item,
    em: tokens.em,
    strong: tokens.strong,
    u: { mark: "underline" },
    link: tokens.link,
    hardbreak: tokens.hardbreak,
    softbreak: { node: "hard_break" },
});
// Markdown drops spaces at the start of a line, and blank lines. Written, they
// are no-break spaces (a blank line is a single one); in the editor they are
// ordinary spaces and empty lines again.
const NBSP = "\u00a0";
const isBreak = (node) => node?.type === schema.nodes.hard_break;
function keepLineStarts(paragraph) {
    const children = [];
    paragraph.forEach((child) => children.push(child));
    while (isBreak(children.at(-1)))
        children.pop();
    const kept = [];
    let lineStart = true;
    for (const child of children) {
        if (isBreak(child)) {
            // Nothing on this line yet: a blank line.
            if (!kept.length || isBreak(kept.at(-1)))
                kept.push(schema.text(NBSP));
            kept.push(child);
            lineStart = true;
            continue;
        }
        if (!child.isText) {
            kept.push(child.mark([]));
            lineStart = false;
            continue;
        }
        const text = child.text;
        kept.push(lineStart
            ? schema.text(text.replace(/^ +/, (run) => NBSP.repeat(run.length)), child.marks)
            : child);
        if (/[^ ]/.test(text))
            lineStart = false;
    }
    return paragraph.copy(Fragment.from(kept));
}
function restoreLineStarts(node) {
    const children = [];
    let lineStart = true;
    node.forEach((child, _offset, index) => {
        if (!child.isText) {
            children.push(child.isLeaf ? child : restoreLineStarts(child));
            lineStart = isBreak(child);
            return;
        }
        const text = child.text;
        const next = index + 1 < node.childCount ? node.child(index + 1) : null;
        const wasStart = lineStart;
        if (/[^\u00a0]/.test(text))
            lineStart = false;
        if (!wasStart)
            return void children.push(child);
        const previous = index ? node.child(index - 1) : null;
        if (text === NBSP &&
            (!previous || isBreak(previous)) &&
            (!next || isBreak(next)))
            return;
        children.push(schema.text(text.replace(/^\u00a0+/, (run) => " ".repeat(run.length)), child.marks));
    });
    return node.copy(Fragment.from(children));
}
// Whether anything is written in the document after this paragraph.
function hasTextAfter(doc, index) {
    for (let i = index + 1; i < doc.childCount; i++)
        if (doc.child(i).textContent.trim())
            return true;
    return false;
}
const nodes = defaultMarkdownSerializer.nodes;
const serializer = new MarkdownSerializer({
    // An empty paragraph between others is a blank line; at the end it is dropped.
    paragraph(state, node, parent, index) {
        const line = keepLineStarts(node);
        if (line.textContent.trim()) {
            if (node.attrs.align && parent.type === schema.nodes.doc)
                state.write(`{${node.attrs.align}}`);
            state.renderInline(line);
        }
        else if (parent.type === schema.nodes.doc && hasTextAfter(parent, index))
            state.write(NBSP);
        state.closeBlock(node);
    },
    bullet_list: (state, node) => state.renderList(node, "  ", () => "- "),
    ordered_list: nodes.ordered_list,
    list_item: nodes.list_item,
    gap: (state, node) => state.write(`{gap:${node.attrs.width}}`),
    // A plain newline is a line break (see markdown.ts). Trailing breaks are dropped.
    hard_break(state, _node, parent, index) {
        for (let i = index + 1; i < parent.childCount; i++)
            if (parent.child(i).type !== schema.nodes.hard_break) {
                state.write("\n");
                return;
            }
    },
    // Text after a line break starts a line, so "- " must not become a list.
    text(state, node, parent, index) {
        const afterBreak = index > 0 && parent.child(index - 1).type === schema.nodes.hard_break;
        if (afterBreak)
            state.text(state.esc(node.text, true), false);
        else
            state.text(node.text);
    },
}, {
    em: defaultMarkdownSerializer.marks.em,
    strong: defaultMarkdownSerializer.marks.strong,
    underline: {
        open: "++",
        close: "++",
        mixable: true,
        expelEnclosingWhitespace: true,
    },
    link: {
        open: "[",
        close: (_state, mark) => `](${mark.attrs.href.replace(/[()]/g, "\\$&")})`,
    },
}, 
// "1) " at the start of a line would also begin a list, and "++" would
// start an underline, and "{gap:4}" or "{center}" would be read as such.
{
    escapeExtraCharacters: /(?<=^\s*\d+)\)(?=\s|$)|\+(?=\+)|\{(?=gap:|center\}|right\})/g,
});
export const parseMarkdown = (source) => restoreLineStarts(parser.parse(source));
export const serializeMarkdown = (doc) => serializer.serialize(doc, { tightLists: true });
// Markdown merges neighbouring lists of one kind, so the editor does too.
export const joinLists = new Plugin({
    appendTransaction(transactions, _old, state) {
        if (!transactions.some((tr) => tr.docChanged))
            return null;
        const joins = [];
        state.doc.descendants((node, pos, parent, index) => {
            const list = [schema.nodes.bullet_list, schema.nodes.ordered_list];
            if (list.includes(node.type) &&
                index > 0 &&
                parent.child(index - 1).type === node.type)
                joins.push(pos);
        });
        if (!joins.length)
            return null;
        const tr = state.tr;
        for (const pos of joins.reverse())
            tr.join(pos);
        return tr;
    },
});
// A gap carries no underline or link, and list items aren't aligned.
export const plainGaps = new Plugin({
    appendTransaction(transactions, _old, state) {
        if (!transactions.some((tr) => tr.docChanged))
            return null;
        const tr = state.tr;
        state.doc.descendants((node, pos, parent) => {
            if (node.type === schema.nodes.gap && node.marks.length)
                tr.removeMark(pos, pos + 1);
            else if (node.attrs.align && parent !== state.doc)
                tr.setNodeAttribute(pos, "align", null);
        });
        return tr.docChanged ? tr : null;
    },
});
export const setAlign = (align) => (state, dispatch) => {
    const tr = state.tr;
    const { from, to } = state.selection;
    state.doc.nodesBetween(from, to, (node, pos, parent) => {
        if (node.type === schema.nodes.paragraph && parent === state.doc)
            tr.setNodeAttribute(pos, "align", align);
    });
    if (tr.docChanged)
        dispatch?.(tr);
    return tr.docChanged;
};

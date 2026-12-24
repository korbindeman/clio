import MarkdownIt from "markdown-it";
// Descriptions are Markdown limited to what the admin editor writes:
// paragraphs, line breaks, bold, italic, underline (++text++), links, lists,
// gaps ({gap:4.5}) and alignment ({center}). Raw HTML is escaped,
// and a single newline is a line break so plain-text descriptions keep theirs.
export const markdown = MarkdownIt("zero", { breaks: true }).enable([
    "list",
    "emphasis",
    "link",
    "newline",
    "escape",
]);
// ++text++ is underlined, read like ~~strikethrough~~ in markdown-it.
const PLUS = 0x2b;
markdown.inline.ruler.push("underline", (state, silent) => {
    if (silent || state.src.charCodeAt(state.pos) !== PLUS)
        return false;
    const scanned = state.scanDelims(state.pos, true);
    let length = scanned.length;
    if (length < 2)
        return false;
    if (length % 2) {
        state.push("text", "", 0).content = "+";
        length--;
    }
    for (let i = 0; i < length; i += 2) {
        state.push("text", "", 0).content = "++";
        state.delimiters.push({
            marker: PLUS,
            length: 0,
            token: state.tokens.length - 1,
            end: -1,
            open: scanned.can_open,
            close: scanned.can_close,
        });
    }
    state.pos += scanned.length;
    return true;
});
function underlinePairs(state, delimiters) {
    const lone = [];
    for (const start of delimiters) {
        if (start.marker !== PLUS || start.end === -1)
            continue;
        const end = delimiters[start.end];
        Object.assign(state.tokens[start.token], {
            type: "u_open",
            tag: "u",
            nesting: 1,
            markup: "++",
            content: "",
        });
        Object.assign(state.tokens[end.token], {
            type: "u_close",
            tag: "u",
            nesting: -1,
            markup: "++",
            content: "",
        });
        const before = state.tokens[end.token - 1];
        if (before.type === "text" && before.content === "+")
            lone.push(end.token - 1);
    }
    // A leftover "+" belongs outside the closing tags: "+++a+++" is "+<u>a</u>+".
    while (lone.length) {
        const i = lone.pop();
        let j = i + 1;
        while (j < state.tokens.length && state.tokens[j].type === "u_close")
            j++;
        j--;
        if (i !== j)
            [state.tokens[i], state.tokens[j]] = [state.tokens[j], state.tokens[i]];
    }
}
markdown.inline.ruler2.before("fragments_join", "underline", (state) => {
    underlinePairs(state, state.delimiters);
    for (const meta of state.tokens_meta)
        if (meta?.delimiters)
            underlinePairs(state, meta.delimiters);
    return false;
});
// {gap:4.5} is a space 4.5em wider than usual. It is still one real space, so
// a line that is too long wraps there and the next one starts at its edge.
const GAP = /\{gap:(\d{1,2}(?:\.\d{1,2})?)\}/y;
export const gapStyle = (width) => `white-space:pre-wrap;word-spacing:${width}em`;
markdown.inline.ruler.push("gap", (state, silent) => {
    GAP.lastIndex = state.pos;
    const match = GAP.exec(state.src);
    if (!match || GAP.lastIndex > state.posMax)
        return false;
    if (!silent) {
        const token = state.push("gap", "span", 0);
        token.attrSet("width", match[1]);
    }
    state.pos = GAP.lastIndex;
    return true;
});
markdown.renderer.rules.gap = (tokens, index) => `<span style="${gapStyle(tokens[index].attrGet("width"))}"> </span>`;
// {center} or {right} at the start of a paragraph (not in a list) aligns it.
markdown.core.ruler.before("inline", "align", (state) => {
    state.tokens.forEach((token, index) => {
        const open = state.tokens[index - 1];
        if (token.type !== "inline" || open.type !== "paragraph_open" || open.level)
            return;
        const match = /^\{(center|right)\}/.exec(token.content);
        if (!match)
            return;
        token.content = token.content.slice(match[0].length);
        open.attrSet("style", `text-align:${match[1]}`);
        open.meta = { align: match[1] };
    });
});
export const isAllowedLink = (href) => /^(https?:\/\/|mailto:)\S+$/i.test(href);
// A link to anything else stays as its literal Markdown text.
markdown.validateLink = isAllowedLink;
markdown.renderer.rules.link_open = (tokens, index, options, _env, self) => {
    if (/^https?:/i.test(tokens[index].attrGet("href") ?? "")) {
        tokens[index].attrSet("target", "_blank");
        tokens[index].attrSet("rel", "noreferrer");
    }
    return self.renderToken(tokens, index, options);
};
// Spaces typed in a row stay as wide on the page as in the editor, where HTML
// would show one. The last stays a plain space, so the line can still wrap.
markdown.renderer.rules.text = (tokens, index) => markdown.utils
    .escapeHtml(tokens[index].content)
    .replace(/ {2,}/g, (run) => "\u00a0".repeat(run.length - 1) + " ");
export function renderMarkdown(source) {
    return markdown.render(source);
}
// The words alone, for captions and meta descriptions.
export function markdownText(source) {
    return markdown
        .parse(source, {})
        .filter((token) => token.type === "inline")
        .map((inline) => (inline.children ?? [])
        .map((token) => token.type === "text"
        ? token.content
        : token.type.endsWith("break") || token.type === "gap"
            ? " "
            : "")
        .join(""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
}

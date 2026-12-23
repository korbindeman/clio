import { NodeSelection, TextSelection } from "prosemirror-state";
import { gapStyle } from "../markdown.js";
import { gapWidth, schema } from "./richText.js";
const { gap } = schema.nodes;
// Tab stops, and how close a dragged gap comes to other words before it snaps.
const STOP_EM = 4;
const SNAP_PX = 6;
const NUDGE_EM = 0.25;
const emOf = (element) => parseFloat(getComputedStyle(element).fontSize);
// Where a gap ends, which is where the word after it starts.
const edgeOf = (element) => element.getBoundingClientRect().right;
const textLeft = (view) => view.dom.getBoundingClientRect().left +
    parseFloat(getComputedStyle(view.dom).paddingLeft);
function setWidth(view, pos, em) {
    const { state } = view;
    const selected = state.selection instanceof NodeSelection && state.selection.from === pos;
    const tr = state.tr.setNodeAttribute(pos, "width", gapWidth(em));
    if (selected)
        tr.setSelection(NodeSelection.create(tr.doc, pos));
    view.dispatch(tr);
}
// Tab adds a gap up to the next stop. After a gap, or on one, it widens it.
export const addGap = (state, dispatch, view) => {
    const { selection } = state;
    const at = selection.$from;
    let pos = selection.from;
    if (!at.parent.inlineContent)
        return false;
    if (!dispatch || !view)
        return true;
    if (selection instanceof NodeSelection && selection.node.type === gap) {
        // The selected gap is the one to widen.
    }
    else if (at.nodeBefore?.type === gap) {
        pos -= 1;
    }
    else {
        const tr = state.tr.insert(pos, gap.create());
        tr.setSelection(TextSelection.create(tr.doc, pos + 1));
        dispatch(tr);
    }
    const element = view.nodeDOM(pos);
    const em = emOf(element);
    const width = view.state.doc.nodeAt(pos).attrs.width;
    const edge = (edgeOf(element) - textLeft(view)) / em;
    // Always at least half an em more, so the gap can be seen.
    const stop = Math.ceil((edge + 0.5) / STOP_EM) * STOP_EM;
    setWidth(view, pos, width + stop - edge);
    view.dispatch(view.state.tr.scrollIntoView());
    return true;
};
// Shift+Left and Shift+Right on a selected gap.
export const nudgeGap = (direction) => (state, dispatch, view) => {
    const { selection } = state;
    if (!(selection instanceof NodeSelection) || selection.node.type !== gap)
        return false;
    if (dispatch && view)
        setWidth(view, selection.from, selection.node.attrs.width + direction * NUDGE_EM);
    return true;
};
// A gap in the editor: drag it sideways to move the words after it. It snaps
// to where words after other gaps start, and a line shows what it lines up with.
export function gapView(node, view, getPos) {
    const dom = document.createElement("span");
    const show = (width) => {
        dom.dataset.gap = String(width);
        dom.style.cssText = gapStyle(width);
    };
    dom.className = "rich-text-gap";
    dom.title = "Drag to change the space";
    dom.textContent = " ";
    show(node.attrs.width);
    let stop;
    dom.addEventListener("pointerdown", (down) => {
        if (!view.editable || down.button !== 0)
            return;
        // The editor's own mousedown would start selecting text.
        down.preventDefault();
        stop?.();
        const em = emOf(dom);
        const start = node.attrs.width;
        const edge = edgeOf(dom);
        const line = dom.getBoundingClientRect().top;
        const others = [...view.dom.querySelectorAll(".rich-text-gap")]
            .filter((other) => other !== dom &&
            Math.abs(other.getBoundingClientRect().top - line) > 2)
            .map(edgeOf);
        const guide = document.createElement("div");
        guide.className = "rich-text-guide";
        guide.hidden = true;
        view.dom.parentElement.appendChild(guide);
        let width = start;
        const move = (event) => {
            if (event.pointerId !== down.pointerId)
                return;
            const dx = event.clientX - down.clientX;
            if (width === start && Math.abs(dx) < 3)
                return;
            const wanted = edge + dx;
            const near = others
                .filter((x) => Math.abs(x - wanted) <= SNAP_PX)
                .sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))[0];
            width = gapWidth(start + ((near ?? wanted) - edge) / em);
            show(width);
            guide.hidden = near === undefined;
            if (near !== undefined)
                guide.style.left = `${near - guide.parentElement.getBoundingClientRect().left}px`;
        };
        const end = (event) => {
            if (event.pointerId !== down.pointerId)
                return;
            stop?.();
            const pos = getPos();
            if (pos === undefined)
                return;
            if (event.type === "pointercancel")
                return show(start);
            view.focus();
            view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
            if (width !== start)
                setWidth(view, pos, width);
        };
        stop = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", end);
            window.removeEventListener("pointercancel", end);
            guide.remove();
            stop = undefined;
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", end);
        window.addEventListener("pointercancel", end);
    });
    return {
        dom,
        update(next) {
            if (next.type !== gap)
                return false;
            node = next;
            show(node.attrs.width);
            return true;
        },
        stopEvent: (event) => /^(mouse|pointer|drag)/.test(event.type),
        ignoreMutation: () => true,
        destroy: () => stop?.(),
    };
}

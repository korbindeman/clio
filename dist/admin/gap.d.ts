import type { Node } from "prosemirror-model";
import { type Command } from "prosemirror-state";
import type { EditorView, NodeView } from "prosemirror-view";
export declare const addGap: Command;
export declare const nudgeGap: (direction: 1 | -1) => Command;
export declare function gapView(node: Node, view: EditorView, getPos: () => number | undefined): NodeView;

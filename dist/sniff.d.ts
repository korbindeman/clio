export type FileKind = "image" | "video" | "audio" | "unknown";
export declare const HEAD_BYTES: number;
export declare function tiffTags(head: Uint8Array): Map<number, number> | null;
export declare function sniffFormat(head: Uint8Array, name?: string, type?: string): string | null;
export declare function kindOf(head: Uint8Array, name?: string, type?: string): FileKind;
export declare function readHead(file: Blob): Promise<Uint8Array<ArrayBuffer>>;
export declare function fileKind(file: File): Promise<FileKind>;

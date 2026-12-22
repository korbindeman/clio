export { fileKind, kindOf, sniffFormat, type FileKind } from "../sniff.ts";
export interface DecodedImage {
    bitmap: ImageBitmap;
    width: number;
    height: number;
    alpha: boolean;
    reduced: boolean;
    format: string;
}
export interface DecoderAssets {
    magickWasm: string | URL;
    pdfWorker: string | URL;
}
type Progress = (text: string) => void;
export declare function jpegInfo(bytes: Uint8Array): {
    width: number;
    height: number;
    components: number;
    orientation: number;
};
export declare function createImageDecoder(assets: DecoderAssets): (file: File, progress?: Progress) => Promise<DecodedImage>;

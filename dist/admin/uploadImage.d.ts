export declare function uploadOriginal(route: string, file: File, progress?: (loaded: number) => void): Promise<string>;
export declare function discardOriginal(route: string, key: string): Promise<void>;
export interface OpenedImage {
    bitmap: ImageBitmap;
    reduced: boolean;
}
export type ImageDecoder = (file: File, progress: (text: string) => void) => Promise<OpenedImage>;
export declare const IMAGE_TYPES = "image/*,.heic,.heif,.avif";
export declare const isImageFile: (file: File) => boolean;
export interface UploadImageOptions {
    alpha?: boolean;
    decode?: ImageDecoder;
    originals?: string;
}
export declare function uploadImage<D>(path: string, file: File, revision: number, progress?: (value: string) => void, fields?: Record<string, string>, { alpha, decode, originals }?: UploadImageOptions): Promise<D>;

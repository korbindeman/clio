export declare const MAX_ORIGINAL: number;
export declare const PART_SIZE: number;
export interface OriginalsEnv {
    CMS_DB: D1Database;
    CMS_ORIGINALS: R2Bucket;
}
export declare const partSizeFor: (size: number) => number;
export declare function receiveOriginal(request: Request, { env, maxSize }?: {
    env?: OriginalsEnv;
    maxSize?: number;
}): Promise<Response>;

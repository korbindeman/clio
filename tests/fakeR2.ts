// In-memory stand-ins for the R2 bucket and the D1 lookups the upload code
// uses, with R2's multipart rules: every part but the last is the same size,
// and at least 5 MiB.
const MIN_PART = 5 * 1024 * 1024;
const bytesOf = async (value: unknown) =>
  new Uint8Array(await new Response(value as BodyInit).arrayBuffer());

export class FakeBucket {
  objects = new Map<string, { bytes: Uint8Array; httpMetadata?: R2HTTPMetadata }>();
  uploads = new Map<string, { key: string; httpMetadata?: R2HTTPMetadata; parts: Map<number, { etag: string; bytes: Uint8Array }> }>();

  async head(key: string) {
    const object = this.objects.get(key);
    return object ? { key, size: object.bytes.length, httpMetadata: object.httpMetadata } : null;
  }
  async put(key: string, body: unknown, options?: { httpMetadata?: R2HTTPMetadata }) {
    this.objects.set(key, { bytes: await bytesOf(body), httpMetadata: options?.httpMetadata });
  }
  async delete(keys: string | string[]) {
    for (const key of [keys].flat()) this.objects.delete(key);
  }
  async createMultipartUpload(key: string, options?: { httpMetadata?: R2HTTPMetadata }) {
    const uploadId = crypto.randomUUID();
    this.uploads.set(uploadId, { key, httpMetadata: options?.httpMetadata, parts: new Map() });
    return this.resumeMultipartUpload(key, uploadId);
  }
  resumeMultipartUpload(key: string, uploadId: string) {
    const bucket = this;
    const find = () => {
      const upload = bucket.uploads.get(uploadId);
      if (!upload || upload.key !== key) throw new Error("NoSuchUpload");
      return upload;
    };
    return {
      key,
      uploadId,
      async uploadPart(partNumber: number, value: unknown) {
        const upload = find();
        const etag = crypto.randomUUID();
        upload.parts.set(partNumber, { etag, bytes: await bytesOf(value) });
        return { partNumber, etag };
      },
      async abort() {
        find();
        bucket.uploads.delete(uploadId);
      },
      async complete(parts: { partNumber: number; etag: string }[]) {
        const upload = find();
        const chosen = parts.map((p) => {
          const part = upload.parts.get(p.partNumber);
          if (!part || part.etag !== p.etag) throw new Error("InvalidPart");
          return part.bytes;
        });
        chosen.forEach((bytes, i) => {
          if (i < chosen.length - 1 && (bytes.length < MIN_PART || bytes.length !== chosen[0].length))
            throw new Error("EntityTooSmall or unequal parts");
        });
        const size = chosen.reduce((sum, bytes) => sum + bytes.length, 0);
        const all = new Uint8Array(size);
        let at = 0;
        for (const bytes of chosen) {
          all.set(bytes, at);
          at += bytes.length;
        }
        bucket.objects.set(key, { bytes: all, httpMetadata: upload.httpMetadata });
        bucket.uploads.delete(uploadId);
        return { key, size };
      },
    };
  }
}

// Answers "SELECT 1 FROM cms_media WHERE original_key = ?" from a set.
export function fakeMediaDb(usedOriginals: Set<string>) {
  return {
    prepare: () => ({
      bind: (key: string) => ({ first: async () => (usedOriginals.has(key) ? { 1: 1 } : null) }),
    }),
  };
}

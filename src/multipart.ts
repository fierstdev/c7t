// @fierst/c7t — Automatic Multipart `File` / `Blob` / `FormData` RPC Serialization

function isBlobLike(val: unknown): val is Blob {
  return typeof Blob !== "undefined" && val instanceof Blob;
}

function isFormDataLike(val: unknown): val is FormData {
  return typeof FormData !== "undefined" && val instanceof FormData;
}

export function containsBinaryData(val: unknown): boolean {
  if (!val || typeof val !== "object") return false;
  if (isBlobLike(val) || isFormDataLike(val)) return true;
  if (Array.isArray(val)) return val.some(containsBinaryData);
  const proto = Object.getPrototypeOf(val);
  if (proto === null || proto === Object.prototype) {
    return Object.values(val as Record<string, unknown>).some(containsBinaryData);
  }
  return false;
}

export function encodeMultipartRpcArgs(args: readonly unknown[]): FormData {
  const fd = new FormData();
  let blobIdx = 0;

  function replaceBlobs(val: unknown): unknown {
    if (isBlobLike(val)) {
      const partName = `__c7t_b${blobIdx++}`;
      if (typeof File !== "undefined" && val instanceof File) {
        fd.append(partName, val, val.name);
      } else {
        fd.append(partName, val);
      }
      return { $c7tBlob: partName };
    }
    if (isFormDataLike(val)) {
      const entries: [string, unknown][] = [];
      val.forEach((v, k) => {
        entries.push([k, replaceBlobs(v)]);
      });
      return { $c7tFormData: entries };
    }
    if (Array.isArray(val)) {
      return val.map(replaceBlobs);
    }
    if (val && typeof val === "object") {
      const proto = Object.getPrototypeOf(val);
      if (proto === null || proto === Object.prototype) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[k] = replaceBlobs(v);
        }
        return out;
      }
    }
    return val;
  }

  const manifest = args.map(replaceBlobs);
  fd.append("__c7t_args__", JSON.stringify(manifest));
  return fd;
}

export function decodeMultipartRpcArgs(fd: FormData): unknown[] {
  const rawManifest = fd.get("__c7t_args__");
  if (typeof rawManifest !== "string") {
    throw new Error("Missing __c7t_args__ manifest in multipart RPC payload");
  }
  const parsed = JSON.parse(rawManifest) as unknown[];

  function restoreBlobs(val: unknown): unknown {
    if (!val || typeof val !== "object") return val;
    if (Array.isArray(val)) return val.map(restoreBlobs);

    const rec = val as Record<string, unknown>;
    if (typeof rec.$c7tBlob === "string" && Object.keys(rec).length === 1) {
      return fd.get(rec.$c7tBlob);
    }
    if (Array.isArray(rec.$c7tFormData) && Object.keys(rec).length === 1) {
      const innerFd = new FormData();
      for (const [k, v] of rec.$c7tFormData as [string, unknown][]) {
        const restored = restoreBlobs(v);
        if (isBlobLike(restored)) innerFd.append(k, restored);
        else
          innerFd.append(
            k,
            typeof restored === "string" ? restored : JSON.stringify(restored ?? ""),
          );
      }
      return innerFd;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      out[k] = restoreBlobs(v);
    }
    return out;
  }

  return parsed.map(restoreBlobs);
}

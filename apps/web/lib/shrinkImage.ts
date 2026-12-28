/**
 * A PHONE PHOTO IS TOO BIG TO SEND AS IT IS (28 Dec 2026).
 *
 * Emirates Post's rental save carries each document inline, base64. A
 * representative's Emirates ID photographed on an iPhone is several megabytes
 * before encoding; with front and back in the body, their gateway answered the
 * save with an HTML 403 page three times running, and the customer was told
 * their sign-in could not be verified. Every save that went through that week
 * carried small files or none.
 *
 * So an image over the threshold is re-encoded before it travels: turned the
 * right way up (a phone stores orientation in EXIF), longest side capped, and
 * saved as JPEG — legible for an ID card, a fraction of the size. A PDF, a small
 * image, or anything sharp cannot read is returned untouched: sending the
 * original is never worse than what happened before this existed.
 */
const THRESHOLD = 450 * 1024;
const STEPS: { side: number; quality: number }[] = [
  { side: 1600, quality: 78 },
  { side: 1280, quality: 70 },
];

export type ShrunkFile = { bytes: Uint8Array; fileName: string; contentType: string; shrunk: boolean };

export async function shrinkImageForUpload(bytes: Uint8Array, fileName: string, contentType?: string): Promise<ShrunkFile> {
  const same: ShrunkFile = { bytes, fileName, contentType: contentType ?? "", shrunk: false };
  const isImage = /^image\//i.test(contentType ?? "") || /\.(jpe?g|png|heic|heif|webp)$/i.test(fileName);
  if (!isImage || bytes.byteLength <= THRESHOLD) return same;
  try {
    const sharp = (await import("sharp")).default;
    let out: Buffer | null = null;
    for (const s of STEPS) {
      out = await sharp(bytes, { failOn: "none" })
        .rotate()
        .resize({ width: s.side, height: s.side, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: s.quality, mozjpeg: true })
        .toBuffer();
      if (out.byteLength <= THRESHOLD) break;
    }
    if (!out || out.byteLength >= bytes.byteLength) return same;
    const base = fileName.replace(/\.[^.]+$/, "") || "document";
    return { bytes: new Uint8Array(out), fileName: `${base}.jpg`, contentType: "image/jpeg", shrunk: true };
  } catch {
    return same;
  }
}

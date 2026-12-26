// Pasted images. Pi puts the path of a pasted image file in the prompt as text. This shows
// [Image #1] there instead, as the other harnesses do, and attaches the image when it is sent.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

// A bracketed paste holding one absolute image path and nothing else, quoted or not.
const PASTE = /^\x1b\[200~\s*(["']?)((?:\/|[A-Za-z]:\\)[^\r\n"']*\.(?:png|jpe?g|gif|webp))\1\s*\x1b\[201~$/i;
const MARKER = /\[Image #(\d+)\]/g;
const MAX_BYTES = 20 * 1024 * 1024;

/** The image type of these first bytes, or null. */
function mimeType(b) {
  if (b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (b.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (/^GIF8[79]a$/.test(b.toString("latin1", 0, 6))) return "image/gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function imageFile(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const head = Buffer.alloc(12);
    readSync(fd, head, 0, 12, 0);
    const type = mimeType(head);
    return type && { path, mimeType: type };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** One per process: a draft, a queued message and the prompt history outlive an extension instance. */
export class PastedImages {
  #images = [];

  /** Raw terminal input. Returns its replacement, or undefined to leave it alone. */
  input(data) {
    const path = PASTE.exec(data)?.[2];
    const image = path && imageFile(path);
    if (!image) return undefined;
    this.#images.push(image);
    return { data: `\x1b[200~[Image #${this.#images.length}]\x1b[201~` };
  }

  /** A prompt being sent. Attaches the images it names; one that has gone is named by its path. */
  prompt({ text, images }) {
    const attached = new Map();
    const sent = text.replace(MARKER, (marker, n) => {
      const image = this.#images[n - 1];
      if (!image || attached.has(n)) return marker;
      try { attached.set(n, { type: "image", data: readFileSync(image.path).toString("base64"), mimeType: image.mimeType }); }
      catch { return image.path; }
      return marker;
    });
    if (!attached.size && sent === text) return undefined;
    return { action: "transform", text: sent, images: [...(images ?? []), ...attached.values()] };
  }
}

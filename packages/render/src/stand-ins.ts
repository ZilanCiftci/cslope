/**
 * What the drawing and jsPDF expect of a browser, for an engine that is
 * only JavaScript (QuickJS in the Python library): `window`, `navigator`,
 * `console`, `alert`, `setTimeout`, `TextEncoder` and `TextDecoder`. Each
 * is defined only where the engine has none, so in a browser, Node or Bun
 * the real ones are used. Imported first by the entry (sheet.ts).
 */
const g = globalThis as Record<string, unknown>;

function define(name: string, value: unknown): void {
  if (g[name] === undefined) g[name] = value;
}

define("window", globalThis);
define("self", globalThis);
define("navigator", { userAgent: "cslope", platform: "", language: "en" });
// (messages are dropped: the drawing has nowhere to show them)
define("console", { log() {}, info() {}, debug() {}, warn() {}, error() {} });
define("alert", () => {});
define("setTimeout", () => 0);
define("clearTimeout", () => {});

/** UTF-8, as the standard TextEncoder. */
class Utf8Encoder {
  readonly encoding = "utf-8";
  encode(text = ""): Uint8Array {
    const bytes: number[] = [];
    for (const ch of text) {
      const c = ch.codePointAt(0)!;
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(bytes);
  }
}

/** UTF-8 (or Latin-1 when asked), as the standard TextDecoder; nothing decodes to "". */
class Utf8Decoder {
  readonly encoding: string;
  constructor(label = "utf-8") {
    this.encoding = label.toLowerCase();
  }
  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (!input) return "";
    const b = ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(input);
    let out = "";
    if (this.encoding !== "utf-8" && this.encoding !== "utf8") {
      for (const x of b) out += String.fromCharCode(x);
      return out;
    }
    for (let i = 0; i < b.length; ) {
      const x = b[i++];
      let c: number;
      if (x < 0x80) c = x;
      else if (x < 0xe0) c = ((x & 31) << 6) | (b[i++] & 63);
      else if (x < 0xf0) c = ((x & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63);
      else c = ((x & 7) << 18) | ((b[i++] & 63) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63);
      out += String.fromCodePoint(c);
    }
    return out;
  }
}

define("TextEncoder", Utf8Encoder);
define("TextDecoder", Utf8Decoder);

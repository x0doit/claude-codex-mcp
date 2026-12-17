'use strict';
/*
 * claude-codex-mcp — by Daniel Chepela (x0doit). Apache-2.0, see NOTICE. Original: https://github.com/x0doit/claude-codex-mcp
 *
 * Just enough PNG to check and tidy what Codex's image generation returns, without dependencies:
 * decode / encode (8-bit, non-interlaced), alpha statistics, alpha clean-up, trim, and a preview
 * flattened onto a checkerboard. The preview exists because image viewers that drop the alpha
 * channel (Claude's own file viewer does) show a transparent PNG on black, with invisible
 * alpha-1 dust turned into bright specks.
 */
const zlib = require('node:zlib');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** @returns {{width:number,height:number,rgba:Buffer,hasAlpha:boolean}|null} null for PNG variants not handled here */
function decode(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) return null;
  let pos = 8;
  let ihdr = null;
  let hasTrns = false;
  const idat = [];
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), bitDepth: data[8], colorType: data[9], interlace: data[12] };
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'tRNS') hasTrns = true;
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!ihdr || ihdr.bitDepth !== 8 || ihdr.interlace !== 0 || hasTrns) return null;
  const channels = CHANNELS[ihdr.colorType];
  if (!channels) return null;

  const { width, height } = ihdr;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return null;
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const lineStart = y * (stride + 1) + 1;
    const outStart = y * stride;
    const prevStart = outStart - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? px[outStart + i - channels] : 0;
      const b = y ? px[prevStart + i] : 0;
      const c = y && i >= channels ? px[prevStart + i - channels] : 0;
      let v = raw[lineStart + i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[outStart + i] = v & 255;
    }
  }

  const count = width * height;
  let rgba;
  if (channels === 4) {
    rgba = px;
  } else {
    rgba = Buffer.alloc(count * 4);
    for (let i = 0; i < count; i++) {
      const o = i * 4;
      if (channels === 3) { rgba[o] = px[i * 3]; rgba[o + 1] = px[i * 3 + 1]; rgba[o + 2] = px[i * 3 + 2]; rgba[o + 3] = 255; }
      else if (channels === 2) { rgba[o] = rgba[o + 1] = rgba[o + 2] = px[i * 2]; rgba[o + 3] = px[i * 2 + 1]; }
      else { rgba[o] = rgba[o + 1] = rgba[o + 2] = px[i]; rgba[o + 3] = 255; }
    }
  }
  return { width, height, rgba, hasAlpha: ihdr.colorType === 6 || ihdr.colorType === 4 };
}

let crcTable = null;
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** RGBA, 8 bit. Every row uses the "up" filter, which keeps flat illustration areas small. */
function encode(img) {
  const { width, height, rgba } = img;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    if (y === 0) {
      raw[rowStart] = 0;
      rgba.copy(raw, rowStart + 1, 0, stride);
    } else {
      raw[rowStart] = 2;
      const cur = y * stride;
      const up = cur - stride;
      for (let i = 0; i < stride; i++) raw[rowStart + 1 + i] = (rgba[cur + i] - rgba[up + i]) & 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 7 })), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * What the alpha channel really holds.
 * `dust` are pixels nobody can see (alpha 1..low) and `nearOpaque` pixels that only look solid
 * (alpha high..254): image generators leave both behind when they cut a subject out.
 */
function alphaStats(img, low = 4, high = 250) {
  const { width, height, rgba } = img;
  const count = width * height;
  let clear = 0, dust = 0, nearOpaque = 0, opaque = 0, soft = 0;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let i = 0; i < count; i++) {
    const a = rgba[i * 4 + 3];
    if (a === 0) { clear++; continue; }
    if (a <= low) { dust++; continue; }
    if (a === 255) opaque++; else if (a >= high) nearOpaque++; else soft++;
    const x = i % width;
    const y = (i - x) / width;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return {
    transparentShare: (clear + dust) / count,
    clear, dust, nearOpaque, opaque, soft,
    box: x1 < 0 ? null : { x0, y0, x1, y1 },
  };
}

/** Make invisible dust fully transparent and almost-solid pixels fully solid. Changes img in place. */
function cleanAlpha(img, low = 4, high = 250) {
  const { rgba } = img;
  let dust = 0, solidified = 0;
  for (let o = 3; o < rgba.length; o += 4) {
    const a = rgba[o];
    if (a === 0) {
      rgba[o - 3] = rgba[o - 2] = rgba[o - 1] = 0;
    } else if (a <= low) {
      rgba[o - 3] = rgba[o - 2] = rgba[o - 1] = rgba[o] = 0;
      dust++;
    } else if (a >= high && a < 255) {
      rgba[o] = 255;
      solidified++;
    }
  }
  return { dust, solidified };
}

/** Crop to the visible subject plus a margin. Returns the same image when there is nothing to crop. */
function trim(img, margin = 8, low = 4) {
  const { box } = alphaStats(img, low);
  if (!box) return img;
  const x0 = Math.max(0, box.x0 - margin);
  const y0 = Math.max(0, box.y0 - margin);
  const x1 = Math.min(img.width - 1, box.x1 + margin);
  const y1 = Math.min(img.height - 1, box.y1 + margin);
  const width = x1 - x0 + 1;
  const height = y1 - y0 + 1;
  if (width === img.width && height === img.height) return img;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    img.rgba.copy(rgba, y * width * 4, ((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + width) * 4);
  }
  return { width, height, rgba, hasAlpha: img.hasAlpha };
}

/**
 * A small opaque PNG for looking at the picture: scaled down by area averaging and laid over a
 * checkerboard wherever it is transparent.
 */
function preview(img, maxSide = 640) {
  const scale = Math.max(1, Math.max(img.width, img.height) / maxSide);
  const width = Math.max(1, Math.round(img.width / scale));
  const height = Math.max(1, Math.round(img.height / scale));
  const out = Buffer.alloc(width * height * 4);
  const src = img.rgba;
  for (let y = 0; y < height; y++) {
    const sy0 = Math.floor(y * scale);
    const sy1 = Math.min(img.height, Math.max(sy0 + 1, Math.floor((y + 1) * scale)));
    for (let x = 0; x < width; x++) {
      const sx0 = Math.floor(x * scale);
      const sx1 = Math.min(img.width, Math.max(sx0 + 1, Math.floor((x + 1) * scale)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let o = (sy * img.width + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx++, o += 4) {
          const alpha = src[o + 3];
          r += src[o] * alpha;
          g += src[o + 1] * alpha;
          b += src[o + 2] * alpha;
          a += alpha;
          n++;
        }
      }
      const cover = a / (n * 255);                    // 0..1, how much of this pixel is picture
      const tile = (((x / 12) | 0) + ((y / 12) | 0)) & 1 ? 255 : 218;
      const o = (y * width + x) * 4;
      // r, g, b are premultiplied sums: r / (n * 255) is the picture's contribution to this pixel
      out[o] = Math.round(r / (n * 255) + tile * (1 - cover));
      out[o + 1] = Math.round(g / (n * 255) + tile * (1 - cover));
      out[o + 2] = Math.round(b / (n * 255) + tile * (1 - cover));
      out[o + 3] = 255;
    }
  }
  return encode({ width, height, rgba: out });
}

module.exports = { decode, encode, alphaStats, cleanAlpha, trim, preview };

#!/usr/bin/env node
/**
 * Bake an airline livery into a GLB: same mesh, swapped base-colour atlas.
 *
 *   node tools/build-livery-glb.mjs \
 *     --base public/models/a320.glb \
 *     --atlas art/a320/CCA.png \
 *     --out  public/models/liveries/a320/CCA.glb
 *
 * Why a separate GLB per livery instead of one model + a shader uniform:
 * Cesium loads each Model with its own GPU buffers and has no per-instance
 * texture override; duplicating a 250 KB hull is cheaper than re-implementing
 * the material pipeline. Only models that actually win a 3D slot are loaded, so
 * the cost is bounded by the live model cap, not by the livery catalogue.
 *
 * The GLB is rebuilt (not patched in place) because replacing an image changes
 * the BIN length and therefore every following bufferView offset.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    out[key] = argv[i + 1];
  }
  return out;
}

function readGlb(buf) {
  if (buf.readUInt32LE(0) !== GLB_MAGIC) throw new Error('not a GLB');
  const version = buf.readUInt32LE(4);
  if (version !== 2) throw new Error(`unsupported glTF version ${version}`);
  const total = buf.readUInt32LE(8);
  let offset = 12;
  let json = null;
  let bin = Buffer.alloc(0);
  while (offset < total) {
    const length = buf.readUInt32LE(offset);
    const type = buf.readUInt32LE(offset + 4);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === CHUNK_JSON) json = JSON.parse(data.toString('utf8').trim());
    else if (type === CHUNK_BIN) bin = data;
    offset += 8 + length;
  }
  if (!json) throw new Error('GLB has no JSON chunk');
  return { json, bin };
}

const pad4 = (n) => (4 - (n % 4)) % 4;

function writeGlb(json, bin) {
  let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(pad4(jsonBuf.length), 0x20)]);
  const binBuf = Buffer.concat([bin, Buffer.alloc(pad4(bin.length), 0x00)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + binBuf.length, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonBuf.length, 0);
  jsonHeader.writeUInt32LE(CHUNK_JSON, 4);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binBuf.length, 0);
  binHeader.writeUInt32LE(CHUNK_BIN, 4);
  return Buffer.concat([header, jsonHeader, jsonBuf, binHeader, binBuf]);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.base || !args.atlas || !args.out) {
    console.error(
      'usage: node tools/build-livery-glb.mjs --base <base.glb> --atlas <atlas.png> --out <livery.glb> [--image 0]',
    );
    process.exit(1);
  }
  const baseBuf = await readFile(args.base);
  const atlas = await readFile(args.atlas);
  const { json, bin } = readGlb(baseBuf);

  const imageIndex = Number(args.image ?? 0);
  const image = json.images?.[imageIndex];
  if (!image) throw new Error(`base has no images[${imageIndex}]`);
  if (image.bufferView == null) {
    throw new Error(`images[${imageIndex}] has no bufferView (external URI?)`);
  }
  image.mimeType = 'image/png';
  delete image.uri;

  // Rebuild the BIN in bufferView order, splicing the new atlas in place of the
  // old image bytes. Accessor byteOffsets are bufferView-relative, so they stay
  // valid; only bufferView.byteOffset/byteLength and buffers[0].byteLength move.
  const views = json.bufferViews ?? [];
  const chunks = [];
  let cursor = 0;
  const replacedView = image.bufferView;
  views.forEach((view, index) => {
    const src =
      index === replacedView
        ? atlas
        : bin.subarray(
            view.byteOffset ?? 0,
            (view.byteOffset ?? 0) + view.byteLength,
          );
    const start = cursor;
    chunks.push(src);
    cursor += src.length;
    const padding = pad4(cursor);
    if (padding) {
      chunks.push(Buffer.alloc(padding));
      cursor += padding;
    }
    view.byteOffset = start;
    view.byteLength = src.length;
  });
  const newBin = Buffer.concat(chunks);
  json.buffers = json.buffers ?? [{}];
  json.buffers[0].byteLength = newBin.length;
  delete json.buffers[0].uri;

  await mkdir(path.dirname(args.out), { recursive: true });
  await writeFile(args.out, writeGlb(json, newBin));
  const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
  console.log(
    `wrote ${args.out}  ${kb(newBin.length)} (base ${kb(baseBuf.length)}, atlas ${kb(atlas.length)})`,
  );
}

await main();

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const [sourceArg, outputArg] = process.argv.slice(2);
if (!sourceArg || !outputArg) {
  throw new Error('Usage: node scripts/pack-asar.cjs <source-dir> <output.asar>');
}

const sourceRoot = path.resolve(sourceArg);
const outputPath = path.resolve(outputArg);
const productionEntries = new Set([
  'package.json',
  'app.js',
  'desktop.html',
  'desktop.css',
  'desktop',
  'domain',
  'identity.json',
  'styles.css',
  'electron',
  'assets',
]);
const blockSize = 4 * 1024 * 1024;
const header = { files: {} };
const payloads = [];
let offset = 0;

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function integrity(buffer) {
  const blocks = [];
  for (let index = 0; index < buffer.length; index += blockSize) {
    blocks.push(sha256(buffer.subarray(index, Math.min(index + blockSize, buffer.length))));
  }
  if (buffer.length === 0) blocks.push(sha256(buffer));
  return { algorithm: 'SHA256', hash: sha256(buffer), blockSize, blocks };
}

function putEntry(relativePath, entry) {
  const parts = relativePath.split(path.sep);
  const name = parts.pop();
  let parent = header;
  for (const part of parts) {
    parent.files[part] ??= { files: {} };
    parent = parent.files[part];
  }
  parent.files[name] = entry;
}

function visit(directory, relativeDirectory = '') {
  const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!relativeDirectory && !productionEntries.has(entry.name)) {
      continue;
    }
    if (entry.name === '__tests__' || entry.name.endsWith('.test.cjs') || entry.name.endsWith('.test.mjs')) {
      continue;
    }
    const absolutePath = path.join(directory, entry.name);
    const relativePath = path.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      putEntry(relativePath, { files: {} });
      visit(absolutePath, relativePath);
      continue;
    }
    if (!entry.isFile()) continue;

    const buffer = fs.readFileSync(absolutePath);
    const mode = fs.statSync(absolutePath).mode;
    const metadata = {
      size: buffer.length,
      offset: String(offset),
      integrity: integrity(buffer),
    };
    if ((mode & 0o100) !== 0) metadata.executable = true;
    putEntry(relativePath, metadata);
    payloads.push(buffer);
    offset += buffer.length;
  }
}

visit(sourceRoot);

const headerJson = JSON.stringify(header);
const headerBytes = Buffer.from(headerJson);
const paddedJsonSize = Math.ceil(headerBytes.length / 4) * 4;
const headerPayloadSize = 4 + paddedJsonSize;
const headerPickle = Buffer.alloc(4 + headerPayloadSize);
headerPickle.writeUInt32LE(headerPayloadSize, 0);
headerPickle.writeInt32LE(headerBytes.length, 4);
headerBytes.copy(headerPickle, 8);

const sizePickle = Buffer.alloc(8);
sizePickle.writeUInt32LE(4, 0);
sizePickle.writeUInt32LE(headerPickle.length, 4);

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, Buffer.concat([sizePickle, headerPickle, ...payloads]));

process.stdout.write(
  JSON.stringify({
    outputPath,
    headerHash: sha256(headerBytes),
    fileCount: payloads.length,
    archiveSize: fs.statSync(outputPath).size,
  }),
);

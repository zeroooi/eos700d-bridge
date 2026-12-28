'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'frontend', 'dist');
const htmlPath = path.join(output, 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const references = [
  ...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g),
  ...html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/g),
].map(match => match[1]).filter(reference => !/^(?:https?:|data:)/i.test(reference));

if (references.length === 0) {
  throw new Error(`No built JavaScript or stylesheet references found in ${htmlPath}`);
}

for (const reference of references) {
  if (reference.startsWith('/')) {
    throw new Error(`Packaged frontend asset must use a relative path, got ${reference}`);
  }
  const assetPath = path.resolve(output, reference.split(/[?#]/, 1)[0]);
  if (!assetPath.startsWith(`${output}${path.sep}`) || !fs.existsSync(assetPath)) {
    throw new Error(`Built frontend asset is missing or outside dist: ${reference}`);
  }
}

console.log(`Verified ${references.length} relative frontend assets for Electron file:// loading`);

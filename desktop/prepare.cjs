/* Copy the built web app (../dist) into desktop/app for packaging. Run after `npm run build`. */
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', 'dist');
const dest = path.join(__dirname, 'app');

if (!fs.existsSync(path.join(src, 'index.html'))) {
  console.error('dist/index.html not found — run `npm run build` at the repo root first.');
  process.exit(1);
}
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });
console.log(`Copied ${src} -> ${dest}`);

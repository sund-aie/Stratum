/* Rename the single-file portable build to a friendly name and report its size. */
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'portable');
const src = path.join(dir, 'index.html');
const dest = path.join(dir, 'Stratum.html');

if (!fs.existsSync(src)) {
  console.error('portable/index.html not found — the portable build failed.');
  process.exit(1);
}
fs.renameSync(src, dest);
// The single file inlines everything; leftover asset copies aren't needed.
for (const entry of fs.readdirSync(dir)) {
  if (entry !== 'Stratum.html') fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
}
const kb = Math.round(fs.statSync(dest).size / 1024);
console.log(`portable/Stratum.html ready (${kb} KB) — open it directly in any browser, no server needed.`);

// Writes one combined latest.yml listing every installer in a folder (Windows .exe, Linux .AppImage, macOS .dmg),
// so every platform's auto-updater reads the same file.
// usage: node scripts/writeLatestYml.cjs <installer folder> <version>
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const [dir, version] = process.argv.slice(2);
if (!dir || !version) {
  console.error('usage: node scripts/writeLatestYml.cjs <installer folder> <version>');
  process.exit(1);
}
const order = ['.exe', '.AppImage', '.dmg'];
const names = fs
  .readdirSync(dir)
  .filter((name) => order.includes(path.extname(name)))
  .sort((a, b) => order.indexOf(path.extname(a)) - order.indexOf(path.extname(b)) || a.localeCompare(b));
const exe = names.find((name) => name.endsWith('.exe'));
if (!exe || !names.some((name) => name.endsWith('.AppImage')) || !names.some((name) => name.endsWith('.dmg'))) {
  console.error(`missing an installer in ${dir}: found ${names.join(', ')}`);
  process.exit(1);
}
const files = names.map((name) => {
  const data = fs.readFileSync(path.join(dir, name));
  return { url: name, sha512: crypto.createHash('sha512').update(data).digest('base64'), size: data.length };
});
const sha = files.find((file) => file.url === exe).sha512;
const lines = [`version: ${version}`, 'files:'];
for (const file of files) {
  lines.push(`  - url: ${file.url}`, `    sha512: ${file.sha512}`, `    size: ${file.size}`);
}
lines.push(`path: ${exe}`, `sha512: ${sha}`, `releaseDate: '${new Date().toISOString()}'`, '');
fs.writeFileSync(path.join(dir, 'latest.yml'), lines.join('\n'));
console.log(lines.join('\n'));

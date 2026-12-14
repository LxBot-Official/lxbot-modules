const QRCode = require('/usr/local/lib/node_modules/npm/node_modules/qrcode-terminal/vendor/QRCode');
const levels = require('/usr/local/lib/node_modules/npm/node_modules/qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel');
const sharp = require('sharp');
const input = require('node:fs').readFileSync(0, 'utf8');
const url = new URL(input);
if (url.origin !== 'https://s.team' || !url.pathname.startsWith('/q/') || url.username || url.password)
  throw new Error('Unexpected Steam pairing URL');
const code = new QRCode(-1, levels.M);
code.addData(input);
code.make();
const width = code.getModuleCount() + 8;
const pixels = Buffer.alloc(width * width, 255);
for (let row = 4; row < width - 4; row++)
  for (let col = 4; col < width - 4; col++)
    if (code.isDark(row - 4, col - 4)) pixels[row * width + col] = 0;
sharp(pixels, { raw: { width, height: width, channels: 1 } })
  .resize(width * 12, width * 12, { kernel: 'nearest' })
  .png()
  .toBuffer()
  .then(image => process.stdout.write(image.toString('base64')));

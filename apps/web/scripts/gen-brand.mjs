// Draws the brand images in the colours of src/config/brand.ts: node --experimental-strip-types scripts/gen-brand.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { brand } from "../src/config/brand.ts";

const out = new URL("../public/brand/", import.meta.url);
mkdirSync(out, { recursive: true });
const { bg, accent } = brand.theme;

// The logo on its 1254 by 1254 artboard, and the box it fills there.
const logo = "M223 975V587C223 422.7 365.88 277 527 277H1043.5L966.5 400.5H530C432.24 400.5 342 491.46 342 590V975ZM396 975V613C396 533.5 468.38 463 550 463H906L830 584H567C537.88 584 515 606.88 515 636V975Z";
const box = { x: 223, y: 277, w: 820.5, h: 698 };

/** The logo centred on a canvas and `share` of its width wide. Without `plate` the background stays clear. */
function draw(w, h, share, plate) {
  const scale = (w * share) / box.w;
  const at = [(w - box.w * scale) / 2 - box.x * scale, (h - box.h * scale) / 2 - box.y * scale].map((n) => n.toFixed(3));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${plate ? `<path fill="${bg}" d="M0 0h${w}v${h}H0z"/>` : ""}<path fill="${accent}" transform="translate(${at.join(" ")}) scale(${scale.toFixed(5)})" d="${logo}"/></svg>\n`;
}
const png = (name, svg) => sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(new URL(name, out).pathname);

writeFileSync(new URL("mark.svg", out), draw(64, 64, 1, false));
writeFileSync(new URL("icon.svg", out), draw(64, 64, 0.78, true));
await Promise.all([
  png("apple-icon.png", draw(180, 180, 0.66, true)),
  // For launchpads, wallets and profiles, with the margins of the original artwork.
  png("logo.png", draw(1024, 1024, box.w / 1254, true)),
  png("og.png", draw(1200, 630, 0.36, true)),
]);

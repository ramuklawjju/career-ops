#!/usr/bin/env node

/**
 * generate-pdf.mjs — HTML → PDF via Playwright
 *
 * Usage:
 *   node generate-pdf.mjs <input.html> <output.pdf> [--format=letter|a4]
 *
 * Requires: npm install && npx playwright install chromium
 * Uses Chromium headless to render the HTML and produce a clean, ATS-parseable PDF.
 */

import { chromium } from 'playwright';
import { basename, dirname, join, resolve } from 'path';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Embed relative fonts/* references as data URIs. Chromium refuses to load file:// fonts
 * into a page created with setContent, and silently falls back to a system font.
 */
async function embedFonts(html) {
  const fontRef = /url\(\s*['"]?(?:\.{0,2}\/)*fonts\/([\w.-]+\.woff2)['"]?\s*\)/g;
  const names = new Set([...html.matchAll(fontRef)].map(m => m[1]));
  const fonts = new Map();
  for (const name of names) {
    const data = await readFile(join(__dirname, 'fonts', basename(name)));
    fonts.set(name, `url('data:font/woff2;base64,${data.toString('base64')}')`);
  }
  return html.replace(fontRef, (_, name) => fonts.get(name));
}

async function generatePDF() {
  const args = process.argv.slice(2);

  // Parse arguments
  let inputPath, outputPath, format = 'a4';

  for (const arg of args) {
    if (arg.startsWith('--format=')) {
      format = arg.split('=')[1].toLowerCase();
    } else if (!inputPath) {
      inputPath = arg;
    } else if (!outputPath) {
      outputPath = arg;
    }
  }

  if (!inputPath || !outputPath) {
    console.error('Usage: node generate-pdf.mjs <input.html> <output.pdf> [--format=letter|a4]');
    process.exit(1);
  }

  inputPath = resolve(inputPath);
  outputPath = resolve(outputPath);

  // Validate format
  const validFormats = ['a4', 'letter'];
  if (!validFormats.includes(format)) {
    console.error(`Invalid format "${format}". Use: ${validFormats.join(', ')}`);
    process.exit(1);
  }

  console.log(`📄 Input:  ${inputPath}`);
  console.log(`📁 Output: ${outputPath}`);
  console.log(`📏 Format: ${format.toUpperCase()}`);

  const source = await readFile(inputPath, 'utf-8');

  // A CV must never go out with raw template placeholders in it
  const unfilled = [...new Set(source.replace(/<!--[\s\S]*?-->/g, '').match(/\{\{\w+\}\}/g) || [])];
  if (unfilled.length > 0) {
    throw new Error(`Unfilled template placeholders: ${unfilled.join(', ')}`);
  }
  const html = await embedFonts(source);

  const browser = await chromium.launch({ headless: true });
  let pdfBuffer;
  try {
    const page = await browser.newPage();

    // Open the file first so that relative images and links resolve against it
    await page.goto(pathToFileURL(inputPath).href, { waitUntil: 'commit' });
    await page.setContent(html, { waitUntil: 'networkidle' });

    const failedFonts = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].filter(f => f.status === 'error').map(f => f.family);
    });
    if (failedFonts.length > 0) {
      console.warn(`⚠️  Fonts failed to load: ${[...new Set(failedFonts)].join(', ')}`);
    }

    pdfBuffer = await page.pdf({
      format,
      printBackground: true,
      margin: { top: '0.6in', right: '0.6in', bottom: '0.6in', left: '0.6in' },
      preferCSSPageSize: false,
    });
  } finally {
    await browser.close();
  }

  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, pdfBuffer);

  // Count pages (approximate from PDF structure)
  const pdfString = pdfBuffer.toString('latin1');
  const pageCount = (pdfString.match(/\/Type\s*\/Page[^s]/g) || []).length;

  console.log(`✅ PDF generated: ${outputPath}`);
  console.log(`📊 Pages: ${pageCount}`);
  console.log(`📦 Size: ${(pdfBuffer.length / 1024).toFixed(1)} KB`);

  return { outputPath, pageCount, size: pdfBuffer.length };
}

generatePDF().catch((err) => {
  console.error('❌ PDF generation failed:', err.message);
  process.exit(1);
});

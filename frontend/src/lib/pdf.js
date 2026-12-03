const encoder = new TextEncoder();

function ascii(value) {
  return encoder.encode(value);
}

function joinBytes(parts) {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

async function canvasImage(canvas, preferLossless, jpegQuality = 0.98) {
  const width = canvas.width;
  const height = canvas.height;

  // Lossless RGB keeps small receipt/report text and thin table lines crisp.
  // Use it for normal-sized exports; very large multi-page reports fall back
  // to high-quality JPEG to keep memory and download sizes predictable.
  if (preferLossless && typeof CompressionStream === 'function') {
    try {
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Could not read a PDF page.');
      const rgba = context.getImageData(0, 0, width, height).data;
      const rgb = new Uint8Array(width * height * 3);
      for (let source = 0, target = 0; source < rgba.length; source += 4) {
        rgb[target++] = rgba[source];
        rgb[target++] = rgba[source + 1];
        rgb[target++] = rgba[source + 2];
      }
      const compressed = await new Response(
        new Blob([rgb]).stream().pipeThrough(new CompressionStream('deflate')),
      ).arrayBuffer();
      return { width, height, bytes: new Uint8Array(compressed), filter: 'FlateDecode' };
    } catch {
      // Continue with the JPEG path on browsers that expose but cannot use
      // CompressionStream or when a canvas readback is unavailable.
    }
  }

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error('Could not render the PDF page.'))),
      'image/jpeg',
      jpegQuality,
    );
  });
  return {
    width,
    height,
    bytes: new Uint8Array(await blob.arrayBuffer()),
    filter: 'DCTDecode',
  };
}

export async function canvasesToPdf(
  canvases,
  pageWidthPt = 595.28,
  pageHeightPt = 841.89,
  quality = 0.98,
) {
  if (!Array.isArray(canvases) || !canvases.length) {
    throw new Error('There are no pages to export.');
  }

  const preferLossless = canvases.length <= 10 && typeof CompressionStream === 'function';
  const pages = [];
  for (const source of canvases) {
    const canvas = typeof source === 'function' ? await source() : source;
    if (!canvas?.width || !canvas?.height) throw new Error('A PDF page is empty.');
    const page = await canvasImage(canvas, preferLossless, quality);
    pages.push(page);
    if (typeof source === 'function') {
      canvas.width = 1;
      canvas.height = 1;
    }
  }

  const pageIds = pages.map((_, index) => 3 + index * 3);
  const objects = [
    { id: 1, body: ascii('<< /Type /Catalog /Pages 2 0 R >>') },
    {
      id: 2,
      body: ascii(
        `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
      ),
    },
  ];

  pages.forEach((page, index) => {
    const pageId = pageIds[index];
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    const content = ascii(`q\n${pageWidthPt} 0 0 ${pageHeightPt} 0 0 cm\n/Im0 Do\nQ\n`);
    objects.push({
      id: pageId,
      body: ascii(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidthPt} ${pageHeightPt}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`,
      ),
    });
    objects.push({
      id: contentId,
      body: joinBytes([
        ascii(`<< /Length ${content.length} >>\nstream\n`),
        content,
        ascii('endstream'),
      ]),
    });
    objects.push({
      id: imageId,
      body: joinBytes([
        ascii(
          `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${page.filter} /Length ${page.bytes.length} >>\nstream\n`,
        ),
        page.bytes,
        ascii('\nendstream'),
      ]),
    });
  });

  const chunks = [ascii('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')];
  const offsets = new Array(objects.length + 1).fill(0);
  let byteLength = chunks[0].length;
  for (const object of objects) {
    offsets[object.id] = byteLength;
    const chunk = joinBytes([
      ascii(`${object.id} 0 obj\n`),
      object.body,
      ascii('\nendobj\n'),
    ]);
    chunks.push(chunk);
    byteLength += chunk.length;
  }
  const xrefOffset = byteLength;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= objects.length; id += 1) {
    xref += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  chunks.push(
    ascii(
      `${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`,
    ),
  );
  return new Blob(chunks, { type: 'application/pdf' });
}

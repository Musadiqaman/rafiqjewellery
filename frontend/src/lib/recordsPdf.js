import { canvasesToPdf } from './pdf.js';
import { dateLabel, money } from './api';
export { filterRecordsForExport } from './recordsFilters.js';

const PAGE_WIDTH = 1240;
const PAGE_HEIGHT = 1754;
const ROWS_PER_PAGE = 15;

function drawText(ctx, value, x, y, width, options = {}) {
  const { size = 18, weight = 400, color = '#263746', align = 'left' } = options;
  ctx.font = `${weight} ${size}px Inter, Arial, sans-serif`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  let shown = String(value ?? '—').replace(/\s+/g, ' ').trim() || '—';
  while (shown.length > 1 && ctx.measureText(shown).width > width) {
    shown = shown.slice(0, -2) + '…';
  }
  ctx.fillText(shown, x, y);
  ctx.textAlign = 'left';
}

function makePage(rows, pageNumber, totalPages, meta) {
  const canvas = document.createElement('canvas');
  canvas.width = PAGE_WIDTH * 2;
  canvas.height = PAGE_HEIGHT * 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not render the PDF page.');
  ctx.scale(2, 2);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);

  // Refined, high-contrast report header.
  ctx.fillStyle = '#3b2912';
  ctx.fillRect(0, 0, PAGE_WIDTH, 18);
  ctx.fillStyle = '#f6edda';
  ctx.fillRect(0, 18, PAGE_WIDTH, 270);
  drawText(ctx, 'RAFIQ JEWELLERY', 64, 102, 1080, {
    size: 43,
    weight: 700,
    color: '#3b2912',
  });
  drawText(ctx, 'PURCHASE RECORDS REPORT', 64, 160, 1080, {
    size: 30,
    weight: 700,
    color: '#916819',
  });
  drawText(ctx, `${meta.count.toLocaleString()} records · Generated ${dateLabel(new Date(), true)}`, 64, 215, 1080, {
    size: 20,
    color: '#647786',
  });
  if (meta.filterText) {
    drawText(ctx, meta.filterText, 64, 254, 1080, { size: 18, color: '#647786' });
  }
  drawText(ctx, `Total: ${money(meta.totalPaisa, 2)}`, PAGE_WIDTH - 64, 215, 1080, {
    size: 21,
    weight: 700,
    color: '#3b2912',
    align: 'right',
  });

  const columns = [
    { label: 'BILL #', width: 125, value: (r) => r.reference },
    { label: 'DATE', width: 145, value: (r) => dateLabel(r.purchasedAt, false) },
    { label: 'SELLER', width: 190, value: (r) => r.customer?.name || '—' },
    { label: 'CITY', width: 120, value: (r) => r.customer?.city || '—' },
    { label: 'CARAT', width: 80, value: (r) => `${r.carat || 24}K` },
    { label: 'WEIGHT', width: 120, value: (r) => `${Number(r.grams || 0).toFixed(3)} g` },
    { label: 'AMOUNT', width: 180, value: (r) => money(r.totalPaisa, 2) },
    { label: 'ENTERED BY', width: 180, value: (r) => `${r.createdByName || '—'}${r.createdByRole ? ` · ${r.createdByRole}` : ''}` },
  ];
  const left = 50;
  const tableWidth = columns.reduce((sum, col) => sum + col.width, 0);
  let y = 330;
  const headerHeight = 62;
  const rowHeight = 82;

  ctx.fillStyle = '#3b2912';
  ctx.fillRect(left, y, tableWidth, headerHeight);
  let x = left;
  columns.forEach((col) => {
    drawText(ctx, col.label, x + 10, y + 38, col.width - 18, {
      size: 16,
      weight: 700,
      color: '#f8edcf',
    });
    x += col.width;
  });
  y += headerHeight;

  rows.forEach((row, index) => {
    ctx.fillStyle = index % 2 ? '#fbfaf6' : '#ffffff';
    ctx.fillRect(left, y, tableWidth, rowHeight);
    ctx.strokeStyle = '#e8e0d1';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, y + rowHeight);
    ctx.lineTo(left + tableWidth, y + rowHeight);
    ctx.stroke();

    let cellX = left;
    columns.forEach((col) => {
      const isAmount = col.label === 'AMOUNT';
      drawText(ctx, col.value(row), cellX + 10, y + 49, col.width - 18, {
        size: isAmount ? 20 : 19,
        weight: isAmount ? 700 : 500,
        color: isAmount ? '#3b2912' : '#435968',
      });
      cellX += col.width;
    });
    y += rowHeight;
  });

  if (!rows.length) {
    drawText(ctx, 'No purchases match the selected filters.', left + 12, y + 55, tableWidth - 24, {
      size: 22,
      color: '#647786',
    });
  }
  drawText(ctx, 'Rafiq Jewellery · Confidential business record', 64, PAGE_HEIGHT - 52, 700, {
    size: 15,
    color: '#8a9aa3',
  });
  drawText(ctx, `Page ${pageNumber} of ${totalPages}`, PAGE_WIDTH - 64, PAGE_HEIGHT - 52, 300, {
    size: 16,
    align: 'right',
  });
  return canvas;
}

export async function createRecordsPdf(rows, filterText = '') {
  if (document.fonts?.ready) await document.fonts.ready;
  const safeRows = Array.isArray(rows) ? rows : [];
  const totalPages = Math.max(1, Math.ceil(safeRows.length / ROWS_PER_PAGE));
  const meta = {
    count: safeRows.length,
    totalPaisa: safeRows.reduce((sum, row) => sum + (Number(row.totalPaisa) || 0), 0),
    filterText,
  };
  const pages = Array.from({ length: totalPages }, (_, page) => () =>
    makePage(safeRows.slice(page * ROWS_PER_PAGE, (page + 1) * ROWS_PER_PAGE), page + 1, totalPages, meta),
  );
  return canvasesToPdf(pages, 595.28, 841.89, 0.99);
}

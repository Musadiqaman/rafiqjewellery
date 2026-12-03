import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Printer, Trash2, ExternalLink, Pencil, FileDown, Save, Upload, X } from 'lucide-react';
import { formatCnic, purchaseEditSchema, weightFromGrams } from '../../lib/domain.js';
import { api, apiBlob, post, patch, money, dateLabel, mediaUrl, download, upload } from '../../lib/api';
import { canvasesToPdf } from '../../lib/pdf.js';
import { Modal, Notice, Spinner, Status, Field, SelectControl } from '../../components/ui';
const fields = (r, { includeRemarks = true } = {}) => [
  ['Seller', r.customer.name || '-'],
  ...(r.customer.cnic ? [['CNIC', formatCnic(r.customer.cnic)]] : []),
  ...(r.customer.phone ? [['Phone', r.customer.phone]] : []),
  ...(r.customer.city ? [['City', r.customer.city]] : []),
  ['Item', r.items?.length ? r.items.join(', ') : '—'],
  ['Carat', r.carat ? `${r.carat}K` : '24K'],
  ['Weight', `${Number(r.grams || 0).toFixed(3)} g`],
  ['Rate / tola (24K)', money(r.ratePaisa, 2)],
  ...(r.carat && r.carat !== 24
    ? [['Rate / tola (carat)', money(r.caratRatePaisa ?? Math.round(r.ratePaisa * r.carat / 24), 2)]]
    : []),
  ...(includeRemarks && r.remarks ? [['Remarks', r.remarks]] : []),
];
const affidavitText = (value = '') => String(value).replace(/\s*\(\s*[\d.]+\s+tola\s*\)/gi, '');
const evidence = (r) => [
  ...(r.photoIds || []).map((id, i) => ({ id, label: 'Photo ' + (i + 1) })),
  ...(r.signatureId ? [{ id: r.signatureId, label: 'Signature' }] : []),
  ...(r.thumbId ? [{ id: r.thumbId, label: 'Thumb image · ' + r.thumbSource }] : []),
];

function AuthImage({ id, alt, ...props }) {
  const [src, setSrc] = useState('');
  const [status, setStatus] = useState('loading');
  const imageRef = useRef(null);
  useEffect(() => {
    let active = true;
    let objectUrl = '';
    setSrc('');
    setStatus('loading');
    apiBlob(mediaUrl(id))
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (active) {
          setSrc(objectUrl);
          setStatus('loaded');
        } else URL.revokeObjectURL(objectUrl);
      })
      .catch(() => {
        if (active) {
          setStatus('error');
          imageRef.current?.dispatchEvent(new Event('error'));
        }
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id]);
  return (
    <img
      {...props}
      ref={imageRef}
      src={src || undefined}
      alt={alt}
      data-auth-media="true"
      data-media-state={status}
    />
  );
}

function Receipt({ r, size }) {
  const attachedEvidence = evidence(r);
  const isA4 = size === 'a4';
  return (
    <article className={'receipt-paper ' + size} data-paper-size={size} id="print-receipt">
      <header>
        <h1>{r.shopSnapshot?.name || 'Rafiq Jewellery'}</h1>
        {r.shopSnapshot?.address && <p>{r.shopSnapshot.address}</p>}
        {r.shopSnapshot?.phone && <p>{r.shopSnapshot.phone}</p>}
        <h2>GOLD PURCHASE RECEIPT</h2>
        {r.voided && <b>VOIDED</b>}
      </header>
      <div className="receipt-meta">
        <strong>Bill #: {r.reference}</strong>
        <span>{dateLabel(r.purchasedAt, true)}</span>
      </div>
      <dl>
        {fields(r, { includeRemarks: false }).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <div className="receipt-payable">
        <span>Total paid</span>
        <strong>{money(r.totalPaisa, 2)}</strong>
      </div>
      {isA4 && (
        <>
          <h3>Seller affidavit</h3>
          <p className="receipt-declaration">{affidavitText(r.declarationText)}</p>
        </>
      )}
      {isA4 && attachedEvidence.length > 0 && (
        <section className="receipt-evidence a4-evidence">
          {attachedEvidence.map((item) => (
            <div key={item.id}>
              <AuthImage id={item.id} alt={item.label} />
              <span>{item.label}</span>
            </div>
          ))}
        </section>
      )}
      {isA4 && <footer>Recorded by {r.createdByName}</footer>}
      {r.voided && <p>Void reason: {r.voidReason}</p>}
    </article>
  );
}

async function receiptCanvas(record) {
  if (!record || Array.isArray(record) || !record.reference) {
    throw new Error('A single purchase record is required to create its receipt.');
  }
  await document.fonts.ready;
  const canvas = document.createElement('canvas');
  canvas.width = 2480;
  canvas.height = 3508;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not prepare the receipt PDF.');
  ctx.scale(2, 2);

  const W = 1240;
  const H = 1754;
  const margin = 78;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  const line = (y) => {
    ctx.strokeStyle = '#d9c69d';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(margin, y);
    ctx.lineTo(W - margin, y);
    ctx.stroke();
  };
  const text = (value, x, y, size = 20, weight = 400, color = '#263746', align = 'left') => {
    ctx.font = `${weight} ${size}px Inter, Arial, sans-serif`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(String(value ?? ''), x, y);
    ctx.textAlign = 'left';
  };
  const wrap = (value, x, y, maxWidth, size = 18, lineHeight = 24, color = '#263746', weight = 400) => {
    ctx.font = `${weight} ${size}px Inter, Arial, sans-serif`;
    ctx.fillStyle = color;
    let cursorY = y;
    for (const paragraph of String(value ?? '').split('\n')) {
      let current = '';
      for (const word of paragraph.split(/\s+/)) {
        const candidate = current ? `${current} ${word}` : word;
        if (ctx.measureText(candidate).width > maxWidth && current) {
          ctx.fillText(current, x, cursorY);
          cursorY += lineHeight;
          current = word;
        } else current = candidate;
      }
      if (current) {
        ctx.fillText(current, x, cursorY);
        cursorY += lineHeight;
      } else cursorY += lineHeight;
    }
    return cursorY;
  };

  ctx.fillStyle = '#3b2912';
  ctx.fillRect(0, 0, W, 16);
  text(record.shopSnapshot?.name || 'Rafiq Jewellery', W / 2, 86, 38, 700, '#3b2912', 'center');
  if (record.shopSnapshot?.address) text(record.shopSnapshot.address, W / 2, 119, 17, 400, '#647786', 'center');
  if (record.shopSnapshot?.phone) text(record.shopSnapshot.phone, W / 2, 147, 17, 400, '#647786', 'center');
  text('GOLD PURCHASE RECEIPT', W / 2, 196, 23, 700, '#8b6419', 'center');
  line(220);

  text(`Bill #: ${record.reference}`, margin, 263, 19, 700);
  text(dateLabel(record.purchasedAt, true), W - margin, 263, 17, 500, '#647786', 'right');
  line(286);

  let y = 330;
  const receiptFields = fields(record, { includeRemarks: false });
  for (const [label, value] of receiptFields) {
    text(label, margin, y, 18, 600, '#647786');
    const valueX = margin + 330;
    const nextY = wrap(String(value), valueX, y, W - margin - valueX, 18, 23, '#263746', 700);
    y = Math.max(y + 36, nextY + 2);
  }

  y += 8;
  ctx.fillStyle = '#f0f5f6';
  ctx.fillRect(margin, y, W - margin * 2, 68);
  text('TOTAL PAID', margin + 20, y + 43, 19, 700, '#4d6675');
  text(money(record.totalPaisa, 2), W - margin - 20, y + 46, 27, 700, '#142c3b', 'right');
  y += 94;

  y = wrap('SELLER AFFIDAVIT', margin, y, W - margin * 2, 18, 24, '#8b6419', 700) + 5;
  y = wrap(affidavitText(record.declarationText), margin, y, W - margin * 2, 15, 21, '#263746', 400) + 16;

  if (record.voided) {
    y = wrap(`VOIDED: ${record.voidReason || ''}`, margin, y, W - margin * 2, 16, 22, '#a33b35', 700) + 10;
  }

  const evidenceItems = evidence(record);
  if (evidenceItems.length) {
    y = wrap('ATTACHED PHOTOS & EVIDENCE', margin, y, W - margin * 2, 17, 23, '#8b6419', 700) + 10;
    const columns = Math.min(4, evidenceItems.length);
    const tileWidth = 148;
    const tileHeight = 190;
    const gapX = 18;
    const gapY = 14;
    const gridWidth = columns * tileWidth + (columns - 1) * gapX;
    const startX = Math.round((W - gridWidth) / 2);
    for (let index = 0; index < evidenceItems.length; index += 1) {
      const item = evidenceItems[index];
      const col = index % columns;
      const row = Math.floor(index / columns);
      const x = startX + col * (tileWidth + gapX);
      const top = y + row * (tileHeight + gapY);
      ctx.fillStyle = '#fff';
      ctx.fillRect(x, top, tileWidth, tileHeight);
      ctx.strokeStyle = '#d9c69d';
      ctx.lineWidth = 1;
      ctx.strokeRect(x, top, tileWidth, tileHeight);
      try {
        const blob = await apiBlob(mediaUrl(item.id));
        const url = URL.createObjectURL(blob);
        try {
          const img = new Image();
          img.src = url;
          await img.decode();
          const maxWidth = tileWidth - 14;
          const maxHeight = tileHeight - 34;
          const scale = Math.min(maxWidth / img.width, maxHeight / img.height);
          const drawWidth = img.width * scale;
          const drawHeight = img.height * scale;
          ctx.drawImage(
            img,
            x + (tileWidth - drawWidth) / 2,
            top + 5 + (maxHeight - drawHeight) / 2,
            drawWidth,
            drawHeight,
          );
        } finally {
          URL.revokeObjectURL(url);
        }
      } catch {
        text('Image unavailable', x + tileWidth / 2, top + 78, 12, 500, '#8a9aa3', 'center');
      }
      text(item.label, x + tileWidth / 2, top + tileHeight - 9, 12, 600, '#647786', 'center');
    }
    y += Math.ceil(evidenceItems.length / columns) * (tileHeight + gapY) + 4;
  }

  if (record.createdByName) {
    line(Math.min(H - 68, y + 8));
    text(`Recorded by ${record.createdByName}`, margin, Math.min(H - 32, y + 34), 14, 500, '#647786');
  }
  return canvas;
}

async function createSingleReceiptPdf(record) {
  if (!record || Array.isArray(record) || !record._id || !record.reference) {
    throw new Error('Open one purchase record before downloading its receipt PDF.');
  }
  return canvasesToPdf([await receiptCanvas(record)], 595.28, 841.89, 0.98);
}

export function RecordView({
  id,
  onBack,
  deleteAllowed,
  editAllowed = false,
  initialReceipt = false,
  receiptSize = 'a4',
  receiptOnly = false,
}) {
  const client = useQueryClient(),
    q = useQuery({ queryKey: ['record', id], queryFn: () => api('/records/' + id) }),
    r = q.data;
  const [receipt, setReceipt] = useState(initialReceipt),
    [size, setSize] = useState(receiptSize),
    [deleteOpen, setDeleteOpen] = useState(false),
    [deleteReason, setDeleteReason] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [image, setImage] = useState(null),
    [imageBusy, setImageBusy] = useState(false),
    [editOpen, setEditOpen] = useState(false),
    [editDraft, setEditDraft] = useState(null);
  const editPhotoInput = useRef(null);
  useEffect(() => {
    document.body.classList.toggle('receipt-open', receipt);
    document.body.dataset.receiptSize = size;
    document.documentElement.dataset.receiptSize = size;
    return () => {
      document.body.classList.remove('receipt-open');
      delete document.body.dataset.receiptSize;
      delete document.documentElement.dataset.receiptSize;
    };
  }, [receipt, size]);
  async function deleteRecord() {
    setBusy(true);
    setError('');
    try {
      await post('/records/' + id + '/delete', { reason: deleteReason });
      await Promise.all(
        ['record', 'records'].map((k) => client.invalidateQueries({ queryKey: [k] })),
      );
      setDeleteOpen(false);
      onBack();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function uploadEditPhotos(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length || !editDraft) return;
    const remaining = 8 - (editDraft.photoIds || []).length;
    if (files.length > remaining) {
      setError(`You can attach ${remaining} more photo(s). Maximum 8 photos.`);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const ids = [];
      for (const file of files) {
        if (file.size > 3 * 1024 * 1024) throw new Error('Each image must be 3 MB or smaller.');
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type))
          throw new Error('Use JPG, PNG or WebP images.');
        const result = await upload(file, 'photo', 'upload');
        ids.push(result.id);
      }
      setEditDraft((current) => current ? { ...current, photoIds: [...current.photoIds, ...ids] } : current);
    } catch (uploadError) {
      setError(uploadError.message || 'Could not upload the selected photos.');
    } finally {
      setBusy(false);
    }
  }


  async function saveEdit(event) {
    event.preventDefault();
    if (!editDraft) return;
    const checked = purchaseEditSchema.safeParse({
      ...editDraft,
      ratePaisa: Math.round(Number(editDraft.ratePaisa)),
      carat: editDraft.carat === '' || editDraft.carat == null ? null : Number(editDraft.carat),
      items: Array.isArray(editDraft.items)
        ? editDraft.items
        : String(editDraft.items || '').split(',').map((item) => item.trim()).filter(Boolean),
    });
    if (!checked.success) {
      setError(checked.error.issues[0]?.message || 'Please check the purchase details.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await patch('/records/' + id, checked.data);
      await Promise.all([
        client.invalidateQueries({ queryKey: ['record', id] }),
        client.invalidateQueries({ queryKey: ['records'] }),
      ]);
      setEditOpen(false);
      setEditDraft(null);
    } catch (editError) {
      setError(editError.message || 'Could not update this purchase.');
    } finally {
      setBusy(false);
    }
  }

  if (q.isPending)
    return (
      <div className="loading">
        <Spinner />
      </div>
    );
  if (q.isError) return <Notice error>{q.error.message}</Notice>;
  return (
    <>
      <div className="page-heading">
        <div className="button-row">
          <button className="icon-btn" aria-label={receiptOnly ? "Back to new entry" : "Back to dashboard"} onClick={onBack}>
            <ArrowLeft size={21} />
          </button>
          <h1>{r.reference}</h1>
        </div>
        <div className="button-row">
          {editAllowed && !r.voided && (
            <button className="btn secondary" onClick={() => {
              setError('');
              setEditDraft({
                weight: weightFromGrams(Number(r.grams || 0)),
                ratePaisa: r.ratePaisa,
                items: (r.items || []).join(', '),
                carat: r.carat ?? '',
                customer: {
                  name: r.customer?.name || '',
                  cnic: r.customer?.cnic || '',
                  phone: r.customer?.phone || '',
                  city: r.customer?.city || '',
                },
                remarks: r.remarks || '',
                photoIds: (r.photoIds || []).map(String),
              });
              setEditOpen(true);
            }}>
              <Pencil size={16} /> Edit entry
            </button>
          )}
          <button className="btn primary" onClick={() => setReceipt(true)}>
            <Printer size={17} /> Receipt
          </button>
        </div>
      </div>
      {!receiptOnly ? (
        <div className="record-layout">
          <section className="card detail-card">
            <div className="section-heading">
              <h2>Purchase details</h2>
              <Status r={r} />
            </div>
            <dl className="detail-list">
              {[
                ['Date', dateLabel(r.purchasedAt, true)],
                ...fields(r),
                ['Recorded by', `${r.createdByName || '—'}${r.createdByRole ? ` · ${r.createdByRole}` : ''}`],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            <div className="detail-total">
              <span>Total paid</span>
              <strong>{money(r.totalPaisa, 2)}</strong>
            </div>
            {r.voided && <Notice>Voided: {r.voidReason}</Notice>}
            {deleteAllowed && (
              <button className="text-btn danger-text" onClick={() => setDeleteOpen(true)}>
                <Trash2 size={15} />
                Delete purchase
              </button>
            )}
          </section>
          <section className="card detail-card">
            <h2>Photos & signature</h2>
            {evidence(r).length ? (
              <div className="evidence-gallery">
                {evidence(r).map((p) => (
                  <button key={p.id} onClick={() => setImage(p)}>
                    <AuthImage id={p.id} alt={p.label} />
                    <span>
                      {p.label}
                      <ExternalLink size={13} />
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="muted">No photos, signature or thumb image attached.</p>
            )}
          </section>
        </div>
      ) : (
        <section className="card detail-card cashier-receipt-note">
          <p className="muted">Receipt is ready. Print it or download a copy before starting the next entry.</p>
        </section>
      )}
      {receipt && (
        <Modal title="Purchase receipt" wide onClose={() => setReceipt(false)}>
          <div className="receipt-toolbar">
            <SelectControl
              ariaLabel="Receipt paper size"
              value={size}
              onChange={setSize}
              options={[
                { value: 'a4', label: 'A4' },
                { value: '80mm', label: '80 mm' },
                { value: '58mm', label: '58 mm' },
              ]}
            />
            <button className="btn secondary small" disabled={busy} onClick={async () => {
              setBusy(true);
              setError('');
              try {
                const pdf = await createSingleReceiptPdf(r);
                download(pdf, `bill-${r.reference}.pdf`);
              } catch (pdfError) {
                setError(pdfError.message || 'PDF generation failed. Please retry.');
              } finally {
                setBusy(false);
              }
            }}>
              {busy ? <Spinner /> : <FileDown size={15} />} Download PDF
            </button>
            <button
              className="btn primary small"
              onClick={async () => {
                const images = [...document.querySelectorAll('#print-receipt img[data-auth-media]')];
                await Promise.all(
                  images.map((img) =>
                    img.dataset.mediaState === 'error' || (img.complete && img.naturalWidth)
                      ? Promise.resolve()
                      : new Promise((resolve) => {
                          img.addEventListener('load', resolve, { once: true });
                          img.addEventListener('error', resolve, { once: true });
                        }),
                  ),
                );
                window.print();
              }}
            >
              <Printer size={15} />
              Print
            </button>
          </div>
          {error && <Notice error>{error}</Notice>}
          <div className="receipt-surround">
            <Receipt r={r} size={size} />
          </div>
          <style>{`@media print {
            @page {
              ${
                size === 'a4'
                  ? 'size: 80mm auto; margin: 0;'
                  : size === '58mm'
                    ? 'size: 58mm auto; margin: 0;'
                    : 'size: 80mm auto; margin: 0;'
              }
            }
          }`}</style>
        </Modal>
      )}
      {editOpen && editDraft && (
        <Modal title="Edit purchase" wide onClose={() => setEditOpen(false)}>
          <form className="modal-body edit-purchase-form" onSubmit={saveEdit}>
            <div className="settings-grid">
              <Field label="Weight · grams" required>
                <input type="number" min="0.001" max="100000" step="0.001" value={editDraft.weight.grams}
                  onChange={(e) => setEditDraft({ ...editDraft, weight: weightFromGrams(Number(e.target.value) || 0) })} />
              </Field>
              <Field label="Rate / tola · PKR" required>
                <input type="number" min="1" max="10000000" step="0.01" value={Number(editDraft.ratePaisa) / 100}
                  onChange={(e) => setEditDraft({ ...editDraft, ratePaisa: Math.round(Number(e.target.value) * 100) })} />
              </Field>
              <Field label="Carat">
                <input type="number" min="1" max="24" step="0.5" value={editDraft.carat} placeholder="24K"
                  onChange={(e) => setEditDraft({ ...editDraft, carat: e.target.value })} />
              </Field>
              <Field label="Item(s)">
                <input value={editDraft.items} onChange={(e) => setEditDraft({ ...editDraft, items: e.target.value })} placeholder="Ring, chain, ornaments" />
              </Field>
              <Field label="Seller name">
                <input value={editDraft.customer.name} onChange={(e) => setEditDraft({ ...editDraft, customer: { ...editDraft.customer, name: e.target.value } })} />
              </Field>
              <Field label="CNIC">
                <input value={editDraft.customer.cnic} maxLength={15} onChange={(e) => setEditDraft({ ...editDraft, customer: { ...editDraft.customer, cnic: e.target.value } })} />
              </Field>
              <Field label="Phone">
                <input value={editDraft.customer.phone} onChange={(e) => setEditDraft({ ...editDraft, customer: { ...editDraft.customer, phone: e.target.value } })} />
              </Field>
              <Field label="City">
                <input value={editDraft.customer.city} onChange={(e) => setEditDraft({ ...editDraft, customer: { ...editDraft.customer, city: e.target.value } })} />
              </Field>
            </div>
            <Field label="Remarks">
              <textarea rows={3} maxLength={1000} value={editDraft.remarks} onChange={(e) => setEditDraft({ ...editDraft, remarks: e.target.value })} />
            </Field>
            <section className="edit-evidence-editor">
              <div className="section-heading">
                <h3>Customer photos</h3>
                <small className="muted">You can add or remove customer photos. Thumb impression and seller signature stay unchanged.</small>
              </div>
              <Field label={`Customer photos (${editDraft.photoIds.length}/8)`}>
                <div className="edit-evidence-grid">
                  {editDraft.photoIds.map((mediaId, index) => (
                    <div className="edit-evidence-tile" key={mediaId}>
                      <AuthImage id={mediaId} alt={`Customer photo ${index + 1}`} />
                      <button type="button" className="edit-evidence-remove" aria-label={`Remove photo ${index + 1}`}
                        disabled={busy} onClick={() => setEditDraft((current) => ({ ...current, photoIds: current.photoIds.filter((id) => id !== mediaId) }))}>
                        <X size={14} />
                      </button>
                      <small>Photo {index + 1}</small>
                    </div>
                  ))}
                  {!editDraft.photoIds.length && <small className="muted">No customer photos attached.</small>}
                </div>
                <input ref={editPhotoInput} type="file" accept="image/jpeg,image/png,image/webp" multiple hidden onChange={uploadEditPhotos} />
                <button type="button" className="btn secondary small" disabled={busy || editDraft.photoIds.length >= 8}
                  onClick={() => editPhotoInput.current?.click()}>
                  <Upload size={14} /> Add photos
                </button>
              </Field>
            </section>
            {error && <Notice error>{error}</Notice>}
            <div className="button-row">
              <button type="button" className="btn secondary" onClick={() => setEditOpen(false)}>Cancel</button>
              <button className="btn primary" disabled={busy}>{busy ? <Spinner /> : <Save size={16} />} Save changes</button>
            </div>
          </form>
        </Modal>
      )}
      {deleteOpen && (
        <Modal title="Delete purchase" onClose={() => setDeleteOpen(false)}>
          <div className="modal-body">
            <p className="muted">
              This purchase will be removed from active records and dashboard totals.
              Its details and deletion reason will be retained in the audit history.
            </p>
            <Field label="Reason for deletion" required>
              <textarea
                rows={3}
                minLength={10}
                maxLength={500}
                value={deleteReason}
                onChange={(e) => setDeleteReason(e.target.value)}
                placeholder="Enter at least 10 characters"
              />
            </Field>
            {error && <Notice error>{error}</Notice>}
            <div className="button-row">
              <button className="btn secondary" onClick={() => setDeleteOpen(false)}>
                Cancel
              </button>
              <button
                className="btn danger"
                disabled={busy || deleteReason.trim().length < 10}
                onClick={deleteRecord}
              >
                <Trash2 size={15} />
                Delete purchase
              </button>
            </div>
          </div>
        </Modal>
      )}
      {image && (
        <Modal title={image.label} wide onClose={() => setImage(null)}>
          <div className="modal-body">
            <AuthImage className="original-image" id={image.id} alt={image.label} />
            <button
              type="button"
              className="btn secondary"
              disabled={imageBusy}
              onClick={async () => {
                const tab = window.open('about:blank', '_blank');
                setImageBusy(true);
                setError('');
                try {
                  const blob = await apiBlob(mediaUrl(image.id));
                  const url = URL.createObjectURL(blob);
                  if (tab) tab.location.href = url;
                  else {
                    const extension = blob.type.split('/')[1]?.split(';')[0] || 'img';
                    download(blob, `${r.reference}-${image.label}.${extension}`);
                  }
                  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
                } catch (openError) {
                  tab?.close();
                  setError(openError.message);
                } finally {
                  setImageBusy(false);
                }
              }}
            >
              {imageBusy ? <Spinner /> : <ExternalLink size={15} />}
              Open original image
            </button>
            {error && <Notice error>{error}</Notice>}
          </div>
        </Modal>
      )}
    </>
  );
}

import { Types } from 'mongoose';
import { Purchase, Settings, Media, Counter, Audit } from '../models/index.js';
import {
  entrySchema,
  purchaseEditSchema,
  calculate,
  normalizeName,
  namePrefixes,
  renderAffidavit,
  DEFAULT_AFFIDAVIT,
  can,
} from '../validators/domain.js';
import { isWithinDailyWindow } from '../utils/timeWindow.js';
import { HttpError, hash } from '../middlewares/security.js';
import { auditEvent, flushAudit, tryFlushAudit } from './audit.js';

export const visiblePurchase = { state: { $nin: ['pending', 'failed'] }, deleted: { $ne: true } };
export function publicPurchase(doc) {
  const value = doc?.toObject ? doc.toObject() : { ...doc };
  for (const key of [
    'state',
    'failure',
    'cleanupPending',
    'evidenceIds',
    'auditEvents',
    'auditPending',
    'requestHash',
  ])
    delete value[key];
  return value;
}
function assertSameRequest(doc, userId, requestHash) {
  if (String(doc.createdBy) !== String(userId) || doc.requestHash !== requestHash)
    throw new HttpError(409, 'Submission key was already used with different details');
}
async function nextReference() {
  let seq;
  try {
    seq = await Counter.findOneAndUpdate(
      { _id: 'purchase' },
      { $inc: { value: 1 } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } catch (e) {
    if (e.code !== 11000) throw e;
    seq = await Counter.findOneAndUpdate({ _id: 'purchase' }, { $inc: { value: 1 } }, { new: true });
  }
  return String(seq.value);
}

function pakistanTimeKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Karachi',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.hour}:${values.minute}`;
}

export async function releaseFailedAttachments(id) {
  if (!(await Purchase.exists({ _id: id, state: 'failed' }))) return;
  await Media.updateMany(
    { recordId: id },
    {
      $unset: { recordId: 1 },
      $set: { expiresAt: new Date(Date.now() + 86400000) },
    },
  );
  await Purchase.updateOne({ _id: id, state: 'failed' }, { $set: { cleanupPending: false } });
}

export async function finishPurchase(id) {
  let draft = await Purchase.findById(id);
  if (!draft) throw new HttpError(404, 'Record not found');
  if (draft.state === 'failed') {
    await releaseFailedAttachments(id);
    const error = new HttpError(
      400,
      draft.failure || 'This save failed. Retry to upload the evidence again.',
    );
    error.resetSubmission = true;
    throw error;
  }
  if (draft.state !== 'pending') {
    await tryFlushAudit(Purchase, id);
    return draft;
  }
  try {
    // Each claim is atomic. Expiry cleanup only deletes unclaimed uploads.
    // Claims belong to a durable draft, so interrupted saves can resume.
    for (const mediaId of [...draft.evidenceIds].sort((a, b) =>
      String(a).localeCompare(String(b)),
    )) {
      const kind =
        String(mediaId) === String(draft.signatureId)
          ? 'signature'
          : String(mediaId) === String(draft.thumbId)
            ? 'thumb'
            : 'photo';
      const file = await Media.findOneAndUpdate(
        {
          _id: mediaId,
          createdBy: draft.createdBy,
          kind,
          ...(kind === 'thumb' ? { source: draft.thumbSource } : {}),
          $or: [{ recordId: id }, { recordId: { $exists: false }, expiresAt: { $gt: new Date() } }],
        },
        { $set: { recordId: id, expiresAt: new Date(Date.now() + 86400000) } },
        { new: true },
      );
      if (!file)
        throw new HttpError(
          400,
          'An attachment is unavailable, expired or already used. Start a new entry and upload it again.',
        );
    }
    // Only this single atomic document update makes the bill visible.
    const committed = await Purchase.findOneAndUpdate(
      { _id: id, state: 'pending' },
      {
        $set: { state: 'committed', auditPending: true },
      },
      { new: true },
    );
    draft = committed || (await Purchase.findById(id));
    if (draft.state !== 'committed')
      throw new HttpError(409, 'This save could not be completed. Start a new entry.');
    try {
      await Media.updateMany({ recordId: id }, { $unset: { expiresAt: 1 } });
    } catch {
      console.error(
        'Evidence retention metadata pending; committed purchase remains authoritative.',
      );
    }
    await tryFlushAudit(Purchase, id);
    return draft;
  } catch (error) {
    // Network failures leave the draft recoverable; they never release evidence
    // that may already belong to a committed purchase.
    if (error instanceof HttpError || error.code === 11000) {
      const failed = await Purchase.findOneAndUpdate(
        { _id: id, state: 'pending' },
        {
          $set: {
            state: 'failed',
            failure:
              'An attachment could not be reserved. Start a new entry and upload the evidence again.',
            cleanupPending: true,
          },
        },
        { new: true },
      );
      if (failed) {
        await releaseFailedAttachments(id);
        error.resetSubmission = true;
      } else {
        const saved = await Purchase.findById(id);
        if (saved?.state === 'committed') return saved;
        if (saved?.state === 'failed') {
          await releaseFailedAttachments(id);
          error.resetSubmission = true;
        }
      }
      if (error.code === 11000) {
        const conflict = new HttpError(
          409,
          'An attachment is already used. Retry to upload it again.',
        );
        conflict.resetSubmission = error.resetSubmission;
        throw conflict;
      }
    }
    throw error;
  }
}

export async function savePurchase(input, req) {
  const d = entrySchema.parse(input),
    requestHash = hash(JSON.stringify(d));
  let draft = await Purchase.findOne({ idempotencyKey: d.idempotencyKey });
  if (draft) {
    assertSameRequest(draft, req.user._id, requestHash);
    return { record: publicPurchase(await finishPurchase(draft._id)), created: false };
  }
  const settings = await Settings.findById('shop').lean();
  if (!settings) throw new HttpError(503, 'Finish shop setup');
  const currentPakistanTime = pakistanTimeKey();
  // Keep the old one-time cut-off active until an administrator saves the new range.
  const blockStartTime = settings.entryBlockStartTime || settings.entryCloseTime || null;
  const blockEndTime = settings.entryBlockEndTime || (settings.entryCloseTime ? '00:00' : null);
  if (isWithinDailyWindow(currentPakistanTime, blockStartTime, blockEndTime)) {
    throw new HttpError(
      423,
      `New entries are paused daily from ${blockStartTime} to ${blockEndTime} Pakistan time. They reopen at ${blockEndTime}.`,
    );
  }
  if (!can(req.user.role, 'rate') && d.ratePaisa !== settings.ratePaisa)
    throw new HttpError(409, 'The shop rate changed. Refresh the rate before saving.');
  const ids = [
    ...d.photoIds,
    ...(d.signatureId ? [d.signatureId] : []),
    ...(d.thumbId ? [d.thumbId] : []),
  ];
  if (new Set(ids).size !== ids.length)
    throw new HttpError(400, 'Evidence attachments must be unique');
  const sums = calculate(d.weight, d.ratePaisa, d.carat ?? 24),
    purchasedAt = new Date(),
    id = new Types.ObjectId();
  const reference = await nextReference();
  const document = {
    ...d,
    ...sums,
    _id: id,
    state: 'pending',
    evidenceIds: ids,
    purchasedAt,
    reference,
    requestHash,
    customer: {
      ...d.customer,
      nameNormalized: normalizeName(d.customer.name),
      namePrefixes: namePrefixes(d.customer.name),
    },
    remarks: d.remarks,
    evidenceStatus: d.signatureId || d.thumbId ? 'complete' : 'incomplete',
    declarationText: renderAffidavit(settings.affidavitTemplate || DEFAULT_AFFIDAVIT, {
      name: d.customer.name || 'the seller',
      cnic: d.customer.cnic ? d.customer.cnic.replace(/^(\d{5})(\d{7})(\d)$/, '$1-$2-$3') : 'not provided',
      phone: d.customer.phone,
      weight: `${sums.grams.toFixed(3)} g`,
      tola: sums.tola.toFixed(4),
      date: purchasedAt.toLocaleString('en-GB', { timeZone: 'Asia/Karachi' }),
      shop: settings.shopName,
      rate: `Rs ${(sums.caratRatePaisa / 100).toLocaleString('en-PK')}`,
      amount: `Rs ${(sums.totalPaisa / 100).toLocaleString('en-PK')}`,
    }).replace(/\s*\(\s*[\d.]+\s+tola\s*\)/gi, ''),
    shopSnapshot: { name: settings.shopName, address: settings.address, phone: settings.phone },
    createdBy: req.user._id,
    createdByName: req.user.name,
    createdByRole: req.user.role,
    auditEvents: [auditEvent(req, 'record.created', reference, id, `purchase:${id}:created`)],
  };
  let created = true;
  try {
    draft = await Purchase.create(document);
  } catch (error) {
    if (error.code !== 11000) throw error;
    draft = await Purchase.findOne({ idempotencyKey: d.idempotencyKey });
    if (!draft) throw error;
    assertSameRequest(draft, req.user._id, requestHash);
    created = false;
  }
  return { record: publicPurchase(await finishPurchase(draft._id)), created };
}

export async function updatePurchase(id, input, req) {
  const d = purchaseEditSchema.parse(input);
  const existing = await Purchase.findOne({ _id: id, ...visiblePurchase, voided: false });
  if (!existing) throw new HttpError(404, 'Purchase not found or cannot be edited');

  const settings = await Settings.findById('shop').lean();
  if (!settings) throw new HttpError(503, 'Shop settings are unavailable');
  if (!can(req.user.role, 'rate') && d.ratePaisa !== existing.ratePaisa)
    throw new HttpError(403, 'Your role cannot change the purchase rate');

  const nextPhotoIds = (d.photoIds ?? (existing.photoIds || []).map(String)).map(String);
  const nextSignatureId =
    d.signatureId !== undefined
      ? d.signatureId
      : existing.signatureId
        ? String(existing.signatureId)
        : null;
  const nextThumbId =
    d.thumbId !== undefined
      ? d.thumbId
      : existing.thumbId
        ? String(existing.thumbId)
        : null;
  const nextThumbSource = nextThumbId
    ? d.thumbSource !== undefined
      ? d.thumbSource
      : existing.thumbSource || null
    : null;

  if (nextThumbId && !nextThumbSource)
    throw new HttpError(400, 'Select the thumb image source');
  const nextEvidenceIds = [
    ...nextPhotoIds,
    ...(nextSignatureId ? [String(nextSignatureId)] : []),
    ...(nextThumbId ? [String(nextThumbId)] : []),
  ];
  if (new Set(nextEvidenceIds).size !== nextEvidenceIds.length)
    throw new HttpError(400, 'The same image cannot be attached more than once');

  const oldEvidenceIds = [
    ...(existing.photoIds || []).map(String),
    ...(existing.signatureId ? [String(existing.signatureId)] : []),
    ...(existing.thumbId ? [String(existing.thumbId)] : []),
  ];
  const oldSet = new Set(oldEvidenceIds);
  const nextSet = new Set(nextEvidenceIds);
  const newMedia = [
    ...nextPhotoIds.filter((mediaId) => !oldSet.has(mediaId)).map((mediaId) => ({ id: mediaId, kind: 'photo' })),
    ...(nextSignatureId && !oldSet.has(String(nextSignatureId))
      ? [{ id: String(nextSignatureId), kind: 'signature' }]
      : []),
    ...(nextThumbId && !oldSet.has(String(nextThumbId))
      ? [{ id: String(nextThumbId), kind: 'thumb', source: nextThumbSource }]
      : []),
  ];
  const claimedIds = [];
  let purchaseUpdated = false;

  try {
    for (const item of newMedia) {
      const claimed = await Media.findOneAndUpdate(
        {
          _id: item.id,
          createdBy: req.user._id,
          kind: item.kind,
          ...(item.source ? { source: item.source } : {}),
          recordId: { $exists: false },
          expiresAt: { $gt: new Date() },
        },
        { $set: { recordId: existing._id }, $unset: { expiresAt: 1 } },
        { new: true },
      );
      if (!claimed)
        throw new HttpError(
          400,
          'One of the new images is unavailable or already attached. Upload it again and retry.',
        );
      claimedIds.push(String(claimed._id));
    }

    const sums = calculate(d.weight, d.ratePaisa, d.carat ?? 24);
    const customer = {
      ...d.customer,
      nameNormalized: normalizeName(d.customer.name),
      namePrefixes: namePrefixes(d.customer.name),
    };
    const declarationText = renderAffidavit(settings.affidavitTemplate || DEFAULT_AFFIDAVIT, {
      name: d.customer.name || 'the seller',
      cnic: d.customer.cnic
        ? d.customer.cnic.replace(/^(\d{5})(\d{7})(\d)$/, '$1-$2-$3')
        : 'not provided',
      phone: d.customer.phone,
      weight: `${sums.grams.toFixed(3)} g`,
      tola: sums.tola.toFixed(4),
      date: existing.purchasedAt.toLocaleString('en-GB', { timeZone: 'Asia/Karachi' }),
      shop: settings.shopName,
      rate: `Rs ${(sums.caratRatePaisa / 100).toLocaleString('en-PK')}`,
      amount: `Rs ${(sums.totalPaisa / 100).toLocaleString('en-PK')}`,
    }).replace(/\s*\(\s*[\d.]+\s+tola\s*\)/gi, '');

    const event = auditEvent(
      req,
      'record.updated',
      `Updated ${existing.reference}`,
      existing._id,
      `purchase:${existing._id}:updated:${req.requestId}`,
    );
    const updated = await Purchase.findOneAndUpdate(
      { _id: existing._id, ...visiblePurchase, voided: false },
      {
        $set: {
          weight: d.weight,
          ...sums,
          ratePaisa: d.ratePaisa,
          items: d.items,
          carat: d.carat,
          customer,
          remarks: d.remarks,
          declarationText,
          photoIds: nextPhotoIds,
          signatureId: nextSignatureId,
          thumbId: nextThumbId,
          thumbSource: nextThumbSource,
          evidenceIds: nextEvidenceIds,
          evidenceStatus: nextSignatureId || nextThumbId ? 'complete' : 'incomplete',
          auditPending: true,
        },
        $push: { auditEvents: event },
      },
      { new: true, runValidators: true },
    );
    if (!updated)
      throw new HttpError(409, 'Purchase changed while you were editing it. Reload and try again.');
    purchaseUpdated = true;

    const removedIds = oldEvidenceIds.filter((mediaId) => !nextSet.has(mediaId));
    if (removedIds.length) {
      await Media.updateMany(
        { _id: { $in: removedIds }, recordId: existing._id },
        {
          $unset: { recordId: 1 },
          $set: { expiresAt: new Date(Date.now() + 86400000) },
        },
      ).catch((releaseError) => {
        console.error('Removed purchase evidence will be released by a later cleanup.', releaseError);
      });
    }
    await tryFlushAudit(Purchase, existing._id);
    return publicPurchase(updated);
  } catch (error) {
    if (!purchaseUpdated && claimedIds.length) {
      await Media.updateMany(
        { _id: { $in: claimedIds }, recordId: existing._id },
        {
          $unset: { recordId: 1 },
          $set: { expiresAt: new Date(Date.now() + 86400000) },
        },
      ).catch(() => {});
    }
    throw error;
  }
}

export async function voidPurchase(id, reason, req) {
  const event = auditEvent(req, 'record.voided', reason, id, `purchase:${id}:voided`);
  const record = await Purchase.findOneAndUpdate(
    { _id: id, ...visiblePurchase, voided: false },
    {
      $set: {
        voided: true,
        voidReason: reason,
        voidedAt: new Date(),
        voidedBy: req.user._id,
        auditPending: true,
      },
      $push: { auditEvents: event },
    },
    { new: true },
  );
  if (!record) throw new HttpError(409, 'Record is missing or already voided');
  await tryFlushAudit(Purchase, id);
  return publicPurchase(record);
}

export async function deletePurchase(id, reason, req) {
  const event = auditEvent(
    req,
    'record.deleted',
    reason,
    id,
    `purchase:${id}:deleted:${req.requestId || new Date().toISOString()}`,
  );
  const record = await Purchase.findOneAndUpdate(
    { _id: id, ...visiblePurchase, deleted: { $ne: true } },
    {
      $set: {
        deleted: true,
        deleteReason: reason,
        deletedAt: new Date(),
        deletedBy: req.user._id,
        auditPending: true,
      },
      $push: { auditEvents: event },
    },
    { new: true },
  );
  if (!record) throw new HttpError(409, 'Purchase is missing or has already been deleted');
  await tryFlushAudit(Purchase, id);
  return publicPurchase(record);
}

export async function restorePurchase(id, req) {
  const event = auditEvent(
    req,
    'record.restored',
    'Restored purchase to active records',
    id,
    `purchase:${id}:restored:${req.requestId || new Date().toISOString()}`,
  );
  const record = await Purchase.findOneAndUpdate(
    { _id: id, state: { $nin: ['pending', 'failed'] }, deleted: true },
    {
      $set: { deleted: false, auditPending: true },
      $unset: { deleteReason: 1, deletedAt: 1, deletedBy: 1 },
      $push: { auditEvents: event },
    },
    { new: true, runValidators: true },
  );
  if (!record) throw new HttpError(409, 'Purchase is not in Trash or has already been restored');
  await tryFlushAudit(Purchase, id);
  return publicPurchase(record);
}

export async function permanentlyDeletePurchase(id, req) {
  const existing = await Purchase.findOne({
    _id: id,
    state: { $nin: ['pending', 'failed'] },
    deleted: true,
  }).lean();
  if (!existing) throw new HttpError(409, 'Purchase is not in Trash or has already been removed');

  // Flush the purchase's embedded audit trail before deleting its source document.
  if (existing.auditPending) await flushAudit(Purchase, id);

  const auditRow = await Audit.create({
    actorId: req.user?._id,
    actorName: req.user?.name,
    action: 'record.permanent_delete_pending',
    detail: `Permanent deletion requested for ${existing.reference}`,
    recordId: id,
    requestId: req.requestId,
  });

  let removed;
  try {
    removed = await Purchase.findOneAndDelete({
      _id: id,
      state: 'committed',
      deleted: true,
    }).lean();
  } catch (error) {
    await Audit.updateOne(
      { _id: auditRow._id },
      { $set: { action: 'record.permanent_delete_failed', detail: `Could not permanently delete ${existing.reference}` } },
    ).catch(() => {});
    throw error;
  }
  if (!removed) {
    await Audit.updateOne(
      { _id: auditRow._id },
      { $set: { action: 'record.permanent_delete_cancelled', detail: `Purchase ${existing.reference} changed before deletion` } },
    ).catch(() => {});
    throw new HttpError(409, 'Purchase changed before permanent deletion');
  }

  await Audit.updateOne(
    { _id: auditRow._id },
    {
      $set: {
        action: 'record.permanently_deleted',
        detail: `Permanently deleted ${existing.reference}. Previous deletion reason: ${existing.deleteReason || 'not recorded'}`,
      },
    },
  ).catch((error) => {
    console.error('Permanent deletion audit status update is pending.', error?.name || 'Error');
  });

  return {
    id: String(existing._id),
    reference: existing.reference,
    customerName: existing.customer?.name || '',
  };
}

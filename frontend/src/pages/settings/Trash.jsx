import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RotateCcw, Trash2, RefreshCw, ShieldAlert } from 'lucide-react';
import { api, post, money, dateLabel, REVIEW_ONLY } from '../../lib/api';
import { Empty, Field, Modal, Notice, Spinner } from '../../components/ui';

export function TrashPage() {
  const client = useQueryClient();
  const trash = useQuery({
    queryKey: ['trash'],
    queryFn: () => api('/records/trash'),
    enabled: !REVIEW_ONLY,
  });
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [permanentTarget, setPermanentTarget] = useState(null);
  const [confirmation, setConfirmation] = useState('');

  async function refreshLists() {
    await Promise.all(
      ['trash', 'records', 'dashboard', 'audit', 'record'].map((key) =>
        client.invalidateQueries({ queryKey: [key] }),
      ),
    );
  }

  async function restore(record) {
    setBusyId(String(record._id));
    setError('');
    setMessage('');
    try {
      await post(`/records/${record._id}/restore`, {});
      await refreshLists();
      setMessage(`${record.reference} restored to active records.`);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyId('');
    }
  }

  async function permanentlyDelete() {
    if (!permanentTarget || confirmation !== 'DELETE') return;
    const record = permanentTarget;
    setBusyId(String(record._id));
    setError('');
    setMessage('');
    try {
      const result = await post(`/records/${record._id}/permanent-delete`, {
        confirmation: 'DELETE',
      });
      await refreshLists();
      setPermanentTarget(null);
      setConfirmation('');
      setMessage(
        result.evidenceCleanupPending
          ? `${record.reference} was deleted, but some attached image files could not be removed. Check the server logs.`
          : `${record.reference} and its attached images were permanently deleted.`,
      );
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyId('');
    }
  }

  const items = trash.data?.items || [];
  return (
    <section className="card settings-card trash-page">
      <div className="section-heading trash-heading">
        <div>
          <h2>Trash</h2>
          <p className="muted">Deleted purchases stay here until restored or permanently deleted.</p>
        </div>
        <button
          type="button"
          className="btn secondary small"
          disabled={trash.isFetching || REVIEW_ONLY}
          onClick={() => trash.refetch()}
        >
          {trash.isFetching ? <Spinner /> : <RefreshCw size={15} />}
          Refresh
        </button>
      </div>

      {error && <Notice error>{error}</Notice>}
      {message && <Notice>{message}</Notice>}
      {trash.isError && <Notice error>{trash.error.message}</Notice>}
      {REVIEW_ONLY ? (
        <Empty title="API not connected" text="Connect the backend to view deleted purchases." />
      ) : trash.isLoading ? (
        <div className="loading"><Spinner /></div>
      ) : items.length ? (
        <>
          <div className="trash-count">{trash.data.count} deleted purchase(s)</div>
          <div className="trash-list">
            {items.map((record) => (
              <article className="trash-item" key={record._id}>
                <div className="trash-item-main">
                  <div className="trash-item-title">
                    <strong>{record.reference} · {record.customer?.name || 'Unknown seller'}</strong>
                    <strong className="trash-amount">{money(record.totalPaisa, 2)}</strong>
                  </div>
                  <div className="trash-item-meta">
                    <span>{Number(record.grams || 0).toFixed(3)} g</span>
                    <span>Purchased: {dateLabel(record.purchasedAt, true)}</span>
                    <span>Deleted: {record.deletedAt ? dateLabel(record.deletedAt, true) : '—'}</span>
                  </div>
                  <div className="trash-item-by">
                    Deleted by <b>{record.deletedBy?.name || 'Unknown user'}</b>
                    {record.deletedBy?.role ? ` (${record.deletedBy.role})` : ''}
                    {record.createdByName ? ` · Entered by ${record.createdByName}` : ''}
                  </div>
                  {record.deleteReason && (
                    <div className="trash-reason">
                      <span>Reason:</span> {record.deleteReason}
                    </div>
                  )}
                </div>
                <div className="trash-item-actions">
                  <button
                    type="button"
                    className="btn secondary small"
                    disabled={busyId === String(record._id)}
                    onClick={() => restore(record)}
                  >
                    {busyId === String(record._id) ? <Spinner /> : <RotateCcw size={15} />}
                    Restore
                  </button>
                  <button
                    type="button"
                    className="btn danger small"
                    disabled={busyId === String(record._id)}
                    onClick={() => {
                      setPermanentTarget(record);
                      setConfirmation('');
                      setError('');
                    }}
                  >
                    <Trash2 size={15} />
                    Delete permanently
                  </button>
                </div>
              </article>
            ))}
          </div>
          {trash.data.truncated && (
            <Notice>Showing the 500 most recently deleted purchases. Older deleted purchases are retained in the database.</Notice>
          )}
        </>
      ) : (
        <Empty title="Trash is empty" text="Purchases you delete will appear here." />
      )}

      {permanentTarget && (
        <Modal
          title="Permanently delete purchase?"
          subtitle={permanentTarget.reference}
          onClose={() => {
            if (!busyId) {
              setPermanentTarget(null);
              setConfirmation('');
            }
          }}
        >
          <div className="modal-body trash-confirm">
            <div className="trash-warning">
              <ShieldAlert size={20} />
              <span>
                This permanently deletes the purchase and its attached photos, thumb impression and signature.
                This action cannot be undone.
              </span>
            </div>
            <p>
              Type <b>DELETE</b> to confirm permanent deletion of {permanentTarget.reference}.
            </p>
            <Field label="Confirmation text">
              <input
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                placeholder="Type DELETE"
                autoComplete="off"
              />
            </Field>
            <div className="button-row">
              <button
                type="button"
                className="btn secondary"
                disabled={!!busyId}
                onClick={() => {
                  setPermanentTarget(null);
                  setConfirmation('');
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn danger"
                disabled={!!busyId || confirmation !== 'DELETE'}
                onClick={permanentlyDelete}
              >
                {busyId ? <Spinner /> : <Trash2 size={15} />}
                Delete permanently
              </button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

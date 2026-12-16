/**
 * Multi-select bulk delete / edit for admin tables.
 *
 * createBulkTable() wraps createSortableTable() with a row checkbox column,
 * a header "select all rows shown" checkbox, and a toolbar that appears once
 * at least one row is selected. Both actions go through POST /api/admin/bulk,
 * which runs every row through the same guarded service method as the
 * single-row action and reports per-row failures.
 */
import { apiRequest } from './api.js';
import {
  el, clear, createSortableTable, openFormModal, closeDialog, showToast, announcePolite
} from './dom.js';

const MAX_LISTED = 8;

/**
 * @param {object} opts  createSortableTable() options plus `bulk`:
 *   resource     backend bulk resource key (e.g. 'farms')
 *   noun         [singular, plural] (e.g. ['farm', 'farms'])
 *   keyOf        record -> { id, farmId?, gatewayId? }
 *   labelOf      record -> short display label (defaults to the id)
 *   editFields   [{ key, label, options: [[value, text], ...] } | { key, label, text: true }]
 *   deleteVerb   button text for the destructive action (default 'Delete')
 *   deletedVerb  past tense used in the result toast (default 'Deleted')
 *   deleteNote   extra warning shown in the delete confirmation
 *   onDone       called after any bulk change so the section can reload
 */
export function createBulkTable({ bulk, ...tableOpts }) {
  const {
    resource,
    noun = ['record', 'records'],
    keyOf = (r) => ({ id: r.id }),
    labelOf = null,
    editFields = [],
    deleteVerb = 'Delete',
    deletedVerb = 'Deleted',
    deleteNote = '',
    onDone = () => {}
  } = bulk;

  const countEl = el('span', { className: 'bulk-count', 'aria-live': 'polite' });
  const editBtn = editFields.length
    ? el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => openEdit() }, 'Edit selected')
    : null;
  const deleteBtn = el('button', { type: 'button', className: 'btn btn-danger btn-sm', onClick: () => openDelete() }, `${deleteVerb} selected`);
  const clearBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm', onClick: () => tableObj.clearSelection() }, 'Clear');

  const bar = el('div', {
    className: 'bulk-bar',
    role: 'toolbar',
    'aria-label': `Bulk actions for ${tableOpts.caption}`,
    hidden: true
  }, countEl, el('div', { className: 'bulk-bar-actions' }, editBtn, deleteBtn, clearBtn));

  const tableObj = createSortableTable({
    ...tableOpts,
    selectable: true,
    onSelectionChange: (records) => {
      bar.hidden = records.length === 0;
      countEl.textContent = `${records.length} ${records.length === 1 ? noun[0] : noun[1]} selected`;
    }
  });

  const wrapper = el('div', { className: 'bulk-table' }, bar, tableObj.region);

  const labelFor = (r) => {
    const label = labelOf ? labelOf(r) : null;
    return String(label || keyOf(r).id || '—');
  };

  function summaryList(records) {
    const shown = records.slice(0, MAX_LISTED);
    return el('ul', { className: 'bulk-list' },
      shown.map(r => el('li', { className: 'mono' }, labelFor(r))),
      records.length > shown.length ? el('li', { className: 'mono-meta' }, `and ${records.length - shown.length} more`) : null
    );
  }

  async function runBulk({ action, patch, records, submitBtn, errBox, doneVerb }) {
    submitBtn.disabled = true;
    errBox.hidden = true;
    try {
      const res = await apiRequest('/api/admin/bulk', {
        method: 'POST',
        body: { resource, action, items: records.map(keyOf), patch: patch || undefined },
        timeoutMs: 120000
      });
      const okCount = (res.succeeded || []).length;
      const failed = res.failed || [];
      const what = okCount === 1 ? noun[0] : noun[1];
      if (okCount > 0) onDone();
      if (failed.length === 0) {
        closeDialog('formModalDialog');
        showToast(`${doneVerb} ${okCount} ${what}`, action === 'delete' ? 'warn' : 'ok');
        announcePolite(`${doneVerb} ${okCount} ${what}`);
        return;
      }
      // Partial failure: keep the dialog open and say exactly which rows failed.
      clear(errBox);
      errBox.append(
        el('p', null, `${doneVerb} ${okCount} of ${records.length}. ${failed.length} could not be changed:`),
        el('ul', { className: 'bulk-list' }, failed.slice(0, MAX_LISTED).map(f => el('li', null, el('span', { className: 'mono' }, f.id), `: ${f.error}`)))
      );
      errBox.hidden = false;
      if (okCount > 0) submitBtn.hidden = true;
    } catch (err) {
      clear(errBox);
      errBox.append(err.message);
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  }

  function openDelete() {
    const records = tableObj.getSelected();
    if (!records.length) return;
    const what = records.length === 1 ? noun[0] : noun[1];
    const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
    const submitBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      onClick: () => runBulk({ action: 'delete', records, submitBtn, errBox, doneVerb: deletedVerb })
    }, `${deleteVerb} ${records.length} ${what}`);

    const node = el('div', { className: 'stack-form' },
      el('p', null, `${deleteVerb} these ${records.length} ${what}? This cannot be undone.`),
      deleteNote ? el('p', { className: 'mono-meta' }, deleteNote) : null,
      summaryList(records),
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', autofocus: true, onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
        submitBtn
      )
    );
    openFormModal({ title: `${deleteVerb} ${records.length} ${what}`, bodyNode: node });
  }

  function openEdit() {
    const records = tableObj.getSelected();
    if (!records.length) return;
    const what = records.length === 1 ? noun[0] : noun[1];
    const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });

    const inputs = editFields.map((f) => {
      const id = `bulk-${resource}-${f.key}`;
      const input = f.text
        ? el('input', { type: 'text', id, maxlength: '200', placeholder: 'Leave blank to keep current values' })
        : el('select', { id },
          el('option', { value: '' }, 'Keep current values'),
          f.options.map(([, text], i) => el('option', { value: String(i) }, text))
        );
      return { f, input, node: el('div', { className: 'field' }, el('label', { for: id }, f.label), input) };
    });

    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary'
    }, `Apply to ${records.length} ${what}`);

    const form = el('form', {
      className: 'stack-form',
      onSubmit: (e) => {
        e.preventDefault();
        const patch = {};
        for (const { f, input } of inputs) {
          if (input.value === '') continue;
          patch[f.key] = f.text ? input.value.trim() : f.options[Number(input.value)][0];
        }
        if (Object.keys(patch).length === 0) {
          clear(errBox);
          errBox.append('Choose at least one field to change.');
          errBox.hidden = false;
          return;
        }
        runBulk({ action: 'update', patch, records, submitBtn, errBox, doneVerb: 'Updated' });
      }
    },
      el('p', null, `Changes apply to all ${records.length} selected ${what}. Fields left on "Keep current values" are not touched.`),
      summaryList(records),
      inputs.map(i => i.node),
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
        submitBtn
      )
    );
    openFormModal({ title: `Edit ${records.length} ${what}`, bodyNode: form });
  }

  return { ...tableObj, region: wrapper };
}

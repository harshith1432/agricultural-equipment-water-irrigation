/**
 * Section 2: Identity & RBAC
 */
import { createBulkTable } from '../bulkActions.js';
import { apiRequest } from '../api.js';
import {
  el, clear, fmtInt, fmtDate, fmtRelativeAge,
  statusBadge, openFormModal, closeDialog,
  openDrawer, showToast, errorBox, emptyBox, renderPaginationBar, skeletonLines
} from '../dom.js';
import { state, refreshFarmsCache, triggerSectionRefresh } from '../state.js';

const ROLES = ['superadmin', 'farm_owner', 'agronomist', 'field_operator'];

const filterState = {
  search: '',
  role: '',
  status: '',
  farmId: null,
  lastGlobalScope: '',
  page: 0,
  limit: 10
};

export async function renderIdentitySection(container) {
  clear(container);
  await refreshFarmsCache();

  if (filterState.farmId === null || filterState.lastGlobalScope !== state.scopeFarmId) {
    filterState.farmId = state.scopeFarmId || '';
    filterState.lastGlobalScope = state.scopeFarmId || '';
  }

  const summaryHost = el('div', { className: 'stat-summary-row', role: 'status', 'aria-label': 'Loading user directory' }, skeletonLines(1));
  const tableMount = el('div');
  const footerMount = el('div', { className: 'table-footer' });

  const searchInput = el('input', {
    type: 'search',
    placeholder: 'Search name or email',
    value: filterState.search,
    'aria-label': 'Search users by name or email'
  });
  const roleSelect = el('select', { 'aria-label': 'Filter by role' },
    el('option', { value: '' }, 'All roles'),
    ROLES.map(r => el('option', { value: r, selected: filterState.role === r }, r))
  );
  const statusSelect = el('select', { 'aria-label': 'Filter by status' },
    el('option', { value: '' }, 'All statuses'),
    el('option', { value: 'active', selected: filterState.status === 'active' }, 'Active'),
    el('option', { value: 'suspended', selected: filterState.status === 'suspended' }, 'Suspended')
  );
  const farmSelect = el('select', { 'aria-label': 'Filter by farm scope' },
    el('option', { value: '' }, 'All farms'),
    state.farms.map(f => el('option', { value: f.id, selected: filterState.farmId === f.id }, `${f.name} (${f.id})`))
  );

  const filterBar = el('div', { className: 'filter-bar' },
    el('search', null, searchInput),
    roleSelect,
    statusSelect,
    farmSelect,
    el('button', {
      type: 'button',
      className: 'btn btn-primary btn-sm',
      onClick: () => openProvisionUserModal(() => reload(true))
    }, '+ Provision user')
  );

  const panel = el('div', { className: 'panel' },
    summaryHost,
    filterBar,
    tableMount,
    footerMount
  );
  container.appendChild(panel);

  const tableObj = createBulkTable({
    bulk: {
      resource: 'users',
      noun: ['user', 'users'],
      keyOf: (u) => ({ id: u.uid || u.id }),
      labelOf: (u) => u.email || u.name || u.uid || u.id,
      editFields: [
        { key: 'role', label: 'Role', options: [['superadmin', 'superadmin'], ['farm_owner', 'farm_owner'], ['agronomist', 'agronomist'], ['field_operator', 'field_operator']] },
        { key: 'status', label: 'Status', options: [['active', 'active'], ['suspended', 'suspended']] }
      ],
      deleteNote: 'Your own account and the last active superadmin are always skipped.',
      onDone: () => reload(false)
    },
    caption: 'Enterprise users and RBAC assignments',
    columns: [
      { label: 'Name', type: 'text' },
      { label: 'Email', type: 'text' },
      { label: 'Role', type: 'text' },
      { label: 'Status', type: 'text' },
      { label: 'Assigned farms', type: 'text' },
      { label: 'Last active', type: 'date' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: 'No users match the current filters',
    emptyDesc: 'Provision a new enterprise user or clear the active search/role filters.'
  });
  tableMount.appendChild(tableObj.region);

  let searchTimer = null;

  async function reload(reset = true) {
    if (reset) {
      filterState.page = 0;
    }
    try {
      const effectiveFarm = farmSelect.value;
      const offset = filterState.page * filterState.limit;
      const res = await apiRequest('/api/admin/users', {
        query: {
          search: filterState.search,
          role: filterState.role,
          status: filterState.status,
          farmId: effectiveFarm,
          limit: filterState.limit,
          offset
        }
      });

      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }

      const items = res.users || [];

      // Update summary strip
      clear(summaryHost);
      const roles = res.rolesBreakdown || {};
      const statuses = res.statusBreakdown || {};
      summaryHost.appendChild(el('span', { className: 'stat-summary-item' }, 'Total: ', el('strong', null, fmtInt(res.total))));
      for (const [rk, rv] of Object.entries(roles)) {
        summaryHost.appendChild(el('span', { className: 'stat-summary-item' }, `${rk}: `, el('strong', null, fmtInt(rv))));
      }
      for (const [sk, sv] of Object.entries(statuses)) {
        summaryHost.appendChild(el('span', { className: 'stat-summary-item' }, `${sk}: `, el('strong', null, fmtInt(sv))));
      }

      const rowNodes = items.map((u) => {
        const farmsList = (u.assignedFarms || []).join(', ') || '—';
        const lastMs = u.lastActiveAt ? new Date(u.lastActiveAt).getTime() : 0;
        return el('tr', null,
          el('th', { scope: 'row' },
            el('div', null, u.name || '—'),
            u.title ? el('div', { className: 'mono-meta' }, u.title) : null
          ),
          el('td', { className: 'mono' }, u.email || '—'),
          el('td', null, el('span', { className: 'badge-quiet' }, u.role || 'unknown')),
          el('td', null, statusBadge(u.status || 'active')),
          el('td', { className: 'mono' }, el('span', { className: 'cell-truncate', title: farmsList }, farmsList)),
          el('td', { className: 'mono', dataset: { value: String(lastMs) } }, fmtRelativeAge(u.lastActiveAt)),
          el('td', null,
            el('div', { className: 'cell-actions' },
              el('button', {
                type: 'button',
                className: 'btn btn-outline btn-xs',
                onClick: () => openUserInspector(u, () => reload(false))
              }, 'Inspect')
            )
          )
        );
      });

      tableObj.setRows(rowNodes, items);

      const total = res.total ?? items.length;
      renderPaginationBar(footerMount, {
        page: filterState.page,
        pageSize: filterState.limit,
        itemCount: items.length,
        total,
        hasMore: Boolean(res.hasMore),
        itemLabel: 'users',
        onPageChange: (nextPage) => {
          filterState.page = nextPage;
          reload(false);
        },
        onPageSizeChange: (nextSize) => {
          filterState.limit = nextSize;
          filterState.page = 0;
          reload(false);
        }
      });
    } catch (err) {
      clear(footerMount);
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load users: ${err.message}`, () => reload(false)));
    }
  }

  searchInput.addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      filterState.search = e.target.value.trim();
      reload(true);
    }, 280);
  });
  roleSelect.addEventListener('change', (e) => {
    filterState.role = e.target.value;
    reload(true);
  });
  statusSelect.addEventListener('change', (e) => {
    filterState.status = e.target.value;
    reload(true);
  });
  farmSelect.addEventListener('change', (e) => {
    filterState.farmId = e.target.value;
    reload(true);
  });

  await reload(true);
}

function openProvisionUserModal(onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const nameIn = el('input', { type: 'text', id: 'provUserName', required: true });
  const emailIn = el('input', { type: 'email', id: 'provUserEmail', required: true, autocomplete: 'off' });
  const roleIn = el('select', { id: 'provUserRole' },
    ROLES.map(r => el('option', { value: r, selected: r === 'field_operator' }, r))
  );
  const titleIn = el('input', { type: 'text', id: 'provUserTitle', placeholder: 'Lead Field Agronomist' });
  const orgIn = el('input', { type: 'text', id: 'provUserOrg', placeholder: 'AgriSpectra Partner' });

  const farmBoxes = state.farms.map((f) => {
    const cb = el('input', { type: 'checkbox', value: f.id, checked: f.id === state.scopeFarmId });
    return { id: f.id, cb, row: el('label', { className: 'checkbox-row' }, cb, el('span', null, `${f.name} (${f.id})`)) };
  });

  const submitBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Provision user');

  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'provUserName' }, 'Full name'), nameIn),
      el('div', { className: 'field' }, el('label', { for: 'provUserEmail' }, 'Email address'), emailIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'provUserRole' }, 'RBAC role'), roleIn),
      el('div', { className: 'field' }, el('label', { for: 'provUserTitle' }, 'Job title'), titleIn)
    ),
    el('div', { className: 'field' }, el('label', { for: 'provUserOrg' }, 'Organization'), orgIn),
    el('fieldset', { className: 'field-group' },
      el('legend', null, 'Assigned farm tenants'),
      farmBoxes.length
        ? el('div', { className: 'stack-form', style: 'gap:6px;' }, farmBoxes.map(b => b.row))
        : el('p', { className: 'field-hint' }, 'No farms provisioned yet. Users can be assigned after creating a farm.')
    ),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      submitBtn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    const cleanName = nameIn.value.trim();
    const cleanEmail = emailIn.value.trim();
    if (!cleanName || !cleanEmail) {
      errBox.textContent = 'Full name and email address are required.';
      errBox.hidden = false;
      (!cleanName ? nameIn : emailIn).focus();
      return;
    }
    submitBtn.disabled = true;
    try {
      const assignedFarms = roleIn.value === 'superadmin'
        ? ['*']
        : farmBoxes.filter(b => b.cb.checked).map(b => b.id);
      await apiRequest('/api/admin/users', {
        method: 'POST',
        body: {
          name: cleanName,
          email: cleanEmail,
          role: roleIn.value,
          title: titleIn.value.trim() || undefined,
          organization: orgIn.value.trim() || undefined,
          assignedFarms
        }
      });
      closeDialog('formModalDialog');
      showToast(`User ${cleanEmail} provisioned`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  openFormModal({ title: 'Provision enterprise user', bodyNode: form, large: true });
}

export async function openUserInspector(user, onSaved) {
  const uid = user.uid || user.id;
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });

  const roleIn = el('select', { id: 'editUserRole' },
    ROLES.map(r => el('option', { value: r, selected: String(user.role || '').toLowerCase() === r }, r))
  );
  const statusIn = el('select', { id: 'editUserStatus' },
    el('option', { value: 'active', selected: (user.status || 'active') === 'active' }, 'active'),
    el('option', { value: 'suspended', selected: user.status === 'suspended' }, 'suspended')
  );
  const titleIn = el('input', { type: 'text', id: 'editUserTitle', value: user.title || '' });
  const reasonIn = el('input', { type: 'text', id: 'editUserReason', placeholder: 'Required when suspending or modifying RBAC' });

  const currentFarms = new Set(user.assignedFarms || []);
  const wildcardCb = el('input', { type: 'checkbox', checked: currentFarms.has('*') });
  const farmBoxes = state.farms.map((f) => {
    const cb = el('input', { type: 'checkbox', value: f.id, checked: currentFarms.has(f.id), disabled: currentFarms.has('*') });
    return { id: f.id, cb, row: el('label', { className: 'checkbox-row' }, cb, el('span', null, `${f.name} (${f.id})`)) };
  });
  wildcardCb.addEventListener('change', () => {
    for (const b of farmBoxes) b.cb.disabled = wildcardCb.checked;
  });

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Save user access');
  const revokeBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger-outline btn-sm',
    onClick: async () => {
      revokeBtn.disabled = true;
      try {
        const res = await apiRequest(`/api/admin/users/${encodeURIComponent(uid)}/revoke-sessions`, {
          method: 'POST',
          body: { reason: reasonIn.value.trim() || 'Superadmin forced session revocation' }
        });
        showToast(res.message || 'Refresh sessions revoked', 'warn');
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        revokeBtn.disabled = false;
      }
    }
  }, 'Revoke refresh sessions');

  const auditHost = el('div', { role: 'status', 'aria-label': 'Loading user audit trail' }, skeletonLines(4));

  const bodyNode = el('div', { className: 'stack-form' },
    el('div', { className: 'kv-grid' },
      kvItem('User ID', uid, true),
      kvItem('Email', user.email || '—', true),
      kvItem('Organization', user.organization || '—'),
      kvItem('Last active', fmtDate(user.lastActiveAt), true),
      kvItem('Created', fmtDate(user.createdAt), true)
    ),
    el('form', {
      className: 'stack-form',
      onSubmit: async (e) => {
        e.preventDefault();
        errBox.hidden = true;
        if (statusIn.value === 'suspended' && !reasonIn.value.trim()) {
          errBox.textContent = 'Provide an operational reason when suspending an account.';
          errBox.hidden = false;
          reasonIn.focus();
          return;
        }
        saveBtn.disabled = true;
        try {
          const assignedFarms = wildcardCb.checked
            ? ['*']
            : farmBoxes.filter(b => b.cb.checked).map(b => b.id);
          await apiRequest(`/api/admin/users/${encodeURIComponent(uid)}`, {
            method: 'PATCH',
            body: {
              title: titleIn.value.trim(),
              role: roleIn.value,
              status: statusIn.value,
              assignedFarms,
              reason: reasonIn.value.trim() || undefined
            }
          });
          closeDialog('inspectorDrawer');
          showToast(`Updated access for ${user.email || uid}`, 'ok');
          if (onSaved) onSaved();
          else triggerSectionRefresh('identity');
        } catch (err) {
          errBox.textContent = err.message;
          errBox.hidden = false;
        } finally {
          saveBtn.disabled = false;
        }
      }
    },
      el('div', { className: 'form-grid-2' },
        el('div', { className: 'field' }, el('label', { for: 'editUserRole' }, 'Role'), roleIn),
        el('div', { className: 'field' }, el('label', { for: 'editUserStatus' }, 'Account status'), statusIn)
      ),
      el('div', { className: 'field' }, el('label', { for: 'editUserTitle' }, 'Title'), titleIn),
      el('fieldset', { className: 'field-group' },
        el('legend', null, 'Assigned farms'),
        el('label', { className: 'checkbox-row' }, wildcardCb, el('span', null, 'Global wildcard (*) — all tenants')),
        ...farmBoxes.map(b => b.row)
      ),
      el('div', { className: 'field' }, el('label', { for: 'editUserReason' }, 'Audit reason'), reasonIn),
      errBox,
      el('div', { className: 'modal-footer', style: 'justify-content:space-between;' },
        revokeBtn,
        el('div', { className: 'panel-actions' },
          el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('inspectorDrawer') }, 'Close'),
          saveBtn
        )
      )
    ),
    el('div', { className: 'panel', style: 'margin-bottom:0;' },
      el('h2', { className: 'panel-title', style: 'margin-bottom:10px;' }, 'Recent user audit events'),
      auditHost
    )
  );

  openDrawer({
    eyebrow: 'User RBAC Inspector',
    title: user.name || user.email || uid,
    bodyNode
  });

  try {
    const logsRes = await apiRequest('/api/admin/audit-logs', {
      query: { actor: user.email || uid, limit: 8 }
    });
    const logs = logsRes.logs || [];
    clear(auditHost);
    if (!logs.length) {
      auditHost.appendChild(emptyBox('No audit records for this actor', 'Role updates and session revocations will appear here.'));
    } else {
      auditHost.appendChild(el('div', { className: 'feed-list' },
        logs.map(l => el('div', { className: 'feed-item' },
          el('div', { className: 'feed-item-body' },
            el('div', { className: 'feed-item-title' }, l.action || l.category),
            el('div', { className: 'mono-meta' }, `${l.category || ''} · ${l.reason || l.targetId || ''}`)
          ),
          el('span', { className: 'mono-meta' }, fmtRelativeAge(l.timestamp))
        ))
      ));
    }
  } catch (err) {
    clear(auditHost);
    auditHost.appendChild(el('p', { className: 'mono-meta' }, err.message));
  }
}

function kvItem(label, val, mono = false) {
  return el('div', { className: 'kv-item' },
    el('span', { className: 'kv-label' }, label),
    el('span', { className: mono ? 'kv-val mono' : 'kv-val' }, String(val ?? '—'))
  );
}

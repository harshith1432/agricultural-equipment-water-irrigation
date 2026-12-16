/**
 * Section 8: Commercial, Quotas & Support Tickets
 */
import { createBulkTable } from '../bulkActions.js';
import { apiRequest } from '../api.js';
import {
  el, clear, fmtInt, fmtNum, fmtDate, fmtRelativeAge,
  statusBadge, buildTabGroup,
  openFormModal, closeDialog, openDrawer, showToast, errorBox, emptyBox, renderPaginationBar, createPager
} from '../dom.js';
import { state, refreshFarmsCache } from '../state.js';

export async function renderCommercialSection(container) {
  clear(container);
  await refreshFarmsCache();

  const tabs = buildTabGroup({
    label: 'Commercial operations and support',
    activeId: state.subTabs.commercial || 'plans',
    tabs: [
      { id: 'plans', label: 'Subscriptions & Plans' },
      { id: 'quotas', label: 'Tenant Quotas' },
      { id: 'tickets', label: 'Support Tickets' }
    ],
    onChange: (id) => {
      state.subTabs.commercial = id;
      loadActiveTab(id);
    }
  });
  container.appendChild(tabs.root);

  async function loadActiveTab(id) {
    const panel = tabs.getPanel(id);
    if (!panel) return;
    if (id === 'plans') await renderSubscriptionsTab(panel);
    if (id === 'quotas') await renderQuotasTab(panel);
    if (id === 'tickets') await renderTicketsTab(panel);
  }

  await loadActiveTab(state.subTabs.commercial || 'plans');
}

/* --------------------------------------------------------------------------
   Sub-tab 1: Subscriptions & Plans
   -------------------------------------------------------------------------- */
async function renderSubscriptionsTab(panel) {
  clear(panel);
  const plansMount = el('div');
  const subsMount = el('div');
  const subsPager = createPager({ itemLabel: 'subscriptions', onChange: () => loadAll() });
  const subSearch = el('input', { type: 'search', placeholder: 'Search farm or plan', 'aria-label': 'Search subscriptions' });
  const subStatus = el('select', { 'aria-label': 'Filter subscriptions by status' },
    el('option', { value: '' }, 'All statuses'),
    el('option', { value: 'active' }, 'active'),
    el('option', { value: 'trialing' }, 'trialing'),
    el('option', { value: 'past_due' }, 'past_due'),
    el('option', { value: 'canceled' }, 'canceled')
  );

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Commercial subscription plans'),
        el('p', { className: 'panel-note' }, 'Define zone, device, scan, and user entitlements per tier')
      ),
      el('button', { type: 'button', className: 'btn btn-primary btn-sm', onClick: () => openPlanModal(null, loadAll) }, '+ Create plan')
    ),
    plansMount
  ));

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Farm tenant subscriptions'),
        el('p', { className: 'panel-note' }, 'Assign commercial plans and time-bounded quota overrides per farm')
      ),
      el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => openAssignSubscriptionModal(cachedPlans, null, loadAll) }, 'Assign / override farm')
    ),
    el('div', { className: 'filter-bar' },
      el('search', null, subSearch),
      subStatus
    ),
    subsMount,
    subsPager.footer
  ));

  let cachedPlans = [];

  const plansTable = createBulkTable({
    bulk: {
      resource: 'plans',
      noun: ['plan', 'plans'],
      keyOf: (p) => ({ id: p.id }),
      labelOf: (p) => `${p.name || p.id} (${p.id})`,
      editFields: [{ key: 'status', label: 'Status', options: [['active', 'active'], ['archived', 'archived']] }],
      deleteNote: 'Farms already on a deleted plan keep their subscription record.',
      onDone: () => loadAll()
    },
    caption: 'Subscription plan catalog',
    columns: [
      { label: 'Plan', type: 'text' },
      { label: 'Monthly USD', type: 'number', numeric: true },
      { label: 'Max zones / devices', type: 'text' },
      { label: 'Max monthly scans / users', type: 'text' },
      { label: 'Features', type: 'text' },
      { label: 'Status', type: 'text' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: '0 subscription plans configured',
    emptyDesc: 'Create your first commercial plan to bind quotas and entitlements to farms.'
  });
  plansMount.appendChild(plansTable.region);

  const subsTable = createBulkTable({
    bulk: {
      resource: 'subscriptions',
      noun: ['subscription', 'subscriptions'],
      keyOf: (s) => ({ id: s.farmId || s.id }),
      labelOf: (s) => `${s.farmName || s.farmId} (${s.planName || s.planId || 'no plan'})`,
      editFields: [{ key: 'status', label: 'Status', options: [['active', 'active'], ['trialing', 'trialing'], ['past_due', 'past_due'], ['canceled', 'canceled']] }],
      onDone: () => loadAll()
    },
    caption: 'Tenant farm subscriptions',
    columns: [
      { label: 'Farm', type: 'text' },
      { label: 'Plan', type: 'text' },
      { label: 'Status', type: 'text' },
      { label: 'MRR', type: 'number', numeric: true },
      { label: 'Billing provider', type: 'text' },
      { label: 'Period end', type: 'date' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: '0 farm subscriptions recorded',
    emptyDesc: 'Assign a plan to any farm tenant above to track MRR and quota bounds.'
  });
  subsMount.appendChild(subsTable.region);

  async function loadAll() {
    try {
      const [pRes, sRes] = await Promise.all([
        apiRequest('/api/admin/subscription-plans'),
        apiRequest('/api/admin/subscriptions', { query: { status: subStatus.value, search: subSearch.value.trim(), ...subsPager.query() } })
      ]);

      if (plansTable.region.parentElement !== plansMount) {
        plansMount.replaceChildren(plansTable.region);
      }
      if (subsTable.region.parentElement !== subsMount) {
        subsMount.replaceChildren(subsTable.region);
      }

      cachedPlans = pRes.plans || pRes.data || [];
      const subs = sRes.subscriptions || sRes.data || [];

      plansTable.setRows(cachedPlans.map((p) => el('tr', null,
        el('th', { scope: 'row' },
          el('div', null, p.name),
          el('div', { className: 'mono-meta' }, p.code || p.id)
        ),
        el('td', { className: 'num mono', dataset: { value: String(p.monthlyPriceUsd || 0) } }, `\$${fmtNum(p.monthlyPriceUsd, 0)}`),
        el('td', { className: 'mono' }, `${fmtInt(p.maxZones)} zones · ${fmtInt(p.maxDevices)} dev`),
        el('td', { className: 'mono' }, `${fmtInt(p.maxMonthlyScans)} scans · ${fmtInt(p.maxUsers)} users`),
        el('td', { className: 'mono' }, [p.otaEnabled ? 'OTA' : null, p.aiSynergyEnabled ? 'AI' : null].filter(Boolean).join(' · ') || 'Base'),
        el('td', null, statusBadge(p.status || 'active')),
        el('td', null,
          el('button', { type: 'button', className: 'btn btn-outline btn-xs', onClick: () => openPlanModal(p, loadAll) }, 'Edit')
        )
      )), cachedPlans);

      subsTable.setRows(subs.map((s) => el('tr', null,
        el('th', { scope: 'row' },
          el('div', null, s.farmName || s.farmId),
          el('div', { className: 'mono-meta' }, s.farmId)
        ),
        el('td', null,
          el('div', null, s.planName || s.planId || '—'),
          s.quotaOverride ? el('div', { className: 'mono-meta', style: 'color:var(--warn);' }, 'Override active') : null
        ),
        el('td', null, statusBadge(s.status || 'active')),
        el('td', { className: 'num mono', dataset: { value: String(s.mrrCents || 0) } }, s.mrrCents != null ? `\$${fmtNum(s.mrrCents / 100, 2)}` : '—'),
        el('td', { className: 'mono' }, `${s.billingProvider || 'manual'}${s.externalCustomerId ? ` · ${s.externalCustomerId}` : ''}`),
        el('td', { className: 'mono', dataset: { value: String(s.currentPeriodEnd ? new Date(s.currentPeriodEnd).getTime() : 0) } }, fmtDate(s.currentPeriodEnd)),
        el('td', null,
          el('button', { type: 'button', className: 'btn btn-outline btn-xs', onClick: () => openAssignSubscriptionModal(cachedPlans, s, loadAll) }, 'Manage')
        )
      )), subs);
      subsPager.render(sRes, subs.length);
    } catch (err) {
      subsPager.clear();
      clear(plansMount);
      clear(subsMount);
      plansMount.appendChild(errorBox(`Failed to load commercial plans: ${err.message}`, loadAll));
    }
  }

  let debounce = null;
  subSearch.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => { subsPager.reset(); loadAll(); }, 280);
  });
  subStatus.addEventListener('change', () => { subsPager.reset(); loadAll(); });
  await loadAll();
}

function openPlanModal(plan, onDone) {
  const isEdit = Boolean(plan);
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const nameIn = el('input', { type: 'text', id: 'planNameIn', required: true, value: plan?.name || '' });
  const codeIn = el('input', { type: 'text', id: 'planCodeIn', required: true, value: plan?.code || '' });
  const priceIn = el('input', { type: 'number', min: '0', step: '1', id: 'planPriceIn', required: true, value: plan?.monthlyPriceUsd ?? 49 });
  const statusIn = el('select', { id: 'planStatusIn' },
    ['active', 'archived'].map(s => el('option', { value: s, selected: (plan?.status || 'active') === s }, s))
  );
  const maxZones = el('input', { type: 'number', min: '1', id: 'planZonesIn', value: plan?.maxZones ?? 12 });
  const maxDev = el('input', { type: 'number', min: '1', id: 'planDevIn', value: plan?.maxDevices ?? 12 });
  const maxScans = el('input', { type: 'number', min: '1', id: 'planScansIn', value: plan?.maxMonthlyScans ?? 2500 });
  const maxUsers = el('input', { type: 'number', min: '1', id: 'planUsersIn', value: plan?.maxUsers ?? 10 });
  const otaCb = el('input', { type: 'checkbox', checked: plan?.otaEnabled !== false });
  const aiCb = el('input', { type: 'checkbox', checked: plan?.aiSynergyEnabled !== false });

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, isEdit ? 'Save plan' : 'Create plan');

  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'planNameIn' }, 'Plan name'), nameIn),
      el('div', { className: 'field' }, el('label', { for: 'planCodeIn' }, 'Plan code'), codeIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'planPriceIn' }, 'Monthly price (USD)'), priceIn),
      el('div', { className: 'field' }, el('label', { for: 'planStatusIn' }, 'Status'), statusIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'planZonesIn' }, 'Max zones'), maxZones),
      el('div', { className: 'field' }, el('label', { for: 'planDevIn' }, 'Max ESP32 devices'), maxDev)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'planScansIn' }, 'Max monthly scans'), maxScans),
      el('div', { className: 'field' }, el('label', { for: 'planUsersIn' }, 'Max users'), maxUsers)
    ),
    el('label', { className: 'checkbox-row' }, otaCb, el('span', null, 'OTA firmware rollouts enabled')),
    el('label', { className: 'checkbox-row' }, aiCb, el('span', null, 'AI closed-loop synergy enabled')),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      saveBtn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    const cleanName = nameIn.value.trim();
    const cleanCode = codeIn.value.trim();
    if (!cleanName || !cleanCode) {
      errBox.textContent = 'Plan name and code are required.';
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      const body = {
        name: cleanName,
        code: cleanCode,
        monthlyPriceUsd: Number(priceIn.value) || 0,
        maxZones: maxZones.value !== '' ? Number(maxZones.value) : null,
        maxDevices: maxDev.value !== '' ? Number(maxDev.value) : null,
        maxMonthlyScans: maxScans.value !== '' ? Number(maxScans.value) : null,
        maxUsers: maxUsers.value !== '' ? Number(maxUsers.value) : null,
        otaEnabled: otaCb.checked,
        aiSynergyEnabled: aiCb.checked,
        status: statusIn.value
      };
      if (isEdit) {
        await apiRequest(`/api/admin/subscription-plans/${encodeURIComponent(plan.id)}`, { method: 'PATCH', body });
      } else {
        await apiRequest('/api/admin/subscription-plans', { method: 'POST', body });
      }
      closeDialog('formModalDialog');
      showToast(isEdit ? `Updated plan ${body.name}` : `Created plan ${body.name}`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: isEdit ? `Edit plan · ${plan.name}` : 'Create subscription plan', bodyNode: form, large: true });
}

function openAssignSubscriptionModal(plans, existingSub, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  if (!state.farms.length) {
    openFormModal({
      title: 'Assign farm subscription',
      bodyNode: el('div', { className: 'stack-form' },
        el('p', null, 'Create a farm tenant before assigning a subscription.'),
        el('div', { className: 'modal-footer' },
          el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Close')
        )
      )
    });
    return;
  }

  const farmIn = el('select', { id: 'subFarmIn', disabled: Boolean(existingSub) },
    state.farms.map(f => el('option', { value: f.id, selected: (existingSub?.farmId || state.scopeFarmId || state.farms[0]?.id) === f.id }, `${f.name} (${f.id})`))
  );
  const planIn = el('select', { id: 'subPlanIn' },
    plans.length
      ? plans.map(p => el('option', { value: p.id, selected: existingSub?.planId === p.id }, `${p.name} (\$${p.monthlyPriceUsd}/mo)`))
      : el('option', { value: '' }, 'No plans created yet')
  );
  const statusIn = el('select', { id: 'subStatusIn' },
    ['active', 'trialing', 'past_due', 'canceled'].map(s => el('option', { value: s, selected: (existingSub?.status || 'active') === s }, s))
  );
  const providerIn = el('input', { type: 'text', id: 'subProvIn', value: existingSub?.billingProvider || 'manual' });
  const extIn = el('input', { type: 'text', id: 'subExtIn', value: existingSub?.externalCustomerId || '' });
  const periodEndIn = el('input', { type: 'text', id: 'subPeriodEndIn', placeholder: 'YYYY-MM-DDTHH:MM:SSZ (optional)', value: existingSub?.currentPeriodEnd || '' });
  const overrideZones = el('input', { type: 'number', min: '0', id: 'subOvZones', value: existingSub?.quotaOverride?.maxZones ?? '' });
  const overrideDevices = el('input', { type: 'number', min: '0', id: 'subOvDev', value: existingSub?.quotaOverride?.maxDevices ?? '' });
  const overrideScans = el('input', { type: 'number', min: '0', id: 'subOvScans', value: existingSub?.quotaOverride?.maxMonthlyScans ?? '' });
  const overrideUntil = el('input', { type: 'text', id: 'subOvUntil', placeholder: 'YYYY-MM-DDTHH:MM:SSZ (optional)', value: existingSub?.quotaOverride?.expiresAt || '' });

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Save subscription');

  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'subFarmIn' }, 'Farm'), farmIn),
      el('div', { className: 'field' }, el('label', { for: 'subPlanIn' }, 'Plan'), planIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'subStatusIn' }, 'Billing status'), statusIn),
      el('div', { className: 'field' }, el('label', { for: 'subProvIn' }, 'Billing provider'), providerIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'subExtIn' }, 'External customer ID'), extIn),
      el('div', { className: 'field' }, el('label', { for: 'subPeriodEndIn' }, 'Current period end (ISO)'), periodEndIn)
    ),
    el('fieldset', { className: 'field-group' },
      el('legend', null, 'Time-bounded quota override (optional)'),
      el('div', { className: 'form-grid-2' },
        el('div', { className: 'field' }, el('label', { for: 'subOvZones' }, 'Override max zones'), overrideZones),
        el('div', { className: 'field' }, el('label', { for: 'subOvDev' }, 'Override max devices'), overrideDevices),
        el('div', { className: 'field' }, el('label', { for: 'subOvScans' }, 'Override monthly scans'), overrideScans),
        el('div', { className: 'field' }, el('label', { for: 'subOvUntil' }, 'Override expires at (ISO)'), overrideUntil)
      )
    ),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      saveBtn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    if (!planIn.value) {
      errBox.textContent = 'Create at least one subscription plan before assigning a farm subscription.';
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      const targetFarm = existingSub?.farmId || farmIn.value;
      const selectedPlan = plans.find(p => p.id === planIn.value);
      const hasOverride = overrideZones.value !== '' || overrideDevices.value !== '' || overrideScans.value !== '' || overrideUntil.value.trim() !== '';
      const quotaOverride = hasOverride
        ? {
            maxZones: overrideZones.value !== '' ? Number(overrideZones.value) : undefined,
            maxDevices: overrideDevices.value !== '' ? Number(overrideDevices.value) : undefined,
            maxMonthlyScans: overrideScans.value !== '' ? Number(overrideScans.value) : undefined,
            expiresAt: overrideUntil.value.trim() || undefined
          }
        : null;

      await apiRequest(`/api/admin/subscriptions/${encodeURIComponent(targetFarm)}`, {
        method: 'PUT',
        body: {
          planId: planIn.value,
          planName: selectedPlan?.name,
          status: statusIn.value,
          billingProvider: providerIn.value.trim() || 'manual',
          externalCustomerId: extIn.value.trim() || undefined,
          currentPeriodEnd: periodEndIn.value.trim() || undefined,
          mrrCents: selectedPlan ? Math.round(Number(selectedPlan.monthlyPriceUsd || 0) * 100) : undefined,
          quotaOverride
        }
      });
      closeDialog('formModalDialog');
      showToast(`Saved subscription for ${targetFarm}`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: existingSub ? `Manage subscription · ${existingSub.farmId}` : 'Assign farm subscription', bodyNode: form, large: true });
}

/* --------------------------------------------------------------------------
   Sub-tab 2: Tenant Quotas
   -------------------------------------------------------------------------- */
async function renderQuotasTab(panel) {
  clear(panel);
  panel.appendChild(el('div', { className: 'panel' }, el('p', { className: 'mono-meta' }, 'Computing tenant quota utilization…')));
  try {
    const res = await apiRequest('/api/admin/quotas', { query: { farmId: state.scopeFarmId } });
    const list = res.quotas || [];
    clear(panel);

    if (!list.length) {
      panel.appendChild(el('div', { className: 'panel' },
        emptyBox('No tenant quota data available', 'Farms with active plans appear here with live zone, device, scan, and user utilization meters.')
      ));
      return;
    }

    const grid = el('div', { className: 'grid-2' });
    for (const q of list) {
      const lim = q.limits || {};
      const use = q.usage || {};
      const pct = Number(q.highestUtilizationPct) || 0;
      grid.appendChild(el('div', { className: 'panel' },
        el('div', { className: 'panel-head' },
          el('div', null,
            el('h2', { className: 'panel-title' }, q.farmName || q.farmId),
            el('p', { className: 'panel-note' }, `${q.farmId} · Plan: ${q.planName || 'Default'}`)
          ),
          statusBadge(q.softAlert ? `Near limit (${fmtNum(pct, 0)}%)` : `${fmtNum(pct, 0)}% peak`, q.softAlert || pct >= 90 ? 'warn' : 'ok')
        ),
        el('div', { className: 'bar-dist-list' },
          quotaMeter('Zones / plots', use.zones, lim.maxZones),
          quotaMeter('ESP32 devices', use.devices, lim.maxDevices),
          quotaMeter('Monthly scans', use.monthlyScans, lim.maxMonthlyScans),
          quotaMeter('Users', use.users, lim.maxUsers)
        )
      ));
    }
    panel.appendChild(grid);
  } catch (err) {
    clear(panel);
    panel.appendChild(errorBox(`Failed to load tenant quotas: ${err.message}`, () => renderQuotasTab(panel)));
  }
}

function quotaMeter(label, used, limit) {
  const u = Number(used) || 0;
  const hasLimit = limit !== null && limit !== undefined && Number(limit) > 0;
  const l = hasLimit ? Number(limit) : 0;
  const pct = l > 0 ? Math.min(100, (u / l) * 100) : 0;
  const cls = pct >= 95 ? 'critical' : pct >= 85 ? 'warn' : '';
  return el('div', { className: 'bar-dist-row' },
    el('div', { className: 'bar-dist-meta' },
      el('span', null, label),
      el('span', { className: 'mono' }, `${fmtInt(u)} / ${hasLimit ? fmtInt(l) : '—'}`)
    ),
    el('div', { className: 'meter-track' },
      el('div', { className: `meter-fill ${cls}`, style: `width:${pct.toFixed(1)}%;` })
    )
  );
}

/* --------------------------------------------------------------------------
   Sub-tab 3: Support Tickets + Ticket Triage Drawer
   -------------------------------------------------------------------------- */
async function renderTicketsTab(panel) {
  clear(panel);
  const searchIn = el('input', { type: 'search', placeholder: 'Search subject or reporter', 'aria-label': 'Search support tickets' });
  const statusIn = el('select', { 'aria-label': 'Filter tickets by status' },
    el('option', { value: '' }, 'All statuses'),
    ['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'].map(s => el('option', { value: s }, s))
  );
  const prioIn = el('select', { 'aria-label': 'Filter tickets by priority' },
    el('option', { value: '' }, 'All priorities'),
    ['P1', 'P2', 'P3', 'low', 'medium', 'high', 'critical'].map(p => el('option', { value: p }, p))
  );
  const tableMount = el('div');
  const footerMount = el('div', { className: 'table-footer' });

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'filter-bar' },
      el('search', null, searchIn),
      statusIn,
      prioIn,
      el('button', { type: 'button', className: 'btn btn-primary btn-sm', onClick: () => openCreateTicketModal(() => loadTickets(true)) }, '+ New ticket')
    ),
    tableMount,
    footerMount
  ));

  const tableObj = createBulkTable({
    bulk: {
      resource: 'tickets',
      noun: ['ticket', 'tickets'],
      keyOf: (t) => ({ id: t.id }),
      labelOf: (t) => `${t.subject || t.id} (${t.id})`,
      editFields: [
        { key: 'status', label: 'Status', options: ['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'].map(s => [s, s]) },
        { key: 'priority', label: 'Priority', options: ['P1', 'P2', 'P3', 'low', 'medium', 'high', 'critical'].map(p => [p, p]) }
      ],
      onDone: () => loadTickets(false)
    },
    caption: 'Customer support and field hardware tickets',
    columns: [
      { label: 'Subject', type: 'text' },
      { label: 'Farm / hardware', type: 'text' },
      { label: 'Priority', type: 'text' },
      { label: 'Status', type: 'text' },
      { label: 'Reporter / assignee', type: 'text' },
      { label: 'Updated', type: 'date' },
      { label: 'Triage', sortable: false }
    ],
    emptyTitle: '0 support tickets logged',
    emptyDesc: 'Field hardware issues and customer inquiries created here link directly to farm and device twins.'
  });
  tableMount.appendChild(tableObj.region);

  let page = 0;
  let pageSize = 10;

  async function loadTickets(reset = true) {
    if (reset) {
      page = 0;
    }
    try {
      const res = await apiRequest('/api/admin/tickets', {
        query: {
          status: statusIn.value,
          priority: prioIn.value,
          farmId: state.scopeFarmId,
          search: searchIn.value.trim(),
          limit: pageSize,
          offset: page * pageSize
        }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const list = res.tickets || [];
      tableObj.setRows(list.map((t) => el('tr', null,
        el('th', { scope: 'row' },
          el('div', { className: 'cell-truncate', title: t.subject || t.id }, t.subject || t.id),
          el('div', { className: 'mono-meta cell-truncate', title: `${t.category || 'general'} · ${t.id}` }, `${t.category || 'general'} · ${t.id}`)
        ),
        el('td', { className: 'mono' },
          el('span', { className: 'cell-truncate', title: [t.farmId, t.plotId, t.deviceId].filter(Boolean).join(' / ') || '—' }, [t.farmId, t.plotId, t.deviceId].filter(Boolean).join(' / ') || '—')
        ),
        el('td', null, statusBadge(t.priority || 'P2')),
        el('td', null, statusBadge(t.status || 'open')),
        el('td', { className: 'mono' },
          el('div', { className: 'cell-truncate', title: t.reporterEmail || '—' }, t.reporterEmail || '—'),
          el('div', { className: 'mono-meta' }, t.assignedTo ? `→ ${t.assignedTo}` : 'Unassigned')
        ),
        el('td', { className: 'mono', dataset: { value: String(t.updatedAt ? new Date(t.updatedAt).getTime() : 0) } }, fmtRelativeAge(t.updatedAt || t.createdAt)),
        el('td', null,
          el('button', { type: 'button', className: 'btn btn-outline btn-xs', onClick: () => openTicketTriageDrawer(t, () => loadTickets(false)) }, 'Triage')
        )
      )), list);

      const total = res.total ?? list.length;
      renderPaginationBar(footerMount, {
        page,
        pageSize,
        itemCount: list.length,
        total,
        hasMore: Boolean(res.hasMore),
        itemLabel: 'tickets',
        onPageChange: (nextPage) => {
          page = nextPage;
          loadTickets(false);
        },
        onPageSizeChange: (nextSize) => {
          pageSize = nextSize;
          page = 0;
          loadTickets(false);
        }
      });
    } catch (err) {
      clear(footerMount);
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load tickets: ${err.message}`, () => loadTickets(false)));
    }
  }

  let debounce = null;
  searchIn.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => loadTickets(true), 280);
  });
  statusIn.addEventListener('change', () => loadTickets(true));
  prioIn.addEventListener('change', () => loadTickets(true));
  await loadTickets(true);
}

function openCreateTicketModal(onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const farmIn = el('select', { id: 'tkFarmIn' },
    el('option', { value: '' }, 'Platform / global'),
    state.farms.map(f => el('option', { value: f.id, selected: state.scopeFarmId === f.id }, `${f.name} (${f.id})`))
  );
  const subjIn = el('input', { type: 'text', id: 'tkSubjIn', required: true });
  const catIn = el('select', { id: 'tkCatIn' },
    ['hardware', 'irrigation', 'spectroscopy', 'billing', 'access'].map(c => el('option', { value: c }, c))
  );
  const prioIn = el('select', { id: 'tkPrioIn' },
    ['P1', 'P2', 'P3'].map(p => el('option', { value: p, selected: p === 'P2' }, p))
  );
  const devIn = el('input', { type: 'text', id: 'tkDevIn', placeholder: 'Optional deviceId' });
  const plotIn = el('input', { type: 'text', id: 'tkPlotIn', placeholder: 'Optional plotId' });
  const repIn = el('input', { type: 'email', id: 'tkRepIn', placeholder: 'customer@farm.com' });
  const descIn = el('textarea', { id: 'tkDescIn', required: true });

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Create ticket');

  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'field' }, el('label', { for: 'tkSubjIn' }, 'Subject'), subjIn),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'tkFarmIn' }, 'Farm'), farmIn),
      el('div', { className: 'field' }, el('label', { for: 'tkCatIn' }, 'Category'), catIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'tkPrioIn' }, 'Priority'), prioIn),
      el('div', { className: 'field' }, el('label', { for: 'tkRepIn' }, 'Reporter email'), repIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'tkDevIn' }, 'Linked device ID'), devIn),
      el('div', { className: 'field' }, el('label', { for: 'tkPlotIn' }, 'Linked plot ID'), plotIn)
    ),
    el('div', { className: 'field' }, el('label', { for: 'tkDescIn' }, 'Description'), descIn),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      saveBtn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    const cleanSubj = subjIn.value.trim();
    const cleanDesc = descIn.value.trim();
    if (!cleanSubj || !cleanDesc) {
      errBox.textContent = 'Subject and description are required.';
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      await apiRequest('/api/admin/tickets', {
        method: 'POST',
        body: {
          farmId: farmIn.value || undefined,
          subject: cleanSubj,
          category: catIn.value,
          priority: prioIn.value,
          deviceId: devIn.value.trim() || undefined,
          plotId: plotIn.value.trim() || undefined,
          reporterEmail: repIn.value.trim() || undefined,
          description: cleanDesc
        }
      });
      closeDialog('formModalDialog');
      showToast('Support ticket created', 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: 'Create support ticket', bodyNode: form, large: true });
}

function openTicketTriageDrawer(ticket, onSaved) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const curStatus = String(ticket.status || 'open').toLowerCase();
  const statusIn = el('select', { id: 'triStatusIn' },
    ['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'].map(s => el('option', { value: s, selected: curStatus === s }, s))
  );
  const curPrio = String(ticket.priority || 'p2').toLowerCase();
  const prioOptions = ['p1', 'p2', 'p3', 'low', 'medium', 'high', 'critical'];
  if (!prioOptions.includes(curPrio)) prioOptions.unshift(curPrio);
  const prioIn = el('select', { id: 'triPrioIn' },
    prioOptions.map(p => el('option', { value: p, selected: curPrio === p }, p.toUpperCase()))
  );
  const assignIn = el('input', { type: 'text', id: 'triAssignIn', value: ticket.assignedTo || state.user?.email || '' });
  const noteIn = el('textarea', { id: 'triNoteIn', placeholder: 'Internal triage note or customer reply' });

  let attachedSnapshot = ticket.telemetrySnapshot || null;
  const snapMount = el('div');
  if (attachedSnapshot) {
    snapMount.appendChild(el('pre', { className: 'json-pre' }, JSON.stringify(attachedSnapshot, null, 2)));
  }

  const attachBtn = ticket.deviceId
    ? el('button', {
        type: 'button',
        className: 'btn btn-outline btn-sm',
        onClick: async () => {
          attachBtn.disabled = true;
          try {
            const devRes = await apiRequest(`/api/admin/devices/${encodeURIComponent(ticket.deviceId)}/telemetry`, { query: { limit: 5 } });
            attachedSnapshot = { capturedAt: new Date().toISOString(), deviceId: ticket.deviceId, latest: (devRes.telemetry || [])[0] || null };
            clear(snapMount);
            snapMount.appendChild(el('pre', { className: 'json-pre' }, JSON.stringify(attachedSnapshot, null, 2)));
            showToast('Live device twin snapshot attached', 'ok');
          } catch (err) {
            showToast(`Snapshot failed: ${err.message}`, 'warn');
          } finally {
            attachBtn.disabled = false;
          }
        }
      }, 'Attach live device snapshot')
    : null;

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Save ticket update');
  const notes = Array.isArray(ticket.notes) ? ticket.notes : [];

  const bodyNode = el('div', { className: 'stack-form' },
    el('div', { className: 'kv-grid' },
      el('div', { className: 'kv-item' }, el('span', { className: 'kv-label' }, 'Ticket ID'), el('span', { className: 'kv-val mono' }, ticket.id)),
      el('div', { className: 'kv-item' }, el('span', { className: 'kv-label' }, 'Farm / device'), el('span', { className: 'kv-val mono' }, `${ticket.farmId || '—'} / ${ticket.deviceId || '—'}`)),
      el('div', { className: 'kv-item' }, el('span', { className: 'kv-label' }, 'Reporter'), el('span', { className: 'kv-val mono' }, ticket.reporterEmail || '—')),
      el('div', { className: 'kv-item' }, el('span', { className: 'kv-label' }, 'Created'), el('span', { className: 'kv-val mono' }, fmtDate(ticket.createdAt)))
    ),
    el('div', { className: 'panel', style: 'margin-bottom:0;' },
      el('div', { className: 'kv-label', style: 'margin-bottom:4px;' }, 'Description'),
      el('p', null, ticket.description || '—')
    ),
    el('form', {
      className: 'stack-form',
      onSubmit: async (e) => {
        e.preventDefault();
        errBox.hidden = true;
        saveBtn.disabled = true;
        try {
          await apiRequest(`/api/admin/tickets/${encodeURIComponent(ticket.id)}`, {
            method: 'PATCH',
            body: {
              status: statusIn.value,
              priority: prioIn.value,
              assignedTo: assignIn.value.trim() || undefined,
              note: noteIn.value.trim() || undefined,
              telemetrySnapshot: attachedSnapshot || undefined
            }
          });
          closeDialog('inspectorDrawer');
          showToast(`Updated ticket ${ticket.id}`, 'ok');
          onSaved();
        } catch (err) {
          errBox.textContent = err.message;
          errBox.hidden = false;
        } finally {
          saveBtn.disabled = false;
        }
      }
    },
      el('div', { className: 'form-grid-2' },
        el('div', { className: 'field' }, el('label', { for: 'triStatusIn' }, 'Status'), statusIn),
        el('div', { className: 'field' }, el('label', { for: 'triPrioIn' }, 'Priority'), prioIn)
      ),
      el('div', { className: 'field' }, el('label', { for: 'triAssignIn' }, 'Assigned engineer'), assignIn),
      el('div', { className: 'field' }, el('label', { for: 'triNoteIn' }, 'Add triage note'), noteIn),
      attachBtn,
      snapMount,
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('inspectorDrawer') }, 'Close'),
        saveBtn
      )
    ),
    notes.length
      ? el('div', { className: 'panel', style: 'margin-bottom:0;' },
          el('h2', { className: 'panel-title', style: 'margin-bottom:8px;' }, 'Activity notes'),
          el('div', { className: 'feed-list' },
            notes.map(n => el('div', { className: 'feed-item' },
              el('div', { className: 'feed-item-body' },
                el('div', null, typeof n === 'string' ? n : (n.text || n.note || JSON.stringify(n))),
                typeof n === 'object' && n.author ? el('div', { className: 'mono-meta' }, `${n.author} · ${fmtDate(n.createdAt)}`) : null
              )
            ))
          )
        )
      : null
  );

  openDrawer({
    eyebrow: 'Support Ticket Triage',
    title: ticket.subject || ticket.id,
    bodyNode
  });
}

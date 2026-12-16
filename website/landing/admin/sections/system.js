/**
 * Section 9: Firmware OTA, System Health & Governance Settings
 */
import { createBulkTable } from '../bulkActions.js';
import { apiRequest } from '../api.js';
import {
  el, clear, fmtInt, fmtNum, fmtDate, fmtRelativeAge, fmtDurationSec,
  statusBadge, buildTabGroup,
  openFormModal, closeDialog, showToast, errorBox, createPager, skeletonPanel
} from '../dom.js';
import { renderHorizontalBars } from '../charts.js';
import { state, refreshFarmsCache } from '../state.js';

export async function renderSystemSection(container) {
  clear(container);
  await refreshFarmsCache();

  const tabs = buildTabGroup({
    label: 'Firmware OTA, system health and settings',
    activeId: state.subTabs.system || 'ota',
    tabs: [
      { id: 'ota', label: 'OTA Firmware & Rollouts' },
      { id: 'health', label: 'System Health & Telemetry' },
      { id: 'settings', label: 'Governance Settings' }
    ],
    onChange: (id) => {
      state.subTabs.system = id;
      loadActiveTab(id);
    }
  });
  container.appendChild(tabs.root);

  async function loadActiveTab(id) {
    const panel = tabs.getPanel(id);
    if (!panel) return;
    if (id === 'ota') await renderOtaTab(panel);
    if (id === 'health') await renderHealthTab(panel);
    if (id === 'settings') await renderSettingsTab(panel);
  }

  await loadActiveTab(state.subTabs.system || 'ota');
}

/* --------------------------------------------------------------------------
   Sub-tab 1: OTA Firmware & Staged Rollouts
   -------------------------------------------------------------------------- */
async function renderOtaTab(panel) {
  clear(panel);
  const distMount = el('div');
  const releasesMount = el('div');
  const jobsMount = el('div');
  const jobsPager = createPager({ itemLabel: 'OTA jobs', onChange: () => loadOta() });

  let cachedReleases = [];

  panel.appendChild(el('div', { className: 'grid-2' },
    el('div', { className: 'panel' },
      el('div', { className: 'panel-head' },
        el('div', null,
          el('h2', { className: 'panel-title' }, 'Fleet firmware distribution'),
          el('p', { className: 'panel-note' }, 'Reported firmware versions across registered ESP32 controllers')
        )
      ),
      distMount
    ),
    el('div', { className: 'panel' },
      el('div', { className: 'panel-head' },
        el('div', null,
          el('h2', { className: 'panel-title' }, 'Rollout ring controls'),
          el('p', { className: 'panel-note' }, 'Register signed firmware artifacts and stage Canary -> Pilot -> GA rollouts')
        ),
        el('div', { className: 'panel-actions' },
          el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => openFirmwareModal(null, loadOta) }, '+ Register firmware'),
          el('button', { type: 'button', className: 'btn btn-primary btn-sm', onClick: () => openOtaJobModal(cachedReleases, loadOta) }, 'Launch OTA rollout')
        )
      ),
      el('p', { className: 'panel-note' }, 'Rollouts support canary gating, maintenance windows, automatic failure-rate pause, and 1-click rollback.')
    )
  ));

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('h2', { className: 'panel-title' }, 'Firmware release registry')
    ),
    releasesMount
  ));

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('h2', { className: 'panel-title' }, 'OTA rollout jobs')
    ),
    jobsMount,
    jobsPager.footer
  ));

  const releasesTable = createBulkTable({
    bulk: {
      resource: 'firmware',
      noun: ['release', 'releases'],
      keyOf: (r) => ({ id: r.id }),
      labelOf: (r) => `${r.version || r.id} (${r.id})`,
      editFields: [{ key: 'status', label: 'Status', options: ['active', 'staged', 'deprecated', 'revoked'].map(s => [s, s]) }],
      onDone: () => loadOta()
    },
    caption: 'Registered firmware releases',
    columns: [
      { label: 'Version', type: 'text' },
      { label: 'Target hardware', type: 'text' },
      { label: 'SHA-256 checksum', type: 'text' },
      { label: 'Min required', type: 'text' },
      { label: 'Status', type: 'text' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: '0 firmware releases registered',
    emptyDesc: 'Register a verified firmware binary and SHA-256 digest before creating an OTA job.'
  });
  releasesMount.appendChild(releasesTable.region);

  const jobsTable = createBulkTable({
    bulk: {
      resource: 'ota_jobs',
      noun: ['OTA job', 'OTA jobs'],
      keyOf: (j) => ({ id: j.id }),
      deleteNote: 'This removes the job record only. It does not roll devices back; use Rollback for that.',
      onDone: () => loadOta()
    },
    caption: 'Staged OTA rollout jobs',
    columns: [
      { label: 'Job / release', type: 'text' },
      { label: 'Ring / target', type: 'text' },
      { label: 'Progress', type: 'text' },
      { label: 'Auto-pause', type: 'number', numeric: true },
      { label: 'Status', type: 'text' },
      { label: 'Created', type: 'date' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: '0 OTA rollout jobs started',
    emptyDesc: 'Launch a Canary, Pilot, or GA OTA job once firmware releases and ESP32 controllers exist.'
  });
  jobsMount.appendChild(jobsTable.region);

  async function loadOta() {
    try {
      const [fwRes, jobsRes, devRes] = await Promise.all([
        apiRequest('/api/admin/firmware'),
        apiRequest('/api/admin/ota-jobs', { query: jobsPager.query() }),
        apiRequest('/api/admin/devices', { query: { farmId: state.scopeFarmId, limit: 200 } })
      ]);

      if (releasesTable.region.parentElement !== releasesMount) {
        releasesMount.replaceChildren(releasesTable.region);
      }
      if (jobsTable.region.parentElement !== jobsMount) {
        jobsMount.replaceChildren(jobsTable.region);
      }

      cachedReleases = fwRes.releases || fwRes.firmware || fwRes.data || [];
      const jobs = jobsRes.jobs || jobsRes.otaJobs || jobsRes.data || [];
      const devices = devRes.devices || [];

      const countsByVer = new Map();
      for (const d of devices) {
        const ver = d.firmwareVersion || 'Unknown';
        countsByVer.set(ver, (countsByVer.get(ver) || 0) + 1);
      }
      renderHorizontalBars(
        distMount,
        Array.from(countsByVer.entries()).map(([label, value]) => ({ label, value })),
        { emptyTitle: 'No devices reporting firmware yet', emptyDesc: 'Distribution renders automatically as ESP32 devices register.' }
      );

      releasesTable.setRows(cachedReleases.map((r) => el('tr', null,
        el('th', { scope: 'row', className: 'mono' }, r.version || r.id),
        el('td', { className: 'mono' }, r.targetHardware || 'ESP32_TTGO_LoRa32'),
        el('td', { className: 'mono' }, el('span', { className: 'cell-truncate', title: r.sha256Checksum || '' }, r.sha256Checksum || '—')),
        el('td', { className: 'mono' }, r.minRequiredVersion || '—'),
        el('td', null, statusBadge(r.status || 'active')),
        el('td', null,
          el('button', { type: 'button', className: 'btn btn-outline btn-xs', onClick: () => openFirmwareModal(r, loadOta) }, 'Edit')
        )
      )), cachedReleases);

      jobsTable.setRows(jobs.map((j) => {
        const p = j.progress || {};
        const total = Number(p.total) || 0;
        const applied = Number(p.applied) || 0;
        const pct = total > 0 ? Math.round((applied / total) * 100) : 0;
        const canRollback = String(j.status || '').toLowerCase() !== 'rolled_back';
        return el('tr', null,
          el('th', { scope: 'row', className: 'mono' }, `${j.id} · ${j.releaseId || '—'}`),
          el('td', { className: 'mono' }, `${j.targetRing || 'canary'} · ${j.targetDeviceId || j.targetFarmId || 'fleet'}`),
          el('td', { className: 'mono' }, `${applied}/${total} applied (${pct}%) · ${fmtInt(p.failed)} failed`),
          el('td', { className: 'num mono', dataset: { value: String(j.autoPauseFailurePct ?? -1) } }, j.autoPauseFailurePct != null ? `${fmtNum(j.autoPauseFailurePct, 0)}%` : '—'),
          el('td', null, statusBadge(j.status || 'rolling_out')),
          el('td', { className: 'mono', dataset: { value: String(j.createdAt ? new Date(j.createdAt).getTime() : 0) } }, fmtRelativeAge(j.createdAt)),
          el('td', null,
            canRollback
              ? el('button', {
                  type: 'button',
                  className: 'btn btn-danger-outline btn-xs',
                  onClick: () => confirmRollbackOtaModal(j, loadOta)
                }, 'Rollback')
              : el('span', { className: 'mono-meta' }, 'Rolled back')
          )
        );
      }), jobs);
      jobsPager.render(jobsRes, jobs.length);
    } catch (err) {
      jobsPager.clear();
      clear(releasesMount);
      clear(jobsMount);
      releasesMount.appendChild(errorBox(`Failed to load OTA telemetry: ${err.message}`, loadOta));
    }
  }

  await loadOta();
}

function confirmRollbackOtaModal(job, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const btn = el('button', {
    type: 'button',
    className: 'btn btn-danger',
    onClick: async () => {
      errBox.hidden = true;
      btn.disabled = true;
      try {
        await apiRequest(`/api/admin/ota-jobs/${encodeURIComponent(job.id)}/rollback`, { method: 'POST', body: {} });
        closeDialog('formModalDialog');
        showToast(`Rolled back OTA job ${job.id}`, 'warn');
        onDone();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        btn.disabled = false;
      }
    }
  }, 'Confirm rollback');

  openFormModal({
    title: `Rollback OTA job · ${job.id}`,
    bodyNode: el('div', { className: 'stack-form' },
      el('p', null, `Revert targeted ESP32 controllers in ${job.targetRing || 'canary'} ring (${job.targetDeviceId || job.targetFarmId || 'fleet'}) to their prior firmware version?`),
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', autofocus: true, onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
        btn
      )
    )
  });
}

function openFirmwareModal(rel, onDone) {
  const isEdit = Boolean(rel);
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const hwIn = el('input', { type: 'text', id: 'fwHwIn', required: true, value: rel?.targetHardware || 'ESP32_TTGO_LoRa32_Valve' });
  const verIn = el('input', { type: 'text', id: 'fwVerIn', required: true, value: rel?.version || '', placeholder: 'v2.4.1' });
  const shaIn = el('input', { type: 'text', id: 'fwShaIn', required: true, value: rel?.sha256Checksum || '' });
  const urlIn = el('input', { type: 'url', id: 'fwUrlIn', required: true, value: rel?.binaryUrl || '' });
  const minIn = el('input', { type: 'text', id: 'fwMinIn', value: rel?.minRequiredVersion || '1.0.0' });
  const statusIn = el('select', { id: 'fwStatusIn' },
    ['active', 'staged', 'deprecated', 'revoked'].map(s => el('option', { value: s, selected: (rel?.status || 'active') === s }, s))
  );
  const notesIn = el('textarea', { id: 'fwNotesIn' }, rel?.releaseNotes || '');

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, isEdit ? 'Save release' : 'Register release');

  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'fwHwIn' }, 'Target hardware'), hwIn),
      el('div', { className: 'field' }, el('label', { for: 'fwVerIn' }, 'Semantic version'), verIn)
    ),
    el('div', { className: 'field' }, el('label', { for: 'fwShaIn' }, 'SHA-256 checksum'), shaIn),
    el('div', { className: 'field' }, el('label', { for: 'fwUrlIn' }, 'Signed binary URL'), urlIn),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'fwMinIn' }, 'Min required version'), minIn),
      el('div', { className: 'field' }, el('label', { for: 'fwStatusIn' }, 'Release status'), statusIn)
    ),
    el('div', { className: 'field' }, el('label', { for: 'fwNotesIn' }, 'Release notes'), notesIn),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      saveBtn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    const cleanHw = hwIn.value.trim();
    const cleanVer = verIn.value.trim();
    const cleanSha = shaIn.value.trim();
    const cleanUrl = urlIn.value.trim();
    if (!cleanHw || !cleanVer || !cleanSha || !cleanUrl) {
      errBox.textContent = 'Target hardware, version, SHA-256 checksum, and binary URL are required.';
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      const body = {
        targetHardware: cleanHw,
        version: cleanVer,
        sha256Checksum: cleanSha,
        binaryUrl: cleanUrl,
        minRequiredVersion: minIn.value.trim() || undefined,
        status: statusIn.value,
        releaseNotes: notesIn.value.trim() || undefined
      };
      if (isEdit) {
        await apiRequest(`/api/admin/firmware/${encodeURIComponent(rel.id)}`, { method: 'PATCH', body });
      } else {
        await apiRequest('/api/admin/firmware', { method: 'POST', body });
      }
      closeDialog('formModalDialog');
      showToast(`Firmware ${body.version} saved`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: isEdit ? `Edit firmware · ${rel.version}` : 'Register firmware release', bodyNode: form, large: true });
}

function openOtaJobModal(releases, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  if (!releases.length) {
    openFormModal({
      title: 'Launch OTA rollout',
      bodyNode: el('div', { className: 'stack-form' },
        el('p', null, 'Register at least one firmware release before launching an OTA rollout job.'),
        el('div', { className: 'modal-footer' },
          el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Close')
        )
      )
    });
    return;
  }

  const relIn = el('select', { id: 'otaRelIn', required: true },
    releases.map(r => el('option', { value: r.id }, `${r.version} (${r.targetHardware})`))
  );
  const ringIn = el('select', { id: 'otaRingIn' },
    el('option', { value: 'canary' }, 'Canary (single test unit)'),
    el('option', { value: 'pilot' }, 'Pilot farm'),
    el('option', { value: 'ga' }, 'General availability (fleet-wide)')
  );
  const farmIn = el('select', { id: 'otaFarmIn' },
    el('option', { value: '' }, 'All farms'),
    state.farms.map(f => el('option', { value: f.id, selected: state.scopeFarmId === f.id }, `${f.name} (${f.id})`))
  );
  const devIn = el('input', { type: 'text', id: 'otaDevIn', placeholder: 'Optional deviceId for canary' });
  const winIn = el('input', { type: 'text', id: 'otaWinIn', value: '02:00-04:00 UTC' });
  const pauseIn = el('input', { type: 'number', min: '1', max: '100', id: 'otaPauseIn', value: '15' });

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Start OTA job');

  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'otaRelIn' }, 'Firmware release'), relIn),
      el('div', { className: 'field' }, el('label', { for: 'otaRingIn' }, 'Target rollout ring'), ringIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'otaFarmIn' }, 'Target farm'), farmIn),
      el('div', { className: 'field' }, el('label', { for: 'otaDevIn' }, 'Canary device ID'), devIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'otaWinIn' }, 'Maintenance window'), winIn),
      el('div', { className: 'field' }, el('label', { for: 'otaPauseIn' }, 'Auto-pause threshold (%)'), pauseIn)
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
    saveBtn.disabled = true;
    try {
      await apiRequest('/api/admin/ota-jobs', {
        method: 'POST',
        body: {
          releaseId: relIn.value,
          targetRing: ringIn.value,
          targetFarmId: farmIn.value || undefined,
          targetDeviceId: devIn.value.trim() || undefined,
          maintenanceWindow: winIn.value.trim() || undefined,
          autoPauseFailurePct: Number(pauseIn.value) || 15
        }
      });
      closeDialog('formModalDialog');
      showToast('OTA rollout job launched', 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: 'Launch staged OTA rollout', bodyNode: form, large: true });
}

/* --------------------------------------------------------------------------
   Sub-tab 2: System Health & Telemetry
   -------------------------------------------------------------------------- */
async function renderHealthTab(panel) {
  clear(panel);
  panel.appendChild(el('div', { className: 'panel' }, el('p', { className: 'mono-meta' }, 'Probing backend & Firestore latency…')));
  try {
    const h = await apiRequest('/api/admin/system-health');
    clear(panel);

    const fs = h.firestore || {};
    const wx = h.weather || {};
    const dl = h.downloads || {};
    const ev = h.appEvents || {};
    const creds = h.adminCredentials || {};

    const formatStatusText = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return '—';
      if (s === 'OPERATIONAL' || s === 'HEALTHY') return 'Operational';
      return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase().replace(/_/g, ' ');
    };
    const rttStatus = fs.latencyMs != null
      ? `${fmtInt(fs.latencyMs)} ms`
      : (fs.mode === 'LIVE_CLOUD_FIRESTORE' ? 'Quota / offline' : '—');
    const modeLabel = fs.mode === 'LIVE_CLOUD_FIRESTORE' ? 'Live Firestore' : (fs.mode || '—');

    panel.appendChild(el('div', { className: 'kpi-strip' },
      kpi('Service status', formatStatusText(h.status || 'HEALTHY'), `Uptime ${fmtDurationSec(h.uptimeSeconds)}`, true),
      kpi('Memory heap', h.memoryMb != null ? `${fmtNum(h.memoryMb, 1)} MB` : '—', `SSE clients: ${fmtInt(h.sseClients)}`),
      kpi('Firestore RTT', rttStatus, `${modeLabel} · ${fs.authProvider || '—'}`, true),
      kpi('Weather circuit', formatStatusText(wx.status), wx.lastError || (wx.failureCount ? `${fmtInt(wx.failureCount)} failures` : '0 failures'), true),
      kpi('APK downloads', fmtInt(dl.totalDownloads), 'Tracked marketing clicks'),
      kpi('App events', fmtInt(ev.total), `Admin sync: ${creds.username || '—'}`)
    ));

    const evMount = el('div');
    renderHorizontalBars(
      evMount,
      Object.entries(ev.byEventName || {}).map(([label, value]) => ({ label, value })),
      { emptyTitle: 'No app events recorded', emptyDesc: 'Event type distribution populates from Firestore appEvents.' }
    );

    const dlTable = createBulkTable({
      bulk: {
        resource: 'download_events',
        noun: ['download event', 'download events'],
        keyOf: (d) => ({ id: d.id }),
        labelOf: (d) => `${d.platform || 'android'} · ${d.timestamp || d.id}`,
        onDone: () => renderHealthTab(panel)
      },
      caption: 'Recent APK download events',
      columns: [
        { label: 'Platform', type: 'text' },
        { label: 'User agent', type: 'text' },
        { label: 'Timestamp', type: 'date' }
      ],
      emptyTitle: '0 recent download clicks',
      emptyDesc: 'Clicks on Download APK on the landing page record here.'
    });
    dlTable.setRows((dl.recentEvents || []).map(d => el('tr', null,
      el('td', { className: 'mono' }, d.platform || 'android'),
      el('td', { className: 'mono' }, el('span', { className: 'cell-truncate', title: d.userAgent || '' }, d.userAgent || '—')),
      el('td', { className: 'mono', dataset: { value: String(d.timestamp ? new Date(d.timestamp).getTime() : 0) } }, fmtDate(d.timestamp))
    )), dl.recentEvents || []);

    panel.appendChild(el('div', { className: 'grid-2' },
      el('div', { className: 'panel' },
        el('div', { className: 'panel-head' },
          el('h2', { className: 'panel-title' }, 'App event breakdown'),
          el('button', { type: 'button', className: 'btn btn-outline btn-xs', onClick: () => renderHealthTab(panel) }, 'Re-probe')
        ),
        evMount
      ),
      el('div', { className: 'panel' },
        el('div', { className: 'panel-head' },
          el('h2', { className: 'panel-title' }, 'Recent APK downloads')
        ),
        dlTable.region
      )
    ));
  } catch (err) {
    clear(panel);
    panel.appendChild(errorBox(`Failed to probe system health: ${err.message}`, () => renderHealthTab(panel)));
  }
}

function kpi(label, value, meta, compact = false) {
  return el('div', { className: 'kpi-cell' },
    el('div', { className: 'kpi-label' }, label),
    el('div', { className: compact ? 'kpi-value kpi-value--compact' : 'kpi-value' }, String(value ?? '—')),
    el('div', { className: 'kpi-meta' }, meta)
  );
}

/* --------------------------------------------------------------------------
   Sub-tab 3: Governance Settings (persisted to platformConfig/settings)
   -------------------------------------------------------------------------- */
async function renderSettingsTab(panel) {
  clear(panel);
  panel.appendChild(skeletonPanel({ lines: 6, label: 'Loading governance settings' }));

  try {
    const res = await apiRequest('/api/admin/settings');
    const s = res.settings || {};
    clear(panel);

    const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
    const overIn = el('input', { type: 'number', step: '0.1', min: '0', required: true, id: 'setOverBar', value: s.overpressureMaxBar ?? '' });
    const lowIn = el('input', { type: 'number', step: '0.1', min: '0', required: true, id: 'setLowBar', value: s.lowPressureMinBar ?? '' });
    const offIn = el('input', { type: 'number', min: '10', required: true, id: 'setOffSec', value: s.offlineThresholdSec ?? '' });
    const ackIn = el('input', { type: 'number', min: '5', required: true, id: 'setAckSec', value: s.ackTimeoutSec ?? '' });
    const failIn = el('input', { type: 'number', min: '1', required: true, id: 'setFailMin', value: s.failsafeMinutes ?? '' });
    const calIn = el('input', { type: 'number', min: '1', required: true, id: 'setCalDays', value: s.calibrationMaxAgeDays ?? '' });
    const aiCb = el('input', { type: 'checkbox', checked: Boolean(s.enableAiAutoSynergy) });
    const demoCb = el('input', { type: 'checkbox', checked: Boolean(s.allowDemoPersonas) });
    const maintCb = el('input', { type: 'checkbox', checked: Boolean(s.maintenanceMode) });
    const reasonIn = el('input', { type: 'text', id: 'setReason', placeholder: 'Audit reason for threshold adjustment' });

    const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Save platform settings');

    const form = el('form', { className: 'stack-form' },
      el('div', { className: 'form-grid-2' },
        el('div', { className: 'field' }, el('label', { for: 'setOverBar' }, 'Overpressure max (Bar)'), overIn),
        el('div', { className: 'field' }, el('label', { for: 'setLowBar' }, 'Low pressure min (Bar)'), lowIn),
        el('div', { className: 'field' }, el('label', { for: 'setOffSec' }, 'Device offline threshold (sec)'), offIn),
        el('div', { className: 'field' }, el('label', { for: 'setAckSec' }, 'Command ACK timeout (sec)'), ackIn),
        el('div', { className: 'field' }, el('label', { for: 'setFailMin' }, 'Max failsafe open timer (min)'), failIn),
        el('div', { className: 'field' }, el('label', { for: 'setCalDays' }, 'Spectrometer calibration max age (days)'), calIn)
      ),
      el('fieldset', { className: 'field-group' },
        el('legend', null, 'Platform feature switches'),
        el('div', { className: 'stack-form', style: 'gap:8px;' },
          el('label', { className: 'checkbox-row' }, aiCb, el('span', null, 'Enable AI closed-loop synergy engine')),
          el('label', { className: 'checkbox-row' }, demoCb, el('span', null, 'Allow demo/sandbox personas in non-production environments')),
          el('label', { className: 'checkbox-row' }, maintCb, el('span', null, 'Enable platform maintenance mode (read-only safety interlock)'))
        )
      ),
      el('div', { className: 'field' }, el('label', { for: 'setReason' }, 'Change reason'), reasonIn),
      errBox,
      el('div', { className: 'modal-footer' },
        el('span', { className: 'mono-meta' }, res.updatedAt ? `Last updated ${fmtDate(res.updatedAt)} by ${res.updatedBy || 'admin'}` : (res.configuredInDb ? 'Stored in Firestore' : 'Using default platform thresholds')),
        saveBtn
      )
    );

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errBox.hidden = true;
      saveBtn.disabled = true;
      try {
        await apiRequest('/api/admin/settings', {
          method: 'PUT',
          body: {
            overpressureMaxBar: Number(overIn.value),
            lowPressureMinBar: Number(lowIn.value),
            offlineThresholdSec: Number(offIn.value),
            ackTimeoutSec: Number(ackIn.value),
            failsafeMinutes: Number(failIn.value),
            calibrationMaxAgeDays: Number(calIn.value),
            enableAiAutoSynergy: aiCb.checked,
            allowDemoPersonas: demoCb.checked,
            maintenanceMode: maintCb.checked,
            reason: reasonIn.value.trim() || undefined
          }
        });
        showToast('Platform governance settings persisted', 'ok');
        renderSettingsTab(panel);
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        saveBtn.disabled = false;
      }
    });

    panel.appendChild(el('div', { className: 'panel' },
      el('div', { className: 'panel-head' },
        el('div', null,
          el('h2', { className: 'panel-title' }, 'Global platform governance thresholds'),
          el('p', { className: 'panel-note' }, 'Persisted in Firestore platformConfig/settings and audited on every update')
        )
      ),
      form
    ));
  } catch (err) {
    clear(panel);
    panel.appendChild(errorBox(`Failed to load governance settings: ${err.message}`, () => renderSettingsTab(panel)));
  }
}

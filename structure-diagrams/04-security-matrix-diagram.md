# RBAC Security Matrix

A permissions grid reads clearest as a table, not a node diagram — GitHub renders this natively too.

| Component | Superadmin | Farm Owner | Field Operator | Agronomist | Viewer |
|---|:---:|:---:|:---:|:---:|:---:|
| **Valve Actuation** 🔧 _(hardware)_ | Full | R/W | 🔒 **R/W — own farm only** | No access | No access |
| Irrigation Schedules | Full | R/W | R/W | Read | Read |
| Soil & Env Telemetry | Full | R/W | R/W | Read | Read |
| AI Analytics | Full | Read | Read | Read | Read |
| Admin Console _(RBAC)_ | Full | No access | No access | No access | No access |
| User Profiles _(PII)_ | Full | Own only | Own only | Own only | Own only |
| Device Bridge _(ESP32)_ | Full | No access | No access | No access | No access |
| Audit Logs _(append-only)_ | Read | No access | No access | No access | No access |

🔒 **Focal rule — the one access claim this diagram exists to make:** a Field Operator can actuate valves **only on the farm they're assigned to**, never cross-tenant. This is enforced server-side in `backend/middleware/authMiddleware.js` (`verifyFarmTenantAccess`) and in `firestore.rules`, and was the subject of the 2026-12-07 security audit.

**Legend:** Full = create/read/update/delete · R/W = read + write, no delete · Read = read-only · Own only = can read/write their own record, not others' · No access = request is rejected (401/403) regardless of how it's made.

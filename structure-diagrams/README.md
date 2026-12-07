# AgriSpectra Structure Diagrams

Five diagrams covering the system's architecture, data model, operational flow, security model, and recommended production topology — built for client submission.

| # | File | Diagram type | Shows |
|---|------|-------------|-------|
| 1 | `01-architecture-diagram.html` | Architecture | Client apps, Backend API, Firebase Cloud (Auth/Firestore/Functions), ESP32 fleet, and the planned Redis layer |
| 2 | `02-database-er-diagram.html` | ER / data model | The 8 core Firestore collections (farms, plots, commands, devices, irrigation logs, users, admin sessions, platform config) and how they relate |
| 3 | `03-system-flow-diagram.html` | Data flow | The closed-loop irrigation flow: field sensors → cloud analysis → farmer approval → valve actuation |
| 4 | `04-security-matrix-diagram.html` | DP security matrix | RBAC access matrix — which of 5 platform roles can access each of 8 sensitive components, with the tenant-scoped valve-control rule called out |
| 5 | `05-deployment-load-balancing-diagram.html` | Deployment | The **recommended** Stage-2 load-balanced production topology (not yet live), with Cloud Firestore called out as the remaining shared bottleneck |

## How to view

Open any `.html` file directly in a browser — each is a single self-contained file (no build step, no external assets besides one Google Fonts request for the editorial type system).

## Design system

Built with [diagram-design](https://github.com/cathrynlavery/diagram-design) (editorial HTML/SVG diagram skill, v2.6), re-skinned from its generic default palette to this project's actual brand colors (`tailwind.config.js`: cream / agriGreen / agriEarth / crimsonCoral / slateGraphite). The color mapping and contrast verification are documented inline in that skill's `style-guide.md`. Typography (Instrument Serif / Geist / Geist Mono) is the skill's own editorial type system and was kept as-is — only colors were re-skinned.

Every diagram was validated against the skill's own `self_check.py` (accessible-SVG contract, text-overflow, single-file safety) and `verify_geometry.py` (connector routing, label-mask collisions, overlap detection) before being committed, and rendered to PNG via Playwright for a visual pass.

## Regenerating or editing

Each diagram was produced by a small Python generator (not checked into this repo) that emits the final self-contained HTML directly, since two of the five types (`data flow`, `dp security matrix`) are formally parametric in the skill and the other three were hand-authored following its layout grammar. To change content: edit the relevant `.html` file's SVG directly, or ask for a regeneration with updated inputs — in both cases, re-run the skill's `self_check.py` and `verify_geometry.py` against the result before treating it as final.

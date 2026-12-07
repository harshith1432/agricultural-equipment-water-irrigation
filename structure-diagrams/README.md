# AgriSpectra Structure Diagrams

Five diagrams covering the system's architecture, data model, operational flow, security model, and recommended production topology — rendered natively on GitHub (Mermaid + Markdown), the same way the main `README.md`'s architecture diagram renders. Just click a file below to view it.

| # | File | Shows |
|---|------|-------|
| 1 | [`01-architecture-diagram.md`](01-architecture-diagram.md) | Client apps, Backend API, Firebase Cloud (Auth/Firestore/Functions), ESP32 fleet, and the planned Redis layer |
| 2 | [`02-database-er-diagram.md`](02-database-er-diagram.md) | The core Firestore collections (farms, plots, commands, devices, irrigation logs, users) and how they relate |
| 3 | [`03-system-flow-diagram.md`](03-system-flow-diagram.md) | The closed-loop irrigation flow: field sensors → cloud analysis → farmer approval → valve actuation |
| 4 | [`04-security-matrix-diagram.md`](04-security-matrix-diagram.md) | RBAC access matrix — which of 5 platform roles can access each of 8 sensitive components, with the tenant-scoped valve-control rule called out |
| 5 | [`05-deployment-load-balancing-diagram.md`](05-deployment-load-balancing-diagram.md) | The **recommended** Stage-2 load-balanced production topology (not yet live), with Cloud Firestore called out as the remaining shared bottleneck |

## Why Markdown instead of HTML

GitHub renders [Mermaid](https://mermaid.js.org/) code fences and Markdown tables directly in the file view — no download, no opening a browser file separately. An earlier version of these diagrams used a custom-branded HTML/SVG design system; it looked sharper but only rendered if you opened the file locally. These are plain Mermaid/Markdown, same style as the architecture diagram already in the project root `README.md`, so they're viewable the instant you click the file on GitHub.

## Editing

Each `.md` file is a single Mermaid ` ```mermaid ` fence (or a plain table for the security matrix, since a permissions grid reads clearer as a table than as a node graph). Edit the fence directly — GitHub's preview updates automatically on the next commit. No build step, no generator script, no external tooling.

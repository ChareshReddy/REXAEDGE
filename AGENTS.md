# RexaEdge Project Rules

## Core Frontend Architecture & UI Guidelines

1. **shadcn/ui Base**:
   - Use components from `frontend/src/components/ui/` as the foundational component library.
   - Follow official shadcn/ui composition and patterns.

2. **Design Tokens Only**:
   - All colors, font families, font sizes, spacing, shadows, and radii must come strictly from design tokens defined in `frontend/src/tokens.css` (or CSS variables mapped to them).
   - No hardcoded hex values (`#...`), rgb/rgba values, or arbitrary pixel values in components or CSS overrides.

3. **Scoped CSS Only & No Bare Element Selectors**:
   - All custom CSS must be strictly scoped (e.g., component classes with prefixes like `.rx-`, `.sap-`, `.fl-`, or CSS modules).
   - Never use bare element selectors (e.g., `input`, `button`, `label`, `table`, `select`, `::placeholder`) at the root or global level.

4. **Modal & Popup Behavior**:
   - Popups and modals must NEVER close on outside/backdrop click.
   - Popups close only via explicit user action (Close/Cancel button, Esc key, or completed form action).

5. **Follow Installed Agent Skills**:
   - Adhere to the guidance in `.agents/skills/`:
     - `shadcn`: CLI usage, component installation, and Radix/Tailwind patterns.
     - `frontend-design`: Purposeful enterprise typography, intentional palette, no generic AI-look tells.
     - `web-design-guidelines`: Web interface quality, accessibility, touch targets, and contrast.
     - `vercel-react-best-practices`: Performance optimization, re-render avoidance, and bundle size discipline.

6. **BOM Hub Card Layout**:
   - The BOM management hub uses the card layout; do not change it unless explicitly asked.

## Server Management Roles, Permissions & BOM Locking
- **Admin-Managed Servers & Assignment**: Administrators can add, edit, disable, and delete admin-managed SAP servers (`owner_type: 'admin'`) and assign or revoke users (`server_assignments`). Assigned users receive **use-only access** (can run BOM actions, test the stored connection without body overrides, and set as personal default; cannot edit, delete, or view credentials). Shared admin-managed servers execute SAP actions under their stored SAP user (`Runs as SAP user X`).
- **Private User-Owned Servers**: Users can add, edit, test, and delete their own personal SAP servers (`owner_type: 'user'`). Personal servers are strictly private to the owner (`404` isolation for other users and admins; admins only see read-only per-user personal server counts, never hosts or credentials).
- **Credentials & Per-Action Permissions**: Server SAP passwords are encrypted at rest with AES-256-GCM and are never returned in any API response or log. Per-action permissions remain removed; SAP's own authorizations for the server's stored SAP credentials apply.
- **BOM Lock Leases Keyed by SAP System Identity**: Lock leases are keyed by SAP system identity (`(normalized host/router + system number + client) + BOM key`), NOT by server ID. Multiple users with different server records pointing to the same SAP system—or sharing an admin-managed server—block each other on the same BOM. Best-effort normalization applies (the same system reached through different hostnames or IPs may not match).

import React from 'react';
import {
  Layers,
  Eye,
  Pencil,
  Copy,
  FileSpreadsheet,
  ShieldCheck,
  Trash2,
  PlusSquare,
  FilePlus,
  FolderPlus,
  Files,
  FileEdit,
  Search
} from 'lucide-react';
import { hasCardPermission } from '@shared/modules.js';
import { Button } from './ui/button';
import './ModuleHub.css';

const ICONS = {
  Layers,
  Eye,
  Pencil,
  Copy,
  FileSpreadsheet,
  ShieldCheck,
  Trash2,
  PlusSquare,
  FilePlus,
  FolderPlus,
  Files,
  FileEdit
};

/** Operation groups, in display order. Each registry sub-app names its intent. */
const INTENT_GROUPS = [
  { key: 'build', title: 'Build and change', hint: 'Writes to SAP' },
  { key: 'lookup', title: 'Look up', hint: 'Read only' },
  { key: 'remove', title: 'Remove', hint: 'Cannot be undone' }
];

function opIntent(op) {
  if (op.intent) return op.intent;
  if (op.danger) return 'remove';
  return 'build';
}

/**
 * The page for one module: its operations grouped by what they do to SAP,
 * rendered as responsive cards with Single / Bulk entry points, and an optional side panel.
 */
export default function ModuleHub({
  module,
  userRole,
  userPermissions,
  enabledModules = [],
  onOpenAction,
  aside = null
}) {
  const moduleEnabled = userRole === 'admin' || enabledModules.includes(module.key);
  const ops = moduleEnabled
    ? (module.subApps || []).filter((op) => hasCardPermission(op, userPermissions, userRole))
    : [];

  const groups = INTENT_GROUPS
    .map((g) => ({ ...g, ops: ops.filter((op) => opIntent(op) === g.key) }))
    .filter((g) => g.ops.length > 0);

  // Every action the user can open here, so the side panel only offers what they can use
  const permittedActions = new Set();
  ops.forEach((op) => {
    if (op.action) permittedActions.add(op.action);
    (op.children || [])
      .filter((child) => hasCardPermission(child, userPermissions, userRole))
      .forEach((child) => child.action && permittedActions.add(child.action));
  });
  const asideContent = typeof aside === 'function' ? aside(permittedActions) : aside;

  const actionsFor = (op) => {
    if (op.isGroup) {
      return (op.children || [])
        .filter((child) => hasCardPermission(child, userPermissions, userRole))
        .map((child) => {
          const isBulk = /bulk/i.test(child.id) || /bulk/i.test(child.action || '');
          return {
            key: child.id,
            label: isBulk ? 'Bulk upload' : 'Single',
            ariaLabel: `${child.title}`,
            variant: isBulk ? 'secondary' : 'primary',
            action: child.action
          };
        });
    }
    const isRemove = opIntent(op) === 'remove';
    const isLookup = opIntent(op) === 'lookup';
    return [{
      key: op.id,
      label: 'Open',
      ariaLabel: `Open ${op.title}`,
      variant: isLookup || isRemove ? 'secondary' : 'primary',
      danger: isRemove,
      action: op.action
    }];
  };

  return (
    <div className="rx-hub">
      <div className="rx-hub-main">
        {groups.length === 0 && (
          <div className="rx-hub-card rx-hub-empty">
            No operations of this module are available to you on this server.
          </div>
        )}
        {groups.map((group) => (
          <section key={group.key} className="rx-hub-group" aria-labelledby={`rx-hub-group-${group.key}`}>
            <div className="rx-hub-group-head">
              <h2 id={`rx-hub-group-${group.key}`} className="rx-hub-card-title rx-hub-group-title">{group.title}</h2>
              <span className="rx-hub-card-hint rx-hub-group-hint">{group.hint}</span>
            </div>
            <div className="rx-hub-card-grid">
              {group.ops.map((op) => {
                const Icon = ICONS[op.iconName] || Search;
                const isRemove = group.key === 'remove' || Boolean(op.danger);
                const actions = actionsFor(op);
                return (
                  <article
                    key={op.id}
                    className={`rx-hub-op-card ${isRemove ? 'rx-hub-op-card-danger' : ''}`}
                    aria-labelledby={`rx-hub-op-title-${op.id}`}
                  >
                    <div className="rx-hub-op-top-row">
                      <div className={`rx-hub-op-icon ${isRemove ? 'rx-hub-op-icon-danger' : ''}`} aria-hidden="true">
                        <Icon size={24} strokeWidth={1.8} />
                      </div>
                      {isRemove && (
                        <span className="rx-hub-destructive-badge">
                          Destructive
                        </span>
                      )}
                    </div>
                    <div className="rx-hub-op-body">
                      <h3 id={`rx-hub-op-title-${op.id}`} className="rx-hub-op-title">{op.title}</h3>
                      <p className="rx-hub-op-desc">{op.hubDesc || op.desc}</p>
                    </div>
                    <div className="rx-hub-op-actions">
                      {actions.map((a) => (
                        <Button
                          key={a.key}
                          type="button"
                          size="sm"
                          variant={a.variant}
                          className={a.danger ? 'rx-hub-btn-danger' : undefined}
                          aria-label={a.ariaLabel}
                          onClick={() => a.action && onOpenAction(a.action)}
                        >
                          {a.label}
                        </Button>
                      ))}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        ))}
      </div>
      {asideContent && <aside className="rx-hub-aside">{asideContent}</aside>}
    </div>
  );
}

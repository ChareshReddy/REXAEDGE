/**
 * Turns raw audit-log rows (action like "bom.change") into readable labels
 * for Home's Recent activity and the My activity page.
 */

const AREA_LABELS = {
  bom: 'BOM',
  auth: 'Account',
  admin: 'Admin',
  servers: 'Servers',
  server: 'Servers'
};

const ACTION_LABELS = {
  'bom.display': 'Display',
  'bom.create': 'Create',
  'bom.create_bulk': 'Bulk create',
  'bom.copy': 'Copy',
  'bom.copy_bulk': 'Bulk copy',
  'bom.change': 'Change',
  'bom.delete': 'Delete',
  'bom.validate': 'Validate',
  'bom.alternatives': 'Alternatives lookup',
  'auth.login': 'Signed in',
  'auth.logout': 'Signed out',
  'auth.login_failed': 'Sign-in failed',
  'auth.login_locked': 'Sign-in blocked',
  'auth.account_locked': 'Account locked',
  'auth.password_changed': 'Password changed'
};

function humanize(text) {
  const clean = String(text || '').replace(/[_.-]+/g, ' ').trim();
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : 'Activity';
}

export function activityArea(entry = {}) {
  const prefix = String(entry.action || '').split('.')[0] || entry.feature || '';
  return AREA_LABELS[prefix] || AREA_LABELS[entry.feature] || humanize(prefix || entry.feature);
}

export function activityLabel(entry = {}) {
  const action = String(entry.action || '');
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  const parts = action.split('.');
  return humanize(parts.length > 1 ? parts.slice(1).join(' ') : action);
}

/** "16:51" for today, "26 Nov, 16:51" for earlier dates. */
export function formatActivityTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return time;
  const day = date.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return `${day}, ${time}`;
}

const JOB_TYPE_LABELS = {
  create_preflight: 'Bulk create check',
  create_bulk: 'Bulk create',
  copy_validate: 'Bulk copy check',
  copy_bulk: 'Bulk copy'
};

export function jobTypeLabel(type) {
  return JOB_TYPE_LABELS[type] || humanize(type);
}

/** Maps a bulk job status to a badge tone and readable text. */
export function jobStatusInfo(job = {}) {
  const status = String(job.status || '').toUpperCase();
  if (status === 'RUNNING' || status === 'QUEUED') {
    return { tone: 'info', text: status === 'QUEUED' ? 'Queued' : 'Running', running: true };
  }
  if (status === 'COMPLETED') {
    return job.failedCount > 0
      ? { tone: 'warning', text: 'Done with errors', running: false }
      : { tone: 'success', text: 'Done', running: false };
  }
  if (status === 'CANCELLED') return { tone: 'neutral', text: 'Cancelled', running: false };
  if (status === 'INTERRUPTED') return { tone: 'warning', text: 'Interrupted', running: false };
  return { tone: 'danger', text: 'Failed', running: false };
}

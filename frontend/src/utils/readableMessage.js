/**
 * Turns technical SAP / RFC text into sentences a business user can act on.
 * Used for every toast, every API error (friendlyError.js) and screens that show SAP text directly.
 * Text that is already plain passes through unchanged, apart from internal table names.
 */

const RULES = [
  {
    test: /invalid JWT|jwt (expired|malformed)|token is expired|token has invalid claims|session expired|status code 401|SESSION_EXPIRED|AUTH_REQUIRED/i,
    text: 'Your session has expired. Please sign in again.'
  },
  {
    test: /status code 403/i,
    text: 'You do not have access to this. Ask your administrator if you need it.'
  },
  {
    test: /status code 404/i,
    text: 'RexaEdge could not find what you asked for. Refresh the page and try again.'
  },
  {
    test: /status code 429/i,
    text: 'Too many requests in a short time. Please wait a moment and try again.'
  },
  {
    test: /status code 5\d\d/i,
    text: 'The RexaEdge server had a problem. Please try again; if it keeps happening, contact support.'
  },
  {
    test: /\bSAIS\b|DB_Error|OPTION_NOT_VALID|FIELD_NOT_VALID|DATA_BUFFER_EXCEEDED|SQL_ERROR/i,
    text: 'SAP could not complete the data lookup. This is a problem in RexaEdge, not in your data. Please try again; if it keeps happening, contact support.'
  },
  {
    test: /RFC_LOGON_FAILURE|name or password is incorrect|password logon no longer possible|user is locked|SAP_LOGIN_FAILED/i,
    text: 'SAP login failed. Check the SAP user and password for this server in My Servers.'
  },
  {
    test: /no authori[sz]ation|not authori[sz]ed|NOT_AUTHORIZED|authority-check/i,
    text: 'Your SAP user is not allowed to do this. Ask your SAP team for the missing authorization.'
  },
  {
    test: /RFC_COMMUNICATION_FAILURE|partner .* not reached|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|socket (reset|hang up)|connection (refused|reset|closed)/i,
    text: "RexaEdge can't reach the SAP server right now. Check that the server is online and your network or VPN is connected, then try again."
  },
  {
    test: /ETIMEDOUT|RFC_CALL_TIMEOUT|timed? ?out/i,
    text: 'SAP took too long to answer. Please try again in a moment.'
  },
  {
    test: /TABLE_NOT_AVAILABLE|table .* not (available|active)/i,
    text: 'This SAP system does not have the data this step needs.'
  },
  {
    test: /FU_NOT_FOUND|function module .* not (found|exist)|FUNCTION_NOT_FOUND/i,
    text: 'A function this step needs is not installed on this SAP system. Ask your SAP team.'
  }
];

// Internal SAP table / field names in parentheses, e.g. "(MARA)", "(MARA-MEINS)", "(T001L)"
const TABLE_TAG = /\s*\((?:MARA|MARC|MARM|MAKT|MAST|STKO|STPO|STAS|T001L|T001W|T415S|TFDIR|FSH_BOM_VD)(?:-[A-Z]+)?\)/g;

export function readableMessage(raw) {
  if (raw === null || raw === undefined) return raw;
  if (typeof raw !== 'string') return raw;
  let text = raw.trim();
  if (!text) return text;

  for (const rule of RULES) {
    if (rule.test.test(text)) return rule.text;
  }

  // "ID:CS Type:E Number:123 Some text" -> "Some text"
  text = text.replace(/^ID:\s*\S+\s+Type:\s*[A-Z]\s+Number:\s*\d+\s*/i, '');
  text = text.replace(TABLE_TAG, '');
  text = text.replace(/\(STLAN=(\w+)\)/g, '(usage $1)');
  text = text.replace(/\s*—?\s*skipped \(strict no-overwrite\)/i, ' — skipped, because existing BOMs are never overwritten');
  text = text.replace(/\bPre-?flight\b/gi, 'Validation');
  return text.trim();
}

/** Same as readableMessage for a list of strings or { text } objects. */
export function readableMessages(list) {
  if (!Array.isArray(list)) return list;
  return list.map((m) => (typeof m === 'string' ? readableMessage(m) : m && typeof m === 'object' && typeof m.text === 'string' ? { ...m, text: readableMessage(m.text) } : m));
}

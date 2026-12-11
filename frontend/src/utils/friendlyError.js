/**
 * Frontend Friendly Error Utility
 *
 * Normalizes API error responses and Axios errors into a consistent format:
 * { code, title, message, hint, errorRef, retryable }
 * Messages are passed through readableMessage, so raw SAP codes never reach the screen.
 */
import { readableMessage } from './readableMessage.js';

function stripLeadingEmoji(str) {
  if (typeof str !== 'string') return str;
  return str.replace(/^[\u274C\u274E\u26A0\uFE0F\u2705\u2714\u2716\u2747\uD83C-\uDBFF\uDC00-\uDFFF\s]+/u, '').trim();
}

export function extractErrorInfo(err, fallbackMessage = 'An error occurred') {
  const info = extractErrorInfoRaw(err, fallbackMessage);
  return { ...info, message: readableMessage(info.message) };
}

function extractErrorInfoRaw(err, fallbackMessage = 'An error occurred') {
  if (!err) {
    return {
      code: 'UNKNOWN',
      title: 'Error',
      message: fallbackMessage,
      hint: null,
      errorRef: null,
      retryable: true
    };
  }

  // 1. If err is already a friendly object
  if (err && typeof err === 'object' && !err.response && !err.isAxiosError && (err.title || err.code || err.hint)) {
    const rawMsg = stripLeadingEmoji(err.message || err.error || fallbackMessage);
    const execMatch = typeof rawMsg === 'string' ? rawMsg.match(/^execution failed:\s*(.*)/i) : null;
    let resolvedTitle = stripLeadingEmoji(execMatch ? 'Execution failed' : (err.title || 'Error'));
    let resolvedMsg = execMatch ? (execMatch[1].trim() || 'Operation failed') : rawMsg;

    const lowerRaw = String(resolvedMsg || '').toLowerCase();
    if (err.code === 'BDC_RECORDING_REQUIRED' || lowerRaw.includes('bdc_recording_required') || lowerRaw.includes('pending shdb recording')) {
      console.warn('[friendlyError] BDC_RECORDING_REQUIRED technical details:', rawMsg);
      resolvedTitle = 'Action not supported on this SAP screen';
      resolvedMsg = rawMsg && !lowerRaw.includes('pending shdb recording')
        ? rawMsg
        : 'This operation is not supported by the current SAP CS02 screen recording.';
    }

    const isSapLock = err.code === 'BOM_LOCKED' || lowerRaw.includes('locked in sap');
    return {
      code: err.code || (execMatch ? 'EXECUTION_FAILED' : 'UNKNOWN'),
      title: isSapLock ? 'BOM locked' : resolvedTitle,
      message: resolvedMsg,
      hint: err.hint || null,
      errorRef: err.error_ref || err.errorRef || null,
      retryable: isSapLock ? false : (err.retryable !== false)
    };
  }

  // 2. Structured API error payload from backend (via sendFriendlyError)
  const data = err.response?.data;
  if (data && typeof data === 'object') {
    let rawMsg = data.message || (typeof data.error === 'string' ? data.error : null) || data.reply || fallbackMessage;
    rawMsg = stripLeadingEmoji(rawMsg);
    const execMatch = typeof rawMsg === 'string' ? rawMsg.match(/^execution failed:\s*(.*)/i) : null;
    let resolvedTitle = stripLeadingEmoji(
      execMatch
        ? 'Execution failed'
        : (data.title || (data.code === 'VALIDATION_ERROR' ? 'Validation notice' : 'Error'))
    );
    let resolvedMsg = execMatch ? (execMatch[1].trim() || 'Operation failed') : rawMsg;

    const lowerRaw = String(resolvedMsg || '').toLowerCase();
    const isSapLock = data.code === 'BOM_LOCKED' || lowerRaw.includes('locked in sap');
    if (lowerRaw.includes('incompatible call rejected') || lowerRaw.includes('2295840') || lowerRaw.includes('incompatible function')) {
      resolvedTitle = 'Change BOM not enabled';
      resolvedMsg = 'Your SAP system does not allow Change BOM from RexaEdge yet. Ask your SAP team to enable it.';
    } else if (data.code === 'BDC_RECORDING_REQUIRED' || lowerRaw.includes('bdc_recording_required') || lowerRaw.includes('pending shdb recording')) {
      console.warn('[friendlyError] BDC_RECORDING_REQUIRED technical details:', rawMsg);
      resolvedTitle = 'Action not supported on this SAP screen';
      resolvedMsg = rawMsg && !lowerRaw.includes('pending shdb recording')
        ? rawMsg
        : 'This operation is not supported by the current SAP CS02 screen recording.';
    } else if (isSapLock) {
      resolvedTitle = 'BOM locked';
    }

    return {
      code: data.code || (execMatch ? 'EXECUTION_FAILED' : 'UNKNOWN'),
      title: resolvedTitle,
      message: resolvedMsg,
      hint: data.hint || null,
      errorRef: data.error_ref || data.errorRef || null,
      retryable: isSapLock ? false : (data.retryable !== undefined ? Boolean(data.retryable) : true)
    };
  }

  // 3. String error response
  if (typeof data === 'string' && data.trim()) {
    const cleanStr = stripLeadingEmoji(data.trim());
    const lowerClean = cleanStr.toLowerCase();
    if (lowerClean.includes('incompatible call rejected') || lowerClean.includes('2295840') || lowerClean.includes('incompatible function')) {
      return {
        code: 'SAP_NOT_AVAILABLE',
        title: 'Change BOM not enabled',
        message: 'Your SAP system does not allow Change BOM from RexaEdge yet. Ask your SAP team to enable it.',
        hint: null,
        errorRef: null,
        retryable: false
      };
    }
    const execMatch = cleanStr.match(/^execution failed:\s*(.*)/i);
    return {
      code: execMatch ? 'EXECUTION_FAILED' : 'UNKNOWN',
      title: execMatch ? 'Execution failed' : 'Error',
      message: execMatch ? (execMatch[1].trim() || 'Operation failed') : cleanStr,
      hint: null,
      errorRef: null,
      retryable: true
    };
  }

  // 4. Raw client-side network error (offline, refused, timeout)
  const clientMsg = String(err.message || '').toLowerCase();
  if (clientMsg.includes('network error') || err.code === 'ERR_NETWORK' || clientMsg.includes('timeout')) {
    return {
      code: 'SAP_UNREACHABLE',
      title: 'SAP server not reachable',
      message: "RexaEdge can't connect to the selected SAP server right now.",
      hint: 'Check that the server is online and your network or VPN is connected, then try again. If it continues, contact your administrator.',
      errorRef: null,
      retryable: true
    };
  }

  // 5. String passed as error
  if (typeof err === 'string') {
    const cleanStr = stripLeadingEmoji(err);
    const execMatch = cleanStr.match(/^execution failed:\s*(.*)/i);
    return {
      code: execMatch ? 'EXECUTION_FAILED' : 'UNKNOWN',
      title: execMatch ? 'Execution failed' : 'Error',
      message: execMatch ? (execMatch[1].trim() || 'Operation failed') : cleanStr,
      hint: null,
      errorRef: null,
      retryable: true
    };
  }

  const rawFallback = stripLeadingEmoji(err.message || fallbackMessage);
  const execMatch = typeof rawFallback === 'string' ? rawFallback.match(/^execution failed:\s*(.*)/i) : null;
  return {
    code: execMatch ? 'EXECUTION_FAILED' : 'UNKNOWN',
    title: execMatch ? 'Execution failed' : 'Error',
    message: execMatch ? (execMatch[1].trim() || 'Operation failed') : rawFallback,
    hint: null,
    errorRef: null,
    retryable: true
  };
}

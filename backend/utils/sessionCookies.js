/**
 * Session cookies shared by the login route and the auth middleware.
 * The Supabase access token expires after about an hour; the refresh token lets the
 * backend renew it silently, so users are not thrown out mid-work.
 */
export const ACCESS_COOKIE_NAME = 'sb_access_token';
export const LEGACY_COOKIE_NAME = 'sap_session_id';
export const REFRESH_COOKIE_NAME = 'sb_refresh_token';
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export function getSessionCookieOptions() {
  const isSecure = process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'strict',
    maxAge: SESSION_TTL_MS,
    path: '/'
  };
}

export function setSessionCookies(res, session) {
  if (!res?.cookie || !session?.access_token) return;
  const opts = getSessionCookieOptions();
  res.cookie(LEGACY_COOKIE_NAME, session.access_token, opts);
  res.cookie(ACCESS_COOKIE_NAME, session.access_token, opts);
  if (session.refresh_token) res.cookie(REFRESH_COOKIE_NAME, session.refresh_token, opts);
}

export const SESSION_EXPIRED_MESSAGE = 'Your session has expired. Please sign in again.';

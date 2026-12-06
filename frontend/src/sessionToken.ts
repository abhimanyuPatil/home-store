export const SESSION_TOKEN_KEY = 'home-store-session-token';
export const SESSION_USER_KEY = 'home-store-session-user';

export const SESSION_EXPIRED_MESSAGE =
  'Your session has expired. Please sign in again.';

export const tokenExpiryMs = (token: string): number | null => {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const decoded = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    ) as { exp?: number };
    return decoded.exp ? decoded.exp * 1000 : null;
  } catch {
    return null;
  }
};

export const isValidSessionToken = (token: string | null): boolean => {
  const expiry = token ? tokenExpiryMs(token) : null;
  return Boolean(token && expiry && expiry > Date.now());
};

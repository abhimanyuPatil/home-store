import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

import { exchangeAuthSession } from './api';
import type { AuthUser } from './types';
import {
  isValidSessionToken,
  SESSION_EXPIRED_MESSAGE,
  SESSION_TOKEN_KEY,
  SESSION_USER_KEY,
} from './sessionToken';

type AuthContextValue = {
  token: string | null;
  user: AuthUser | null;
  isAuthenticated: boolean;
  sessionExpiredNotice: string | null;
  completeSignIn: (idToken: string) => Promise<void>;
  signOut: () => void;
  handleUnauthorized: () => void;
  clearSessionExpiredNotice: () => void;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

const readStoredUser = (): AuthUser | null => {
  const raw = localStorage.getItem(SESSION_USER_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AuthUser;
    if (
      typeof parsed?.id === 'string' &&
      typeof parsed?.mobileNumber === 'string'
    ) {
      return parsed;
    }
  } catch {
    // Malformed cached user — drop it.
  }
  localStorage.removeItem(SESSION_USER_KEY);
  return null;
};

const persistSession = (token: string, user: AuthUser) => {
  localStorage.setItem(SESSION_TOKEN_KEY, token);
  localStorage.setItem(SESSION_USER_KEY, JSON.stringify(user));
};

const clearPersistedSession = () => {
  localStorage.removeItem(SESSION_TOKEN_KEY);
  localStorage.removeItem(SESSION_USER_KEY);
};

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [token, setToken] = useState<string | null>(() => {
    const stored = localStorage.getItem(SESSION_TOKEN_KEY);
    if (isValidSessionToken(stored)) return stored;
    if (stored) clearPersistedSession();
    return null;
  });
  const [user, setUser] = useState<AuthUser | null>(() => {
    const stored = localStorage.getItem(SESSION_TOKEN_KEY);
    if (!isValidSessionToken(stored)) return null;
    return readStoredUser();
  });
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState<
    string | null
  >(null);

  const clearSession = useCallback(() => {
    clearPersistedSession();
    setToken(null);
    setUser(null);
  }, []);

  const completeSignIn = useCallback(async (idToken: string) => {
    const session = await exchangeAuthSession(idToken);
    persistSession(session.token, session.user);
    setToken(session.token);
    setUser(session.user);
    setSessionExpiredNotice(null);
  }, []);

  const signOut = useCallback(() => {
    clearSession();
    setSessionExpiredNotice(null);
  }, [clearSession]);

  const handleUnauthorized = useCallback(() => {
    clearSession();
    setSessionExpiredNotice(SESSION_EXPIRED_MESSAGE);
  }, [clearSession]);

  const clearSessionExpiredNotice = useCallback(() => {
    setSessionExpiredNotice(null);
  }, []);

  useEffect(() => {
    if (token && !isValidSessionToken(token)) {
      handleUnauthorized();
    }
  }, [handleUnauthorized, token]);

  const value = useMemo(
    () => ({
      token,
      user,
      isAuthenticated: isValidSessionToken(token),
      sessionExpiredNotice,
      completeSignIn,
      signOut,
      handleUnauthorized,
      clearSessionExpiredNotice,
    }),
    [
      clearSessionExpiredNotice,
      completeSignIn,
      handleUnauthorized,
      sessionExpiredNotice,
      signOut,
      token,
      user,
    ],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider.');
  return context;
};

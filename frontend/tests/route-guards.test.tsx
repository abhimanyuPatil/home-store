import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../src/App';
import { createApiClient } from '../src/api';
import { AuthProvider, useAuth } from '../src/auth';
import {
  SESSION_EXPIRED_MESSAGE,
  SESSION_TOKEN_KEY,
  SESSION_USER_KEY,
} from '../src/sessionToken';

vi.mock('../src/pages/InventoryPage', () => ({
  InventoryPage: ({ mode }: { mode: string }) => (
    <div data-testid="inventory-page">Inventory {mode}</div>
  ),
}));

vi.mock('../src/pages/StoragePage', () => ({
  StoragePage: () => <div data-testid="storage-page">Storage</div>,
}));

vi.mock('../src/pages/SupplyFormPage', () => ({
  SupplyFormPage: () => <div data-testid="supply-form-page">Supply form</div>,
}));

const token = (expiry: number) => {
  const payload = btoa(JSON.stringify({ exp: expiry })).replace(/=/g, '');
  return `header.${payload}.signature`;
};

const validSessionToken = () => token(Date.now() / 1000 + 30 * 24 * 60 * 60);
const expiredSessionToken = () => token(Date.now() / 1000 - 60);

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <App />
      </AuthProvider>
    </MemoryRouter>,
  );

const UnauthorizedProbe = () => {
  const { handleUnauthorized, isAuthenticated } = useAuth();
  return (
    <div>
      <p data-testid="auth-state">
        {isAuthenticated ? 'authenticated' : 'anonymous'}
      </p>
      <button type="button" onClick={handleUnauthorized}>
        Simulate 401
      </button>
    </div>
  );
};

describe('protected route guards', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it.each([
    '/',
    '/backup',
    '/out-of-stock',
    '/storage',
    '/supplies/new',
    '/supplies/123/edit',
    '/unknown-deep-link',
  ])(
    'redirects unauthenticated visits to %s toward the mobile sign-in screen',
    (path) => {
      renderAt(path);

      expect(
        screen.getByRole('heading', { name: /sign in/i }),
      ).toBeInTheDocument();
      expect(screen.getByText('+91')).toBeInTheDocument();
      expect(screen.queryByTestId('inventory-page')).not.toBeInTheDocument();
      expect(screen.queryByTestId('storage-page')).not.toBeInTheDocument();
      expect(screen.queryByTestId('supply-form-page')).not.toBeInTheDocument();
    },
  );

  it('redirects authenticated visits to /sign-in toward primary inventory', () => {
    localStorage.setItem(SESSION_TOKEN_KEY, validSessionToken());

    renderAt('/sign-in');

    expect(screen.getByTestId('inventory-page')).toHaveTextContent(
      'Inventory primary',
    );
    expect(
      screen.queryByRole('heading', { name: /sign in/i }),
    ).not.toBeInTheDocument();
  });

  it('renders protected inventory for an authenticated session', () => {
    localStorage.setItem(SESSION_TOKEN_KEY, validSessionToken());

    renderAt('/backup');

    expect(screen.getByTestId('inventory-page')).toHaveTextContent(
      'Inventory backup',
    );
  });
});

describe('device-local logout', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('clears the local session and returns to sign-in without calling a logout API', async () => {
    localStorage.setItem(SESSION_TOKEN_KEY, validSessionToken());
    localStorage.setItem(
      SESSION_USER_KEY,
      JSON.stringify({ id: 'user-1', mobileNumber: '+919876543210' }),
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const user = userEvent.setup();

    renderAt('/');

    expect(screen.getByTestId('inventory-page')).toBeInTheDocument();

    const logoutButtons = screen.getAllByRole('button', { name: /log out/i });
    expect(logoutButtons.length).toBeGreaterThanOrEqual(1);
    await user.click(logoutButtons[0]!);

    expect(
      await screen.findByRole('heading', { name: /sign in/i }),
    ).toBeInTheDocument();
    expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull();
    expect(localStorage.getItem(SESSION_USER_KEY)).toBeNull();
    expect(screen.queryByTestId('inventory-page')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('session expiry recovery', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('invokes onUnauthorized and rejects when a protected API returns 401', async () => {
    const sessionToken = validSessionToken();
    localStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'UNAUTHORIZED', message: 'invalid token' },
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const onUnauthorized = vi.fn(() => {
      localStorage.removeItem(SESSION_TOKEN_KEY);
    });
    const api = createApiClient(
      () => localStorage.getItem(SESSION_TOKEN_KEY),
      onUnauthorized,
    );

    await expect(api.listLocations()).rejects.toMatchObject({
      status: 401,
      error: { message: SESSION_EXPIRED_MESSAGE },
    });
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull();
  });

  it('clears a stale JWT before calling the API and reports unauthorized', async () => {
    localStorage.setItem(SESSION_TOKEN_KEY, expiredSessionToken());
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const onUnauthorized = vi.fn(() => {
      localStorage.removeItem(SESSION_TOKEN_KEY);
    });
    const api = createApiClient(
      () => localStorage.getItem(SESSION_TOKEN_KEY),
      onUnauthorized,
    );

    await expect(api.listLocations()).rejects.toMatchObject({
      status: 401,
      error: { message: SESSION_EXPIRED_MESSAGE },
    });
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull();
  });

  it('redirects to sign-in and shows a clear re-auth prompt after unauthorized recovery', async () => {
    localStorage.setItem(SESSION_TOKEN_KEY, validSessionToken());
    const user = userEvent.setup();

    render(
      <MemoryRouter initialEntries={['/']}>
        <AuthProvider>
          <UnauthorizedProbe />
          <App />
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(screen.getByTestId('auth-state')).toHaveTextContent('authenticated');
    expect(screen.getByTestId('inventory-page')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /simulate 401/i }));

    await waitFor(() => {
      expect(screen.getByTestId('auth-state')).toHaveTextContent('anonymous');
    });
    expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull();
    expect(
      await screen.findByRole('heading', { name: /sign in/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      SESSION_EXPIRED_MESSAGE,
    );
    expect(screen.queryByTestId('inventory-page')).not.toBeInTheDocument();
  });
});

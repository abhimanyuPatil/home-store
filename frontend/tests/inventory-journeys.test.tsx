import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../src/App';
import { AuthProvider, useAuth } from '../src/auth';
import { SESSION_TOKEN_KEY, SESSION_USER_KEY } from '../src/sessionToken';
import type { AuthUser, InventoryItem, Location } from '../src/types';

const token = (expiry: number, sub = 'user-default') => {
  const payload = btoa(JSON.stringify({ exp: expiry, sub })).replace(/=/g, '');
  return `header.${payload}.signature`;
};

const validSessionToken = (sub = 'user-default') =>
  token(Date.now() / 1000 + 30 * 24 * 60 * 60, sub);

const userA: AuthUser = { id: 'user-a', mobileNumber: '+919876543210' };
const userB: AuthUser = { id: 'user-b', mobileNumber: '+919811122233' };

const locationA: Location = {
  id: 'loc-a',
  name: 'Pantry A',
  subsections: [
    {
      id: 'sub-a',
      locationId: 'loc-a',
      name: 'Shelf A',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const supplyA: InventoryItem = {
  id: 'supply-a',
  name: 'User A Oats',
  unit: 'kg',
  primary: {
    assignmentId: 'assign-a',
    locationId: 'loc-a',
    locationName: 'Pantry A',
    subsectionId: 'sub-a',
    subsectionName: 'Shelf A',
    quantity: '2',
  },
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const bearerToken = (headers: HeadersInit | undefined) => {
  const value = new Headers(headers).get('Authorization') ?? '';
  return value.replace(/^Bearer\s+/i, '');
};

type InventoryFixture = {
  locations: Location[];
  supplies: InventoryItem[];
  backup: InventoryItem[];
};

const emptyFixture: InventoryFixture = {
  locations: [],
  supplies: [],
  backup: [],
};

const userAFixture: InventoryFixture = {
  locations: [locationA],
  supplies: [supplyA],
  backup: [],
};

const fixturesByToken = new Map<string, InventoryFixture>();

const installApiMock = () =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const authToken = bearerToken(init?.headers);

    if (url.includes('/auth/session') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        idToken?: string;
      };
      if (body.idToken === 'firebase-token-b') {
        const sessionToken = validSessionToken(userB.id);
        fixturesByToken.set(sessionToken, emptyFixture);
        return jsonResponse({
          token: sessionToken,
          expiresAt: new Date(
            Date.now() + 30 * 24 * 60 * 60 * 1000,
          ).toISOString(),
          user: userB,
        });
      }
      return jsonResponse(
        { error: { code: 'UNAUTHORIZED', message: 'invalid token' } },
        401,
      );
    }

    const fixture = fixturesByToken.get(authToken) ?? emptyFixture;

    if (url.includes('/locations') && method === 'GET') {
      return jsonResponse(fixture.locations);
    }

    if (url.includes('/inventory/backup') && method === 'GET') {
      return jsonResponse(
        fixture.backup.map(({ id, name, unit, primary }) => ({
          id,
          name,
          unit,
          backup: primary,
        })),
      );
    }

    if (
      url.includes('/supplies') &&
      method === 'GET' &&
      !/\/supplies\/[^/?]+/.test(url)
    ) {
      const query = new URL(url, 'http://localhost').searchParams;
      const search = (query.get('search') ?? '').toLowerCase();
      const locationId = query.get('primaryLocationId') ?? '';
      const outOfStock = query.get('outOfStock') === 'true';
      let items = fixture.supplies;
      if (search) {
        items = items.filter((item) =>
          item.name.toLowerCase().includes(search),
        );
      }
      if (locationId) {
        items = items.filter((item) => item.primary.locationId === locationId);
      }
      if (outOfStock) {
        items = items.filter((item) => item.primary.quantity === '0');
      }
      return jsonResponse(items);
    }

    if (url.endsWith('/supplies') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string };
      const duplicate = fixture.supplies.some(
        (item) => item.name.toLowerCase() === (body.name ?? '').toLowerCase(),
      );
      if (duplicate) {
        return jsonResponse(
          {
            error: {
              code: 'SUPPLY_NAME_CONFLICT',
              message: 'A supply with this name already exists.',
            },
          },
          409,
        );
      }
      return jsonResponse(
        {
          id: 'supply-new',
          name: body.name,
          unit: 'g',
          primary: {
            assignmentId: 'assign-new',
            locationId: locationA.id,
            subsectionId: locationA.subsections[0]!.id,
            quantity: '0',
          },
          backup: null,
        },
        201,
      );
    }

    return jsonResponse(
      {
        error: {
          code: 'NOT_FOUND',
          message: `Unhandled mock: ${method} ${url}`,
        },
      },
      404,
    );
  });

const persistSession = (sessionToken: string, user: AuthUser) => {
  localStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
  localStorage.setItem(SESSION_USER_KEY, JSON.stringify(user));
};

type AuthApi = {
  completeSignIn: (idToken: string) => Promise<void>;
  signOut: () => void;
};

const AuthBridge = ({ onReady }: { onReady: (api: AuthApi) => void }) => {
  const auth = useAuth();
  useEffect(() => {
    onReady({
      completeSignIn: auth.completeSignIn,
      signOut: auth.signOut,
    });
  }, [auth, onReady]);
  return null;
};

const renderApp = (path: string, onAuthReady?: (api: AuthApi) => void) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        {onAuthReady ? <AuthBridge onReady={onAuthReady} /> : null}
        <App />
      </AuthProvider>
    </MemoryRouter>,
  );

const pageHeading = (name: string | RegExp) =>
  screen.findByRole('heading', { level: 2, name });

describe('authenticated inventory journeys', () => {
  beforeEach(() => {
    localStorage.clear();
    fixturesByToken.clear();
    vi.restoreAllMocks();
  });

  it('shows clear empty states for a first-time account across inventory routes', async () => {
    const sessionToken = validSessionToken(userB.id);
    persistSession(sessionToken, userB);
    fixturesByToken.set(sessionToken, emptyFixture);
    installApiMock();
    const user = userEvent.setup();

    renderApp('/');

    expect(await pageHeading('Primary inventory')).toBeInTheDocument();
    expect(
      await screen.findByText('Your inventory is empty'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Start by adding your first household supply.'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Backup inventory' }));
    expect(await pageHeading('Backup inventory')).toBeInTheDocument();
    expect(
      await screen.findByText('No backup supplies yet'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Out of stock' }));
    expect(await pageHeading('Out of stock')).toBeInTheDocument();
    expect(
      await screen.findByText('Everything is stocked'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Storage setup' }));
    expect(await pageHeading('Storage setup')).toBeInTheDocument();
    expect(await screen.findByText('No storage locations')).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Primary inventory' }));
    expect(await pageHeading('Primary inventory')).toBeInTheDocument();
    await user.click(screen.getAllByRole('link', { name: /add supply/i })[0]!);
    expect(await pageHeading('Add supply')).toBeInTheDocument();
    expect(
      await screen.findByText('No storage locations yet'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: /go to storage setup/i }),
    ).toBeInTheDocument();
  });

  it('supports authenticated filter interaction on primary inventory', async () => {
    const sessionToken = validSessionToken(userA.id);
    persistSession(sessionToken, userA);
    fixturesByToken.set(sessionToken, userAFixture);
    installApiMock();
    const user = userEvent.setup();

    renderApp('/');

    expect(await screen.findByText('User A Oats')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Search supply names'), 'rice');
    await user.click(screen.getByRole('button', { name: /apply/i }));

    await waitFor(() => {
      expect(screen.queryByText('User A Oats')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Your inventory is empty')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear/i }));
    expect(await screen.findByText('User A Oats')).toBeInTheDocument();
    expect(screen.getByLabelText('Search supply names')).toHaveValue('');
  });

  it('preserves supply form values when SUPPLY_NAME_CONFLICT is returned', async () => {
    const sessionToken = validSessionToken(userA.id);
    persistSession(sessionToken, userA);
    fixturesByToken.set(sessionToken, userAFixture);
    installApiMock();
    const user = userEvent.setup();

    renderApp('/supplies/new');

    expect(await pageHeading('Add supply')).toBeInTheDocument();
    expect(await screen.findByLabelText('Supply name')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Supply name'), 'User A Oats');
    await user.selectOptions(screen.getByLabelText('Unit'), 'kg');
    await user.selectOptions(screen.getByLabelText('Location'), 'loc-a');
    await user.selectOptions(screen.getByLabelText('Subsection'), 'sub-a');
    await user.clear(screen.getByLabelText('Quantity'));
    await user.type(screen.getByLabelText('Quantity'), '3.5');
    await user.click(screen.getByRole('button', { name: /save supply/i }));

    const conflictMessages = await screen.findAllByText(
      'A supply with this name already exists.',
    );
    // FieldError on the name field + banner feedback both surface the conflict.
    expect(conflictMessages.length).toBeGreaterThanOrEqual(2);

    expect(screen.getByLabelText('Supply name')).toHaveValue('User A Oats');
    expect(screen.getByLabelText('Unit')).toHaveValue('kg');
    expect(screen.getByLabelText('Location')).toHaveValue('loc-a');
    expect(screen.getByLabelText('Subsection')).toHaveValue('sub-a');
    expect(screen.getByLabelText('Quantity')).toHaveValue('3.5');
  });

  it('clears User A filters and data after logout when User B signs in', async () => {
    const sessionTokenA = validSessionToken(userA.id);
    persistSession(sessionTokenA, userA);
    fixturesByToken.set(sessionTokenA, userAFixture);
    installApiMock();
    const user = userEvent.setup();
    let authApi: AuthApi | undefined;

    renderApp('/', (api) => {
      authApi = api;
    });

    expect(await screen.findByText('User A Oats')).toBeInTheDocument();
    await user.type(
      screen.getByLabelText('Search supply names'),
      'User A Oats',
    );
    await user.click(screen.getByRole('button', { name: /apply/i }));
    expect(await screen.findByText('User A Oats')).toBeInTheDocument();
    expect(screen.getByLabelText('Search supply names')).toHaveValue(
      'User A Oats',
    );

    const logoutButtons = screen.getAllByRole('button', { name: /log out/i });
    await user.click(logoutButtons[0]!);

    expect(
      await screen.findByRole('heading', { name: /sign in/i }),
    ).toBeInTheDocument();
    expect(localStorage.getItem(SESSION_TOKEN_KEY)).toBeNull();
    expect(localStorage.getItem(SESSION_USER_KEY)).toBeNull();
    expect(screen.queryByText('User A Oats')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(authApi).toBeDefined();
    });
    await authApi!.completeSignIn('firebase-token-b');

    expect(await pageHeading('Primary inventory')).toBeInTheDocument();
    expect(
      await screen.findByText('Your inventory is empty'),
    ).toBeInTheDocument();
    expect(screen.queryByText('User A Oats')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Search supply names')).toHaveValue('');

    await user.click(screen.getByRole('link', { name: 'Storage setup' }));
    expect(await screen.findByText('No storage locations')).toBeInTheDocument();
    expect(
      within(screen.getByRole('main')).queryByText('Pantry A'),
    ).not.toBeInTheDocument();
  });
});

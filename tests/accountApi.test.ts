import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import cookieParser from 'cookie-parser';
import { CuidarStore } from '../server/store.ts';
import { createAccountRouter } from '../server/accountRoutes.ts';
import { computePredictionModel } from '../src/lib/predictionEngine.ts';

function startApp(dbPath = ':memory:') {
  const store = new CuidarStore(dbPath);
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(cookieParser());
  app.use('/api', createAccountRouter(store, { secureCookies: false }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return {
    store,
    close: () => {
      server.close();
      store.close();
    },
    call: async (method: string, url: string, body?: unknown, cookie?: string) => {
      const res = await fetch(base + url, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get('set-cookie');
      return {
        status: res.status,
        body: (await res.json()) as any,
        setCookie,
        cookie: setCookie?.split(';')[0],
      };
    },
  };
}

const ana = { name: 'Ana', email: 'ana@example.com', password: 'clave-segura-1' };
const beto = { name: 'Beto', email: 'beto@example.com', password: 'clave-segura-2' };

const item = {
  ...computePredictionModel({
    foodName: 'TOMATE',
    cutState: 'Entero',
    ripenessLevel: 'Óptimo',
    storageCondition: 'Heladera (4°C)',
    hoursSinceCut: 0,
    ambientTempC: 22,
    ambientHumidity: 60,
  }),
};
const impact = {
  savedArs: 0,
  savedKg: 0,
  avoidedWastePercent: 0,
  itemsConsumedCount: 0,
  itemsTrackedCount: 1,
  co2AvoidedKg: 0,
  waterSavedLiters: 0,
  recentActions: [],
};

test('register hashes the password and opens an httpOnly session', async () => {
  const app = startApp();
  try {
    const res = await app.call('POST', '/auth/register', ana);
    assert.equal(res.status, 200);
    assert.equal(res.body.user.email, ana.email);
    assert.equal(res.body.user.password, undefined);
    assert.match(res.setCookie!, /HttpOnly/i);
    assert.match(res.setCookie!, /SameSite=Lax/i);

    const me = await app.call('GET', '/auth/me', undefined, res.cookie);
    assert.equal(me.body.user.name, 'Ana');
  } finally {
    app.close();
  }
});

test('registration rejects weak passwords, bad emails and duplicates', async () => {
  const app = startApp();
  try {
    assert.equal((await app.call('POST', '/auth/register', { ...ana, password: 'corta' })).status, 400);
    assert.equal((await app.call('POST', '/auth/register', { ...ana, email: 'no-es-mail' })).status, 400);
    assert.equal((await app.call('POST', '/auth/register', ana)).status, 200);
    assert.equal(
      (await app.call('POST', '/auth/register', { ...ana, email: 'ANA@example.com' })).status,
      409
    );
  } finally {
    app.close();
  }
});

test('login never creates accounts and rejects wrong passwords', async () => {
  const app = startApp();
  try {
    assert.equal((await app.call('POST', '/auth/login', ana)).status, 401);
    await app.call('POST', '/auth/register', ana);
    assert.equal(
      (await app.call('POST', '/auth/login', { ...ana, password: 'otra-clave-123' })).status,
      401
    );
    const ok = await app.call('POST', '/auth/login', ana);
    assert.equal(ok.status, 200);
    assert.ok(ok.cookie);
  } finally {
    app.close();
  }
});

test('state and profile endpoints require a session', async () => {
  const app = startApp();
  try {
    assert.equal((await app.call('GET', '/state')).status, 401);
    assert.equal((await app.call('PUT', '/state', { inventory: [], impact, totalScansCount: 0 })).status, 401);
    assert.equal((await app.call('PUT', '/auth/profile', { name: 'X' })).status, 401);
    assert.equal((await app.call('GET', '/auth/me', undefined, 'cuidar_session=falso')).body.user, null);
  } finally {
    app.close();
  }
});

test('each user only sees and edits their own data', async () => {
  const app = startApp();
  try {
    const a = await app.call('POST', '/auth/register', ana);
    const b = await app.call('POST', '/auth/register', beto);

    assert.equal((await app.call('GET', '/state', undefined, a.cookie)).body.state, null);
    const saved = await app.call(
      'PUT',
      '/state',
      { inventory: [item], impact, totalScansCount: 3 },
      a.cookie
    );
    assert.equal(saved.status, 200);

    const aState = await app.call('GET', '/state', undefined, a.cookie);
    assert.equal(aState.body.state.inventory.length, 1);
    assert.equal(aState.body.state.totalScansCount, 3);
    assert.equal((await app.call('GET', '/state', undefined, b.cookie)).body.state, null);

    // The profile route ignores any email in the body: it only edits the session's user
    const edit = await app.call('PUT', '/auth/profile', { email: ana.email, name: 'Hackeado' }, b.cookie);
    assert.equal(edit.body.user.email, beto.email);
    assert.equal((await app.call('GET', '/auth/me', undefined, a.cookie)).body.user.name, 'Ana');
  } finally {
    app.close();
  }
});

test('invalid state payloads are rejected', async () => {
  const app = startApp();
  try {
    const a = await app.call('POST', '/auth/register', ana);
    const bad = [
      { inventory: [{ ...item, riskLevel: 'Nulo' }], impact, totalScansCount: 0 },
      { inventory: [{ ...item, imageUrl: 'x'.repeat(200_000) }], impact, totalScansCount: 0 },
      { inventory: 'no', impact, totalScansCount: 0 },
      { inventory: [], impact: { ...impact, savedArs: -5 }, totalScansCount: 0 },
    ];
    for (const body of bad) {
      assert.equal((await app.call('PUT', '/state', body, a.cookie)).status, 400);
    }
  } finally {
    app.close();
  }
});

test('logout invalidates the session', async () => {
  const app = startApp();
  try {
    const a = await app.call('POST', '/auth/register', ana);
    assert.equal((await app.call('POST', '/auth/logout', undefined, a.cookie)).status, 200);
    assert.equal((await app.call('GET', '/auth/me', undefined, a.cookie)).body.user, null);
  } finally {
    app.close();
  }
});

test('deleting the account removes its data and sessions', async () => {
  const app = startApp();
  try {
    const a = await app.call('POST', '/auth/register', ana);
    await app.call('PUT', '/state', { inventory: [item], impact, totalScansCount: 1 }, a.cookie);
    assert.equal((await app.call('DELETE', '/auth/account', undefined, a.cookie)).status, 200);
    assert.equal((await app.call('GET', '/auth/me', undefined, a.cookie)).body.user, null);
    assert.equal((await app.call('POST', '/auth/login', ana)).status, 401);
    const again = await app.call('POST', '/auth/register', ana);
    assert.equal((await app.call('GET', '/state', undefined, again.cookie)).body.state, null);
  } finally {
    app.close();
  }
});

test('accounts and data survive a restart, and passwords are not stored in clear', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuidar-'));
  const dbPath = path.join(dir, 'cuidar.db');
  try {
    const first = startApp(dbPath);
    const a = await first.call('POST', '/auth/register', ana);
    await first.call('PUT', '/state', { inventory: [item], impact, totalScansCount: 7 }, a.cookie);
    first.close();

    assert.ok(!fs.readFileSync(dbPath).includes(ana.password));

    const second = startApp(dbPath);
    try {
      // The old cookie is still valid and the data is intact
      const state = await second.call('GET', '/state', undefined, a.cookie);
      assert.equal(state.body.state.totalScansCount, 7);
      assert.equal((await second.call('POST', '/auth/login', ana)).status, 200);
    } finally {
      second.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

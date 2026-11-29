import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { createAnalyzeRouter, type VisionAnalyzer } from '../server/analyzeRoute.ts';

const PHOTO = `data:image/png;base64,${'A'.repeat(400)}`;

async function withApp(
  vision: VisionAnalyzer | null,
  run: (post: (body: unknown) => Promise<{ status: number; body: any }>, url: string) => Promise<void>
) {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use('/api', createAnalyzeRouter(vision, (_req, _res, next) => next()));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(async (body) => {
      const res = await fetch(`${url}/api/analyze-food`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    }, url);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const avocado = {
  isProduce: true,
  name: 'palta hass',
  category: 'Frutas',
  cutState: 'Entero',
  ripenessLevel: 'Óptimo',
  remainingHours: 60,
  riskLevel: 'Bajo',
  riskScore: 18,
  risk24h: 20,
  risk48h: 15,
  risk72h: 55,
  physicalState: 'Piel oscura y firme, sin golpes.',
};

test('a photo is never answered with a local estimate when no vision model is configured', async () => {
  await withApp(null, async (post, url) => {
    const res = await post({ imageBase64: PHOTO, foodName: 'TOMATE' });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'ai_unavailable');
    assert.equal(res.body.name, undefined);

    const caps = await (await fetch(`${url}/api/capabilities`)).json();
    assert.deepEqual(caps, { aiVision: false });
  });
});

test('a vision model failure is reported instead of simulated', async () => {
  const failing: VisionAnalyzer = async () => {
    throw new Error('quota exceeded');
  };
  await withApp(failing, async (post) => {
    const res = await post({ imageBase64: PHOTO });
    assert.equal(res.status, 502);
    assert.equal(res.body.code, 'ai_failed');
    assert.equal(res.body.name, undefined);
  });
});

test('a photo without produce is rejected', async () => {
  const notFood: VisionAnalyzer = async () => ({ isProduce: false, observation: 'Un teclado.' });
  await withApp(notFood, async (post) => {
    const res = await post({ imageBase64: PHOTO, foodName: 'TOMATE' });
    assert.equal(res.status, 422);
    assert.equal(res.body.code, 'not_food');
    assert.equal(res.body.observation, 'Un teclado.');
  });
});

test('the food is identified from the photo, not from what the client selected', async () => {
  let received: { data: string; mimeType: string } | undefined;
  const vision: VisionAnalyzer = async (image) => {
    received = image;
    return avocado;
  };
  await withApp(vision, async (post) => {
    const res = await post({
      imageBase64: PHOTO,
      mimeType: 'image/jpeg',
      foodName: 'TOMATE',
      cutState: 'Cortado',
      ripenessLevel: 'Sobremaduro',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.analysisSource, 'ia');
    assert.equal(res.body.name, 'PALTA HASS');
    assert.equal(res.body.cutState, 'Entero');
    assert.equal(res.body.analysis.ripenessLevel, 'Óptimo');
    assert.equal(res.body.remainingHours, 60);
    assert.equal(res.body.analysis.physicalState, avocado.physicalState);
    // Risk never decreases over time, whatever the model answered
    assert.deepEqual(res.body.horizon, { risk24h: 20, risk48h: 20, risk72h: 55 });
    // The data URL prefix is stripped and its real MIME type wins
    assert.deepEqual(received, { data: 'A'.repeat(400), mimeType: 'image/png' });
  });
});

test('out-of-range model values fall back to the computed baseline', async () => {
  const vision: VisionAnalyzer = async () => ({
    ...avocado,
    riskLevel: 'Catastrófico',
    riskScore: 900,
    category: 'Carnes',
  });
  await withApp(vision, async (post) => {
    const res = await post({ imageBase64: PHOTO });
    assert.equal(res.status, 200);
    assert.ok(['Bajo', 'Moderado', 'Elevado'].includes(res.body.riskLevel));
    assert.equal(res.body.riskScore, 100);
    assert.equal(res.body.category, 'Frutas');
  });
});

test('a request without a photo is a manual estimate and is labelled local', async () => {
  let called = false;
  const vision: VisionAnalyzer = async () => {
    called = true;
    return avocado;
  };
  await withApp(vision, async (post) => {
    const res = await post({ foodName: 'TOMATE', cutState: 'Entero' });
    assert.equal(res.status, 200);
    assert.equal(res.body.analysisSource, 'local');
    assert.equal(res.body.name, 'TOMATE');
    assert.equal(called, false);

    const invalid = await post({ imageBase64: 'x' });
    assert.equal(invalid.status, 400);
  });
});

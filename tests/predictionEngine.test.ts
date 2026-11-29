import test from 'node:test';
import assert from 'node:assert/strict';
import { computePredictionModel, type PredictionInputParams } from '../src/lib/predictionEngine.ts';

const base: PredictionInputParams = {
  foodName: 'TOMATE',
  cutState: 'Entero',
  ripenessLevel: 'Óptimo',
  storageCondition: 'Heladera (4°C)',
  hoursSinceCut: 0,
  ambientTempC: 22,
  ambientHumidity: 60,
};

test('results stay within valid ranges and are labelled as local estimates', () => {
  const r = computePredictionModel(base);
  assert.equal(r.analysisSource, 'local');
  assert.ok(r.remainingHours > 0);
  for (const v of [r.riskScore, r.horizon.risk24h, r.horizon.risk48h, r.horizon.risk72h]) {
    assert.ok(v >= 0 && v <= 100, `risk ${v} out of range`);
  }
  assert.ok(r.horizon.risk24h <= r.horizon.risk48h);
  assert.ok(r.horizon.risk48h <= r.horizon.risk72h);
});

test('a cut food lasts less than the same food whole', () => {
  const whole = computePredictionModel(base);
  const cut = computePredictionModel({ ...base, cutState: 'Cortado', hoursSinceCut: 6 });
  assert.ok(cut.remainingHours < whole.remainingHours);
});

test('room temperature shortens shelf life versus the fridge', () => {
  const fridge = computePredictionModel(base);
  const ambient = computePredictionModel({
    ...base,
    storageCondition: 'Temperatura ambiente',
    ambientTempC: 30,
  });
  assert.ok(ambient.remainingHours < fridge.remainingHours);
});

test('overripe food is riskier than food at its optimum', () => {
  const optimal = computePredictionModel(base);
  const overripe = computePredictionModel({ ...base, ripenessLevel: 'Sobremaduro' });
  assert.ok(overripe.riskScore > optimal.riskScore);
  assert.ok(overripe.remainingHours < optimal.remainingHours);
});

test('unknown foods still produce a prediction', () => {
  const r = computePredictionModel({ ...base, foodName: 'KIWI' });
  assert.ok(r.remainingHours > 0);
});

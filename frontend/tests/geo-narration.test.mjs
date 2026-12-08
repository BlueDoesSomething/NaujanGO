import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  haversineKm,
  nearestPoi,
  evaluateZone,
  renderGeoAnnouncement,
  NARRATION_RADIUS_M,
  NARRATION_COOLDOWN_MS
} from '../src/utils/geoNarration.js';

const lake = { id: 9, name: 'Naujan Lake', latitude: 13.2244, longitude: 121.098, description: 'A large freshwater lake.' };
const falls = { id: 2, name: 'Arangin Falls', latitude: 13.3, longitude: 121.2 };
const broken = { id: 5, name: 'Missing coordinates', latitude: 'not-a-number' };

test('haversine reports real ground distance and refuses junk coordinates', () => {
  const oneDegreeOfLatitude = haversineKm({ latitude: 13.2244, longitude: 121.098 }, { latitude: 13.2344, longitude: 121.098 });
  assert.ok(Math.abs(oneDegreeOfLatitude - 1.112) < 0.01, `${oneDegreeOfLatitude}`);
  assert.equal(haversineKm(lake, lake), 0);
  assert.equal(haversineKm({ latitude: null, longitude: 121 }, falls), Infinity);
  assert.equal(haversineKm(undefined, falls), Infinity);
});

test('nearest POI picks the closest place inside the radius and skips broken records', () => {
  const beside = { latitude: 13.2247, longitude: 121.098 }; // ~33 m from the lake
  const away = { latitude: 13.2364, longitude: 121.098 }; // >1 km from every fixture
  const secondPoi = { id: 10, name: 'Lakeside hut', latitude: 13.2264, longitude: 121.098 }; // ~222 m
  const pois = [lake, secondPoi, falls, broken, { id: 11, name: 'No coords at all' }];
  assert.equal(nearestPoi(pois, beside)?.name, 'Naujan Lake');
  assert.equal(nearestPoi([lake, secondPoi], beside)?.name, 'Naujan Lake');
  assert.equal(nearestPoi(pois, away), null);
  assert.equal(nearestPoi([], beside), null);
  assert.equal(nearestPoi(null, beside), null);
  assert.equal(nearestPoi([broken], beside), null);
  // Number(null) === 0: a POI with null coordinates must not land on Null Island.
  assert.equal(nearestPoi([{ id: 12, name: 'Null island', latitude: null, longitude: null }], { latitude: 0, longitude: 0 }), null);
  assert.ok(NARRATION_RADIUS_M >= 300 && NARRATION_RADIUS_M <= 1000);
});

test('zone machine announces on entry only, then honours the cooldown', () => {
  const start = Date.parse('2026-01-01T08:00:00Z');

  // Walking up to the lake: announce once.
  let result = evaluateZone(null, lake, start);
  assert.equal(result.announce?.name, 'Naujan Lake');
  let state = result.state;

  // Still standing there: silent.
  result = evaluateZone(state, lake, start + 60_000);
  assert.equal(result.announce, null);
  assert.equal(result.state.insideId, 9);

  // Leaving clears the zone without talking.
  result = evaluateZone(state, null, start + 120_000);
  assert.equal(result.announce, null);
  assert.equal(result.state.insideId, null);
  state = result.state;

  // Coming back straight away: still within cooldown, so silent.
  result = evaluateZone(state, lake, start + 180_000);
  assert.equal(result.announce, null);
  assert.equal(result.state.insideId, 9);
  state = result.state;

  // Leave again and return after the cooldown: announce once more.
  state = evaluateZone(state, null, start + 200_000).state;
  result = evaluateZone(state, lake, start + NARRATION_COOLDOWN_MS + 1);
  assert.equal(result.announce?.id, 9);

  // A different place is announced straight away, no shared cooldown.
  result = evaluateZone({ insideId: null, lastAnnounced: { id: 9, at: start } }, falls, start + 1_000);
  assert.equal(result.announce?.id, 2);

  // Malformed state (fresh hook, persisted junk) still behaves.
  assert.equal(evaluateZone(undefined, lake, start).announce?.id, 9);
  assert.equal(evaluateZone({ insideId: 'x' }, lake, start).announce?.id, 9);
  assert.equal(evaluateZone({ insideId: 9, lastAnnounced: null }, null, start).state.insideId, null);
});

test('announcement template carries the place name and falls back to its location', () => {
  const template = 'You are now near {name}. {info}';
  assert.equal(renderGeoAnnouncement(template, lake), 'You are now near Naujan Lake. A large freshwater lake.');
  assert.equal(
    renderGeoAnnouncement(template, { name: '333 Steps', location: 'Brgy. Melgar A, Naujan' }),
    'You are now near 333 Steps. Brgy. Melgar A, Naujan'
  );
  assert.equal(renderGeoAnnouncement(template, { name: 'Bare spot' }), 'You are now near Bare spot. ');
  assert.equal(renderGeoAnnouncement(template, null), 'You are now near . ');
  assert.equal(renderGeoAnnouncement(undefined, lake), '');
});

test('chatbot ships the guide in every chatbot language and wires the hook', () => {
  const chatbot = readFileSync(new URL('../src/components/Chatbot.jsx', import.meta.url), 'utf8');
  const hook = readFileSync(new URL('../src/hooks/useGeoNarration.js', import.meta.url), 'utf8');
  assert.match(chatbot, /useGeoNarration\(/);
  assert.match(chatbot, /aria-pressed=\{geoGuideEnabled\}/);
  assert.match(chatbot, /toggleGeoGuide/);
  // Eight chatbot languages each define the toggle label and the spoken template.
  assert.equal((chatbot.match(/geo_guide:/g) || []).length, 8);
  assert.equal((chatbot.match(/geo_announce:/g) || []).length, 8);
  // The guide must never track before it is switched on, and must release GPS
  // and stop talking when it is switched off.
  assert.match(hook, /if \(!enabled \|\| !supported\)/);
  assert.match(hook, /clearWatch/);
  assert.match(hook, /synth\.cancel\(\)/);
  assert.match(hook, /watchPosition\(/);
});

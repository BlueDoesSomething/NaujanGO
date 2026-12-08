import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { offlineBrowser, browserAvailable } from './helpers/offline-browser.mjs';

const options = { skip: browserAvailable ? false : 'Requires Chromium and Node 22+', timeout: 30000 };
const lake = { id: 9, name: 'Naujan Lake', latitude: 13.2244, longitude: 121.098, description: 'A large freshwater lake in Naujan.', category: 'lake', review_count: 0, avg_rating: 0, images: [] };
const far = { id: 2, name: 'Arangin Falls', latitude: 13.3, longitude: 121.2, description: 'A multi-level waterfall.', category: 'waterfall', review_count: 0, avg_rating: 0, images: [] };
let browser;

before(async () => {
  if (!browserAvailable) return;
  browser = await offlineBrowser('geo-narration', async (request, url) => {
    if (url.pathname.endsWith('/auth/profile')) return { body: { user: { user_id: 7, username: 'Walker', role: 'user', email_verified: true, gender: 'other', user_type: 'local' } } };
    if (url.pathname === '/api/attractions') return { body: { success: true, data: [lake, far] } };
    if (url.pathname === '/api/hotels') return { body: { success: true, data: [] } };
    return { body: [] };
  });
  await browser.viewport(393, 852);
}, { timeout: 30000 });
after(async () => { await browser?.close(); });

const stubBrowserApis = () => browser.evaluate(`(() => {
  window.__spoken = [];
  window.__cancelCount = 0;
  const synth = {
    speaking: false,
    getVoices: () => [],
    addEventListener() {},
    removeEventListener() {},
    cancel() { window.__cancelCount += 1; },
    speak(utter) { window.__spoken.push({ text: utter.text, lang: utter.lang }); }
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  // Standing beside Naujan Lake. __geoFire lets the test push another fix.
  window.__geoCleared = 0;
  const geo = {
    watchPosition(ok) {
      window.__geoFire = () => ok({ coords: { latitude: 13.2247, longitude: 121.098, accuracy: 10 } });
      setTimeout(window.__geoFire, 25);
      return 1;
    },
    clearWatch() { window.__geoCleared += 1; },
    getCurrentPosition() {}
  };
  Object.defineProperty(Navigator.prototype, 'geolocation', { get: () => geo, configurable: true });
  return true;
})()`);

// App.jsx declares WebsiteLayout inside App, so every App re-render (the outer
// LanguageProvider settling its fetches right after load) remounts the whole
// site tree and replaces the chatbot's DOM nodes. Wait until the widget node
// stays identical across a quiet window before interacting with it.
const waitForStableWidget = async () => {
  await browser.evaluate(`(() => { window.__widget = document.querySelector('.chatbot-widget'); return !!window.__widget; })()`);
  const deadline = Date.now() + 10000;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const same = await browser.evaluate(`!!window.__widget && window.__widget === document.querySelector('.chatbot-widget')`);
    if (!same) {
      await browser.evaluate(`(() => { window.__widget = document.querySelector('.chatbot-widget'); return !!window.__widget; })()`);
      quietSince = Date.now();
      continue;
    }
    if (Date.now() - quietSince >= 700) return;
  }
  throw new Error('chatbot widget never stopped remounting');
};

test('nearby guide speaks the place once and posts it into the chat', options, async () => {
  await browser.navigate('/');
  await browser.waitFor(`document.querySelector('.chatbot-widget')`);
  await stubBrowserApis();
  await waitForStableWidget();

  await browser.evaluate(`document.querySelector('.chatbot-widget').click()`);
  await browser.waitFor(`document.querySelector('.geo-guide-button')`);
  await browser.evaluate(`document.querySelector('.geo-guide-button').click()`);
  await browser.waitFor(`window.__spoken.length > 0`);

  assert.equal(await browser.evaluate(`document.querySelector('.geo-guide-button').getAttribute('aria-pressed')`), 'true');
  assert.equal(await browser.evaluate(`document.querySelector('.geo-guide-button').classList.contains('active')`), true);
  assert.equal(await browser.evaluate(`localStorage.getItem('naujan:geo-guide')`), '1');

  const spoken = await browser.evaluate('window.__spoken');
  assert.equal(spoken.length, 1, JSON.stringify(spoken));
  assert.match(spoken[0].text, /Naujan Lake/);
  assert.match(spoken[0].text, /freshwater lake/);
  assert.equal(spoken[0].lang, 'en-US');

  // The same announcement is also visible in the conversation.
  const botMessages = await browser.evaluate(`[...document.querySelectorAll('.chatbot-message.bot')].map((node) => node.textContent)`);
  assert.ok(botMessages.some((text) => text.includes('Naujan Lake') && text.includes('freshwater lake')), JSON.stringify(botMessages));

  // Standing still inside the zone must not repeat the announcement.
  await browser.evaluate(`window.__geoFire()`);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal((await browser.evaluate('window.__spoken')).length, 1);

  // Switching the guide off cancels speech and releases the GPS watch.
  const cancelsBefore = await browser.evaluate('window.__cancelCount');
  await browser.evaluate(`document.querySelector('.geo-guide-button').click()`);
  assert.equal(await browser.evaluate(`document.querySelector('.geo-guide-button').getAttribute('aria-pressed')`), 'false');
  assert.equal(await browser.evaluate(`localStorage.getItem('naujan:geo-guide')`), '0');
  assert.ok((await browser.evaluate('window.__cancelCount')) > cancelsBefore, 'speech should be cancelled when the guide is turned off');
  assert.ok((await browser.evaluate('window.__geoCleared')) >= 1, 'GPS watch should be released when the guide is turned off');
});

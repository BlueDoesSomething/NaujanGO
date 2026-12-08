import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchAttractions } from '../api';
import { evaluateZone, nearestPoi } from '../utils/geoNarration';

// Nearby voice guide: watches the visitor's GPS position and, when they enter
// the radius of a known POI, speaks a short description through the Web Speech
// API. Everything is opt-in via `enabled` so we never track before the visitor
// flips the toggle in the chatbot header.

const DEFAULT_LANG = 'en-US';

const pickVoice = (voices, langTag) => {
  if (!Array.isArray(voices) || voices.length === 0 || !langTag) return null;
  const base = String(langTag).split('-')[0].toLowerCase();
  return voices.find((voice) => voice.lang === langTag)
    || voices.find((voice) => String(voice?.lang || '').toLowerCase().startsWith(base))
    || null;
};

export default function useGeoNarration({ enabled, lang, buildText, onAnnounce, isBusy } = {}) {
  const [speaking, setSpeaking] = useState(false);
  const [status, setStatus] = useState('idle'); // idle | locating | active | unsupported
  const [error, setError] = useState('');

  const supported = typeof window !== 'undefined'
    && 'speechSynthesis' in window
    && 'geolocation' in navigator;

  // Latest callbacks/lang without re-running the watch effect on every render.
  const optionsRef = useRef({ buildText, onAnnounce, isBusy, lang });
  useEffect(() => {
    optionsRef.current = { buildText, onAnnounce, isBusy, lang };
  });

  const voicesRef = useRef([]);
  const poisRef = useRef([]);
  const zoneStateRef = useRef({ insideId: null, lastAnnounced: null });
  const lastPositionRef = useRef(null);

  const speak = useCallback((text) => {
    if (!text) return;
    const synth = window.speechSynthesis;
    if (!synth) return;
    try {
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      const langTag = optionsRef.current.lang || DEFAULT_LANG;
      utterance.lang = langTag;
      const voice = pickVoice(voicesRef.current, langTag);
      if (voice) utterance.voice = voice;
      utterance.onend = () => setSpeaking(false);
      utterance.onerror = () => setSpeaking(false);
      setSpeaking(true);
      synth.speak(utterance);
      // Some engines never fire onstart/onend when nothing is playable.
      window.setTimeout(() => {
        if (window.speechSynthesis && !window.speechSynthesis.speaking) setSpeaking(false);
      }, 1000);
    } catch {
      setSpeaking(false);
    }
  }, []);

  // Turning the guide off: stop talking and forget where we were so the next
  // time it is enabled the nearby POI can be announced again.
  useEffect(() => {
    if (enabled) return;
    try { window.speechSynthesis?.cancel(); } catch { /* not supported */ }
    setSpeaking(false);
    setStatus('idle');
    setError('');
    zoneStateRef.current = { insideId: null, lastAnnounced: null };
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !supported) {
      if (enabled && !supported) setStatus('unsupported');
      return undefined;
    }
    if (!('geolocation' in navigator)) {
      setStatus('unsupported');
      return undefined;
    }

    let cancelled = false;
    let watchId = null;
    let retryTimer = null;
    const synth = window.speechSynthesis;

    const handleVoicesChanged = () => {
      voicesRef.current = synth.getVoices() || [];
    };
    handleVoicesChanged();
    synth.addEventListener?.('voiceschanged', handleVoicesChanged);

    setStatus('locating');
    fetchAttractions()
      .then((response) => {
        if (cancelled) return;
        poisRef.current = Array.isArray(response?.data?.data) ? response.data.data : [];
      })
      .catch(() => {
        if (!cancelled) poisRef.current = [];
      });

    const evaluate = (position) => {
      lastPositionRef.current = position;
      // Visitor is talking to the bot — retry on the next tick instead of
      // talking over them.
      if (optionsRef.current.isBusy?.()) return;
      const poi = nearestPoi(poisRef.current, position);
      const result = evaluateZone(zoneStateRef.current, poi);
      zoneStateRef.current = result.state;
      if (result.announce) {
        const text = optionsRef.current.buildText?.(result.announce);
        optionsRef.current.onAnnounce?.(result.announce, text);
        speak(text);
      }
      setStatus('active');
    };

    watchId = navigator.geolocation.watchPosition(
      (position) => evaluate({ latitude: position.coords.latitude, longitude: position.coords.longitude }),
      (geoError) => {
        if (cancelled) return;
        setError(geoError?.code === 1 ? 'denied' : 'unavailable');
        setStatus('idle');
      },
      // Battery-friendly: the guide only needs street-level accuracy.
      { enableHighAccuracy: false, maximumAge: 10000, timeout: 20000 }
    );

    // watchPosition stays quiet while the visitor stands still, so re-check
    // periodically — this is what makes an announcement postponed during voice
    // dictation fire a few seconds later.
    retryTimer = window.setInterval(() => {
      if (lastPositionRef.current) evaluate(lastPositionRef.current);
    }, 5000);

    return () => {
      cancelled = true;
      window.clearInterval(retryTimer);
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      synth.removeEventListener?.('voiceschanged', handleVoicesChanged);
      try { synth.cancel(); } catch { /* not supported */ }
      setSpeaking(false);
    };
  }, [enabled, supported, speak]);

  return { speaking, status, error, supported };
}

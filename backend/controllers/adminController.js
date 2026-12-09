import express from 'express';
import bcrypt from 'bcryptjs';
import { spawn } from 'child_process';
import fs from 'fs';
import multer from 'multer';
import db from '../db.js';
import { authenticateToken, requireAdmin } from '../middleware/auth.js';
import { parsePolicyFields } from '../utils/policyFields.js';
import { parsePaymentMethodsInput, HOTEL_UPLOAD_MAX_BYTES } from '../utils/paymentMethods.js';
import { getHotelColumns, GALLERY_COLUMN_WARNING, parseJsonArrayColumn } from '../utils/hotelColumns.js';
import { setReviewModerated } from '../utils/reviewModeration.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { archiveSql, setPersonalArchive, respondArchiveError, archiveTransaction, archiveFailure, auditArchive } from '../services/dashboardArchive.js';
import { dashboardPaymentStats, dashboardPayments } from '../services/dashboardPayments.js';
import { reviewContentDeletion, deleteArchivedContent, setContentArchive } from '../services/archiveContent.js';
import { adminArrivalReports } from './tourismArrivalReportsController.js';
import { publicBookingPolicy, saveBookingPolicy } from './bookingPaymentPolicyController.js';
import { externalPaymentBooking, respondBookingPolicyError } from '../services/bookingPaymentPolicy.js';
import { updatePayAtPropertyBookingStatus } from '../services/payAtPropertyBookings.js';
import { ownerBookingMessages, postOwnerBookingMessage, bookingMessageLimiter } from './bookingMessagesController.js';
import { CREDENTIAL_TYPES, credentialMatches, serializeCredentialProfile } from '../utils/businessCredentials.js';
import { flagBusinessCredential, respondCredentialError } from '../services/businessCredentials.js';
import { validateAdminStops, itineraryDateDays, AdminItineraryValidationError } from '../utils/adminItineraryStops.js';

const router = express.Router();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CHATBOT_TRAINING_SCRIPT = path.resolve(__dirname, '../MULTILINGUAL_CHATBOT/enhanced_train_multilingual.py');
const CHATBOT_WORKING_DIR = path.resolve(__dirname, '../MULTILINGUAL_CHATBOT');
const CHATBOT_TRAINING_LANGUAGES = ['all', 'en', 'es', 'tl', 'zh', 'ja', 'ko', 'fr', 'de'];
const PYTHON_EXECUTABLE = process.env.PYTHON_PATH || 'python';

const chatbotTrainingJobs = new Map();

function createChatbotTrainingJob(language) {
  const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const job = {
    jobId,
    status: 'running',
    language,
    startedAt: new Date().toISOString(),
    completedAt: null,
    exitCode: null,
    logs: [],
    error: null,
  };

  chatbotTrainingJobs.set(jobId, job);
  return job;
}

function appendChatbotTrainingLog(jobId, line) {
  const job = chatbotTrainingJobs.get(jobId);
  if (!job || !line) return;
  job.logs.push(line);
  if (job.logs.length > 80) {
    job.logs.splice(0, job.logs.length - 80);
  }
}

function startChatbotTraining(language = 'all') {
  const selectedLanguage = CHATBOT_TRAINING_LANGUAGES.includes(language) ? language : 'all';
  const job = createChatbotTrainingJob(selectedLanguage);
  const env = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    TF_ENABLE_ONEDNN_OPTS: '0',
    TF_CPP_MIN_LOG_LEVEL: '3',
    PYTHONWARNINGS: 'ignore',
  };

  if (selectedLanguage !== 'all') {
    env.CHATBOT_TRAIN_LANGUAGES = selectedLanguage;
  }

  const child = spawn(PYTHON_EXECUTABLE, [CHATBOT_TRAINING_SCRIPT], {
    cwd: CHATBOT_WORKING_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', (data) => {
    const lines = data.toString().split(/\r?\n/).filter(Boolean);
    lines.forEach((line) => appendChatbotTrainingLog(job.jobId, line));
  });

  child.stderr.on('data', (data) => {
    const lines = data.toString().split(/\r?\n/).filter(Boolean);
    lines.forEach((line) => appendChatbotTrainingLog(job.jobId, `[stderr] ${line}`));
  });

  child.on('error', (error) => {
    const currentJob = chatbotTrainingJobs.get(job.jobId);
    if (!currentJob) return;
    currentJob.status = 'failed';
    currentJob.completedAt = new Date().toISOString();
    currentJob.error = error.message;
    appendChatbotTrainingLog(job.jobId, `[error] ${error.message}`);
  });

  child.on('close', (exitCode) => {
    const currentJob = chatbotTrainingJobs.get(job.jobId);
    if (!currentJob) return;
    currentJob.exitCode = exitCode;
    currentJob.completedAt = new Date().toISOString();
    currentJob.status = exitCode === 0 ? 'completed' : 'failed';
    if (exitCode !== 0 && !currentJob.error) {
      currentJob.error = `Training process exited with code ${exitCode}`;
    }
  });

  return job;
}

const HERO_DEFAULT_SETTINGS = {
  images: [
    'https://images.unsplash.com/photo-1506905925346-21bda4d32df4?w=1920&q=80',
    'https://images.unsplash.com/photo-1559827260-dc66d52bef19?w=1920&q=80',
    'https://images.unsplash.com/photo-1501594907352-04cda38ebc29?w=1920&q=80',
    'https://images.unsplash.com/photo-1476514525535-07fb3b4ae5f1?w=1920&q=80',
    'https://images.unsplash.com/photo-1441974231531-c6227db76b6e?w=1920&q=80',
  ],
  overlayColor: '#16a34a',
  overlayOpacity: 0.5,
};

const HOME_SLIDESHOW_DEFAULT = {
  overlayColor: '#000000',
  overlayOpacity: 0.4,
  tagText: 'Featured Destination',
  buttonTextGuest: 'Start Your Journey',
  buttonTextUser: 'Explore Now',
  titleColor: '#ffffff',
  descriptionColor: '#e5e7eb',
  tagTextColor: '#ffffff',
  tagBgColor: '#ffffff',
  buttonColor: '#ffffff',
  buttonTextColor: '#111827',
  buttonTransparent: false,
};

const SITE_THEME_DEFAULT = {
  primary: '#16a34a',
  primaryDark: '#15803d',
  primaryLight: '#22c55e',
  secondary: '#0891b2',
  secondaryDark: '#0e7490',
  navBg: '#15803d',
};

const HERO_EXTENDED_DEFAULT = {
  title: 'Suloy Naujan',
  subtitle: 'Oriental Mindoro, Philippines',
  autoplay: true,
  intervalSeconds: 5,
};

const ATTRACTION_HERO_DEFAULT = {
  backButtonLabel: 'Back',
  heroMinHeightDesktop: 480,
  heroMinHeightMobile: 420,
  overlayStart: 0.78,
  overlayMid: 0.52,
  overlayEnd: 0.64,
  addToItineraryText: 'Add to Itinerary',
  saveToFavoritesText: 'Save to Favorites',
  savedToFavoritesText: 'Saved to Favorites',
  shareText: 'Share',
  viewOnMapText: 'View on Map',
  heroTitleColor: '#f8fafc',
  heroMetaTextColor: '#ecfeff',
  heroKickerColor: '#dcfce7',
  heroBadgeTextColor: '#ecfdf5',
  backButtonTextColor: '#0f172a',
  backButtonBgColor: '#ffffff',
  backButtonTransparent: false,
  primaryButtonColor: '#16a34a',
  primaryButtonTextColor: '#ffffff',
  primaryButtonTransparent: false,
  secondaryButtonColor: '#ffffff',
  secondaryButtonTextColor: '#111827',
  secondaryButtonTransparent: false,
  tertiaryButtonColor: '#0f172a',
  tertiaryButtonTextColor: '#ecfeff',
  tertiaryButtonTransparent: true,
};

const HOME_SLIDESHOW_EXTENDED_DEFAULT = {
  intervalSeconds: 4,
  showArrows: true,
  transition: 'fade',
};

const TYPOGRAPHY_DEFAULT = {
  headingFont: 'Inter',
  bodyFont: 'Inter',
  fontScale: 'medium',
  headingWeight: '800',
  bodyWeight: '400',
  headingLineHeight: '1.15',
  bodyLineHeight: '1.7',
  headingLetterSpacing: '-0.02',
  bodyLetterSpacing: '0',
  h1Size: '3.5rem',
  h2Size: '2.5rem',
  h3Size: '1.75rem',
  bodySize: '1rem',
  navFontSize: '0.95rem',
  buttonFontSize: '0.95rem',
  contentMaxWidth: '1200px',
  preset: 'balanced',
};

const ANNOUNCEMENT_DEFAULT = {
  enabled: false,
  message: 'Welcome to NaujanGO — your official tourism guide!',
  bgColor: '#16a34a',
  textColor: '#ffffff',
  linkUrl: '',
  linkLabel: '',
  dismissible: true,
};

const FOOTER_DEFAULT = {
  tagline: 'Your gateway to the beauty of Naujan, Oriental Mindoro.',
  copyright: 'NaujanGO. All rights reserved.',
  contactEmail: 'info@naujango.ph',
  contactPhone: '+63 43 XXX-XXXX',
  contactAddress: 'Naujan, Oriental Mindoro',

  facebook: 'https://facebook.com/naujantourism',
  instagram: 'https://instagram.com/naujantourism',
  twitter: '',
  youtube: '',
};

const HOMEPAGE_SECTIONS_DEFAULT = {
  showHeroSlideshow: true,
  showWelcome: true,
  showWeather: true,
  showAttractions: true,
  showHotels: true,
  showQuickActions: true,
  showCta: true,
  showBenefits: true,
  showInspiration: true,
  welcomeTitle: 'Welcome to Naujan',
  welcomeSubtitle: 'Discover Paradise',
  attractionsTitle: 'Featured Attractions',
  attractionsSubtitle: 'Explore our top destinations',
  hotelsTitle: 'Recommended Hotels',
  hotelsSubtitle: 'Find your perfect stay',
};

const BRANDING_DEFAULT = {
  siteName: 'NaujanGO',
  logoUrl: '',
  // Shown in the navbar while the site is in dark mode. Empty falls back to
  // logoUrl, then to the bundled navy wordmark (which needs the white plate).
  logoUrlDark: '',
  faviconUrl: '',
  tagline: 'Your Official Tourism Guide',
  // Brand line rendered under the logo in the navbar. Empty string hides it.
  navbarSubtitle: 'Suloy Naujan',
};

const AUTH_PAGES_DEFAULT = {
  loginBgType: 'gradient',
  loginSolidColor: '#f5f7fa',
  loginGradient: { color1: '#f5f7fa', color2: '#c3cfe2', angle: 135 },
  loginImage: '',
  loginOverlayOpacity: 0.5,
  registerBgType: 'gradient',
  registerSolidColor: '#f5f7fa',
  registerGradient: { color1: '#f5f7fa', color2: '#c3cfe2', angle: 135 },
  registerImage: '',
  registerOverlayOpacity: 0.5,
};

const ensureSiteSettingsTable = async () => {
  await db.promise().query(`
    CREATE TABLE IF NOT EXISTS site_settings (
      setting_key VARCHAR(100) PRIMARY KEY,
      setting_value MEDIUMTEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
};

// PUBLIC — no auth required (read hero settings for frontend display)
router.get('/hero-settings', async (req, res) => {
  try {
    await ensureSiteSettingsTable();
    const [rows] = await db.promise().query(
      "SELECT setting_value FROM site_settings WHERE setting_key = 'hero_settings'"
    );
    if (rows.length && rows[0].setting_value) {
      return res.json(JSON.parse(rows[0].setting_value));
    }
    return res.json(HERO_DEFAULT_SETTINGS);
  } catch (err) {
    console.error('Get hero settings error:', err);
    res.status(500).json({ error: 'Failed to load hero settings' });
  }
});

// PUBLIC — get home slideshow settings
router.get('/home-slideshow', async (req, res) => {
  try {
    await ensureSiteSettingsTable();
    const [rows] = await db.promise().query(
      "SELECT setting_value FROM site_settings WHERE setting_key = 'home_slideshow'"
    );
    if (rows.length && rows[0].setting_value) {
      return res.json({ ...HOME_SLIDESHOW_DEFAULT, ...JSON.parse(rows[0].setting_value) });
    }
    return res.json(HOME_SLIDESHOW_DEFAULT);
  } catch (err) {
    console.error('Get home slideshow error:', err);
    res.status(500).json({ error: 'Failed to load home slideshow settings' });
  }
});

// PUBLIC — get site theme
router.get('/site-theme', async (req, res) => {
  try {
    await ensureSiteSettingsTable();
    const [rows] = await db.promise().query(
      "SELECT setting_value FROM site_settings WHERE setting_key = 'site_theme'"
    );
    if (rows.length && rows[0].setting_value) {
      return res.json(JSON.parse(rows[0].setting_value));
    }
    return res.json(SITE_THEME_DEFAULT);
  } catch (err) {
    console.error('Get site theme error:', err);
    res.status(500).json({ error: 'Failed to load site theme' });
  }
});

// PUBLIC — generic GET for extended settings
const makePublicGet = (key, defaults) => {
  router.get(`/${key}`, async (req, res) => {
    try {
      await ensureSiteSettingsTable();
      const [rows] = await db.promise().query(
        'SELECT setting_value FROM site_settings WHERE setting_key = ?', [key]
      );
      return res.json(rows.length && rows[0].setting_value
        ? { ...defaults, ...JSON.parse(rows[0].setting_value) }
        : defaults);
    } catch (err) {
      console.error(`Get ${key} error:`, err);
      res.status(500).json({ error: `Failed to load ${key}` });
    }
  });
};

makePublicGet('hero-extended', HERO_EXTENDED_DEFAULT);
makePublicGet('attraction-hero', ATTRACTION_HERO_DEFAULT);
makePublicGet('home-slideshow-extended', HOME_SLIDESHOW_EXTENDED_DEFAULT);
makePublicGet('typography', TYPOGRAPHY_DEFAULT);
makePublicGet('announcement', ANNOUNCEMENT_DEFAULT);
makePublicGet('footer-settings', FOOTER_DEFAULT);
makePublicGet('homepage-sections', HOMEPAGE_SECTIONS_DEFAULT);
makePublicGet('branding', BRANDING_DEFAULT);
makePublicGet('auth-pages', AUTH_PAGES_DEFAULT);

// All admin routes require authentication and admin role
router.use(authenticateToken);
router.use(requireAdmin);
router.use('/tourism-arrival-reports', adminArrivalReports);
router.get('/booking-policy', publicBookingPolicy);
router.put('/booking-policy', saveBookingPolicy);
router.get('/bookings/:bookingId/messages', ownerBookingMessages);
router.post('/bookings/:bookingId/messages', bookingMessageLimiter, postOwnerBookingMessage);

// Financial archives are personal visibility settings, never DELETEs.
router.get('/payments/stats', async (req, res) => {
  try { res.json(await dashboardPaymentStats(req.user, req.query)); }
  catch (error) { return respondArchiveError(res, error, 'Failed to fetch payment statistics'); }
});
router.get('/payments', async (req, res) => {
  try { res.json(await dashboardPayments(req.user, req.query)); }
  catch (error) { return respondArchiveError(res, error, 'Failed to fetch payments'); }
});
router.put('/payments/:paymentId/archive', async (req, res) => {
  try { res.json(await setPersonalArchive(req.user, 'payment', req.params.paymentId, true, req.body?.reason)); }
  catch (error) { return respondArchiveError(res, error, 'Failed to archive payment'); }
});
router.delete('/payments/:paymentId', (req, res) => res.status(403).json({ error: 'Financial records cannot be permanently deleted. Use Archive/Restore.' }));
router.get('/archive/:type/:id/deletion-review', async (req, res) => {
  try { res.json(await reviewContentDeletion(req.user, req.params.type, req.params.id)); }
  catch (error) { return respondArchiveError(res, error, 'Could not verify deletion eligibility'); }
});
router.delete('/archive/:type/:id', async (req, res) => {
  try { res.json(await deleteArchivedContent(req.user, req.params.type, req.params.id, req.body)); }
  catch (error) { return respondArchiveError(res, error, 'Permanent deletion failed; the record was retained'); }
});

// ── helper: admin PUT for simple JSON settings ──────────────────────────────
const makeAdminPut = (key, defaults) => {
  router.put(`/${key}`, async (req, res) => {
    try {
      await ensureSiteSettingsTable();
      const settings = { ...defaults, ...req.body };
      await db.promise().query(
        `INSERT INTO site_settings (setting_key, setting_value)
         VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [key, JSON.stringify(settings)]
      );
      res.json({ success: true, settings });
    } catch (err) {
      console.error(`Save ${key} error:`, err);
      res.status(500).json({ error: `Failed to save ${key}` });
    }
  });
};

const normalizeBooleanSetting = (value, fallback = false) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off', ''].includes(normalized)) return false;
  }
  return fallback;
};

const sanitizeColorHex = (value, fallback) => {
  const hexRe = /^#[0-9A-Fa-f]{6}$/;
  return typeof value === 'string' && hexRe.test(value) ? value : fallback;
};

const sanitizeNumberRange = (value, fallback, min, max) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
};

makeAdminPut('hero-extended', HERO_EXTENDED_DEFAULT);
makeAdminPut('home-slideshow-extended', HOME_SLIDESHOW_EXTENDED_DEFAULT);
makeAdminPut('typography', TYPOGRAPHY_DEFAULT);
makeAdminPut('announcement', ANNOUNCEMENT_DEFAULT);
makeAdminPut('footer-settings', FOOTER_DEFAULT);
makeAdminPut('homepage-sections', HOMEPAGE_SECTIONS_DEFAULT);
makeAdminPut('branding', BRANDING_DEFAULT);
makeAdminPut('auth-pages', AUTH_PAGES_DEFAULT);

router.put('/attraction-hero', async (req, res) => {
  try {
    await ensureSiteSettingsTable();
    const body = req.body || {};
    const settings = {
      ...ATTRACTION_HERO_DEFAULT,
      ...body,
      overlayStart: sanitizeNumberRange(body.overlayStart, ATTRACTION_HERO_DEFAULT.overlayStart, 0.25, 0.95),
      overlayMid: sanitizeNumberRange(body.overlayMid, ATTRACTION_HERO_DEFAULT.overlayMid, 0.2, 0.9),
      overlayEnd: sanitizeNumberRange(body.overlayEnd, ATTRACTION_HERO_DEFAULT.overlayEnd, 0.25, 0.95),
      heroMinHeightDesktop: sanitizeNumberRange(body.heroMinHeightDesktop, ATTRACTION_HERO_DEFAULT.heroMinHeightDesktop, 360, 760),
      heroMinHeightMobile: sanitizeNumberRange(body.heroMinHeightMobile, ATTRACTION_HERO_DEFAULT.heroMinHeightMobile, 300, 620),
      heroTitleColor: sanitizeColorHex(body.heroTitleColor, ATTRACTION_HERO_DEFAULT.heroTitleColor),
      heroMetaTextColor: sanitizeColorHex(body.heroMetaTextColor, ATTRACTION_HERO_DEFAULT.heroMetaTextColor),
      heroKickerColor: sanitizeColorHex(body.heroKickerColor, ATTRACTION_HERO_DEFAULT.heroKickerColor),
      heroBadgeTextColor: sanitizeColorHex(body.heroBadgeTextColor, ATTRACTION_HERO_DEFAULT.heroBadgeTextColor),
      backButtonTextColor: sanitizeColorHex(body.backButtonTextColor, ATTRACTION_HERO_DEFAULT.backButtonTextColor),
      backButtonBgColor: sanitizeColorHex(body.backButtonBgColor, ATTRACTION_HERO_DEFAULT.backButtonBgColor),
      primaryButtonColor: sanitizeColorHex(body.primaryButtonColor, ATTRACTION_HERO_DEFAULT.primaryButtonColor),
      primaryButtonTextColor: sanitizeColorHex(body.primaryButtonTextColor, ATTRACTION_HERO_DEFAULT.primaryButtonTextColor),
      secondaryButtonColor: sanitizeColorHex(body.secondaryButtonColor, ATTRACTION_HERO_DEFAULT.secondaryButtonColor),
      secondaryButtonTextColor: sanitizeColorHex(body.secondaryButtonTextColor, ATTRACTION_HERO_DEFAULT.secondaryButtonTextColor),
      tertiaryButtonColor: sanitizeColorHex(body.tertiaryButtonColor, ATTRACTION_HERO_DEFAULT.tertiaryButtonColor),
      tertiaryButtonTextColor: sanitizeColorHex(body.tertiaryButtonTextColor, ATTRACTION_HERO_DEFAULT.tertiaryButtonTextColor),
      backButtonTransparent: normalizeBooleanSetting(body.backButtonTransparent, ATTRACTION_HERO_DEFAULT.backButtonTransparent),
      primaryButtonTransparent: normalizeBooleanSetting(body.primaryButtonTransparent, ATTRACTION_HERO_DEFAULT.primaryButtonTransparent),
      secondaryButtonTransparent: normalizeBooleanSetting(body.secondaryButtonTransparent, ATTRACTION_HERO_DEFAULT.secondaryButtonTransparent),
      tertiaryButtonTransparent: normalizeBooleanSetting(body.tertiaryButtonTransparent, ATTRACTION_HERO_DEFAULT.tertiaryButtonTransparent),
      backButtonLabel: String(body.backButtonLabel ?? ATTRACTION_HERO_DEFAULT.backButtonLabel).slice(0, 24),
      addToItineraryText: String(body.addToItineraryText ?? ATTRACTION_HERO_DEFAULT.addToItineraryText).slice(0, 36),
      saveToFavoritesText: String(body.saveToFavoritesText ?? ATTRACTION_HERO_DEFAULT.saveToFavoritesText).slice(0, 36),
      savedToFavoritesText: String(body.savedToFavoritesText ?? ATTRACTION_HERO_DEFAULT.savedToFavoritesText).slice(0, 36),
      shareText: String(body.shareText ?? ATTRACTION_HERO_DEFAULT.shareText).slice(0, 24),
      viewOnMapText: String(body.viewOnMapText ?? ATTRACTION_HERO_DEFAULT.viewOnMapText).slice(0, 24),
    };

    await db.promise().query(
      `INSERT INTO site_settings (setting_key, setting_value)
       VALUES ('attraction-hero', ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [JSON.stringify(settings)]
    );

    res.json({ success: true, settings });
  } catch (err) {
    console.error('Save attraction-hero error:', err);
    res.status(500).json({ error: 'Failed to save attraction-hero' });
  }
});

router.put('/hero-settings', async (req, res) => {
  const { images, overlayColor, overlayOpacity } = req.body;
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'At least one image URL is required' });
  }
  try {
    await ensureSiteSettingsTable();
    const settings = {
      images: images.filter(Boolean),
      overlayColor: overlayColor || HERO_DEFAULT_SETTINGS.overlayColor,
      overlayOpacity: Math.max(0, Math.min(1, Number(overlayOpacity) || HERO_DEFAULT_SETTINGS.overlayOpacity)),
    };
    await db.promise().query(
      `INSERT INTO site_settings (setting_key, setting_value)
       VALUES ('hero_settings', ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [JSON.stringify(settings)]
    );
    res.json({ success: true, message: 'Hero settings saved successfully', settings });
  } catch (err) {
    console.error('Save hero settings error:', err);
    res.status(500).json({ error: 'Failed to save hero settings' });
  }
});

// ADMIN — save home slideshow settings
router.put('/home-slideshow', async (req, res) => {
  const {
    overlayColor,
    overlayOpacity,
    tagText,
    buttonTextGuest,
    buttonTextUser,
    titleColor,
    descriptionColor,
    tagTextColor,
    tagBgColor,
    buttonColor,
    buttonTextColor,
    buttonTransparent,
  } = req.body;
  const hexRe = /^#[0-9A-Fa-f]{6}$/;
  const validateHex = (value, fallback) => (typeof value === 'string' && hexRe.test(value) ? value : fallback);
  try {
    await ensureSiteSettingsTable();
    const settings = {
      overlayColor: validateHex(overlayColor, HOME_SLIDESHOW_DEFAULT.overlayColor),
      overlayOpacity: Math.max(0, Math.min(1, Number(overlayOpacity) ?? HOME_SLIDESHOW_DEFAULT.overlayOpacity)),
      tagText: String(tagText || HOME_SLIDESHOW_DEFAULT.tagText).slice(0, 100),
      buttonTextGuest: String(buttonTextGuest || HOME_SLIDESHOW_DEFAULT.buttonTextGuest).slice(0, 100),
      buttonTextUser: String(buttonTextUser || HOME_SLIDESHOW_DEFAULT.buttonTextUser).slice(0, 100),
      titleColor: validateHex(titleColor, HOME_SLIDESHOW_DEFAULT.titleColor),
      descriptionColor: validateHex(descriptionColor, HOME_SLIDESHOW_DEFAULT.descriptionColor),
      tagTextColor: validateHex(tagTextColor, HOME_SLIDESHOW_DEFAULT.tagTextColor),
      tagBgColor: validateHex(tagBgColor, HOME_SLIDESHOW_DEFAULT.tagBgColor),
      buttonColor: validateHex(buttonColor, HOME_SLIDESHOW_DEFAULT.buttonColor),
      buttonTextColor: validateHex(buttonTextColor, HOME_SLIDESHOW_DEFAULT.buttonTextColor),
      buttonTransparent: Boolean(buttonTransparent),
    };
    await db.promise().query(
      `INSERT INTO site_settings (setting_key, setting_value)
       VALUES ('home_slideshow', ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [JSON.stringify(settings)]
    );
    res.json({ success: true, message: 'Home slideshow settings saved', settings });
  } catch (err) {
    console.error('Save home slideshow error:', err);
    res.status(500).json({ error: 'Failed to save home slideshow settings' });
  }
});

// ADMIN — save site theme
router.put('/site-theme', async (req, res) => {
  const { primary, primaryDark, primaryLight, secondary, secondaryDark, navBg } = req.body;
  const hexRe = /^#[0-9A-Fa-f]{6}$/;
  const validate = (val, def) => (typeof val === 'string' && hexRe.test(val) ? val : def);
  try {
    await ensureSiteSettingsTable();
    const settings = {
      primary: validate(primary, SITE_THEME_DEFAULT.primary),
      primaryDark: validate(primaryDark, SITE_THEME_DEFAULT.primaryDark),
      primaryLight: validate(primaryLight, SITE_THEME_DEFAULT.primaryLight),
      secondary: validate(secondary, SITE_THEME_DEFAULT.secondary),
      secondaryDark: validate(secondaryDark, SITE_THEME_DEFAULT.secondaryDark),
      navBg: validate(navBg, SITE_THEME_DEFAULT.navBg),
    };
    await db.promise().query(
      `INSERT INTO site_settings (setting_key, setting_value)
       VALUES ('site_theme', ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [JSON.stringify(settings)]
    );
    res.json({ success: true, message: 'Site theme saved', settings });
  } catch (err) {
    console.error('Save site theme error:', err);
    res.status(500).json({ error: 'Failed to save site theme' });
  }
});

const normalizeIsActive = (value) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value === true || value === 'true' || value === 1 || value === '1') return 1;
  if (value === false || value === 'false' || value === 0 || value === '0') return 0;
  return undefined;
};

let userColumnCache = null;
const getUserColumns = async () => {
  if (userColumnCache) return userColumnCache;
  const targetColumns = ['phone', 'phone_number'];
  const [rows] = await db.promise().query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = 'users'
       AND column_name IN (?, ?)`
    , targetColumns
  );

  const present = new Set(rows.map((row) => row.COLUMN_NAME));
  userColumnCache = {
    phone: present.has('phone') ? 'phone' : present.has('phone_number') ? 'phone_number' : null
  };
  return userColumnCache;
};

// Hotel-level listing price. The column is NOT NULL, so an empty value is
// skipped instead of written as NULL; callers that require a price (create)
// validate separately.
const parsePriceInput = (price) => {
  if (price === undefined) return { skip: true };
  if (price === null || price === '') return { skip: true };
  const value = Number(price);
  if (!Number.isFinite(value) || value < 0) {
    return { error: 'Price per night must be a non-negative number' };
  }
  return { value };
};

const parseReservationFeeInput = (fee) => {
  if (fee === undefined) return { skip: true };
  if (fee === null || fee === '') return { value: null };
  const value = Number(fee);
  if (!Number.isFinite(value) || value < 0) {
    return { error: 'Reservation fee must be a non-negative number' };
  }
  return { value };
};

const parseAmenitiesInput = (amenities) => {
  if (amenities === undefined) return undefined;
  if (amenities === null || amenities === '') return null;
  if (Array.isArray(amenities)) return JSON.stringify(amenities);
  if (typeof amenities === 'string') {
    const trimmed = amenities.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return JSON.stringify(parsed);
      } catch (error) {
        // Fall back to comma-separated parsing
      }
    }
    const list = trimmed.split(',').map(item => item.trim()).filter(Boolean);
    return JSON.stringify(list);
  }
  return JSON.stringify([String(amenities)]);
};

const parseImageUrlsInput = (imageUrls) => {
  if (imageUrls === undefined) return undefined;
  if (imageUrls === null || imageUrls === '') return null;
  if (Array.isArray(imageUrls)) return JSON.stringify(imageUrls.filter(Boolean));
  if (typeof imageUrls === 'string') {
    const trimmed = imageUrls.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return JSON.stringify(parsed.filter(Boolean));
      } catch (error) {
        // Fall back to comma-separated parsing
      }
    }
    const list = trimmed.split(',').map(item => item.trim()).filter(Boolean);
    return JSON.stringify(list);
  }
  return JSON.stringify([String(imageUrls)]);
};

// Get archived users
router.get('/users/archived', async (req, res) => {
  try {
    const [users] = await db.promise().query(`
      SELECT user_id, username, email, role, first_name, last_name, 
             phone, archived, archived_at, archived_by, created_at, updated_at 
      FROM users 
      WHERE archived = 1
      ORDER BY archived_at DESC
    `);
    res.json(users);
  } catch (error) {
    console.error('Get archived users error:', error);
    res.status(500).json({ error: 'Failed to fetch archived users' });
  }
});

// Get archived bookings
router.get('/bookings/archived', async (req, res) => {
  try {
    const [bookings] = await db.promise().query(`
      SELECT 
        b.*, ${archiveSql('booking', 'b', req.user.user_id)} AS archived,
        ${archiveSql('booking', 'b', req.user.user_id, true)} AS archived_at,
        u.username,
        u.email,
        b.hotel_name,
        b.check_in as check_in_date,
        b.check_out as check_out_date,
        b.guests as number_of_guests,
        b.created_at as booking_date
      FROM hotel_bookings b
      JOIN users u ON b.user_id = u.user_id
      WHERE ${archiveSql('booking', 'b', req.user.user_id)} = 1
      ORDER BY ${archiveSql('booking', 'b', req.user.user_id, true)} DESC
    `);
    res.json(bookings);
  } catch (error) {
    console.error('Get archived bookings error:', error);
    return respondArchiveError(res, error, 'Failed to fetch archived bookings');
  }
});

// Get dashboard statistics
router.get('/dashboard/stats', async (req, res) => {
  try {
    // Get total counts — archived records are excluded so the Overview always
    // matches each management list (bookings/hotels/attractions/users hide
    // archived rows by default; the Archive tab is their only home).
    const [userCount] = await db.promise().query('SELECT COUNT(*) as count FROM users WHERE archived = 0');
    const [hotelCount] = await db.promise().query('SELECT COUNT(*) as count FROM hotels WHERE archived = 0');
    const [bookingCount] = await db.promise().query(`SELECT COUNT(*) as count FROM hotel_bookings b WHERE ${archiveSql('booking', 'b', req.user.user_id)} = 0`);
    const [attractionCount] = await db.promise().query('SELECT COUNT(*) as count FROM attractions WHERE archived = 0');

    // Get role distribution
    const [roleDistribution] = await db.promise().query(`
      SELECT role, COUNT(*) as count 
      FROM users 
      WHERE archived = 0
      GROUP BY role
    `);

    // Get recent users
    const [recentUsers] = await db.promise().query(`
      SELECT user_id, username, email, role, created_at 
      FROM users 
      WHERE archived = 0
      ORDER BY created_at DESC 
      LIMIT 10
    `);

    // Get booking statistics
    const [bookingStats] = await db.promise().query(`
      SELECT 
        COUNT(*) as total_bookings,
        SUM(CASE WHEN b.status = 'confirmed' THEN 1 ELSE 0 END) as confirmed,
        SUM(CASE WHEN b.status = 'pending' THEN 1 ELSE 0 END) as pending,
        SUM(CASE WHEN b.status = 'cancelled' THEN 1 ELSE 0 END) as cancelled
      FROM hotel_bookings b
      WHERE ${archiveSql('booking', 'b', req.user.user_id)} = 0
    `);

    const paymentStats = await dashboardPaymentStats(req.user);
    res.json({
      paymentStats,
      totals: {
        users: userCount[0].count,
        hotels: hotelCount[0].count,
        bookings: bookingCount[0].count,
        attractions: attractionCount[0].count
      },
      roleDistribution,
      recentUsers,
      bookingStats: bookingStats[0]
    });
  } catch (error) {
    console.error('Admin dashboard stats error:', error);
    res.status(500).json({ error: 'Failed to fetch dashboard statistics' });
  }
});

// Get all users (including archived)
router.get('/users', async (req, res) => {
  try {
    const showArchived = req.query.archived === 'true';
    const whereClause = showArchived ? '' : 'WHERE archived = 0';
    
    const [users] = await db.promise().query(`
      SELECT user_id, username, email, role, first_name, last_name, 
             phone, archived, archived_at, created_at, updated_at, profile_picture 
      FROM users 
      ${whereClause}
      ORDER BY created_at DESC
    `);
    res.json(users);
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// Create new user (admin)
router.post('/users', async (req, res) => {
  const { username, email, password, role, first_name, last_name, phone } = req.body;

  if (!username || !email || !password) {
    return res.status(400).json({ error: 'Username, email, and password are required' });
  }

  if (!['user', 'owner', 'admin', 'agent'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role. Must be user, owner, admin, or agent' });
  }

  try {
    // Check if email already exists
    const [emailCheck] = await db.promise().query(
      'SELECT user_id FROM users WHERE email = ?',
      [email]
    );
    if (emailCheck.length > 0) {
      return res.status(409).json({ error: 'Email already exists' });
    }

    // Check if username already exists
    const [usernameCheck] = await db.promise().query(
      'SELECT user_id FROM users WHERE username = ?',
      [username]
    );
    if (usernameCheck.length > 0) {
      return res.status(409).json({ error: 'Username already exists' });
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // Insert new user
    const [result] = await db.promise().query(
      `INSERT INTO users (username, email, password_hash, role, first_name, last_name, phone) 
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [username, email, passwordHash, role, first_name || null, last_name || null, phone || null]
    );

    res.status(201).json({ 
      success: true, 
      message: 'User created successfully',
      userId: result.insertId 
    });
  } catch (error) {
    console.error('Create user error:', error);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

// Update user role
router.put('/users/:userId/role', async (req, res) => {
  const { userId } = req.params;
  const { role } = req.body;
  const adminId = req.user.user_id;

  if (!['user', 'owner', 'admin', 'agent'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }

  try {
    // Get current role
    const [currentUser] = await db.promise().query(
      'SELECT user_id, role FROM users WHERE user_id = ?',
      [userId]
    );

    if (currentUser.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (currentUser[0].role === role) {
      return res.json({ success: true, message: 'User role is already set', role });
    }

    // Update role (this is the source of truth and must never be undone by
    // a failure in the audit log insert below).
    await db.promise().query(
      'UPDATE users SET role = ? WHERE user_id = ?',
      [role, userId]
    );

    try {
      // Log role change (best-effort audit trail - a failure here must not
      // report the role change as failed when the role was actually updated).
      await db.promise().query(
        'INSERT INTO role_changes (user_id, old_role, new_role, changed_by) VALUES (?, ?, ?, ?)',
        [userId, currentUser[0].role, role, adminId]
      );
    } catch (auditErr) {
      console.error(`Role change applied for user ${userId} but audit log insert failed:`, auditErr);
    }

    res.json({ success: true, message: 'User role updated successfully', role });
  } catch (error) {
    console.error('Update user role error:', error);
    res.status(500).json({ error: 'Failed to update user role' });
  }
});

// Update user profile (admin)
router.put('/users/:userId', async (req, res) => {
  const { userId } = req.params;
  const {
    username,
    email,
    first_name,
    last_name,
    phone,
    role,
    password
  } = req.body;

  if (role !== undefined && !['user', 'owner', 'admin', 'agent'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }

  try {
    const [existingUser] = await db.promise().query(
      'SELECT user_id FROM users WHERE user_id = ?'
      , [userId]
    );

    if (existingUser.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (email) {
      const [emailCheck] = await db.promise().query(
        'SELECT user_id FROM users WHERE email = ? AND user_id != ?'
        , [email, userId]
      );
      if (emailCheck.length > 0) {
        return res.status(409).json({ error: 'Email already in use' });
      }
    }

    if (username) {
      const [userCheck] = await db.promise().query(
        'SELECT user_id FROM users WHERE username = ? AND user_id != ?'
        , [username, userId]
      );
      if (userCheck.length > 0) {
        return res.status(409).json({ error: 'Username already in use' });
      }
    }

    const updates = [];
    const values = [];

    if (username !== undefined) {
      updates.push('username = ?');
      values.push(username || null);
    }
    if (email !== undefined) {
      updates.push('email = ?');
      values.push(email || null);
    }
    if (first_name !== undefined) {
      updates.push('first_name = ?');
      values.push(first_name || null);
    }
    if (last_name !== undefined) {
      updates.push('last_name = ?');
      values.push(last_name || null);
    }
    if (role !== undefined) {
      updates.push('role = ?');
      values.push(role);
    }

    const { phone: phoneColumn } = await getUserColumns();
    if (phoneColumn && phone !== undefined) {
      updates.push(`${phoneColumn} = ?`);
      values.push(phone || null);
    }

    if (password) {
      const salt = await bcrypt.genSalt(10);
      const passwordHash = await bcrypt.hash(password, salt);
      updates.push('password_hash = ?');
      values.push(passwordHash);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No changes provided' });
    }

    values.push(userId);
    await db.promise().query(
      `UPDATE users SET ${updates.join(', ')} WHERE user_id = ?`
      , values
    );

    res.json({ success: true, message: 'User updated successfully' });
  } catch (error) {
    console.error('Update user error:', error);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

// Archive user (soft delete)
router.patch('/users/:userId/archive', async (req, res) => {
  const { userId } = req.params;
  const adminId = req.user.user_id;

  // Prevent self-archiving
  if (parseInt(userId) === adminId) {
    return res.status(400).json({ error: 'Cannot archive your own account' });
  }

  try {
    await db.promise().query(
      'UPDATE users SET archived = 1, archived_at = NOW(), archived_by = ? WHERE user_id = ?',
      [adminId, userId]
    );
    res.json({ success: true, message: 'User archived successfully' });
  } catch (error) {
    console.error('Archive user error:', error);
    res.status(500).json({ error: 'Failed to archive user' });
  }
});

// Restore archived user
router.patch('/users/:userId/restore', async (req, res) => {
  const { userId } = req.params;

  try {
    await db.promise().query(
      'UPDATE users SET archived = 0, archived_at = NULL, archived_by = NULL WHERE user_id = ?',
      [userId]
    );
    res.json({ success: true, message: 'User restored successfully' });
  } catch (error) {
    console.error('Restore user error:', error);
    res.status(500).json({ error: 'Failed to restore user' });
  }
});

// Delete user (permanent deletion)
router.delete('/users/:userId', async (req, res) => {
  const { userId } = req.params;
  const adminId = req.user.user_id;

  if (parseInt(userId) === adminId) {
    return res.status(400).json({ error: 'Cannot delete your own account' });
  }

  try {
    await archiveTransaction(async connection => {
      const [existing] = await connection.query('SELECT user_id FROM users WHERE user_id = ? FOR UPDATE', [userId]);
      if (!existing.length) throw archiveFailure('User not found.', 404);
      const [financialLinks] = await connection.query(
        `SELECT booking_id FROM hotel_bookings WHERE user_id = ? OR hotel_id IN
         (SELECT hotel_id FROM hotel_owners WHERE user_id = ?) LIMIT 1 FOR UPDATE`, [userId, userId]
      );
      if (financialLinks.length) throw archiveFailure('This account is linked to booking/payment history. Archive the account instead of deleting it.');
      await auditArchive(connection, req.user, 'user', Number(userId), 'permanent_delete', 'Legacy admin cleanup: no linked booking history');
      await connection.query('DELETE FROM users WHERE user_id = ?', [userId]);
    });

    res.json({ success: true, message: 'User deleted permanently' });
  } catch (error) {
    console.error('Delete user error:', error);
    return respondArchiveError(res, error, 'Failed to delete user');
  }
});

// Get all bookings with details
router.get('/bookings', async (req, res) => {
  try {
    const [bookings] = await db.promise().query(`
      SELECT 
        b.*, ${archiveSql('booking', 'b', req.user.user_id)} AS archived,
        ${archiveSql('booking', 'b', req.user.user_id, true)} AS archived_at,
        u.username,
        u.email,
        b.hotel_name,
        b.check_in as check_in_date,
        b.check_out as check_out_date,
        b.guests as number_of_guests,
        b.created_at as booking_date
      FROM hotel_bookings b
      JOIN users u ON b.user_id = u.user_id
      WHERE ${archiveSql('booking', 'b', req.user.user_id)} = 0
      ORDER BY b.created_at DESC
    `);
    res.json(bookings);
  } catch (error) {
    console.error('Get bookings error:', error);
    res.status(500).json({ error: 'Failed to fetch bookings' });
  }
});

// Update booking status (admin)
router.put('/bookings/:bookingId/status', async (req, res) => {
  const { bookingId } = req.params;
  const { status } = req.body;

  if (!['pending', 'confirmed', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  try {
    const [existing] = await db.promise().query(
      'SELECT booking_id, status, rooms, hotel_id, policy_snapshot FROM hotel_bookings WHERE booking_id = ?',
      [bookingId]
    );

    if (existing.length === 0) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    const current = existing[0];
    if (externalPaymentBooking(current)) return res.json(await updatePayAtPropertyBookingStatus(req.user, bookingId, status));
    await db.promise().query(
      'UPDATE hotel_bookings SET status = ? WHERE booking_id = ?',
      [status, bookingId]
    );

    if (current.hotel_id && current.status !== status) {
      const roomDelta = Number(current.rooms) || 0;
      if (roomDelta > 0) {
        try {
          if (status === 'confirmed' && current.status !== 'confirmed') {
            await db.promise().query(
              'UPDATE hotels SET rooms_available = GREATEST(rooms_available - ?, 0) WHERE hotel_id = ? AND rooms_available IS NOT NULL',
              [roomDelta, current.hotel_id]
            );
          }

          if (status === 'cancelled' && current.status === 'confirmed') {
            await db.promise().query(
              'UPDATE hotels SET rooms_available = rooms_available + ? WHERE hotel_id = ? AND rooms_available IS NOT NULL',
              [roomDelta, current.hotel_id]
            );
          }
        } catch (availabilityError) {
          if (availabilityError.code !== 'ER_BAD_FIELD_ERROR') {
            throw availabilityError;
          }
        }
      }
    }

    res.json({ success: true, message: 'Booking status updated successfully' });
  } catch (error) {
    console.error('Update booking status error:', error);
    if (error.status) return respondBookingPolicyError(res, error);
    res.status(500).json({ error: 'Failed to update booking status' });
  }
});

// Delete booking (admin) - Changed to archive
router.delete('/bookings/:bookingId', async (req, res) => {
  const { bookingId } = req.params;

  try {
    if (req.query.hardDelete || req.body?.hardDelete) return res.status(403).json({ error: 'Financial records cannot be permanently deleted.' });
    res.json(await setPersonalArchive(req.user, 'booking', bookingId, true, req.body?.reason));
  } catch (error) {
    console.error('Archive booking error:', error);
    return respondArchiveError(res, error, 'Failed to archive booking');
  }
});

// Get role change history
router.get('/role-changes', async (req, res) => {
  try {
    const [changes] = await db.promise().query(`
      SELECT 
        rc.*,
        u.username,
        u.email,
        admin.username as changed_by_username
      FROM role_changes rc
      JOIN users u ON rc.user_id = u.user_id
      JOIN users admin ON rc.changed_by = admin.user_id
      ORDER BY rc.changed_at DESC
      LIMIT 50
    `);
    res.json(changes);
  } catch (error) {
    console.error('Get role changes error:', error);
    res.status(500).json({ error: 'Failed to fetch role changes' });
  }
});

// ── Attractions ──────────────────────────────────────────────────────────────
// Migration 019 adds the detail fields the public page renders plus a JSON
// gallery column. Probe once so this controller keeps working on a database
// that has not run the migration yet.
let attractionColumnCache = null;
const getAttractionColumns = async () => {
  if (attractionColumnCache) return attractionColumnCache;

  const [rows] = await db.promise().query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'attractions'
       AND column_name IN ('municipality', 'category', 'image_urls', 'opening_hours',
                           'entrance_fee', 'visit_duration', 'best_time_to_visit',
                           'difficulty_level', 'category_tags', 'dangerous_animals')`
  );

  const present = new Set(rows.map((row) => row.COLUMN_NAME || row.column_name));
  attractionColumnCache = {
    municipality: present.has('municipality'),
    category: present.has('category'),
    imageUrls: present.has('image_urls'),
    openingHours: present.has('opening_hours'),
    entranceFee: present.has('entrance_fee'),
    visitDuration: present.has('visit_duration'),
    bestTimeToVisit: present.has('best_time_to_visit'),
    difficultyLevel: present.has('difficulty_level'),
    categoryTags: present.has('category_tags'),
    dangerousAnimals: present.has('dangerous_animals'),
  };
  return attractionColumnCache;
};

const parseJsonObjectInput = (value) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (Array.isArray(value)) return JSON.stringify(value.filter(Boolean));
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) return trimmed; // already a JSON array
    return JSON.stringify(trimmed.split(',').map((item) => item.trim()).filter(Boolean));
  }
  return JSON.stringify([String(value)]);
};

// Exposes the gallery as `images` (array of URL strings) — the exact shape
// AttractionDetails.jsx builds its gallery from.
const mapAdminAttraction = (row) => {
  if (!row) return row;
  const images = parseJsonArrayColumn(row.image_urls);
  return {
    ...row,
    image_urls: images,
    images,
    category_tags: parseJsonArrayColumn(row.category_tags),
    image_url: row.image_url || images[0] || null,
  };
};

// Get all attractions
router.get('/attractions', async (req, res) => {
  try {
    const cols = await getAttractionColumns();

    // Join reviews on attraction_id (matching the public query) — the old
    // join used poi_id, which only a minority of reviews populate, so the
    // admin saw different ratings than users did.
    const [attractions] = await db.promise().query(`
      SELECT
        a.*,
        COUNT(DISTINCT r.review_id) as review_count,
        COALESCE(ROUND(AVG(r.rating), 1), 0) as avg_rating
      FROM attractions a
      LEFT JOIN reviews r ON a.id = r.attraction_id AND r.moderated = 1
      WHERE (a.archived IS NULL OR a.archived = 0)
      GROUP BY a.id
      ORDER BY a.name ASC
    `);

    res.json((attractions || []).map((row) => {
      const mapped = mapAdminAttraction(row);
      // Legacy columns that may not exist yet — keep the shape stable.
      if (!cols.categoryTags) mapped.category_tags = [];
      return mapped;
    }));
  } catch (error) {
    console.error('Get attractions error:', error);
    res.status(500).json({ error: 'Failed to fetch attractions' });
  }
});

// Get a single attraction (admin) — used by the edit form
router.get('/attractions/:id', async (req, res, next) => {
  const { id } = req.params;
  // `archived` is a real route registered further down — without this the
  // param route would swallow it (id would be the literal "archived").
  if (!/^\d+$/.test(String(id))) return next();

  try {
    // Archived rows are hidden, matching GET /attractions above.
    const [rows] = await db.promise().query(
      'SELECT * FROM attractions WHERE id = ? AND (archived IS NULL OR archived = 0)',
      [id]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'Attraction not found' });
    }
    res.json(mapAdminAttraction(rows[0]));
  } catch (error) {
    console.error('Get attraction error:', error);
    res.status(500).json({ error: 'Failed to fetch attraction' });
  }
});

// Create attraction
router.post('/attractions', async (req, res) => {
  const body = req.body || {};
  const { name, description, location, image_url, latitude, longitude } = body;

  if (!name || !location) {
    return res.status(400).json({ error: 'Name and location are required' });
  }

  try {
    const cols = await getAttractionColumns();

    const fields = ['name', 'description', 'location', 'image_url', 'latitude', 'longitude'];
    const values = [
      name,
      description || null,
      location,
      image_url || null,
      latitude === '' || latitude === null || latitude === undefined ? null : Number(latitude),
      longitude === '' || longitude === null || longitude === undefined ? null : Number(longitude),
    ];

    const optional = [
      ['municipality', 'municipality', (v) => v || null],
      ['category', 'category', (v) => v || 'attraction'],
      ['opening_hours', 'openingHours', (v) => v || null],
      ['entrance_fee', 'entranceFee', (v) => (v === '' || v === null || v === undefined ? null : Number(v))],
      ['visit_duration', 'visitDuration', (v) => v || null],
      ['best_time_to_visit', 'bestTimeToVisit', (v) => v || null],
      ['difficulty_level', 'difficultyLevel', (v) => v || null],
      ['dangerous_animals', 'dangerousAnimals', (v) => v || null],
    ];

    for (const [key, column, normalise] of optional) {
      if (!cols[column]) continue;
      if (body[key] === undefined) continue;
      fields.push(key);
      values.push(normalise(body[key]));
    }

    if (cols.categoryTags && body.category_tags !== undefined) {
      fields.push('category_tags');
      values.push(parseJsonObjectInput(body.category_tags));
    }

    if (cols.imageUrls) {
      const gallery = Array.isArray(body.image_urls) ? body.image_urls.filter(Boolean) : [];
      fields.push('image_urls');
      values.push(gallery.length ? JSON.stringify(gallery) : null);
      // Derive the cover from the gallery when no cover was supplied.
      if (!image_url && gallery.length) {
        const idx = fields.indexOf('image_url');
        if (idx !== -1) values[idx] = gallery[0];
      }
    }

    const [result] = await db.promise().query(
      `INSERT INTO attractions (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
      values
    );

    res.json({ success: true, attractionId: result.insertId });
  } catch (error) {
    console.error('Create attraction error:', error);
    res.status(500).json({ error: 'Failed to create attraction' });
  }
});

// Update attraction — partial update: only keys present in the body are
// written, so callers (e.g. the Maps module) can send just the coordinates
// without nulling out the rest of the record.
router.put('/attractions/:id', async (req, res) => {
  const { id } = req.params;
  const body = req.body || {};

  if (body.name !== undefined && !String(body.name).trim()) {
    return res.status(400).json({ error: 'Name cannot be empty' });
  }

  try {
    const [existingRows] = await db.promise().query('SELECT * FROM attractions WHERE id = ?', [id]);
    if (!existingRows.length) {
      return res.status(404).json({ error: 'Attraction not found' });
    }
    const existing = existingRows[0];
    const cols = await getAttractionColumns();

    const setClauses = [];
    const values = [];

    const simple = (key) => {
      if (body[key] === undefined) return;
      setClauses.push(`${key} = ?`);
      values.push(body[key] === '' ? null : body[key]);
    };

    simple('name');
    simple('description');
    simple('location');
    if (cols.municipality) simple('municipality');
    if (cols.openingHours) simple('opening_hours');
    if (cols.visitDuration) simple('visit_duration');
    if (cols.bestTimeToVisit) simple('best_time_to_visit');
    if (cols.difficultyLevel) simple('difficulty_level');
    if (cols.dangerousAnimals) simple('dangerous_animals');

    if (body.category !== undefined && cols.category) {
      setClauses.push('category = ?');
      values.push(body.category || 'attraction');
    }

    if (body.latitude !== undefined) {
      setClauses.push('latitude = ?');
      values.push(body.latitude === '' || body.latitude === null ? null : Number(body.latitude));
    }
    if (body.longitude !== undefined) {
      setClauses.push('longitude = ?');
      values.push(body.longitude === '' || body.longitude === null ? null : Number(body.longitude));
    }

    if (body.entrance_fee !== undefined && cols.entranceFee) {
      setClauses.push('entrance_fee = ?');
      values.push(body.entrance_fee === '' || body.entrance_fee === null ? null : Number(body.entrance_fee));
    }

    if (body.category_tags !== undefined && cols.categoryTags) {
      setClauses.push('category_tags = ?');
      values.push(parseJsonObjectInput(body.category_tags));
    }

    if (cols.imageUrls && body.image_urls !== undefined) {
      const gallery = Array.isArray(body.image_urls) ? body.image_urls.filter(Boolean) : [];
      setClauses.push('image_urls = ?');
      values.push(gallery.length ? JSON.stringify(gallery) : null);
      // Keep the cover in sync when it was not sent explicitly.
      if (body.image_url === undefined) {
        const cover = gallery[0] || null;
        setClauses.push('image_url = ?');
        values.push(cover);
      }
    } else if (body.image_url !== undefined) {
      setClauses.push('image_url = ?');
      values.push(body.image_url || null);
    }

    if (!setClauses.length) {
      return res.json({ success: true, message: 'No changes to save' });
    }

    await db.promise().query(
      `UPDATE attractions SET ${setClauses.join(', ')} WHERE id = ?`,
      [...values, id]
    );

    const [rows] = await db.promise().query('SELECT * FROM attractions WHERE id = ?', [id]);
    res.json({
      success: true,
      message: 'Attraction updated successfully',
      attraction: mapAdminAttraction(rows[0]),
      // Handy for callers that only care whether the cover moved.
      previous_image_url: existing.image_url,
    });
  } catch (error) {
    console.error('Update attraction error:', error);
    res.status(500).json({ error: 'Failed to update attraction' });
  }
});

// Upload gallery images for an attraction.
// Fixed destination directory (not driven by req.body) so the multer
// destination callback can never race with FormData part ordering.
const attractionGalleryDir = path.join(__dirname, '..', 'uploads', 'attractions');
const attractionGalleryUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      if (!fs.existsSync(attractionGalleryDir)) {
        fs.mkdirSync(attractionGalleryDir, { recursive: true });
      }
      cb(null, attractionGalleryDir);
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('Only image uploads are allowed'));
  },
});

router.post('/attractions/:id/gallery', async (req, res) => {
  attractionGalleryUpload.array('images', 10)(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    const { id } = req.params;
    if (!req.files?.length) {
      return res.status(400).json({ error: 'No files provided' });
    }

    const urls = req.files.map((f) => `/uploads/attractions/${f.filename}`);

    try {
      const cols = await getAttractionColumns();
      if (cols.imageUrls) {
        const [rows] = await db.promise().query('SELECT image_urls FROM attractions WHERE id = ?', [id]);
        if (!rows.length) {
          return res.status(404).json({ error: 'Attraction not found' });
        }
        const current = parseJsonArrayColumn(rows[0].image_urls);
        const merged = [...current, ...urls];
        await db.promise().query('UPDATE attractions SET image_urls = ? WHERE id = ?', [
          JSON.stringify(merged),
          id,
        ]);
      }
      res.json({ success: true, urls });
    } catch (error) {
      console.error('Attraction gallery upload error:', error);
      res.status(500).json({ error: 'Failed to save gallery images' });
    }
  });
});

// Delete attraction — archive by default; ?hardDelete=true removes it for good
router.delete('/attractions/:id', async (req, res) => {
  const { id } = req.params;
  const hardDelete = ['1', 'true', 'yes'].includes(String(req.query.hardDelete || '').toLowerCase());

  try {
    if (hardDelete) {
      return res.json(await deleteArchivedContent(req.user, 'attraction', id, req.body));
    }

    res.json(await setContentArchive(req.user, 'attraction', id, true));
  } catch (error) {
    console.error('Archive attraction error:', error);
    return respondArchiveError(res, error, 'Failed to archive attraction');
  }
});

// ── Business legitimacy verification (permit / DOT / PhilGEPS) ──────────────
// GET /api/admin/business-profiles?status=pending|verified|rejected
router.get('/business-profiles', async (req, res) => {
  try {
    const credentialType = req.query.credential_type || 'all', credentialState = req.query.credential_state || 'all';
    if (!['all', ...CREDENTIAL_TYPES.map(type => type.key)].includes(credentialType) || !['all', 'expired', 'expiring_soon', 'flagged', 'unknown', 'missing', 'incomplete', 'pending', 'rejected', 'current'].includes(credentialState)) return res.status(400).json({ error: 'Invalid credential filter.' });
    const status = ['pending', 'verified', 'rejected'].includes(req.query.status)
      ? req.query.status
      : null;

    const [profiles] = await db.promise().query(
      `SELECT bp.id, bp.owner_id, bp.business_name, bp.business_email, bp.business_phone,
              bp.business_address, bp.tax_id, bp.verification_status, bp.rejection_reason,
              bp.verified_at, bp.updated_at,
              bp.business_permit_no, bp.business_permit_expiry, bp.business_permit_file,
              bp.dot_no, bp.dot_expiry, bp.dot_file,
              bp.philgeps_no, bp.philgeps_expiry, bp.philgeps_file,
              bp.registration_authority, bp.registration_no, bp.registration_expiry, bp.registration_file,
              bp.sanitary_permit_no, bp.sanitary_permit_expiry, bp.sanitary_permit_file, bp.credential_flags,
              u.username, u.email, u.first_name, u.last_name
       FROM business_profiles bp
       JOIN users u ON u.user_id = bp.owner_id
       ${status ? 'WHERE bp.verification_status = ?' : ''}
       ORDER BY FIELD(bp.verification_status, 'pending', 'rejected', 'verified'), bp.updated_at DESC`,
      status ? [status] : []
    );

    const data = profiles.map(serializeCredentialProfile).filter(profile => credentialMatches(profile.credentials, { type: credentialType, state: credentialState }));
    res.set('Cache-Control', 'private, no-store').json({ success: true, data });
  } catch (error) {
    console.error('Get business profiles error:', error);
    if (error.status || ['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(error.code)) return respondCredentialError(res, error);
    res.status(500).json({ error: 'Failed to fetch business profiles' });
  }
});

router.put('/business-profiles/:id/credentials/:type/flag', async (req, res) => {
  try { res.set('Cache-Control', 'private, no-store').json(await flagBusinessCredential(req.user, req.params.id, req.params.type, req.body)); }
  catch (error) { return respondCredentialError(res, error); }
});

// GET /api/admin/reviews - every review across hotels and attractions.
// LEFT JOINs are deliberate: the owner-side review list INNER JOINs hotels,
// which silently drops every attraction review.
router.get('/reviews', async (req, res) => {
  try {
    const [reviews] = await db.promise().query(
      `SELECT
         r.review_id, r.user_id, r.hotel_id, r.attraction_id, r.room_id,
         r.booking_id, r.rating, r.comment,
         r.owner_reply, r.owner_reply_date, r.review_date,
         r.moderated, r.helpful_count,
         h.name AS hotel_name,
         a.name AS attraction_name,
         u.username, u.email, u.first_name, u.last_name
       FROM reviews r
       LEFT JOIN hotels h ON r.hotel_id = h.hotel_id
       LEFT JOIN attractions a ON r.attraction_id = a.id
       LEFT JOIN users u ON r.user_id = u.user_id
       ORDER BY r.review_date DESC`
    );

    res.json(reviews);
  } catch (error) {
    console.error('Get reviews error:', error);
    res.status(500).json({ error: 'Failed to fetch reviews' });
  }
});

// PUT /api/admin/reviews/:reviewId/moderate - hide (moderated=0) or restore (moderated=1)
router.put('/reviews/:reviewId/moderate', async (req, res) => {
  const { moderated } = req.body;

  if (typeof moderated !== 'boolean') {
    return res.status(400).json({ error: 'moderated must be a boolean' });
  }

  try {
    const result = await setReviewModerated({
      reviewId: req.params.reviewId,
      moderator: req.user,
      moderated,
    });

    if (result.status !== 200) {
      return res.status(result.status).json(result.body);
    }

    res.json(result.body);
  } catch (error) {
    console.error('Moderate review error:', error);
    res.status(500).json({ error: 'Failed to moderate review' });
  }
});

// PUT /api/admin/business-profiles/:id/verification
router.put('/business-profiles/:id/verification', async (req, res) => {
  const { verification_status, rejection_reason } = req.body;

  if (!['pending', 'verified', 'rejected'].includes(verification_status)) {
    return res.status(400).json({ error: 'verification_status must be pending, verified or rejected' });
  }
  if (verification_status === 'rejected' && !String(rejection_reason || '').trim()) {
    return res.status(400).json({ error: 'A rejection reason is required' });
  }

  try {
    const [result] = await db.promise().query(
      `UPDATE business_profiles
       SET verification_status = ?,
           rejection_reason = ?,
           verified_at = CASE WHEN ? = 'verified' THEN NOW() ELSE NULL END,
           updated_at = NOW()
       WHERE id = ?`,
      [
        verification_status,
        verification_status === 'rejected' ? String(rejection_reason).trim() : null,
        verification_status,
        req.params.id
      ]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Business profile not found' });
    }

    res.json({ success: true, verification_status });
  } catch (error) {
    console.error('Verify business profile error:', error);
    res.status(500).json({ error: 'Failed to update verification' });
  }
});

// Get all hotels with owners
router.get('/hotels', async (req, res) => {
  try {
    const [hotels] = await db.promise().query(`
      SELECT 
        h.*,
        GROUP_CONCAT(DISTINCT u.user_id) as owner_ids,
        GROUP_CONCAT(DISTINCT CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')) SEPARATOR ', ') as owner_names,
        GROUP_CONCAT(DISTINCT u.email SEPARATOR ', ') as owner_emails
      FROM hotels h
      LEFT JOIN hotel_owners ho ON h.hotel_id = ho.hotel_id
      LEFT JOIN users u ON ho.user_id = u.user_id
      WHERE h.archived = 0
      GROUP BY h.hotel_id
      ORDER BY h.created_at DESC
    `);

    const formatted = hotels.map(hotel => {
      // hotels.image_urls is a native JSON column: mysql2 already decoded it,
      // so JSON.parse(array) threw and blanked the admin gallery.
      const amenities = parseJsonArrayColumn(hotel.amenities);
      const image_urls = parseJsonArrayColumn(hotel.image_urls);

      return {
        ...hotel,
        amenities,
        image_urls,
        owner_ids: hotel.owner_ids ? hotel.owner_ids.split(',').map(id => Number(id)) : [],
        owner_names: hotel.owner_names ? hotel.owner_names.replace(/\s+,/g, ',').trim() : '',
        owner_emails: hotel.owner_emails || ''
      };
    });

    res.json(formatted);
  } catch (error) {
    console.error('Get hotels error:', error);
    res.status(500).json({ error: 'Failed to fetch hotels' });
  }
});

// Create hotel (admin)
router.post('/hotels', async (req, res) => {
  const {
    name,
    location,
    description,
    price_per_night,
    currency,
    rating,
    rooms_total,
    rooms_available,
    amenities,
    image_url,
    image_urls,
    map_url,
    latitude,
    longitude,
    contact_phone,
    contact_email,
    is_active,
    allowed_payment_methods,
    reservation_fee
  } = req.body;

  if (!name || !location) {
    return res.status(400).json({ error: 'Hotel name and location are required' });
  }

  // price_per_night is NOT NULL: reject an omitted/blank value outright rather
  // than letting Number('') coerce it to 0 and create a ₱0.00 listing.
  const priceResult = parsePriceInput(price_per_night);
  if (priceResult.error) {
    return res.status(400).json({ error: priceResult.error });
  }
  if (priceResult.skip) {
    return res.status(400).json({ error: 'Price per night is required' });
  }
  const price = priceResult.value;

  const feeResult = parseReservationFeeInput(reservation_fee);
  if (feeResult.error) {
    return res.status(400).json({ error: feeResult.error });
  }

  try {
    const parsedAmenities = parseAmenitiesInput(amenities);
    const parsedImageUrls = parseImageUrlsInput(image_urls);
    const hotelColumns = await getHotelColumns();
    const primaryImage = image_url || (parsedImageUrls ? JSON.parse(parsedImageUrls)[0] : null);
    const normalizedStatus = normalizeIsActive(is_active);

    const insertColumns = [
      'name', 'location', 'description', 'price_per_night', 'currency', 'rating',
      'rooms_total', 'rooms_available', 'amenities', 'image_url', 'map_url',
      'latitude', 'longitude', 'contact_phone', 'contact_email', 'is_active'
    ];
    const insertValues = [
      name,
      location,
      description || null,
      price,
      currency || 'PHP',
      rating ?? null,
      rooms_total ?? null,
      rooms_available ?? null,
      parsedAmenities ?? null,
      primaryImage || null,
      map_url || null,
      latitude ?? null,
      longitude ?? null,
      contact_phone || null,
      contact_email || null,
      normalizedStatus === undefined ? 1 : normalizedStatus
    ];

    if (hotelColumns.imageUrls) {
      insertColumns.splice(10, 0, 'image_urls');
      insertValues.splice(10, 0, parsedImageUrls ?? null);
    }

    if (hotelColumns.allowedPaymentMethods) {
      insertColumns.push('allowed_payment_methods');
      insertValues.push(parsePaymentMethodsInput(allowed_payment_methods));
    }

    if (hotelColumns.reservationFee) {
      insertColumns.push('reservation_fee');
      insertValues.push(feeResult.value ?? null);
    }

    // Policy / house-rule fields (is_active handled above via normalizeIsActive)
    const policyResult = parsePolicyFields({ ...req.body, is_active: undefined });
    if (policyResult.error) {
      return res.status(400).json({ error: policyResult.error });
    }
    Object.entries(policyResult.fields).forEach(([column, value]) => {
      insertColumns.push(column);
      insertValues.push(value);
    });

    const [result] = await db.promise().query(
      `INSERT INTO hotels
        (${insertColumns.join(', ')})
       VALUES (${insertColumns.map(() => '?').join(', ')})`
      , insertValues
    );

    res.status(201).json({ success: true, hotel_id: result.insertId });
  } catch (error) {
    console.error('Create hotel error:', error);
    res.status(500).json({ error: 'Failed to create hotel' });
  }
});

// Update hotel details
router.put('/hotels/:id', async (req, res) => {
  const { id } = req.params;
  const {
    name,
    location,
    description,
    price_per_night,
    currency,
    rating,
    rooms_total,
    rooms_available,
    amenities,
    image_url,
    image_urls,
    map_url,
    latitude,
    longitude,
    contact_phone,
    contact_email,
    is_active,
    allowed_payment_methods,
    reservation_fee
  } = req.body;

  try {
    const fields = [];
    const values = [];
    const hotelColumns = await getHotelColumns();

    if (name !== undefined) { fields.push('name = ?'); values.push(name); }
    if (location !== undefined) { fields.push('location = ?'); values.push(location); }
    if (description !== undefined) { fields.push('description = ?'); values.push(description); }
    const priceResult = parsePriceInput(price_per_night);
    if (priceResult.error) {
      return res.status(400).json({ error: priceResult.error });
    }
    if (!priceResult.skip) { fields.push('price_per_night = ?'); values.push(priceResult.value); }
    if (currency !== undefined) { fields.push('currency = ?'); values.push(currency); }
    if (rating !== undefined) { fields.push('rating = ?'); values.push(rating); }
    if (rooms_total !== undefined) { fields.push('rooms_total = ?'); values.push(rooms_total); }
    if (rooms_available !== undefined) { fields.push('rooms_available = ?'); values.push(rooms_available); }
    if (image_url !== undefined) { fields.push('image_url = ?'); values.push(image_url); }
    const parsedImageUrls = parseImageUrlsInput(image_urls);
    let galleryDropped = false;
    if (parsedImageUrls !== undefined) {
      if (hotelColumns.imageUrls) {
        fields.push('image_urls = ?');
        values.push(parsedImageUrls);
      } else {
        galleryDropped = true;
      }
    }
    if (map_url !== undefined) { fields.push('map_url = ?'); values.push(map_url); }
    if (latitude !== undefined) { fields.push('latitude = ?'); values.push(latitude); }
    if (longitude !== undefined) { fields.push('longitude = ?'); values.push(longitude); }
    if (contact_phone !== undefined) { fields.push('contact_phone = ?'); values.push(contact_phone); }
    if (contact_email !== undefined) { fields.push('contact_email = ?'); values.push(contact_email); }

    if (hotelColumns.allowedPaymentMethods && allowed_payment_methods !== undefined) {
      fields.push('allowed_payment_methods = ?');
      values.push(parsePaymentMethodsInput(allowed_payment_methods));
    }
    if (hotelColumns.reservationFee) {
      const feeResult = parseReservationFeeInput(reservation_fee);
      if (feeResult.error) {
        return res.status(400).json({ error: feeResult.error });
      }
      if (!feeResult.skip) { fields.push('reservation_fee = ?'); values.push(feeResult.value); }
    }

    const parsedAmenities = parseAmenitiesInput(amenities);
    if (parsedAmenities !== undefined) {
      fields.push('amenities = ?');
      values.push(parsedAmenities);
    }

    const normalizedStatus = normalizeIsActive(is_active);
    if (normalizedStatus !== undefined) {
      fields.push('is_active = ?');
      values.push(normalizedStatus);
    }

    // Policy / house-rule fields (is_active handled above via normalizeIsActive)
    const policyResult = parsePolicyFields({ ...req.body, is_active: undefined });
    if (policyResult.error) {
      return res.status(400).json({ error: policyResult.error });
    }
    Object.entries(policyResult.fields).forEach(([column, value]) => {
      fields.push(`${column} = ?`);
      values.push(value);
    });

    if (fields.length === 0) {
      return res.status(400).json({ error: 'No fields provided for update' });
    }

    values.push(id);

    await db.promise().query(
      `UPDATE hotels SET ${fields.join(', ')} WHERE hotel_id = ?`,
      values
    );

    res.json({
      success: true,
      message: 'Hotel updated successfully',
      ...(galleryDropped ? { warning: GALLERY_COLUMN_WARNING } : {})
    });
  } catch (error) {
    console.error('Update hotel error:', error);
    res.status(500).json({ error: 'Failed to update hotel' });
  }
});

// Fixed destination directory (not driven by req.body) so the multer destination
// callback can never race with FormData part ordering.
const hotelGalleryDir = path.join(__dirname, '..', 'uploads', 'hotels');
const hotelGalleryUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      if (!fs.existsSync(hotelGalleryDir)) {
        fs.mkdirSync(hotelGalleryDir, { recursive: true });
      }
      cb(null, hotelGalleryDir);
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`);
    },
  }),
  limits: { fileSize: HOTEL_UPLOAD_MAX_BYTES },
  fileFilter: (req, file, cb) => {
    if (file.mimetype?.startsWith('image/')) return cb(null, true);
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.svg'].includes(ext)) {
      return cb(null, true);
    }
    cb(new Error('Only image uploads are allowed'));
  },
});

// Upload hotel gallery images. Appends to the existing image_urls array so an
// admin never has to resend the whole gallery to add a photo.
router.post('/hotels/:id/gallery', async (req, res) => {
  hotelGalleryUpload.array('images', 10)(req, res, async (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          error: `Image is larger than ${Math.round(HOTEL_UPLOAD_MAX_BYTES / (1024 * 1024))}MB. Please pick a smaller file.`
        });
      }
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    const { id } = req.params;
    if (!req.files?.length) {
      return res.status(400).json({ error: 'No files provided' });
    }

    const urls = req.files.map((f) => `/uploads/hotels/${f.filename}`);

    try {
      const cols = await getHotelColumns();
      // Never report success when the images cannot be stored: an earlier
      // version returned success here and silently dropped the upload.
      if (!cols.imageUrls) {
        return res.status(500).json({
          error: 'Hotel gallery storage is unavailable: the hotels.image_urls column is missing. Restart the server to create it.'
        });
      }
      const [rows] = await db.promise().query('SELECT image_urls FROM hotels WHERE hotel_id = ?', [id]);
      if (!rows.length) {
        return res.status(404).json({ error: 'Hotel not found' });
      }
      const current = parseJsonArrayColumn(rows[0].image_urls);
      const merged = [...current, ...urls];
      await db.promise().query('UPDATE hotels SET image_urls = ? WHERE hotel_id = ?', [
        JSON.stringify(merged),
        id,
      ]);
      res.json({ success: true, urls });
    } catch (error) {
      console.error('Hotel gallery upload error:', error);
      res.status(500).json({ error: 'Failed to save gallery images' });
    }
  });
});

// Update hotel status
router.patch('/hotels/:id/status', async (req, res) => {
  const { id } = req.params;
  const normalizedStatus = normalizeIsActive(req.body?.is_active);

  if (normalizedStatus === undefined) {
    return res.status(400).json({ error: 'Invalid status value' });
  }

  try {
    await db.promise().query(
      'UPDATE hotels SET is_active = ? WHERE hotel_id = ?',
      [normalizedStatus, id]
    );
    res.json({ success: true, message: 'Hotel status updated successfully' });
  } catch (error) {
    console.error('Update hotel status error:', error);
    res.status(500).json({ error: 'Failed to update hotel status' });
  }
});

// Delete hotel - Changed to archive
router.delete('/hotels/:id', async (req, res) => {
  const { id } = req.params;

  try {
    res.json(await setContentArchive(req.user, 'hotel', id, true));
  } catch (error) {
    console.error('Archive hotel error:', error);
    return respondArchiveError(res, error, 'Failed to archive hotel');
  }
});

// Get archived hotels
router.get('/hotels/archived', async (req, res) => {
  try {
    const [hotels] = await db.promise().query(`
      SELECT h.*, 
        GROUP_CONCAT(DISTINCT u.user_id) as owner_ids,
        GROUP_CONCAT(DISTINCT CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')) SEPARATOR ', ') as owner_names
      FROM hotels h
      LEFT JOIN hotel_owners ho ON h.hotel_id = ho.hotel_id
      LEFT JOIN users u ON ho.user_id = u.user_id
      WHERE h.archived = 1
      GROUP BY h.hotel_id
      ORDER BY h.archived_at DESC
    `);
    res.json(hotels);
  } catch (error) {
    console.error('Get archived hotels error:', error);
    res.status(500).json({ error: 'Failed to fetch archived hotels' });
  }
});

// Get archived itineraries
router.get('/itineraries/archived', async (req, res) => {
  try {
    const [itineraries] = await db.promise().query(`
      SELECT i.*, u.username, u.email
      FROM itineraries i
      JOIN users u ON i.user_id = u.user_id
      WHERE i.archived = 1
      ORDER BY i.archived_at DESC
    `);
    res.json(itineraries);
  } catch (error) {
    console.error('Get archived itineraries error:', error);
    res.status(500).json({ error: 'Failed to fetch archived itineraries' });
  }
});

// Get archived attractions
router.get('/attractions/archived', async (req, res) => {
  try {
    const [attractions] = await db.promise().query(`
      SELECT * FROM attractions
      WHERE archived = 1
      ORDER BY archived_at DESC
    `);
    res.json((attractions || []).map(mapAdminAttraction));
  } catch (error) {
    console.error('Get archived attractions error:', error);
    res.status(500).json({ error: 'Failed to fetch archived attractions' });
  }
});

// Get archived payments
router.get('/payments/archived', async (req, res) => {
  try {
    res.json(await dashboardPayments(req.user, { archived: '1', allArchived: true }));
  } catch (error) {
    console.error('Get archived payments error:', error);
    return respondArchiveError(res, error, 'Failed to fetch archived payments');
  }
});

// Get chatbot conversations
router.get('/chatbot/conversations', async (req, res) => {
  try {
    const [conversations] = await db.promise().query(`
      SELECT 
        c.conversation_id,
        c.user_id,
        c.started_at,
        u.username,
        u.email,
        u.profile_picture,
        COUNT(m.message_id) as message_count,
        MAX(m.sent_at) as last_message_at,
        (
          SELECT m2.message_text FROM chatbot_messages m2
          WHERE m2.conversation_id = c.conversation_id
          ORDER BY m2.sent_at ASC LIMIT 1
        ) as first_message,
        (
          SELECT m2.language FROM chatbot_messages m2
          WHERE m2.conversation_id = c.conversation_id
          ORDER BY m2.sent_at DESC LIMIT 1
        ) as language
      FROM chatbot_conversations c
      LEFT JOIN users u ON c.user_id = u.user_id
      LEFT JOIN chatbot_messages m ON c.conversation_id = m.conversation_id
      GROUP BY c.conversation_id
      ORDER BY c.started_at DESC
      LIMIT 100
    `);
    res.json(conversations);
  } catch (error) {
    console.error('Get chatbot conversations error:', error);
    res.status(500).json({ error: 'Failed to fetch chatbot conversations' });
  }
});

// Get messages for a specific chatbot conversation (admin)
router.get('/chatbot/conversations/:conversationId/messages', async (req, res) => {
  try {
    const { conversationId } = req.params;
    const [messages] = await db.promise().query(`
      SELECT message_id, message_text, response_text, language, sent_at
      FROM chatbot_messages
      WHERE conversation_id = ?
      ORDER BY sent_at ASC
    `, [conversationId]);
    res.json(messages);
  } catch (error) {
    console.error('Get conversation messages error:', error);
    res.status(500).json({ error: 'Failed to fetch conversation messages' });
  }
});

// Delete a chatbot conversation (admin)
router.delete('/chatbot/conversations/:conversationId', async (req, res) => {
  try {
    const { conversationId } = req.params;
    await db.promise().query('DELETE FROM chatbot_messages WHERE conversation_id = ?', [conversationId]);
    await db.promise().query('DELETE FROM user_last_conversation WHERE conversation_id = ?', [conversationId]);
    await db.promise().query('DELETE FROM chatbot_conversations WHERE conversation_id = ?', [conversationId]);
    res.json({ success: true });
  } catch (error) {
    console.error('Delete conversation error:', error);
    res.status(500).json({ error: 'Failed to delete conversation' });
  }
});

// Get chatbot statistics
router.get('/chatbot/stats', async (req, res) => {
  try {
    const [totalConversations] = await db.promise().query(
      'SELECT COUNT(*) as count FROM chatbot_conversations'
    );
    const [totalMessages] = await db.promise().query(
      'SELECT COUNT(*) as count FROM chatbot_messages'
    );
    const [avgMessagesPerConvo] = await db.promise().query(
      'SELECT AVG(msg_count) as avg FROM (SELECT COUNT(*) as msg_count FROM chatbot_messages GROUP BY conversation_id) as sub'
    );
    const [todayConversations] = await db.promise().query(
      'SELECT COUNT(*) as count FROM chatbot_conversations WHERE DATE(started_at) = CURDATE()'
    );

    const [languageDistribution] = await db.promise().query(
      `SELECT language, COUNT(*) as count FROM chatbot_messages WHERE language IS NOT NULL GROUP BY language ORDER BY count DESC LIMIT 10`
    );
    const [activeUsers] = await db.promise().query(
      `SELECT COUNT(DISTINCT user_id) as count FROM chatbot_conversations WHERE user_id IS NOT NULL`
    );
    const [weeklyTrend] = await db.promise().query(
      `SELECT DATE(started_at) as day, COUNT(*) as count
       FROM chatbot_conversations
       WHERE started_at >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)
       GROUP BY DATE(started_at)
       ORDER BY day ASC`
    );

    res.json({
      totalConversations: totalConversations[0].count,
      totalMessages: totalMessages[0].count,
      avgMessagesPerConvo: avgMessagesPerConvo[0].avg || 0,
      todayConversations: todayConversations[0].count,
      activeUsers: activeUsers[0].count,
      languageDistribution,
      weeklyTrend
    });
  } catch (error) {
    console.error('Get chatbot stats error:', error);
    res.status(500).json({ error: 'Failed to fetch chatbot statistics' });
  }
});

// Start chatbot retraining job
router.post('/chatbot/retrain', async (req, res) => {
  try {
    const { language = 'all' } = req.body || {};

    const hasRunningJob = Array.from(chatbotTrainingJobs.values()).some((job) => job.status === 'running');
    if (hasRunningJob) {
      return res.status(409).json({ error: 'A chatbot training job is already running' });
    }

    const job = startChatbotTraining(language);
    res.json({
      success: true,
      message: language === 'all'
        ? 'Chatbot retraining started for all languages'
        : `Chatbot retraining started for ${language.toUpperCase()}`,
      job,
    });
  } catch (error) {
    console.error('Start chatbot retraining error:', error);
    res.status(500).json({ error: 'Failed to start chatbot retraining' });
  }
});

// Get chatbot retraining job status
router.get('/chatbot/retrain/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = chatbotTrainingJobs.get(jobId);

    if (!job) {
      return res.status(404).json({ error: 'Training job not found' });
    }

    res.json(job);
  } catch (error) {
    console.error('Get chatbot retraining status error:', error);
    res.status(500).json({ error: 'Failed to fetch chatbot retraining status' });
  }
});

// Get all itineraries (admin)
router.get('/itineraries', async (req, res) => {
  try {
    const [itineraries] = await db.promise().query(`
      SELECT 
        i.*,
        u.username,
        u.email,
        u.first_name,
        u.last_name,
        COUNT(DISTINCT ia.id) as item_count
      FROM itineraries i
      JOIN users u ON i.user_id = u.user_id
      LEFT JOIN itinerary_attractions ia ON i.itinerary_id = ia.itinerary_id
      WHERE i.archived = 0
      GROUP BY i.itinerary_id
      ORDER BY i.created_at DESC
    `);
    res.json(itineraries);
  } catch (error) {
    console.error('Get itineraries error:', error);
    res.status(500).json({ error: 'Failed to fetch itineraries' });
  }
});

// Get single itinerary details (admin)
router.get('/itineraries/:id', async (req, res) => {
  const { id } = req.params;
  
  try {
    const [itineraries] = await db.promise().query(`
      SELECT i.*, u.username, u.email, u.first_name, u.last_name
      FROM itineraries i
      JOIN users u ON i.user_id = u.user_id
      WHERE i.itinerary_id = ?
    `, [id]);
    
    if (itineraries.length === 0) {
      return res.status(404).json({ error: 'Itinerary not found' });
    }
    
    const itinerary = itineraries[0];
    
    const [items] = await db.promise().query(`
      SELECT ia.*, a.name as attraction_name, a.location as attraction_location,
             a.latitude as attraction_latitude, a.longitude as attraction_longitude
      FROM itinerary_attractions ia
      LEFT JOIN attractions a ON ia.attraction_id = a.id
      WHERE ia.itinerary_id = ?
       ORDER BY COALESCE(ia.day_number, 1), ia.order_sequence, ia.id
    `, [id]);
    
    itinerary.items = items;
    res.json(itinerary);
  } catch (error) {
    console.error('Get itinerary error:', error);
    res.status(500).json({ error: 'Failed to fetch itinerary' });
  }
});

// Delete itinerary (admin) - Changed to archive
router.delete('/itineraries/:id', async (req, res) => {
  const { id } = req.params;
  
  try {
    res.json(await setContentArchive(req.user, 'itinerary', id, true));
  } catch (error) {
    console.error('Archive itinerary error:', error);
    return respondArchiveError(res, error, 'Failed to archive itinerary');
  }
});

// Update itinerary details (admin)
router.put('/itineraries/:id', async (req, res) => {
  const { id } = req.params;
  const { name, description, start_date, end_date, status, stops } = req.body;
  if (!String(name || '').trim()) return res.status(400).json({ error: 'Itinerary name is required.' });
  let connection;

  try {
    const days = itineraryDateDays(start_date, end_date);
    connection = await db.promise().getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.query('SELECT itinerary_id FROM itineraries WHERE itinerary_id = ? FOR UPDATE', [id]);
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'Itinerary not found' });
    }
    if (stops !== undefined) {
      const [existing] = await connection.query('SELECT id, day_number FROM itinerary_attractions WHERE itinerary_id = ? FOR UPDATE', [id]);
      const maxDay = days || 365;
      const checked = validateAdminStops(stops, existing, maxDay);
      const counts = new Map();
      for (const stop of checked) {
        const order = counts.get(stop.day) || 0;
        counts.set(stop.day, order + 1);
        await connection.query(
          'UPDATE itinerary_attractions SET day_number = ?, order_sequence = ?, start_time = ?, latitude = ?, longitude = ? WHERE id = ? AND itinerary_id = ?',
          [stop.day, order, stop.time, stop.lat, stop.lng, stop.id, id]
        );
      }
    }
    await connection.query(
      `UPDATE itineraries
       SET name = ?, description = ?, start_date = ?, end_date = ?, status = ?
       WHERE itinerary_id = ?`,
      [
        name.trim(),
        description || null,
        start_date || null,
        end_date || null,
        status || 'planning',
        id
      ]
    );
    await connection.commit();
    res.json({ success: true, message: 'Itinerary updated successfully' });
  } catch (error) {
    if (connection) await connection.rollback();
    console.error('Update itinerary error:', error);
    res.status(error instanceof AdminItineraryValidationError ? 400 : 500).json({ error: error instanceof AdminItineraryValidationError ? error.message : 'Failed to update itinerary' });
  } finally {
    connection?.release();
  }
});

// Restore archived booking
router.put('/bookings/:bookingId/restore', async (req, res) => {
  const { bookingId } = req.params;

  try {
    res.json(await setPersonalArchive(req.user, 'booking', bookingId, false));
  } catch (error) {
    console.error('Restore booking error:', error);
    return respondArchiveError(res, error, 'Failed to restore booking');
  }
});

// Restore archived hotel
router.put('/hotels/:hotelId/restore', async (req, res) => {
  const { hotelId } = req.params;

  try {
    res.json(await setContentArchive(req.user, 'hotel', hotelId, false));
  } catch (error) {
    console.error('Restore hotel error:', error);
    return respondArchiveError(res, error, 'Failed to restore hotel');
  }
});

// Restore archived itinerary
router.put('/itineraries/:itineraryId/restore', async (req, res) => {
  const { itineraryId } = req.params;

  try {
    res.json(await setContentArchive(req.user, 'itinerary', itineraryId, false));
  } catch (error) {
    console.error('Restore itinerary error:', error);
    return respondArchiveError(res, error, 'Failed to restore itinerary');
  }
});

// Restore archived attraction
router.put('/attractions/:attractionId/restore', async (req, res) => {
  const { attractionId } = req.params;

  try {
    res.json(await setContentArchive(req.user, 'attraction', attractionId, false));
  } catch (error) {
    console.error('Restore attraction error:', error);
    return respondArchiveError(res, error, 'Failed to restore attraction');
  }
});

// Restore archived payment
router.put('/payments/:paymentId/restore', async (req, res) => {
  const { paymentId } = req.params;

  try {
    res.json(await setPersonalArchive(req.user, 'payment', paymentId, false));
  } catch (error) {
    console.error('Restore payment error:', error);
    return respondArchiveError(res, error, 'Failed to restore payment');
  }
});

// ---- System logs (admin "System Logs" page) ----

// Get paginated system logs, newest first
router.get('/logs', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(offset)) {
      return res.status(400).json({ error: 'Invalid log page.', code: 'INVALID_LOG_PAGE' });
    }
    const level = ['info', 'warn', 'error'].includes(req.query.level) ? req.query.level : null;
    const q = String(req.query.q || '').trim().slice(0, 200);

    const where = [];
    const params = [];
    if (level) {
      where.push('level = ?');
      params.push(level);
    }
    if (q) {
      where.push('(message LIKE ? OR source LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [countRows] = await db.promise().execute(`SELECT COUNT(*) AS total FROM system_logs ${whereSql}`, params);
    const total = Number(countRows[0]?.total || 0);

    const [rows] = await db.promise().execute(
      `SELECT id, level, source, message, meta, user_id, ip, created_at
       FROM system_logs ${whereSql}
       ORDER BY id DESC
       LIMIT ? OFFSET ?`,
      // mysql2 encodes JS numbers as DOUBLE. Some MySQL versions reject those
      // types for LIMIT/OFFSET (ER_WRONG_ARGUMENTS). Validated integer strings
      // keep the values bound while allowing the server's integer conversion.
      [...params, String(limit), String(offset)]
    );

    res.json({ rows, total, page, limit });
  } catch (error) {
    console.error('Get system logs error:', error);
    res.status(500).json({ error: 'Failed to fetch system logs', code: 'SYSTEM_LOGS_UNAVAILABLE' });
  }
});

// Counts by level for a time window (Overview health card + nav badge)
router.get('/logs/stats', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const rawHours = Number.parseInt(req.query.hours, 10);
    const hours = Math.min(24 * 90, Math.max(1, Number.isFinite(rawHours) ? rawHours : 24));

    const [rows] = await db.promise().execute(
      `SELECT level, COUNT(*) AS count FROM system_logs
       WHERE created_at >= NOW() - INTERVAL ? HOUR
       GROUP BY level`,
      [hours]
    );

    const stats = { info: 0, warn: 0, error: 0 };
    rows.forEach((row) => {
      if (stats[row.level] !== undefined) stats[row.level] = Number(row.count);
    });

    const [latestRows] = await db.promise().execute(
      `SELECT message, created_at FROM system_logs
       WHERE level = 'error' AND created_at >= NOW() - INTERVAL ? HOUR
       ORDER BY id DESC
       LIMIT 1`,
      [hours]
    );

    res.json({
      window_hours: hours,
      ...stats,
      latest_error: latestRows[0]
        ? { message: latestRows[0].message, created_at: latestRows[0].created_at }
        : null
    });
  } catch (error) {
    console.error('Get log stats error:', error);
    res.status(500).json({ error: 'Failed to fetch log stats' });
  }
});

// Clear all system logs
router.delete('/logs', async (req, res) => {
  try {
    const [result] = await db.promise().query('DELETE FROM system_logs');
    res.json({ success: true, deleted: result.affectedRows });
  } catch (error) {
    console.error('Clear system logs error:', error);
    res.status(500).json({ error: 'Failed to clear system logs' });
  }
});

// Get visitor analytics - gender and user type statistics
router.get('/visitor-analytics', authenticateToken, requireAdmin, async (req, res) => {
  try {
    // Get total unique visitors
    const [visitorCount] = await db.promise().query(`
      SELECT COUNT(DISTINCT user_id) as total_visitors,
             SUM(visit_count) as total_visits
      FROM users
      WHERE role = 'user'
    `);

    // Get gender distribution
    const [genderDistribution] = await db.promise().query(`
      SELECT 
        CASE 
          WHEN gender IS NULL OR gender = '' THEN 'Not Specified'
          ELSE CONCAT(UCASE(LEFT(gender, 1)), LCASE(SUBSTRING(gender, 2)))
        END as gender,
        COUNT(*) as count,
        ROUND(COUNT(*) * 100 / (SELECT COUNT(*) FROM users WHERE role = 'user'), 2) as percentage
      FROM users
      WHERE role = 'user'
      GROUP BY gender
      ORDER BY count DESC
    `);

    // Get user type distribution (local, resident, foreigner)
    const [userTypeDistribution] = await db.promise().query(`
      SELECT 
        CASE 
          WHEN user_type IS NULL OR user_type = '' THEN 'Not Specified'
          ELSE CONCAT(UCASE(LEFT(user_type, 1)), LCASE(SUBSTRING(user_type, 2)))
        END as user_type,
        COUNT(*) as count,
        ROUND(COUNT(*) * 100 / (SELECT COUNT(*) FROM users WHERE role = 'user'), 2) as percentage
      FROM users
      WHERE role = 'user'
      GROUP BY user_type
      ORDER BY count DESC
    `);

    // Get combined gender and user type breakdown
    const [combinedBreakdown] = await db.promise().query(`
      SELECT 
        CASE 
          WHEN gender IS NULL OR gender = '' THEN 'Not Specified'
          ELSE CONCAT(UCASE(LEFT(gender, 1)), LCASE(SUBSTRING(gender, 2)))
        END as gender,
        CASE 
          WHEN user_type IS NULL OR user_type = '' THEN 'Not Specified'
          ELSE CONCAT(UCASE(LEFT(user_type, 1)), LCASE(SUBSTRING(user_type, 2)))
        END as user_type,
        COUNT(*) as count
      FROM users
      WHERE role = 'user'
      GROUP BY gender, user_type
      ORDER BY count DESC
    `);

    // Get visitor trends over time (last 12 months)
    const [visitorTrends] = await db.promise().query(`
      SELECT 
        DATE_FORMAT(created_at, '%Y-%m-01') as month,
        COUNT(*) as new_visitors,
        SUM(CASE WHEN gender = 'male' THEN 1 ELSE 0 END) as male_count,
        SUM(CASE WHEN gender = 'female' THEN 1 ELSE 0 END) as female_count,
        SUM(CASE WHEN gender = 'other' THEN 1 ELSE 0 END) as other_count,
        SUM(CASE WHEN user_type = 'local' THEN 1 ELSE 0 END) as local_count,
        SUM(CASE WHEN user_type = 'resident' THEN 1 ELSE 0 END) as resident_count,
        SUM(CASE WHEN user_type = 'foreigner' THEN 1 ELSE 0 END) as foreigner_count
      FROM users
      WHERE role = 'user' 
        AND created_at >= DATE_SUB(NOW(), INTERVAL 12 MONTH)
      GROUP BY DATE_FORMAT(created_at, '%Y-%m-01')
      ORDER BY month DESC
    `);

    // Get top regions/locations if available from phone numbers or other data
    const [visitsByRegion] = await db.promise().query(`
      SELECT user_type, COUNT(*) as count
      FROM users
      WHERE role = 'user'
      GROUP BY user_type
    `);

    res.json({
      totals: {
        total_visitors: visitorCount[0]?.total_visitors || 0,
        total_visits: visitorCount[0]?.total_visits || 0
      },
      gender_distribution: genderDistribution,
      user_type_distribution: userTypeDistribution,
      combined_breakdown: combinedBreakdown,
      visitor_trends: visitorTrends,
      visits_by_type: visitsByRegion
    });
  } catch (error) {
    console.error('Get visitor analytics error:', error);
    res.status(500).json({ error: 'Failed to fetch visitor analytics', details: error.message });
  }
});

// ============ Tourist Arrival Tracker (monthly LGU log) ============

const ensureTouristArrivalsTable = async () => {
  await db.promise().query(`
    CREATE TABLE IF NOT EXISTS tourist_arrivals (
      arrival_id INT(11) PRIMARY KEY AUTO_INCREMENT,
      arrival_month DATE NOT NULL,
      foreign_count INT(11) NOT NULL DEFAULT 0,
      local_count INT(11) NOT NULL DEFAULT 0,
      male_count INT(11) NOT NULL DEFAULT 0,
      female_count INT(11) NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_arrival_month (arrival_month)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
};

const validateArrivalCounts = (body) => {
  const rawMonth = body.arrival_month;
  if (!rawMonth) return { error: 'arrival_month is required' };
  if (!/^\d{4}-\d{2}(-\d{2})?$/.test(String(rawMonth))) {
    return { error: 'arrival_month must be YYYY-MM or YYYY-MM-DD' };
  }
  const monthDate = String(rawMonth).slice(0, 7) + '-01';
  const date = new Date(`${monthDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return { error: 'arrival_month is not a valid date' };

  const toInt = (v, name) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) return { error: `${name} must be a non-negative integer` };
    return { value: n };
  };

  const foreign = toInt(body.foreign_count, 'foreign_count');
  if (foreign.error) return foreign;
  const local = toInt(body.local_count, 'local_count');
  if (local.error) return local;
  const male = toInt(body.male_count, 'male_count');
  if (male.error) return male;
  const female = toInt(body.female_count, 'female_count');
  if (female.error) return female;

  if (male.value + female.value !== foreign.value + local.value) {
    return { error: 'Counts do not match: male + female must equal foreign + local' };
  }

  return {
    value: {
      arrival_month: monthDate,
      foreign_count: foreign.value,
      local_count: local.value,
      male_count: male.value,
      female_count: female.value,
      notes: body.notes != null ? String(body.notes) : null,
    },
  };
};

// GET /api/admin/tourist-arrivals?year=2025 — list monthly records
router.get('/tourist-arrivals', async (req, res) => {
  try {
    await ensureTouristArrivalsTable();
    const year = req.query.year ? String(req.query.year) : null;
    let sql = `
      SELECT arrival_id, DATE_FORMAT(arrival_month, '%Y-%m') AS month,
             foreign_count, local_count, male_count, female_count, notes,
             created_at, updated_at
      FROM tourist_arrivals
    `;
    const params = [];
    if (year && /^\d{4}$/.test(year)) {
      sql += ' WHERE YEAR(arrival_month) = ?';
      params.push(Number(year));
    }
    sql += ' ORDER BY arrival_month DESC';
    const [rows] = await db.promise().query(sql, params);
    res.json(rows);
  } catch (error) {
    console.error('Get tourist arrivals error:', error);
    res.status(500).json({ error: 'Failed to fetch tourist arrivals', details: error.message });
  }
});

// GET /api/admin/tourist-arrivals/summary — yearly totals for charts
router.get('/tourist-arrivals/summary', async (req, res) => {
  try {
    await ensureTouristArrivalsTable();
    const [[row]] = await db.promise().query(`
      SELECT
        COALESCE(SUM(foreign_count), 0) AS total_foreign,
        COALESCE(SUM(local_count), 0) AS total_local,
        COALESCE(SUM(male_count), 0) AS total_male,
        COALESCE(SUM(female_count), 0) AS total_female,
        COALESCE(SUM(foreign_count + local_count), 0) AS total_arrivals,
        YEAR(MIN(arrival_month)) AS first_year,
        YEAR(MAX(arrival_month)) AS last_year,
        COUNT(*) AS months_logged
      FROM tourist_arrivals
    `);
    const [byYear] = await db.promise().query(`
      SELECT YEAR(arrival_month) AS year,
             COALESCE(SUM(foreign_count), 0) AS foreign_count,
             COALESCE(SUM(local_count), 0) AS local_count,
             COALESCE(SUM(male_count), 0) AS male_count,
             COALESCE(SUM(female_count), 0) AS female_count,
             COALESCE(SUM(foreign_count + local_count), 0) AS total
      FROM tourist_arrivals
      GROUP BY YEAR(arrival_month)
      ORDER BY year DESC
    `);
    res.json({ totals: row, byYear });
  } catch (error) {
    console.error('Get tourist arrivals summary error:', error);
    res.status(500).json({ error: 'Failed to fetch tourist arrivals summary', details: error.message });
  }
});

// POST /api/admin/tourist-arrivals — create or upsert a monthly record
router.post('/tourist-arrivals', async (req, res) => {
  try {
    await ensureTouristArrivalsTable();
    const parsed = validateArrivalCounts(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { arrival_month, foreign_count, local_count, male_count, female_count, notes } = parsed.value;

    const [existing] = await db.promise().query(
      'SELECT arrival_id FROM tourist_arrivals WHERE arrival_month = ?',
      [arrival_month]
    );

    if (existing.length) {
      await db.promise().query(
        `UPDATE tourist_arrivals
         SET foreign_count = ?, local_count = ?, male_count = ?, female_count = ?, notes = ?
         WHERE arrival_id = ?`,
        [foreign_count, local_count, male_count, female_count, notes, existing[0].arrival_id]
      );
      return res.json({ success: true, arrivalId: existing[0].arrival_id, updated: true });
    }

    const [result] = await db.promise().query(
      `INSERT INTO tourist_arrivals (arrival_month, foreign_count, local_count, male_count, female_count, notes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [arrival_month, foreign_count, local_count, male_count, female_count, notes]
    );
    res.json({ success: true, arrivalId: result.insertId, updated: false });
  } catch (error) {
    console.error('Create tourist arrival error:', error);
    res.status(500).json({ error: 'Failed to save tourist arrival', details: error.message });
  }
});

// PUT /api/admin/tourist-arrivals/:id — update an existing monthly record
router.put('/tourist-arrivals/:id', async (req, res) => {
  try {
    await ensureTouristArrivalsTable();
    const arrivalId = Number(req.params.id);
    if (!Number.isInteger(arrivalId) || arrivalId <= 0) {
      return res.status(400).json({ error: 'Invalid arrival id' });
    }
    const parsed = validateArrivalCounts(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { arrival_month, foreign_count, local_count, male_count, female_count, notes } = parsed.value;

    const [result] = await db.promise().query(
      `UPDATE tourist_arrivals
       SET arrival_month = ?, foreign_count = ?, local_count = ?, male_count = ?, female_count = ?, notes = ?
       WHERE arrival_id = ?`,
      [arrival_month, foreign_count, local_count, male_count, female_count, notes, arrivalId]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Tourist arrival record not found' });
    res.json({ success: true, arrivalId });
  } catch (error) {
    console.error('Update tourist arrival error:', error);
    res.status(500).json({ error: 'Failed to update tourist arrival', details: error.message });
  }
});

// DELETE /api/admin/tourist-arrivals/:id — delete a monthly record
router.delete('/tourist-arrivals/:id', async (req, res) => {
  try {
    await ensureTouristArrivalsTable();
    const arrivalId = Number(req.params.id);
    if (!Number.isInteger(arrivalId) || arrivalId <= 0) {
      return res.status(400).json({ error: 'Invalid arrival id' });
    }
    const [result] = await db.promise().query(
      'DELETE FROM tourist_arrivals WHERE arrival_id = ?',
      [arrivalId]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Tourist arrival record not found' });
    res.json({ success: true, arrivalId });
  } catch (error) {
    console.error('Delete tourist arrival error:', error);
    res.status(500).json({ error: 'Failed to delete tourist arrival', details: error.message });
  }
});

export default router;

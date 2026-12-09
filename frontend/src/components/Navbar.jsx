import React, { useState, useEffect, useRef } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import api from '../api';
import '../styles/layout.css';
import './Navbar.css';
import { useLanguage } from '../context/LanguageContext';
import LanguageSelector from './LanguageSelector';
import { useTheme } from '../context/ThemeContext';
import {
  AttractionIcon, HotelIcon, CalendarIcon, MapIcon, InfoIcon,
  UserIcon, BookingIcon, ShieldIcon, LogoutIcon, PlusIcon, GlobeIcon,
  XIcon,
} from './Icons';
import { fetchAttractions } from '../api';
import { loadCachedSetting, saveCachedSetting } from '../utils/siteSettingsCache';

const HomeIcon = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 11.5L12 4l9 7.5" />
    <path d="M5.5 10v10h13V10" />
    <path d="M10 20v-5h4v5" />
  </svg>
);

const ChevronIcon = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 9l6 6 6-6" />
  </svg>
);

// Bundled wordmarks: the navy artwork needs a light plate to read, the white
// cutout is drawn for the dark bar and must be shown bare.
const DEFAULT_LOGO_LIGHT = '/logo-naujan-tourism.png';
const DEFAULT_LOGO_DARK = '/logo-naujan-tourism-dark.png';

const Navbar = () => {
  const { isLoggedIn, user, logout, loading } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  // Debug logging
  React.useEffect(() => {
    console.log('[Navbar] isLoggedIn:', isLoggedIn, 'loading:', loading, 'path:', location.pathname, 'user:', user?.email);
  }, [isLoggedIn, loading, location.pathname]);
  
  const { t, supportedLanguages } = useLanguage();
  const { isDark, toggleDark } = useTheme();
  const [showDropdown, setShowDropdown] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [ecoSiteCount, setEcoSiteCount] = useState(null);
  const [ecoRating, setEcoRating] = useState(null);
  const [branding, setBranding] = useState(() => loadCachedSetting('branding'));
  const dropdownRef = useRef(null);
  const buttonRef = useRef(null);

  // Brand settings: navbar subtitle and the light/dark logos. Seeded from cache so the first
  // paint is correct, then refreshed from the API and kept in sync with the
  // admin panel's live-save event.
  useEffect(() => {
    let mounted = true;
    api.get('/admin/branding')
      .then(res => {
        if (!mounted || !res?.data) return;
        saveCachedSetting('branding', res.data);
        setBranding(res.data);
      })
      .catch(() => {});

    const handleSettingsUpdated = (event) => {
      if (event?.detail?.key !== 'branding' || !event.detail.data) return;
      setBranding(event.detail.data);
    };
    window.addEventListener('naujan:settings-updated', handleSettingsUpdated);
    return () => {
      mounted = false;
      window.removeEventListener('naujan:settings-updated', handleSettingsUpdated);
    };
  }, []);

  // Logo: dark theme gets its own art — an admin-supplied one if set, otherwise
  // the bundled white cutout. Only a dark-drawn asset needs no plate, so the
  // plate is dropped exactly then. A bad admin URL falls back to the bundled
  // navy wordmark (with its plate) rather than leaving an invisible logo.
  const [logoBroken, setLogoBroken] = useState(false);
  const usingDarkLogo = !logoBroken && isDark;
  const logoSrc = logoBroken
    ? DEFAULT_LOGO_LIGHT
    : (isDark
      ? (branding?.logoUrlDark || DEFAULT_LOGO_DARK)
      : (branding?.logoUrl || DEFAULT_LOGO_LIGHT));

  // A newly saved URL (or a theme flip) is a fresh chance to load.
  useEffect(() => { setLogoBroken(false); }, [branding?.logoUrl, branding?.logoUrlDark, isDark]);

  // Top meta bar: real one-time attraction count and average rating
  useEffect(() => {
    let mounted = true;
    fetchAttractions()
      .then(res => {
        const list = Array.isArray(res?.data?.data) ? res.data.data : null;
        if (!mounted) return;
        setEcoSiteCount(list ? list.length : null);
        const rated = (list || [])
          .map(a => Number.parseFloat(a.avg_rating))
          .filter(r => Number.isFinite(r) && r > 0);
        setEcoRating(rated.length ? (rated.reduce((s, r) => s + r, 0) / rated.length).toFixed(1) : null);
      })
      .catch(() => { if (mounted) { setEcoSiteCount(null); setEcoRating(null); } });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target) &&
        buttonRef.current &&
        !buttonRef.current.contains(event.target)
      ) {
        setShowDropdown(false);
      }
      
    };
    
    
    const handleScroll = () => {
      const isScrolled = window.scrollY > 50;
      setScrolled(isScrolled);
    };
    
    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('scroll', handleScroll);
    window.addEventListener('hashchange', handleScroll);
    
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('hashchange', handleScroll);
    };
  }, []);

  // Lock body scroll while the mobile menu is open
  useEffect(() => {
    if (!menuOpen) return;
    document.body.style.overflow = 'hidden';
    document.body.classList.add('menu-open');
    return () => {
      document.body.style.overflow = '';
      document.body.classList.remove('menu-open');
    };
  }, [menuOpen]);

  const handleLogout = async () => {
    console.log('[Navbar] handleLogout called, calling logout()...');
    try {
      await logout();  // Wait for logout to complete
      console.log('[Navbar] logout() completed');
      setShowDropdown(false);
      setMenuOpen(false);
      // Redirect to login page after logout
      navigate('/login', { replace: true });
    } catch (error) {
      console.error('[Navbar] logout error:', error);
      // Still close dropdowns and redirect even if error
      setShowDropdown(false);
      setMenuOpen(false);
      navigate('/login', { replace: true });
    }
  };

  // Safety effect: On login/register page, ensure auth buttons show (not account dropdown)
  useEffect(() => {
    if (location.pathname === '/login' || location.pathname === '/register') {
      // Always close account dropdown on auth pages
      setShowDropdown(false);
    }
  }, [location.pathname]);

  const handleNavClick = () => {
    setMenuOpen(false);
    setShowDropdown(false);
    window.scrollTo(0, 0);
  };

  const toggleMenu = () => {
    setMenuOpen(!menuOpen);
    setShowDropdown(false);
  };

  const toggleDropdown = () => {
    setShowDropdown(!showDropdown);
  };

  return (
    <nav className={`navbar ${scrolled ? 'scrolled' : ''}`} role="navigation" aria-label="Main navigation">
      <div className="navbar-meta">
        <div className="navbar-meta-inner">
          <span className="navbar-meta-loc">
            <span className="navbar-meta-dot" aria-hidden="true" />
            {t('hero_location_badge')}
          </span>
          <span className="navbar-meta-stats">
            <span className="navbar-meta-stat">{ecoSiteCount ?? '—'} {t('hero_stat_eco_sites')}</span>
            <span className="navbar-meta-sep" aria-hidden="true">·</span>
            <span className="navbar-meta-stat">{supportedLanguages.length} {t('hero_stat_languages')}</span>
            <span className="navbar-meta-sep" aria-hidden="true">·</span>
            <span className="navbar-meta-stat">
              {ecoRating !== null && <span className="navbar-meta-star" aria-hidden="true">★</span>} {ecoRating ?? '—'} {t('hero_stat_eco_rating')}
            </span>
          </span>
        </div>
      </div>
      <div className="navbar-container">
        <Link to="/" className="navbar-logo" aria-label="NaujanGO Home">
          <div className="logo-content">
            <img
              className={`navbar-logo-img${usingDarkLogo ? ' navbar-logo-img--bare' : ''}`}
              src={logoSrc}
              onError={() => setLogoBroken(true)}
              alt="NaujanGO" width="1509" height="294" />
            <span className="logo-subtitle">{branding && 'navbarSubtitle' in branding ? branding.navbarSubtitle : t('discover_naujan')}</span>
          </div>
        </Link>

        <button
          className="navbar-toggle"
          aria-controls="primary-navigation"
          aria-expanded={menuOpen}
          aria-label="Toggle menu"
          onClick={toggleMenu}
        >
          <span className="hamburger" aria-hidden="true"><span /><span /><span /></span>
        </button>
        <button
          type="button"
          className="mobile-theme-toggle"
          onClick={toggleDark}
          aria-label={isDark ? t('switch_to_light_mode') : t('switch_to_dark_mode')}
          title={isDark ? t('light_mode') : t('dark_mode')}
        >
          <span className="dark-mode-icon" aria-hidden="true">{isDark ? '☀' : '🌙'}</span>
        </button>

        <div className={`nav-content ${menuOpen ? 'mobile-open' : ''}`}>
          <ul
            className={`navbar-links ${menuOpen ? 'active' : ''}`}
            id="primary-navigation"
            role="menu"
          >
            <li role="none">
              <NavLink
                to="/"
                className={({ isActive }) =>
                  isActive ? 'navbar-link active' : 'navbar-link'
                }
                role="menuitem"
                onClick={handleNavClick}
              >
                <span className="nav-link-icon"><HomeIcon size={18} /></span>
                <span className="link-text">{t('home')}</span>
              </NavLink>
            </li>
            <li role="none">
              <NavLink
                to="/attractions"
                className={({ isActive }) =>
                  isActive ? 'navbar-link active' : 'navbar-link'
                }
                role="menuitem"
                onClick={handleNavClick}
              >
                <span className="nav-link-icon"><AttractionIcon size={18} /></span>
                <span className="link-text">{t('attractions')}</span>
              </NavLink>
            </li>
            <li role="none">
              <NavLink
                to="/hotels"
                className={({ isActive }) =>
                  isActive ? 'navbar-link active' : 'navbar-link'
                }
                role="menuitem"
                onClick={handleNavClick}
              >
                <span className="nav-link-icon"><HotelIcon size={18} /></span>
                <span className="link-text">{t('accommodation')}</span>
              </NavLink>
            </li>

            {isLoggedIn && (
              <li role="none">
                <NavLink
                  to="/itinerary"
                  className={({ isActive }) =>
                    isActive ? 'navbar-link active' : 'navbar-link'
                  }
                  role="menuitem"
                  onClick={handleNavClick}
                >
                  <span className="nav-link-icon"><CalendarIcon size={18} /></span>
                  <span className="link-text">{t('create_itinerary')}</span>
                </NavLink>
              </li>
            )}
            <li role="none">
              <NavLink
                to="/map"
                className={({ isActive }) =>
                  isActive ? 'navbar-link active' : 'navbar-link'
                }
                role="menuitem"
                onClick={handleNavClick}
              >
                <span className="nav-link-icon"><MapIcon size={18} /></span>
                <span className="link-text">{t('interactive_map')}</span>
              </NavLink>
            </li>
            <li role="none">
              <NavLink
                to="/about/overview"
                className={({ isActive }) =>
                  isActive || window.location.pathname.startsWith('/about')
                    ? 'navbar-link active'
                    : 'navbar-link'
                }
                role="menuitem"
                onClick={handleNavClick}
              >
                <span className="nav-link-icon"><InfoIcon size={18} /></span>
                <span className="link-text">{t('about')}</span>
              </NavLink>
            </li>
          </ul>

          <div className="navbar-utilities mobile-utilities" aria-label="Display and language controls">
            <div className="lang-selector-wrapper">
              <LanguageSelector />
            </div>
            <button
              type="button"
              className="dark-mode-toggle"
              onClick={toggleDark}
              aria-label={isDark ? t('switch_to_light_mode') : t('switch_to_dark_mode')}
              title={isDark ? t('light_mode') : t('dark_mode')}
            >
              <span className="dark-mode-icon" aria-hidden="true">{isDark ? '☀' : '🌙'}</span>
            </button>
          </div>

          <div className="mobile-auth-panel" aria-label="Account actions">
            {loading ? null : isLoggedIn ? (
              <>
                <div className="mobile-auth-heading">
                  {user?.username || t('myAccount')}
                </div>
                <div className="mobile-auth-links">
                  <Link to="/profile" className="mobile-auth-link" onClick={handleNavClick}>
                    <span className="mobile-auth-icon"><UserIcon size={17} /></span>
                    {t('profile')}
                  </Link>
                  <Link to="/bookings" className="mobile-auth-link" onClick={handleNavClick}>
                    <span className="mobile-auth-icon"><BookingIcon size={17} /></span>
                    {t('my_bookings')}
                  </Link>
                  {user?.role === 'admin' && (
                    <Link to="/admin" className="mobile-auth-link" onClick={handleNavClick}>
                      <span className="mobile-auth-icon"><ShieldIcon size={17} /></span>
                      {t('admin_dashboard')}
                    </Link>
                  )}
                  {(user?.role === 'owner' || user?.role === 'admin') && (
                    <Link to="/owner" className="mobile-auth-link" onClick={handleNavClick}>
                      <span className="mobile-auth-icon"><GlobeIcon size={17} /></span>
                      {t('owner_dashboard')}
                    </Link>
                  )}
                  <button type="button" className="mobile-auth-link mobile-auth-logout" onClick={handleLogout}>
                    <span className="mobile-auth-icon"><LogoutIcon size={17} /></span>
                    {t('logout')}
                  </button>
                </div>
              </>
            ) : (
              <div className="mobile-auth-buttons">
                <NavLink to="/login" className="auth-btn login-btn mobile-auth-btn" onClick={handleNavClick}>
                  <span className="mobile-auth-icon"><UserIcon size={17} /></span>
                  {t('login')}
                </NavLink>
                <NavLink to="/register" className="auth-btn register-btn mobile-auth-btn" onClick={handleNavClick}>
                  <span className="mobile-auth-icon"><PlusIcon size={17} /></span>
                  {t('register')}
                </NavLink>
              </div>
            )}
          </div>
        </div>

        <div className="navbar-actions">
            <div className="navbar-utilities desktop-utilities" aria-label={t('display_language_controls')}>
              <div className="lang-selector-wrapper">
                <LanguageSelector />
              </div>

              <button
                type="button"
                className="dark-mode-toggle"
                onClick={toggleDark}
                aria-label={isDark ? t('switch_to_light_mode') : t('switch_to_dark_mode')}
                title={isDark ? t('light_mode') : t('dark_mode')}
              >
                <span className="dark-mode-icon" aria-hidden="true">{isDark ? '☀' : '🌙'}</span>
              </button>
            </div>

            {loading ? (
              // Show nothing while loading auth check
              null
            ) : isLoggedIn ? (
              // Show account dropdown if logged in
              <div
                ref={dropdownRef}
                className="account-dropdown"
                role="none"
              >
                <button
                  ref={buttonRef}
                  onClick={toggleDropdown}
                  className="account-button"
                  aria-haspopup="true"
                  aria-expanded={showDropdown}
                  aria-controls="account-menu"
                  role="menuitem"
                  title={user?.username || t('myAccount')}
                >
                  {!loading && user?.profile_picture ? (
                    <span className="account-avatar-wrap">
                      <img 
                        src={user.profile_picture} 
                        alt="Profile" 
                        className="account-avatar-img"
                      />
                    </span>
                  ) : (
                    <span className="account-avatar-wrap">
                      <span className="account-avatar">
                        {user?.username ? user.username.charAt(0).toUpperCase() : 'U'}
                      </span>
                    </span>
                  )}
                  <span className="account-name">
                    {user?.username || t('myAccount')}
                  </span>
                  <span className="dropdown-arrow">▼</span>
                </button>
                {showDropdown && (
                  <ul
                    className="dropdown-menu"
                    id="account-menu"
                    role="menu"
                    aria-label="Account options"
                  >
                    {user?.username && (
                      <li className="dropdown-username-header" role="none">
                        {user.username}
                      </li>
                    )}
                    <li className="dropdown-item" role="none">
                      <Link
                        to="/profile"
                        className="dropdown-link"
                        role="menuitem"
                        onClick={() => {
                          setShowDropdown(false);
                          setMenuOpen(false);
                        }}
                      >
                        <svg className="dropdown-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" width="20" height="20">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                        </svg>
                        {t('profile')}
                      </Link>
                    </li>
                    <li className="dropdown-item" role="none">
                      <Link
                        to="/bookings"
                        className="dropdown-link"
                        role="menuitem"
                        onClick={() => {
                          setShowDropdown(false);
                          setMenuOpen(false);
                        }}
                      >
                        <svg className="dropdown-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" width="20" height="20">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                        </svg>
                        {t('my_bookings')}
                      </Link>
                    </li>
                    {user?.role === 'admin' && (
                      <li className="dropdown-item" role="none">
                        <Link
                          to="/admin"
                          className="dropdown-link admin-link"
                          role="menuitem"
                          onClick={() => {
                            setShowDropdown(false);
                            setMenuOpen(false);
                          }}
                        >
                          <svg className="dropdown-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" width="20" height="20">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
                          </svg>
                          {t('admin_dashboard')}
                        </Link>
                      </li>
                    )}
                    {(user?.role === 'owner' || user?.role === 'admin') && (
                      <li className="dropdown-item" role="none">
                        <Link
                          to="/owner"
                          className="dropdown-link owner-link"
                          role="menuitem"
                          onClick={() => {
                            setShowDropdown(false);
                            setMenuOpen(false);
                          }}
                        >
                          <svg className="dropdown-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" width="20" height="20">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
                          </svg>
                          {t('owner_dashboard')}
                        </Link>
                      </li>
                    )}
                    <li className="dropdown-item" role="none">
                      <button
                        onClick={handleLogout}
                        className="dropdown-link logout-button"
                        role="menuitem"
                      >
                        <svg className="dropdown-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" width="20" height="20">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                        </svg>
                        {t('logout')}
                      </button>
                    </li>
                  </ul>
                )}
              </div>
            ) : (
              // Show login buttons if not logged in
              <div className="auth-buttons">
                <NavLink
                  to="/login"
                  className="auth-btn login-btn"
                  onClick={() => setMenuOpen(false)}
                >
                  {t('login')}
                </NavLink>
                <NavLink
                  to="/register"
                  className="auth-btn register-btn"
                  onClick={() => setMenuOpen(false)}
                >
                  {t('register')}
                </NavLink>
              </div>
            )}
        </div>
      </div>
      <div
        className={`mobile-menu-overlay${menuOpen ? ' open' : ''}`}
        onClick={() => setMenuOpen(false)}
        aria-hidden="true"
      />
      <aside className={`mobile-menu${menuOpen ? ' open' : ''}`} aria-label={t('explore_button')}>
        <button className="mobile-menu-close" onClick={() => setMenuOpen(false)} aria-label="Close menu">
          <XIcon size={18} />
        </button>
        <div className="mobile-menu-links">
          <NavLink to="/" className={({ isActive }) => isActive ? 'mobile-menu-link active' : 'mobile-menu-link'} onClick={handleNavClick}>
            <span className="mobile-menu-icon"><HomeIcon size={18} /></span>{t('home')}
          </NavLink>
          <NavLink to="/attractions" className={({ isActive }) => isActive ? 'mobile-menu-link active' : 'mobile-menu-link'} onClick={handleNavClick}>
            <span className="mobile-menu-icon"><AttractionIcon size={18} /></span>{t('attractions')}
          </NavLink>
          <NavLink to="/hotels" className={({ isActive }) => isActive ? 'mobile-menu-link active' : 'mobile-menu-link'} onClick={handleNavClick}>
            <span className="mobile-menu-icon"><HotelIcon size={18} /></span>{t('accommodation')}
          </NavLink>
          <NavLink to="/map" className={({ isActive }) => isActive ? 'mobile-menu-link active' : 'mobile-menu-link'} onClick={handleNavClick}>
            <span className="mobile-menu-icon"><MapIcon size={18} /></span>{t('interactive_map')}
          </NavLink>
          <NavLink to="/about" className={({ isActive }) => isActive ? 'mobile-menu-link active' : 'mobile-menu-link'} onClick={handleNavClick}>
            <span className="mobile-menu-icon"><InfoIcon size={18} /></span>{t('about')}
          </NavLink>
          {isLoggedIn && (
            <NavLink to="/itinerary" className={({ isActive }) => isActive ? 'mobile-menu-link active' : 'mobile-menu-link'} onClick={handleNavClick}>
              <span className="mobile-menu-icon"><CalendarIcon size={18} /></span>{t('create_itinerary')}
            </NavLink>
          )}
        </div>
        <div className="mobile-lang-block">
          <div className="lang-label"><GlobeIcon size={14} />{t('language')}</div>
          <LanguageSelector style={{ width: '100%', marginLeft: 0 }} />
        </div>
        <div className="mobile-menu-auth">
          {loading ? null : isLoggedIn ? (
            <>
              <div className="mobile-auth-heading">{user?.username || t('myAccount')}</div>
              <Link to="/profile" className="mobile-menu-link" onClick={handleNavClick}>
                <span className="mobile-menu-icon"><UserIcon size={17} /></span>{t('profile')}
              </Link>
              <Link to="/bookings" className="mobile-menu-link" onClick={handleNavClick}>
                <span className="mobile-menu-icon"><BookingIcon size={17} /></span>{t('my_bookings')}
              </Link>
              {user?.role === 'admin' && (
                <Link to="/admin" className="mobile-menu-link" onClick={handleNavClick}>
                  <span className="mobile-menu-icon"><ShieldIcon size={17} /></span>{t('admin_dashboard')}
                </Link>
              )}
              {(user?.role === 'owner' || user?.role === 'admin') && (
                <Link to="/owner" className="mobile-menu-link" onClick={handleNavClick}>
                  <span className="mobile-menu-icon"><GlobeIcon size={17} /></span>{t('owner_dashboard')}
                </Link>
              )}
              <button type="button" className="mobile-menu-link logout" onClick={handleLogout}>
                <span className="mobile-menu-icon"><LogoutIcon size={17} /></span>{t('logout')}
              </button>
            </>
          ) : (
            <>
              <NavLink to="/register" className="mobile-menu-register" onClick={handleNavClick}>{t('register')}</NavLink>
              <NavLink to="/login" className="mobile-menu-login" onClick={handleNavClick}>{t('login')}</NavLink>
            </>
          )}
        </div>
      </aside>
    </nav>
  );
};

export default Navbar;

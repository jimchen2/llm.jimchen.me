// Inline settings view shared by the desktop and mobile sidebars.
'use client';

import { useState, useEffect, useRef } from 'react';
import { Form, Button, Dropdown } from 'react-bootstrap';
import { applyThemePreference, normalizeTheme } from '../lib/theme';
import {
  THINKING_LEVEL_LABELS,
  getThinkingLevels,
  resolveThinkingLevel,
} from '../lib/thinking';
import useActiveTheme from '../lib/useActiveTheme';

// The box-with-a-lid icon Telegram uses for the archive.
const ArchiveIcon = () => (
  <svg className="settings-archive-icon" viewBox="0 0 24 24" focusable="false" aria-hidden="true">
    <path d="M20.54 5.23l-1.39-1.68A1.45 1.45 0 0 0 17.9 3H6.1a1.47 1.47 0 0 0-1.26.55L3.46 5.23A1.99 1.99 0 0 0 3 6.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6.5a1.99 1.99 0 0 0-.46-1.27zM12 17.5L6.5 12H10v-2h4v2h3.5L12 17.5zM5.12 5l.81-1h11.94l.81 1H5.12z" />
  </svg>
);

export default function SettingsPanel({
  show,
  showHeading = true,
  onHide,
  onOpenArchive,
  settings,
  setSettings,
  onSave,
  routeMode = 'default',
  openModeDropdown = false,
  // Random mode is listed, selectable and fully usable everywhere, exactly
  // like the other modes. The read-only hint below is kept from the old
  // computer-only gate (currently disabled in lib/desktopGate.js), so this
  // prop is now true on every device and the hint never shows.
  randomModeAvailable = false,
}) {
  // 'default' | 'grammar' | 'practical' | 'random' label shown on the Mode toggle.
  const MODE_LABELS = {
    default: 'Coding mode (1)',
    grammar: 'Russian mode ↗ (2)',
    practical: 'Short conversation mode ↗ (3)',
    random: 'Random mode — no system prompt ↗',
  };
  const [modeDropdownOpen, setModeDropdownOpen] = useState(false);
  const activeTheme = useActiveTheme();
  const [theme, setTheme] = useState(activeTheme);
  // The panel took the focus itself when it had a Back button in the header.
  // Focus the panel body instead, so the keyboard lands in Settings without
  // sitting on a form control (1/2/4 must still switch modes).
  const panelRef = useRef(null);
  useEffect(() => {
    if (show) panelRef.current?.focus();
  }, [show]);

  // Sync the dropdown with the active appearance whenever it changes or the panel opens.
  useEffect(() => {
    setTheme(activeTheme);
  }, [activeTheme, show]);

  // When Ctrl+Shift+P opens the panel, pop the Mode dropdown open inside
  // Settings right away so the user can pick a mode with the mouse instead of
  // using the number keys. Close it whenever the panel closes so reopening
  // Settings from the sidebar doesn't inherit a stale open state.
  useEffect(() => {
    if (!show) {
      setModeDropdownOpen(false);
      return;
    }
    if (!openModeDropdown) return;
    // Wait a tick for the panel to mount before opening the dropdown.
    const timer = setTimeout(() => setModeDropdownOpen(true), 60);
    return () => clearTimeout(timer);
  }, [show, openModeDropdown]);

  // Open the archive in the existing sidebar instead of navigating away.
  const openArchivePage = () => {
    onHide?.();
    onOpenArchive?.();
  };

  const handleThemeChange = async (newTheme) => {
    const resolvedTheme = normalizeTheme(newTheme);
    setTheme(resolvedTheme);
    setSettings((prev) => ({ ...prev, theme: resolvedTheme }));
    await applyThemePreference(resolvedTheme);

    if (settings.dbToken) {
      try {
        await fetch('/api/settings', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-db-token': settings.dbToken,
          },
          body: JSON.stringify({
            theme: resolvedTheme,
          }),
        });
      } catch {
        // ignore — local preference is still applied
      }
    }
  };

  // Switch modes — used by the Mode dropdown and the 1/2/3/4 keys in Settings.
  const switchMode = async (newMode) => {
    // Random mode is persisted like every other mode, on every device, and
    // sending messages works from a phone as well (the gate is disabled).
    const isRandom = newMode === 'random';

    setSettings((prev) => ({ ...prev, mode: newMode }));

    // Stay on the current page when switching to default on '/'.
    const staysOnRoute =
      newMode !== 'grammar' &&
      newMode !== 'practical' &&
      !isRandom &&
      routeMode === 'default';

    if (staysOnRoute) {
      setModeDropdownOpen(false);
      onHide?.();
    }

    if (settings.dbToken) {
      try {
        await fetch('/api/settings', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-db-token': settings.dbToken,
          },
          body: JSON.stringify({
            model: settings.model,
            thinkingLevel: settings.thinkingLevel,
            mode: newMode,
          }),
        });
      } catch {
        // ignore — still navigate to the selected mode
      }
    }

    // Grammar, practical and random modes are separate routes; switching to
    // one of them navigates there. Switching back to default
    // navigates home from another route.
    if (newMode === 'grammar') {
      window.location.href = '/russian';
      return;
    }
    if (newMode === 'practical') {
      window.location.href = '/practical';
      return;
    }
    if (isRandom) {
      // Random mode has its own route on every device; a phone gets the same
      // normal, fully usable chat UI as a computer.
      window.location.href = '/random';
      return;
    }
    if (routeMode !== 'default') {
      window.location.href = '/';
      return;
    }
  };

  // Settings mode: while the panel is open, 1 / 2 jump straight to
  // Default / Russian mode, and 4 to random mode
  // (available and fully usable on every device). Short conversation mode's
  // shortcut is temporarily disabled with its website entry. Ignored while the user is
  // typing in a form field or while modifier keys are held.
  useEffect(() => {
    if (!show) return;

    const MODE_BY_KEY = { '1': 'default', '2': 'grammar', '4': 'random' };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onHide?.();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const newMode = MODE_BY_KEY[e.key];
      if (!newMode) return;
      const target = e.target;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      e.preventDefault();
      setModeDropdownOpen(false);
      if (newMode === (settings.mode || 'default')) {
        onHide?.();
        return;
      }
      switchMode(newMode);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [show, settings, routeMode, randomModeAvailable, onHide]);

  return (
    <section
      ref={panelRef}
      className="settings-panel chat-sidebar d-flex flex-column h-100 bg-dark text-light border-end border-secondary"
      aria-label="Settings"
      tabIndex={-1}
    >
      {/* The mobile drawer already shows "Settings" in its own header. */}
      {showHeading && (
        <header className="p-3 border-bottom border-secondary">
          <h2 className="h5 mb-0">Settings</h2>
        </header>
      )}
      <div className="settings-panel-body flex-grow-1 overflow-auto p-3">
        <Form
          onSubmit={(e) => {
            e.preventDefault();
            onSave?.();
          }}
        >
          <Form.Group className="mb-3">
            <Form.Label className="fw-bold" htmlFor="theme-select">Theme</Form.Label>
            <Form.Select
              id="theme-select"
              aria-label="Select theme"
              value={theme}
              onChange={(e) => handleThemeChange(e.target.value)}
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
              <option value="brutalist">Brutalist</option>
              <option value="telegram">Telegram</option>
              <option value="telegram-dark">Telegram dark</option>
            </Form.Select>
          </Form.Group>

          <Form.Group className="mb-3">
            <Form.Label className="fw-bold">Model</Form.Label>
            <Form.Control 
              type="text" 
              placeholder="Model" 
              value={settings.model || ''} 
              onChange={e => setSettings({...settings, model: e.target.value})} 
            />
          </Form.Group>

          {/* Only the levels this model supports, following the Model field. */}
          <Form.Group className="mb-3">
            <Form.Label className="fw-bold" htmlFor="thinking-level-select">Thinking level</Form.Label>
            <Form.Select
              id="thinking-level-select"
              value={resolveThinkingLevel(settings.model, settings.thinkingLevel)}
              onChange={(e) => setSettings({ ...settings, thinkingLevel: e.target.value })}
            >
              {getThinkingLevels(settings.model).map((level) => (
                <option key={level} value={level}>{THINKING_LEVEL_LABELS[level]}</option>
              ))}
            </Form.Select>
          </Form.Group>
          
          <Form.Group className="mb-3">
            <Form.Label className="fw-bold">Mode</Form.Label>
            <Dropdown
              show={show && modeDropdownOpen}
              onToggle={(isOpen) => setModeDropdownOpen(isOpen)}
            >
              <Dropdown.Toggle
                id="mode-dropdown"
                variant="outline-dark"
                style={{ width: '100%' }}
              >
                {MODE_LABELS[settings.mode] || MODE_LABELS.default}
              </Dropdown.Toggle>
              <Dropdown.Menu align="start" className="settings-mode-menu">
                <Dropdown.Item
                  active={settings.mode === 'default'}
                  onClick={() => {
                    setModeDropdownOpen(false);
                    switchMode('default');
                  }}
                >
                  Coding mode (1)
                </Dropdown.Item>
                <Dropdown.Item
                  active={settings.mode === 'grammar'}
                  onClick={() => {
                    setModeDropdownOpen(false);
                    switchMode('grammar');
                  }}
                >
                  Russian mode ↗ (2)
                </Dropdown.Item>
                {/* Short conversation mode is temporarily hidden from the website.
                <Dropdown.Item
                  active={settings.mode === 'practical'}
                  onClick={() => {
                    setModeDropdownOpen(false);
                    switchMode('practical');
                  }}
                >
                  Short conversation mode ↗ (3)
                </Dropdown.Item>
                */}
                <Dropdown.Item
                  active={settings.mode === 'random'}
                  onClick={() => {
                    setModeDropdownOpen(false);
                    switchMode('random');
                  }}
                >
                  Random mode — no system prompt ↗ (4)
                </Dropdown.Item>
              </Dropdown.Menu>
            </Dropdown>
            {!randomModeAvailable && (
              <Form.Text className="text-muted">
                Random mode is read-only on this device. Open it on a computer to send messages.
              </Form.Text>
            )}
          </Form.Group>

          <Form.Group className="mb-3">
            <Form.Label className="fw-bold">Archived chats</Form.Label>
            <Button
              variant="outline-dark"
              className="settings-archive-button w-100"
              onClick={openArchivePage}
            >
              <ArchiveIcon />
              <span className="settings-archive-label">Show archived chats in sidebar</span>
              <span className="settings-archive-arrow" aria-hidden="true">↗</span>
            </Button>
            <Form.Text className="text-muted">
              Archived conversations appear in the sidebar. A chat idle for more than a day is archived automatically.
            </Form.Text>
          </Form.Group>
        </Form>
      </div>
      <footer className="p-3 border-top border-secondary d-grid gap-2">
        <Button className="w-100" variant="primary" onClick={onSave}>Save Settings</Button>
        {/* Always within reach: the settings form scrolls, this does not. */}
        <Button
          variant="outline-light"
          className="settings-back settings-back-footer w-100"
          onClick={onHide}
          aria-label="Back to chats"
          title="Back to chats"
        >
          <span className="settings-back-arrow" aria-hidden="true">←</span>
          Back to chats
        </Button>
      </footer>
    </section>
  );
}

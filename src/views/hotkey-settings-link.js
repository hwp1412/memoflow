'use strict';

// Shared deep link used by Settings → About and the in-app guide. Obsidian's
// settings window is an internal API, so every call is feature-detected and
// the user always gets a graceful fallback Notice.

const { Notice } = require('obsidian');

const HOTKEY_SETTINGS_QUERY = 'MemoFlow';

function notifyHotkeySettingsFallback() {
  try {
    new Notice('无法直接打开快捷键设置。请前往「设置 → 快捷键」并搜索 MemoFlow。', 7000);
  } catch { /* Notice unavailable in a stripped test host */ }
}

function htmlSearchInputs(root) {
  if (!root || typeof root.querySelector !== 'function') return [];
  const selectors = [
    '.hotkey-search-input',
    '.setting-search-input',
    'input[type="search"]',
    'input[placeholder*="搜索"]',
    'input[placeholder*="Search"]',
  ];
  for (const selector of selectors) {
    try {
      const found = root.querySelector(selector);
      if (found) return [found];
    } catch { /* try the next selector */ }
  }
  return [];
}

function setInputValue(input, value) {
  if (!input) return false;
  try { input.value = value; } catch { /* ignore */ }
  try {
    const EventCtor = input.ownerDocument?.defaultView?.Event || globalThis.Event;
    if (typeof input.dispatchEvent === 'function' && typeof EventCtor === 'function') {
      input.dispatchEvent(new EventCtor('input', { bubbles: true }));
    }
  } catch { /* the SearchComponent setter below is enough */ }
  return true;
}

function applyMemoFlowHotkeyFilter(app, tab = null, query = HOTKEY_SETTINGS_QUERY) {
  const activeTab = tab || app?.setting?.activeTab || app?.setting?.activeSettingsTab || null;
  const search = activeTab?.searchComponent || app?.setting?.searchComponent || null;
  let applied = false;
  if (search) {
    if (typeof search.setValue === 'function') {
      try { search.setValue(query); applied = true; } catch { /* try the callback below */ }
    }
    if (typeof search.changeCallback === 'function') {
      try { search.changeCallback(query); applied = true; } catch { /* ignore */ }
    }
    if (setInputValue(search.inputEl, query)) applied = true;
  }
  const roots = [activeTab?.containerEl, app?.setting?.containerEl];
  if (typeof document !== 'undefined') roots.push(document);
  for (const root of roots) {
    const input = htmlSearchInputs(root)[0];
    if (input) { setInputValue(input, query); applied = true; break; }
  }
  return applied;
}

function openHotkeySettings(app) {
  const setting = app?.setting;
  if (!setting || typeof setting.openTabById !== 'function') {
    notifyHotkeySettingsFallback();
    return false;
  }
  try {
    if (typeof setting.open === 'function') setting.open();
    const tab = setting.openTabById('hotkeys');
    const apply = () => applyMemoFlowHotkeyFilter(app, tab);
    apply();
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      try { window.setTimeout(apply, 30); } catch { /* ignore */ }
    }
    return true;
  } catch (error) {
    console.warn('[MemoFlow] could not open Hotkeys settings', error);
    notifyHotkeySettingsFallback();
    return false;
  }
}

module.exports = { openHotkeySettings, applyMemoFlowHotkeyFilter, HOTKEY_SETTINGS_QUERY };

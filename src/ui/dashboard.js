// Minimal MemoFlow overview: counts + the three core learning actions only.
// The old multi-panel dashboard (queue browser, tree, sources, rhythm, analytics
// and quick-action cards) was retired in the V1 streamline pass.

'use strict';

const { el, button, copy } = require('./components.js');

function createDashboard(container, { onAction = () => {}, isMobile = false } = {}) {
  const root = el('div', { cls: `mf-view mf-view-minimal${isMobile ? ' mf-mobile' : ''}` });
  container.appendChild(root);

  const dateEl = el('span', { cls: 'mf-date' });
  const header = el('header', { cls: 'mf-header' }, [
    el('div', { cls: 'mf-brand' }, [
      el('div', { cls: 'mf-brand-text' }, [
        el('div', { cls: 'mf-wordmark', text: copy.brand }),
        el('div', { cls: 'mf-subtitle', text: copy.subtitle }),
      ]),
    ]),
    el('div', { cls: 'mf-header-meta' }, [dateEl]),
  ]);
  const body = el('div', { cls: 'mf-body' });
  root.append(header, body);

  function stat(label, value) {
    return el('div', { cls: 'mf-stat' }, [
      el('span', { cls: 'mf-stat-value', text: String(Number(value) || 0) }),
      el('span', { cls: 'mf-stat-label', text: label }),
    ]);
  }

  function render(model) {
    body.textContent = '';
    const counts = model.counts || {};
    dateEl.textContent = model.dateLabel || '';
    body.appendChild(el('div', { cls: 'mf-hero-grid' }, [
      el('section', { cls: 'mf-card mf-hero-main' }, [
        el('div', { cls: 'mf-hero-copy' }, [
          el('div', { cls: 'mf-eyebrow', text: copy.todayStudy }),
          el('h1', { cls: 'mf-hero-title', text: copy.remaining(Number(counts.due) || 0) }),
          el('div', { cls: 'mf-stat-row' }, [
            stat('待学', counts.due),
            stat('逾期', counts.overdue),
            stat('新素材', counts.newItems),
            stat('卡片待复习', counts.cardsDue),
          ]),
          el('div', { cls: 'mf-actions' }, [
            button({ label: copy.start, iconName: 'play', variant: 'primary', action: 'start' }),
            button({ label: copy.cardReview, iconName: 'card', variant: 'secondary', action: 'card-review' }),
            button({ label: copy.openQueue, iconName: 'layers', variant: 'secondary', action: 'queue' }),
          ]),
        ]),
      ]),
    ]));
  }

  function setLoading() {
    body.textContent = '';
    body.appendChild(el('p', { cls: 'mf-empty-text', text: copy.loading }));
  }

  function setError(message) {
    body.textContent = '';
    body.appendChild(el('p', { cls: 'mf-empty-text', text: message || '请重试。' }));
  }

  function update(model) { render(model); }
  function updateLists(model) { if (model) render(model); }
  function scrollToAnalytics() {}
  function setSearchValue() {}
  function destroy() { root.remove(); }

  root.addEventListener('click', event => {
    const target = event.target.closest('[data-action]');
    if (!target || !root.contains(target)) return;
    const { action, ...data } = target.dataset;
    try { onAction(action, data); } catch (error) { console.error('[MemoFlow] action failed', action, error); }
  });

  return { root, update, updateLists, setLoading, setError, scrollToAnalytics, setSearchValue, destroy };
}

module.exports = { createDashboard };

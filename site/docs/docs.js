/* Docs page behaviour for OpenCode Model Badges.
   Keeps every piece of content readable without JavaScript: animations are
   opt-in flourishes layered on top, never a gate for visibility. */
(function () {
  'use strict';

  var reduceQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  var prefersReduced = reduceQuery.matches;
  var hasGsap = typeof window.gsap !== 'undefined' && typeof window.ScrollTrigger !== 'undefined';
  var hasMotion = typeof window.Motion !== 'undefined' && window.Motion !== null && typeof window.Motion.animate === 'function';

  var header = document.getElementById('siteHeader');
  var readBar = document.getElementById('readBar');
  var readPct = document.getElementById('readPct');
  var nowReading = document.getElementById('nowReading');
  var toTop = document.getElementById('toTop');
  var sidebar = document.getElementById('sidebar');
  var menuBtn = document.getElementById('menuBtn');
  var drawerClose = document.getElementById('drawerClose');
  var backdrop = document.getElementById('backdrop');
  var filterInput = document.getElementById('fileFilter');
  var filterWrap = filterInput ? filterInput.closest('.filter-wrap') : null;
  var filterStatus = document.getElementById('filterStatus');
  var sideEmpty = document.getElementById('sideEmpty');
  var sideGroups = document.getElementById('sideGroups');
  var toast = document.getElementById('docsToast');
  var toastText = document.getElementById('docsToastText');
  var copyStatus = document.getElementById('copyStatus');
  var toastTimer = null;

  var sideLinks = Array.prototype.slice.call(document.querySelectorAll('#sideGroups a[data-target]'));
  var tocLinks = Array.prototype.slice.call(document.querySelectorAll('#tocNav a[href^="#"], .mobile-toc a[href^="#"]'));
  var spyTargets = Array.prototype.slice.call(document.querySelectorAll('[data-spy]'));

  var drawerOpen = false;
  var lastFocus = null;
  var lastActiveId = '';
  var ticking = false;

  /* ---------- header, progress, scrollspy, back to top ---------- */

  function sideTargetFor(el) {
    if (!el) return '';
    if (el.classList.contains('group')) {
      var first = el.querySelector('.file-card[id]');
      return first ? first.id : el.id;
    }
    return el.id;
  }

  function tocTargetFor(el) {
    if (!el) return '';
    if (el.classList.contains('file-card') || el.classList.contains('ref-block')) {
      var group = el.closest('.group');
      return group ? group.id : el.id;
    }
    if (el.id === 'how-to-read') return 'overview';
    return el.id;
  }

  function pickActiveTarget() {
    if (!spyTargets.length) return null;
    var headerH = header ? header.offsetHeight : 64;
    var probe = window.scrollY + headerH + Math.min(window.innerHeight * 0.28, 220);
    var active = spyTargets[0];
    for (var i = 0; i < spyTargets.length; i++) {
      var top = spyTargets[i].getBoundingClientRect().top + window.scrollY;
      if (top <= probe) active = spyTargets[i];
      else break;
    }
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) {
      active = spyTargets[spyTargets.length - 1];
    }
    return active;
  }

  function setActiveLink(links, id) {
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      var target = link.getAttribute('data-target') || (link.getAttribute('href') || '').slice(1);
      var on = target === id;
      link.classList.toggle('is-active', on);
      if (on) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  }

  function updateSpy() {
    var active = pickActiveTarget();
    if (!active) return;
    var id = active.id;
    if (id === lastActiveId) return;
    lastActiveId = id;
    setActiveLink(sideLinks, sideTargetFor(active));
    setActiveLink(tocLinks, tocTargetFor(active));
    if (nowReading) nowReading.textContent = active.getAttribute('data-now') || active.id;
  }

  function updateScrollUi() {
    ticking = false;
    var y = window.scrollY || window.pageYOffset || 0;
    var doc = document.documentElement;
    var max = Math.max(1, doc.scrollHeight - window.innerHeight);
    var frac = Math.min(1, Math.max(0, y / max));
    if (header) header.classList.toggle('is-scrolled', y > 12);
    if (readBar) readBar.style.transform = 'scaleX(' + frac.toFixed(4) + ')';
    if (readPct) readPct.textContent = Math.round(frac * 100) + '%';
    if (toTop) toTop.classList.toggle('is-visible', y > 640);
    updateSpy();
  }

  function onScroll() {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(updateScrollUi);
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', function () {
    onScroll();
    if (drawerOpen && window.innerWidth > 1000) closeDrawer(false);
  });

  if (toTop) {
    toTop.addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: prefersReduced ? 'auto' : 'smooth' });
      var brand = document.querySelector('header .brand');
      if (brand) brand.focus({ preventScroll: true });
    });
  }

  /* ---------- mobile drawer ---------- */

  function focusablesIn(root) {
    return Array.prototype.slice.call(
      root.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), summary')
    ).filter(function (el) { return !el.hidden && el.offsetParent !== null; });
  }

  function openDrawer(focusTarget) {
    if (!sidebar || drawerOpen) return;
    var current = document.activeElement;
    lastFocus = current && current !== document.body && current !== document.documentElement ? current : menuBtn;
    drawerOpen = true;
    if (backdrop) {
      backdrop.hidden = false;
      window.requestAnimationFrame(function () { backdrop.classList.add('is-open'); });
    }
    sidebar.classList.add('is-open');
    document.body.style.overflow = 'hidden';
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'true');
    var landing = focusTarget || drawerClose;
    if (landing) {
      window.setTimeout(function () { if (drawerOpen) landing.focus(); }, 30);
    }
  }

  function closeDrawer(returnFocus) {
    if (!sidebar || !drawerOpen) return;
    drawerOpen = false;
    sidebar.classList.remove('is-open');
    document.body.style.overflow = '';
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
    if (backdrop) {
      backdrop.classList.remove('is-open');
      window.setTimeout(function () {
        if (!drawerOpen && backdrop) backdrop.hidden = true;
      }, 220);
    }
    if (returnFocus !== false) {
      var target = lastFocus && typeof lastFocus.focus === 'function' ? lastFocus : menuBtn;
      if (target) target.focus({ preventScroll: true });
    }
  }

  if (menuBtn) {
    menuBtn.addEventListener('click', function () {
      if (drawerOpen) closeDrawer();
      else openDrawer();
    });
  }
  if (drawerClose) drawerClose.addEventListener('click', function () { closeDrawer(); });
  if (backdrop) backdrop.addEventListener('click', function () { closeDrawer(); });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (drawerOpen) {
        e.preventDefault();
        closeDrawer();
        return;
      }
      var active = document.activeElement;
      var idle = active === document.body || active === document.documentElement;
      if (filterInput && filterInput.value && (active === filterInput || e.target === filterInput || idle)) {
        filterInput.value = '';
        applyFilter();
        e.preventDefault();
        return;
      }
    }
    if (e.key === 'Tab' && drawerOpen && sidebar) {
      var items = focusablesIn(sidebar);
      if (!items.length) return;
      var first = items[0];
      var last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      var tag = (document.activeElement && document.activeElement.tagName || '').toLowerCase();
      var typing = tag === 'input' || tag === 'textarea' || tag === 'select' || (document.activeElement && document.activeElement.isContentEditable);
      if (typing || !filterInput) return;
      e.preventDefault();
      if (window.innerWidth <= 1000 && !drawerOpen) openDrawer(filterInput);
      filterInput.focus();
      filterInput.select();
    }
  });

  /* ---------- sidebar filter ---------- */

  function applyFilter() {
    if (!filterInput || !sideGroups) return;
    var q = filterInput.value.trim().toLowerCase();
    var groups = Array.prototype.slice.call(sideGroups.querySelectorAll('.side-group'));
    var matches = 0;
    groups.forEach(function (group) {
      var links = Array.prototype.slice.call(group.querySelectorAll('a'));
      var visibleInGroup = 0;
      links.forEach(function (link) {
        var hay = ((link.textContent || '') + ' ' + (link.getAttribute('data-path') || '')).toLowerCase();
        var show = !q || hay.indexOf(q) !== -1;
        link.hidden = !show;
        if (show) visibleInGroup++;
      });
      group.hidden = visibleInGroup === 0;
      matches += visibleInGroup;
    });
    if (filterWrap) filterWrap.classList.toggle('is-typing', q.length > 0);
    if (sideEmpty) sideEmpty.hidden = matches > 0;
    if (filterStatus) {
      if (!q) filterStatus.textContent = '';
      else filterStatus.textContent = matches === 0 ? 'No match' : matches + (matches === 1 ? ' file shown' : ' files shown');
    }
  }

  if (filterInput) {
    filterInput.addEventListener('input', applyFilter);
    filterInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!sideGroups) return;
        var first = sideGroups.querySelector('a[data-target]:not([hidden])');
        if (first) {
          if (drawerOpen) closeDrawer(false);
          var targetId = first.getAttribute('href').slice(1);
          var target = document.getElementById(targetId);
          if (target) {
            if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
            target.focus({ preventScroll: true });
          }
          window.location.hash = targetId;
          first.click();
        }
      }
    });
  }

  document.querySelectorAll('#sideGroups a[data-target], .side-foot a[href^="#"]').forEach(function (link) {
    link.addEventListener('click', function () {
      if (drawerOpen) closeDrawer(false);
    });
  });

  /* ---------- copy helpers and toast ---------- */

  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    ta.remove();
    return ok;
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function showToast(msg) {
    if (!toast || !toastText) return;
    toastText.textContent = msg;
    toast.classList.add('is-on');
    var icon = toast.querySelector('svg');
    if (icon && hasMotion && !prefersReduced) {
      try {
        window.Motion.animate(icon, { transform: ['scale(.55)', 'scale(1)'] }, { duration: 0.24, ease: 'ease-out' });
      } catch (err) {}
    }
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      toast.classList.remove('is-on');
      toastTimer = null;
    }, 1700);
  }

  document.querySelectorAll('.copy-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var wrap = btn.closest('.code-wrap');
      var code = wrap ? wrap.querySelector('pre code') : null;
      if (!code) return;
      var text = code.textContent || '';
      copyText(text).then(function (ok) {
        if (!ok) {
          showToast('Copy failed. Select the code and copy it manually.');
          if (copyStatus) copyStatus.textContent = 'Copy failed';
          return;
        }
        var label = btn.getAttribute('data-label') || btn.textContent;
        btn.setAttribute('data-label', label);
        btn.textContent = 'Copied';
        btn.classList.add('is-copied');
        showToast('Code copied');
        if (copyStatus) copyStatus.textContent = 'Code copied to clipboard';
        window.setTimeout(function () {
          btn.textContent = label;
          btn.classList.remove('is-copied');
        }, 1600);
      });
    });
  });

  document.querySelectorAll('.anchor').forEach(function (anchor) {
    anchor.addEventListener('click', function () {
      var hash = anchor.getAttribute('href') || '';
      if (!hash) return;
      var url = window.location.href.split('#')[0] + hash;
      copyText(url).then(function (ok) {
        if (ok) {
          showToast('Link copied');
          if (copyStatus) copyStatus.textContent = 'Section link copied to clipboard';
        }
      });
    });
  });

  /* ---------- motion layer (GSAP + ScrollTrigger, reduced-motion aware) ---------- */

  function initMotion() {
    if (!hasGsap) return;
    var gsap = window.gsap;
    var ScrollTrigger = window.ScrollTrigger;
    if (!prefersReduced) {
      gsap.registerPlugin(ScrollTrigger);

      // Hero entrance: one timeline, top of page only.
      var hero = document.querySelector('.doc-hero');
      if (hero) {
        var tl = gsap.timeline({ defaults: { ease: 'power2.out', duration: 0.5 }, delay: 0.05 });
        tl.from(hero.querySelector('.crumbs'), { y: 8, autoAlpha: 0, duration: 0.35, clearProps: 'all' })
          .from(hero.querySelector('h1'), { y: 20, autoAlpha: 0, clearProps: 'all' }, '-=0.2')
          .from(hero.querySelector('.lede'), { y: 14, autoAlpha: 0, clearProps: 'all' }, '-=0.32')
          .from(hero.querySelectorAll('.doc-meta .chip'), { y: 10, autoAlpha: 0, stagger: 0.055, duration: 0.36, clearProps: 'all' }, '-=0.28')
          .from(hero.querySelectorAll('.callout, .hero-actions'), { y: 12, autoAlpha: 0, stagger: 0.07, duration: 0.4, clearProps: 'all' }, '-=0.22');
      }

      // Count-up numbers. Markup already holds the final value for no-JS/reduced-motion.
      Array.prototype.slice.call(document.querySelectorAll('[data-count]')).forEach(function (el) {
        var to = Number(el.getAttribute('data-count'));
        if (!isFinite(to)) return;
        var state = { v: 0 };
        gsap.to(state, {
          v: to,
          duration: 0.9,
          delay: 0.28,
          ease: 'power2.out',
          onUpdate: function () { el.textContent = String(Math.round(state.v)); },
          onComplete: function () { el.textContent = String(to); },
        });
      });

      // Architecture map: reveal card, stagger flow steps, then lines inside.
      var arch = document.getElementById('archMap');
      if (arch) {
        var archTrigger = ScrollTrigger.create({
          trigger: arch,
          start: 'top 86%',
          once: true,
          onEnter: function () {
            var cards = arch.querySelectorAll('.flow-card, .flow-connector');
            var side = arch.querySelectorAll('.arch-side p');
            var tl2 = gsap.timeline({ defaults: { ease: 'power2.out' } });
            tl2.from(arch, { y: 18, autoAlpha: 0, duration: 0.45, clearProps: 'all' })
              .from(cards, { y: 12, autoAlpha: 0, duration: 0.38, stagger: 0.055, clearProps: 'all' }, '-=0.2')
              .from(side, { y: 8, autoAlpha: 0, duration: 0.32, stagger: 0.05, clearProps: 'all' }, '-=0.16');
          },
        });
        // Keep the reference so a reduced-motion change can tear it down cleanly.
        arch._revealTrigger = archTrigger;
      }

      // File cards slide in as the reader scrolls. Created on enter so nothing
      // is ever hidden before its trigger fires (deep links stay fully visible).
      ScrollTrigger.batch('.file-card', {
        start: 'top 91%',
        once: true,
        onEnter: function (batch) {
          gsap.from(batch, {
            y: 22,
            autoAlpha: 0,
            duration: 0.5,
            stagger: 0.07,
            ease: 'power2.out',
            clearProps: 'all',
            overwrite: true,
          });
        },
      });

      // Inside each card, stagger the 5W1H tiles and code-map rows once.
      Array.prototype.slice.call(document.querySelectorAll('.file-card')).forEach(function (card) {
        var items = card.querySelectorAll('.whis-item, .code-map li, .plain-rows li, .reference-table-wrap, .badge-legend span');
        if (!items.length) return;
        ScrollTrigger.create({
          trigger: card,
          start: 'top 80%',
          once: true,
          onEnter: function () {
            gsap.from(items, {
              y: 9,
              autoAlpha: 0,
              duration: 0.3,
              stagger: 0.022,
              ease: 'power1.out',
              clearProps: 'all',
              overwrite: true,
            });
          },
        });
      });

      // Reference tables and tree blocks.
      ScrollTrigger.batch('.table-wrap, .tree, .pager a', {
        start: 'top 92%',
        once: true,
        onEnter: function (batch) {
          gsap.from(batch, { y: 14, autoAlpha: 0, duration: 0.4, stagger: 0.05, ease: 'power2.out', clearProps: 'all', overwrite: true });
        },
      });
    }

    if (reduceQuery.addEventListener) {
      reduceQuery.addEventListener('change', function (ev) {
        prefersReduced = ev.matches;
        if (prefersReduced) {
          ScrollTrigger.getAll().forEach(function (t) { t.kill(); });
          gsap.globalTimeline.clear();
          Array.prototype.slice.call(document.querySelectorAll('[style]')).forEach(function (el) {
            if (el.closest('.read-progress') || el.closest('.to-top') || el.closest('.sidebar') || el.closest('.backdrop')) return;
            el.style.removeProperty('transform');
            el.style.removeProperty('visibility');
            el.style.removeProperty('opacity');
          });
        }
      });
    }
  }

  /* ---------- boot ---------- */

  applyFilter();
  updateScrollUi();
  initMotion();
  // Re-measure after fonts/layout settle, mainly for the progress bar max height.
  window.addEventListener('load', onScroll);
})();

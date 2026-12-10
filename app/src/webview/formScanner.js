export const FORM_SCANNER_JS = `
(function() {
  var page = window.location;
  if (page && /(^|\\.)linkedin\\.com$/i.test(page.hostname) &&
      /^\\/(login|uas|checkpoint|authwall|oauth)(?:\\/|$)/i.test(page.pathname)) {
    if (window.__AF_SCANNER_CLEANUP__) window.__AF_SCANNER_CLEANUP__();
    window.__AF_SCANNER_INSTALLED__ = false;
    window.__AF_RESCAN__ = undefined;
    return;
  }
  if (window.__AF_SCANNER_INSTALLED__) {
    if (window.__AF_RESCAN__) window.__AF_RESCAN__();
    return;
  }
  if (window.__AF_SCANNER_CLEANUP__) window.__AF_SCANNER_CLEANUP__();
  window.__AF_SCANNER_INSTALLED__ = true;

  var AF_ATTR = 'data-af-id';
  var SKIP_ROLE_RE = /^(navigation|menu|menubar|tablist|toolbar|banner|contentinfo)$/i;
  var INPUT_SELECTOR =
    'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]):not([aria-hidden="true"]),' +
    'textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"],' +
    // Button-style and div-style dropdowns (Headless UI, Radix, Workday, etc.)
    '[role="combobox"],' +
    'button[aria-haspopup="listbox"], button[aria-haspopup="menu"], button[aria-haspopup="true"],' +
    '[aria-haspopup="listbox"], [aria-haspopup="menu"],' +
    // ARIA-only radios/checkboxes (rare, but used by some custom controls)
    '[role="radio"], [role="checkbox"]';

  // Stable counter so af_<n> ids never collide
  if (window.__AF_FIELD_COUNTER__ == null) window.__AF_FIELD_COUNTER__ = 0;
  // Field-set fingerprint to debounce no-op re-scans
  var lastFingerprint = null;
  var stableScans = 0;
  var rescanTimer = null;

  // ── helpers ──────────────────────────────────────────────────────────────

  function isContentEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    var ce = el.getAttribute && el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true') return true;
    if (el.getAttribute && el.getAttribute('role') === 'textbox') return true;
    return false;
  }

  var ATS_DOMAIN_RE = /(?:^|\\.)(boards\\.greenhouse\\.io|job-boards\\.greenhouse\\.io|jobs\\.lever\\.co|app\\.lever\\.co|wd\\d+\\.myworkdayjobs\\.com|apply\\.workable\\.com|smartrecruiters\\.com|icims\\.com|taleo\\.net|jobvite\\.com|ashbyhq\\.com|recruitee\\.com|bamboohr\\.com)$/i;

  function reportAtsIframe(src) {
    if (!src || !window.ReactNativeWebView) return false;
    try {
      var page = new URL(window.location.href);
      var target = new URL(src, page.href);
      if (!/^https?:$/.test(target.protocol) || target.origin === page.origin ||
          !ATS_DOMAIN_RE.test(target.hostname)) return false;
      src = target.href;
    } catch (e) { return false; }
    if (!window.__AF_ATS_REPORTED__) window.__AF_ATS_REPORTED__ = {};
    if (window.__AF_ATS_REPORTED__[src]) return true;
    window.__AF_ATS_REPORTED__[src] = true;
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'ATS_IFRAME_DETECTED', src: src,
    }));
    return true;
  }

  // Career sites that wrap a Greenhouse iframe leave a \`<div id="grnhse_app">\`
  // marker in their SSR HTML. We extract the Greenhouse token from one of:
  //   1. data-ghid attribute (Stripe-style: <div id="grnhse_app" data-ghid="X">)
  //   2. existing Greenhouse loader script's \`for\`/\`token\` query params
  //   3. trailing numeric segment of location.pathname (Databricks-style:
  //      .../slug-12345678901)
  // …and the company slug from one of:
  //   1. \`for=\` param of a Greenhouse loader script (most accurate)
  //   2. first label of location.hostname (works for stripe.com → "stripe",
  //      databricks.com → "databricks")
  // Then we construct the embed URL and navigate, without waiting for the
  // iframe to ever be injected by the page's async loader.
  function tryEagerGreenhouseDetect() {
    try {
      var ghApp = document.getElementById('grnhse_app');
      if (!ghApp) return false;

      var ghid = '';
      var company = '';

      var dghid = ghApp.getAttribute && ghApp.getAttribute('data-ghid');
      if (dghid) ghid = dghid;

      try {
        var loader = document.querySelector('script[src*="boards.greenhouse.io"]');
        if (loader && loader.src) {
          var fm = loader.src.match(/[?&]for=([^&#]+)/);
          if (fm) company = decodeURIComponent(fm[1]);
          if (!ghid) {
            var tm = loader.src.match(/[?&]token=([^&#]+)/);
            if (tm) ghid = decodeURIComponent(tm[1]);
          }
        }
      } catch (e) {}

      // URL-pathname fallback for sites like Databricks whose SSR HTML lacks
      // a data-ghid attribute. Greenhouse tokens are 6+ digits at the end of
      // the path (sometimes followed by /apply).
      if (!ghid) {
        try {
          var path = (location.pathname || '').replace(/\\/+$/, '');
          var pm = path.match(/[-\\/](\\d{6,})(?:\\/apply)?$/);
          if (pm) ghid = pm[1];
        } catch (e) {}
      }

      if (!company) {
        var host = (location.hostname || '').replace(/^www\\./, '');
        company = host.split('.')[0] || '';
      }

      if (!company || !ghid) return false;
      var url = 'https://job-boards.greenhouse.io/embed/job_app?for=' +
        encodeURIComponent(company) + '&token=' + encodeURIComponent(ghid);
      return reportAtsIframe(url);
    } catch (e) { return false; }
  }

  function postDiag(stage) {
    if (!window.ReactNativeWebView) return;
    try {
      var iframes = document.getElementsByTagName('iframe');
      var srcs = [];
      for (var i = 0; i < iframes.length; i++) {
        srcs.push((iframes[i].src || iframes[i].getAttribute('src') || '').slice(0, 160));
      }
      var ghApp = document.getElementById('grnhse_app');
      var inputCount = 0;
      try { inputCount = document.querySelectorAll('input,textarea,select').length; } catch (e) {}
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'DIAG',
        stage: stage,
        url: location.href.slice(0, 200),
        readyState: document.readyState,
        iframeCount: iframes.length,
        iframeSrcs: srcs,
        hasGhApp: !!ghApp,
        ghid: ghApp && ghApp.getAttribute ? (ghApp.getAttribute('data-ghid') || '') : '',
        inputCount: inputCount,
      }));
    } catch (e) {}
  }

  function getDocs(rootDoc) {
    var docs = [rootDoc];
    var iframes = rootDoc.getElementsByTagName('iframe');
    for (var i = 0; i < iframes.length; i++) {
      var iframeDoc = null;
      try { iframeDoc = iframes[i].contentDocument; } catch (e) {}

      if (iframeDoc && iframeDoc.body) {
        docs.push(iframeDoc);
      } else {
        // contentDocument is null or threw — cross-origin iframe.
        // RN WebView returns null instead of throwing for cross-origin access,
        // so ATS detection must live here (not only in catch).
        var src = iframes[i].src || iframes[i].getAttribute('src') || '';
        // loading="lazy" can defer iframe content fetch on mobile — flip to
        // eager so cross-origin job-board iframes load even if below the fold.
        try {
          if (iframes[i].getAttribute && iframes[i].getAttribute('loading') === 'lazy') {
            iframes[i].setAttribute('loading', 'eager');
          }
        } catch (e) {}
        reportAtsIframe(src);
      }
    }
    return docs;
  }

  // Many career sites (Stripe, Databricks) only insert the Greenhouse iframe
  // *after* their boards loader script runs — which can be lazy-loaded
  // (deferred until scroll/idle). Detect the marker, force the loader to run,
  // and aggressively poll for the iframe so we don't depend on user scroll.
  function primeAtsLoaders() {
    if (window.__AF_ATS_PRIMED__) return;
    window.__AF_ATS_PRIMED__ = true;

    var ghApp = document.getElementById('grnhse_app');
    if (ghApp) {
      // Some pages wait until \`grnhse_app\` is visible to load the iframe.
      // Force-trigger any existing async/deferred Greenhouse loader scripts.
      try {
        var scripts = document.querySelectorAll('script[src*="boards.greenhouse.io/embed/job_board/js"], script[src*="boards.greenhouse.io"]');
        for (var i = 0; i < scripts.length; i++) {
          var s = scripts[i];
          // Re-insert (clones execute) if it never ran or got deferred.
          var clone = document.createElement('script');
          clone.async = false;
          clone.src = s.src;
          (document.head || document.body).appendChild(clone);
        }
        // If no loader script tag is present at all, infer the company from
        // hostname and inject the official Greenhouse loader directly.
        if (scripts.length === 0) {
          var host = (location.hostname || '').replace(/^www\\./, '');
          var ghidEl = ghApp.getAttribute && ghApp.getAttribute('data-ghid');
          var company = host.split('.')[0];
          if (ghidEl && company) {
            var loader = document.createElement('script');
            loader.async = false;
            loader.src = 'https://boards.greenhouse.io/embed/job_board/js?for=' + encodeURIComponent(company);
            (document.head || document.body).appendChild(loader);
          }
        }
      } catch (e) {}
    }
  }

  function pollForAtsIframes() {
    if (window.__AF_ATS_POLL_STARTED__) return;
    window.__AF_ATS_POLL_STARTED__ = true;

    var elapsed = 0;
    var INTERVAL = 800;
    var MAX = 60000;

    var poll = setInterval(function() {
      elapsed += INTERVAL;
      try {
        var iframes = document.getElementsByTagName('iframe');
        var found = false;
        for (var i = 0; i < iframes.length; i++) {
          var src = iframes[i].src || iframes[i].getAttribute('src') || '';
          if (reportAtsIframe(src)) found = true;
        }
        // Eager-detect via SSR markers each cycle — covers SPAs that add
        // \`#grnhse_app\` after initial page load.
        if (!found && tryEagerGreenhouseDetect()) found = true;

        // Once we've reported, we can stop early — BrowserScreen will navigate.
        if (found) { clearInterval(poll); return; }

        // Iframe not yet in DOM. If a Greenhouse marker is present but no
        // iframe, re-prime the loader (script may have failed silently).
        if (document.getElementById('grnhse_app') && elapsed % 4000 === 0) {
          window.__AF_ATS_PRIMED__ = false;
          primeAtsLoaders();
        }
      } catch (e) {}
      if (elapsed >= MAX) clearInterval(poll);
    }, INTERVAL);
  }

  function queryAllDeep(root, selector) {
    var results = [];
    function walk(node) {
      if (!node || !node.querySelectorAll) return;
      try {
        var matches = node.querySelectorAll(selector);
        for (var i = 0; i < matches.length; i++) results.push(matches[i]);
      } catch (e) {}
      // Descend into open shadow roots
      var all = node.querySelectorAll ? node.querySelectorAll('*') : [];
      for (var j = 0; j < all.length; j++) {
        if (all[j].shadowRoot) walk(all[j].shadowRoot);
      }
    }
    walk(root);
    return results;
  }

  function preferredLabelFor(el, limit) {
    limit = limit || 120;
    // 1. <label for="id">
    if (el.id) {
      try {
        var doc = el.ownerDocument || document;
        var root = (el.getRootNode && el.getRootNode()) || doc;
        var lbl = root.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (!lbl && root !== doc) lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && lbl.innerText) return lbl.innerText.trim().slice(0, limit);
      } catch (e) {}
    }
    // 2. wrapping <label>
    var p = el.parentElement;
    for (var i = 0; i < 3 && p; i++) {
      if (p.tagName === 'LABEL' && p.innerText) return p.innerText.trim().slice(0, limit);
      p = p.parentElement;
    }
    // 3. aria-labelledby
    var llby = el.getAttribute && el.getAttribute('aria-labelledby');
    if (llby) {
      try {
        var doc2 = el.ownerDocument || document;
        var root2 = (el.getRootNode && el.getRootNode()) || doc2;
        var firstId = llby.split(/\\s+/)[0];
        var target = (root2.getElementById ? root2.getElementById(firstId) : null)
                  || doc2.getElementById(firstId);
        if (target && target.innerText) return target.innerText.trim().slice(0, limit);
      } catch (e) {}
    }
    return '';
  }

  function getNearbyText(el) {
    // Prefer immediately preceding sibling <label> or text in document order
    var prev = el.previousElementSibling;
    if (prev && prev.tagName === 'LABEL' && prev.innerText) {
      return prev.innerText.trim().slice(0, 120);
    }

    // Walk up to 6 ancestors, skipping nav/menu/toolbar landmarks,
    // and grab the first <label> we encounter.
    var p = el.parentElement;
    for (var i = 0; i < 6 && p; i++) {
      var role = p.getAttribute && p.getAttribute('role');
      if (role && SKIP_ROLE_RE.test(role)) { p = p.parentElement; continue; }
      var lbls = p.querySelectorAll ? p.querySelectorAll('label') : [];
      if (lbls.length > 0 && lbls[0].innerText) {
        return lbls[0].innerText.trim().slice(0, 120);
      }
      p = p.parentElement;
    }

    // Fallback: preceding text node
    var siblings = el.parentElement ? el.parentElement.childNodes : [];
    for (var j = 0; j < siblings.length; j++) {
      var n = siblings[j];
      if (n === el) break;
      if (n.nodeType === 3 && n.textContent && n.textContent.trim()) {
        return n.textContent.trim().slice(0, 120);
      }
    }

    if (prev && prev.innerText) return prev.innerText.trim().slice(0, 120);
    return '';
  }

  // Classify the widget so the filler can route to the right strategy
  // ('select', 'button-dropdown', 'combobox-input', 'radio', 'checkbox',
  // 'file', 'contenteditable', 'textarea', 'text').
  function classifyWidget(el, tag, contentEditable) {
    if (contentEditable) return 'contenteditable';
    if (tag === 'select') return 'select';
    if (tag === 'textarea') return 'textarea';
    var role = (el.getAttribute && el.getAttribute('role')) || '';
    var hasPopup = (el.getAttribute && el.getAttribute('aria-haspopup')) || '';
    var rawType = ((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
    if (tag === 'input') {
      if (rawType === 'radio') return 'radio';
      if (rawType === 'checkbox') return 'checkbox';
      if (rawType === 'file') return 'file';
      if (role === 'combobox' || hasPopup === 'listbox' || hasPopup === 'menu' ||
          el.getAttribute('data-uxi-widget-type') === 'selectinput') {
        return 'combobox-input';
      }
      return 'text';
    }
    if (role === 'radio') return 'radio';
    if (role === 'checkbox') return 'checkbox';
    if (
      tag === 'button' ||
      role === 'combobox' || role === 'listbox' ||
      hasPopup === 'listbox' || hasPopup === 'menu' || hasPopup === 'true'
    ) {
      return 'button-dropdown';
    }
    return 'text';
  }

  // Group label for a radio/checkbox sibling-set (e.g. fieldset/legend, the
  // <div role="radiogroup" aria-labelledby="...">, or the heading text that
  // immediately precedes the group). Falls back to nearby text.
  function getGroupLabelFor(el, limit) {
    limit = limit || 200;
    var p = el.parentElement;
    for (var i = 0; i < 6 && p; i++) {
      if (p.tagName === 'FIELDSET') {
        try {
          var lg = p.querySelector(':scope > legend');
          if (lg && lg.innerText && lg.innerText.trim()) {
            return lg.innerText.trim().slice(0, limit);
          }
        } catch (e) {}
      }
      var role = p.getAttribute && p.getAttribute('role');
      if (role === 'group' || role === 'radiogroup') {
        var llby = p.getAttribute && p.getAttribute('aria-labelledby');
        if (llby) {
          try {
            var doc = el.ownerDocument || document;
            var ref = doc.getElementById(llby.split(/\\s+/)[0]);
            if (ref && ref.innerText) return ref.innerText.trim().slice(0, limit);
          } catch (e) {}
        }
        var al = p.getAttribute && p.getAttribute('aria-label');
        if (al) return al.trim().slice(0, limit);
      }
      p = p.parentElement;
    }
    return getNearbyText(el);
  }

  // Visible label for one radio/checkbox (the option label, e.g. "Yes").
  function getOptionLabelFor(el) {
    var existing = preferredLabelFor(el);
    if (existing) return existing.slice(0, 80);
    // Text node or element directly following the input (<input> Yes pattern)
    var n = el.nextSibling;
    while (n) {
      if (n.nodeType === 3 && n.textContent && n.textContent.trim()) {
        return n.textContent.trim().slice(0, 80);
      }
      if (n.nodeType === 1) {
        var t = ((n.innerText || n.textContent) || '').trim();
        if (t) return t.slice(0, 80);
        break;
      }
      n = n.nextSibling;
    }
    return (el.value || '').slice(0, 80);
  }

  // For non-input dropdowns we don't want to surface every UI button on the
  // page (hamburger menus, "More options", etc.) as a form field. Require at
  // least one semantic identifier that ties the trigger to a form field.
  function isLabeledDropdownTrigger(el, label, ariaLabel, name, nearbyText) {
    // Site language and navigation menus are not application answers.
    if (el.closest && el.closest('nav, [role="navigation"], [role="banner"], [data-automation-id="header"]')) return false;
    if (label || ariaLabel || name) return true;
    if (el.id) return true;
    if (el.getAttribute && el.getAttribute('aria-labelledby')) return true;
    // Inline text on the trigger itself only counts if it's short and not a
    // generic action verb. Prevents picking up menu buttons.
    var t = (nearbyText || '').trim();
    if (t && t.length <= 60 && !/^(menu|more|options|filter|sort|share)$/i.test(t)) return true;
    return false;
  }

  // Capture the option list of a dropdown so the matcher can resolve which
  // option best represents the profile value (e.g. "USA" -> "United States").
  // Native <select> reads el.options directly; custom dropdowns are read
  // best-effort from their aria-controls listbox if it's already in the DOM.
  // Returns [] when no options are statically available.
  var OPT_MAX = 200;
  var OPT_TEXT_MAX = 80;
  function extractOptions(el, widget) {
    var out = [];
    try {
      if (widget === 'select' && el.options) {
        for (var i = 0; i < el.options.length && out.length < OPT_MAX; i++) {
          var o = el.options[i];
          var label = (o.text || o.label || '').trim().slice(0, OPT_TEXT_MAX);
          var value = (o.value != null ? String(o.value) : '').slice(0, OPT_TEXT_MAX);
          if (!label && !value) continue;
          out.push({ value: value, label: label });
        }
        return out;
      }
      if (widget === 'button-dropdown' || widget === 'combobox-input') {
        var controls = el.getAttribute && el.getAttribute('aria-controls');
        var listbox = null;
        if (controls) {
          var doc = el.ownerDocument || document;
          try { listbox = doc.getElementById(controls); } catch (e) {}
        }
        if (!listbox) return out;
        var opts = listbox.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], li, option');
        for (var j = 0; j < opts.length && out.length < OPT_MAX; j++) {
          var text = ((opts[j].innerText || opts[j].textContent) || '').trim().slice(0, OPT_TEXT_MAX);
          if (!text) continue;
          var ov = (opts[j].getAttribute && (opts[j].getAttribute('data-value') || opts[j].getAttribute('value'))) || '';
          out.push({ value: String(ov).slice(0, OPT_TEXT_MAX), label: text });
        }
      }
    } catch (e) {}
    return out;
  }

  function describeField(el) {
    var afId = el.getAttribute(AF_ATTR);
    if (!afId) {
      // Always use a synthetic id; never trust el.id (collisions in the wild)
      afId = 'af_' + (window.__AF_FIELD_COUNTER__++);
      try { el.setAttribute(AF_ATTR, afId); } catch (e) {}
    }

    var tag = el.tagName.toLowerCase();
    var rawType = (el.getAttribute && el.getAttribute('type')) || '';
    var inputType = rawType ? rawType.toLowerCase() : tag;
    var contentEditable = isContentEditable(el);
    var widget = classifyWidget(el, tag, contentEditable);

    var question = preferredLabelFor(el, 4000);
    var label = question.slice(0, 120);
    var ariaLabel = (el.getAttribute && el.getAttribute('aria-label')) || '';
    if (!label && /^(button-dropdown|combobox-input|select)$/.test(widget) && el.closest) {
      var fieldset = el.closest('fieldset');
      // Workday questionnaire dropdowns use a legend plus a hidden input twin.
      if (fieldset && Array.from(fieldset.querySelectorAll(INPUT_SELECTOR)).filter(function(control) {
        return control.getClientRects().length > 0 && !(control.closest &&
          control.closest('[role="listbox"], [role="menu"], [data-automation-id="responsiveMonikerPrompt"]'));
      }).length === 1) {
        question = getGroupLabelFor(el, 4000);
        label = question.slice(0, 200);
      }
    }
    if (widget === 'file' && !label && !ariaLabel && el.closest) {
      var uploadGroup = el.closest('[role="group"][aria-labelledby]');
      if (uploadGroup) label = preferredLabelFor(uploadGroup);
    }
    var name = (el.getAttribute && el.getAttribute('name')) || '';
    var nearbyText = getNearbyText(el);

    // display:none (self or ancestor) yields zero client rects. Hidden fields
    // stay indexed (observers replay them when revealed) but carry the flag so
    // the matcher can prefer the visible widget — e.g. a custom combobox whose
    // hidden native <select> mirrors it would otherwise win the mapping and
    // the fill would land invisibly.
    var visible = true;
    try { visible = !!(el.getClientRects && el.getClientRects().length); } catch (e) {}

    var value = String(el.value || (widget === 'button-dropdown' || contentEditable ? el.textContent || '' : '')).trim();
    var hasValue = !!value;
    if (widget === 'checkbox' || widget === 'radio') {
      hasValue = tag === 'input' ? !!el.checked : /^(true|mixed)$/.test(el.getAttribute('aria-checked') || '');
    }
    if (/^(select|button-dropdown|combobox-input)$/.test(widget)) {
      var display = widget === 'select' && el.options && el.options[el.selectedIndex]
        ? el.options[el.selectedIndex].text : value;
      hasValue = !!value && !/^(select( one| an? option)?|please select|choose( one| an? option)?)[.\\s…*]*$/i.test(String(display || '').trim());
      var selectedContainer = el.closest && el.closest('[data-automation-id="multiselectInputContainer"], [class*="-control"]');
      if (selectedContainer && selectedContainer.querySelector('[data-automation-id="selectedItem"], [class*="-singleValue"], [class*="-multiValue"]')) hasValue = true;
    }

    var desc = {
      id: afId,
      domId: el.id || '',
      visible: visible,
      disabled: !!(el.disabled || (el.readOnly && widget !== 'combobox-input') || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')),
      name: name,
      tag: tag,
      type: inputType,
      inputType: inputType,
      // 'select' | 'button-dropdown' | 'combobox-input' | 'radio' |
      // 'checkbox' | 'file' | 'contenteditable' | 'textarea' | 'text' —
      // used by the filler to pick a strategy.
      widget: widget,
      autocomplete: (el.getAttribute && el.getAttribute('autocomplete')) || '',
      pattern: (el.getAttribute && el.getAttribute('pattern')) || '',
      maxLength: (el.maxLength && el.maxLength > 0) ? el.maxLength : 0,
      required: !!(el.required || (el.getAttribute && el.getAttribute('aria-required') === 'true')),
      role: (el.getAttribute && el.getAttribute('role')) || '',
      ariaHasPopup: (el.getAttribute && el.getAttribute('aria-haspopup')) || '',
      ariaControls: (el.getAttribute && el.getAttribute('aria-controls')) || '',
      label: label,
      question: question || ariaLabel,
      hasValue: hasValue,
      placeholder: (el.getAttribute && el.getAttribute('placeholder')) || '',
      ariaLabel: ariaLabel,
      nearbyText: nearbyText,
      contentEditable: contentEditable,
      longform: tag === 'textarea' || contentEditable,
      // Used by scanForms() to filter unlabeled UI buttons that match the
      // selector but aren't actually form fields.
      _droppable: widget === 'button-dropdown'
        ? isLabeledDropdownTrigger(el, label, ariaLabel, name, nearbyText)
        : true,
    };

    // For dropdowns, capture the selectable options so the matcher can pick
    // the one that best represents the profile value.
    if (widget === 'select' || widget === 'button-dropdown' || widget === 'combobox-input') {
      var opts = extractOptions(el, widget);
      if (opts.length > 0) desc.options = opts;
    }

    // For checkables, capture per-input metadata so scanForms() can fold
    // sibling radios/checkboxes (same name) into one synthetic group field.
    if (widget === 'radio' || widget === 'checkbox') {
      desc._groupLabel = getGroupLabelFor(el);
      desc._optionValue = (el.getAttribute && el.getAttribute('value')) || '';
      desc._optionLabel = getOptionLabelFor(el);
    }

    return desc;
  }

  function scanForms() {
    if (window.__AF_RESCAN__ !== scanForms) return;
    var fields = [];
    var docs = getDocs(document);
    for (var d = 0; d < docs.length; d++) {
      var els = queryAllDeep(docs[d], INPUT_SELECTOR);
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        // Skip elements that are visually irrelevant (display:none ancestors are
        // common during hydration; we still index them so observers can replay).
        if (!el || !el.tagName) continue;
        // Popup search boxes and option menus belong to their trigger.
        if (el.closest && el.closest('[role="listbox"], [role="menu"], [data-automation-id="responsiveMonikerPrompt"]')) continue;
        try {
          fields.push(describeField(el));
        } catch (e) {}
      }
    }

    // Deduplicate by af-id (Shadow DOM + iframe walks can revisit nodes) and
    // drop unlabeled button-dropdowns (UI buttons that match the selector but
    // aren't actually form fields).
    var seen = {};
    var unique = [];
    for (var k = 0; k < fields.length; k++) {
      var fld = fields[k];
      if (seen[fld.id]) continue;
      if (fld._droppable === false) continue;
      seen[fld.id] = true;
      delete fld._droppable;
      unique.push(fld);
    }

    // Fold sibling radios/checkboxes (same name attribute) into one synthetic
    // group field with widget = radio-group / checkbox-group plus an options
    // array. The group label is the legend / aria-labelledby / nearby
    // heading; per-input labels become option labels.
    var groups = {};
    var standalone = [];
    for (var g = 0; g < unique.length; g++) {
      var item = unique[g];
      if (item.widget === 'radio' || item.widget === 'checkbox') {
        var key = (item.widget === 'radio' ? 'r:' : 'c:') + (item.name || ('__solo_' + item.id));
        if (!groups[key]) groups[key] = [];
        groups[key].push(item);
      } else {
        // Strip helper fields from non-grouped items
        delete item._groupLabel;
        delete item._optionValue;
        delete item._optionLabel;
        standalone.push(item);
      }
    }

    var grouped = [];
    Object.keys(groups).forEach(function(gk) {
      var members = groups[gk];
      if (members.length <= 1) {
        // Lone radio (unusual) or lone checkbox (e.g. "I agree to terms").
        // Keep with its option-style label so the matcher still has signal,
        // but expose the group-style label too so review tier can show both.
        var only = members[0];
        only.label = only._groupLabel || only.label || only._optionLabel || '';
        only.optionLabel = only._optionLabel || '';
        only.optionValue = only._optionValue || '';
        delete only._groupLabel;
        delete only._optionValue;
        delete only._optionLabel;
        standalone.push(only);
        return;
      }
      var first = members[0];
      grouped.push({
        id: first.id,
        domId: first.domId,
        visible: members.some(function(m) { return m.visible; }),
        hasValue: members.some(function(m) { return m.hasValue; }),
        disabled: members.every(function(m) { return m.disabled; }),
        name: first.name,
        tag: first.tag,
        type: first.type,
        inputType: first.type,
        widget: first.widget === 'radio' ? 'radio-group' : 'checkbox-group',
        autocomplete: '',
        pattern: '',
        maxLength: 0,
        required: members.some(function(m) { return m.required; }),
        role: first.role || '',
        ariaHasPopup: '',
        ariaControls: '',
        label: first._groupLabel || first.label || '',
        placeholder: '',
        ariaLabel: '',
        nearbyText: first.nearbyText || '',
        contentEditable: false,
        longform: false,
        options: members.map(function(m) {
          return { afId: m.id, value: m._optionValue || '', label: m._optionLabel || '' };
        }),
      });
    });

    unique = standalone.concat(grouped);

    // Stable fingerprint of the field set; suppress duplicate posts
    var fp = JSON.stringify(unique);

    if (fp === lastFingerprint) {
      stableScans++;
    } else {
      var isFirstScan = lastFingerprint === null;
      lastFingerprint = fp;
      stableScans = 0;
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: isFirstScan ? 'FIELDS_SCANNED' : 'FIELDS_UPDATED', fields: unique,
        }));
      }
    }
  }

  function scheduleScan(delay) {
    if (rescanTimer) clearTimeout(rescanTimer);
    rescanTimer = setTimeout(function() {
      rescanTimer = null;
      scanForms();
    }, delay || 250);
  }

  // Trusted typing while an AI request is pending belongs to the user.
  function rememberUserEdit(event) {
    if (!event.isTrusted) return;
    var popup = event.target && event.target.closest && event.target.closest('[data-associated-widget]');
    if (popup) {
      var widgetId = popup.getAttribute('data-associated-widget');
      var controls = document.querySelectorAll('[data-uxi-multiselect-id]');
      for (var c = 0; c < controls.length; c++) {
        if (widgetId && controls[c].getAttribute('data-uxi-multiselect-id') === widgetId) controls[c].__afUserEdited = true;
      }
    }
    var path = event.composedPath ? event.composedPath() : [];
    var target = path[0] || event.target;
    if (target && target.closest) target = target.closest('[data-af-id]');
    if (target) target.__afUserEdited = true;
  }
  document.addEventListener('input', rememberUserEdit, true);
  document.addEventListener('change', rememberUserEdit, true);
  document.addEventListener('pointerdown', rememberUserEdit, true);
  document.addEventListener('keydown', rememberUserEdit, true);

  // ── triggers ─────────────────────────────────────────────────────────────

  // Eager Greenhouse detection — fires *before* iframe is even injected, by
  // reading the SSR \`#grnhse_app[data-ghid]\` marker. Critical for sites where
  // the loader script is heavily lazy-loaded (Stripe mobile rendering).
  try { tryEagerGreenhouseDetect(); } catch (e) {}
  // Run ATS priming + polling immediately so career sites that only
  // inject the application iframe on scroll/idle still get detected fast.
  try { primeAtsLoaders(); } catch (e) {}
  try { pollForAtsIframes(); } catch (e) {}
  try { postDiag('install'); } catch (e) {}

  window.__AF_RESCAN__ = scanForms;
  scanForms();

  if (document.readyState !== 'complete') {
    window.addEventListener('DOMContentLoaded', function() {
      try { tryEagerGreenhouseDetect(); } catch (e) {}
      try { primeAtsLoaders(); } catch (e) {}
      try { postDiag('dom-ready'); } catch (e) {}
      scheduleScan(150);
    }, { once: true });
    window.addEventListener('load', function() {
      try { tryEagerGreenhouseDetect(); } catch (e) {}
      try { primeAtsLoaders(); } catch (e) {}
      try { postDiag('load'); } catch (e) {}
      scheduleScan(300);
    }, { once: true });
  }

  // Safety-net periodic re-scans for late-hydrating SPAs; stops once two
  // consecutive scans return the same field set.
  var safetyDelays = [800, 1800, 3500, 6000, 8000, 12000];
  safetyDelays.forEach(function(ms) {
    setTimeout(function() {
      if (stableScans < 2) scanForms();
    }, ms);
  });

  // Adaptive observer on the main document
  try {
    var observer = new MutationObserver(function(mutations) {
      var trigger = false;
      var atsTrigger = false;
      for (var m = 0; m < mutations.length; m++) {
        var mut = mutations[m];
        if (mut.type === 'attributes') {
          var t = mut.target;
          if (t && t.tagName === 'IFRAME' && mut.attributeName === 'src') {
            trigger = true;
            // Eagerly check if the new src is an ATS iframe and report
            // immediately — don't wait for the 300ms scheduled rescan.
            try { reportAtsIframe(t.src || t.getAttribute('src') || ''); } catch (e) {}
            atsTrigger = true;
          }
          else if (t && t.matches && (t.matches(INPUT_SELECTOR) ||
            (t.querySelector && t.querySelector(INPUT_SELECTOR)))) trigger = true;
        } else if (mut.type === 'characterData' || (mut.removedNodes && mut.removedNodes.length)) {
          trigger = true;
        } else if (mut.addedNodes && mut.addedNodes.length) {
          for (var n = 0; n < mut.addedNodes.length; n++) {
            var node = mut.addedNodes[n];
            if (node.nodeType !== 1) continue;
            // Direct iframe insert — check src right away (loader scripts
            // often add the iframe with src already set).
            if (node.tagName === 'IFRAME') {
              try { reportAtsIframe(node.src || node.getAttribute('src') || ''); } catch (e) {}
              trigger = true;
            } else if (
              (node.matches && node.matches(INPUT_SELECTOR)) ||
              node.tagName === 'FORM' ||
              node.tagName === 'INPUT' ||
              node.tagName === 'TEXTAREA' ||
              node.tagName === 'SELECT' ||
              isContentEditable(node) ||
              (node.querySelector && node.querySelector(INPUT_SELECTOR))
            ) {
              trigger = true;
            }
            // Nested iframe — wrapper divs inserted by JS loaders frequently
            // contain the ATS iframe. The original code missed this case.
            if (node.querySelectorAll) {
              try {
                var nestedIfrs = node.querySelectorAll('iframe');
                for (var ni = 0; ni < nestedIfrs.length; ni++) {
                  var nsrc = nestedIfrs[ni].src || nestedIfrs[ni].getAttribute('src') || '';
                  if (nsrc) reportAtsIframe(nsrc);
                  trigger = true;
                }
              } catch (e) {}
            }
          }
        }
      }
      if (trigger) scheduleScan(atsTrigger ? 50 : 300);
    });
    observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['name', 'id', 'autocomplete', 'type', 'role', 'aria-label', 'aria-labelledby', 'placeholder', 'style', 'class', 'hidden', 'src', 'disabled', 'readonly', 'aria-disabled'],
    });
  } catch (e) {}

  // IntersectionObserver: re-scan when previously hidden fields scroll into view.
  // Catches multi-step ATS forms (Workday, iCIMS) that reveal sections on scroll.
  try {
    var visObs = new IntersectionObserver(function(entries) {
      for (var e = 0; e < entries.length; e++) {
        if (entries[e].isIntersecting) { scheduleScan(200); return; }
      }
    }, { threshold: 0.1 });

    function observeAllInputs() {
      var docs = getDocs(document);
      for (var d = 0; d < docs.length; d++) {
        var iels = queryAllDeep(docs[d], INPUT_SELECTOR);
        for (var ii = 0; ii < iels.length; ii++) {
          try { visObs.observe(iels[ii]); } catch(ve) {}
        }
      }
    }
    observeAllInputs();

    var inputAddObs = new MutationObserver(function(mutations) {
      for (var m = 0; m < mutations.length; m++) {
        var added = mutations[m].addedNodes;
        for (var n = 0; n < added.length; n++) {
          var node = added[n];
          if (!node || node.nodeType !== 1) continue;
          if (node.matches && node.matches(INPUT_SELECTOR)) {
            try { visObs.observe(node); } catch(ve) {}
          }
          if (node.querySelectorAll) {
            var ni = node.querySelectorAll(INPUT_SELECTOR);
            for (var k = 0; k < ni.length; k++) {
              try { visObs.observe(ni[k]); } catch(ve) {}
            }
          }
        }
      }
    });
    inputAddObs.observe(document.body || document.documentElement, {
      childList: true, subtree: true,
    });
  } catch (e) {}
  window.__AF_SCANNER_CLEANUP__ = function() {
    if (observer) observer.disconnect();
    if (visObs) visObs.disconnect();
    if (inputAddObs) inputAddObs.disconnect();
    if (rescanTimer) clearTimeout(rescanTimer);
    document.removeEventListener('input', rememberUserEdit, true);
    document.removeEventListener('change', rememberUserEdit, true);
    document.removeEventListener('pointerdown', rememberUserEdit, true);
    document.removeEventListener('keydown', rememberUserEdit, true);
  };
})();
`;

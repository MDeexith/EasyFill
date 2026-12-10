import React, { useRef, useState, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
  StyleSheet,
  StatusBar,
  Animated,
  Platform,
  BackHandler,
  Linking,
  PanResponder,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import WebView from 'react-native-webview';
import { IconBtn } from '../components/ui';
import Icon from '../components/Icon';
import { theme } from '../theme/tokens';
import { FORM_SCANNER_JS } from '../webview/formScanner';

import { buildFillScript, buildDirectFillScript, buildCorrectionListenerScript, buildComboboxHarvestScript, buildResumeAttachScript, mergeFillOutcomes } from '../webview/filler';

// file:// path -> base64 payload for in-page File construction. RN's fetch
// handles file:// and content:// URIs natively; FileReader gives a data: URL.
async function readFileBase64(path) {
  const uri = /^(file|content):\/\//.test(path) ? path : 'file://' + path;
  const blob = await (await fetch(uri)).blob();
  return await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}
import { createHarvestCoordinator } from '../webview/harvestCoordinator';
import { fieldIdentity, selectChangedFields, selectResumeFields } from '../webview/formState';
import { matchFieldsToProfile } from '../matcher';
import {
  selectUncoveredFields,
  filledProfileKeys,
  hasUsableProfileValue,
  collectFilledAfIds,
} from '../matcher/coverage';
import { resolveLocally, resolveWithAi, DROPDOWN_WIDGET_NAMES } from '../matcher/optionResolver';
import { generateText } from '../api/backend';
import { loadProfile, addHistoryEntry, loadFieldCorrections, mergeFieldCorrections } from '../profile/store';
import { enrichProfile } from '../profile/enrich';
import ApplicationAnswersSheet from '../components/ApplicationAnswersSheet';
import { answerKey, isAcknowledgment, remainingQuestions, savedAnswers, answersToRemember } from '../profile/applicationAnswers';

function getHostname(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

// Known career-site URL patterns that wrap a Greenhouse iframe. We rewrite
// these to the embed URL on first load so the WebView never has to render
// the parent page or follow Greenhouse's 3-4 redirect chain to the wrapper
// page. Returns null when the URL doesn't match a known pattern.
//
// Patterns handled:
//   1. Greenhouse listing pages (most common feed `applyUrl`):
//        https://boards.greenhouse.io/<company>/jobs/<token>
//        https://job-boards.greenhouse.io/<company>/jobs/<token>
//   2. Greenhouse embed page (already-embed, just normalized):
//        https://job-boards.greenhouse.io/embed/job_app?for=<company>&token=<token>
//   3. Stripe wrapper:
//        https://stripe.com/jobs/listing/<slug>/<token>(/apply)?
//   4. Databricks wrapper:
//        https://www.databricks.com/company/careers/<cat>/<slug>-<token>
function transformCareerUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, '');
    let company = '';
    let token = '';

    // Greenhouse listing — by far the most common shape coming out of feeds.
    if (host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') {
      // Already an embed URL? Honour it as-is (ensures we don't loop).
      if (u.pathname.startsWith('/embed/job_app')) return null;
      const m = u.pathname.match(/^\/([a-z0-9_-]+)\/jobs\/(\d{6,})\/?$/i);
      if (m) { company = m[1]; token = m[2]; }
    }

    // Stripe.
    if (!token && host === 'stripe.com') {
      const m = u.pathname.match(/\/jobs\/listing\/[^/]+\/(\d{6,})(?:\/apply)?\/?$/);
      if (m) { company = 'stripe'; token = m[1]; }
    }

    // Databricks.
    if (!token && host === 'databricks.com') {
      const m = u.pathname.match(/\/company\/careers\/[^/]+\/.*?-(\d{6,})\/?$/);
      if (m) { company = 'databricks'; token = m[1]; }
    }

    // Universal `?gh_jid=<token>` fallback. Greenhouse appends this query
    // param on every redirect hop, so any URL on a host we recognise but
    // whose pathname didn't match still gives us the token. The company
    // slug falls back to the bare hostname (works for stripe.com,
    // databricks.com, and any other single-brand domain).
    if (!token) {
      const ghJid = u.searchParams.get('gh_jid');
      if (ghJid && /^\d{6,}$/.test(ghJid) && host && host !== 'localhost') {
        const slug = host.split('.')[0];
        if (slug && slug !== 'greenhouse') {
          company = slug;
          token = ghJid;
        }
      }
    }

    if (company && token) {
      return `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(company)}&token=${encodeURIComponent(token)}`;
    }
  } catch (e) {}
  return null;
}

// Pre-page injection: force shadow roots open (Workday) + inject window.chrome stub
// so Google's sign-in page doesn't block with "this browser may not be secure".
// Only injected on hosts that need it (see needsPreInject) — Cloudflare's
// challenge script runs native-function integrity checks in the main frame,
// and a patched attachShadow / fake window.chrome makes the clearance check
// fail after verification, causing an infinite challenge loop.
const PRE_INJECT_JS = `(function(){
  try{var o=Element.prototype.attachShadow;Element.prototype.attachShadow=function(i){return o.call(this,{mode:'open'});};}catch(e){}
  try{if(!window.chrome){window.chrome={app:{isInstalled:false,InstallState:{DISABLED:'disabled',INSTALLED:'installed',NOT_INSTALLED:'not_installed'},RunningState:{CANNOT_RUN:'cannot_run',READY_TO_RUN:'ready_to_run',RUNNING:'running'}},runtime:{id:undefined}};}}catch(e){}
})();true;`;

function needsPreInject(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname;
    return /(^|\.)(myworkdayjobs\.com|workday\.com|workdayjobs\.com|google\.com)$/.test(h);
  } catch { return false; }
}

// Desktop UA: job application forms (Greenhouse, Workday, Lever) render full
// field sets only on desktop. Mobile UA triggers stripped views or app-store redirects.
const WEBVIEW_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/136.0.0.0 Safari/537.36';

// Fallback UA consistent with what Android WebView actually is. The desktop
// Mac UA above contradicts the Sec-CH-UA client hints the WebView still sends
// (platform=Android, mobile=?1) — Cloudflare sees the mismatch and re-issues
// the challenge forever. Once a challenge is detected we drop to this UA for
// the rest of the browser session so the clearance cookie validates.
const FALLBACK_MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 10; K) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/136.0.0.0 Mobile Safari/537.36';

// Detects a Cloudflare (or Turnstile) interstitial so we (a) never inject the
// form scanner into it and (b) can switch to a consistent UA.
const CF_CHALLENGE_MARKERS =
  "window._cf_chl_opt || document.querySelector('#challenge-form, #cf-challenge-running, #challenge-running, .cf-turnstile, #turnstile-wrapper')";

const CF_CHALLENGE_PROBE = `(function(){
  try {
    if (window.__AF_CF_REPORTED__) return;
    var cf = !!(${CF_CHALLENGE_MARKERS}) ||
      /^just a moment|attention required|verify you are human/i.test(document.title || '');
    if (cf) {
      window.__AF_CF_REPORTED__ = true;
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'CF_CHALLENGE', url: location.href }));
    }
  } catch (e) {}
})(); true;`;


// Upper bound on one autofill run before the UI gives up and offers a retry.
const AUTOFILL_WATCHDOG_MS = 60000;

export default function BrowserScreen({ route, navigation }) {
  const { url } = route.params;
  const webViewRef = useRef(null);
  const [loading, setLoading] = useState(true);
  // Pre-transform known career-site URLs (Stripe, Databricks, …) to their
  // Greenhouse embed form on initial load, so the WebView never wastes a
  // round-trip rendering the parent page wrapper. Falls through to the
  // original URL when the pattern doesn't match — runtime ATS detection
  // (formScanner.tryEagerGreenhouseDetect) handles everything else.
  const initialUrl = transformCareerUrl(url) || url;
  // webViewSource is React-controlled so we can navigate the WebView by
  // updating state — more reliable than injecting `window.location.href`
  // which can race with the parent page's own navigation handlers.
  const [webViewSource, setWebViewSource] = useState({ uri: initialUrl });
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [pageTitle, setPageTitle] = useState('');
  const [fields, setFields] = useState([]);
  const [phase, setPhase] = useState('loading');
  // phase: loading | detected | panel | filling | filling-ai | drafting | filled | ats-loading
  const [draftProgress, setDraftProgress] = useState({ current: 0, total: 0 });
  const [tracked, setTracked] = useState(false);
  const [webViewCanGoBack, setWebViewCanGoBack] = useState(false);
  const [fillStats, setFillStats] = useState({ autoMatched: 0, aiMatched: 0, regexMatched: 0 });
  const [fillOutcomes, setFillOutcomes] = useState({});
  const filledCount = Object.values(fillOutcomes).filter(outcome => outcome === 'filled').length;
  const [pendingCorrections, setPendingCorrections] = useState({});
  const [multiStepActive, setMultiStepActive] = useState(false);
  const [stepCount, setStepCount] = useState(1);
  const multiStepActiveRef = useRef(false);
  // Keep the native Android user agent stable across sign-in redirects.
  const [userAgent, setUserAgent] = useState(Platform.OS === 'android' ? undefined : WEBVIEW_USER_AGENT);
  const uaDowngradedRef = useRef(false);

  const urlRef = useRef(initialUrl);
  const titleRef = useRef('');
  // If we pre-transformed the URL, mark it as already-handled so the runtime
  // ATS detector doesn't try to navigate to the same URL again.
  const lastAtsSrcRef = useRef(initialUrl !== url ? initialUrl : '');

  const browserSize = useRef({ width: 0, height: 0 });
  const fabSize = useRef({ width: 0, height: 0 });
  const fabPos = useRef({ x: 0, y: 0 });
  const fabPan = useRef(new Animated.ValueXY(fabPos.current)).current;
  const isDragging = useRef(false);

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 4 || Math.abs(g.dy) > 4,
      onPanResponderGrant: () => {
        isDragging.current = false;
        fabPan.setOffset({ x: fabPos.current.x, y: fabPos.current.y });
        fabPan.setValue({ x: 0, y: 0 });
      },
      onPanResponderMove: (_, g) => {
        isDragging.current = Math.abs(g.dx) > 6 || Math.abs(g.dy) > 6;
        fabPan.setValue({ x: g.dx, y: g.dy });
      },
      onPanResponderRelease: (_, g) => {
        fabPan.flattenOffset();
        const minX = Math.min(0, fabSize.current.width + 28 - browserSize.current.width);
        const minY = Math.min(0, fabSize.current.height + 28 - browserSize.current.height);
        const clampedX = Math.max(minX, Math.min(fabPos.current.x + g.dx, 0));
        const clampedY = Math.max(minY, Math.min(fabPos.current.y + g.dy, 0));
        fabPos.current = { x: clampedX, y: clampedY };
        Animated.spring(fabPan, {
          toValue: { x: clampedX, y: clampedY },
          useNativeDriver: false,
          tension: 60,
          friction: 8,
        }).start();
      },
    })
  ).current;

  const fabAnim = useRef(new Animated.Value(0)).current;
  const panelAnim = useRef(new Animated.Value(0)).current;
  const lastInjectedUrl = useRef('');
  const fieldsRef = useRef([]);
  // One coordinator per mounted screen. doAutofill is re-entrant (multi-step
  // forms re-invoke it without awaiting a prior run), so a bare ref holding
  // a single "resolve" would let a second run's harvest steal the first
  // run's wakeup and strand it forever — see harvestCoordinator.js.
  const harvestCoordinatorRef = useRef(createHarvestCoordinator());
  // Re-entrancy guard for doAutofill. The FAB stays visible (and tappable)
  // during 'filling-ai', so a second run was one tap away; multi-step forms
  // can also re-invoke doAutofill on a timer. A concurrent run superseded run
  // 1's harvest with {}, injected a second harvest script over the first, and
  // delivered run 1's COMBOBOX_OPTIONS into run 2's slot.
  const autofillInFlightRef = useRef(false);
  // A re-entrant call is queued, not dropped. Multi-step forms legitimately
  // re-invoke doAutofill (FIELDS_SCANNED / FIELDS_UPDATED on a 600ms timer)
  // and mark the URL as filled BEFORE calling, so simply returning would mean
  // that step is never filled at all. Last call wins; drained in the finally.
  const pendingAutofillRef = useRef(null);
  const doAutofillRef = useRef(null);
  // Reuse the keyed bridge coordinator for fill completion as well as harvests.
  const fillCoordinatorRef = useRef(createHarvestCoordinator());
  const autofillEpochRef = useRef(0);
  const autoStepTimerRef = useRef(null);
  const nextFieldsRef = useRef(new Map());

  const cancelAutofill = useCallback(() => {
    autofillEpochRef.current += 1;
    clearTimeout(autoStepTimerRef.current);
    nextFieldsRef.current.clear();
    pendingAutofillRef.current = null;
    harvestCoordinatorRef.current.cancel();
    fillCoordinatorRef.current.cancel();
    webViewRef.current?.injectJavaScript(
      `window.__AF_FILL_EPOCH__ = ${autofillEpochRef.current}; true;`
    );
  }, []);

  useEffect(() => () => cancelAutofill(), [cancelAutofill]);

  const fillPage = useCallback(async (build, count, epoch) => {
    if (epoch !== autofillEpochRef.current) return {};
    const result = await fillCoordinatorRef.current.startHarvest(generation => {
      webViewRef.current?.injectJavaScript(
        `window.__AF_FILL_EPOCH__ = ${epoch};` + build(generation)
      );
    }, 5000 + count * 8000);
    if (epoch !== autofillEpochRef.current) return {};
    if (!result.outcomes) {
      cancelAutofill();
      setPhase(previous => ['filling', 'filling-ai', 'drafting'].includes(previous) ? 'detected' : previous);
      throw new Error('The page did not confirm autofill completion. Please try again.');
    }
    return result.outcomes;
  }, [cancelAutofill]);

  // Single entry point for scanner injection. Skips the scanner entirely on
  // Cloudflare interstitials — crawling / mutating the challenge page trips
  // its integrity checks and restarts the verification loop.
  const injectScanner = useCallback(() => {
    if (Platform.OS !== 'android') webViewRef.current?.injectJavaScript(CF_CHALLENGE_PROBE);
    webViewRef.current?.injectJavaScript(
      `if (!(${CF_CHALLENGE_MARKERS})) { ${FORM_SCANNER_JS} }; true;`
    );
  }, []);

  const longFormFields = fields.filter(f => f.longform);
  const fieldCount = fields.length;

  useEffect(() => {
    const shouldShowFab = phase === 'detected' || phase === 'filled' || phase === 'no-fields' || phase === 'filling-ai';
    Animated.spring(fabAnim, {
      toValue: shouldShowFab ? 1 : 0,
      useNativeDriver: false,
      tension: 60,
      friction: 8,
    }).start();
  }, [phase, fabAnim]);

  // Safety net: if loading spinner is stuck (onLoadEnd never fired), clear it after 5s.
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setLoading(false), 5000);
    return () => clearTimeout(timer);
  }, [loading]);

  // Safety net: if filling/filling-ai/drafting hangs (backend timeout, network
  // error), revert to detected so the user can retry.
  //
  // 25s was shorter than the critical path this branch created: pass-2 /match
  // is 13-20s on free models, the combobox harvest waits up to 8s, and
  // /select-option adds ~3s on top. The watchdog fired mid-run, put the FAB
  // back into a tappable state, and invited exactly the concurrent second run
  // that AUTOFILL_WATCHDOG_MS + the in-flight guard below now prevent.
  // Sized above the sum of those legs plus the client LLM_TIMEOUT headroom.
  useEffect(() => {
    if (phase !== 'filling' && phase !== 'filling-ai' && phase !== 'drafting') return;
    const timer = setTimeout(() => {
      setPhase(prev =>
        (prev === 'filling' || prev === 'filling-ai' || prev === 'drafting') ? 'detected' : prev
      );
    }, AUTOFILL_WATCHDOG_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  // After page load, if no FIELDS_SCANNED message ever arrives, fall into a
  // 'no-fields' state so the user gets a manual "Scan again" affordance
  // instead of an invisible feature.
  // We don't trigger this during 'ats-loading' since we're mid-navigation
  // from a parent page (Stripe/Databricks) to the actual embed form.
  useEffect(() => {
    if (loading) return;
    if (fields.length > 0) return;
    if (phase !== 'loading') return;
    const timer = setTimeout(() => {
      setPhase(prev => (prev === 'loading' ? 'no-fields' : prev));
    }, 8000);
    return () => clearTimeout(timer);
  }, [loading, fields.length, phase]);

  useEffect(() => {
    const shouldShowPanel = phase === 'panel' || phase === 'filling' || phase === 'drafting';
    Animated.spring(panelAnim, {
      toValue: shouldShowPanel ? 1 : 0,
      useNativeDriver: true,
      tension: 70,
      friction: 9,
    }).start();
  }, [phase, panelAnim]);

  useEffect(() => { multiStepActiveRef.current = multiStepActive; }, [multiStepActive]);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (webViewCanGoBack) {
        webViewRef.current?.goBack();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [webViewCanGoBack]);

  const doAiDraft = useCallback(async (longs, epoch) => {
    if (!longs || longs.length === 0) return;
    setPhase('drafting');
    setDraftProgress({ current: 0, total: longs.length });

    const profile = loadProfile();
    const host = getHostname(urlRef.current);
    const drafts = {};

    // Worker-pool: at most DRAFT_CONCURRENCY generate calls in flight at a
    // time. Sequential awaits caused N×latency wall time; full Promise.all
    // would burst the Groq free-tier rate limit on long forms.
    const DRAFT_CONCURRENCY = 4;
    let nextIdx = 0;
    let completed = 0;

    async function worker() {
      while (epoch === autofillEpochRef.current) {
        const i = nextIdx++;
        if (i >= longs.length) return;
        const f = longs[i];
        try {
          const text = await generateText({
            profile,
            label: f.label || f.ariaLabel || f.nearbyText || '',
            placeholder: f.placeholder || '',
            nearby: f.nearbyText || '',
            host,
          });
          if (text) drafts[f.id] = text;
        } catch {}
        completed += 1;
        setDraftProgress({ current: completed, total: longs.length });
      }
    }

    const workerCount = Math.min(DRAFT_CONCURRENCY, longs.length);
    await Promise.all(Array.from({ length: workerCount }, worker));

    if (epoch !== autofillEpochRef.current) return;
    if (Object.keys(drafts).length > 0) {
      await fillPage(gen => buildDirectFillScript(drafts, gen), Object.keys(drafts).length, epoch);
      if (epoch !== autofillEpochRef.current) return;
      // Drafts land after doAutofill already installed the listener, so tell
      // the (already-installed) listener about them — otherwise a generated
      // cover letter blurring out reads as a user-authored correction.
      webViewRef.current?.injectJavaScript(
        buildCorrectionListenerScript(Object.keys(drafts))
      );
      // Fallback: AI_FILL_COMPLETE message sets phase, but guard against it not firing
      setTimeout(() => setPhase(p => p === 'drafting' ? 'filled' : p), 5000);
    } else {
      setPhase('filled');
    }
  }, [fillPage]);

  // Unified autofill: two-pass progressive fill.
  // Pass 1 (cache + regex) injects immediately; Pass 2 (AI) fills remaining in background.
  const doAutofill = useCallback(async (scanned) => {
    if (autofillInFlightRef.current) {
      console.warn('[autofill] run already in flight — queueing this call');
      pendingAutofillRef.current = [...new Map(
        [...(pendingAutofillRef.current || []), ...scanned].map(f => [f.id, f])
      ).values()];
      return;
    }
    scanned = scanned.filter(f => !f.disabled && (f.visible !== false || f.widget === 'file'));
    if (!scanned.length) return;
    autofillInFlightRef.current = true;
    const epoch = autofillEpochRef.current;
    const current = () => epoch === autofillEpochRef.current;
    multiStepActiveRef.current = true;
    setMultiStepActive(true);
    setPhase('filling');
    setFillStats({ autoMatched: 0, aiMatched: 0, regexMatched: 0 });
    // Outcomes remain keyed by the scanner's stable ids for this page.
    try {
      const profile = enrichProfile(loadProfile());
      const host = getHostname(urlRef.current);
      const fillCount = mapping => Object.values(mapping).reduce((count, key) => count +
        (key === 'skills' || key === 'languages' ? String(profile[key] || '').split(',').length : 1), 0);

      // Explicit answers take precedence over profile guesses and cached mappings.
      const remembered = savedAnswers(scanned, urlRef.current, loadFieldCorrections());
      const rememberedOutcomes = Object.keys(remembered).length
        ? await fillPage(gen => buildDirectFillScript(remembered, gen), Object.keys(remembered).length, epoch) : {};
      if (!current()) return;
      const rememberedIds = Object.keys(rememberedOutcomes).filter(id => rememberedOutcomes[id] === 'filled');
      scanned = scanned.filter(f => !(f.id in remembered) && !f.hasValue && !isAcknowledgment(f));

      // ── PASS 1: cache + regex (no AI) ───────────────────────────────────
      const { mapping: fastMapping, decisions: fastDecisions } =
        await matchFieldsToProfile(scanned, profile, false, host);

      if (!current()) return;

      // Resolve dropdown options locally (no AI) so the fast pass fills the
      // correct option (e.g. profile "USA" -> option "United States").
      const { selections: localSelections } =
        resolveLocally(scanned, fastMapping, profile);

      const fastOutcomes = await fillPage(
        gen => buildFillScript(fastMapping, JSON.stringify(profile), scanned, localSelections, gen),
        fillCount(fastMapping), epoch
      );
      if (!current()) return;

      let autoMatched = 0, regexMatched = 0;
      for (const dec of Object.values(fastDecisions || {})) {
        if (!dec?.key) continue;
        if (dec.source === 'autocomplete' || dec.source === 'type' || dec.source === 'cache') autoMatched++;
        else regexMatched++;
      }
      setFillStats({ autoMatched, aiMatched: 0, regexMatched });

      // FAB appears now — user can interact with fast-filled fields
      setPhase('filling-ai');

      // ── PASS 2: AI for uncovered fields ─────────────────────────────────
      // "Uncovered" is NOT simply "unmapped": a field mapped to a profile key
      // that holds nothing (workAuthorization, and anything the user skipped
      // in Application Details) fills nothing, so it must still reach the AI
      // pass. `buildFillScript` above already reported those as 'no-value'
      // without touching the DOM, so re-offering them here cannot double-fill.
      const uncovered = selectUncoveredFields(scanned, fastMapping, profile);
      // Dedup only against keys the fast pass actually FILLED — a key it
      // mapped but left empty owns nothing and must not block the AI pass.
      const fastKeys = filledProfileKeys(fastMapping, profile);

      let safeAiMapping = {};
      // Hoisted (not just local to the `if` below) so the dropdown-harvest
      // block further down can exclude fields this pass already resolved.
      let aiLocalSelections = {};
      let aiOutcomes = {};

      if (uncovered.length > 0) {
        try {
          const { mapping: aiMapping, decisions: aiDecisions } =
            await matchFieldsToProfile(uncovered, profile, true, null);

          if (!current()) return;

          // Cross-pass dedup: skip keys already owned by fast pass
          for (const [id, key] of Object.entries(aiMapping)) {
            if (!fastKeys.has(key)) safeAiMapping[id] = key;
          }

          if (Object.keys(safeAiMapping).length > 0) {
            // Resolve dropdown options locally for AI-mapped fields too.
            aiLocalSelections = resolveLocally(uncovered, safeAiMapping, profile).selections;
            aiOutcomes = await fillPage(
              gen => buildFillScript(safeAiMapping, JSON.stringify(profile), uncovered, aiLocalSelections, gen),
              fillCount(safeAiMapping), epoch
            );
            if (!current()) return;
          }

          let aiMatched = 0;
          for (const dec of Object.values(aiDecisions || {})) {
            if (!dec?.key) continue;
            if (dec.source === 'ai' || dec.source === 'ai-low') aiMatched++;
          }
          setFillStats(prev => ({ ...prev, aiMatched }));
        } catch (err) {
          // Fast fill stands, but log the reason: a silent catch here made a
          // 12s client timeout on /match look like "the AI found nothing".
          console.warn('[autofill] AI pass failed:', err?.message || err);
        }
      }

      if (!current()) return;

      // ── Dropdown resolution ─────────────────────────────────────────────
      // Options for React-Select style comboboxes do not exist until the menu
      // is opened, so harvest them from the live page, then run the ordinary
      // local-then-AI resolution over fields that finally have options.
      // Only fields NEITHER pass above already filled are harvested — a
      // dropdown that Pass 1/2 already resolved is left alone here so a
      // user's manual correction to it (made in the several seconds this
      // await can take) is never silently overwritten.
      //
      // Hoisted out of the try so the correction listener below can be told
      // which ids this pass wrote to.
      const dropdownFilledIds = [];

      try {
        const combinedMapping = { ...fastMapping, ...safeAiMapping };
        const dropdownIds = scanned
          .filter(f =>
            combinedMapping[f.id] &&
            // No value to select => nothing to resolve; don't pay the cost of
            // opening the menu (and don't risk perturbing the page) for it.
            hasUsableProfileValue(profile, combinedMapping[f.id]) &&
            // A comma list must be selected item by item, not resolved as one option.
            !(['skills', 'languages'].includes(combinedMapping[f.id]) &&
              String(profile[combinedMapping[f.id]]).includes(',')) &&
            DROPDOWN_WIDGET_NAMES.includes(f.widget) &&
            fastOutcomes[f.id] !== 'filled' &&
            aiOutcomes[f.id] !== 'filled'
          )
          .map(f => f.id);

        if (dropdownIds.length > 0) {
          const harvested = await harvestCoordinatorRef.current.startHarvest(
            gen => webViewRef.current?.injectJavaScript(
              buildComboboxHarvestScript(dropdownIds, gen)
            ),
            2000 + dropdownIds.length * 1200
          );
          if (!current()) return;

          // Attach the harvested options so isDropdown() finally passes.
          const withOptions = scanned
            .filter(f => harvested[f.id] && harvested[f.id].length > 0)
            .map(f => ({ ...f, options: harvested[f.id] }));

          const { selections, unresolved } =
            resolveLocally(withOptions, combinedMapping, profile);

          if (Object.keys(selections).length > 0) {
            dropdownFilledIds.push(...Object.keys(selections));
            await fillPage(gen => buildDirectFillScript(selections, gen), Object.keys(selections).length, epoch);
            if (!current()) return;
          }

          if (unresolved.length > 0) {
            const aiSelections = await resolveWithAi(unresolved, combinedMapping, profile);
            if (!current()) return;
            if (Object.keys(aiSelections).length > 0) {
              dropdownFilledIds.push(...Object.keys(aiSelections));
              await fillPage(gen => buildDirectFillScript(aiSelections, gen), Object.keys(aiSelections).length, epoch);
              if (!current()) return;
            }
          }
        }
      } catch (err) {
        console.warn('[autofill] dropdown resolution failed:', err?.message || err);
      }

      if (!current()) return;

      // Apply saved corrections for fields the profile didn't cover.
      // "Covered" must mean actually filled by one of the passes above — the
      // old `fastMapping[f.id]` test both (a) skipped fields whose mapped key
      // was empty, so a remembered answer for exactly the question the profile
      // can't answer was never replayed, and (b) failed to skip AI-mapped
      // fields, letting a stale correction overwrite a fresh AI fill.
      const coveredMapping = { ...fastMapping, ...safeAiMapping };
      const corrections = loadFieldCorrections();
      const correctionFills = {};
      for (const f of scanned) {
        if (coveredMapping[f.id] && hasUsableProfileValue(profile, coveredMapping[f.id])) continue;
        // Never replay corrections into hidden fields: custom dropdowns keep a
        // display:none <select> twin whose fingerprint matches the visible
        // widget's, and a correction recorded against either would land
        // invisibly (and can poison the real widget's state).
        if (f.visible === false || f.hasValue || isAcknowledgment(f)) continue;
        const fp = [f.name||'', f.label||'', f.type||'', f.autocomplete||''].join('|');
        if (fp.split('|').filter(Boolean).length < 2) continue;
        if (corrections[fp] !== undefined) correctionFills[f.id] = corrections[fp];
      }
      if (Object.keys(correctionFills).length > 0) {
        await fillPage(gen => buildDirectFillScript(correctionFills, gen), Object.keys(correctionFills).length, epoch);
        if (!current()) return;
      }

      // ── Resume attach ───────────────────────────────────────────────────
      // Only identified resume fields: a single upload can still be a cover letter.
      const resumeAttachedIds = [];
      try {
        if (profile.resumeFilePath) {
          const targets = selectResumeFields(scanned);
          if (targets.length > 0) {
            const b64 = await readFileBase64(profile.resumeFilePath);
            if (!current()) return;
            if (b64) {
              resumeAttachedIds.push(...targets.map(f => f.id));
              webViewRef.current?.injectJavaScript(
                buildResumeAttachScript(resumeAttachedIds, b64, profile.resumeFileName)
              );
            }
          }
        }
      } catch (err) {
        console.warn('[autofill] resume attach failed:', err?.message || err);
      }

      // Every id this run actually wrote to, not just the fast pass's. The old
      // Object.keys(fastMapping) both over-claimed (ids mapped to an empty key
      // that filled nothing) and under-claimed (everything the AI pass, the
      // dropdown-resolution pass and the correction replay filled), so
      // wasAutoFilled was wrong in both directions. BOTH mapping passes must
      // go through the usable-value filter — see collectFilledAfIds.
      const filledAfIds = collectFilledAfIds({
        fastMapping,
        aiMapping: safeAiMapping,
        profile,
        dropdownIds: [...dropdownFilledIds, ...resumeAttachedIds],
        correctionIds: [...Object.keys(correctionFills), ...rememberedIds],
      });
      webViewRef.current?.injectJavaScript(
        buildCorrectionListenerScript(filledAfIds)
      );

      if (!current()) return;

      const longs = scanned.filter(f => f.longform);
      if (longs.length > 0) {
        await doAiDraft(longs, epoch);
      } else {
        setPhase('filled');
      }
    } catch (err) {
      console.warn('[autofill] fill failed:', err?.message || err);
      if (current()) setPhase('detected');
    } finally {
      autofillInFlightRef.current = false;
      const queued = pendingAutofillRef.current;
      pendingAutofillRef.current = null;
      // Drained via a ref so the retry doesn't make doAutofill a dependency
      // of itself. Cleared before the retry runs, so a queued run cannot
      // re-queue itself into a loop.
      if (queued) {
        const ids = new Set(queued.map(f => f.id));
        doAutofillRef.current?.(fieldsRef.current.filter(f => ids.has(f.id)));
      }
    }
  }, [doAiDraft, fillPage]);

  useEffect(() => { doAutofillRef.current = doAutofill; }, [doAutofill]);

  async function prepareApplicationAnswers() {
    if (autofillInFlightRef.current) throw new Error('Wait for autofill to finish, then try again.');
    cancelAutofill();
    autofillInFlightRef.current = true;
    try {
      const epoch = autofillEpochRef.current;
      const pageUrl = urlRef.current;
      const unanswered = remainingQuestions(fieldsRef.current, fillOutcomes);
      const ids = unanswered.filter(f => DROPDOWN_WIDGET_NAMES.includes(f.widget) && !f.options?.length).map(f => f.id);
      const options = ids.length ? await harvestCoordinatorRef.current.startHarvest(
        gen => webViewRef.current?.injectJavaScript(buildComboboxHarvestScript(ids, gen)),
        2000 + ids.length * 1200,
      ) : {};
      if (epoch !== autofillEpochRef.current) throw new Error('The page changed. Close and reopen the questions.');
      return { epoch, url: pageUrl, fields: unanswered.map(f => ({ ...f, options: (options[f.id] || f.options || [])
        .filter(option => option.value && option.label && !/^(select one|please select|select|choose one)$/i.test(option.label.trim())) })) };
    } finally {
      autofillInFlightRef.current = false;
      const queued = pendingAutofillRef.current;
      pendingAutofillRef.current = null;
      if (queued) {
        const ids = new Set(queued.map(field => field.id));
        doAutofillRef.current?.(fieldsRef.current.filter(field => ids.has(field.id)));
      }
    }
  }

  async function fillApplicationAnswers(session, answers) {
    if (autofillInFlightRef.current) throw new Error('Wait for autofill to finish, then try again.');
    if (session.epoch !== autofillEpochRef.current || session.url !== urlRef.current) {
      throw new Error('The page changed. Close and reopen the questions.');
    }
    const currentFields = new Map(fieldsRef.current.map(field => [field.id, field]));
    if (session.fields.some(field => !currentFields.has(field.id) || fieldIdentity(field) !== fieldIdentity(currentFields.get(field.id)))) {
      throw new Error('The questions changed. Close and reopen the questions.');
    }
    autofillInFlightRef.current = true;
    try {
      const selections = {};
      for (const field of session.fields) {
        const value = answers[field.id];
        if (typeof value !== 'string' || !value.trim()) continue;
        if (DROPDOWN_WIDGET_NAMES.includes(field.widget) && !field.options.some(option => option.value === value)) continue;
        selections[field.id] = value.trim();
      }
      const outcomes = await fillPage(gen => buildDirectFillScript(selections, gen, true), Object.keys(selections).length, session.epoch);
      if (session.epoch !== autofillEpochRef.current) throw new Error('The page changed. Check your answers on the page.');
      mergeFieldCorrections(answersToRemember(session.fields, selections, outcomes, session.url));
      webViewRef.current?.injectJavaScript(buildCorrectionListenerScript(Object.keys(selections).filter(id => outcomes[id] === 'filled')));
      return session.fields.filter(f => outcomes[f.id] !== 'filled').map(f => f.id);
    } finally {
      autofillInFlightRef.current = false;
      const queued = pendingAutofillRef.current;
      pendingAutofillRef.current = null;
      if (queued) {
        const ids = new Set(queued.map(field => field.id));
        doAutofillRef.current?.(fieldsRef.current.filter(field => ids.has(field.id)));
      }
    }
  }

  const manualRescan = useCallback(() => {
    cancelAutofill();
    fieldsRef.current = [];
    multiStepActiveRef.current = false;
    setPhase('loading');
    setFields([]);
    setFillStats({ autoMatched: 0, aiMatched: 0, regexMatched: 0 });
    setFillOutcomes({});
    setMultiStepActive(false);
    setStepCount(1);
    // Clear ALL guards so the scanner re-runs from scratch and ATS detection
    // can re-fire (otherwise stale __AF_ATS_REPORTED__ entries silence repeats).
    lastAtsSrcRef.current = '';
    webViewRef.current?.injectJavaScript(
      'window.__AF_SCANNER_INSTALLED__ = false;' +
      'window.__AF_ATS_REPORTED__ = {};' +
      'window.__AF_ATS_PRIMED__ = false;' +
      'window.__AF_ATS_POLL_STARTED__ = false;' +
      'true;'
    );
    injectScanner();
  }, [injectScanner, cancelAutofill]);

  const handleSaveCorrections = useCallback(() => {
    mergeFieldCorrections(pendingCorrections);
    setPendingCorrections({});
  }, [pendingCorrections]);

  const onShouldStartLoadWithRequest = useCallback((request) => {
    const { url: reqUrl } = request;
    if (
      reqUrl.startsWith('tel:') ||
      reqUrl.startsWith('mailto:') ||
      reqUrl.startsWith('facetime:')
    ) {
      Linking.openURL(reqUrl).catch(() => {});
      return false;
    }
    if (
      Platform.OS === 'android' &&
      (reqUrl.startsWith('intent:') ||
        reqUrl.startsWith('market:') ||
        reqUrl.startsWith('android-app:'))
    ) {
      Linking.openURL(reqUrl).catch(() => {});
      return false;
    }

    // Intercept any in-flight navigation to a known career-site URL and
    // short-circuit to the Greenhouse embed URL. Catches the redirect chain
    //   boards.greenhouse.io/X/jobs/Y → 302 → stripe.com/jobs/search?gh_jid=Y
    //   → 301 → stripe.com/jobs/listing/.../Y
    // before the WebView has to render the wrapper page.
    const transformed = transformCareerUrl(reqUrl);
    if (transformed && transformed !== reqUrl && lastAtsSrcRef.current !== transformed) {
      lastAtsSrcRef.current = transformed;
      setPhase('ats-loading');
      setWebViewSource({ uri: transformed });
      return false;
    }

    return true;
  }, []);

  const onOpenWindow = useCallback((syntheticEvent) => {
    const targetUrl = syntheticEvent.nativeEvent.targetUrl;
    if (!targetUrl || targetUrl === 'about:blank') return;
    if (targetUrl.startsWith('tel:') || targetUrl.startsWith('mailto:')) {
      Linking.openURL(targetUrl).catch(() => {});
      return;
    }
    if (targetUrl.startsWith('http')) {
      webViewRef.current?.injectJavaScript(
        `window.location.href = ${JSON.stringify(targetUrl)}; true;`
      );
    }
  }, []);

  const onMessage = useCallback((event) => {
    try {
      const data = JSON.parse(event.nativeEvent.data);
      if (data.epoch !== undefined && data.epoch !== autofillEpochRef.current) return;

      if (data.type === 'FIELDS_SCANNED' || data.type === 'FIELDS_UPDATED') {
        const scanned = data.fields || [];
        const previous = fieldsRef.current;
        let added = selectChangedFields(previous, scanned);
        const byId = new Map(scanned.map(f => [f.id, f]));
        const replaced = previous.some(f => f.visible !== false && (
          !byId.has(f.id) || byId.get(f.id).visible === false ||
          fieldIdentity(f) !== fieldIdentity(byId.get(f.id))
        ));
        if (replaced) {
          cancelAutofill();
          setFillOutcomes({});
          // Cancellation also interrupted unchanged fields later in the batch.
          added = selectChangedFields([], scanned);
          if (!added.length) setPhase(scanned.length ? 'detected' : 'no-fields');
        }
        fieldsRef.current = scanned;
        setFields(scanned);
        if (multiStepActiveRef.current && added.length > 0) {
          if (replaced || previous.length === 0) setStepCount(n => n + 1);
          added.forEach(f => nextFieldsRef.current.set(f.id, f));
          clearTimeout(autoStepTimerRef.current);
          autoStepTimerRef.current = setTimeout(() => {
            const ids = new Set(nextFieldsRef.current.keys());
            nextFieldsRef.current.clear();
            doAutofillRef.current?.(fieldsRef.current.filter(f => ids.has(f.id)));
          }, 600);
        } else {
          setPhase(prev => ['loading', 'no-fields', 'ats-loading'].includes(prev)
            ? (scanned.length ? 'detected' : 'no-fields') : prev);
        }
      }

      if (data.type === 'ATS_IFRAME_DETECTED') {
        const atsSrc = data.src;
        // Navigate directly to the embed URL — it loads the full form standalone.
        // Do NOT transform to the listing page: that page re-embeds the same iframe
        // and Databricks forms include a validityToken that would be stripped.
        if (atsSrc && lastAtsSrcRef.current !== atsSrc) {
          lastAtsSrcRef.current = atsSrc;
          setPhase('ats-loading');
          // Belt-and-suspenders navigation:
          //   1. injectJavaScript window.location.replace — synchronous in the
          //      page context, works on every react-native-webview version,
          //      bypasses any same-source dedupe in React state.
          //   2. setWebViewSource — keeps React's notion of the URL in sync so
          //      `source` prop matches actual WebView URL after navigation.
          // Empirically (1) alone is reliable on Android; (2) alone has been
          // flaky when the WebView has already done internal navigations.
          webViewRef.current?.injectJavaScript(
            `window.location.replace(${JSON.stringify(atsSrc)}); true;`
          );
          setWebViewSource({ uri: atsSrc });
          // Greenhouse React SPA hydrates 1-4s after load. onLoadEnd injects the
          // scanner immediately (too early). Re-inject at 2s, 4s, 7s so we catch
          // fields that appear after React renders the form.
          [2000, 4000, 7000].forEach(delay => {
            setTimeout(() => {
              webViewRef.current?.injectJavaScript(
                'window.__AF_SCANNER_INSTALLED__ = false; true;'
              );
              injectScanner();
            }, delay);
          });
        }
      }

      if (data.type === 'FILL_COMPLETE' || data.type === 'AI_FILL_COMPLETE') {
        fillCoordinatorRef.current.deliver(data, data.generation);
      }

      if (data.type === 'FILL_COMPLETE') {
        const n = data.filled ?? 0;
        setFillOutcomes(prev => mergeFillOutcomes(prev, data.outcomes));
        setTracked(prev => {
          if (!prev && n > 0) {
            addHistoryEntry({
              url: urlRef.current,
              title: titleRef.current || getHostname(urlRef.current),
              status: 'submitted',
              filled: n,
            });
            return true;
          }
          return prev;
        });
        // Safety net: if FILL_COMPLETE fires while still in 'filling', advance to 'filling-ai'
        // (doAutofill controls the real filled transition after both passes complete)
        setTimeout(() => setPhase(prev => prev === 'filling' ? 'filling-ai' : prev), 200);
      }

      if (data.type === 'RESUME_ATTACHED') {
        setFillOutcomes(prev => mergeFillOutcomes(prev, data.outcomes));
      }

      if (data.type === 'AI_FILL_COMPLETE') {
        setFillOutcomes(prev => mergeFillOutcomes(prev, data.outcomes));
        setPhase(prev => prev === 'drafting' ? 'filled' : prev);
      }

      if (data.type === 'CF_CHALLENGE') {
        // Cloudflare interstitial detected. The spoofed desktop UA contradicts
        // the Android client hints the WebView sends, which makes Cloudflare
        // reject the clearance cookie and re-challenge in a loop. Drop to a
        // consistent mobile UA (once per session) and reload so the challenge
        // can actually complete.
        if (Platform.OS !== 'android' && !uaDowngradedRef.current) {
          uaDowngradedRef.current = true;
          setUserAgent(FALLBACK_MOBILE_UA);
          setTimeout(() => webViewRef.current?.reload(), 300);
        }
        return;
      }

      if (data.type === 'DIAG') {
        // Diagnostic info is logged only — surfaces in `adb logcat | grep AF`
        // for development; never shown in the UI.
        try {
          console.log('[AF DIAG]', data.stage, JSON.stringify({
            url: data.url,
            iframes: data.iframeCount,
            srcs: data.iframeSrcs,
            ghApp: data.hasGhApp,
            ghid: data.ghid,
            inputs: data.inputCount,
          }));
        } catch (e) {}
      }

      if (data.type === 'COMBOBOX_OPTIONS') {
        harvestCoordinatorRef.current.deliver(data.options, data.generation);
      }

      if (data.type === 'USER_INPUT_DETECTED') {
        const { afId, value, wasAutoFilled } = data;
        if (wasAutoFilled) return;
        setFields(currentFields => {
          const field = currentFields.find(f => f.id === afId);
          if (!field || isAcknowledgment(field) || field.type === 'password') return currentFields;
          const fp = answerKey(field, urlRef.current);
          if (!fp) return currentFields;
          setPendingCorrections(prev => ({ ...prev, [fp]: value }));
          return currentFields;
        });
      }
    } catch {}
  }, [cancelAutofill, injectScanner]);

  const host = getHostname(currentUrl);

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <StatusBar barStyle="light-content" backgroundColor="#1a1a1a" />
      <View style={styles.chrome}>
        <IconBtn
          name="arrow-left"
          onPress={() => {
            if (webViewCanGoBack) {
              webViewRef.current?.goBack();
            } else if (navigation.canGoBack()) {
              navigation.goBack();
            } else {
              navigation.replace('Main');
            }
          }}
          color="#fff"
          style={{ width: 32, height: 32 }}
          size={16}
        />
        <View style={styles.urlPill}>
          <Icon name="lock" size={11} color="#a3a3a3" />
          <Text style={styles.urlText} numberOfLines={1}>{host}</Text>
        </View>
        <IconBtn
          name="refresh"
          color="#fff"
          style={{ width: 32, height: 32 }}
          size={15}
          onPress={() => webViewRef.current?.reload()}
        />
      </View>

      <View
        style={{ flex: 1, position: 'relative' }}
        onLayout={({ nativeEvent: { layout } }) => {
          browserSize.current = layout;
          // Anchor to the visible WebView when rotation or the keyboard resizes it.
          fabPos.current = { x: 0, y: 0 };
          fabPan.setOffset({ x: 0, y: 0 });
          fabPan.setValue(fabPos.current);
        }}
      >
        <WebView
          ref={webViewRef}
          source={webViewSource}
          style={{ flex: 1, backgroundColor: '#fff' }}
          injectedJavaScriptBeforeContentLoaded={needsPreInject(currentUrl) ? PRE_INJECT_JS : undefined}
          onLoadStart={() => {
            cancelAutofill();
            fieldsRef.current = [];
            setLoading(true);
            setFields([]);
            setFillStats({ autoMatched: 0, aiMatched: 0, regexMatched: 0 });
            setFillOutcomes({});
            setPendingCorrections({});
            // Preserve 'ats-loading' so the user sees the "Opening application
            // form…" banner uninterrupted across the parent→embed navigation.
            setPhase(prev => prev === 'ats-loading' ? prev : 'loading');
          }}
          onLoadEnd={() => {
            setLoading(false);
            lastInjectedUrl.current = urlRef.current;
            injectScanner();
          }}
          onNavigationStateChange={state => {
            setCurrentUrl(state.url);
            setPageTitle(state.title || '');
            setWebViewCanGoBack(state.canGoBack);
            const prevUrl = urlRef.current;
            urlRef.current = state.url;
            titleRef.current = state.title || '';
            // Catch SPA route changes that don't trigger onLoadEnd
            if (state.url && state.url !== lastInjectedUrl.current) {
              cancelAutofill();
              fieldsRef.current = [];
              lastInjectedUrl.current = state.url;
              setPhase(prev => prev === 'ats-loading' ? prev : 'loading');
              setFields([]);
              setFillStats({ autoMatched: 0, aiMatched: 0, regexMatched: 0 });
              setFillOutcomes({});
              setPendingCorrections({});
              // Reset ATS loop guard when hostname changes so a new job page on the
              // same company's ATS gets a fresh transform attempt.
              try {
                const prevHost = new URL(prevUrl).hostname;
                const nextHost = new URL(state.url).hostname;
                if (prevHost !== nextHost) {
                  lastAtsSrcRef.current = '';
                  multiStepActiveRef.current = false;
                  setMultiStepActive(false);
                  setStepCount(1);
                              }
              } catch {}
              // Clear scanner guard + ATS report cache so detection re-fires on new page.
              webViewRef.current?.injectJavaScript(
                'window.__AF_SCANNER_INSTALLED__ = false; window.__AF_ATS_REPORTED__ = {}; true;'
              );
              setTimeout(() => {
                injectScanner();
              }, 1000);
            }
          }}
          onMessage={onMessage}
          onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
          onOpenWindow={onOpenWindow}
          userAgent={userAgent}
          sharedCookiesEnabled
          javaScriptEnabled
          domStorageEnabled
          thirdPartyCookiesEnabled
        />

        {loading && (
          <View style={styles.loadingOverlay}>
            <ActivityIndicator size="large" color={theme.colors.ink} />
          </View>
        )}

        {phase === 'ats-loading' && (
          <View style={styles.atsBanner}>
            <ActivityIndicator size="small" color={theme.colors.accentInk} />
            <Text style={styles.atsBannerText}>
              Opening application form…
            </Text>
          </View>
        )}




        {(phase === 'detected' || phase === 'filled' || phase === 'no-fields' || phase === 'filling-ai') && (
          <Animated.View
            {...panResponder.panHandlers}
            onLayout={({ nativeEvent: { layout } }) => { fabSize.current = layout; }}
            style={[
              styles.fab,
              {
                opacity: fabAnim,
                transform: [
                  { translateX: fabPan.x },
                  { translateY: Animated.add(fabPan.y,
                    fabAnim.interpolate({ inputRange: [0, 1], outputRange: [20, 0] })) },
                ],
              },
            ]}
          >
            <TouchableOpacity
              activeOpacity={0.85}
              style={styles.fabBtn}
              onPressIn={() => { isDragging.current = false; }}
              onPress={() => {
                if (isDragging.current) return;
                if (phase === 'no-fields') manualRescan();
                else if (phase !== 'filling-ai') setPhase('panel');
              }}
            >
              <View style={styles.fabDot}>
                <Icon
                  name={
                    phase === 'filled' ? 'check' :
                    phase === 'no-fields' ? 'refresh' :
                    'zap'
                  }
                  size={14}
                  color="#052e1f"
                  strokeWidth={phase === 'filled' ? 3 : 2.5}
                />
              </View>
              <Text style={styles.fabText} numberOfLines={1}>
                {phase === 'filling-ai'
                  ? `${filledCount} filled · AI matching…`
                  : phase === 'filled'
                    ? (multiStepActive && stepCount > 1
                        ? `Step ${stepCount} · ${filledCount} filled`
                        : (fillStats.autoMatched + fillStats.aiMatched) > 0
                            ? `AI Auto:${fillStats.autoMatched + fillStats.aiMatched} · Regex:${fillStats.regexMatched}`
                            : 'Filled')
                    : phase === 'no-fields'
                      ? 'No fields · tap to rescan'
                      : multiStepActive
                        ? `Step ${stepCount} · Autofill ready`
                        : 'Autofill ready'}
              </Text>
              {phase !== 'no-fields' && (
                <View style={styles.fabCount}>
                  <Text style={styles.fabCountText}>
                    {phase === 'filled' ? filledCount : fieldCount}
                  </Text>
                </View>
              )}
            </TouchableOpacity>
          </Animated.View>
        )}

        {(phase === 'panel' || phase === 'filling' || phase === 'drafting') && (
          <Animated.View
            pointerEvents="box-none"
            style={[
              styles.panelWrap,
              {
                opacity: panelAnim,
                transform: [{
                  translateY: panelAnim.interpolate({ inputRange: [0, 1], outputRange: [30, 0] }),
                }],
              },
            ]}
          >
            <View style={styles.panel}>
              {phase === 'panel' && (
                <>
                  <View style={styles.panelHead}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <View style={styles.panelMark}>
                        <Text style={styles.panelMarkText}>e</Text>
                      </View>
                      <View>
                        <Text style={styles.panelTitle}>Form detected</Text>
                        <Text style={styles.panelSub}>{host} · {fieldCount} fields</Text>
                      </View>
                    </View>
                    <IconBtn name="close" onPress={() => setPhase(filledCount > 0 ? 'filled' : 'detected')} />
                  </View>

                  <View style={styles.panelStats}>
                    <View style={styles.panelRow}>
                      <View style={styles.panelNum}><Text style={styles.panelNumText}>{fieldCount - longFormFields.length}</Text></View>
                      <Text style={styles.panelRowText}>Short fields</Text>
                      <Icon name="zap" size={13} color={theme.colors.accent} strokeWidth={2.5} />
                    </View>
                    {longFormFields.length > 0 && (
                      <View style={styles.panelRow}>
                        <View style={styles.panelNum}><Text style={styles.panelNumText}>{longFormFields.length}</Text></View>
                        <Text style={styles.panelRowText}>Long-form {longFormFields.length === 1 ? 'answer' : 'answers'}</Text>
                        <Icon name="sparkles" size={13} color={theme.colors.muted} />
                      </View>
                    )}
                  </View>

                  <TouchableOpacity
                    onPress={() => doAutofill(fields)}
                    activeOpacity={0.85}
                    style={styles.fillBtn}
                  >
                    <Icon name="sparkles" size={15} color={theme.colors.accent} strokeWidth={2.5} />
                    <Text style={styles.fillBtnText}>
                      Autofill {fieldCount} field{fieldCount === 1 ? '' : 's'}
                    </Text>
                  </TouchableOpacity>

                  <ApplicationAnswersSheet count={remainingQuestions(fields, fillOutcomes).length}
                    prepare={prepareApplicationAnswers} fill={fillApplicationAnswers} />

                  <View style={styles.panelFoot}>
                    <Icon name="zap" size={11} color={theme.colors.muted} />
                    <Text style={styles.panelFootText}>AI matching · Regex fallback · Local backend</Text>
                  </View>
                </>
              )}

              {phase === 'filling' && (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                  <View style={styles.scanIcon}>
                    <ActivityIndicator color={theme.colors.accentInk} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.panelTitle}>Matching fields…</Text>
                    <Text style={[styles.panelSub, { marginTop: 4 }]}>
                      AI + regex analyzing {fieldCount} fields
                    </Text>
                  </View>
                </View>
              )}

              {phase === 'drafting' && (
                <>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                    <View style={styles.scanIcon}>
                      <Icon name="sparkles" size={18} color={theme.colors.accentInk} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.panelTitle}>Drafting with AI…</Text>
                      <Text style={[styles.panelSub, { marginTop: 4, fontFamily: theme.font.mono }]}>
                        {draftProgress.current}/{draftProgress.total} answers written
                      </Text>
                    </View>
                  </View>
                  <View style={styles.progress}>
                    <View
                      style={[
                        styles.progressFill,
                        {
                          width: `${draftProgress.total === 0 ? 0 : (draftProgress.current / draftProgress.total) * 100}%`,
                        },
                      ]}
                    />
                  </View>
                </>
              )}
            </View>
          </Animated.View>
        )}

        {phase === 'filled' && Object.keys(pendingCorrections).length > 0 && (
          <View style={styles.memorySave}>
            <TouchableOpacity onPress={handleSaveCorrections} activeOpacity={0.8} style={styles.memorySaveBtn}>
              <Icon name="bookmark" size={12} color={theme.colors.accentInk} strokeWidth={2} />
              <Text style={styles.memorySaveText}>
                Save {Object.keys(pendingCorrections).length} answer{Object.keys(pendingCorrections).length > 1 ? 's' : ''} to memory
              </Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => setPendingCorrections({})} activeOpacity={0.7} style={styles.memorySaveDismiss}>
              <Icon name="close" size={11} color={theme.colors.muted} />
            </TouchableOpacity>
          </View>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#1a1a1a' },
  chrome: {
    height: 44,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#2a2a2a',
  },
  urlPill: {
    flex: 1,
    height: 30,
    paddingHorizontal: 12,
    borderRadius: 15,
    backgroundColor: 'rgba(255,255,255,0.1)',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  urlText: {
    flex: 1,
    color: '#d4d4d4',
    fontSize: 11,
    fontFamily: theme.font.mono,
  },

  loadingOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(255,255,255,0.9)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  fab: {
    position: 'absolute',
    right: 14,
    bottom: 14,
    width: 240,
    maxWidth: '90%',
  },
  fabBtn: {
    height: 46,
    paddingHorizontal: 14,
    paddingLeft: 10,
    borderRadius: 23,
    backgroundColor: theme.colors.ink,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    ...theme.shadow.lg,
  },
  fabDot: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: theme.colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fabText: {
    flexShrink: 1,
    color: '#fff',
    fontSize: 13,
    fontFamily: theme.font.sans,
    fontWeight: '600',
  },
  fabCount: {
    backgroundColor: theme.colors.accent,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 10,
  },
  fabCountText: {
    color: '#052e1f',
    fontSize: 11,
    fontFamily: theme.font.monoExtraBold,
    letterSpacing: -0.4,
  },
  panelWrap: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 14,
  },
  panel: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 20,
    padding: 14,
    ...theme.shadow.lg,
  },
  panelHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  panelMark: {
    width: 28,
    height: 28,
    borderRadius: 8,
    backgroundColor: theme.colors.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  panelMarkText: {
    color: '#fff',
    fontFamily: theme.font.monoExtraBold,
    fontSize: 14,
    letterSpacing: -1.2,
  },
  panelTitle: {
    fontSize: 14,
    fontFamily: theme.font.sans,
    fontWeight: '700',
    color: theme.colors.ink,
  },
  panelSub: {
    fontSize: 11,
    fontFamily: theme.font.sans,
    color: theme.colors.muted,
    marginTop: 2,
  },
  panelStats: { marginTop: 10, gap: 2 },
  panelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 7,
    paddingHorizontal: 2,
  },
  panelNum: {
    minWidth: 22,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: 5,
    backgroundColor: theme.colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  panelNumText: {
    color: theme.colors.accentInk,
    fontFamily: theme.font.monoExtraBold,
    fontSize: 10,
  },
  panelRowText: {
    flex: 1,
    fontSize: 12.5,
    fontFamily: theme.font.sans,
    color: theme.colors.ink2,
  },
  fillBtn: {
    marginTop: 12,
    height: 44,
    borderRadius: 12,
    backgroundColor: theme.colors.ink,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  fillBtnText: {
    color: '#fff',
    fontSize: 14,
    fontFamily: theme.font.sans,
    fontWeight: '600',
  },
  aiBtn: {
    marginTop: 8,
    height: 40,
    borderRadius: 12,
    backgroundColor: theme.colors.accentSoft,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  aiBtnText: {
    color: theme.colors.accentInk,
    fontSize: 13,
    fontFamily: theme.font.sans,
    fontWeight: '700',
  },
  panelFoot: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 4,
    marginTop: 10,
  },
  panelFootText: {
    fontSize: 11,
    fontFamily: theme.font.sans,
    color: theme.colors.muted,
  },
  scanIcon: {
    width: 38,
    height: 38,
    borderRadius: 10,
    backgroundColor: theme.colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  progress: {
    marginTop: 12,
    height: 6,
    borderRadius: 3,
    backgroundColor: theme.colors.surface2,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: theme.colors.accent,
    borderRadius: 3,
  },

  // Memory save chip
  memorySave: {
    position: 'absolute',
    bottom: 80,
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 14,
    paddingVertical: 8,
    paddingHorizontal: 12,
    gap: 8,
    ...theme.shadow.lg,
  },
  memorySaveBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  memorySaveText: {
    fontSize: 12,
    fontFamily: theme.font.sans,
    fontWeight: '600',
    color: theme.colors.accentInk,
  },
  memorySaveDismiss: {
    padding: 4,
  },

  atsBanner: {
    position: 'absolute',
    top: 12,
    left: 12,
    right: 12,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: theme.colors.accentSoft,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 14,
    gap: 10,
    ...theme.shadow.lg,
  },
  atsBannerText: {
    fontSize: 13,
    fontFamily: theme.font.sans,
    fontWeight: '600',
    color: theme.colors.accentInk,
  },

});

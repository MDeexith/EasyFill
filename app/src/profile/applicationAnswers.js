export function questionText(field) {
  return (field.question || field.label || field.ariaLabel || '').replace(/\s+/g, ' ').trim();
}

export function isAcknowledgment(field) {
  return /acknowledg|\bcertify\b|\battest(?:ation)?\b|consent|\bi agree\b|terms (and|&) conditions/i.test(questionText(field));
}

// Exact aliases only: broad keywords can confuse currencies, countries or skills.
const PERSONAL_QUESTIONS = [
  ['notice period', /^(?:(?:what is )?your )?notice period$/],
  ['years of experience', /^(?:(?:total|your) )?years (?:of )?(?:work )?experience$|^how many years of (?:work )?experience do you have$/],
  ['current job title', /^(?:your )?current (?:job |position )?title$/],
  ['current company', /^(?:your )?current (?:company|employer)$/],
  ['linkedin', /^(?:your )?linkedin(?: (?:profile|url|profile url))?$/],
  ['github', /^(?:your )?github(?: (?:profile|url|profile url))?$/],
  ['portfolio', /^(?:your )?portfolio(?: (?:website|url|link))?$/],
];

function normalizedQuestion(text) {
  const question = text.toLowerCase().replace(/[’]/g, "'")
    .replace(/\((?:required|optional)\)/g, '').replace(/[?*: .]+$/g, '').replace(/\s+/g, ' ').trim();
  return PERSONAL_QUESTIONS.find(([, pattern]) => pattern.test(question))?.[0] || question;
}

function needsSite(question) {
  if (PERSONAL_QUESTIONS.some(([label]) => label === question)) return false;
  return /\b(us|our|ours|this|these|here|company|employer|employee|employees|job|position|role|referral|referred|relative|related|applied)\b/.test(question);
}

function siteScope(url) {
  try {
    const site = new URL(url);
    return site.hostname + '/' + (site.searchParams.get('for') || site.pathname.split('/').filter(Boolean)[0] || '');
  } catch { return null; }
}

export function answerKey(field, url) {
  if (field.type === 'password' || isAcknowledgment(field)) return null;
  const question = normalizedQuestion(questionText(field));
  if (!question) return null;
  const scope = needsSite(question) ? siteScope(url) : '';
  return scope === null ? null : JSON.stringify(['answer-v2', scope, question]);
}

export function remainingQuestions(fields, outcomes = {}) {
  return fields.filter(f => f.visible !== false && !f.disabled && !f.hasValue &&
    ((f.hasValue === false && f.widget !== 'checkbox') || outcomes[f.id] !== 'filled') && f.type !== 'password' && questionText(f) &&
    ['text', 'textarea', 'contenteditable', 'select', 'button-dropdown', 'combobox-input', 'checkbox'].includes(f.widget));
}

export function savedAnswers(fields, url, memory) {
  const answers = {};
  const legacy = new Map();
  // Preserve old records so they remain visible and individually deletable.
  for (const [key, value] of Object.entries(memory)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    try {
      const [version, scope, label] = JSON.parse(key);
      if (version !== 'site-answer-v1' || typeof label !== 'string') continue;
      const question = normalizedQuestion(label);
      const portableKey = JSON.stringify(['answer-v2', needsSite(question) ? scope : '', question]);
      if (!legacy.has(portableKey)) legacy.set(portableKey, new Set());
      legacy.get(portableKey).add(value.trim());
    } catch {}
  }
  for (const field of remainingQuestions(fields)) {
    const key = answerKey(field, url);
    if (!key) continue;
    const previous = legacy.get(key);
    const value = memory[key] ?? (previous?.size === 1 ? [...previous][0] : undefined);
    if (typeof value === 'string' && value.trim()) answers[field.id] = value.trim();
  }
  return answers;
}

export function answersToRemember(fields, answers, outcomes, url) {
  const memory = {};
  for (const field of fields) {
    const value = answers[field.id];
    const key = answerKey(field, url);
    if (key && !isAcknowledgment(field) && outcomes[field.id] === 'filled' && typeof value === 'string' && value.trim()) {
      memory[key] = (field.options?.find(option => option.value === value)?.label || value).trim();
    }
  }
  return memory;
}

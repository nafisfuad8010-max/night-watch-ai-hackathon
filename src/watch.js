const MONEY_IN = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
const MONEY_OUT = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);
const EVENT_TYPES = new Set([
  'ANALYST_VERDICT', 'BENEFICIARY_ADD', 'BILL_PAY', 'CARD_TXN', 'DEVICE_CHANGE', 'LOGIN',
  'MFS_CASHOUT', 'PASSWORD_RESET', 'REMITTANCE_IN', 'RULES_UPDATE', 'SALARY_CREDIT',
  'SESSION_END', 'SESSION_START', 'SIM_SWAP', 'TRANSFER',
]);
const RAILS = new Set(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const ACK = { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] };

export class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

const error = (code, status = 400) => { throw new HttpError(status, code); };
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const clone = value => JSON.parse(JSON.stringify(value));

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function isString(value) { return typeof value === 'string' && value.length > 0; }
function isInt(value) { return Number.isSafeInteger(value); }
function get(object, path) { return path.split('.').reduce((v, key) => v !== null && v !== undefined && own(Object(v), key) ? v[key] : undefined, object); }
function isTimestamp(value) { return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/.test(value) && !Number.isNaN(Date.parse(value)); }
function millis(event) { return Date.parse(event.ts); }
function minutesBetween(earlier, later) { return Math.floor((millis(later) - millis(earlier)) / 60000); }
function inWindow(past, current, minutes) { const delta = millis(current) - millis(past); return delta >= 0 && delta <= minutes * 60000; }
function dhakaHour(event) { return Number(event.ts.slice(11, 13)); }
function dateDays(value) { return Math.floor(Date.parse(`${value}T00:00:00Z`) / 86400000); }
function moneyEvent(event) { return MONEY_IN.has(event.type) || MONEY_OUT.has(event.type); }
function response(decision, reason_codes, matched_rules, actions, balance_after, facts, explanation) {
  const body = { decision, reason_codes, matched_rules, actions };
  if (balance_after !== undefined) body.balance_after = balance_after;
  if (facts !== undefined) body.facts = facts;
  if (explanation !== undefined) body.explanation = explanation;
  return body;
}

export class NightWatch {
  constructor() { this.sessions = new Map(); }

  async decide(event) {
    validateEnvelope(event);
    const signature = stable(event);
    let session = this.sessions.get(event.session_id);
    if (!session) {
      if (event.type !== 'SESSION_START' || event.seq !== 1) error('UNKNOWN_SESSION');
      session = new Session(event.session_id);
      this.sessions.set(event.session_id, session);
    }
    return session.accept(event, signature);
  }
}

class Session {
  constructor(id) {
    this.id = id;
    this.next = 1;
    this.records = new Map();
    this.pending = new Map();
    this.history = [];
    this.accounts = new Map();
    this.ruleset = null;
    this.config = null;
    this.frozen = new Set();
    this.holds = new Map();
    this.confirmedFraud = new Set();
    this.beneficiaries = new Map();
    this.holdHours = new Map();
    this.closed = false;
    this.gapTimer = null;
  }

  async accept(event, signature) {
    const old = this.records.get(event.seq) || this.pending.get(event.seq);
    if (old) {
      if (old.signature !== signature) error('PAYLOAD_MISMATCH', 409);
      return old.promise ? old.promise : clone(old.outcome);
    }
    if (event.seq < this.next || this.closed) error('STALE_SEQ', 409);
    validateSpecific(event, this);
    const deferred = deferredPromise();
    this.pending.set(event.seq, { event, signature, promise: deferred.promise, resolve: deferred.resolve });
    this.drain();
    if (this.pending.has(event.seq)) this.armGap();
    return deferred.promise;
  }

  armGap() {
    if (this.gapTimer || !this.config || this.pending.size === 0) return;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      if (!this.pending.has(this.next) && this.pending.size) this.next = Math.min(...this.pending.keys());
      this.drain();
      this.armGap();
    }, this.config.gap_timeout_ms);
  }

  drain() {
    while (this.pending.has(this.next)) {
      const slot = this.pending.get(this.next);
      this.pending.delete(this.next);
      const outcome = this.process(slot.event);
      this.records.set(slot.event.seq, { signature: slot.signature, outcome });
      this.history.push(slot.event);
      this.next += 1;
      slot.resolve(clone(outcome));
    }
    // A fulfilled gap must not leave an old timeout keeping the service alive. If
    // another gap remains, start its timeout from the event that exposed it.
    if (this.gapTimer) { clearTimeout(this.gapTimer); this.gapTimer = null; }
    if (this.pending.size) this.armGap();
  }

  process(event) {
    if (event.type === 'SESSION_START') return this.start(event);
    if (event.type === 'RULES_UPDATE') return this.updateRules(event);
    if (event.type === 'ANALYST_VERDICT') return this.verdict(event);
    if (event.type === 'SESSION_END') { this.closed = true; return { status: 200, body: clone(ACK) }; }
    if (!moneyEvent(event)) {
      if (event.type === 'BENEFICIARY_ADD') this.addBeneficiary(event);
      return { status: 200, body: clone(ACK) };
    }
    return { status: 200, body: this.processMoney(event) };
  }

  start(event) {
    this.config = event.config;
    for (const account of event.config.accounts) this.accounts.set(account.account_id, { ...account, available: account.balance });
    const compiled = compileRuleset(event.config.rules);
    if (!compiled.ok) {
      const fallback = event.config.rules.default;
      if (isObject(fallback) && ['APPROVE', 'HOLD', 'DECLINE'].includes(fallback.decision) && typeof fallback.reason === 'string') {
        this.ruleset = { default: fallback, rules: [] };
      }
      return { status: 422, body: { error: 'COMPILATION_FAILED' } };
    }
    this.ruleset = compiled.ruleset;
    return { status: 200, body: clone(ACK) };
  }

  updateRules(event) {
    const compiled = compileRuleset(event.rules);
    if (!compiled.ok) return { status: 422, body: { error: 'COMPILATION_FAILED' } };
    this.ruleset = compiled.ruleset;
    return { status: 200, body: clone(ACK) };
  }

  addBeneficiary(event) {
    const customer = event.customer.id;
    if (!this.beneficiaries.has(customer)) this.beneficiaries.set(customer, new Map());
    this.beneficiaries.get(customer).set(event.beneficiary.account_id, event);
  }

  verdict(event) {
    const prior = this.records.get(event.ref_seq)?.event || this.history.find(e => e.seq === event.ref_seq);
    if (prior && prior.type === 'TRANSFER' && event.verdict === 'FRAUD') this.confirmedFraud.add(prior.counterparty.account_id);
    const hold = this.holds.get(event.ref_seq);
    if (hold && hold.open) {
      hold.open = false;
      if (event.verdict === 'FRAUD') hold.account.available += hold.amount;
      else if (hold.internalTarget) this.accounts.get(hold.internalTarget).available += hold.amount;
    }
    return { status: 200, body: clone(ACK) };
  }

  processMoney(event) {
    const account = this.accounts.get(event.account_id);
    if (MONEY_IN.has(event.type)) {
      account.available += event.amount;
      return response('APPROVE', ['NONE'], [], [], account.available, {}, explain('APPROVE', ['NONE'], {}, []));
    }
    if (this.frozen.has(event.account_id)) return response('DECLINE', ['ACCOUNT_FROZEN'], [], [], account.available, {}, explain('DECLINE', ['ACCOUNT_FROZEN'], {}, []));
    if (account.available < event.amount) return response('DECLINE', ['INSUFFICIENT_FUNDS'], [], [], account.available, {}, explain('DECLINE', ['INSUFFICIENT_FUNDS'], {}, []));

    const evaluated = evaluateRules(this.ruleset, event, this);
    let { decision, reasons, matched, freeze, facts } = evaluated;
    if (decision === 'HOLD') {
      const hourKey = `${event.ts.slice(0, 13)}`;
      if ((this.holdHours.get(hourKey) || 0) >= this.config.hold_capacity_per_hour) {
        decision = 'APPROVE'; reasons = ['HOLD_CAPACITY_EXCEEDED'];
      } else this.holdHours.set(hourKey, (this.holdHours.get(hourKey) || 0) + 1);
    }
    const actions = decision === 'DECLINE' && freeze ? [{ type: 'FREEZE', account_id: event.account_id }] : [];
    if (actions.length) this.frozen.add(event.account_id);
    if (decision === 'APPROVE' || decision === 'HOLD') {
      account.available -= event.amount;
      const internalTarget = event.type === 'TRANSFER' && event.rail === 'INTERNAL' ? event.counterparty.account_id : null;
      if (decision === 'APPROVE' && internalTarget) this.accounts.get(internalTarget).available += event.amount;
      if (decision === 'HOLD') this.holds.set(event.seq, { open: true, account, amount: event.amount, internalTarget });
    }
    return response(decision, reasons, matched, actions, account.available, facts, explain(decision, reasons, facts, matched));
  }
}

function deferredPromise() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function validateEnvelope(event) {
  if (!isObject(event)) error('MALFORMED_JSON');
  for (const key of ['session_id', 'seq', 'type', 'ts', 'received_at']) if (!own(event, key) || event[key] === null) error('MISSING_FIELD');
  if (!isString(event.session_id) || !isInt(event.seq) || event.seq < 1 || !isString(event.type) || !isTimestamp(event.ts) || !isTimestamp(event.received_at)) error('INVALID_FIELD');
  if (!EVENT_TYPES.has(event.type)) error('UNKNOWN_TYPE');
  if (Date.parse(event.received_at) < Date.parse(event.ts)) error('INVALID_FIELD');
}

function expect(event, keys) { for (const key of keys) if (!own(event, key) || event[key] === null) error('MISSING_FIELD'); }
function validateCustomer(customer) {
  if (!isObject(customer)) error('INVALID_FIELD');
  const keys = ['id', 'segment', 'age_band', 'account_age_days', 'last_active_days', 'avg_monthly_out', 'home_geo'];
  for (const key of keys) if (!own(customer, key) || customer[key] === null) error('MISSING_FIELD');
  if (!isString(customer.id) || !isString(customer.segment) || !isString(customer.age_band) || !isInt(customer.account_age_days) || customer.account_age_days < 0 || !isInt(customer.last_active_days) || customer.last_active_days < 0 || !isInt(customer.avg_monthly_out) || customer.avg_monthly_out < 0 || !isString(customer.home_geo)) error('INVALID_FIELD');
}
function validateSpecific(event, session) {
  if (event.type === 'SESSION_START') {
    expect(event, ['config']); if (!isObject(event.config)) error('INVALID_FIELD');
    const c = event.config; expect(c, ['night_start', 'night_end', 'hold_capacity_per_hour', 'gap_timeout_ms', 'accounts', 'rules']);
    if (!isTimestamp(c.night_start) || !isTimestamp(c.night_end) || !isInt(c.hold_capacity_per_hour) || c.hold_capacity_per_hour < 0 || !isInt(c.gap_timeout_ms) || c.gap_timeout_ms < 0 || !Array.isArray(c.accounts) || !isObject(c.rules)) error('INVALID_FIELD');
    for (const a of c.accounts) if (!isObject(a) || !isString(a.account_id) || !isString(a.customer_id) || !isInt(a.balance) || a.balance < 0) error('INVALID_FIELD');
    return;
  }
  if (!session.config) error('UNKNOWN_SESSION');
  if (event.type === 'RULES_UPDATE') { expect(event, ['rules']); if (!isObject(event.rules)) error('INVALID_FIELD'); return; }
  if (event.type === 'SESSION_END') return;
  if (event.type === 'ANALYST_VERDICT') { expect(event, ['ref_seq', 'verdict']); if (!isInt(event.ref_seq) || event.ref_seq < 1 || !['FRAUD', 'LEGIT'].includes(event.verdict)) error('INVALID_FIELD'); return; }
  expect(event, ['customer']); validateCustomer(event.customer);
  if (event.type === 'LOGIN') { expect(event, ['device_id', 'geo', 'success']); if (!isString(event.device_id) || !isString(event.geo) || typeof event.success !== 'boolean') error('INVALID_FIELD'); return; }
  if (event.type === 'SIM_SWAP') return;
  if (event.type === 'DEVICE_CHANGE') { expect(event, ['old_device_id', 'new_device_id']); if (!isString(event.old_device_id) || !isString(event.new_device_id)) error('INVALID_FIELD'); return; }
  if (event.type === 'PASSWORD_RESET') { expect(event, ['device_id', 'method']); if (!isString(event.device_id) || !isString(event.method)) error('INVALID_FIELD'); return; }
  if (event.type === 'BENEFICIARY_ADD') { expect(event, ['beneficiary']); validateParty(event.beneficiary); return; }
  expect(event, ['account_id', 'amount']);
  if (!isString(event.account_id) || !isInt(event.amount) || event.amount <= 0) error('INVALID_FIELD');
  if (!session.accounts.has(event.account_id)) error('UNKNOWN_ACCOUNT');
  if (event.type === 'TRANSFER') {
    expect(event, ['rail', 'device_id', 'geo', 'counterparty']); validateParty(event.counterparty);
    if (!RAILS.has(event.rail) || !isString(event.device_id) || !isString(event.geo) || !own(event.counterparty, 'first_seen') || !(event.counterparty.first_seen === null || /^\d{4}-\d{2}-\d{2}$/.test(event.counterparty.first_seen))) error('INVALID_FIELD');
    if (event.rail === 'INTERNAL' && !session.accounts.has(event.counterparty.account_id)) error('UNKNOWN_ACCOUNT');
  } else if (event.type === 'MFS_CASHOUT') { expect(event, ['agent_id', 'geo']); if (!isString(event.agent_id) || !isString(event.geo)) error('INVALID_FIELD'); }
  else if (event.type === 'CARD_TXN') { expect(event, ['card_id', 'merchant', 'entry_mode']); if (!isString(event.card_id) || !isObject(event.merchant) || !isString(event.merchant.id) || !isString(event.merchant.category) || !isString(event.merchant.country) || !['ONLINE', 'POS'].includes(event.entry_mode)) error('INVALID_FIELD'); }
  else if (event.type === 'BILL_PAY') { expect(event, ['biller_category']); if (!isString(event.biller_category)) error('INVALID_FIELD'); }
  else if (event.type === 'SALARY_CREDIT') { expect(event, ['source']); if (!isString(event.source)) error('INVALID_FIELD'); }
  else if (event.type === 'REMITTANCE_IN') { expect(event, ['source_country']); if (!isString(event.source_country)) error('INVALID_FIELD'); }
}
function validateParty(party) { if (!isObject(party) || !isString(party.account_id) || !isString(party.bank) || !isString(party.name)) error('INVALID_FIELD'); }

function compileRuleset(raw) {
  try {
    if (!isObject(raw) || !isObject(raw.default) || !['APPROVE', 'HOLD', 'DECLINE'].includes(raw.default.decision) || typeof raw.default.reason !== 'string' || !Array.isArray(raw.rules)) throw Error('shape');
    const rules = raw.rules.filter(rule => rule.enabled).map(compileRule);
    // UTF-8 byte order preserves Unicode code-point order, including non-BMP IDs.
    rules.sort((a, b) => a.priority - b.priority || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
    return { ok: true, ruleset: { default: raw.default, rules } };
  } catch { return { ok: false }; }
}

function compileRule(rule) {
  if (!isObject(rule) || !isString(rule.id) || !isInt(rule.priority) || typeof rule.enabled !== 'boolean' || !isString(rule.text)) throw Error('rule');
  // Keep quoted data out of the grammar and preserve its original case and spacing.
  const literals = [];
  const text = rule.text.replace(/"(?:\\.|[^"\\])*"/g, quoted => {
    const index = literals.push(JSON.parse(quoted)) - 1;
    return '\uE000' + index + '\uE001';
  });
  const lower = text.toLocaleLowerCase('en-US');
  const decision = /\bdecline(?: it)?\b/.test(lower) ? 'DECLINE' : /\bhold(?: it)?\b/.test(lower) ? 'HOLD' : /\bapprove(?: it)?\b/.test(lower) ? 'APPROVE' : null;
  const reason = Object.entries({ 'account takeover': 'ACCOUNT_TAKEOVER', 'mule activity': 'MULE_ACTIVITY', 'social engineering scam': 'SOCIAL_ENGINEERING_SCAM', 'card testing': 'CARD_TESTING', 'dormant reactivation': 'DORMANT_REACTIVATION', 'no fraud reason': 'NONE' }).find(([phrase]) => lower.includes(phrase))?.[1];
  if (!decision || !reason) throw Error('outcome');
  const start = conditionStart(lower);
  const decisionPosition = [...lower.matchAll(/\b(?:decline|hold|approve)(?: it)?\b/g)].map(match => match.index).sort((a, b) => a - b)[0];
  const end = decisionPosition < start ? (() => { const period = lower.indexOf('.', start); return period < 0 ? lower.length : period; })() : outcomeStart(lower, start);
  const conditionText = lower.slice(start, end).replace(/^\s*(if|when)\s+/, '').replace(/\bthen\s*$/,'').trim();
  const condition = parseCondition(conditionText, literals);
  return { id: rule.id, priority: rule.priority, enabled: rule.enabled, when: condition, then: { decision, reason, freeze: /freeze the account/.test(lower) }, stop: /don['’]t check any further rules/.test(lower) };
}

function conditionStart(lower) {
  const match = /\b(?:if|when)\s+/.exec(lower);
  if (match) return match.index;
  throw Error('condition start');
}
function outcomeStart(lower, start) {
  const candidates = [lower.indexOf(' then ', start + 1), ...[...lower.matchAll(/\b(?:decline|hold|approve)(?: it)?\b/g)].map(match => match.index).filter(n => n > start)].filter(n => n >= 0);
  if (!candidates.length) throw Error('outcome start');
  return Math.min(...candidates);
}

function parseCondition(text, literals) {
  // Recognize comparisons first, then parse the connectors between them.
  let source = text.replace(/^three things come together:\s*/, '');
  const atoms = [];
  function node(condition) {
    const id = '__ATOM_' + atoms.length + '__';
    atoms.push(condition);
    return id;
  }
  function atom(fact, op, value) { return node({ fact, op, value }); }
  source = source.replace(/\ball of an empty list of conditions are met,?\s*which is always true\b/g, () => node({ all: [] }));
  source = source.replace(/\b(?:any(?: one)?|at least one) of an empty list of conditions (?:is|are) met,?\s*which is (?:always false|never true)\b/g, () => node({ any: [] }));
  source = replaceSpokenComparisons(source, literals, atom);
  source = source.replace(/\b(?:the )?customer is aged 60 or more\b/g, () => atom('event.customer.age_band', 'eq', '60+'));
  source = source.replace(/\b(?:the customer is elderly|elderly customers)\b/g, () => atom('event.customer.segment', 'eq', 'ELDERLY'));
  source = source.replace(/\b(?:(?:the |this )?(?:transfer|payment|transaction) (?:is |was )?)?sent by (rtgs|npsb|beftn|internal)\b/g, (_, rail) => atom('event.rail', 'eq', rail.toUpperCase()));
  source = source.replace(/(?:the )?(?:customer['’]s|their) latest sim swap was (\d+) minutes ago or less/g, (_, n) => atom('f.mins_since_sim_swap', 'lte', +n));
  source = source.replace(/(?:the )?(?:customer['’]s|their) sim was swapped (\d+) minutes ago or less/g, (_, n) => atom('f.mins_since_sim_swap', 'lte', +n));
  source = source.replace(/(?:the customer )?has failed to log in (\d+) or more times in the (\d+) minutes before (?:this event|this one)/g, (_, n, w) => atom(`f.failed_logins_${w}m`, 'gte', +n));
  source = source.replace(/(?:(?:this|the) )?account (?:has )?already (?:made|sent) (?:at least )?(\d+)(?: or more)? outgoing payments? \((?:a )?transfers?, mfs cash-outs?, card payments? or bill payments?\) in the (\d+) minutes before (?:this one|this event)/g, (_, n, w) => atom(`f.out_count_${w}m`, 'gte', +n));
  source = source.replace(/it['’]s a transfer to a payee (?:they|this customer) (?:have|has) never paid before/g, () => atom('counterparty.is_new', 'eq', true));
  source = source.replace(/(?:the )?payee is new/g, () => atom('counterparty.is_new', 'eq', true));
  source = source.replace(/(?:the )?payee is confirmed (?:as )?fraud(?:ulent)?/g, () => atom('counterparty.confirmed_fraud', 'eq', true));
  source = source.replace(/(?:the )?event type is (?:a )?(transfer|mfs cash-out|card payment|bill payment|login|sim swap|password reset|device change|beneficiary add|salary credit|incoming remittance)/g, (_, v) => atom('event.type', 'eq', spokenEnum(v)));
  source = source.replace(/\b(?:the )?rail is (npsb|beftn|rtgs|internal)\b/g, (_, rail) => atom('event.rail', 'eq', rail.toUpperCase()));
  source = source.replace(/(?:the )?customer(?:['’]s)? segment is (student|salaried|business|elderly|expat family|general)/g, (_, v) => atom('event.customer.segment', 'eq', spokenEnum(v)));
  source = source.replace(/(?:the )?card entry mode is (online|pos)/g, (_, v) => atom('event.entry_mode', 'eq', v.toUpperCase()));
  source = source.replace(/(?:the )?transaction is (?:at )?home/g, () => atom('txn.geo_is_home', 'eq', true));
  source = source.replace(/(?:the )?transaction is not (?:at )?home/g, () => atom('txn.geo_is_home', 'eq', false));
  return booleanExpression(source, atoms);
}

const spokenFields = new Map(Object.entries({
  'rail': 'event.rail', 'transfer rail': 'event.rail', 'event type': 'event.type',
  'amount': 'event.amount', 'memo': 'event.memo', 'card entry mode': 'event.entry_mode',
  'customer segment': 'event.customer.segment', "customer's segment": 'event.customer.segment',
  'age band': 'event.customer.age_band', "customer's age band": 'event.customer.age_band',
  'merchant country': 'event.merchant.country', "merchant's country": 'event.merchant.country',
  'merchant category': 'event.merchant.category', "merchant's category": 'event.merchant.category',
  'biller category': 'event.biller_category', "payee's bank": 'event.counterparty.bank',
  "payee's name": 'event.counterparty.name', 'available balance': 'account.balance',
  'available account balance': 'account.balance', 'account balance': 'account.balance',
  'hour in dhaka': 'txn.hour', 'dhaka hour': 'txn.hour',
  'whether the payee is new': 'counterparty.is_new'
}));
const fieldPattern = '(?:the )?(' + [...spokenFields.keys()].sort((a, b) => b.length - a.length).join('|') + ')';
const quotedValue = '\\uE000\\d+\\uE001';
const numberValue = '-?\\d+(?: taka| minutes)?';
const enumValue = '(?:npsb|beftn|rtgs|internal|mfs cash-out|card payment|bill payment|transfer|login|sim swap|password reset|device change|beneficiary add|salary credit|incoming remittance|student|salaried|business|elderly|expat family|general|online|pos|fraud|legit)\\b';
const scalarPattern = '(?:(?:the string )?' + quotedValue + '|(?:the number )?' + numberValue + '|true\\b|false\\b|null\\b|' + enumValue + ')';
const listSeparator = '(?:\\s*,\\s*(?:(?:and|or)\\s+)?|\\s+(?:and|or)\\s+)';
const listValues = scalarPattern + '(?:' + listSeparator + scalarPattern + ')*';
const listPattern = '(?:\\[\\s*(?:' + listValues + ')?\\s*\\]|' + listValues + ')';
const membershipPattern = new RegExp('\\b' + fieldPattern + '\\s+is (one|none) of (?:these(?: values)?\\s*:\\s*|the following(?: values)?\\s*:\\s*)?(' + listPattern + ')', 'g');
const emptyListPattern = new RegExp('\\b' + fieldPattern + '\\s+is (one|none) of an empty list of values(?:,? which is (?:always true|always false|never true))?', 'g');
const containsPattern = new RegExp('\\b' + fieldPattern + '\\s+contains any of these,? ignoring case:\\s*(' + listPattern + ')', 'g');
const comparisonOps = new Map(Object.entries({
  'is not equal to': 'neq', 'is something other than': 'neq', 'is equal to': 'eq', 'equals': 'eq',
  'is at least': 'gte', 'is no less than': 'gte', 'is no more than': 'lte', 'is at most': 'lte',
  'is more than': 'gt', 'is less than': 'lt'
}));
const scalarComparison = new RegExp('\\b' + fieldPattern + '\\s+(' + [...comparisonOps.keys()].join('|') + ')\\s+(' + scalarPattern + ')', 'g');
const valueWithBoundary = new RegExp('\\b' + fieldPattern + '\\s+is (' + numberValue + ') or (more|less)\\b', 'g');
const quotedEquality = new RegExp('\\b' + fieldPattern + '\\s+is (' + quotedValue + ')', 'g');
const missingComparison = new RegExp('\\b' + fieldPattern + '\\s+is missing or null\\b', 'g');

function spokenValue(token, literals) {
  const quote = /\uE000(\d+)\uE001/.exec(token);
  if (quote) return literals[Number(quote[1])];
  if (token === 'true' || token === 'false') return token === 'true';
  if (token === 'null') return null;
  if (/^(?:the number )?-?\d/.test(token)) return Number(token.match(/-?\d+/)[0]);
  return spokenEnum(token);
}

function replaceSpokenComparisons(source, literals, atom) {
  function list(raw) {
    return [...raw.matchAll(new RegExp(scalarPattern, 'g'))].map(match => spokenValue(match[0], literals));
  }
  function membership(field, kind, values) {
    return atom(spokenFields.get(field), kind === 'one' ? 'in' : 'not_in', values);
  }
  return source.replace(/’/g, "'")
    .replace(emptyListPattern, (_, field, kind) => membership(field, kind, []))
    .replace(membershipPattern, (_, field, kind, values) => membership(field, kind, list(values)))
    .replace(containsPattern, (_, field, values) => atom(spokenFields.get(field), 'contains_any', list(values)))
    .replace(missingComparison, (_, field) => atom(spokenFields.get(field), 'is_missing', null))
    .replace(scalarComparison, (_, field, op, val) => atom(spokenFields.get(field), comparisonOps.get(op), spokenValue(val, literals)))
    .replace(valueWithBoundary, (_, field, val, bound) => atom(spokenFields.get(field), bound === 'more' ? 'gte' : 'lte', spokenValue(val, literals)))
    .replace(quotedEquality, (_, field, val) => atom(spokenFields.get(field), 'eq', spokenValue(val, literals)));
}

function booleanExpression(source, atoms) {
  const expression = source
    .replace(/\bon top of both of those\b/g, '')
    .replace(/\bit is not the case that\b/g, 'not')
    .replace(/\ball of (?:these|the following)(?: conditions)?\s*:?\s*/g, ' all ')
    .replace(/\bany (?:one )?of (?:these|the following)(?: conditions)?\s*:?\s*/g, ' any ')
    .replace(/[,\s.;:]+$/, '');
  // Retain unknown words so an incomplete translation cannot silently match.
  const tokens = expression.match(/__ATOM_\d+__|[(),;]|\S+?(?=[\s(),;]|$)/g) || [];
  let pos = 0;
  function take(token) {
    if (tokens[pos] !== token) return false;
    pos++;
    return true;
  }
  function join() {
    const comma = take(',') || take(';');
    if (take('and')) return 'and';
    if (take('or')) return 'or';
    return comma ? ',' : null;
  }
  function operand() {
    if (take('not')) return { not: operand() };
    if (take('(')) {
      const condition = expressionWithPrecedence(1);
      if (!take(')')) throw Error('unclosed condition');
      return condition;
    }
    const group = tokens[pos];
    if (['both', 'either', 'all', 'any'].includes(group)) {
      pos++;
      const isAll = group === 'both' || group === 'all';
      const required = isAll ? 'and' : 'or';
      const binary = group === 'both' || group === 'either';
      const children = [operand()];
      while (pos < tokens.length) {
        const before = pos;
        const operator = join();
        if (operator !== required && operator !== ',') { pos = before; break; }
        children.push(operand());
        if (binary) break;
      }
      if (binary && children.length !== 2) throw Error('incomplete condition group');
      return isAll ? { all: children } : { any: children };
    }
    const token = tokens[pos++];
    if (!/^__ATOM_\d+__$/.test(token)) throw Error('unrecognized condition');
    return atoms[Number(token.slice(7, -2))];
  }
  function expressionWithPrecedence(minimum) {
    let left = operand();
    while (pos < tokens.length) {
      const before = pos;
      const operator = join();
      const precedence = operator === 'or' ? 1 : 2;
      if (!operator || precedence < minimum) { pos = before; break; }
      const right = expressionWithPrecedence(precedence + 1);
      left = operator === 'or' ? { any: [left, right] } : { all: [left, right] };
    }
    return left;
  }
  const result = expressionWithPrecedence(1);
  if (pos !== tokens.length) throw Error('unexpected condition text');
  return result;
}
function spokenEnum(value) { return ({ 'mfs cash-out': 'MFS_CASHOUT', 'card payment': 'CARD_TXN', 'bill payment': 'BILL_PAY', login: 'LOGIN', 'sim swap': 'SIM_SWAP', 'password reset': 'PASSWORD_RESET', 'device change': 'DEVICE_CHANGE', 'beneficiary add': 'BENEFICIARY_ADD', transfer: 'TRANSFER', 'salary credit': 'SALARY_CREDIT', 'incoming remittance': 'REMITTANCE_IN', 'expat family': 'EXPAT_FAMILY' })[value] || value.toUpperCase(); }

function evaluateRules(ruleset, event, session) {
  if (!ruleset) return { decision: 'APPROVE', reasons: ['NONE'], matched: [], freeze: false, facts: {} };
  const enabled = ruleset.rules.filter(rule => rule.enabled);
  const factNames = [...new Set(enabled.flatMap(rule => factsIn(rule.when)))];
  const allFacts = Object.fromEntries(factNames.map(name => [name, factValue(name, event, session)]));
  const facts = Object.fromEntries(factNames.filter(name => !name.startsWith('event.')).map(name => [name, allFacts[name]]));
  let decision = ruleset.default.decision, reasons = [ruleset.default.reason], matched = [], freeze = false;
  for (const rule of enabled) {
    if (!matches(rule.when, allFacts)) continue;
    matched.push(rule.id); decision = rule.then.decision; reasons = [...reasons.filter(x => x !== ruleset.default.reason), rule.then.reason];
    if (matched.length === 1) reasons = [rule.then.reason];
    freeze ||= rule.then.decision === 'DECLINE' && rule.then.freeze;
    if (rule.stop) break;
  }
  return { decision, reasons, matched, freeze, facts };
}
function factsIn(condition) { if (condition.fact) return [condition.fact]; if (condition.not) return factsIn(condition.not); return (condition.all || condition.any || []).flatMap(factsIn); }
function matches(condition, facts) {
  if (condition.all) return condition.all.every(c => matches(c, facts));
  if (condition.any) return condition.any.some(c => matches(c, facts));
  if (condition.not) return !matches(condition.not, facts);
  const fact = facts[condition.fact];
  if (condition.op === 'is_missing') return fact === null;
  if (fact === null) return false;
  const value = condition.value;
  if (condition.op === 'eq') return typeof fact === typeof value && fact === value;
  if (condition.op === 'neq') return typeof fact === typeof value && fact !== value;
  if (condition.op === 'in') return Array.isArray(value) && value.some(v => typeof fact === typeof v && fact === v);
  if (condition.op === 'not_in') return Array.isArray(value) && !value.includes(fact);
  if (condition.op === 'contains_any') return typeof fact === 'string' && Array.isArray(value) && value.some(v => fact.normalize('NFC').toLocaleLowerCase().includes(String(v).normalize('NFC').toLocaleLowerCase()));
  if (typeof fact !== 'number' || typeof value !== 'number') return false;
  return ({ gt: fact > value, gte: fact >= value, lt: fact < value, lte: fact <= value })[condition.op] || false;
}

function factValue(name, event, session) {
  if (name.startsWith('event.')) { const value = get(event, name.slice(6)); return value === undefined || value === null ? null : value; }
  const h = session.history;
  const earlier = predicate => h.filter(e => predicate(e) && millis(e) <= millis(event));
  const windowed = (types, key, value, minutes) => earlier(e => types.includes(e.type) && get(e, key) === value && inWindow(e, event, minutes));
  const account = session.accounts.get(event.account_id);
  if (name === 'account.balance') return MONEY_OUT.has(event.type) ? account?.available ?? null : null;
  if (name === 'txn.hour') return MONEY_OUT.has(event.type) ? dhakaHour(event) : null;
  if (name === 'txn.geo_is_home') return MONEY_OUT.has(event.type) && own(event, 'geo') ? event.geo === event.customer.home_geo : null;
  if (name === 'txn.amount_pct_of_monthly_avg') return MONEY_OUT.has(event.type) ? Math.floor(event.amount * 100 / Math.max(1, event.customer.avg_monthly_out)) : null;
  if (name === 'counterparty.is_new') return event.type === 'TRANSFER' ? event.counterparty.first_seen === null : null;
  if (name === 'counterparty.first_seen_days') return event.type === 'TRANSFER' && event.counterparty.first_seen ? dateDays(event.ts.slice(0, 10)) - dateDays(event.counterparty.first_seen) : null;
  if (name === 'counterparty.confirmed_fraud') return event.type === 'TRANSFER' ? session.confirmedFraud.has(event.counterparty.account_id) : null;
  if (name === 'counterparty.mins_since_beneficiary_add') { const e = session.beneficiaries.get(event.customer.id)?.get(event.counterparty?.account_id); return event.type === 'TRANSFER' && e ? minutesBetween(e, event) : null; }
  const m = name.match(/^f\.failed_logins_(20|30|45|60)m$/); if (m) return countEarlier(event, h, ['LOGIN'], 'customer.id', event.customer.id, +m[1], e => e.success === false);
  const out = name.match(/^f\.out_count_(10|15|20|25|30)m$/); if (out) return countEarlier(event, h, [...MONEY_OUT], 'account_id', event.account_id, +out[1]);
  const sum = name.match(/^f\.out_sum_(15|30|60|90)m$/); if (sum) return sumEarlier(event, h, [...MONEY_OUT], 'account_id', event.account_id, +sum[1]);
  const direct = featureImplementations(name, event, session, h, earlier, windowed);
  return direct === undefined ? null : direct;
}

function countEarlier(event, history, types, key, value, minutes, extra = () => true) { return history.filter(e => types.includes(e.type) && get(e, key) === value && inWindow(e, event, minutes) && extra(e)).length; }
function sumEarlier(event, history, types, key, value, minutes, extra = () => true) { return history.filter(e => types.includes(e.type) && get(e, key) === value && inWindow(e, event, minutes) && extra(e)).reduce((sum, e) => sum + (e.amount || 0), 0); }
function lastEarlier(event, history, types, key, value, predicate = () => true) { return history.filter(e => types.includes(e.type) && get(e, key) === value && millis(e) <= millis(event) && predicate(e)).at(-1); }
function maxEarlier(event, history, types, key, value, minutes) { const vals = history.filter(e => types.includes(e.type) && get(e, key) === value && inWindow(e, event, minutes)).map(e => e.amount); return vals.length ? Math.max(...vals) : null; }

function featureImplementations(name, event, s, h) {
  const earlier = (types, key, value, minutes, extra = () => true) => h.filter(e => types.includes(e.type) && get(e, key) === value && inWindow(e, event, minutes) && extra(e));
  const count = (types, key, value, minutes, extra) => earlier(types, key, value, minutes, extra).length;
  if (name === 'f.agents_90m') { const arr = earlier(['MFS_CASHOUT'], 'account_id', event.account_id, 90); if (event.type === 'MFS_CASHOUT') arr.push(event); return new Set(arr.map(e => e.agent_id)).size; }
  if (name === 'f.bills_20m') return count(['BILL_PAY'], 'account_id', event.account_id, 20);
  if (name === 'f.card_30m') return count(['CARD_TXN'], 'card_id', event.card_id, 30);
  if (name === 'f.card_cnt_5m') return count(['CARD_TXN'], 'card_id', event.card_id, 5);
  if (name === 'f.card_count_10m') return count(['CARD_TXN'], 'card_id', event.card_id, 10);
  if (name === 'f.card_txn_15m') return count(['CARD_TXN'], 'card_id', event.card_id, 15);
  if (name === 'f.card_max_30m') return maxEarlier(event, h, ['CARD_TXN'], 'card_id', event.card_id, 30);
  if (name === 'f.card_max_120m') { const arr = earlier(['CARD_TXN'], 'card_id', event.card_id, 120); if (event.type === 'CARD_TXN') arr.push(event); return arr.length ? Math.max(...arr.map(e => e.amount)) : null; }
  if (name === 'f.cash_count_60m') return count(['MFS_CASHOUT'], 'customer.id', event.customer.id, 60);
  if (name === 'f.cashouts_10m') return count(['MFS_CASHOUT'], 'account_id', event.account_id, 10);
  if (name === 'f.cash_max_45m') return maxEarlier(event, h, ['MFS_CASHOUT'], 'account_id', event.account_id, 45);
  if (name === 'f.cp_senders_30m') { const arr = earlier(['TRANSFER'], 'counterparty.account_id', event.counterparty?.account_id, 30); if (event.type === 'TRANSFER') arr.push(event); return new Set(arr.map(e => e.account_id)).size; }
  if (name === 'f.cust_amt_60m') return earlier(['TRANSFER', 'LOGIN'], 'customer.id', event.customer.id, 60).reduce((total, e) => total + (e.amount || 0), 0);
  if (name === 'f.dev_big_60m') return count(['TRANSFER', 'MFS_CASHOUT'], 'device_id', event.device_id, 60, e => e.amount >= 10000);
  if (name === 'f.dev_fail_30m') return count(['LOGIN'], 'device_id', event.device_id, 30, e => e.success === false);
  if (name === 'f.dev_people_60m') return new Set(earlier(['LOGIN', 'TRANSFER'], 'device_id', event.device_id, 60).map(e => e.customer.id)).size;
  if (name === 'f.devices_60m') return new Set(earlier(['LOGIN'], 'customer.id', event.customer.id, 60).map(e => e.device_id)).size;
  if (name === 'f.failed_25m') return count(['LOGIN'], 'customer.id', event.customer.id, 25, e => e.success === false);
  if (name === 'f.last_memo') return lastEarlier(event, h, ['TRANSFER'], 'account_id', event.account_id)?.memo ?? null;
  if (name === 'f.last_out_memo') return lastEarlier(event, h, ['TRANSFER', 'MFS_CASHOUT'], 'account_id', event.account_id)?.memo ?? null;
  if (name === 'f.last_reset_method') return lastEarlier(event, h, ['PASSWORD_RESET'], 'customer.id', event.customer.id)?.method ?? null;
  if (name === 'f.new_device') return lastEarlier(event, h, ['DEVICE_CHANGE'], 'customer.id', event.customer.id)?.new_device_id ?? null;
  const since = {
    'f.mins_since_device_change': ['DEVICE_CHANGE', 'customer.id', event.customer.id], 'f.mins_since_fail': ['LOGIN', 'customer.id', event.customer.id, e => e.success === false],
    'f.mins_since_login': ['LOGIN', 'customer.id', event.customer.id, e => e.success === true], 'f.mins_since_out': [['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'], 'account_id', event.account_id],
    'f.mins_since_reset': ['PASSWORD_RESET', 'customer.id', event.customer.id], 'f.mins_since_sim_swap': ['SIM_SWAP', 'customer.id', event.customer.id],
  }[name];
  if (since) { const e = lastEarlier(event, h, Array.isArray(since[0]) ? since[0] : [since[0]], since[1], since[2], since[3]); return e ? minutesBetween(e, event) : null; }
  if (name === 'f.out_cnt_60m') return count([...MONEY_OUT], 'account_id', event.account_id, 60);
  if (name === 'f.out_new_sum_90m') return earlier(['TRANSFER'], 'account_id', event.account_id, 90, e => e.counterparty.first_seen === null).reduce((t, e) => t + e.amount, 0);
  if (name === 'f.out_sum_30m_inc') { const arr = earlier([...MONEY_OUT], 'account_id', event.account_id, 30); if (MONEY_OUT.has(event.type)) arr.push(event); return arr.reduce((t, e) => t + e.amount, 0); }
  if (name === 'f.payers_60m') return new Set(earlier(['TRANSFER'], 'counterparty.account_id', event.counterparty?.account_id, 60).map(e => e.account_id)).size;
  if (name === 'f.senders_15m') { const arr = earlier(['TRANSFER'], 'counterparty.account_id', event.counterparty?.account_id, 15); if (event.type === 'TRANSFER') arr.push(event); return new Set(arr.map(e => e.account_id)).size; }
  if (name === 'f.senders_to_cp_60m') { const arr = earlier(['TRANSFER'], 'counterparty.account_id', event.counterparty?.account_id, 60); if (event.type === 'TRANSFER') arr.push(event); return new Set(arr.map(e => e.account_id)).size; }
  if (name === 'f.small_card_10m') return count(['CARD_TXN'], 'card_id', event.card_id, 10, e => e.amount <= 100);
  if (name === 'f.tr_max_60m') return maxEarlier(event, h, ['TRANSFER'], 'account_id', event.account_id, 60);
  return undefined;
}

function explain(decision, reasons, facts, matched) {
  const factText = Object.entries(facts).map(([k, v]) => `${k}=${v === null ? 'null' : v}`).join(', ');
  return `${decision}${matched.length ? ` by ${matched.join(', ')}` : ''} (${reasons.join(', ')}); facts: ${factText}.`;
}

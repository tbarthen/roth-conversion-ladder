/* ============================================================
   ROTH CONVERSION LADDER — TAX ENGINE
   Pure calculation code shared by the browser app (index.html),
   the Node sync script (scripts/sync-rates.js) and the unit tests
   (tests/*.test.js). No DOM, no globals besides the export.

   Every tax figure comes from a rates document (data/rates.json,
   schema v2). Call compileTaxData(rates) once and pass the result
   ("td") to the calculation functions.
   ============================================================ */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TaxEngine = api;
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

const FILING_STATUSES = ['single', 'marriedFilingJointly', 'marriedFilingSeparately'];
const RATES_SCHEMA_VERSION = 2;
const REQUIRED_ITEMS = [
  'federalBrackets', 'standardDeduction', 'additionalStandardDeduction65',
  'seniorBonusDeduction', 'capitalGainsBrackets', 'niit',
  'socialSecurityTaxation', 'socialSecurityClaiming', 'socialSecuritySurvivor', 'medicareIrmaa',
  'rmd', 'penalties', 'stateIncomeTax'
];
const TARGET_BRACKETS = [0.10, 0.12, 0.22, 0.24, 0.32, 0.35];
/* What the optimizer ranks conversion plans by. 'spendable' (the default):
   the most after-tax spendable wealth at the end of the plan, never at the
   cost of running out of money. 'heirs': the largest after-tax estate at
   the end (traditional balances counted after the heirs' tax rate). */
const GOALS = ['spendable', 'heirs'];
/* Differences smaller than this (dollars) are ties. */
const TIE_TOLERANCE = 1;
/* Spendable wealth values the traditional balance (and the taxable account's
   unrealized gains) net of the tax the owner would pay drawing them down in
   equal parts over this many years, on top of their other income. */
const DRAWDOWN_YEARS = 10;
/* State data has single and joint figures; other filers use the single ones. */
const STATE_FILING_STATUSES = ['single', 'marriedFilingJointly'];
/* Per-state amounts from the Tax Foundation table, with sanity limits. */
const STATE_ALLOWANCES = [['standardDeduction', 1e6], ['personalExemption', 1e6], ['personalCredit', 1e4]];
const STALE_AFTER_DAYS = 45;
const MIN_CONVERSION = 1000;
const IRMAA_CUSHION = 1000;

/* ============================================================
   SMALL HELPERS
   ============================================================ */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && isFinite(v);
const isInt = (v) => Number.isInteger(v);
const isDateStr = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + 'T00:00:00Z'));

/** Grow (or shrink) an amount by `rate` per year between two years. */
function indexAmount(amount, fromYear, toYear, rate) {
  if (amount === Infinity || amount === null) return Infinity;
  return amount * Math.pow(1 + (rate || 0), toYear - fromYear);
}

/* ============================================================
   RATES DOCUMENT: VALIDATION
   Returns an array of human-readable problems (empty = valid).
   ============================================================ */
const UNSAFE_STRING = /[<>`\u0000-\u001f]/;

function checkStrings(value, path, err) {
  if (typeof value === 'string') {
    if (UNSAFE_STRING.test(value)) err(`${path}: contains unsafe characters`);
    if (value.length > 300) err(`${path}: string too long`);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => checkStrings(v, `${path}[${i}]`, err));
  } else if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_STRING.test(k) || k === '__proto__' || k === 'constructor' || k === 'prototype') err(`${path}: unsafe key ${JSON.stringify(k)}`);
      checkStrings(v, `${path}.${k}`, err);
    }
  }
}

function validateBracketTable(value, err, { allowZeroRate = false } = {}) {
  if (!isObj(value)) return err('must be an object keyed by filing status');
  for (const fs of FILING_STATUSES) {
    const rows = value[fs];
    if (!Array.isArray(rows) || rows.length < 2) { err(`${fs}: needs at least 2 brackets`); continue; }
    let prevRate = -1, prevUpper = 0;
    rows.forEach((row, i) => {
      const last = i === rows.length - 1;
      if (!Array.isArray(row) || row.length !== 2) return err(`${fs}[${i}]: must be [rate, upperBound]`);
      const [rate, upper] = row;
      if (!isNum(rate) || rate < 0 || rate >= 1 || (!allowZeroRate && rate === 0)) err(`${fs}[${i}]: rate ${rate} out of range`);
      if (isNum(rate) && rate <= prevRate) err(`${fs}[${i}]: rates must be ascending`);
      if (last) {
        if (upper !== null) err(`${fs}: last bracket upper bound must be null (no limit)`);
      } else if (!isNum(upper) || upper <= prevUpper) {
        err(`${fs}[${i}]: upper bound ${upper} must be a number above ${prevUpper} (brackets ascending)`);
      }
      if (isNum(rate)) prevRate = rate;
      if (isNum(upper)) prevUpper = upper;
    });
  }
}

function validatePositive(obj, keys, err, max = 1e7) {
  if (!isObj(obj)) return err('must be an object');
  for (const k of keys) {
    if (!isNum(obj[k]) || obj[k] <= 0 || obj[k] > max) err(`${k}: ${obj[k]} must be a positive number`);
  }
}

/** A full-retirement-age table: rows of { bornThrough, years, months }, ascending, ending with bornThrough null. */
function validateFraTable(fra, err) {
  if (!Array.isArray(fra) || fra.length < 2) return err('fullRetirementAge table missing');
  let prev = -Infinity;
  fra.forEach((row, i) => {
    const last = i === fra.length - 1;
    if (!isObj(row) || !isInt(row.years) || !isInt(row.months) || row.months < 0 || row.months > 11) err(`fullRetirementAge[${i}] invalid`);
    if (last ? row.bornThrough !== null : (!isInt(row.bornThrough) || row.bornThrough <= prev)) err(`fullRetirementAge[${i}].bornThrough must ascend and end with null`);
    if (isInt(row.bornThrough)) prev = row.bornThrough;
  });
}

const ITEM_VALIDATORS = {
  federalBrackets: (v, err) => validateBracketTable(v, err),
  capitalGainsBrackets: (v, err) => validateBracketTable(v, err, { allowZeroRate: true }),
  standardDeduction: (v, err) => validatePositive(v, FILING_STATUSES, err, 1e6),
  additionalStandardDeduction65: (v, err) => validatePositive(v, ['unmarried', 'married'], err, 1e5),
  seniorBonusDeduction: (v, err) => {
    if (!isObj(v)) return err('must be an object');
    validatePositive(v, ['amountPerPerson', 'phaseoutRate'], err, 1e6);
    if (isNum(v.phaseoutRate) && v.phaseoutRate >= 1) err('phaseoutRate must be < 1');
    validatePositive(v.phaseoutStart, ['single', 'marriedFilingJointly'], (m) => err(`phaseoutStart.${m}`), 1e7);
    if (!isInt(v.firstYear) || !isInt(v.lastYear) || v.firstYear > v.lastYear) err('firstYear/lastYear invalid');
  },
  niit: (v, err) => {
    if (!isObj(v)) return err('must be an object');
    if (!isNum(v.rate) || v.rate <= 0 || v.rate >= 0.2) err('rate out of range');
    validatePositive(v.thresholds, FILING_STATUSES, (m) => err(`thresholds.${m}`));
  },
  socialSecurityTaxation: (v, err) => {
    if (!isObj(v)) return err('must be an object');
    for (const fs of FILING_STATUSES) {
      const t = v[fs];
      if (!isObj(t) || !isNum(t.baseAmount) || !isNum(t.additionalAmount) || t.baseAmount < 0 || t.additionalAmount < t.baseAmount) {
        err(`${fs}: needs 0 <= baseAmount <= additionalAmount`);
      }
    }
    for (const k of ['tier1Rate', 'tier2Rate']) if (!isNum(v[k]) || v[k] <= 0 || v[k] > 1) err(`${k} out of range`);
  },
  socialSecurityClaiming: (v, err) => {
    if (!isObj(v)) return err('must be an object');
    validateFraTable(v.fullRetirementAge, err);
    for (const k of ['earlyReductionFirst36Months', 'earlyReductionPerYearBeyond36', 'delayedCreditPerYear',
      'spousalShare', 'spousalReductionFirst36Months', 'spousalReductionPerYearBeyond36']) {
      if (!isNum(v[k]) || v[k] <= 0 || v[k] >= 1) err(`${k} out of range`);
    }
    if (!isInt(v.earliestClaimAge) || !isInt(v.maxCreditAge) || v.earliestClaimAge >= v.maxCreditAge) err('claim ages invalid');
  },
  socialSecuritySurvivor: (v, err) => {
    if (!isObj(v)) return err('must be an object');
    validateFraTable(v.fullRetirementAge, err);
    if (!isInt(v.earliestClaimAge) || v.earliestClaimAge < 50 || v.earliestClaimAge > 65) err('earliestClaimAge out of range');
    if (!isNum(v.maxReduction) || v.maxReduction <= 0 || v.maxReduction >= 1) err('maxReduction out of range');
    if (!isNum(v.earlyClaimerFloor) || v.earlyClaimerFloor <= 0 || v.earlyClaimerFloor > 1) err('earlyClaimerFloor out of range');
    if (!isInt(v.remarriageCutoffAge) || v.remarriageCutoffAge < 50 || v.remarriageCutoffAge > 70) err('remarriageCutoffAge out of range');
  },
  medicareIrmaa: (v, err) => {
    if (!isObj(v)) return err('must be an object');
    if (!isNum(v.partBStandardPremium) || v.partBStandardPremium <= 0 || v.partBStandardPremium > 2000) err('partBStandardPremium invalid');
    if (!isInt(v.lookbackYears) || v.lookbackYears < 1 || v.lookbackYears > 3) err('lookbackYears invalid');
    if (!isObj(v.tiers)) return err('tiers missing');
    for (const fs of FILING_STATUSES) {
      const tiers = v.tiers[fs];
      if (!Array.isArray(tiers) || tiers.length < 1) { err(`tiers.${fs} missing`); continue; }
      let prev = { magiOver: 0, partBTotal: v.partBStandardPremium, partD: -1 };
      tiers.forEach((t, i) => {
        if (!isObj(t) || !isNum(t.magiOver) || !isNum(t.partBTotal) || !isNum(t.partD)) return err(`tiers.${fs}[${i}] invalid`);
        if (t.magiOver <= prev.magiOver) err(`tiers.${fs}[${i}]: MAGI thresholds must be ascending`);
        if (t.partBTotal <= prev.partBTotal) err(`tiers.${fs}[${i}]: Part B premiums must be ascending and above the standard premium`);
        if (t.partD <= prev.partD) err(`tiers.${fs}[${i}]: Part D amounts must be ascending`);
        prev = t;
      });
    }
  },
  rmd: (v, err) => {
    if (!isObj(v)) return err('must be an object');
    const sa = v.startAgeByBirthYear;
    if (!Array.isArray(sa) || sa.length < 1) err('startAgeByBirthYear missing');
    else {
      let prev = -Infinity;
      sa.forEach((row, i) => {
        const last = i === sa.length - 1;
        if (!isObj(row) || !isInt(row.age) || row.age < 70 || row.age > 80) err(`startAgeByBirthYear[${i}].age invalid`);
        if (last ? row.bornThrough !== null : (!isInt(row.bornThrough) || row.bornThrough <= prev)) err(`startAgeByBirthYear[${i}].bornThrough must ascend and end with null`);
        if (isInt(row.bornThrough)) prev = row.bornThrough;
      });
    }
    const ult = v.uniformLifetimeTable;
    if (!isObj(ult)) err('uniformLifetimeTable missing');
    else {
      let prev = Infinity;
      for (let age = 72; age <= 120; age++) {
        const d = ult[String(age)];
        if (!isNum(d) || d <= 0) { err(`uniformLifetimeTable.${age} missing`); continue; }
        if (d > prev) err(`uniformLifetimeTable.${age}: divisors must not increase with age`);
        prev = d;
      }
    }
    const jlt = v.jointLifeTable;
    if (jlt !== null && jlt !== undefined) {
      if (!isObj(jlt) || !isInt(jlt.minBeneficiaryAge) || !isObj(jlt.rows)) err('jointLifeTable invalid');
      else {
        for (const [owner, row] of Object.entries(jlt.rows)) {
          if (!/^\d+$/.test(owner) || !Array.isArray(row) || row.length === 0) { err(`jointLifeTable.rows.${owner} invalid`); continue; }
          let prev = Infinity;
          row.forEach((d, i) => {
            if (!isNum(d) || d <= 0) err(`jointLifeTable.rows.${owner}[${i}] invalid`);
            else if (d > prev) err(`jointLifeTable.rows.${owner}: divisors must not increase with beneficiary age`);
            else prev = d;
          });
        }
      }
    }
  },
  penalties: (v, err) => {
    if (!isObj(v)) return err('must be an object');
    for (const k of ['earlyDistributionRate', 'hsaNonMedicalRate']) if (!isNum(v[k]) || v[k] <= 0 || v[k] >= 1) err(`${k} out of range`);
    for (const k of ['earlyDistributionAge', 'hsaPenaltyFreeAge']) if (!isNum(v[k]) || v[k] < 50 || v[k] > 75) err(`${k} out of range`);
    if (!isInt(v.rothConversionSeasoningYears) || v.rothConversionSeasoningYears < 1) err('rothConversionSeasoningYears invalid');
  },
  stateIncomeTax: (v, err) => {
    if (!isObj(v) || !Array.isArray(v.states)) return err('states array missing');
    if (v.states.length < 51) err(`expected 51 states (incl. DC), got ${v.states.length}`);
    const seen = new Set();
    v.states.forEach((s, i) => {
      if (!isObj(s) || typeof s.abbr !== 'string' || !/^[A-Z]{2}$/.test(s.abbr)) return err(`states[${i}].abbr invalid`);
      if (seen.has(s.abbr)) err(`duplicate state ${s.abbr}`);
      seen.add(s.abbr);
      if (typeof s.name !== 'string' || !/^[A-Za-z .'-]+$/.test(s.name)) err(`${s.abbr}: name invalid`);
      if (!isNum(s.rate) || s.rate < 0 || s.rate > 20) err(`${s.abbr}: rate ${s.rate} out of range`);
      if (typeof s.taxesSocialSecurity !== 'boolean') err(`${s.abbr}: taxesSocialSecurity must be true/false`);
      for (const [k, max] of STATE_ALLOWANCES) {
        const a = s[k];
        if (!isObj(a) || !STATE_FILING_STATUSES.every(fs => isNum(a[fs]) && a[fs] >= 0 && a[fs] <= max)) {
          err(`${s.abbr}: ${k} must give single and marriedFilingJointly amounts from 0 to ${max}`);
        }
      }
      if (s.socialSecurityExemption !== undefined) {
        const x = s.socialSecurityExemption;
        if (s.taxesSocialSecurity !== true || !isObj(x) || !isInt(x.fromAge) || x.fromAge < 55 || x.fromAge > 75
            || typeof x.sourceName !== 'string' || !x.sourceName
            || typeof x.source !== 'string' || !/^https:\/\/[^\s]+$/.test(x.source)) {
          err(`${s.abbr}: socialSecurityExemption needs fromAge (55-75), sourceName and an https source, on a state whose taxesSocialSecurity is true`);
        }
      }
      if (s.seniorCredit !== undefined) {
        const x = s.seniorCredit;
        if (!isObj(x) || !isInt(x.fromAge) || x.fromAge < 55 || x.fromAge > 75
            || !isNum(x.perPerson) || x.perPerson < 0 || x.perPerson > 1e4
            || typeof x.sourceName !== 'string' || !x.sourceName
            || typeof x.source !== 'string' || !/^https:\/\/[^\s]+$/.test(x.source)) {
          err(`${s.abbr}: seniorCredit needs fromAge (55-75), perPerson (0-10000), sourceName and an https source`);
        }
      }
      if (s.retirementExclusion !== undefined) {
        const x = s.retirementExclusion;
        if (!isObj(x) || !isNum(x.iraFromAge) || x.iraFromAge < 0 || x.iraFromAge > 75
            || typeof x.conversions !== 'boolean' || typeof x.pensions !== 'boolean'
            || typeof x.sourceName !== 'string' || !x.sourceName
            || typeof x.source !== 'string' || !/^https:\/\/[^\s]+$/.test(x.source)) {
          err(`${s.abbr}: retirementExclusion needs iraFromAge (0-75), conversions and pensions (true/false), sourceName and an https source`);
        }
      }
      if (!isObj(s.brackets)) return err(`${s.abbr}: brackets missing`);
      for (const fs of STATE_FILING_STATUSES) {
        const rows = s.brackets[fs];
        if (!Array.isArray(rows) || rows.length < 1) { err(`${s.abbr}.brackets.${fs} missing`); continue; }
        let prevRate = -1, prevUpper = 0;
        rows.forEach((row, i) => {
          const last = i === rows.length - 1;
          if (!Array.isArray(row) || row.length !== 2 || !isNum(row[0]) || row[0] < 0 || row[0] >= 0.25) return err(`${s.abbr}.brackets.${fs}[${i}] invalid`);
          if (row[0] <= prevRate) err(`${s.abbr}.brackets.${fs}[${i}]: rates must be ascending`);
          if (last ? row[1] !== null : (!isNum(row[1]) || row[1] <= prevUpper)) err(`${s.abbr}.brackets.${fs}[${i}]: upper bounds must ascend and end with null`);
          prevRate = row[0];
          if (isNum(row[1])) prevUpper = row[1];
        });
        const top = rows[rows.length - 1];
        if (Array.isArray(top) && isNum(top[0]) && isNum(s.rate) && Math.abs(top[0] * 100 - s.rate) > 0.0005) {
          err(`${s.abbr}.brackets.${fs}: top rate ${top[0] * 100}% does not match rate ${s.rate}%`);
        }
      }
    });
  }
};

function validateRates(rates) {
  const errs = [];
  const err = (m) => errs.push(m);
  if (!isObj(rates)) return ['rates document must be a JSON object'];
  if (rates.schemaVersion !== RATES_SCHEMA_VERSION) err(`schemaVersion must be ${RATES_SCHEMA_VERSION}`);
  if (!isInt(rates.taxYear) || rates.taxYear < 2024 || rates.taxYear > 2100) err('taxYear invalid');
  for (const k of ['lastChecked', 'lastUpdated']) if (!isDateStr(rates[k])) err(`${k} must be a YYYY-MM-DD date`);
  checkStrings(rates, 'rates', err);
  if (!isObj(rates.items)) { err('items missing'); return errs; }
  for (const key of REQUIRED_ITEMS) {
    const it = rates.items[key];
    const e = (m) => err(`items.${key}: ${m}`);
    if (!isObj(it)) { e('missing'); continue; }
    if (typeof it.label !== 'string' || !it.label) e('label missing');
    if (typeof it.sourceName !== 'string' || !it.sourceName) e('sourceName missing');
    if (typeof it.source !== 'string' || !/^https:\/\/[^\s]+$/.test(it.source)) e('source must be an https URL');
    if (!isInt(it.effectiveYear) || it.effectiveYear > rates.taxYear || it.effectiveYear < rates.taxYear - 1) {
      e(`effectiveYear ${it.effectiveYear} must be ${rates.taxYear} or ${rates.taxYear - 1}`);
    }
    if (typeof it.indexed !== 'boolean') e('indexed must be true/false');
    if (!('value' in it)) e('value missing');
    else ITEM_VALIDATORS[key](it.value, e);
  }
  return errs;
}

/* ============================================================
   RATES DOCUMENT: CANONICAL JSON FORMAT
   Same algorithm is implemented in fetcher/tax_fetcher/ratesfmt.py
   so both writers produce byte-identical files.
   ============================================================ */
const FORMAT_WIDTH = 100;

function formatScalar(v) {
  if (typeof v === 'number') {
    if (!isFinite(v)) throw new Error('non-finite number in rates');
    return String(v);
  }
  return JSON.stringify(v);
}

function formatRatesJson(value) {
  const isScalar = (v) => v === null || typeof v !== 'object';
  const fmt = (v, indent) => {
    if (isScalar(v)) return formatScalar(v);
    const inner = indent + '  ';
    if (Array.isArray(v)) {
      if (v.length === 0) return '[]';
      if (v.every(isScalar)) {
        const items = v.map(formatScalar);
        const inline = '[' + items.join(', ') + ']';
        if (indent.length + inline.length <= FORMAT_WIDTH) return inline;
        const lines = [];
        let cur = '';
        for (const item of items) {
          if (cur === '') cur = item;
          else if (inner.length + cur.length + 2 + item.length + 1 <= FORMAT_WIDTH) cur += ', ' + item;
          else { lines.push(cur); cur = item; }
        }
        lines.push(cur);
        return '[\n' + lines.map(l => inner + l).join(',\n') + '\n' + indent + ']';
      }
      return '[\n' + v.map(x => inner + fmt(x, inner)).join(',\n') + '\n' + indent + ']';
    }
    const keys = Object.keys(v);
    if (keys.length === 0) return '{}';
    if (keys.every(k => isScalar(v[k]))) {
      const inline = '{' + keys.map(k => JSON.stringify(k) + ': ' + formatScalar(v[k])).join(', ') + '}';
      if (indent.length + inline.length <= FORMAT_WIDTH) return inline;
    }
    return '{\n' + keys.map(k => inner + JSON.stringify(k) + ': ' + fmt(v[k], inner)).join(',\n') + '\n' + indent + '}';
  };
  return fmt(value, '') + '\n';
}

/* ============================================================
   RATES DOCUMENT: FRESHNESS
   ============================================================ */
function daysBetween(fromDateStr, today) {
  const from = Date.parse(fromDateStr + 'T00:00:00Z');
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.floor((t - from) / 86400000);
}

/** Is this rates document stale as of `today` (a Date)? */
function ratesFreshness(rates, today = new Date()) {
  const reasons = [];
  const daysSinceCheck = daysBetween(rates.lastChecked, today);
  const currentYear = today.getUTCFullYear();
  if (currentYear > rates.taxYear) reasons.push('newTaxYear');
  if (daysSinceCheck > STALE_AFTER_DAYS) reasons.push('notCheckedRecently');
  return { stale: reasons.length > 0, reasons, daysSinceCheck, currentYear };
}

/** True when `candidate` carries newer figures than `current`. */
function isNewerRates(candidate, current) {
  if (!candidate || !current) return false;
  if (candidate.taxYear !== current.taxYear) return candidate.taxYear > current.taxYear;
  return candidate.lastUpdated > current.lastUpdated;
}

/** Items whose figures are older than the document's tax year. */
function laggingItems(rates) {
  return REQUIRED_ITEMS.filter(k => rates.items[k].effectiveYear < rates.taxYear)
    .map(k => ({ key: k, label: rates.items[k].label, effectiveYear: rates.items[k].effectiveYear }));
}

/* ============================================================
   COMPILE: rates document -> calculation-ready tax data ("td")
   ============================================================ */
function compileTaxData(rates) {
  const problems = validateRates(rates);
  if (problems.length) throw new Error('Invalid rates data: ' + problems.slice(0, 5).join('; '));
  const it = rates.items;
  const toBrackets = (tbl) => {
    const out = {};
    for (const fs of FILING_STATUSES) out[fs] = tbl[fs].map(([r, u]) => [r, u === null ? Infinity : u]);
    return out;
  };
  const year = (k) => it[k].effectiveYear;
  const jlt = it.rmd.value.jointLifeTable || null;
  return {
    rates,
    taxYear: rates.taxYear,
    brackets: toBrackets(it.federalBrackets.value), bracketsYear: year('federalBrackets'),
    capitalGainsBrackets: toBrackets(it.capitalGainsBrackets.value), capitalGainsYear: year('capitalGainsBrackets'),
    standardDeduction: it.standardDeduction.value, standardDeductionYear: year('standardDeduction'),
    additional65: it.additionalStandardDeduction65.value, additional65Year: year('additionalStandardDeduction65'),
    seniorBonus: it.seniorBonusDeduction.value,
    niit: it.niit.value,
    ssTaxation: it.socialSecurityTaxation.value,
    ssClaiming: it.socialSecurityClaiming.value,
    ssSurvivor: it.socialSecuritySurvivor.value,
    irmaa: it.medicareIrmaa.value, irmaaYear: year('medicareIrmaa'),
    rmd: {
      startAgeByBirthYear: it.rmd.value.startAgeByBirthYear,
      uniform: it.rmd.value.uniformLifetimeTable,
      joint: jlt
    },
    penalties: it.penalties.value,
    states: it.stateIncomeTax.value.states,
    statesYear: year('stateIncomeTax')
  };
}

/* ============================================================
   FEDERAL INCOME TAX
   ============================================================ */
function adjustedBrackets(table, baseYear, filingStatus, year, rate) {
  const base = table[filingStatus] || table.single;
  return base.map(([r, upper]) => [r, indexAmount(upper, baseYear, year, rate)]);
}

const getBrackets = (td, filingStatus, year, rate) => adjustedBrackets(td.brackets, td.bracketsYear, filingStatus, year, rate);
const getCapitalGainsBrackets = (td, filingStatus, year, rate) => adjustedBrackets(td.capitalGainsBrackets, td.capitalGainsYear, filingStatus, year, rate);

/** Progressive tax on ordinary taxable income. */
function ordinaryIncomeTax(taxableIncome, brackets) {
  if (!(taxableIncome > 0)) return 0;
  let tax = 0, lower = 0;
  for (const [rate, upper] of brackets) {
    const inBracket = Math.min(taxableIncome, upper) - lower;
    if (inBracket > 0) tax += inBracket * rate;
    if (taxableIncome <= upper) break;
    lower = upper;
  }
  return tax;
}

/** Rate applied to the next dollar of ordinary taxable income. */
function marginalRate(taxableIncome, brackets) {
  for (const [rate, upper] of brackets) if (taxableIncome < upper) return rate;
  return brackets[brackets.length - 1][0];
}

/** How much of each bracket is filled (for charts / "show the math"). */
function bracketFill(taxableIncome, brackets) {
  const fills = [];
  let lower = 0;
  for (const [rate, upper] of brackets) {
    const filled = Math.max(0, Math.min(taxableIncome, upper) - lower);
    fills.push({ rate, lower, upper: upper === Infinity ? null : upper, filled, tax: filled * rate });
    if (taxableIncome <= upper) break;
    lower = upper;
  }
  return fills;
}

/** Top of the chosen bracket (e.g. 0.24 -> top of the 24% bracket). */
function bracketCeiling(brackets, targetRate) {
  let ceiling = 0;
  for (const [rate, upper] of brackets) if (rate <= targetRate + 1e-9) ceiling = upper;
  return ceiling;
}

/** Standard deduction incl. the extra amount for each person 65+. */
function standardDeduction(td, filingStatus, age, spouseAge, year, rate) {
  const base = indexAmount(td.standardDeduction[filingStatus] || td.standardDeduction.single, td.standardDeductionYear, year, rate);
  const married = filingStatus !== 'single';
  const extra = indexAmount(married ? td.additional65.married : td.additional65.unmarried, td.additional65Year, year, rate);
  let people = age >= 65 ? 1 : 0;
  if (filingStatus === 'marriedFilingJointly' && spouseAge != null && spouseAge >= 65) people++;
  return base + extra * people;
}

/**
 * OBBBA "senior deduction" (IRC §151(f)): $6,000 per person 65+, tax years
 * 2025-2028, reduced by 6% of MAGI above $75K ($150K joint), applied per
 * spouse on a joint return. MFS filers are not eligible. It is allowed
 * whether or not you itemize, but it does NOT reduce AGI.
 */
function seniorBonusDeduction(td, magi, filingStatus, age, spouseAge, year) {
  const sb = td.seniorBonus;
  if (year < sb.firstYear || year > sb.lastYear) return 0;
  if (filingStatus === 'marriedFilingSeparately') return 0;
  let people = age >= 65 ? 1 : 0;
  if (filingStatus === 'marriedFilingJointly' && spouseAge != null && spouseAge >= 65) people++;
  if (people === 0) return 0;
  const start = filingStatus === 'marriedFilingJointly' ? sb.phaseoutStart.marriedFilingJointly : sb.phaseoutStart.single;
  const perPerson = Math.max(0, sb.amountPerPerson - sb.phaseoutRate * Math.max(0, magi - start));
  return perPerson * people;
}

/**
 * Long-term capital gains / qualified dividends tax. Preferential income is
 * stacked on top of ordinary taxable income (IRS Qualified Dividends and
 * Capital Gain Tax Worksheet).
 */
function capitalGainsTax(ordinaryTaxableIncome, preferentialIncome, cgBrackets) {
  if (!(preferentialIncome > 0)) return 0;
  let floor = Math.max(0, ordinaryTaxableIncome);
  let remaining = preferentialIncome;
  let tax = 0;
  for (const [rate, upper] of cgBrackets) {
    if (remaining <= 0) break;
    const room = upper - floor;
    if (room <= 0) continue;
    const taxed = Math.min(remaining, room);
    tax += taxed * rate;
    remaining -= taxed;
    floor += taxed;
  }
  return tax;
}

/** Net Investment Income Tax: 3.8% of lesser of NII or MAGI over threshold (not indexed). */
function netInvestmentIncomeTax(td, magi, netInvestmentIncome, filingStatus) {
  if (!(netInvestmentIncome > 0)) return 0;
  const threshold = td.niit.thresholds[filingStatus] || td.niit.thresholds.single;
  const excess = magi - threshold;
  if (excess <= 0) return 0;
  return td.niit.rate * Math.min(netInvestmentIncome, excess);
}

/**
 * Taxable Social Security (IRS Pub 915 worksheet). Thresholds are fixed by
 * statute and NOT inflation-indexed. `otherIncome` is AGI before Social
 * Security (wages, pensions, IRA distributions, dividends, capital gains...).
 * MFS filers who lived with their spouse have $0 thresholds.
 */
function taxableSocialSecurity(td, ssBenefits, otherIncome, filingStatus) {
  if (!(ssBenefits > 0)) return 0;
  const t = td.ssTaxation[filingStatus] || td.ssTaxation.single;
  const r1 = td.ssTaxation.tier1Rate, r2 = td.ssTaxation.tier2Rate;
  const provisional = Math.max(0, otherIncome) + ssBenefits * 0.5;
  if (provisional <= t.baseAmount) return 0;
  if (provisional <= t.additionalAmount) {
    return Math.min(ssBenefits * r1, (provisional - t.baseAmount) * r1);
  }
  const tier1 = Math.min(ssBenefits * r1, (t.additionalAmount - t.baseAmount) * r1);
  return Math.min(ssBenefits * r2, tier1 + (provisional - t.additionalAmount) * r2);
}

/* ============================================================
   STATE INCOME TAX
   ============================================================ */
const stateFilingStatus = (filingStatus) => filingStatus === 'marriedFilingJointly' ? 'marriedFilingJointly' : 'single';

/**
 * A state's own standard deduction + personal exemptions (subtracted from
 * state income) and personal credits (subtracted from the tax), for one
 * filing status and year. Indexed like the state brackets. Married filing
 * separately uses the single amounts.
 */
function stateAllowances(td, state, filingStatus, year, rate, seniors) {
  const fs = stateFilingStatus(filingStatus);
  const idx = (v) => indexAmount(v, td.statesYear, year, rate);
  /* seniors: people on the return at or past state.seniorCredit.fromAge
     (California's senior exemption credit, per person). */
  const n = state.seniorCredit ? Math.max(0, Math.min(2, Math.floor(toNum(seniors) || 0))) : 0;
  return {
    deduction: idx(state.standardDeduction[fs] + state.personalExemption[fs]),
    credit: idx(state.personalCredit[fs] + (n ? n * state.seniorCredit.perPerson : 0))
  };
}

/**
 * Retirement income a state leaves out of its income: Roth conversions and
 * pensions when it exempts them, and other IRA/401(k) withdrawals from
 * `iraFromAge` (birthday assumed mid-year, so 59 counts as 59 1/2).
 */
function stateExcludedRetirementIncome(exclusion, p) {
  if (!exclusion) return 0;
  const ira = Math.max(0, p.iraDistributions || 0);
  const conversion = Math.min(ira, Math.max(0, p.rothConversion || 0));
  let excluded = 0;
  if (exclusion.conversions) excluded += conversion;
  if ((p.age || 0) + 0.5 >= exclusion.iraFromAge) excluded += ira - conversion;
  /* statePension: the part of `pension` that is a pension (other income
     streams such as rental or annuity income are not); defaults to all of it. */
  if (exclusion.pensions) excluded += Math.max(0, p.statePension != null ? p.statePension : (p.pension || 0));
  return excluded;
}

/**
 * Full federal + state tax for one year.
 * p: { filingStatus, year, age, spouseAge, wages, pension (taxable other
 *      income), statePension (the part of it that is a pension, for state
 *      exclusions; defaults to all of it), iraDistributions,
 *      rothConversion (the part of iraDistributions converted to Roth),
 *      rothEarnings (Roth earnings withdrawn before 59 1/2: ordinary income),
 *      hsaTaxable, ssBenefits, dividends, capitalGains, stateRate (percent,
 *      flat) or stateBrackets (progressive, already indexed),
 *      stateTaxesSocialSecurity, stateSsExemptShare (0-1: the part of the
 *      taxable Social Security a state that taxes it still leaves out, e.g.
 *      the benefits of each person past the state's age limit),
 *      stateDeduction and stateCredit (from stateAllowances),
 *      stateRetirementExclusion, bracketInflation (decimal) }
 * State tax: state income = federal AGI, less taxable Social Security in
 * states that exempt it and retirement income the state excludes, minus
 * the state's standard deduction and personal exemptions; personal credits
 * come off the tax. Without state figures (stateDeduction omitted: a flat
 * rate typed with no state picked) the base is federal taxable income less
 * exempt Social Security. Deduction phase-outs, age-based extra state
 * deductions and partial retirement exclusions are not modeled.
 */
function computeYearTax(td, p) {
  const fs = p.filingStatus;
  const infl = p.bracketInflation || 0;
  const ordinaryIncome = (p.wages || 0) + (p.pension || 0) + (p.iraDistributions || 0) + (p.hsaTaxable || 0) + Math.max(0, p.rothEarnings || 0);
  const preferentialGross = Math.max(0, p.dividends || 0) + Math.max(0, p.capitalGains || 0);
  const incomeBeforeSS = ordinaryIncome + preferentialGross;
  /* Tax-exempt interest (municipal bonds) is not taxed, but it counts in the
     Social Security provisional-income test and in the MAGI Medicare uses for IRMAA. */
  const taxExemptInterest = Math.max(0, p.taxExemptInterest || 0);
  const taxableSS = taxableSocialSecurity(td, p.ssBenefits || 0, incomeBeforeSS + taxExemptInterest, fs);
  const agi = incomeBeforeSS + taxableSS;
  const stdDeduction = standardDeduction(td, fs, p.age, p.spouseAge, p.year, infl);
  const seniorBonus = seniorBonusDeduction(td, agi, fs, p.age, p.spouseAge, p.year);
  const taxableIncome = Math.max(0, agi - stdDeduction - seniorBonus);
  const preferentialIncome = Math.min(preferentialGross, taxableIncome);
  const ordinaryTaxableIncome = taxableIncome - preferentialIncome;
  const brackets = getBrackets(td, fs, p.year, infl);
  const cgBrackets = getCapitalGainsBrackets(td, fs, p.year, infl);
  const federalTax = ordinaryIncomeTax(ordinaryTaxableIncome, brackets);
  const cgTax = capitalGainsTax(ordinaryTaxableIncome, preferentialIncome, cgBrackets);
  const niit = netInvestmentIncomeTax(td, agi, preferentialGross, fs);
  const exemptSS = p.stateTaxesSocialSecurity ? taxableSS * Math.min(1, Math.max(0, p.stateSsExemptShare || 0)) : taxableSS;
  const hasStateFigures = p.stateDeduction != null;
  const stateExcludedRetirement = hasStateFigures ? Math.min(agi - exemptSS, stateExcludedRetirementIncome(p.stateRetirementExclusion, p)) : 0;
  const stateIncome = hasStateFigures ? Math.max(0, agi - exemptSS - stateExcludedRetirement) : Math.max(0, taxableIncome - exemptSS);
  const stateDeduction = hasStateFigures ? Math.max(0, p.stateDeduction) : 0;
  const stateTaxableIncome = Math.max(0, stateIncome - stateDeduction);
  const stateCredit = hasStateFigures ? Math.max(0, p.stateCredit || 0) : 0;
  const stateTaxBeforeCredit = p.stateBrackets
    ? ordinaryIncomeTax(stateTaxableIncome, p.stateBrackets.map(([r, u]) => [r, u === null ? Infinity : u]))
    : stateTaxableIncome * ((p.stateRate || 0) / 100);
  const stateTax = Math.max(0, stateTaxBeforeCredit - stateCredit);
  return {
    ordinaryIncome, preferentialGross, incomeBeforeSS, taxableSS, agi, taxExemptInterest, magi: agi + taxExemptInterest,
    stdDeduction, seniorBonus, taxableIncome, preferentialIncome, ordinaryTaxableIncome,
    brackets, cgBrackets, federalTax, cgTax, niit,
    stateIncome, stateExcludedRetirement, stateDeduction, stateTaxableIncome, stateCredit, stateTax,
    marginalRate: marginalRate(ordinaryTaxableIncome, brackets),
    bracketFill: bracketFill(ordinaryTaxableIncome, brackets),
    incomeTax: federalTax + cgTax + niit + stateTax
  };
}

/* ============================================================
   MEDICARE IRMAA
   ============================================================ */
/**
 * Annual IRMAA surcharge for `premiumYear`, based on MAGI from
 * premiumYear - lookbackYears. Surcharge = (Part B total - standard Part B)
 * + Part D adjustment, per person on Medicare. Thresholds are indexed with
 * bracketInflation, premiums with premiumInflation.
 */
function irmaaSurcharge(td, magi, filingStatus, premiumYear, bracketInflation, premiumInflation, people) {
  const tiers = td.irmaa.tiers[filingStatus] || td.irmaa.tiers.single;
  if (!(people > 0)) return { annual: 0, tier: 0, tierLabel: 'None' };
  for (let i = tiers.length - 1; i >= 0; i--) {
    const threshold = indexAmount(tiers[i].magiOver, td.irmaaYear, premiumYear, bracketInflation);
    if (magi > threshold) {
      const monthly = (tiers[i].partBTotal - td.irmaa.partBStandardPremium) + tiers[i].partD;
      const annual = indexAmount(monthly * 12, td.irmaaYear, premiumYear, premiumInflation) * people;
      return { annual, tier: i + 1, tierLabel: `Tier ${i + 1}` };
    }
  }
  return { annual: 0, tier: 0, tierLabel: 'None' };
}

/** IRMAA MAGI thresholds for a premium year (ascending). */
function irmaaThresholds(td, filingStatus, premiumYear, bracketInflation) {
  const tiers = td.irmaa.tiers[filingStatus] || td.irmaa.tiers.single;
  return tiers.map(t => indexAmount(t.magiOver, td.irmaaYear, premiumYear, bracketInflation));
}

/* ============================================================
   REQUIRED MINIMUM DISTRIBUTIONS
   ============================================================ */
/** SECURE 2.0: 72 (born <=1950), 73 (1951-1959), 75 (1960+). */
function rmdStartAge(td, birthYear) {
  for (const row of td.rmd.startAgeByBirthYear) {
    if (row.bornThrough === null || birthYear <= row.bornThrough) return row.age;
  }
  return 75;
}

function rmdDivisor(td, age, spouseAge) {
  const a = Math.min(120, Math.max(72, age));
  const jlt = td.rmd.joint;
  if (jlt && spouseAge != null && age - spouseAge > 10) {
    const row = jlt.rows[String(age)];
    const idx = spouseAge - jlt.minBeneficiaryAge;
    if (row && idx >= 0 && idx < row.length) return row[idx];
    if (row && idx < 0) return row[0];
  }
  return td.rmd.uniform[String(a)] || td.rmd.uniform['120'];
}

/**
 * RMD for the year the owner reaches `age`, from the prior year-end balance.
 * spouseAge: pass only when the spouse is alive and sole beneficiary (the
 * Joint Life table applies when they are more than 10 years younger).
 */
function requiredMinimumDistribution(td, age, birthYear, priorYearEndBalance, spouseAge) {
  if (age < rmdStartAge(td, birthYear) || !(priorYearEndBalance > 0)) return 0;
  return priorYearEndBalance / rmdDivisor(td, age, spouseAge);
}

/* ============================================================
   SOCIAL SECURITY CLAIMING
   ============================================================ */
function fullRetirementAgeMonths(td, birthYear) {
  for (const row of td.ssClaiming.fullRetirementAge) {
    if (row.bornThrough === null || birthYear <= row.bornThrough) return row.years * 12 + row.months;
  }
  return 67 * 12;
}

/** Benefit multiplier for claiming at `claimAge` vs. full retirement age. */
function ssClaimingFactor(td, birthYear, claimAge) {
  const c = td.ssClaiming;
  const fra = fullRetirementAgeMonths(td, birthYear);
  const claim = Math.min(c.maxCreditAge, Math.max(c.earliestClaimAge, claimAge)) * 12;
  if (claim < fra) {
    const early = fra - claim;
    return 1 - Math.min(early, 36) * (c.earlyReductionFirst36Months / 36)
             - Math.max(0, early - 36) * (c.earlyReductionPerYearBeyond36 / 12);
  }
  const late = Math.min(claim, c.maxCreditAge * 12) - fra;
  return 1 + Math.max(0, late) * (c.delayedCreditPerYear / 12);
}

/** Spousal benefit multiplier for starting it at `claimAge`: full from full
    retirement age (nothing extra for waiting), reduced each month before it. */
function ssSpousalFactor(td, birthYear, claimAge) {
  const c = td.ssClaiming;
  const early = Math.max(0, fullRetirementAgeMonths(td, birthYear) - Math.max(c.earliestClaimAge, claimAge) * 12);
  return 1 - Math.min(early, 36) * (c.spousalReductionFirst36Months / 36)
           - Math.max(0, early - 36) * (c.spousalReductionPerYearBeyond36 / 12);
}

/**
 * Yearly spousal top-up: what a married person gets above their own benefit
 * because half of the other spouse's full-retirement-age amount is larger.
 * person: { fraAmount, ownAmount (what their own benefit pays) }. Credits
 * earned by waiting shrink the top-up; an early start reduces it.
 */
function spousalTopUp(td, birthYear, claimAge, person, workerFraAmount) {
  const excess = td.ssClaiming.spousalShare * Math.max(0, workerFraAmount) - Math.max(person.fraAmount, person.ownAmount);
  return excess > 0 ? excess * ssSpousalFactor(td, birthYear, claimAge) : 0;
}

/* ============================================================
   SOCIAL SECURITY SURVIVOR BENEFITS
   A widow(er) can take a benefit on the late spouse's record from 60 and
   their own retirement benefit separately; SSA pays the larger (the own
   benefit plus the excess). See docs/survivor-benefits.md.
   ============================================================ */
function survivorFullRetirementAgeMonths(td, birthYear) {
  for (const row of td.ssSurvivor.fullRetirementAge) {
    if (row.bornThrough === null || birthYear <= row.bornThrough) return row.years * 12 + row.months;
  }
  return 67 * 12;
}

/**
 * Survivor benefit multiplier for a widow(er) born `birthYear` who starts
 * it at `claimAge`: 71.5% at 60, rising evenly each month to 100% at the
 * survivor full retirement age; nothing extra for waiting longer.
 */
function ssSurvivorFactor(td, birthYear, claimAge) {
  const sv = td.ssSurvivor;
  const fra = survivorFullRetirementAgeMonths(td, birthYear);
  const earliest = sv.earliestClaimAge * 12;
  const claim = Math.max(earliest, claimAge * 12);
  if (claim >= fra) return 1;
  return 1 - sv.maxReduction * (fra - claim) / (fra - earliest);
}

/**
 * Yearly survivor benefit. deceased: { fraAmount (the late spouse's benefit
 * at their full retirement age), claimingFactor (their own claiming
 * adjustment: below 1 they started early, above 1 they earned delayed
 * credits) }. When they started early, SSA limits the survivor to the larger
 * of what they were getting and 82.5% of their full amount (RIB-LIM).
 */
function survivorBenefitAmount(td, survivorBirthYear, claimAge, deceased) {
  const pia = Math.max(0, deceased.fraAmount || 0);
  const f = deceased.claimingFactor > 0 ? deceased.claimingFactor : 1;
  const sf = ssSurvivorFactor(td, survivorBirthYear, claimAge);
  if (f < 1) return Math.min(pia * sf, Math.max(pia * f, pia * td.ssSurvivor.earlyClaimerFloor));
  return pia * f * sf;
}

/**
 * The Social Security schedule for a normalized profile: the user's own
 * benefit, the spouse's while alive, and the survivor benefit (a widow(er)'s
 * late spouse, or the spouse after the projected death). Each year the user
 * gets the larger of own and survivor. Amounts are today's dollars; at(k)
 * grows them with inflation for projection year k.
 * over: { ssStartAge, survivorStartAge } to try other claiming ages.
 */
function socialSecurityPlan(td, inp, startYear, over) {
  const o = over || {};
  const sv = td.ssSurvivor;
  const infl = inp.inflationRate / 100;
  const birthYear = startYear - inp.currentAge;
  const married = inp.filingStatus === 'marriedFilingJointly' && inp.spouseAge !== null;
  const ownStart = o.ssStartAge != null ? o.ssStartAge : inp.ssStartAge;
  const survivorStart = o.survivorStartAge != null ? o.survivorStartAge : inp.survivorStartAge;
  const ownFactor = inp.ssAlreadyCollecting ? 1 : ssClaimingFactor(td, birthYear, ownStart);
  const own = { amount: inp.ssAnnualBenefit * ownFactor, factor: ownFactor, fromAge: inp.ssAlreadyCollecting ? inp.currentAge : ownStart,
    collecting: inp.ssAlreadyCollecting, fraMonths: fullRetirementAgeMonths(td, birthYear) };
  const survivorAt = (claimAge, deceased) => ({
    amount: survivorBenefitAmount(td, birthYear, claimAge, deceased), factor: ssSurvivorFactor(td, birthYear, claimAge),
    fromAge: claimAge, claimAge, deceased, collecting: false, fraMonths: survivorFullRetirementAgeMonths(td, birthYear)
  });
  let spouse = null, deathAge = null, survivor = null;
  if (married) {
    const spouseBirthYear = startYear - inp.spouseAge;
    const f = inp.spouseSsAlreadyCollecting ? 1 : ssClaimingFactor(td, spouseBirthYear, inp.spouseSsStartAge);
    spouse = { amount: inp.spouseSsBenefit * f, factor: f, fromAge: inp.spouseSsAlreadyCollecting ? inp.spouseAge : inp.spouseSsStartAge, collecting: inp.spouseSsAlreadyCollecting };
    /* Spousal top-up, either way round: paid once both have started. Someone
       already collecting when the other one is too has it in the amount entered. */
    if (!(own.collecting && spouse.collecting)) {
      const fraOf = (benefit, collecting, by, start) => collecting ? benefit / ssClaimingFactor(td, by, start) : benefit;
      const ownFra = fraOf(inp.ssAnnualBenefit, own.collecting, birthYear, inp.ssStartAge);
      const spouseFra = fraOf(inp.spouseSsBenefit, spouse.collecting, spouseBirthYear, inp.spouseSsStartAge);
      const k = Math.max(0, own.fromAge - inp.currentAge, spouse.fromAge - inp.spouseAge); /* first year both have started */
      if (inp.spouseAge + k <= inp.spouseLifeExpectancy) {
        own.spousal = { amount: spousalTopUp(td, birthYear, inp.currentAge + k, { fraAmount: ownFra, ownAmount: own.amount }, spouseFra), fromAge: inp.currentAge + k };
        spouse.spousal = { amount: spousalTopUp(td, spouseBirthYear, inp.spouseAge + k, { fraAmount: spouseFra, ownAmount: spouse.amount }, ownFra), fromAge: inp.spouseAge + k };
      }
    }
    deathAge = inp.currentAge + (inp.spouseLifeExpectancy - inp.spouseAge) + 1; /* the user's age in the first year without the spouse */
    if (inp.spouseSsBenefit > 0) {
      let deceased;
      if (inp.spouseSsAlreadyCollecting) {
        const cf = ssClaimingFactor(td, spouseBirthYear, inp.spouseSsStartAge);
        deceased = { fraAmount: inp.spouseSsBenefit / cf, claimingFactor: cf };
      } else if (inp.spouseLifeExpectancy >= inp.spouseSsStartAge) {
        deceased = { fraAmount: inp.spouseSsBenefit, claimingFactor: f };
      } else {
        /* died before starting: delayed credits accrue past full retirement age up to the year of death */
        deceased = { fraAmount: inp.spouseSsBenefit, claimingFactor: Math.max(1, ssClaimingFactor(td, spouseBirthYear, inp.spouseLifeExpectancy)) };
      }
      survivor = survivorAt(Math.max(sv.earliestClaimAge, survivorStart, deathAge), deceased);
    }
  } else if (inp.widowed && inp.survivorBenefit > 0) {
    if (inp.survivorAlreadyCollecting) {
      survivor = { amount: inp.survivorBenefit, factor: 1, fromAge: inp.currentAge, claimAge: inp.survivorStartAge, deceased: null, collecting: true,
        fraMonths: survivorFullRetirementAgeMonths(td, birthYear) };
    } else if (inp.survivorBenefitType === 'collecting') {
      const cf = ssClaimingFactor(td, inp.lateSpouseBirthYear !== null ? inp.lateSpouseBirthYear : birthYear, inp.lateSpouseStartAge);
      survivor = survivorAt(Math.max(sv.earliestClaimAge, survivorStart), { fraAmount: inp.survivorBenefit / cf, claimingFactor: cf });
    } else {
      survivor = survivorAt(Math.max(sv.earliestClaimAge, survivorStart), { fraAmount: inp.survivorBenefit, claimingFactor: 1 });
    }
  }
  const at = (k) => {
    const age = inp.currentAge + k;
    const growth = Math.pow(1 + infl, k);
    const spouseAlive = married && inp.spouseAge + k <= inp.spouseLifeExpectancy;
    const topUp = (b, a) => b.spousal && spouseAlive && a >= b.spousal.fromAge ? b.spousal.amount : 0;
    const ownPaid = age >= own.fromAge ? (own.amount + topUp(own, age)) * growth : 0;
    const spousePaid = spouse && spouseAlive && inp.spouseAge + k >= spouse.fromAge ? (spouse.amount + topUp(spouse, inp.spouseAge + k)) * growth : 0;
    const survivorPaid = survivor && !spouseAlive && age >= survivor.fromAge ? survivor.amount * growth : 0;
    const paid = Math.max(ownPaid, survivorPaid);
    return { age, spouseAlive, own: ownPaid, spouse: spousePaid, survivor: survivorPaid, paid,
      source: paid <= 0 ? 'none' : survivorPaid > ownPaid ? 'survivor' : 'own' };
  };
  return { widowed: !!inp.widowed, married, own, spouse, survivor, deathAge, at };
}

/**
 * Best whole-year claiming ages (own benefit 62-70, survivor benefit 60-70)
 * when a survivor benefit is in play, valued as the benefits paid through
 * life expectancy discounted at the investment growth rate (today's
 * dollars, before tax). A benefit already being collected stays fixed.
 * null when there is nothing to decide (no survivor benefit, or a married
 * couple whose projected death comes after both benefits are final).
 */
function suggestSocialSecurityClaiming(rawInputs, td, opts) {
  const o = opts || {};
  const inp = normalizeInputs(rawInputs, td);
  const startYear = o.startYear || new Date().getFullYear();
  const plan = socialSecurityPlan(td, inp, startYear);
  if (!plan.survivor) return null;
  const c = td.ssClaiming, sv = td.ssSurvivor;
  if (plan.married && plan.deathAge > c.maxCreditAge) return null;
  const lastAge = plan.married ? Math.max(inp.lifeExpectancy, inp.spouseLifeExpectancy + (inp.currentAge - inp.spouseAge)) : inp.lifeExpectancy;
  const disc = 1 + inp.preRetirementGrowth / 100;
  const value = (ssStartAge, survivorStartAge) => {
    const p = socialSecurityPlan(td, inp, startYear, { ssStartAge, survivorStartAge });
    let v = 0;
    for (let k = 0; k <= lastAge - inp.currentAge; k++) {
      const y = p.at(k);
      v += (y.paid + y.spouse) / Math.pow(disc, k); /* the spouse's top-up waits for the user's start age */
    }
    return v;
  };
  const range = (lo, hi, fallback) => { const out = []; for (let a = lo; a <= hi; a++) out.push(a); return out.length ? out : [fallback]; };
  const ownOptions = plan.own.collecting || inp.ssAnnualBenefit <= 0 ? [inp.ssStartAge]
    : range(Math.max(c.earliestClaimAge, inp.currentAge), c.maxCreditAge, inp.ssStartAge);
  const survivorOptions = plan.survivor.collecting ? [inp.survivorStartAge]
    : range(Math.max(sv.earliestClaimAge, inp.currentAge, plan.married ? plan.deathAge : 0), c.maxCreditAge, inp.survivorStartAge);
  const entered = { ssStartAge: inp.ssStartAge, survivorStartAge: inp.survivorStartAge, value: value(inp.ssStartAge, inp.survivorStartAge) };
  let best = entered;
  for (const own of ownOptions) {
    for (const surv of survivorOptions) {
      const v = value(own, surv);
      if (v > best.value + 1) best = { ssStartAge: own, survivorStartAge: surv, value: v };
    }
  }
  return { entered, best, gain: best.value - entered.value, married: plan.married, deathAge: plan.deathAge };
}

/* ============================================================
   INPUT NORMALIZATION & VALIDATION
   ============================================================ */
const toNum = (v) => {
  if (v === '' || v === null || v === undefined) return NaN;
  const n = typeof v === 'number' ? v : Number(v);
  return isFinite(n) ? n : NaN;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const orDefault = (v, d) => (isNaN(v) ? d : v);

const INCOME_TAX_KINDS = ['full', 'partial', 'socialSecurity'];
const INCOME_STREAM_KINDS = ['pension', 'other'];

/** A stream's kind: 'pension' (a pension or retirement-plan payout, which
    states with a pension exclusion leave out) or 'other'. Streams saved
    before the kind existed are pensions when their name says so. */
function streamKind(x) {
  if (INCOME_STREAM_KINDS.includes(x.kind)) return x.kind;
  return typeof x.name === 'string' && /pension/i.test(x.name) ? 'pension' : 'other';
}

/**
 * Other income (pensions, disability, annuities, rental...) as a list of
 * streams. Each: { name, amount (today's dollars a year), owner ('you' |
 * 'spouse'), startAge, endAge (the first age it is no longer paid; null =
 * for life), cola ('inflation' | 'none' | 'custom' with colaRate %, or a
 * number), taxable ('full' | 'partial' with taxablePercent | 'socialSecurity',
 * i.e. taxed like Social Security). Ages are the owner's. Older profiles had a
 * kind ('pension' | 'other': only pensions count for a state's pension
 * exclusion). Older profiles had a
 * single pensionIncome: it becomes one fully-taxable stream starting at
 * retirement and rising with inflation, which is what it always did.
 */
function normalizeIncomeStreams(r, { retirementAge, isMFJ, inflationRate }) {
  const money = (v, max = 1e7) => clamp(orDefault(toNum(v), 0), 0, max);
  let list = Array.isArray(r.incomeStreams) ? r.incomeStreams : null;
  if (list === null) {
    const pension = money(r.pensionIncome);
    list = pension > 0 ? [{ name: 'Pension', amount: pension, owner: 'you', startAge: retirementAge, endAge: '', cola: 'inflation', taxable: 'full', kind: 'pension' }] : [];
  }
  return list.filter(isObj).map((x, i) => {
    const startAge = clamp(Math.round(orDefault(toNum(x.startAge), 0)), 0, 120);
    const endRaw = toNum(x.endAge);
    const endAge = isNaN(endRaw) ? null : clamp(Math.round(endRaw), 0, 121);
    let colaRate;
    if (typeof x.cola === 'number' && isFinite(x.cola)) colaRate = clamp(x.cola, 0, 15);
    else if (x.cola === 'none') colaRate = 0;
    else if (x.cola === 'custom') colaRate = clamp(orDefault(toNum(x.colaRate), inflationRate), 0, 15);
    else colaRate = inflationRate;
    const taxable = INCOME_TAX_KINDS.includes(x.taxable) ? x.taxable : 'full';
    const name = typeof x.name === 'string' && x.name.trim() ? x.name.trim().slice(0, 60) : `Income ${i + 1}`;
    return {
      name,
      kind: streamKind(x),
      amount: money(x.amount),
      owner: x.owner === 'spouse' && isMFJ ? 'spouse' : 'you',
      startAge,
      endAge: endAge !== null && endAge > startAge ? endAge : null,
      colaRate,
      taxable,
      taxablePercent: taxable === 'partial' ? clamp(orDefault(toNum(x.taxablePercent), 85), 0, 100) : 100
    };
  }).filter(x => x.amount > 0);
}

/**
 * Turn raw form inputs (strings/blank allowed) into clean numbers.
 * Never throws; out-of-range values are clamped. Use validateInputs() to
 * tell the user about problems before calculating.
 */
function normalizeInputs(raw, td) {
  const r = raw || {};
  const currentAge = clamp(Math.round(orDefault(toNum(r.currentAge), 60)), 18, 110);
  const retirementAge = clamp(Math.round(orDefault(toNum(r.retirementAge), currentAge)), 18, 110);
  const inflationRate = clamp(orDefault(toNum(r.inflationRate), 2.5), 0, 15);
  const filingStatus = FILING_STATUSES.includes(r.filingStatus) ? r.filingStatus : 'single';
  const isMFJ = filingStatus === 'marriedFilingJointly';
  const spouseAgeNum = toNum(r.spouseAge);
  const contrib = r.annualContributions || {};
  const money = (v, max = 1e8) => clamp(orDefault(toNum(v), 0), 0, max);
  const pct = (v, d, lo, hi) => clamp(orDefault(toNum(v), d), lo, hi);
  const taxableBalance = money(r.taxableBalance);
  const basisRaw = toNum(r.taxableCostBasis);
  const state = td && td.states ? td.states.find(s => s.abbr === r.stateAbbr) : null;
  /* An explicit override wins; older saved profiles only had stateTaxRate,
     which we honor as an override when no state was picked. */
  let override = toNum(r.stateTaxRateOverride);
  if (isNaN(override) && !state && r.stateTaxRateOverride === undefined) override = toNum(r.stateTaxRate);
  const stateMode = !isNaN(override) ? 'flat' : state ? 'brackets' : 'none';
  const spouseAge = isMFJ && !isNaN(spouseAgeNum) ? clamp(Math.round(spouseAgeNum), 18, 110) : null;
  /* A start age below the current age means the benefit is already being
     paid: the amount entered is what arrives now, already adjusted for the
     claiming age. Otherwise it is the full-retirement-age amount. */
  const ssStartAge = clamp(Math.round(orDefault(toNum(r.ssStartAge), 67)), 62, 70);
  const spouseSsStartAge = clamp(Math.round(orDefault(toNum(r.spouseSsStartAge), 67)), 62, 70);
  /* A widow(er) files as single and may have a survivor benefit on the late
     spouse's record (from 60). Married couples get one after the projected death. */
  const widowed = filingStatus === 'single' && (r.widowed === true || r.filingStatus === 'widowed');
  const earliestSurvivor = td && td.ssSurvivor ? td.ssSurvivor.earliestClaimAge : 60;
  const survivorStartAge = clamp(Math.round(orDefault(toNum(r.survivorStartAge), 67)), earliestSurvivor, 70);
  const lateBirth = toNum(r.lateSpouseBirthYear);
  return {
    currentAge,
    retirementAge,
    lifeExpectancy: clamp(Math.round(orDefault(toNum(r.lifeExpectancy), 90)), currentAge + 1, 120),
    filingStatus,
    spouseAge,
    spouseLifeExpectancy: clamp(Math.round(orDefault(toNum(r.spouseLifeExpectancy), 90)), 19, 120),
    /* Age Medicare coverage starts (IRMAA applies from then): 65 for most people,
       earlier for someone on Social Security disability (24 months after SSDI starts). */
    medicareAge: clamp(Math.round(orDefault(toNum(r.medicareAge), 65)), 18, 65),
    spouseMedicareAge: clamp(Math.round(orDefault(toNum(r.spouseMedicareAge), 65)), 18, 65),
    stateAbbr: state ? state.abbr : '--',
    stateMode,
    stateTaxRate: stateMode === 'flat' ? clamp(override, 0, 20) : stateMode === 'brackets' ? state.rate : 0,
    stateBrackets: stateMode === 'brackets' ? state.brackets : null,
    stateTaxesSocialSecurity: state ? state.taxesSocialSecurity : false,
    state: state || null,
    traditionalBalance: money(r.traditionalBalance),
    rothBalance: money(r.rothBalance),
    taxableBalance,
    taxableCostBasis: isNaN(basisRaw) ? taxableBalance : clamp(basisRaw, 0, taxableBalance),
    hsaBalance: money(r.hsaBalance),
    annualContributions: {
      traditional: money(contrib.traditional, 1e6),
      roth: money(contrib.roth, 1e6),
      taxable: money(contrib.taxable, 1e6),
      hsa: money(contrib.hsa, 1e6)
    },
    grossIncome: money(r.grossIncome, 1e8),
    ssAnnualBenefit: money(r.ssAnnualBenefit, 1e6),
    ssStartAge,
    ssAlreadyCollecting: ssStartAge < currentAge,
    spouseSsBenefit: isMFJ ? money(r.spouseSsBenefit, 1e6) : 0,
    spouseSsStartAge,
    spouseSsAlreadyCollecting: spouseAge !== null && spouseSsStartAge < spouseAge,
    widowed,
    survivorBenefit: widowed ? money(r.survivorBenefit, 1e6) : 0,
    survivorBenefitType: r.survivorBenefitType === 'collecting' ? 'collecting' : 'fra',
    lateSpouseStartAge: clamp(Math.round(orDefault(toNum(r.lateSpouseStartAge), 67)), 62, 70),
    lateSpouseBirthYear: isNaN(lateBirth) ? null : clamp(Math.round(lateBirth), 1900, 2100),
    survivorStartAge,
    survivorAlreadyCollecting: widowed && survivorStartAge < currentAge,
    incomeStreams: normalizeIncomeStreams(r, { retirementAge, isMFJ, inflationRate }),
    /* Conversions in working years stack on wages; on unless turned off */
    convertWhileWorking: !(r.convertWhileWorking === false || r.convertWhileWorking === 'no'),
    annualSpending: money(r.annualSpending, 1e7),
    preRetirementGrowth: pct(r.preRetirementGrowth, 6, -10, 30),
    rothGrowth: pct(r.rothGrowth, orDefault(toNum(r.preRetirementGrowth), 6), -10, 30),
    taxableGrowth: pct(r.taxableGrowth, orDefault(toNum(r.preRetirementGrowth), 6), -10, 30),
    dividendYield: pct(r.dividendYield, 0, 0, 10),
    /* Yearly tax-exempt (municipal bond) interest earned inside the taxable
       account today: part of its return (no extra cash flow), so the projection
       treats it as a yield on the taxable balance, like the dividends. */
    /* MAGI for the two tax years before the projection starts: [two years ago, last year]; null = not entered */
    priorMagi: [r.magiTwoYearsAgo, r.magiLastYear].map(v => { const n = toNum(v); return isNaN(n) || v === '' || v == null ? null : clamp(n, 0, 1e8); }),
    taxExemptInterest: clamp(orDefault(toNum(r.taxExemptInterest), 0), 0, 1e7),
    inflationRate,
    bracketInflation: pct(r.bracketInflation, 2.5, 0, 15),
    heirTaxRate: pct(r.heirTaxRate, 24, 0, 60),
    /* Saved profiles from before the goal question have none, and ones from
       its first version say 'lifetimeTax': both mean "keep the most for myself". */
    goal: r.goal === 'heirs' ? 'heirs' : 'spendable'
  };
}

/**
 * Check raw form inputs. Returns { errors, warnings }, each an array of
 * { field, message } in plain English. Errors block calculation.
 */
function validateInputs(raw, td) {
  const r = raw || {};
  const errors = [], warnings = [];
  const E = (field, message) => errors.push({ field, message });
  const W = (field, message) => warnings.push({ field, message });
  const blank = (v) => v === '' || v === null || v === undefined;
  const num = (field, label, { required = false, min = -Infinity, max = Infinity, integer = false } = {}) => {
    const v = r[field];
    if (blank(v)) { if (required) E(field, `Please enter your ${label}.`); return NaN; }
    const n = Number(v);
    if (!isFinite(n)) { E(field, `${label[0].toUpperCase() + label.slice(1)} must be a number.`); return NaN; }
    if (n < min || n > max) { E(field, `${label[0].toUpperCase() + label.slice(1)} must be between ${min.toLocaleString('en-US')} and ${max.toLocaleString('en-US')}.`); return NaN; }
    if (integer && !Number.isInteger(n)) W(field, `${label[0].toUpperCase() + label.slice(1)} will be rounded to a whole number.`);
    return n;
  };
  const age = num('currentAge', 'current age', { required: true, min: 18, max: 100, integer: true });
  const ret = num('retirementAge', 'retirement age', { min: 18, max: 100, integer: true });
  const le = num('lifeExpectancy', 'life expectancy', { min: 19, max: 120, integer: true });
  num('medicareAge', 'Medicare start age', { min: 18, max: 65, integer: true });
  num('spouseMedicareAge', 'spouse Medicare start age', { min: 18, max: 65, integer: true });
  num('annualSpending', 'yearly spending in retirement', { required: true, min: 0, max: 1e7 });
  for (const [f, label] of [['traditionalBalance', 'traditional IRA/401(k) balance'], ['rothBalance', 'Roth balance'],
    ['taxableBalance', 'taxable account balance'], ['taxableCostBasis', 'taxable cost basis'], ['hsaBalance', 'HSA balance']]) {
    num(f, label, { min: 0, max: 1e8 });
  }
  for (const [f, label] of [['grossIncome', 'current income'], ['ssAnnualBenefit', 'Social Security benefit'],
    ['pensionIncome', 'pension income'], ['customConversion', 'custom conversion amount']]) {
    num(f, label, { min: 0, max: 1e8 });
  }
  const contrib = r.annualContributions || {};
  for (const k of ['traditional', 'roth', 'taxable', 'hsa']) {
    const v = contrib[k];
    if (!blank(v) && (!isFinite(Number(v)) || Number(v) < 0)) E(`annualContributions.${k}`, 'Contributions must be zero or more.');
  }
  /* No HSA contributions once on Medicare (IRS Pub. 969); the projection stops them at the Medicare start age. */
  const medicareStart = blank(r.medicareAge) ? 65 : Number(r.medicareAge);
  if (Number(contrib.hsa) > 0 && isFinite(ret) && isFinite(medicareStart) && medicareStart < ret) {
    W('annualContributions.hsa', `HSA contributions stop at age ${medicareStart}, when your Medicare starts: the law does not allow them once you are on Medicare, so the plan leaves them out from then on.`);
  }
  const ssStart = num('ssStartAge', 'Social Security start age', { min: 62, max: 70, integer: true });
  const widowed = r.filingStatus === 'widowed' || r.widowed === true;
  let survivorStart = NaN;
  if (widowed) {
    num('survivorBenefit', 'survivor benefit', { min: 0, max: 1e8 });
    num('lateSpouseStartAge', "late spouse's Social Security start age", { min: 62, max: 70, integer: true });
    num('lateSpouseBirthYear', "late spouse's year of birth", { min: 1900, max: 2030, integer: true });
  }
  if (widowed || r.filingStatus === 'marriedFilingJointly') {
    survivorStart = num('survivorStartAge', 'survivor benefit start age', { min: 60, max: 70, integer: true });
  }
  if (Array.isArray(r.incomeStreams)) {
    r.incomeStreams.forEach((x, i) => {
      if (!x || typeof x !== 'object') return;
      const label = typeof x.name === 'string' && x.name.trim() ? x.name.trim() : `income ${i + 1}`;
      const f = (k) => `incomeStreams.${i}.${k}`;
      const amt = Number(x.amount);
      if (!blank(x.amount) && (!isFinite(amt) || amt < 0 || amt > 1e7)) E(f('amount'), `${label}: the yearly amount must be between 0 and 10,000,000.`);
      const st = blank(x.startAge) ? NaN : Number(x.startAge);
      if (!blank(x.startAge) && (!isFinite(st) || st < 0 || st > 120)) E(f('startAge'), `${label}: the start age must be between 0 and 120.`);
      if (!blank(x.endAge)) {
        const en = Number(x.endAge);
        if (!isFinite(en) || en < 0 || en > 121) E(f('endAge'), `${label}: the age it stops must be between 0 and 121.`);
        else if (isFinite(st) && en <= st) E(f('endAge'), `${label}: the age it stops must be after the age it starts.`);
      }
      if (x.taxable === 'partial' && !blank(x.taxablePercent)) {
        const pc = Number(x.taxablePercent);
        if (!isFinite(pc) || pc < 0 || pc > 100) E(f('taxablePercent'), `${label}: the taxable share must be between 0% and 100%.`);
      }
      if (x.cola === 'custom' && !blank(x.colaRate)) {
        const cr = Number(x.colaRate);
        if (!isFinite(cr) || cr < 0 || cr > 15) E(f('colaRate'), `${label}: the yearly increase must be between 0% and 15%.`);
      }
      if (x.owner === 'spouse' && r.filingStatus !== 'marriedFilingJointly') W(f('owner'), `${label} is marked as your spouse's, but you are not filing jointly, so we treat it as yours.`);
    });
  }
  num('stateTaxRateOverride', 'state tax rate', { min: 0, max: 20 });
  num('preRetirementGrowth', 'growth rate', { min: -10, max: 30 });
  num('rothGrowth', 'Roth growth rate', { min: -10, max: 30 });
  num('taxableGrowth', 'taxable growth rate', { min: -10, max: 30 });
  num('dividendYield', 'dividend yield', { min: 0, max: 10 });
  num('taxExemptInterest', 'tax-exempt interest', { min: 0, max: 1e7 });
  num('magiTwoYearsAgo', 'income two years ago', { min: 0, max: 1e8 });
  num('magiLastYear', 'income last year', { min: 0, max: 1e8 });
  if (Number(r.taxExemptInterest) > 0 && !(Number(r.taxableBalance) > 0)) {
    W('taxExemptInterest', 'Tax-exempt interest is treated as part of your taxable account’s return, and that account is empty, so it is left out. Include the bonds in your taxable account balance.');
  }
  num('inflationRate', 'inflation rate', { min: 0, max: 15 });
  num('bracketInflation', 'bracket inflation rate', { min: 0, max: 15 });
  num('heirTaxRate', "heirs' tax rate", { min: 0, max: 60 });

  if (isFinite(age) && isFinite(le) && le <= age) E('lifeExpectancy', 'Life expectancy must be higher than your current age.');
  /* Earnings test: a benefit drawn before full retirement age while still
     working is partly withheld; the projection does not model it. */
  if (td && td.ssClaiming && isFinite(age) && isFinite(ret) && Number(r.grossIncome) > 0) {
    const birthYear = new Date().getFullYear() - age;
    const earningsTest = (field, claimAge, fraMonths, what) => {
      if (isFinite(claimAge) && claimAge < ret && claimAge * 12 < fraMonths) {
        W(field, `You plan to draw ${what} from ${claimAge} while still working until ${ret}. Before full retirement age Social Security withholds part of a benefit when you earn more than its yearly limit (and raises the benefit later to make up for it); the projection does not model that.`);
      }
    };
    earningsTest('ssStartAge', ssStart, fullRetirementAgeMonths(td, birthYear), 'Social Security');
    if (widowed) earningsTest('survivorStartAge', survivorStart, survivorFullRetirementAgeMonths(td, birthYear), 'the survivor benefit');
  }
  if (isFinite(age) && isFinite(ret) && ret > age && !(Number(r.grossIncome) > 0)) {
    W('grossIncome', `You plan to work until ${ret} but entered no income. The projection assumes your pay covers your spending until then, so with no income it treats those years as tax-free room to convert and overstates the plan. Enter your income, or if you have stopped working set your retirement age to your current age.`);
  }
  if (isFinite(age) && isFinite(ret) && ret < age) W('retirementAge', 'Retirement age is before your current age — we’ll treat you as already retired.');
  const basis = Number(r.taxableCostBasis), bal = Number(r.taxableBalance) || 0;
  if (!blank(r.taxableCostBasis) && isFinite(basis) && basis > bal) {
    W('taxableCostBasis', 'Cost basis is higher than the account balance; we’ll use the balance instead.');
  }
  if (r.filingStatus === 'marriedFilingJointly') {
    const sAge = num('spouseAge', "spouse's age", { required: true, min: 18, max: 110, integer: true });
    const sLe = num('spouseLifeExpectancy', "spouse's life expectancy", { min: 19, max: 120, integer: true });
    num('spouseSsBenefit', "spouse's Social Security benefit", { min: 0, max: 1e8 });
    num('spouseSsStartAge', "spouse's Social Security start age", { min: 62, max: 70, integer: true });
    if (isFinite(sAge) && isFinite(sLe) && sLe <= sAge) E('spouseLifeExpectancy', "Spouse's life expectancy must be higher than their current age.");
    if (isFinite(age) && isFinite(le) && isFinite(sAge) && isFinite(sLe) && (le - age) < (sLe - sAge)) {
      W('lifeExpectancy', 'This model assumes you outlive your spouse. Because your spouse is expected to live longer, the projection keeps you alive until your spouse’s life expectancy.');
    }
  }
  return { errors, warnings };
}

/**
 * Other income paid in one projection year. ctx: { age, sAge, spouseAlive,
 * startYear, year }. A stream is paid while its owner's age is at or past
 * startAge and below endAge (a spouse's stream also only while they are
 * alive), grown from today's dollars at its own cost-of-living rate.
 * Returns { taxable, pensionTaxable, taxFree, ssOwn, ssSpouse, total, items }:
 * taxable is ordinary income (fully-taxable streams and the taxable share of
 * partly-taxable ones), pensionTaxable the part of it from pension streams,
 * taxFree the rest of those, ssOwn/ssSpouse the streams taxed
 * like Social Security (added to the benefits, by owner).
 */
function incomeStreamsAt(inp, ctx) {
  const out = { taxable: 0, pensionTaxable: 0, taxFree: 0, ssOwn: 0, ssSpouse: 0, total: 0, items: [] };
  for (const st of inp.incomeStreams || []) {
    const spouse = st.owner === 'spouse';
    if (spouse && (!ctx.spouseAlive || ctx.sAge === null || ctx.sAge === undefined)) continue;
    const ownerAge = spouse ? ctx.sAge : ctx.age;
    if (ownerAge < st.startAge || (st.endAge !== null && ownerAge >= st.endAge)) continue;
    const amount = indexAmount(st.amount, ctx.startYear, ctx.year, st.colaRate / 100);
    if (!(amount > 0)) continue;
    let taxablePart;
    if (st.taxable === 'socialSecurity') {
      if (spouse) out.ssSpouse += amount; else out.ssOwn += amount;
      taxablePart = null;
    } else {
      taxablePart = st.taxable === 'partial' ? amount * st.taxablePercent / 100 : amount;
      out.taxable += taxablePart;
      if (st.kind === 'pension') out.pensionTaxable += taxablePart;
      out.taxFree += amount - taxablePart;
    }
    out.total += amount;
    out.items.push({ name: st.name, kind: st.kind, owner: st.owner, amount, taxablePart, taxable: st.taxable, taxablePercent: st.taxablePercent });
  }
  return out;
}

/* ============================================================
   PROJECTION ENGINE
   ============================================================ */
/**
 * Year-by-year simulation of one strategy.
 * @param rawInputs form inputs
 * @param scenario 'noConversion' | 'optimized' | 'custom'
 * @param opts { targetBracketRate, customConversion, taxPaymentSource
 *               ('taxable'|'conversion'), irmaaMode ('ignore'|'avoid'), startYear }
 * @param td compiled tax data
 */
function runProjection(rawInputs, scenario, opts, td) {
  const o = opts || {};
  const inp = normalizeInputs(rawInputs, td);
  const startYear = o.startYear || new Date().getFullYear();
  const targetBracketRate = o.targetBracketRate != null ? o.targetBracketRate : 0.24;
  const customConversion = Math.max(0, Number(o.customConversion) || 0);
  const payFromConversion = o.taxPaymentSource === 'conversion';
  const irmaaMode = o.irmaaMode === 'avoid' ? 'avoid' : 'ignore';

  const infl = inp.inflationRate / 100;
  const bInfl = inp.bracketInflation / 100;
  const pen = td.penalties;
  const startedMFJ = inp.filingStatus === 'marriedFilingJointly' && inp.spouseAge !== null;
  const birthYear = startYear - inp.currentAge;
  const ssPlan = socialSecurityPlan(td, inp, startYear);
  const lastAge = startedMFJ
    ? Math.max(inp.lifeExpectancy, inp.spouseLifeExpectancy + (inp.currentAge - inp.spouseAge))
    : inp.lifeExpectancy;
  const earlyPenaltyApplies = (age) => age + 0.5 < pen.earlyDistributionAge; /* birthday assumed mid-year */
  /* Tax-exempt interest as a share of today's taxable balance: it is part of
     that account's return, so each year it follows the opening balance the way
     the dividends do (nothing once the account is spent, a little after a
     small refill). With no taxable balance there is nothing to earn it. */
  const muniYield = inp.taxableBalance > 0 ? Math.min(1, inp.taxExemptInterest / inp.taxableBalance) : 0;

  let filingStatus = inp.filingStatus;
  let tradBal = inp.traditionalBalance;
  let rothBal = inp.rothBalance;
  let taxBal = inp.taxableBalance;
  let taxBasis = inp.taxableCostBasis;
  let hsaBal = inp.hsaBalance;
  let cumulativeTax = 0;
  let cumulativeUnmet = 0;
  const magiHistory = [];
  const results = [];

  /* Roth layers (IRS ordering): contributions, then conversions FIFO, then earnings.
     Money already in the Roth at the start is treated as seasoned contributions. */
  let rothContributions = inp.rothBalance;
  let conversionLayers = [];

  function withdrawRoth(layers, amount, available, year, age) {
    let remaining = Math.min(Math.max(0, amount), Math.max(0, available));
    const withdrawn = remaining;
    let penalty = 0;
    const penaltyAge = earlyPenaltyApplies(age);
    const fromContrib = Math.min(remaining, layers.contributions);
    layers.contributions -= fromContrib;
    remaining -= fromContrib;
    for (const conv of layers.conversions) {
      if (remaining <= 0) break;
      const draw = Math.min(remaining, conv.remaining);
      conv.remaining -= draw;
      remaining -= draw;
      if (penaltyAge && (year - conv.year) < pen.rothConversionSeasoningYears) penalty += draw * pen.earlyDistributionRate;
    }
    /* Earnings taken before 59 1/2 are a non-qualified distribution: taxed as
       ordinary income as well as penalized (IRC 408A(d)). */
    const earnings = penaltyAge ? Math.max(0, remaining) : 0;
    if (earnings > 0) penalty += earnings * pen.earlyDistributionRate;
    return { withdrawn, penalty, earnings };
  }

  for (let k = 0; k <= lastAge - inp.currentAge; k++) {
    const year = startYear + k;
    const age = inp.currentAge + k;
    const sAge = inp.spouseAge !== null ? inp.spouseAge + k : null;
    const spouseAlive = startedMFJ && sAge <= inp.spouseLifeExpectancy;
    if (startedMFJ && !spouseAlive) filingStatus = 'single';
    const isMFJ = filingStatus === 'marriedFilingJointly';
    const spouseForTax = isMFJ ? sAge : null;
    const working = age < inp.retirementAge;

    /* 1. RMD from last year's ending balance */
    const rmd = requiredMinimumDistribution(td, age, birthYear, tradBal, spouseAlive ? sAge : null);

    /* 2. Growth. The growth rate is a total return for every account; in the
       taxable account the dividend part is paid out (taxed this year) and
       reinvested, so it also adds to cost basis. */
    const dividends = taxBal * Math.min(inp.dividendYield, Math.max(0, inp.taxableGrowth)) / 100;
    const taxExemptInterest = taxBal * muniYield;
    tradBal *= 1 + inp.preRetirementGrowth / 100;
    rothBal *= 1 + inp.rothGrowth / 100;
    taxBal *= 1 + inp.taxableGrowth / 100;
    /* Reinvested dividends and tax-exempt interest were paid out (the
       interest untaxed), so both add to basis and are not taxed again as gains. */
    taxBasis += dividends + taxExemptInterest;
    hsaBal *= 1 + inp.preRetirementGrowth / 100;

    /* 3. Contributions while working (traditional + HSA are pre-tax). HSA
       contributions are not allowed once on Medicare, so they stop at the
       Medicare start age. Contributions and the salary are entered in today's
       dollars and rise with inflation, like spending and the brackets. */
    let pretax = 0;
    if (working) {
      const c = {};
      for (const key of Object.keys(inp.annualContributions)) c[key] = indexAmount(inp.annualContributions[key], startYear, year, infl);
      const hsaContribution = age >= inp.medicareAge ? 0 : c.hsa;
      tradBal += c.traditional;
      rothBal += c.roth;
      rothContributions += c.roth;
      taxBal += c.taxable;
      taxBasis += c.taxable;
      hsaBal += hsaContribution;
      pretax = c.traditional + hsaContribution;
    }

    /* 5. Income */
    const salary = working ? indexAmount(inp.grossIncome, startYear, year, infl) : 0;
    const wages = Math.max(0, salary - pretax);
    /* Other income streams (pension, disability...). The fully taxable part
       is ordinary income ("pension" below); streams taxed like Social
       Security join the benefits of their owner. */
    const other = incomeStreamsAt(inp, { age, sAge, spouseAlive, startYear, year });
    const pension = other.taxable;
    /* The user's benefit is the larger of their own and any survivor benefit
       (a late spouse's record, or the spouse's after the projected death). */
    const ss = ssPlan.at(k);
    const ownSs = ss.paid + other.ssOwn, spouseSs = ss.spouse + other.ssSpouse;
    const ssIncome = ownSs + spouseSs;
    /* A state that taxes Social Security but leaves out each person's benefits
       from an age (Colorado, 65): the share of this year's benefits that is out. */
    const ssExemptAge = inp.state && inp.state.socialSecurityExemption ? inp.state.socialSecurityExemption.fromAge : null;
    const ssExemptShare = ssExemptAge === null || !(ssIncome > 0) ? 0
      : ((age >= ssExemptAge ? ownSs : 0) + (spouseAlive && sAge >= ssExemptAge ? spouseSs : 0)) / ssIncome;

    /* 6. IRMAA for this year (MAGI from two years ago) */
    const medicarePeople = (age >= inp.medicareAge ? 1 : 0) + (isMFJ && sAge >= inp.spouseMedicareAge ? 1 : 0);
    const lookback = td.irmaa.lookbackYears;
    const spendingTarget = working ? 0 : indexAmount(inp.annualSpending, startYear, year, infl);
    const tradAvailable = Math.max(0, tradBal - rmd);
    const stateBrackets = inp.stateBrackets
      ? adjustedBrackets(inp.stateBrackets, td.statesYear, stateFilingStatus(filingStatus), year, bInfl)
      : null;
    const seniorAge = inp.state && inp.state.seniorCredit ? inp.state.seniorCredit.fromAge : null;
    const stateSeniors = seniorAge === null ? 0 : (age >= seniorAge ? 1 : 0) + (isMFJ && sAge >= seniorAge ? 1 : 0);
    const stateAllow = inp.state ? stateAllowances(td, inp.state, filingStatus, year, bInfl, stateSeniors) : null;

    const taxParams = (conv, w) => ({
      filingStatus, year, age, spouseAge: spouseForTax,
      wages, pension, statePension: other.pensionTaxable, iraDistributions: rmd + conv + w.fromTrad, rothConversion: conv, hsaTaxable: w.fromHSA,
      rothEarnings: w.rothEarnings || 0,
      ssBenefits: ssIncome, dividends, capitalGains: w.gains, taxExemptInterest,
      stateRate: inp.stateTaxRate, stateBrackets, stateTaxesSocialSecurity: inp.stateTaxesSocialSecurity, stateSsExemptShare: ssExemptShare,
      stateDeduction: stateAllow ? stateAllow.deduction : null, stateCredit: stateAllow ? stateAllow.credit : 0,
      stateRetirementExclusion: inp.state ? inp.state.retirementExclusion : null,
      bracketInflation: bInfl
    });

    /* IRMAA: two-year lookback. The thresholds are those of the filing
       status on the return SSA looks at (a surviving spouse is judged on the
       joint return for two years). Before history exists, this year's income
       without this year's conversion is the stand-in. */
    const irmaaFor = (w) => {
      if (medicarePeople <= 0) return { magi: null, surcharge: { annual: 0, tier: 0, tierLabel: 'None' } };
      const past = magiHistory.length >= lookback ? magiHistory[magiHistory.length - lookback] : null;
      /* Before the projection has history, use the income the user entered for the
         years before it (IRMAA looks back two years); without it, this year's
         income without the conversion stands in. */
      const known = past ? null : inp.priorMagi[magiHistory.length - lookback + 2];
      const magi = past ? past.magi : (known != null ? known : computeYearTax(td, taxParams(0, w)).magi);
      const status = past ? past.filingStatus : filingStatus;
      return { magi, surcharge: irmaaSurcharge(td, magi, status, year, bInfl, infl, medicarePeople) };
    };

    /* Without a conversion this year (the baseline, or a plan's year with
       nothing to convert): once withdrawals are penalty-free, spend the
       traditional account before the Roth (the usual order). A year with a
       conversion fills the bracket with it, so it spends the Roth first. A
       plan that never converts is therefore identical to the baseline. */
    const usualOrder = (conv) => !(conv > 0) && !earlyPenaltyApplies(age);

    /* 7. Cash flow for a given conversion: spending + taxes, drawn from the
       accounts in order. Iterated to a fixed point because withdrawals create
       taxable income, which changes the tax. With the conversion held fixed
       the iteration is monotone (more tax -> more withdrawals -> more tax),
       so it converges in a few steps. */
    /* While working, the paycheck covers the tax on the wages (and the
       taxable account's dividends) and any Medicare surcharge. The extra tax
       from a conversion, an RMD, Social Security or other income is paid from
       that income (the rest is saved in the taxable account) or from the
       accounts (or withheld), like any other year. */
    const noWithdrawals = { fromTaxable: 0, gains: 0, basisOut: 0, fromRoth: 0, fromTrad: 0, fromHSA: 0, rothEarnings: 0 };
    let paycheckCovered = null;
    const paycheckTax = () => {
      if (paycheckCovered === null) {
        const wagesOnly = { ...taxParams(0, noWithdrawals), iraDistributions: 0, rothConversion: 0, pension: 0, statePension: 0, ssBenefits: 0 };
        paycheckCovered = computeYearTax(td, wagesOnly).incomeTax + irmaaFor(noWithdrawals).surcharge.annual;
      }
      return paycheckCovered;
    };
    /* Income that arrives as cash and pays for spending and taxes first:
       benefits, other income and the RMD (in working years too). */
    const cash = rmd + ssIncome + pension + other.taxFree;

    const settle = (conv, tradBeforeRoth = usualOrder(conv)) => {
      let w = { ...noWithdrawals };
      let tax, irmaa = { annual: 0, tier: 0, tierLabel: 'None' }, irmaaMagi = null;
      let rothPenalty = 0, tradPenalty = 0, hsaPenalty = 0, withholdPenalty = 0, taxFromConversion = 0;
      let unmet = 0, surplus = 0, layers = null;

      for (let iter = 0; iter < 60; iter++) {
        tax = computeYearTax(td, taxParams(conv, w));
        const ir = irmaaFor(w);
        irmaa = ir.surcharge; irmaaMagi = ir.magi;
        tradPenalty = earlyPenaltyApplies(age) ? w.fromTrad * pen.earlyDistributionRate : 0;
        hsaPenalty = age < pen.hsaPenaltyFreeAge ? w.fromHSA * pen.hsaNonMedicalRate : 0;
        const taxesDue = tax.incomeTax + irmaa.annual + tradPenalty + hsaPenalty + rothPenalty + withholdPenalty;

        if (working && conv <= 0 && cash <= 0) break; /* taxes come out of the paycheck */

        /* What must be paid: everything when retired; while working only the
           tax beyond the paycheck's share. */
        const owed = Math.max(0, taxesDue - (working ? paycheckTax() : 0));

        /* Paying tax "from the conversion" = withholding: that slice never
           reaches the Roth and is an early distribution if under 59 1/2. */
        const prevTFC = taxFromConversion;
        taxFromConversion = payFromConversion && conv > 0 ? Math.min(owed, conv) : 0;
        withholdPenalty = earlyPenaltyApplies(age) ? taxFromConversion * pen.earlyDistributionRate : 0;

        /* Benefits, other income and the RMD pay first (while working the
           salary covers spending, so they only pay tax); the rest is saved. */
        let need = spendingTarget + owed - taxFromConversion - cash;
        surplus = Math.max(0, -need);
        need = Math.max(0, need);

        const prev = w;
        w = { ...noWithdrawals };
        w.fromTaxable = Math.min(need, taxBal);
        if (w.fromTaxable > 0 && taxBal > 0) {
          /* Average cost: the withdrawal takes its share of the basis. Basis
             above the balance (an unrealized loss) is kept, so a later
             recovery is not taxed; realized losses are not deducted. */
          w.basisOut = taxBasis * (w.fromTaxable / taxBal);
          w.gains = Math.max(0, w.fromTaxable - w.basisOut);
        }
        need -= w.fromTaxable;

        const drawTrad = () => {
          w.fromTrad = Math.min(need, Math.max(0, tradAvailable - conv));
          need -= w.fromTrad;
        };
        if (tradBeforeRoth) drawTrad();

        layers = {
          contributions: rothContributions,
          conversions: conversionLayers.map(c => ({ ...c }))
        };
        const convIn = conv - taxFromConversion;
        if (convIn > 0) layers.conversions.push({ year, remaining: convIn });
        const roth = withdrawRoth(layers, need, rothBal + convIn, year, age);
        w.fromRoth = roth.withdrawn;
        w.rothEarnings = roth.earnings;
        rothPenalty = roth.penalty;
        need -= w.fromRoth;

        if (!tradBeforeRoth) drawTrad();
        w.fromHSA = Math.min(need, hsaBal);
        need -= w.fromHSA;
        unmet = need;

        const moved = Math.abs(w.fromTaxable - prev.fromTaxable) + Math.abs(w.fromRoth - prev.fromRoth)
          + Math.abs(w.fromTrad - prev.fromTrad) + Math.abs(w.fromHSA - prev.fromHSA)
          + Math.abs(w.rothEarnings - prev.rothEarnings) + Math.abs(taxFromConversion - prevTFC);
        if (iter > 0 && moved < 0.5) break;
      }

      /* Final tax with the settled withdrawals */
      tax = computeYearTax(td, taxParams(conv, w));
      tradPenalty = earlyPenaltyApplies(age) ? w.fromTrad * pen.earlyDistributionRate : 0;
      hsaPenalty = age < pen.hsaPenaltyFreeAge ? w.fromHSA * pen.hsaNonMedicalRate : 0;
      return { w, tax, irmaa, irmaaMagi, rothPenalty, tradPenalty, hsaPenalty, withholdPenalty, taxFromConversion, unmet, surplus, layers };
    };

    /* Largest conversion x in [0, max] with f(x) <= limit (f nondecreasing). */
    const solveMax = (f, limit, max) => {
      if (f(0) > limit) return 0;
      if (f(max) <= limit) return max;
      let lo = 0, hi = max;
      for (let i = 0; i < 40 && hi - lo > 0.5; i++) {
        const mid = (lo + hi) / 2;
        if (f(mid) <= limit) lo = mid; else hi = mid;
      }
      return lo;
    };

    /* Fill ordinary taxable income to the top of the target bracket. Each
       trial conversion is settled with its own withdrawals, so the income
       from any IRA spending withdrawals it displaces is accounted for. */
    let irmaaLimited = false; /* the conversion stopped at the IRMAA threshold, short of the bracket top */
    const optimizedConversion = () => {
      if (tradAvailable <= 0) return 0;
      const ceiling = bracketCeiling(getBrackets(td, filingStatus, year, bInfl), targetBracketRate);
      /* Trials all use the conversion-year order, zero included, so they stay comparable */
      let conv = solveMax((x) => settle(x, false).tax.ordinaryTaxableIncome, ceiling, tradAvailable);
      /* Optionally stay under the next Medicare IRMAA threshold (hit 2 years later) */
      const futureMedicare = (age + lookback >= inp.medicareAge) || (isMFJ && sAge + lookback >= inp.spouseMedicareAge);
      if (irmaaMode === 'avoid' && conv > 0 && futureMedicare) {
        const magiAt = (x) => settle(x, false).tax.magi;
        const base = magiAt(0);
        const next = irmaaThresholds(td, filingStatus, year + lookback, bInfl).find(t => t >= base);
        if (next !== undefined && magiAt(conv) > next - IRMAA_CUSHION) {
          conv = Math.min(conv, solveMax(magiAt, next - IRMAA_CUSHION, conv));
          irmaaLimited = true;
        }
      }
      return conv < MIN_CONVERSION ? 0 : conv;
    };

    let conv = 0;
    const mayConvert = !working || inp.convertWhileWorking;
    if (mayConvert && scenario === 'custom') conv = Math.min(indexAmount(customConversion, startYear, year, infl), tradAvailable);
    if (mayConvert && scenario === 'optimized') conv = optimizedConversion();

    const settled = settle(conv);
    const { w, tax, irmaa, irmaaMagi, rothPenalty, tradPenalty, hsaPenalty, withholdPenalty, taxFromConversion, unmet, surplus, layers } = settled;
    const earlyWithdrawalPenalty = tradPenalty + withholdPenalty;
    const totalTax = tax.incomeTax + irmaa.annual + earlyWithdrawalPenalty + hsaPenalty + rothPenalty;
    cumulativeTax += totalTax;
    cumulativeUnmet += unmet;
    magiHistory.push({ magi: tax.magi, filingStatus });

    /* 8. Apply the year's flows */
    tradBal = Math.max(0, tradBal - rmd - conv - w.fromTrad);
    const convIn = conv - taxFromConversion;
    rothBal = Math.max(0, rothBal + convIn - w.fromRoth);
    if (layers) {
      rothContributions = layers.contributions;
      conversionLayers = layers.conversions.filter(c => c.remaining > 0.005);
    } else if (convIn > 0) {
      conversionLayers.push({ year, remaining: convIn });
    }
    taxBal = Math.max(0, taxBal - w.fromTaxable + surplus);
    taxBasis = taxBal > 0.005 ? Math.max(0, taxBasis - w.basisOut + surplus) : 0;
    hsaBal = Math.max(0, hsaBal - w.fromHSA);

    const heir = inp.heirTaxRate / 100;
    const afterTaxEstate = rothBal + taxBal + (tradBal + hsaBal) * (1 - heir);

    /* Spendable wealth: what the accounts are worth to the owner (or the
       surviving spouse) if drawn down from here. The traditional balance and
       the taxable account's unrealized gains are taken in equal parts over
       DRAWDOWN_YEARS, on top of this year's Social Security, pension and
       dividends, at this year's filing status, ages and (indexed) brackets;
       the extra federal, state, capital-gains, NIIT and IRMAA cost of those
       withdrawals is the drawdown tax. Roth and HSA money is counted in full. */
    const drawdownTax = (() => {
      const gains = Math.max(0, taxBal - taxBasis);
      if (tradBal + gains <= 0) return 0;
      const params = (ira, cg) => ({ ...taxParams(0, noWithdrawals), wages: 0, iraDistributions: ira, rothConversion: 0, hsaTaxable: 0, capitalGains: cg });
      const without = computeYearTax(td, params(0, 0));
      const withDraw = computeYearTax(td, params(tradBal / DRAWDOWN_YEARS, gains / DRAWDOWN_YEARS));
      const irmaaOf = (t) => irmaaSurcharge(td, t.magi, filingStatus, year, bInfl, infl, medicarePeople).annual;
      const perYear = (withDraw.incomeTax - without.incomeTax) + (irmaaOf(withDraw) - irmaaOf(without));
      return Math.min(tradBal + gains, Math.max(0, perYear * DRAWDOWN_YEARS));
    })();
    const spendableWealth = tradBal + rothBal + taxBal + hsaBal - drawdownTax;
    results.push({
      year, age, spouseAge: sAge, spouseAlive, filingStatus, working,
      tradBal, rothBal, taxBal, taxBasis, hsaBal,
      salary, wages, pension, ssIncome, ssOwn: ss.own, ssSurvivor: ss.survivor, ssSource: ss.source, taxableSS: tax.taxableSS, rmd,
      otherIncome: other.total, otherIncomeTaxable: other.taxable, otherIncomeTaxFree: other.taxFree,
      otherIncomeLikeSS: other.ssOwn + other.ssSpouse, incomeStreams: other.items,
      paycheckTax: working ? Math.min(totalTax, paycheckTax()) : 0,
      conversionAmount: conv, taxFromConversion,
      taxableWithdrawal: w.fromTaxable, rothWithdrawal: w.fromRoth, rothEarningsTaxed: w.rothEarnings,
      tradWithdrawal: w.fromTrad, hsaWithdrawal: w.fromHSA,
      dividendIncome: dividends, taxExemptInterest, realizedCapGains: w.gains,
      agi: tax.agi, stdDeduction: tax.stdDeduction, seniorBonus: tax.seniorBonus,
      taxableIncome: tax.taxableIncome, ordinaryTaxableIncome: tax.ordinaryTaxableIncome,
      federalTax: tax.federalTax, capGainsTax: tax.cgTax, niit: tax.niit, stateTax: tax.stateTax,
      earlyWithdrawalPenalty, hsaPenalty, rothPenalty,
      irmaaSurcharge: irmaa.annual, irmaaTier: irmaa.tierLabel, irmaaMagi, medicarePeople,
      totalTax, cumulativeTax, marginalRate: tax.marginalRate,
      spendingTarget, unmetSpending: unmet, surplusReinvested: surplus,
      bracketFill: tax.bracketFill, taxDetail: tax,
      totalEstate: tradBal + rothBal + taxBal + hsaBal,
      afterTaxEstate, cumulativeUnmet, netPosition: afterTaxEstate - cumulativeUnmet,
      drawdownTax, spendableWealth,
      isConversionYear: conv > 0,
      irmaaLimited: conv > 0 && irmaaLimited,
      isRMDYear: rmd > 0
    });
  }
  return results;
}

/* ============================================================
   OPTIMIZER & SUMMARY METRICS
   ============================================================ */
const lastRow = (s) => s[s.length - 1];

/**
 * The heirs' measure of a strategy: what's left for them after tax at the
 * end, minus any spending the plan could not pay for along the way.
 */
function strategyScore(scenario) {
  return lastRow(scenario).netPosition;
}

/**
 * Total tax over the projection in today's dollars: federal and state income
 * tax, capital-gains tax, NIIT, Medicare IRMAA surcharges and penalties.
 * Each year's tax is deflated by the inflation rate before it is added.
 */
function lifetimeTax(scenario, inflationRate) {
  const f = 1 + (inflationRate || 0) / 100;
  return scenario.reduce((sum, r, i) => sum + r.totalTax / Math.pow(f, i), 0);
}

/** Spending the plan could not pay for, over the projection, in today's dollars. */
function unmetSpendingTotal(scenario, inflationRate) {
  const f = 1 + (inflationRate || 0) / 100;
  return scenario.reduce((sum, r, i) => sum + r.unmetSpending / Math.pow(f, i), 0);
}

/**
 * The figures the goals are judged on, for one strategy. lifetimeTax,
 * unmetSpending, spendableWealth and drawdownTax are in today's dollars;
 * afterTaxEstate and netPosition are the end-of-plan figures as projected.
 */
function planMetrics(scenario, inflationRate) {
  const last = lastRow(scenario);
  const n = scenario.length - 1;
  const today = (v) => v / Math.pow(1 + (inflationRate || 0) / 100, n);
  const out = scenario.find(r => r.unmetSpending > 1);
  return {
    lifetimeTax: lifetimeTax(scenario, inflationRate),
    unmetSpending: unmetSpendingTotal(scenario, inflationRate),
    spendableWealth: today(last.spendableWealth),
    drawdownTax: today(last.drawdownTax),
    afterTaxEstate: last.afterTaxEstate,
    netPosition: last.netPosition,
    runsOutAge: out ? out.age : null
  };
}

/**
 * Pick the winning plan for a goal. `candidates` are ordered from the least
 * to the most aggressive (lower bracket first; within a bracket, staying
 * under the IRMAA threshold before ignoring it), each carrying the fields of
 * planMetrics(). Ties (within a dollar) go to the earlier, less aggressive plan.
 *
 * 'heirs': the highest net position (after-tax estate less unpaid spending).
 * 'spendable': the most spendable wealth at the end, with a guard: a plan
 * that leaves spending unpaid never beats one that leaves less unpaid,
 * whatever its end value.
 *
 * Returns { index, passedOver }: passedOver lists the plans that would have
 * ended with more spendable wealth than the winner but were set aside by
 * the guard.
 */
function choosePlan(candidates, goal) {
  if (!candidates.length) return { index: -1, passedOver: [] };
  let best = 0;
  if (goal === 'heirs') {
    for (let i = 1; i < candidates.length; i++) {
      if (candidates[i].netPosition > candidates[best].netPosition + TIE_TOLERANCE) best = i;
    }
    return { index: best, passedOver: [] };
  }
  for (let i = 1; i < candidates.length; i++) {
    const c = candidates[i], b = candidates[best];
    if (c.unmetSpending < b.unmetSpending - TIE_TOLERANCE) best = i;
    else if (c.unmetSpending <= b.unmetSpending + TIE_TOLERANCE && c.spendableWealth > b.spendableWealth + TIE_TOLERANCE) best = i;
  }
  const winner = candidates[best];
  const passedOver = candidates
    .filter(c => c !== winner && c.spendableWealth > winner.spendableWealth + TIE_TOLERANCE && c.unmetSpending > winner.unmetSpending + TIE_TOLERANCE)
    .map(({ rate, irmaaMode, spendableWealth, lifetimeTax, unmetSpending, runsOutAge }) => ({ rate, irmaaMode, spendableWealth, lifetimeTax, unmetSpending, runsOutAge }));
  return { index: best, passedOver };
}

/**
 * Run the no-conversion baseline and the best conversion strategy.
 * targetBracket: 'auto' (try every bracket) or a rate like 0.24.
 * Each bracket is tried both ignoring and avoiding Medicare IRMAA
 * thresholds. goal (opts.goal, else the inputs' goal) decides the winner:
 * see choosePlan().
 */
function optimizeStrategy(rawInputs, td, opts) {
  const o = opts || {};
  const inp = normalizeInputs(rawInputs, td);
  const goal = GOALS.includes(o.goal) ? o.goal : inp.goal;
  const infl = inp.inflationRate;
  const startYear = o.startYear || new Date().getFullYear();
  const base = { taxPaymentSource: o.taxPaymentSource, startYear };
  const scenarioA = runProjection(rawInputs, 'noConversion', base, td);
  const rates = o.targetBracket === 'auto' || o.targetBracket === undefined
    ? TARGET_BRACKETS
    : [Number(o.targetBracket)];
  const candidates = [];
  for (const rate of rates) {
    for (const irmaaMode of ['avoid', 'ignore']) {
      const scen = runProjection(rawInputs, 'optimized', { ...base, targetBracketRate: rate, irmaaMode }, td);
      candidates.push({ rate, irmaaMode, scenario: scen, ...planMetrics(scen, infl) });
    }
  }
  const pick = choosePlan(candidates, goal);
  const best = candidates[pick.index];
  const scenarioC = o.customConversion > 0
    ? runProjection(rawInputs, 'custom', { ...base, customConversion: o.customConversion }, td)
    : null;
  return {
    goal,
    scenarioA,
    scenarioB: best.scenario,
    scenarioC,
    chosen: { rate: best.rate, irmaaMode: best.irmaaMode, auto: rates.length > 1, goal, passedOver: pick.passedOver },
    baseline: planMetrics(scenarioA, infl),
    candidates: candidates.map(({ scenario, ...c }, i) => ({ ...c, chosen: i === pick.index })),
    breakevenAge: findBreakevenAge(scenarioA, best.scenario, infl),
    socialSecurity: (({ widowed, married, own, spouse, survivor, deathAge }) => ({ widowed, married, own, spouse, survivor, deathAge }))(socialSecurityPlan(td, inp, startYear)),
    claiming: suggestSocialSecurityClaiming(rawInputs, td, { startYear })
  };
}

/** Running total of each year's tax in today's dollars. */
function cumulativeTaxToday(scenario, inflationRate) {
  const f = 1 + (inflationRate || 0) / 100;
  let sum = 0;
  return scenario.map((r, i) => (sum += r.totalTax / Math.pow(f, i)));
}

/**
 * Age from which strategy B's lifetime taxes (cumulative, today's dollars,
 * the same measure as lifetimeTax) stay at or below
 * strategy A's for every remaining year, after a stretch where B had paid
 * more (the up-front conversion taxes). null when B never paid more, or
 * still has paid more at the end of the projection.
 */
function findBreakevenAge(scenarioA, scenarioB, inflationRate) {
  const n = Math.min(scenarioA.length, scenarioB.length);
  const a = cumulativeTaxToday(scenarioA, inflationRate), b = cumulativeTaxToday(scenarioB, inflationRate);
  let lastBehind = -1;
  for (let i = 0; i < n; i++) if (b[i] > a[i] + 1) lastBehind = i;
  if (lastBehind < 0 || lastBehind === n - 1) return null;
  return scenarioA[lastBehind + 1].age;
}

/** Effective tax rate (% of AGI); 0 when AGI is negligible. */
function effectiveRate(row) {
  if (!row) return null;
  if (row.agi < 1000) return 0;
  return (row.totalTax / row.agi) * 100;
}

/** Plain-English facts about a result, for the default view. */
function summarizePlan(result, inflationRate) {
  const { scenarioA, scenarioB } = result;
  const deflate = (v, i) => v / Math.pow(1 + (inflationRate || 0) / 100, i);
  const convRows = scenarioB.map((r, i) => ({ r, i })).filter(x => x.r.conversionAmount > 0);
  const lastA = lastRow(scenarioA), lastB = lastRow(scenarioB), n = scenarioB.length - 1;
  const goal = result.goal === 'heirs' ? 'heirs' : 'spendable';
  const lifetimeTaxA = lifetimeTax(scenarioA, inflationRate), lifetimeTaxB = lifetimeTax(scenarioB, inflationRate);
  const unmetA = unmetSpendingTotal(scenarioA, inflationRate), unmetB = unmetSpendingTotal(scenarioB, inflationRate);
  /* What the plan gains under each goal, today's dollars */
  const estateGain = deflate(strategyScore(scenarioB) - strategyScore(scenarioA), n);
  const taxSaved = lifetimeTaxA - lifetimeTaxB;
  const spendableA = deflate(lastA.spendableWealth, n), spendableB = deflate(lastB.spendableWealth, n);
  const spendableGain = spendableB - spendableA;
  const gain = goal === 'heirs' ? estateGain : spendableGain;
  /* Spendable goal: a plan that leaves more spending unpaid than not
     converting is never worth it, whatever it ends with. */
  const shortOfMoney = goal === 'spendable' && unmetB > unmetA + TIE_TOLERANCE;
  const first = convRows[0];
  const extraTaxFirstYear = first ? deflate(first.r.totalTax - scenarioA[first.i].totalTax, first.i) : 0;
  const totalConvertedToday = convRows.reduce((s, x) => s + deflate(x.r.conversionAmount, x.i), 0);
  const runsOut = (s) => { const r = s.find(row => row.unmetSpending > 1); return r ? r.age : null; };
  const rmdStart = (s) => { const r = s.find(row => row.rmd > 0); return r ? { age: r.age, amount: r.rmd, idx: s.indexOf(r) } : null; };
  /* Which of the user's benefits is paid from which age (own / survivor), today's dollars */
  const ssSegments = [];
  scenarioB.forEach((r, i) => {
    const src = r.ssSource || 'none';
    if (src === 'none') return;
    const last = ssSegments[ssSegments.length - 1];
    if (!last || last.source !== src) ssSegments.push({ source: src, fromAge: r.age, amountToday: deflate(Math.max(r.ssOwn || 0, r.ssSurvivor || 0), i) });
  });
  return {
    goal,
    worthIt: convRows.length > 0 && gain > 500 && !shortOfMoney,
    shortOfMoney,
    gainToday: gain,
    taxSavedToday: taxSaved,
    estateGainToday: estateGain,
    spendableGainToday: spendableGain,
    /* Spendable wealth at the end and the drawdown tax inside it, today's dollars */
    spendableA, spendableB,
    drawdownTaxA: deflate(lastA.drawdownTax, n),
    drawdownTaxB: deflate(lastB.drawdownTax, n),
    drawdownYears: DRAWDOWN_YEARS,
    /* What is left at the end, today's dollars: before and after the heirs' tax */
    totalEstateA: deflate(lastA.totalEstate, n),
    totalEstateB: deflate(lastB.totalEstate, n),
    estateA: deflate(lastA.afterTaxEstate, n),
    estateB: deflate(lastB.afterTaxEstate, n),
    unmetA, unmetB,
    passedOver: result.chosen && result.chosen.passedOver ? result.chosen.passedOver : [],
    conversionYears: convRows.length,
    irmaaLimitedYears: convRows.filter(x => x.r.irmaaLimited).length,
    workingConversionYears: convRows.filter(x => x.r.working).length,
    firstConversion: first ? { year: first.r.year, age: first.r.age, amountToday: deflate(first.r.conversionAmount, first.i), extraTaxToday: extraTaxFirstYear } : null,
    lastConversion: convRows.length ? { year: lastRow(convRows).r.year, age: lastRow(convRows).r.age } : null,
    averageConversionToday: convRows.length ? totalConvertedToday / convRows.length : 0,
    totalConvertedToday,
    lifetimeTaxA, lifetimeTaxB,
    irmaaYearsA: scenarioA.filter(r => r.irmaaSurcharge > 0).length,
    irmaaYearsB: scenarioB.filter(r => r.irmaaSurcharge > 0).length,
    penaltyTotalB: scenarioB.reduce((s, r, i) => s + deflate(r.rothPenalty + r.earlyWithdrawalPenalty + r.hsaPenalty, i), 0),
    runsOutAgeA: runsOut(scenarioA),
    runsOutAgeB: runsOut(scenarioB),
    rmdStartA: rmdStart(scenarioA),
    rmdStartB: rmdStart(scenarioB),
    finalAge: lastB.age,
    breakevenAge: result.breakevenAge,
    ssSegments,
    socialSecurity: result.socialSecurity || null,
    claiming: result.claiming || null
  };
}

return {
  FILING_STATUSES, REQUIRED_ITEMS, TARGET_BRACKETS, GOALS, DRAWDOWN_YEARS, RATES_SCHEMA_VERSION, STALE_AFTER_DAYS,
  indexAmount, validateRates, formatRatesJson, ratesFreshness, isNewerRates, laggingItems, compileTaxData,
  getBrackets, getCapitalGainsBrackets, ordinaryIncomeTax, marginalRate, bracketFill, bracketCeiling,
  standardDeduction, seniorBonusDeduction, capitalGainsTax, netInvestmentIncomeTax,
  taxableSocialSecurity, stateAllowances, computeYearTax, irmaaSurcharge, irmaaThresholds,
  rmdStartAge, rmdDivisor, requiredMinimumDistribution, fullRetirementAgeMonths, ssClaimingFactor, ssSpousalFactor, spousalTopUp,
  survivorFullRetirementAgeMonths, ssSurvivorFactor, survivorBenefitAmount, socialSecurityPlan, suggestSocialSecurityClaiming,
  normalizeInputs, validateInputs, incomeStreamsAt, runProjection, optimizeStrategy, strategyScore, lifetimeTax, unmetSpendingTotal,
  planMetrics, choosePlan, cumulativeTaxToday, findBreakevenAge, effectiveRate, summarizePlan
};
});

import numbro from 'numbro';
import lang from 'numbro/languages/de-DE';
import { dateFunctions } from './date-functions';
import {
  evaluateFormula,
  type FormulaFunction,
  factorial,
  gamma,
} from './evaluator';

// Configure numbro support European number formats
numbro.registerLanguage(lang);
numbro.setLanguage('de-DE');

interface HandlebarsHelperOptions {
  data?: {
    root?: Record<string, any>;
  };
  hash?: Record<string, any>;
}

type SpreadsheetFunction = FormulaFunction;

function coerceToNumber(value: any): any {
  // Return numbers as-is
  if (typeof value === 'number') return value;

  // Only convert strings that look like numbers
  if (typeof value === 'string') {
    const trimmed = value.trim();

    // Empty strings stay as empty strings
    if (trimmed === '') return value;

    // Check if it looks like a date pattern (don't convert dates to numbers)
    const datePatterns = [
      /^\d{1,2}\.\d{1,2}\.\d{2,4}/, // German date: DD.MM.YYYY or D.M.YY
      /^\d{1,2}\/\d{1,2}\/\d{2,4}/, // US/European date: MM/DD/YYYY or DD/MM/YYYY
      /^\d{4}[-/]\d{1,2}[-/]\d{1,2}/, // ISO or Asian: YYYY-MM-DD or YYYY/MM/DD
    ];

    if (datePatterns.some((pattern) => pattern.test(trimmed))) {
      // This looks like a date, don't convert it
      return value;
    }

    // Check if it looks like a number (contains digits and valid separators)
    if (/^-?[\d\s.,]+$/.test(trimmed)) {
      const hasComma = trimmed.includes(',');
      const dotCount = (trimmed.match(/\./g) || []).length;

      // If no comma and at most one dot, try US/internal decimal format first
      // This handles cases like "1.2", "1.25", "1.234" which should be decimals
      // when the platform stores numbers internally with dot as decimal separator
      if (!hasComma && dotCount <= 1) {
        const parsed = Number.parseFloat(trimmed);
        if (!Number.isNaN(parsed)) {
          return parsed;
        }
      }

      // Handle space separators manually (numbro doesn't support them in de-DE)
      let normalized = trimmed;

      // If it has spaces and comma as decimal, convert spaces to dots for numbro
      if (/\s/.test(trimmed) && /,\d+$/.test(trimmed)) {
        normalized = trimmed.replace(/\s/g, '.');
      }

      // Use numbro with German locale for European format support
      // This handles: "1.234,56", "1,2", "1.234.567,89", etc.
      const result = numbro.unformat(normalized);
      return Number.isNaN(result) ? value : result;
    }

    // Not number-like, return original string
    return value;
  }

  // For other types, return as-is
  return value;
}

const FX: Record<string, SpreadsheetFunction> = {
  ABS: (v: number): number => Math.abs(Number(v)),

  AND: (...args: any[]): boolean => args.every((arg) => !!arg),

  AVERAGE: (...args: number[]): number => {
    const numbers = args.map(Number).filter((n) => !Number.isNaN(n));
    return numbers.length > 0
      ? numbers.reduce((a, b) => a + b, 0) / numbers.length
      : 0;
  },

  CEIL: (v: number): number => Math.ceil(Number(v)),

  FLOOR: (v: number): number => Math.floor(Number(v)),

  IF: (condition: any, valueIfTrue: any, valueIfFalse: any): any =>
    condition ? valueIfTrue : valueIfFalse,

  MAX: (...args: number[]): number =>
    Math.max(...args.map(Number).filter((n) => !Number.isNaN(n))),

  MIN: (...args: number[]): number =>
    Math.min(...args.map(Number).filter((n) => !Number.isNaN(n))),

  NOT: (condition: any): boolean => !condition,

  OR: (...args: any[]): boolean => args.some((arg) => !!arg),

  RAND: (): number => Math.random(),

  ROUND: (v: number, places: number = 0): number => {
    const factor = 10 ** Number(places);
    return Math.round(Number(v) * factor) / factor;
  },

  SUM: (...args: number[]): number =>
    args.reduce((sum, val) => sum + Number(val || 0), 0),
};

// Lowercase math functions kept for compatibility with earlier versions
const MATH: Record<string, SpreadsheetFunction> = {
  ...Object.fromEntries(
    (
      [
        'abs',
        'acos',
        'acosh',
        'asin',
        'asinh',
        'atan',
        'atan2',
        'atanh',
        'cbrt',
        'ceil',
        'cos',
        'cosh',
        'exp',
        'expm1',
        'floor',
        'hypot',
        'log10',
        'log1p',
        'log2',
        'pow',
        'round',
        'sign',
        'sin',
        'sinh',
        'sqrt',
        'tan',
        'tanh',
        'trunc',
      ] as const
    ).map((name) => [
      name,
      (...args: any[]) => (Math[name] as SpreadsheetFunction)(...args),
    ]),
  ),
  fac: factorial,
  gamma,
  if: FX.IF,
  indexOf: (target: any, list: any): number => {
    if (!Array.isArray(list) && typeof list !== 'string') {
      throw new Error('Second argument to indexOf is not a string or array');
    }
    return list.indexOf(target);
  },
  join: (separator: any, list: any): string => {
    if (!Array.isArray(list)) {
      throw new Error('Second argument to join is not an array');
    }
    return list.join(separator);
  },
  length: (v: any): number => (Array.isArray(v) ? v : String(v)).length,
  lg: (v: number): number => Math.log10(v),
  ln: (v: number): number => Math.log(v),
  log: (v: number): number => Math.log(v),
  max: (...args: any[]): number => Math.max(...args.flat()),
  min: (...args: any[]): number => Math.min(...args.flat()),
  pyt: (...args: number[]): number => Math.hypot(...args),
  random: (max?: number): number => Math.random() * (max || 1),
  roundTo: (v: number, places?: number): number => FX.ROUND(v, places),
};

// The only functions a formula can call. No prototype, so lookups by name can
// never reach anything inherited.
const FUNCTIONS: Record<string, SpreadsheetFunction> = Object.freeze(
  Object.assign(Object.create(null), MATH, FX, dateFunctions),
);

// Math functions that can be written without parentheses: `sqrt 16`
const PREFIX_FUNCTIONS: ReadonlySet<string> = new Set([
  'abs',
  'acos',
  'acosh',
  'asin',
  'asinh',
  'atan',
  'atanh',
  'cbrt',
  'ceil',
  'cos',
  'cosh',
  'exp',
  'expm1',
  'floor',
  'length',
  'lg',
  'ln',
  'log',
  'log10',
  'log1p',
  'log2',
  'round',
  'sign',
  'sin',
  'sinh',
  'sqrt',
  'tan',
  'tanh',
  'trunc',
]);

function calc(
  this: any,
  expr: string,
  options?: HandlebarsHelperOptions,
): string | number {
  try {
    const result = evaluateFormula(String(expr), {
      // named arguments first, then the current context, then the root data
      scopes: [options?.hash, this, options?.data?.root],
      functions: FUNCTIONS,
      prefixFunctions: PREFIX_FUNCTIONS,
      normalize: coerceToNumber,
    });

    return result == null || result === undefined ? '' : result;
  } catch (err) {
    if (options?.hash && 'default' in options.hash) {
      return options.hash.default;
    }

    if ((err as Error).message.includes('undefined variable')) {
      return '';
    }

    throw new Error(`calc: ${(err as Error).message}`);
  }
}

export default calc;

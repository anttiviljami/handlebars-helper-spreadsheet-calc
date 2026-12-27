import Handlebars from 'handlebars';
import { afterEach, describe, expect, it } from 'vitest';
import calc from './calc';

Handlebars.registerHelper('calc', calc);

const render = (expr: string, context: Record<string, any> = {}): string =>
  Handlebars.compile('{{{calc expr}}}')({ ...context, expr });

const context = {
  s: 'text',
  a: { b: 2 },
  list: [1, 2],
  fn: () => 'called',
  nested: { fn: () => 'called' },
};

describe('security', () => {
  afterEach(() => {
    expect(({} as any).polluted).toBeUndefined();
  });

  it('should not run JavaScript through the Function constructor', () => {
    // returned 42 in 0.2.1 and earlier
    const formula =
      "o = constructor; d = o.getOwnPropertyDescriptor(o.getPrototypeOf(ABS), 'constructor'); f = d.value; g = f('return 40 + 2'); g()";
    expect(() => render(formula, context)).toThrow(/parse error/);
  });

  it.each([
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
    '__proto__',
    'a.constructor',
    'a.__proto__',
    'a.toString',
    'a.hasOwnProperty',
    's.constructor',
    's.sub',
    'list.constructor',
    'list.map',
    'ABS',
    'DATEADD',
    'fn',
    'nested.fn',
  ])('should not expose inherited properties or functions: %s', (expr) => {
    expect(render(expr, context)).toBe('');
  });

  it.each([
    'constructor(1)',
    'toString()',
    'hasOwnProperty("a")',
    '__proto__()',
    'fn()',
    'a.b()',
    'nested.fn()',
    'ABS.call(1)',
    '(ABS)(1)',
    'IF(1, ABS, 2)(3)',
    '[ABS][0](1)',
  ])('should only call allowlisted functions by name: %s', (expr) => {
    let result = '';
    try {
      result = render(expr, context);
    } catch (err) {
      expect((err as Error).message).toMatch(/^calc: parse error/);
    }
    expect(result).toBe('');
  });

  it('should treat own properties with dangerous names as missing', () => {
    const data = JSON.parse('{"a": {"__proto__": {"x": 1}, "constructor": 2}}');
    expect(render('a.__proto__', data)).toBe('');
    expect(render('a.constructor', data)).toBe('');
  });

  it.each([
    'x = 5',
    'x = 5; x',
    'f(x) = x * 2; f(4)',
    'a.polluted = 1',
    '1; 2',
    "'a' || 'b'",
    '1 in list',
    'a => a',
    '`x`',
    'new Date()',
    'a["b"] = 1',
    '{}',
  ])('should reject syntax beyond plain formulas: %s', (expr) => {
    expect(() => render(expr, context)).toThrow(/^calc: /);
  });

  it('should not index objects by string', () => {
    expect(render("a['constructor']", context)).toBe('');
    // index is coerced to an integer, as before: list[0]
    expect(render("list['constructor']", context)).toBe('1');
  });

  it('should bound expression size and nesting', () => {
    expect(() => render(`1${' + 1'.repeat(5000)}`)).toThrow(/too long/);
    expect(() => render(`${'('.repeat(500)}1${')'.repeat(500)}`)).toThrow(
      /nested too deeply/,
    );
    expect(() => render(`${'-'.repeat(500)}1`)).toThrow(/nested too deeply/);
    expect(render('200!')).toBe('Infinity');
  });

  it('should keep legitimate formulas working', () => {
    const data = {
      contract: { monthly_price: 49.9, start_date: '2027-01-07' },
      order: { net_amount: '1.234,56' },
    };
    expect(render('ROUND(contract.monthly_price * 12, 2)', data)).toBe('598.8');
    expect(render('ROUND(order.net_amount * 1.19, 2)', data)).toBe('1469.13');
    expect(render("DATEADD(contract.start_date, 14, 'days')", data)).toBe(
      '2027-01-21',
    );
    expect(render('2 > 1 and not false ? max(1, 2) : pow(2, 3)')).toBe('2');
    expect(render('-2 ^ 2 + 3!')).toBe('2');
    expect(render('[10, 20][1] + PI - PI')).toBe('20');
  });
});

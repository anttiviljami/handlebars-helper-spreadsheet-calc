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
    expect(render('o = constructor; o', context)).toBe('');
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
      expect((err as Error).message).toMatch(/^calc: /);
    }
    expect(result).toBe('');
  });

  it('should treat own properties with dangerous names as missing', () => {
    const data = JSON.parse('{"a": {"__proto__": {"x": 1}, "constructor": 2}}');
    expect(render('a.__proto__', data)).toBe('');
    expect(render('a.constructor', data)).toBe('');
  });

  it.each([
    'a.polluted = 1',
    'a.b = 1',
    'list[0] = 1',
    '1 = 2',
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

  it.each([
    'g = fn; g(1)',
    'g = nested.fn; g(1)',
    'map(fn, list)',
    'fold(fn, 0, list)',
    'filter(nested.fn, list)',
    'map(constructor, list)',
    'x = 5; x(1)',
    'a(1)',
  ])('should not call anything from the data: %s', (expr) => {
    let called = false;
    const data = {
      ...context,
      fn: () => {
        called = true;
      },
      nested: {
        fn: () => {
          called = true;
        },
      },
    };
    let result = '';
    try {
      result = render(expr, data);
    } catch (err) {
      expect((err as Error).message).toMatch(/^calc: /);
    }
    expect(result).toBe('');
    expect(called).toBe(false);
  });

  it.each([
    'ABS.name',
    'ABS.constructor',
    'ABS.call',
    'g = ABS; g.constructor',
    'f(x) = x; f.constructor',
    'f(x) = x; f.params',
    'f(x) = x; f.body',
    'f(x) = x; f',
    'f(x) = x',
    '[ABS, MAX][0]',
    'map',
  ])('should keep functions opaque: %s', (expr) => {
    expect(render(expr, context)).toBe('');
  });

  it('should keep assignments inside one call', () => {
    const data = { a: { b: 2 }, x: 1 };
    expect(render('x = 5; a = 7; x + a', data)).toBe('12');
    expect(render('x + a.b', data)).toBe('3');
    expect(data).toEqual({ a: { b: 2 }, x: 1 });
    expect(
      render('__proto__ = 5; constructor = 6; __proto__ + constructor'),
    ).toBe('11');
  });

  it('should stop formulas that do too much work', () => {
    expect(() => render('f(x) = f(x); f(1)')).toThrow(/nested too deeply/);
    expect(() =>
      render('f(x) = x > 0 ? f(x - 1) + f(x - 1) : 0; f(90)'),
    ).toThrow(/too many steps/);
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

  it('should keep the formula features of 0.2.1 working', () => {
    const data = { nums: ['-1,5', 2], items: [{ price: '2,5' }, { price: 4 }] };
    expect(render('x = 5; x * 2')).toBe('10');
    expect(render('f(x) = x * 2; f(4)')).toBe('8');
    expect(render('f(x, y) = x + y; g(x) = f(x, 1) * 2; g(2)')).toBe('6');
    expect(render('fold(MAX, 0, map(ABS, nums))', data)).toBe('2');
    expect(render('map(f(x) = x * 2, [1, 2])')).toBe('2,4');
    expect(render('filter(f(x) = x > 1, [1, 2, 3])')).toBe('2,3');
    expect(render('fold(f(a, x) = a + x.price, 0, items)', data)).toBe('6.5');
    expect(render('join("-", nums)', data)).toBe('-1.5-2');
    expect(render('indexOf(2, [1, 2])')).toBe('1');
    expect(render('length(items)', data)).toBe('2');
    expect(render('length "abc"')).toBe('3');
    expect(render('sqrt 16 + abs -2')).toBe('6');
    expect(render('round 2.5')).toBe('3');
    expect(render('gamma(5) + 3!')).toBe('30');
    expect(render('(y = 2; y ^ 3)')).toBe('8');
    expect(render('g = ABS; g(-2)')).toBe('2');
  });
});

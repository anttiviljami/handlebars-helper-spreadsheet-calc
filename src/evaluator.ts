/**
 * A small, self-contained formula evaluator.
 *
 * Security properties (see SECURITY.md):
 * - Formulas are parsed into a data-only AST and interpreted. Nothing is ever
 *   compiled to JavaScript (no eval, no Function constructor).
 * - The only JavaScript functions a formula can run are the ones in a fixed
 *   allowlist. A formula can name them and pass them to map/fold/filter, but
 *   it only ever holds an opaque handle, never the function itself.
 * - Functions defined in a formula (`f(x) = x * 2`) are pieces of the AST, run
 *   by this interpreter.
 * - Variables and members are read as own properties of plain data only.
 *   Inherited properties (constructor, __proto__, toString, ...) are not
 *   reachable. Assignment writes to a table that lives for one call; it can
 *   never change the data.
 * - Work is bounded: formula length, nesting, call depth and the number of
 *   evaluation steps are all capped.
 */

export type FormulaFunction = (...args: any[]) => any;

export interface EvaluateOptions {
  /** Data scopes, highest priority first */
  scopes: unknown[];
  /** Allowlisted functions, looked up by exact name */
  functions: Record<string, FormulaFunction>;
  /** Functions that can also be written without parentheses: `sqrt 16` */
  prefixFunctions?: ReadonlySet<string>;
  /** Applied to every scalar read from the scopes */
  normalize?: (value: any) => any;
}

const MAX_EXPRESSION_LENGTH = 10_000;
const MAX_NESTING_DEPTH = 100;
const MAX_CALL_DEPTH = 100;
const MAX_STEPS = 1_000_000;

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CONSTANTS: Record<string, unknown> = Object.assign(Object.create(null), {
  true: true,
  false: false,
  PI: Math.PI,
  E: Math.E,
});

type TokenType = 'number' | 'string' | 'name' | 'op' | 'eof';

interface Token {
  type: TokenType;
  value: any;
  pos: number;
}

type Node =
  | { type: 'literal'; value: unknown }
  | { type: 'array'; items: Node[] }
  | { type: 'variable'; name: string }
  | { type: 'member'; object: Node; key: string }
  | { type: 'index'; object: Node; index: Node }
  | { type: 'call'; name: string; args: Node[]; builtin?: boolean }
  | { type: 'assign'; name: string; value: Node }
  | { type: 'define'; name: string; params: string[]; body: Node }
  | { type: 'sequence'; statements: Node[] }
  | { type: 'unary'; op: string; arg: Node }
  | { type: 'binary'; op: string; left: Node; right: Node }
  | { type: 'conditional'; test: Node; yes: Node; no: Node };

const NUMBER_RE =
  /(?:0[xX][0-9a-fA-F]+|0[bB][01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
const NAME_RE = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
const OPERATORS = [
  '==',
  '!=',
  '=',
  ';',
  '>=',
  '<=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '^',
  '(',
  ')',
  '[',
  ']',
  ',',
  '.',
  '?',
  ':',
  '>',
  '<',
  '!',
];

const ESCAPES: Record<string, string> = {
  "'": "'",
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

function parseError(pos: number, message: string): Error {
  return new Error(`parse error [1:${pos + 1}]: ${message}`);
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let pos = 0;

  while (pos < input.length) {
    const ch = input[pos];

    if (/\s/.test(ch)) {
      pos++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const start = pos;
      let value = '';
      pos++;
      for (;;) {
        if (pos >= input.length) {
          throw parseError(start, 'Unterminated string');
        }
        const c = input[pos++];
        if (c === ch) break;
        if (c !== '\\') {
          value += c;
          continue;
        }
        const esc = input[pos++];
        if (esc === 'u') {
          const hex = input.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw parseError(pos, 'Illegal escape sequence');
          }
          value += String.fromCharCode(Number.parseInt(hex, 16));
          pos += 4;
        } else if (esc !== undefined && esc in ESCAPES) {
          value += ESCAPES[esc];
        } else {
          throw parseError(pos, 'Illegal escape sequence');
        }
      }
      tokens.push({ type: 'string', value, pos: start });
      continue;
    }

    NUMBER_RE.lastIndex = pos;
    const num = NUMBER_RE.exec(input);
    if (num) {
      tokens.push({ type: 'number', value: Number(num[0]), pos });
      pos += num[0].length;
      continue;
    }

    NAME_RE.lastIndex = pos;
    const name = NAME_RE.exec(input);
    if (name) {
      tokens.push({ type: 'name', value: name[0], pos });
      pos += name[0].length;
      continue;
    }

    const op = OPERATORS.find((candidate) => input.startsWith(candidate, pos));
    if (op) {
      tokens.push({ type: 'op', value: op, pos });
      pos += op.length;
      continue;
    }

    throw parseError(pos, `Unknown character "${ch}"`);
  }

  tokens.push({ type: 'eof', value: 'EOF', pos });
  return tokens;
}

class FormulaParser {
  private index = 0;
  private depth = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly prefixFunctions: ReadonlySet<string>,
  ) {}

  parse(): Node {
    const node = this.sequence();
    if (this.peek().type !== 'eof') {
      throw parseError(this.peek().pos, 'Expected EOF');
    }
    return node;
  }

  private peek(): Token {
    return this.tokens[this.index];
  }

  private isOp(value: string): boolean {
    const token = this.peek();
    return token.type === 'op' && token.value === value;
  }

  private isKeyword(value: string): boolean {
    const token = this.peek();
    return token.type === 'name' && token.value === value;
  }

  private acceptOp(value: string): boolean {
    if (!this.isOp(value)) return false;
    this.index++;
    return true;
  }

  private expectOp(value: string): void {
    if (!this.acceptOp(value)) {
      throw parseError(this.peek().pos, `Expected ${value}`);
    }
  }

  private nested(parse: () => Node): Node {
    if (++this.depth > MAX_NESTING_DEPTH) {
      throw parseError(this.peek().pos, 'Expression is nested too deeply');
    }
    const node = parse();
    this.depth--;
    return node;
  }

  /** One expression: what an argument, an array item or an index can be */
  private expression(): Node {
    return this.nested(() => this.assignment());
  }

  /** `a = 1; b = 2; a + b`: the value is the last statement's */
  private sequence(): Node {
    return this.nested(() => {
      const statements = [this.assignment()];
      while (this.acceptOp(';')) {
        if (this.peek().type === 'eof' || this.isOp(')')) break;
        statements.push(this.assignment());
      }
      return statements.length === 1
        ? statements[0]
        : { type: 'sequence', statements };
    });
  }

  /** `x = 5` and `f(x) = x * 2` */
  private assignment(): Node {
    const target = this.conditional();
    const token = this.peek();
    if (!this.acceptOp('=')) return target;

    const value = this.nested(() => this.assignment());
    if (target.type === 'variable') {
      return { type: 'assign', name: target.name, value };
    }
    if (target.type === 'call' && !target.builtin) {
      const params = target.args.map((arg) => {
        if (arg.type !== 'variable') {
          throw parseError(token.pos, 'Expected a parameter name');
        }
        return arg.name;
      });
      return { type: 'define', name: target.name, params, body: value };
    }
    throw parseError(token.pos, 'Expected a variable for assignment');
  }

  private conditional(): Node {
    const test = this.or();
    if (!this.acceptOp('?')) return test;
    const yes = this.nested(() => this.conditional());
    this.expectOp(':');
    const no = this.nested(() => this.conditional());
    return { type: 'conditional', test, yes, no };
  }

  private or(): Node {
    let left = this.and();
    while (this.isKeyword('or')) {
      this.index++;
      left = { type: 'binary', op: 'or', left, right: this.and() };
    }
    return left;
  }

  private and(): Node {
    let left = this.comparison();
    while (this.isKeyword('and')) {
      this.index++;
      left = { type: 'binary', op: 'and', left, right: this.comparison() };
    }
    return left;
  }

  private binaryLevel(operators: string[], next: () => Node): Node {
    let left = next();
    for (;;) {
      const token = this.peek();
      if (token.type !== 'op' || !operators.includes(token.value)) return left;
      this.index++;
      left = { type: 'binary', op: token.value, left, right: next() };
    }
  }

  private comparison(): Node {
    return this.binaryLevel(['==', '!=', '>=', '<=', '>', '<'], () =>
      this.additive(),
    );
  }

  private additive(): Node {
    return this.binaryLevel(['+', '-'], () => this.multiplicative());
  }

  private multiplicative(): Node {
    return this.binaryLevel(['*', '/', '%'], () => this.unary());
  }

  private unary(): Node {
    const token = this.peek();
    const isSign =
      token.type === 'op' && (token.value === '-' || token.value === '+');
    // `not(x)` and `not x` are both the operator
    if (isSign || this.isKeyword('not')) {
      if (++this.depth > MAX_NESTING_DEPTH) {
        throw parseError(token.pos, 'Expression is nested too deeply');
      }
      this.index++;
      const node: Node = { type: 'unary', op: token.value, arg: this.unary() };
      this.depth--;
      return node;
    }
    // `sqrt 16`: a math function without parentheses takes the next operand
    if (
      token.type === 'name' &&
      this.prefixFunctions.has(token.value) &&
      this.startsOperand(this.tokens[this.index + 1])
    ) {
      this.index++;
      const arg = this.nested(() => this.unary());
      return { type: 'call', name: token.value, args: [arg], builtin: true };
    }
    return this.power();
  }

  private startsOperand(token: Token): boolean {
    if (token.type === 'number' || token.type === 'string') return true;
    if (token.type === 'name')
      return token.value !== 'and' && token.value !== 'or';
    return token.type === 'op' && (token.value === '-' || token.value === '+');
  }

  private power(): Node {
    const left = this.postfix();
    if (!this.acceptOp('^')) return left;
    // right-associative, binds tighter than a leading sign: -2 ^ 2 == -4
    return { type: 'binary', op: '^', left, right: this.unary() };
  }

  private postfix(): Node {
    let node = this.primary();
    for (;;) {
      if (this.acceptOp('.')) {
        const token = this.peek();
        if (token.type !== 'name') {
          throw parseError(token.pos, 'Expected property name');
        }
        this.index++;
        node = { type: 'member', object: node, key: token.value };
      } else if (this.acceptOp('[')) {
        const index = this.expression();
        this.expectOp(']');
        node = { type: 'index', object: node, index };
      } else if (this.acceptOp('!')) {
        node = { type: 'unary', op: '!', arg: node };
      } else {
        return node;
      }
    }
  }

  private list(close: string): Node[] {
    const items: Node[] = [];
    if (this.acceptOp(close)) return items;
    do {
      items.push(this.expression());
    } while (this.acceptOp(','));
    this.expectOp(close);
    return items;
  }

  private primary(): Node {
    const token = this.peek();
    this.index++;

    if (token.type === 'number' || token.type === 'string') {
      return { type: 'literal', value: token.value };
    }

    if (token.type === 'name') {
      if (this.acceptOp('(')) {
        return { type: 'call', name: token.value, args: this.list(')') };
      }
      if (token.value in CONSTANTS) {
        return { type: 'literal', value: CONSTANTS[token.value] };
      }
      return { type: 'variable', name: token.value };
    }

    if (token.type === 'op' && token.value === '(') {
      const node = this.sequence();
      this.expectOp(')');
      return node;
    }

    if (token.type === 'op' && token.value === '[') {
      return { type: 'array', items: this.list(']') };
    }

    throw parseError(token.pos, `Unexpected ${token.value}`);
  }
}

const hasOwn = (obj: object, key: string): boolean =>
  // biome-ignore lint/suspicious/noPrototypeBuiltins: Object.hasOwn needs ES2022, we target ES2020
  Object.prototype.hasOwnProperty.call(obj, key);

function isReadable(obj: unknown, key: string): obj is Record<string, any> {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    !BLOCKED_KEYS.has(key) &&
    hasOwn(obj, key)
  );
}

const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028,
  771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

function gamma(value: any): number {
  const n = Number(value);
  if (Number.isInteger(n)) {
    if (n <= 0)
      return Number.isFinite(n) ? Number.POSITIVE_INFINITY : Number.NaN;
    if (n > 171) return Number.POSITIVE_INFINITY;
    let result = 1;
    for (let i = 2; i < n; i++) result *= i;
    return result;
  }
  if (n < 0.5) return Math.PI / (Math.sin(Math.PI * n) * gamma(1 - n));
  if (n >= 171.35) return Number.POSITIVE_INFINITY;

  const x = n - 1;
  const t = x + 7.5;
  let sum = LANCZOS[0];
  for (let i = 1; i < LANCZOS.length; i++) sum += LANCZOS[i] / (x + i);
  return Math.sqrt(2 * Math.PI) * t ** (x + 0.5) * Math.exp(-t) * sum;
}

function factorial(value: any): number {
  return gamma(Number(value) + 1);
}

/** An opaque handle to something a formula can call. It has no properties. */
class Callable {
  toString(): string {
    return '';
  }
}

interface Lambda {
  params: string[];
  body: Node;
}

// What a handle stands for is kept outside of it, where a formula cannot look
const BUILTINS = new WeakMap<Callable, FormulaFunction>();
const LAMBDAS = new WeakMap<Callable, Lambda>();

const HIGHER_ORDER = new Set(['map', 'fold', 'filter']);

class Interpreter {
  /** Variables and functions the formula itself defined. Lives for one call. */
  private locals = new Map<string, unknown>();
  private handles = new Map<string, Callable>();
  private steps = 0;
  private callDepth = 0;

  constructor(private readonly options: EvaluateOptions) {}

  /** Reads an own data property. Functions are never exposed as values. */
  private read(obj: Record<string, any>, key: string): unknown {
    return this.clean(obj[key]);
  }

  private clean(value: unknown): unknown {
    if (typeof value === 'function') return undefined;
    if (Array.isArray(value)) return value.map((item) => this.clean(item));
    if (value !== null && typeof value === 'object') return value;
    return this.options.normalize ? this.options.normalize(value) : value;
  }

  private inData(name: string): boolean {
    return this.options.scopes.some((scope) => isReadable(scope, name));
  }

  private builtin(name: string): FormulaFunction | undefined {
    const { functions } = this.options;
    const fn = hasOwn(functions, name) ? functions[name] : undefined;
    return typeof fn === 'function' ? fn : undefined;
  }

  private variable(name: string): unknown {
    if (this.locals.has(name)) return this.locals.get(name);

    for (const scope of this.options.scopes) {
      if (isReadable(scope, name)) return this.read(scope, name);
    }

    // a bare function name, to hand to map/fold/filter
    const fn = this.builtin(name);
    if (fn) {
      let handle = this.handles.get(name);
      if (!handle) {
        handle = Object.freeze(new Callable());
        BUILTINS.set(handle, fn);
        this.handles.set(name, handle);
      }
      return handle;
    }

    throw new Error(`undefined variable: ${name}`);
  }

  private member(object: unknown, key: string): unknown {
    if (object === undefined || object === null) {
      throw new Error(`undefined variable: ${key}`);
    }
    if (object instanceof Callable) return undefined;
    return isReadable(object, key) ? this.read(object, key) : undefined;
  }

  private step(): void {
    if (++this.steps > MAX_STEPS) {
      throw new Error('formula takes too many steps');
    }
  }

  private invoke(callable: Callable, args: unknown[]): unknown {
    this.step();

    const fn = BUILTINS.get(callable);
    if (fn) return fn(...args);

    const lambda = LAMBDAS.get(callable);
    if (!lambda) throw new Error('not a function');
    if (this.callDepth >= MAX_CALL_DEPTH) {
      throw new Error('functions are nested too deeply');
    }

    // parameters and assignments inside the function stay inside it
    const outer = this.locals;
    this.locals = new Map(outer);
    lambda.params.forEach((param, i) => {
      this.locals.set(param, args[i]);
    });
    this.callDepth++;
    try {
      return this.evaluate(lambda.body);
    } finally {
      this.callDepth--;
      this.locals = outer;
    }
  }

  private higherOrder(name: string, args: unknown[]): unknown {
    const [fn] = args;
    const list = args[args.length - 1];
    if (!(fn instanceof Callable)) {
      throw new Error(`First argument to ${name} is not a function`);
    }
    if (!Array.isArray(list)) {
      throw new Error(`Last argument to ${name} is not an array`);
    }
    if (name === 'map') return list.map((x, i) => this.invoke(fn, [x, i]));
    if (name === 'filter') {
      return list.filter((x, i) => this.invoke(fn, [x, i]));
    }
    return list.reduce((acc, x, i) => this.invoke(fn, [acc, x, i]), args[1]);
  }

  private call(name: string, args: unknown[], builtinOnly = false): unknown {
    if (!builtinOnly && this.locals.has(name)) {
      const local = this.locals.get(name);
      if (local instanceof Callable) return this.invoke(local, args);
      throw new Error(`${name} is not a function`);
    }

    if (HIGHER_ORDER.has(name)) return this.higherOrder(name, args);

    const fn = this.builtin(name);
    if (fn) return fn(...args);

    if (this.inData(name)) throw new Error(`${name} is not a function`);
    // same wording as a missing variable: calc renders both as empty
    throw new Error(`undefined variable: ${name}`);
  }

  evaluate(node: Node): any {
    this.step();

    switch (node.type) {
      case 'literal':
        return node.value;
      case 'array':
        return node.items.map((item) => this.evaluate(item));
      case 'variable':
        return this.variable(node.name);
      case 'member':
        return this.member(this.evaluate(node.object), node.key);
      case 'index': {
        const object = this.evaluate(node.object);
        // numeric index only, same as before: a[i | 0]
        return this.member(object, String(this.evaluate(node.index) | 0));
      }
      case 'call':
        return this.call(
          node.name,
          node.args.map((arg) => this.evaluate(arg)),
          node.builtin,
        );
      case 'assign': {
        const value = this.evaluate(node.value);
        this.locals.set(node.name, value);
        return value;
      }
      case 'define': {
        const handle = Object.freeze(new Callable());
        LAMBDAS.set(handle, { params: node.params, body: node.body });
        this.locals.set(node.name, handle);
        return handle;
      }
      case 'sequence': {
        let result: unknown;
        for (const statement of node.statements) {
          result = this.evaluate(statement);
        }
        return result;
      }
      case 'conditional':
        return this.evaluate(node.test)
          ? this.evaluate(node.yes)
          : this.evaluate(node.no);
      case 'unary': {
        const value = this.evaluate(node.arg);
        if (node.op === '-') return -value;
        if (node.op === '+') return Number(value);
        if (node.op === '!') return factorial(value);
        return !value;
      }
      case 'binary':
        return this.binary(node.op, node.left, node.right);
    }
  }

  private binary(op: string, leftNode: Node, rightNode: Node): unknown {
    const left = this.evaluate(leftNode);
    if (op === 'and') return Boolean(left && this.evaluate(rightNode));
    if (op === 'or') return Boolean(left || this.evaluate(rightNode));

    const right = this.evaluate(rightNode);
    switch (op) {
      case '+':
        return Number(left) + Number(right);
      case '-':
        return left - right;
      case '*':
        return left * right;
      case '/':
        return left / right;
      case '%':
        return left % right;
      case '^':
        return left ** right;
      case '==':
        return left === right;
      case '!=':
        return left !== right;
      case '>':
        return left > right;
      case '<':
        return left < right;
      case '>=':
        return left >= right;
      case '<=':
        return left <= right;
      default:
        throw new Error(`unknown operator: ${op}`);
    }
  }
}

export function evaluateFormula(
  expression: string,
  options: EvaluateOptions,
): any {
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    throw new Error(
      `expression is too long (max ${MAX_EXPRESSION_LENGTH} characters)`,
    );
  }

  const ast = new FormulaParser(
    tokenize(expression),
    options.prefixFunctions ?? new Set(),
  ).parse();
  const result = new Interpreter(options).evaluate(ast);

  // never -0
  return result === 0 ? 0 : withoutCallables(result);
}

/** A formula's result is data: handles to functions are left out */
function withoutCallables(value: unknown): unknown {
  if (value instanceof Callable) return undefined;
  if (Array.isArray(value)) return value.map(withoutCallables);
  return value;
}

export { factorial, gamma };

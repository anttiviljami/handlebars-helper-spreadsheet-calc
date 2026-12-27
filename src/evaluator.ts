/**
 * A small, self-contained formula evaluator.
 *
 * Security properties (see SECURITY.md):
 * - Formulas are parsed into a data-only AST and interpreted. Nothing is ever
 *   compiled to JavaScript (no eval, no Function constructor).
 * - Only functions from a fixed allowlist can be called, and only by name.
 *   A value can never be called, and a function can never become a value.
 * - Variables and members are read as own properties of plain data only.
 *   Inherited properties (constructor, __proto__, toString, ...) are not
 *   reachable.
 * - The language has no assignment, no function definitions and no loops, so
 *   evaluation time is bounded by the length of the formula.
 */

export type FormulaFunction = (...args: any[]) => any;

export interface EvaluateOptions {
  /** Data scopes, highest priority first */
  scopes: unknown[];
  /** Allowlisted functions, looked up by exact name */
  functions: Record<string, FormulaFunction>;
  /** Applied to every scalar read from the scopes */
  normalize?: (value: any) => any;
}

const MAX_EXPRESSION_LENGTH = 10_000;
const MAX_NESTING_DEPTH = 100;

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
  | { type: 'call'; name: string; args: Node[] }
  | { type: 'unary'; op: string; arg: Node }
  | { type: 'binary'; op: string; left: Node; right: Node }
  | { type: 'conditional'; test: Node; yes: Node; no: Node };

const NUMBER_RE =
  /(?:0[xX][0-9a-fA-F]+|0[bB][01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
const NAME_RE = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
const OPERATORS = [
  '==',
  '!=',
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

  constructor(private readonly tokens: Token[]) {}

  parse(): Node {
    const node = this.expression();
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

  private expression(): Node {
    if (++this.depth > MAX_NESTING_DEPTH) {
      throw parseError(this.peek().pos, 'Expression is nested too deeply');
    }
    const node = this.conditional();
    this.depth--;
    return node;
  }

  private conditional(): Node {
    const test = this.or();
    if (!this.acceptOp('?')) return test;
    const yes = this.expression();
    this.expectOp(':');
    const no = this.expression();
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
    return this.power();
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
      const node = this.expression();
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

function factorial(value: any): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return Number.NaN;
  if (n > 170) return Number.POSITIVE_INFINITY;
  let result = 1;
  for (let i = 2; i <= n; i++) result *= i;
  return result;
}

class Interpreter {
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

  private variable(name: string): unknown {
    for (const scope of this.options.scopes) {
      if (isReadable(scope, name)) return this.read(scope, name);
    }
    throw new Error(`undefined variable: ${name}`);
  }

  private member(object: unknown, key: string): unknown {
    if (object === undefined || object === null) {
      throw new Error(`undefined variable: ${key}`);
    }
    return isReadable(object, key) ? this.read(object, key) : undefined;
  }

  private call(name: string, args: unknown[]): unknown {
    const { functions } = this.options;
    const fn = hasOwn(functions, name) ? functions[name] : undefined;
    if (typeof fn !== 'function') {
      // same wording as a missing variable: calc renders both as empty
      throw new Error(`undefined variable: ${name}`);
    }
    return fn(...args);
  }

  evaluate(node: Node): any {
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
        );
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

  const ast = new FormulaParser(tokenize(expression)).parse();
  const result = new Interpreter(options).evaluate(ast);

  return typeof result === 'function' ? undefined : result;
}

export { factorial };

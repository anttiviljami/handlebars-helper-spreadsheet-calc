# Security Policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

- Preferred: [report it privately on GitHub](https://github.com/anttiviljami/handlebars-helper-spreadsheet-calc/security/advisories/new)
- Or email the maintainer: viljami@viljami.io

Include the formula or input that triggers the problem, the version you use,
and what you expected to happen. A harmless proof of concept (for example a
formula that returns `42`) is enough.

This project has a single maintainer and no SLA. Expect a first reply within
about a week. Fixes are released as a new npm version and credited in the
release notes unless you ask otherwise. Please give a reasonable time to fix
before you publish details.

## Supported versions

Only the latest release on npm gets security fixes.

| Version   | Status                                                                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| >= 0.3.0  | Supported                                                                                                                                   |
| <= 0.2.1  | **Vulnerable**, see [GHSA-c9mw-5m5w-5rpc](https://github.com/anttiviljami/handlebars-helper-spreadsheet-calc/security/advisories/GHSA-c9mw-5m5w-5rpc) |

## Threat model

### What the helper does

`{{calc "<formula>"}}` evaluates a spreadsheet-style formula against the
Handlebars context and returns a number, string or boolean. Typical hosts are
servers that render templates written by their users (documents, emails,
titles), often in a process shared by many tenants.

### Trust boundaries

| Input                                   | Trusted? | Notes                                                      |
| --------------------------------------- | -------- | ---------------------------------------------------------- |
| Formula string                          | **No**   | Assume an attacker writes it                               |
| Values in the context / named arguments | **No**   | Treated as data only, never executed                       |
| Shape of the context object             | Host     | The host decides which data a template can see             |
| Code that registers the helper          | Yes      | The host application                                       |

### What an attacker must not be able to do

1. Run code in the host process (JavaScript, shell, `require`, `process`).
2. Read anything other than the data passed to the template (environment
   variables, globals, prototypes, functions).
3. Change state that outlives the call (prototype pollution, mutating the
   context, globals).
4. Keep the process busy out of proportion to the length of the formula.

### How the helper holds these

- **Own interpreter.** Formulas are parsed into a data-only syntax tree and
  interpreted (`src/evaluator.ts`). Nothing is compiled to JavaScript: no
  `eval`, no `Function`, no third-party expression engine.
- **Calls go to an allowlist.** The only JavaScript functions a formula can
  run are the documented ones. A formula can name one and pass it to
  `map`/`fold`/`filter`, but it only holds an opaque handle with no
  properties. Function values in the template data read as missing and are
  never called.
- **Formula-defined functions are data.** `f(x) = x * 2` stores a piece of the
  syntax tree that this interpreter runs. It is not a JavaScript function.
- **Data access is own-property only.** Variables, `a.b` and `a[0]` read own
  properties of the context. Inherited properties (`constructor`, `toString`,
  ...) are not reachable; `__proto__`, `constructor` and `prototype` are
  refused even as own keys.
- **Writes stay inside one call.** `x = 5` writes to a table that exists for
  one `calc` call. Members cannot be assigned (`a.b = 1` is a syntax error),
  so a formula cannot change the context or anything else.
- **Bounded work.** Formulas are limited to 10,000 characters, 100 levels of
  nesting, 100 levels of function calls and 1,000,000 evaluation steps.
  Recursion and `map` over large lists stop at these limits with an error.

### Out of scope (the host's job)

- Which data is put in the template context. A formula can read every own
  property of it, so do not pass secrets or other tenants' data.
- Escaping the output. The result is a plain value; Handlebars escapes it with
  `{{ }}` and does not with `{{{ }}}`.
- Other helpers and Handlebars itself (use a current version and keep
  prototype access restrictions at their defaults).
- Limits on template size, render time and how many `calc` calls one template
  makes.
- Context objects with getters or proxies: reading an own property runs the
  host's own getter code.
- `RAND()` is not cryptographically secure. `NOW()` and `TODAY()` reveal the
  server clock.

### Past issues

- **[GHSA-c9mw-5m5w-5rpc](https://github.com/anttiviljami/handlebars-helper-spreadsheet-calc/security/advisories/GHSA-c9mw-5m5w-5rpc):
  code execution via formula (critical), 0.2.1 and earlier.** Fixed in 0.3.0
  by replacing `expr-eval` with the interpreter described above. See the
  advisory for details and remediation.

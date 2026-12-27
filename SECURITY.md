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

| Version   | Status                                               |
| --------- | ---------------------------------------------------- |
| > 0.2.1   | Supported                                            |
| <= 0.2.1  | **Vulnerable** to code execution via formula, update |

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
- **Calls go to an allowlist.** Only the documented functions can be called,
  and only by name. A value can never be called and a function can never be
  returned, stored or passed as a value.
- **Data access is own-property only.** Variables, `a.b` and `a[0]` read own
  properties of the context. Inherited properties (`constructor`, `toString`,
  ...) are not reachable; `__proto__`, `constructor` and `prototype` are
  refused even as own keys; function values read as missing.
- **No writes.** The language has no assignment, no function definitions and
  no statements, so a formula cannot change the context or anything else.
- **Bounded work.** There are no loops or recursion in the language. Formulas
  are limited to 10,000 characters and 100 levels of nesting, so evaluation
  time is linear in formula length.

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

- **<= 0.2.1: code execution via formula (critical).** Formulas were evaluated
  by `expr-eval`, which resolved the bare name `constructor` to the `Object`
  function and allowed inherited member access, assignment and calling any
  value. A formula could reach the `Function` constructor and run JavaScript
  in the host process. Fixed by replacing `expr-eval` with the interpreter
  described above. Found by Suresh at epilot.

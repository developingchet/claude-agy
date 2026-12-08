import vm from 'node:vm';

import { hasNestedQuantifier } from './util.mjs';

const MAX_DEPTH = 32;
const MAX_ERRORS = 100;
const MAX_PATTERN_LENGTH = 512;
const REGEX_BACKREF_RE = /\\(?:[1-9]\d*|k<[^>]+>)/;

// A schema `pattern` is a regular expression the caller supplies with
// --json-schema. isUnsafePattern refuses the common catastrophic forms but not
// all of them (`^(a|a)*b$` backtracks exponentially), so each pattern is
// compiled and run in its own context under a time limit rather than on the
// wrapper's thread, where one such pattern would stall the run.
const PATTERN_TIMEOUT_MS = 250;
const PATTERN_COMPILE = new vm.Script('void new RegExp(pattern)');
const PATTERN_TEST = new vm.Script('new RegExp(pattern).test(value)');

function pushError(errors, message) {
  if (errors.length < MAX_ERRORS) {
    errors.push(message);
  }
}

function isUnsafePattern(pattern) {
  if (pattern.length > MAX_PATTERN_LENGTH) return true;
  if (REGEX_BACKREF_RE.test(pattern)) return true;
  return hasNestedQuantifier(pattern);
}

/**
 * Run PATTERN_COMPILE or PATTERN_TEST for `pattern` under PATTERN_TIMEOUT_MS.
 *
 * @param {vm.Script} script
 * @param {string} pattern
 * @param {string} [value]
 * @returns {{ matched: boolean, timedOut: boolean, error: string | null }}
 */
function runPattern(script, pattern, value = '') {
  try {
    const matched = script.runInContext(vm.createContext({ pattern, value }), { timeout: PATTERN_TIMEOUT_MS });
    return { matched: matched === true, timedOut: false, error: null };
  } catch (err) {
    const timedOut = err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
    return { matched: false, timedOut, error: String(err?.message ?? err) };
  }
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function deepEqual(a, b, depth = 0) {
  if (Object.is(a, b)) return true;
  if (depth > MAX_DEPTH) return false;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key], depth + 1)) return false;
  }
  return true;
}

function matchesType(value, typeName) {
  switch (typeName) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'array': return Array.isArray(value);
    case 'object': return isPlainObject(value);
    default: return false;
  }
}

function describeType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function formatKeyPath(basePath, key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${basePath}.${key}`
    : `${basePath}[${JSON.stringify(key)}]`;
}

function validateNode(value, schema, path, depth, errors) {
  if (errors.length >= MAX_ERRORS) return;
  if (depth > MAX_DEPTH) {
    pushError(errors, `${path}: schema validation exceeded maximum recursion depth (${MAX_DEPTH})`);
    return;
  }
  if (typeof schema === 'boolean') {
    if (!schema) pushError(errors, `${path}: value disallowed by false schema`);
    return;
  }
  if (!isPlainObject(schema)) {
    pushError(errors, `${path}: invalid schema definition`);
    return;
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = allowed.some((t) => typeof t === 'string' && matchesType(value, t));
    if (!ok) {
      pushError(errors, `${path}: expected type ${allowed.join(' | ')}, got ${describeType(value)}`);
      return;
    }
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    if (!deepEqual(value, schema.const)) {
      pushError(errors, `${path}: value does not match const ${JSON.stringify(schema.const)}`);
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((candidate) => deepEqual(value, candidate))) {
      pushError(errors, `${path}: value is not one of enum [${schema.enum.map((v) => JSON.stringify(v)).join(', ')}]`);
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      pushError(errors, `${path}: string length ${value.length} is less than minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      pushError(errors, `${path}: string length ${value.length} exceeds maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      if (isUnsafePattern(schema.pattern)) {
        pushError(errors, `${path}: rejected unsafe or overly long regex pattern (${schema.pattern.length} chars)`);
      } else {
        const result = runPattern(PATTERN_TEST, schema.pattern, value);
        if (result.timedOut) {
          pushError(errors, `${path}: regex pattern ${JSON.stringify(schema.pattern)} did not finish within ${PATTERN_TIMEOUT_MS} ms`);
        } else if (result.error) {
          pushError(errors, `${path}: invalid regex pattern ${JSON.stringify(schema.pattern)}: ${result.error}`);
        } else if (!result.matched) {
          pushError(errors, `${path}: string does not match pattern ${JSON.stringify(schema.pattern)}`);
        }
      }
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      pushError(errors, `${path}: number ${value} is less than minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      pushError(errors, `${path}: number ${value} exceeds maximum ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      pushError(errors, `${path}: number ${value} must be greater than exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      pushError(errors, `${path}: number ${value} must be less than exclusiveMaximum ${schema.exclusiveMaximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      pushError(errors, `${path}: array length ${value.length} is less than minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      pushError(errors, `${path}: array length ${value.length} exceeds maxItems ${schema.maxItems}`);
    }
    if (isPlainObject(schema.items) || typeof schema.items === 'boolean') {
      for (let i = 0; i < value.length; i += 1) {
        if (errors.length >= MAX_ERRORS) break;
        validateNode(value[i], schema.items, `${path}[${i}]`, depth + 1, errors);
      }
    }
  }

  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (errors.length >= MAX_ERRORS) break;
        if (typeof reqKey === 'string' && !Object.prototype.hasOwnProperty.call(value, reqKey)) {
          pushError(errors, `${formatKeyPath(path, reqKey)}: missing required property`);
        }
      }
    }

    const props = isPlainObject(schema.properties) ? schema.properties : null;
    if (props) {
      for (const [key, propSchema] of Object.entries(props)) {
        if (errors.length >= MAX_ERRORS) break;
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          validateNode(value[key], propSchema, formatKeyPath(path, key), depth + 1, errors);
        }
      }
    }

    if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      for (const key of Object.keys(value)) {
        if (errors.length >= MAX_ERRORS) break;
        if (props && Object.prototype.hasOwnProperty.call(props, key)) continue;
        const keyPath = formatKeyPath(path, key);
        if (schema.additionalProperties === false) {
          pushError(errors, `${keyPath}: additional property is not allowed`);
        } else if (isPlainObject(schema.additionalProperties)) {
          validateNode(value[key], schema.additionalProperties, keyPath, depth + 1, errors);
        }
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (let i = 0; i < schema.allOf.length; i += 1) {
      if (errors.length >= MAX_ERRORS) break;
      validateNode(value, schema.allOf[i], path, depth + 1, errors);
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0 && errors.length < MAX_ERRORS) {
    let matchedAny = false;
    for (const sub of schema.anyOf) {
      const subErrors = [];
      validateNode(value, sub, path, depth + 1, subErrors);
      if (subErrors.length === 0) {
        matchedAny = true;
        break;
      }
    }
    if (!matchedAny) {
      pushError(errors, `${path}: value does not match any schema in anyOf`);
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0 && errors.length < MAX_ERRORS) {
    let matchCount = 0;
    for (const sub of schema.oneOf) {
      const subErrors = [];
      validateNode(value, sub, path, depth + 1, subErrors);
      if (subErrors.length === 0) matchCount += 1;
    }
    if (matchCount !== 1) {
      pushError(errors, `${path}: value matched ${matchCount} schemas in oneOf (expected exactly 1)`);
    }
  }
}

// Keywords the local validator does not enforce. A schema using any of them
// is rejected before dispatch instead of passing output it never checked.
const UNSUPPORTED_KEYWORDS = new Set([
  '$ref', '$dynamicRef', '$recursiveRef', '$defs', 'definitions', '$anchor', '$dynamicAnchor',
  'if', 'then', 'else', 'not', 'uniqueItems', 'multipleOf',
  'patternProperties', 'propertyNames', 'minProperties', 'maxProperties',
  'dependencies', 'dependentRequired', 'dependentSchemas',
  'unevaluatedProperties', 'unevaluatedItems',
  'prefixItems', 'additionalItems', 'contains', 'minContains', 'maxContains',
  'contentEncoding', 'contentMediaType', 'contentSchema',
]);

function findUnsupportedKeywords(schema, path, errors, depth = 0) {
  if (errors.length >= MAX_ERRORS) return;
  if (depth > MAX_DEPTH) {
    pushError(errors, `${path}: schema exceeds maximum supported depth (${MAX_DEPTH})`);
    return;
  }
  if (!isPlainObject(schema)) return;
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_KEYWORDS.has(key)) {
      pushError(errors, `${path}: unsupported schema keyword "${key}"`);
      continue;
    }
    if (key === 'items' && Array.isArray(value)) {
      pushError(errors, `${path}: unsupported tuple form of "items"`);
      continue;
    }
    // Draft-04 boolean exclusiveMinimum/exclusiveMaximum modify minimum and
    // maximum; only the numeric form is enforced.
    if ((key === 'exclusiveMinimum' || key === 'exclusiveMaximum') && typeof value !== 'number') {
      pushError(errors, `${path}: unsupported non-numeric "${key}"`);
      continue;
    }
    if (key === 'pattern' && typeof value === 'string') {
      if (isUnsafePattern(value)) {
        pushError(errors, `${path}: unsafe regular expression pattern`);
        continue;
      }
      const compiled = runPattern(PATTERN_COMPILE, value);
      if (compiled.error) pushError(errors, `${path}: invalid regular expression (${compiled.error})`);
      continue;
    }
    if (key === 'properties' && isPlainObject(value)) {
      for (const [prop, propSchema] of Object.entries(value)) {
        findUnsupportedKeywords(propSchema, `${path}.${prop}`, errors, depth + 1);
      }
    } else if (key === 'items' && isPlainObject(value)) {
      findUnsupportedKeywords(value, `${path}[]`, errors, depth + 1);
    } else if ((key === 'allOf' || key === 'anyOf' || key === 'oneOf') && Array.isArray(value)) {
      value.forEach((branch, idx) => findUnsupportedKeywords(branch, `${path}.${key}[${idx}]`, errors, depth + 1));
    } else if (key === 'additionalProperties' && isPlainObject(value)) {
      findUnsupportedKeywords(value, `${path}.*`, errors, depth + 1);
    }
  }
}

export function validateSchemaSupport(schema, path = '$') {
  const errors = [];
  findUnsupportedKeywords(schema, path, errors);
  return { valid: errors.length === 0, errors };
}

export function validateJsonSchema(value, schema, path = '$') {
  const errors = [];
  findUnsupportedKeywords(schema, path, errors);
  if (errors.length === 0) {
    validateNode(value, schema, path, 0, errors);
  }
  return { valid: errors.length === 0, errors };
}

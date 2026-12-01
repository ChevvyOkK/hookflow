import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

// A fresh instance per compile: two schemas that reuse the same $id would otherwise collide in a shared registry.
// strict: false tolerates unknown keywords in user-supplied schemas instead of rejecting them.
// Ajv never fetches remote $ref targets, so a schema cannot make the server issue requests.
function compile(schema: unknown): ValidateFunction {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  (addFormats as unknown as (a: Ajv2020) => void)(ajv);
  return ajv.compile(schema as object);
}

const cache = new Map<string, ValidateFunction>();
const CACHE_LIMIT = 500;

/** Throws when the schema is not valid JSON Schema. */
export function compileSchema(schema: unknown): ValidateFunction {
  return compile(schema);
}

/** Compiles once per distinct schema text; the cache is bounded so it cannot grow without limit. */
export function validatorFor(schema: unknown): ValidateFunction {
  const key = JSON.stringify(schema);
  let validate = cache.get(key);
  if (!validate) {
    validate = compile(schema);
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
    cache.set(key, validate);
  }
  return validate;
}

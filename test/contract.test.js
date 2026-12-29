'use strict';

// Contract test: the routes this server mounts must match the API spec in
// the Documentation repo (api-reference/openapi.yaml), which is the source
// of truth for what the app may call.
//
// It checks, without Clerk, Supabase or Claude:
//   1. every mounted route is in the spec, and every spec operation is mounted;
//   2. a route that needs sign-in documents a 401, and one that doesn't, doesn't;
//   3. a recruits-only route (requireRecruit) documents its 403 (NOT_ENROLLED,
//      RECRUITS_ONLY), and no other route uses the NotEnrolled response;
//   4. calling each route with no token really answers 401 UNAUTHENTICATED in
//      the spec's Error shape.
//
// Where the spec is read from:
//   OPENAPI_SPEC=<path>   if set (CI sets it to its checkout of Documentation)
//   ../Documentation/api-reference/openapi.yaml   otherwise (the three repos
//                                                 side by side, as on our Macs)
// If neither exists the test is skipped, unless CONTRACT_SPEC_REQUIRED=1, when
// it fails instead (so CI can't pass by not finding the spec).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const YAML = require('yaml');

const { loadConfig } = require('../src/config');
const { createApiRouter } = require('../src/routes');

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const silent = { info() {}, warn() {}, error() {} };

const specPath = process.env.OPENAPI_SPEC
  ? path.resolve(process.env.OPENAPI_SPEC)
  : path.resolve(__dirname, '..', '..', 'Documentation', 'api-reference', 'openapi.yaml');
const specFound = fs.existsSync(specPath);
const required = process.env.CONTRACT_SPEC_REQUIRED === '1';
const skip = !specFound && !required
  ? `API spec not found at ${specPath}. Set OPENAPI_SPEC, or clone Documentation next to backend.`
  : false;

function buildRouter() {
  return createApiRouter({
    config: loadConfig({}),
    logger: silent,
    // Never reached: every request in this file has no token.
    clerk: { verifySessionToken: async () => { throw new Error('not used'); } },
    supabase: { getServiceClient: () => null, createUserClient: () => null },
    clerkAdmin: null,
  });
}

// "GET /tools/:slug" -> { key, method, path: '/tools/{slug}', handlers: [...] }
function mountedRoutes(router) {
  const routes = [];
  const walk = (stack) => {
    for (const layer of stack) {
      if (layer.route) {
        const specStylePath = layer.route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
        for (const method of Object.keys(layer.route.methods)) {
          if (!METHODS.includes(method)) continue;
          routes.push({
            key: `${method.toUpperCase()} ${specStylePath}`,
            method,
            path: specStylePath,
            handlers: layer.route.stack.map((l) => l.name || (l.handle && l.handle.name) || ''),
          });
        }
      } else if (layer.handle && Array.isArray(layer.handle.stack)) {
        walk(layer.handle.stack);
      }
    }
  };
  walk(router.stack);
  return routes;
}

// "GET /tools/{slug}" -> { key, method, path, op, params }
function specOperations(spec) {
  const ops = [];
  for (const [p, item] of Object.entries(spec.paths || {})) {
    for (const method of METHODS) {
      if (!item[method]) continue;
      ops.push({
        key: `${method.toUpperCase()} ${p}`,
        method,
        path: p,
        op: item[method],
        params: [...(item.parameters || []), ...(item[method].parameters || [])],
      });
    }
  }
  return ops;
}

function resolveRef(spec, obj) {
  if (!obj || !obj.$ref) return obj;
  const parts = obj.$ref.replace(/^#\//, '').split('/');
  return parts.reduce((node, key) => node[key], spec);
}

// A real value for each {param}: the parameter's example, first enum value, or "x".
function concretePath(spec, op) {
  return op.path.replace(/\{([^}]+)\}/g, (_, name) => {
    const param = op.params.map((p) => resolveRef(spec, p)).find((p) => p.name === name);
    const schema = param && param.schema ? param.schema : {};
    const value = param?.example ?? schema.example ?? (schema.enum && schema.enum[0]) ?? 'x';
    return encodeURIComponent(String(value));
  });
}

let spec;
let routes;
let ops;

before(() => {
  if (!specFound) {
    if (required) throw new Error(`CONTRACT_SPEC_REQUIRED=1 but no API spec at ${specPath}`);
    return;
  }
  spec = YAML.parse(fs.readFileSync(specPath, 'utf8'));
  routes = mountedRoutes(buildRouter());
  ops = specOperations(spec);
});

test('contract: every mounted route is in openapi.yaml', { skip }, () => {
  const documented = new Set(ops.map((o) => o.key));
  const missing = routes.map((r) => r.key).filter((k) => !documented.has(k));
  assert.deepEqual(missing, [], `Mounted but not in the spec (add them to Documentation/api-reference/openapi.yaml): ${missing.join(', ')}`);
});

test('contract: every operation in openapi.yaml is mounted', { skip }, () => {
  const mounted = new Set(routes.map((r) => r.key));
  const missing = ops.map((o) => o.key).filter((k) => !mounted.has(k));
  assert.deepEqual(missing, [], `In the spec but not mounted (build them, or move them out of the spec until they are): ${missing.join(', ')}`);
});

test('contract: routes that need sign-in document 401, and only those', { skip }, () => {
  const problems = [];
  for (const route of routes) {
    const op = ops.find((o) => o.key === route.key);
    if (!op) continue; // reported by the first test
    const needsAuth = route.handlers.includes('authenticate');
    const security = op.op.security ?? spec.security ?? [];
    const documentsAuth = security.length > 0 && Boolean(op.op.responses?.['401']);
    if (needsAuth !== documentsAuth) {
      problems.push(`${route.key}: ${needsAuth ? 'needs sign-in but the spec has no 401 / security' : 'is public but the spec says it needs sign-in'}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('contract: recruits-only routes document the NotEnrolled 403, and only those', { skip }, () => {
  const problems = [];
  for (const route of routes) {
    const op = ops.find((o) => o.key === route.key);
    if (!op) continue;
    const recruitOnly = route.handlers.includes('requireRecruit');
    const forbidden = op.op.responses?.['403'];
    const usesRef = (forbidden?.$ref || '').endsWith('/NotEnrolled');
    // Written out inline is fine too, if it names both codes requireRecruit sends.
    const text = resolveRef(spec, forbidden)?.description || '';
    const documented = usesRef || (text.includes('NOT_ENROLLED') && text.includes('RECRUITS_ONLY'));
    if (recruitOnly && !documented) {
      problems.push(`${route.key}: uses requireRecruit but its 403 is not NotEnrolled (or doesn't name NOT_ENROLLED and RECRUITS_ONLY)`);
    }
    if (!recruitOnly && usesRef) {
      problems.push(`${route.key}: is not recruits-only but its 403 is $ref NotEnrolled`);
    }
  }
  assert.deepEqual(problems, []);
});

let server;
let base;

after(() => server && server.close());

test('contract: every spec operation answers 401 UNAUTHENTICATED with no token', { skip }, async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', buildRouter());
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}/api`;

  const errorSchema = spec.components.schemas.Error;
  const problems = [];
  for (const op of ops) {
    const security = op.op.security ?? spec.security ?? [];
    if (security.length === 0) continue;
    const res = await fetch(base + concretePath(spec, op), {
      method: op.method.toUpperCase(),
      headers: op.method === 'get' || op.method === 'delete' ? {} : { 'Content-Type': 'application/json' },
      body: op.method === 'get' || op.method === 'delete' ? undefined : '{}',
    });
    const body = await res.json().catch(() => null);
    if (res.status !== 401) {
      problems.push(`${op.key}: expected 401, got ${res.status}`);
      continue;
    }
    for (const field of errorSchema.required) {
      if (!body || !(field in body)) problems.push(`${op.key}: 401 body has no "${field}"`);
    }
    for (const field of errorSchema.properties.error.required) {
      if (!body?.error || typeof body.error[field] !== 'string') problems.push(`${op.key}: 401 body has no error.${field}`);
    }
    if (body?.error?.code !== 'UNAUTHENTICATED') problems.push(`${op.key}: 401 code is ${body?.error?.code}, expected UNAUTHENTICATED`);
  }
  assert.deepEqual(problems, []);
});

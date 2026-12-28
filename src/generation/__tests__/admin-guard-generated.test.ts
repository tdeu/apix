// src/generation/__tests__/admin-guard-generated.test.ts
//
// APIX-91: runs the admin guard `apix add hts` generates (transpiled, with stub
// server-only and next/server modules) to check its rate limit and its admin
// token check. No network, no Hedera.
import crypto from 'crypto';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { IntegrationGenerator } from '../integration-generator';
import { IntegrationPlanner } from '../../planning/integration-planner';
import { PackageManager } from '../../utils/package-manager';
import { ProjectContext } from '../../types';

jest.mock('../../utils/logger');

function nextContext(rootPath: string): ProjectContext {
  return {
    framework: 'next.js',
    language: 'typescript',
    packageManager: 'npm',
    rootPath,
    dependencies: [],
    devDependencies: [],
    scripts: {},
    hasExistingAuth: false,
    hasStateManagement: null,
    hasUILibrary: null,
    projectStructure: {
      hasApiRoutes: false, hasPages: false, hasComponents: false, hasHooks: false,
      hasContexts: false, hasUtils: false, hasStyles: false, directories: [], configFiles: []
    },
    existingIntegrations: []
  };
}

// What the stub NextResponse.json returns
interface StubResponse { body: { error?: string }; status: number; headers: Record<string, string> }

// A stand-in for next/server: just enough of NextResponse for the guard
const NEXT_SERVER_STUB = `
exports.NextResponse = {
  json(body, init) {
    init = init || {};
    return { body, status: init.status === undefined ? 200 : init.status, headers: init.headers || {} };
  },
};
`;

describe('generated admin guard (rate limit + admin token)', () => {
  let root: string;
  let guardAdmin: (request: { headers: Headers }) => StubResponse | null;
  const saved = { token: process.env.ADMIN_API_TOKEN, limit: process.env.ADMIN_RATE_LIMIT_PER_MINUTE };
  // Made at run time, so no secret-looking literal sits in the test source
  const adminValue = crypto.randomUUID();
  let ipCounter = 0;
  // Each test uses its own client IPs, so the guard's in-memory counts never leak between tests
  const freshIp = () => `203.0.113.${++ipCounter}`;

  const request = (headers: Record<string, string>) => ({ headers: new Headers(headers) });
  const asAdmin = (ip: string) => request({ 'x-forwarded-for': ip, authorization: `Bearer ${adminValue}` });

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'apix-admin-guard-'));
    await fs.writeJSON(path.join(root, 'package.json'), { name: 'app', version: '1.0.0', dependencies: { next: '16.3.6' } });
    await fs.outputFile(path.join(root, 'src/app/page.tsx'), 'export default function Page() { return null; }\n');
    const install = jest.spyOn(PackageManager.prototype, 'installDependencies').mockResolvedValue();
    const context = nextContext(root);
    const plan = await new IntegrationPlanner().createIntegrationPlan('hts', { name: 'MyToken', symbol: 'MTK' }, context);
    const generator = new IntegrationGenerator();
    await generator.initialize();
    await generator.generateIntegration(plan, context);
    install.mockRestore();

    await fs.outputFile(path.join(root, 'node_modules', 'server-only', 'index.js'), '');
    await fs.outputFile(path.join(root, 'node_modules', 'next', 'server.js'), NEXT_SERVER_STUB);
    const source = await fs.readFile(path.join(root, 'src/lib/hedera/admin-guard.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    });
    await fs.writeFile(path.join(root, 'src/lib/hedera/admin-guard.js'), outputText);
    guardAdmin = jest.requireActual(path.join(root, 'src/lib/hedera/admin-guard.js')).guardAdmin;
  }, 120_000);

  beforeEach(() => {
    process.env.ADMIN_API_TOKEN = adminValue;
    delete process.env.ADMIN_RATE_LIMIT_PER_MINUTE;
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    };
    restore('ADMIN_API_TOKEN', saved.token);
    restore('ADMIN_RATE_LIMIT_PER_MINUTE', saved.limit);
    await fs.remove(root);
  });

  describe('admin token', () => {
    it('lets a request with the right bearer token through', () => {
      expect(guardAdmin(asAdmin(freshIp()))).toBeNull();
    });

    it('refuses with 503 when ADMIN_API_TOKEN is unset (there is no default)', () => {
      delete process.env.ADMIN_API_TOKEN;
      const res = guardAdmin(request({ 'x-forwarded-for': freshIp(), authorization: 'Bearer ' }))!;
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/set ADMIN_API_TOKEN/);
    });

    it.each([
      ['no Authorization header', {}],
      ['a wrong token', { authorization: 'Bearer not-the-admin-value' }],
      ['the token without "Bearer "', 'raw'],
      ['the token with a suffix', 'suffix'],
      ['a different scheme', 'basic'],
    ])('refuses %s with 401', (_name, auth) => {
      const headers: Record<string, string> = { 'x-forwarded-for': freshIp() };
      if (auth === 'raw') headers.authorization = adminValue;
      else if (auth === 'suffix') headers.authorization = `Bearer ${adminValue}x`;
      else if (auth === 'basic') headers.authorization = `Basic ${adminValue}`;
      else Object.assign(headers, auth);
      const res = guardAdmin(request(headers))!;
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('Unauthorized');
    });
  });

  describe('rate limit', () => {
    it('allows 10 calls per minute per IP by default, then answers 429 with Retry-After', () => {
      const now = 1_800_000_000_000;
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const ip = freshIp();
      for (let i = 0; i < 10; i++) expect(guardAdmin(asAdmin(ip))).toBeNull();

      jest.spyOn(Date, 'now').mockReturnValue(now + 15_000);
      const res = guardAdmin(asAdmin(ip))!;
      expect(res.status).toBe(429);
      expect(res.headers['Retry-After']).toBe('45');
      expect(res.body.error).toMatch(/at most 10 per minute/);
    });

    it('starts a new window after a minute', () => {
      const now = 1_800_000_100_000;
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const ip = freshIp();
      for (let i = 0; i < 10; i++) guardAdmin(asAdmin(ip));
      expect(guardAdmin(asAdmin(ip))!.status).toBe(429);

      jest.spyOn(Date, 'now').mockReturnValue(now + 60_000);
      expect(guardAdmin(asAdmin(ip))).toBeNull();
    });

    it('counts per client IP', () => {
      const ip = freshIp();
      for (let i = 0; i < 10; i++) guardAdmin(asAdmin(ip));
      expect(guardAdmin(asAdmin(ip))!.status).toBe(429);
      expect(guardAdmin(asAdmin(freshIp()))).toBeNull();
    });

    it('uses the first x-forwarded-for entry, else x-real-ip', () => {
      process.env.ADMIN_RATE_LIMIT_PER_MINUTE = '1';
      const client = freshIp();
      const proxy = freshIp();
      expect(guardAdmin(request({ 'x-forwarded-for': `${client}, ${proxy}`, authorization: `Bearer ${adminValue}` }))).toBeNull();
      // Same client behind the same proxy: limited
      expect(guardAdmin(request({ 'x-forwarded-for': `${client}, ${proxy}`, authorization: `Bearer ${adminValue}` }))!.status).toBe(429);
      // x-real-ip when there is no x-forwarded-for
      const real = freshIp();
      expect(guardAdmin(request({ 'x-real-ip': real, authorization: `Bearer ${adminValue}` }))).toBeNull();
      expect(guardAdmin(request({ 'x-real-ip': real, authorization: `Bearer ${adminValue}` }))!.status).toBe(429);
    });

    it('runs before the token check, so failed guesses count too', () => {
      const ip = freshIp();
      const guess = () => guardAdmin(request({ 'x-forwarded-for': ip, authorization: 'Bearer guess' }))!;
      for (let i = 0; i < 10; i++) expect(guess().status).toBe(401);
      expect(guess().status).toBe(429);
      // Even the right token is refused until the window ends
      expect(guardAdmin(asAdmin(ip))!.status).toBe(429);
    });

    it('rate-limits even when ADMIN_API_TOKEN is unset', () => {
      delete process.env.ADMIN_API_TOKEN;
      const ip = freshIp();
      for (let i = 0; i < 10; i++) expect(guardAdmin(request({ 'x-forwarded-for': ip }))!.status).toBe(503);
      expect(guardAdmin(request({ 'x-forwarded-for': ip }))!.status).toBe(429);
    });

    it('honours ADMIN_RATE_LIMIT_PER_MINUTE', () => {
      process.env.ADMIN_RATE_LIMIT_PER_MINUTE = '3';
      const ip = freshIp();
      for (let i = 0; i < 3; i++) expect(guardAdmin(asAdmin(ip))).toBeNull();
      const res = guardAdmin(asAdmin(ip))!;
      expect(res.status).toBe(429);
      expect(res.body.error).toMatch(/at most 3 per minute/);
    });

    it.each(['abc', '0', '-5', '2.5'])('refuses with a clear 500 when ADMIN_RATE_LIMIT_PER_MINUTE is %p', value => {
      process.env.ADMIN_RATE_LIMIT_PER_MINUTE = value;
      const res = guardAdmin(asAdmin(freshIp()))!;
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/ADMIN_RATE_LIMIT_PER_MINUTE must be a whole number of at least 1/);
    });
  });
});

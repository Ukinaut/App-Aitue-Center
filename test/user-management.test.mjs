import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('Gestión avanzada de usuarios: edición completa, restablecimiento de clave, cambio propio y eliminación segura', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aitue-um-'));
  const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const child = spawn(process.execPath, [serverPath], { env: { ...process.env, PORT: '0', DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  const stopped = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => {
    child.kill();
    await stopped;
    if (path.basename(dir).startsWith('aitue-um-') && path.dirname(dir) === tmpdir()) rmSync(dir, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.on('data', x => stderr += x);
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No inició el servidor. ' + stderr)), 10000);
    child.stdout.on('data', d => {
      const url = d.toString().match(/http:\/\/[^\s]+/);
      if (url) { clearTimeout(timer); resolve(url[0]); }
    });
    child.once('error', reject);
  });
  const client = () => ({
    cookie: '',
    async call(route, method = 'GET', body, headers = {}) {
      const res = await fetch(origin + '/api/' + route, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Aitue-Request': '1', Cookie: this.cookie, ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const cookie = res.headers.get('set-cookie');
      if (cookie) this.cookie = cookie.split(';')[0];
      return { status: res.status, data: await res.json() };
    },
  });

  const root = client(), member = client(), member2 = client();
  const pw = 'Aitue-initial-2026!';
  assert.equal((await root.call('setup', 'POST', { name: 'Root', email: 'root@test.example', password: pw })).status, 201);
  assert.equal((await root.call('users', 'POST', { name: 'Operador Uno', email: 'op1@test.example', password: pw, role: 'controlador', apps: [], can_create: false })).status, 201);

  const dash1 = await root.call('dashboard');
  const rootUser = dash1.data.users.find(u => u.email === 'root@test.example');
  const op = dash1.data.users.find(u => u.email === 'op1@test.example');
  assert.ok(op);

  // 1) Superadmin edits name, email, role and resets password
  const patchRes = await root.call(`users/${op.id}`, 'PATCH', {
    name: 'Operador Editado',
    email: 'op1.nuevo@test.example',
    role: 'admin',
    can_create: true,
    password: 'Aitue135.',
    active: true,
  });
  assert.equal(patchRes.status, 200);

  // Old email/password fails, new email/password succeeds
  assert.equal((await member.call('login', 'POST', { email: 'op1@test.example', password: pw })).status, 401);
  assert.equal((await member.call('login', 'POST', { email: 'op1.nuevo@test.example', password: pw })).status, 401);
  assert.equal((await member.call('login', 'POST', { email: 'op1.nuevo@test.example', password: 'Aitue135.' })).status, 200);

  // 2) Logged-in user changes own password
  assert.equal((await member.call('account/password', 'POST', { currentPassword: 'wrong', newPassword: 'NuevaClave2026.' })).status, 401);
  assert.equal((await member.call('account/password', 'POST', { currentPassword: 'Aitue135.', newPassword: '123' })).status, 400);
  assert.equal((await member.call('account/password', 'POST', { currentPassword: 'Aitue135.', newPassword: 'NuevaClave2026.' })).status, 200);
  // Current session stays valid
  assert.equal((await member.call('dashboard')).status, 200);
  // Fresh login works with new password
  assert.equal((await member2.call('login', 'POST', { email: 'op1.nuevo@test.example', password: 'NuevaClave2026.' })).status, 200);

  // 3) Delete user rules
  // Non-superadmin cannot delete
  assert.equal((await member.call(`users/${rootUser.id}`, 'DELETE')).status, 403);
  // Superadmin cannot delete self
  assert.equal((await root.call(`users/${rootUser.id}`, 'DELETE')).status, 403);
  // Superadmin deletes user cleanly
  assert.equal((await root.call(`users/${op.id}`, 'DELETE')).status, 200);
  const dash2 = await root.call('dashboard');
  assert.equal(dash2.data.users.some(u => u.id === op.id), false);
});

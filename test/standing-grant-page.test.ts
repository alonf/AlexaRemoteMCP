import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { adminPage } from '../src/admin-page.js';

class Element {
  id = '';
  value = '';
  checked = false;
  disabled = false;
  type = '';
  textContent = '';
  children: Element[] = [];
  onclick?: () => Promise<void>;
  onchange?: () => void | Promise<void>;
  append(...children: Element[]) { this.children.push(...children); }
}

test('grant UI defaults to Ask and reviews a shared Echo scope with explicit recurrence and policy controls', async () => {
  const html = adminPage('test');
  const start = html.indexOf('let selectedGrantClient');
  const end = html.indexOf('const fromEntry');
  assert.ok(start >= 0, 'standing-grant controls must support the owner review workflow');
  const nodes = [Object.assign(new Element(), { id: 'personal-grants' })];
  const find = (id: string) => {
    const node = nodes.find((item) => item.id === id);
    assert.ok(node, `missing control ${id}`);
    return node;
  };
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  let active: Record<string, unknown> | undefined;
  const context = {
    document: { createElement: () => { const node = new Element(); nodes.push(node); return node; } },
    $: find, setStatus: () => undefined, fail: (error: unknown) => { throw error; },
    api: async (method: string, path: string, body?: string) => {
      const parsed = body ? JSON.parse(body) as Record<string, unknown> : undefined;
      if (method === 'POST') calls.push({ method, path, ...(parsed ? { body: parsed } : {}) });
      if (path.endsWith('/scope')) return { ok: true, body: {
        connections: [{ id: 'client-a', name: 'Synthetic Client' }],
        echoes: [{ id: 'echo-a', name: 'Office Echo' }],
        notificationDevices: [{ id: 'echo-a', name: 'Office Echo' }],
        reminders: [{ id: 'echo-a', name: 'Office Echo' }], timers: [{ id: 'echo-a', name: 'Office Echo' }],
        lists: [{ id: 'list-a', name: 'Synthetic List' }],
        complete: { reminders: true, timers: true, lists: true }, notice: 'Client decides presence; bridge does not verify it.',
      } };
      if (path.endsWith('/policy?target=echo-a&client=client-a')) return { ok: true, body: {
        target: 'echo-a', client: 'client-a', masterDisabled: false,
        taskOverrides: { 'create-reminder': 'inherit', 'create-timer': 'inherit' },
      } };
      if (path.endsWith('/speech-permissions?client=client-a')) return { ok: true, body: { devices: [] } };
      if (path.endsWith('/preview')) return { ok: true, body: {
        id: 'draft-a', client: 'client-a', policy: 'echo-notifications', mode: 'selected',
        targets: ['echo-a'], names: [{ id: 'echo-a', name: 'Office Echo' }], recurring: true,
        notice: 'Client-delegated context',
      } };
      if (path.endsWith('/activate')) active = {
        id: 'grant-a', client: 'client-a', policy: 'echo-notifications', mode: 'selected',
        targets: ['echo-a'], revision: 1, recurring: true,
      };
      if (path.endsWith('/revoke')) active = undefined;
      return { ok: true, body: { grants: active ? [active] : [] } };
    },
  };
  await runInNewContext(`${html.slice(start, end)}\nloadGrants();`, context);
  assert.equal(find('grant-echo-notifications-mode').value, 'ask');
  assert.equal(find('grant-list-items-mode').value, 'ask');
  assert.equal(find('grant-recurring').checked, false);
  assert.equal(find('echo-create-timer-override-0').value, 'ask');
  assert.equal(calls.length, 0);

  find('grant-echo-notifications-mode').value = 'selected';
  find('grant-echo-notifications-target-0').checked = true;
  find('grant-recurring').checked = true;
  await find('grant-echo-notifications-review').onclick?.();
  assert.deepEqual(calls[0], { method: 'POST', path: '/admin/api/personal-grants/preview', body: {
    client: 'client-a', policy: 'echo-notifications', mode: 'selected', targets: ['echo-a'], recurring: true,
  } });
  assert.ok(nodes.some((node) => node.textContent.includes('Office Echo')));
  assert.ok(nodes.some((node) => node.textContent.includes('Client-delegated context')));
  const confirmation = find('grant-echo-notifications-confirm');
  const activate = find('grant-echo-notifications-activate');
  assert.equal(confirmation.checked, false);
  assert.equal(activate.disabled, true);
  confirmation.checked = true;
  await confirmation.onchange?.();
  await activate.onclick?.();
  assert.deepEqual(calls[1], { method: 'POST', path: '/admin/api/personal-grants/activate', body: { draftId: 'draft-a', confirmed: true } });
  assert.ok(nodes.some((node) => node.textContent.includes('reminder/timer creation')));
  assert.equal(nodes.filter((node) => node.id === 'echo-create-timer-override-0').at(-1)?.value, 'inherit');

  find('echo-master-disabled-0').checked = true;
  await find('echo-master-disabled-0').onchange?.();
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/admin/api/personal-grants/policy', body: {
    target: 'echo-a', masterDisabled: true,
  } });
  find('echo-create-timer-override-0').value = 'allow';
  await find('echo-create-timer-override-0').onchange?.();
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/admin/api/personal-grants/policy', body: {
    client: 'client-a', target: 'echo-a', task: 'create-timer', override: 'allow',
  } });
});

test('catalog export preserves metadata-only Echo entries and existing device entries', async () => {
  const html = adminPage('test');
  const start = html.indexOf("$('download').onclick =");
  const end = html.indexOf("$('import').onchange", start);
  assert.ok(start >= 0 && end > start);
  const download = new Element();
  let exported: Blob | undefined;
  const context = {
    $: () => download,
    rows: [{ id: 'light', inCatalog: true, entry: { category: 'light', description: 'Existing comment' } }],
    entryOf: (item: { entry: unknown }) => item.entry,
    speakerRows: [
      { id: 'echo', flags: {}, catalog: { category: 'other', room: 'Kitchen', floor: 'Ground', description: 'Keep me' } },
      { id: 'unconfigured', flags: {} },
    ],
    document: { createElement: () => ({ href: '', download: '', click: () => undefined }) },
    URL: { createObjectURL: (blob: Blob) => { exported = blob; return 'blob:synthetic'; } },
    Blob,
  };
  runInNewContext(html.slice(start, end), context);
  await download.onclick?.();
  assert.ok(exported);
  assert.deepEqual(JSON.parse(await exported.text()), {
    version: 1,
    devices: {
      light: { category: 'light', description: 'Existing comment' },
      echo: { category: 'other', room: 'Kitchen', floor: 'Ground', description: 'Keep me' },
    },
  });
});

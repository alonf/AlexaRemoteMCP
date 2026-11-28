// The owner's catalog page: a static shell. It signs in through the server's own OAuth (PKCE) and
// calls the admin API with a bearer token, so it keeps no cookies and needs no CSRF protection.
const PAGE_SCRIPT = String.raw`
const CATEGORIES = ['light', 'cover', 'heater', 'ac', 'outlet', 'access', 'other'];
const GROUPS = ['low-risk', 'requires-approval', 'read-only'];
const PAGE = location.origin + '/admin/catalog';
const $ = (id) => document.getElementById(id);
let rows = [];
let sortKey = 'name';
let sortDir = 1;

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomString = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const setStatus = (text, bad) => { $('status').textContent = text; $('status').className = bad ? 'bad' : 'muted'; };

async function discover() {
  const [meta, resource] = await Promise.all([
    fetch('/.well-known/openid-configuration').then((r) => r.json()),
    fetch('/.well-known/oauth-protected-resource').then((r) => r.json()),
  ]);
  return { meta, resource: resource.resource };
}

async function signIn() {
  const { meta, resource } = await discover();
  let clientId = localStorage.getItem('admin_client_id');
  if (!clientId) {
    const response = await fetch(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Catalog admin page', redirect_uris: [PAGE], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] }),
    });
    if (!response.ok) throw new Error('registration refused');
    clientId = (await response.json()).client_id;
    localStorage.setItem('admin_client_id', clientId);
  }
  const verifier = randomString();
  const state = randomString();
  sessionStorage.setItem('admin_pkce', JSON.stringify({ verifier, state }));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: PAGE, response_type: 'code', scope: 'admin', resource, code_challenge: challenge, code_challenge_method: 'S256', state });
  location.assign(meta.authorization_endpoint + '?' + query);
}

async function finishSignIn(code, state) {
  const saved = JSON.parse(sessionStorage.getItem('admin_pkce') || '{}');
  sessionStorage.removeItem('admin_pkce');
  history.replaceState(null, '', PAGE);
  if (!saved.state || saved.state !== state) throw new Error('sign-in state mismatch');
  const { meta } = await discover();
  const response = await fetch(meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: PAGE, client_id: localStorage.getItem('admin_client_id') || '', code_verifier: saved.verifier }),
  });
  if (!response.ok) throw new Error('token request refused');
  const token = await response.json();
  sessionStorage.setItem('admin_token', JSON.stringify({ value: token.access_token, expires: Date.now() + (token.expires_in - 60) * 1000 }));
}

function token() {
  const saved = JSON.parse(sessionStorage.getItem('admin_token') || 'null');
  return saved && saved.expires > Date.now() ? saved.value : undefined;
}

async function api(method, path, body) {
  const bearer = token();
  if (!bearer) throw Object.assign(new Error('signed out'), { signedOut: true });
  const response = await fetch(path, { method, headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' }, body });
  if (response.status === 401) { sessionStorage.removeItem('admin_token'); throw Object.assign(new Error('signed out'), { signedOut: true }); }
  return { ok: response.ok, status: response.status, body: await response.json().catch(() => ({})) };
}

async function loadPersonalReviews() {
  const result = await api('GET', '/admin/api/personal-reviews');
  const area = $('personal-reviews');
  area.textContent = '';
  if (result.status === 404) { area.textContent = 'Personal writes are disabled.'; return; }
  if (!result.ok) { area.textContent = 'Reviews are unavailable.'; return; }
  if (!result.body.reviews.length) { area.textContent = 'No personal requests are waiting.'; return; }
  for (const review of result.body.reviews) {
    const row = document.createElement('div');
    const description = document.createElement('p');
    description.textContent = review.summary + ' (expires ' + new Date(review.expiresAt).toLocaleString() + ')';
    row.append(description);
    for (const approved of [true, false]) {
      const button = document.createElement('button');
      button.textContent = approved ? 'Approve' : 'Decline';
      button.onclick = async () => {
        button.disabled = true;
        try {
          const decision = await api('POST', '/admin/api/personal-reviews/decision', JSON.stringify({ id: review.id, approved }));
          if (!decision.ok) setStatus('Decision not recorded; the request may have expired.', true);
          else setStatus('Decision recorded. The requesting client can retry the exact request.');
          await loadPersonalReviews();
        } catch (error) { fail(error); }
      };
      row.append(button);
    }
    area.append(row);
  }
}

let selectedGrantClient = '';
async function loadGrants() {
  const area = $('personal-grants');
  const [scopeReply, activeReply] = await Promise.all([
    api('GET', '/admin/api/personal-grants/scope'), api('GET', '/admin/api/personal-grants'),
  ]);
  area.textContent = '';
  if (scopeReply.status === 404) { area.textContent = 'Standing grants are unavailable.'; return; }
  if (!scopeReply.ok || !activeReply.ok) { area.textContent = 'Standing grants could not be loaded. No permission changed.'; return; }
  const scope = scopeReply.body;
  const active = activeReply.body.grants;
  const notice = document.createElement('p');
  notice.textContent = scope.notice;
  area.append(notice);
  const connection = document.createElement('select');
  connection.id = 'grant-connection';
  for (const client of scope.connections) {
    const option = document.createElement('option');
    option.value = client.id;
    option.textContent = client.name + ' (' + client.id + ')';
    connection.append(option);
  }
  if (!scope.connections.some((client) => client.id === selectedGrantClient)) selectedGrantClient = scope.connections[0]?.id || '';
  connection.value = selectedGrantClient;
  connection.onchange = () => { selectedGrantClient = connection.value; return loadGrants().catch(fail); };
  area.append(connection);
  if (!selectedGrantClient) {
    const message = document.createElement('p');
    message.textContent = 'No authenticated MCP connection has been observed yet. Connect the intended client first; names alone cannot authorize it.';
    area.append(message);
  }

  const addGrantForm = ({ policy, title: formTitle, key, current, recurrence }) => {
    const section = document.createElement('fieldset');
    const heading = document.createElement('legend');
    heading.textContent = formTitle;
    section.append(heading);
    const mode = document.createElement('select');
    mode.id = 'grant-' + policy + '-mode';
    for (const [value, text] of [['ask', 'Ask every time'], ['selected', 'Selected targets'], ['all', 'All eligible targets (snapshot)']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      option.disabled = value === 'all' && (key === 'echoes'
        ? !scope.complete.reminders || !scope.complete.timers
        : !scope.complete.lists);
      mode.append(option);
    }
    mode.value = current?.mode || 'ask';
    section.append(mode);
    const review = document.createElement('div');
    const boxes = scope[key].map((target, index) => {
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.id = 'grant-' + policy + '-target-' + index;
      box.value = target.id;
      box.checked = !!current?.targets.includes(target.id);
      box.disabled = mode.value !== 'selected';
      box.onchange = () => { review.textContent = ''; };
      const text = document.createElement('span');
      text.textContent = target.name + ' (' + target.id + ') ';
      label.append(box, text);
      section.append(label);
      return box;
    });
    let recurring;
    if (recurrence) {
      recurring = document.createElement('input');
      recurring.type = 'checkbox';
      recurring.id = 'grant-recurring';
      recurring.checked = current?.recurring === true;
      recurring.disabled = mode.value === 'ask';
      recurring.onchange = () => { review.textContent = ''; };
      const label = document.createElement('label');
      const text = document.createElement('span');
      text.textContent = ' Explicitly permit native repeating reminders when supported (experimental)';
      label.append(recurring, text);
      section.append(label);
    }
    mode.onchange = () => {
      review.textContent = '';
      for (const box of boxes) box.disabled = mode.value !== 'selected';
      if (recurring) recurring.disabled = mode.value === 'ask';
    };
    const preview = document.createElement('button');
    preview.id = 'grant-' + policy + '-review';
    preview.textContent = 'Review scope';
    preview.disabled = !selectedGrantClient;
    preview.onclick = async () => {
      review.textContent = '';
      try {
        const input = { client: selectedGrantClient, policy, mode: mode.value,
          ...(mode.value === 'selected' ? { targets: boxes.filter((box) => box.checked).map((box) => box.value) } : {}),
          ...(recurring && mode.value !== 'ask' ? { recurring: recurring.checked } : {}) };
        const result = await api('POST', '/admin/api/personal-grants/preview', JSON.stringify(input));
        if (!result.ok) { setStatus('Scope review refused. Refresh inventory and try again.', true); return; }
        const draft = result.body;
        const details = document.createElement('pre');
        details.textContent = JSON.stringify(draft, null, 2);
        const confirmation = document.createElement('input');
        confirmation.type = 'checkbox';
        confirmation.id = 'grant-' + policy + '-confirm';
        confirmation.checked = false;
        const label = document.createElement('label');
        const text = document.createElement('span');
        text.textContent = ' I authorize exactly this connection and scope, and accept the displayed client trust limitations.';
        label.append(confirmation, text);
        const activate = document.createElement('button');
        activate.id = 'grant-' + policy + '-activate';
        activate.textContent = draft.mode === 'ask' ? 'Set Ask every time' : 'Authorize displayed scope';
        activate.disabled = true;
        confirmation.onchange = () => { activate.disabled = !confirmation.checked; };
        activate.onclick = async () => {
          if (!confirmation.checked) return;
          activate.disabled = true;
          try {
            const saved = await api('POST', '/admin/api/personal-grants/activate', JSON.stringify({ draftId: draft.id, confirmed: true }));
            setStatus(saved.ok ? 'Grant policy saved. No Alexa write was sent.' : 'Not saved. Review a fresh scope.', !saved.ok);
            await loadGrants();
          } catch (error) { fail(error); }
        };
        review.append(details, label, activate);
      } catch (error) { fail(error); }
    };
    section.append(preview, review);
    area.append(section);
  };

  addGrantForm({
    policy: 'echo-notifications', title: 'Create reminders and start timers', key: 'echoes',
    current: active.find((grant) => grant.client === selectedGrantClient && grant.policy === 'echo-notifications'),
    recurrence: true,
  });
  addGrantForm({
    policy: 'list-items', title: 'Add list items (account-level)', key: 'lists',
    current: active.find((grant) => grant.client === selectedGrantClient && grant.policy === 'list-items'),
    recurrence: false,
  });

  const policyTitle = document.createElement('h3');
  policyTitle.textContent = 'Per-Echo notification policy';
  area.append(policyTitle);
  const timerIds = new Set(scope.timers.map((target) => target.id));
  for (const [index, echo] of scope.notificationDevices.entries()) {
    const section = document.createElement('fieldset');
    const heading = document.createElement('legend');
    heading.textContent = echo.name + ' (' + echo.id + ')';
    section.append(heading);
    const statePath = '/admin/api/personal-grants/policy?target=' + encodeURIComponent(echo.id)
      + (selectedGrantClient ? '&client=' + encodeURIComponent(selectedGrantClient) : '');
    const state = await api('GET', statePath);
    if (!state.ok) { section.append('Policy state unavailable; no setting changed.'); area.append(section); continue; }
    const disabledLabel = document.createElement('label');
    const disabled = document.createElement('input');
    disabled.type = 'checkbox';
    disabled.id = 'echo-master-disabled-' + index;
    disabled.checked = state.body.masterDisabled === true;
    disabled.onchange = async () => {
      disabled.disabled = true;
      try {
        const result = await api('POST', '/admin/api/personal-grants/policy', JSON.stringify({ target: echo.id, masterDisabled: disabled.checked }));
        setStatus(result.ok ? 'Master Disabled policy updated for every MCP connection.' : 'Policy was not updated.', !result.ok);
        await loadGrants();
      } catch (error) { fail(error); }
    };
    const disabledText = document.createElement('span');
    disabledText.textContent = ' Master Disabled (blocks every MCP notification action for this Echo)';
    disabledLabel.append(disabled, disabledText);
    section.append(disabledLabel);
    for (const [task, taskTitle] of [['create-reminder', 'Create reminder'], ['create-timer', 'Start timer']]) {
      if (task === 'create-timer' && !timerIds.has(echo.id)) continue;
      if (!selectedGrantClient) continue;
      const label = document.createElement('label');
      const override = document.createElement('select');
      override.id = 'echo-' + task + '-override-' + index;
      for (const [value, text] of [
        ['inherit', 'Inherit general grant'],
        ['ask', 'Ask every time'],
        ['allow', 'Allow under the general grant'],
        ['deny', 'Deny'],
      ]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        override.append(option);
      }
      override.value = state.body.taskOverrides?.[task] || 'inherit';
      override.onchange = async () => {
        override.disabled = true;
        try {
          const result = await api('POST', '/admin/api/personal-grants/policy', JSON.stringify({
            client: selectedGrantClient, target: echo.id, task, override: override.value,
          }));
          setStatus(result.ok ? taskTitle + ' policy updated for this connection.' : 'Policy was not updated.', !result.ok);
          await loadGrants();
        } catch (error) { fail(error); }
      };
      const text = document.createElement('span');
      text.textContent = ' ' + taskTitle + ' (' + selectedGrantClient + ')';
      label.append(override, text);
      section.append(label);
      const generalGrant = active.find((grant) => grant.client === selectedGrantClient
        && grant.policy === 'echo-notifications' && grant.targets.includes(echo.id));
      if (state.body.taskOverrides?.[task] === 'inherit') override.value = generalGrant ? 'inherit' : 'ask';
    }
    area.append(section);
  }

  const title = document.createElement('h3');
  title.textContent = 'Active standing grants';
  area.append(title);
  for (const grant of active) {
    const row = document.createElement('p');
    const label = grant.policy === 'echo-notifications' ? 'reminder/timer creation' : 'list-item addition';
    row.textContent = grant.client + ': ' + label + ' (' + grant.mode + ', revision ' + grant.revision
      + (grant.policy === 'echo-notifications' ? ', repeating reminders ' + (grant.recurring === true ? 'permitted' : 'not permitted') : '')
      + ') Targets: ' + grant.targets.join(', ');
    const revoke = document.createElement('button');
    revoke.textContent = 'Revoke immediately';
    revoke.onclick = async () => {
      revoke.disabled = true;
      try {
        const result = await api('POST', '/admin/api/personal-grants/revoke', JSON.stringify({ id: grant.id, confirmed: true }));
        setStatus(result.ok ? 'Revoked for future dispatch. Already-sent operations are not cancelled.' : 'Revocation not recorded.', !result.ok);
        await loadGrants();
      } catch (error) { fail(error); }
    };
    row.append(revoke);
    area.append(row);
  }
}

const fromEntry = (id, name, kind, caps, entry, flags) => ({
  id, name, kind, caps, inCatalog: !!entry,
  flags: flags || {},
  category: entry ? entry.category : 'other',
  group: entry ? entry.group || 'read-only' : 'read-only',
  disabled: !!(entry && entry.disabled),
  description: (entry && entry.description) || '',
  extra: entry ? { groupKind: entry.groupKind, members: entry.members, personalNotifications: entry.personalNotifications, speaker: entry.speaker } : {},
  operations: (entry && entry.operations) || {},
});

async function load() {
  setStatus('Loading devices...');
  await loadPersonalReviews();
  await loadGrants();
  const result = await api('GET', '/admin/api/devices');
  const data = result.body;
  rows = (data.devices || []).map((d) => fromEntry(d.id, d.name, d.kind, d.capabilities || [], d.catalog, { unsupported: d.supported === false, readOnly: d.writable === false }));
  for (const c of data.catalogOnly || []) rows.push(fromEntry(c.id, '(not in Alexa now) ' + c.id, '', [], c.catalog));
  renderSpeakers(data.speakers || []);
  await loadRecovery();
  if (data.status && data.status !== 'ok') setStatus('Alexa inventory unavailable (' + (data.health || data.reason || data.status) + '); showing the catalog only.', true);
  else setStatus('Loaded ' + rows.length + ' devices.');
  render();
}

const entryOf = (d) => {
  const e = { category: d.category, group: d.group };
  if (d.disabled) e.disabled = true;
  if (d.description.trim()) e.description = d.description.trim();
  if (d.extra.groupKind) e.groupKind = d.extra.groupKind;
  if (d.extra.members) e.members = d.extra.members;
  if (typeof d.extra.personalNotifications === 'boolean') e.personalNotifications = d.extra.personalNotifications;
  if (Object.keys(d.operations).length) e.operations = d.operations;
  const speaker = speakerRows.find((s) => s.id === d.id);
  if (speaker && (speaker.catalog?.speaker || Object.keys(speaker.flags || {}).length)) e.speaker = speaker.flags;
  else if (d.extra.speaker) e.speaker = d.extra.speaker;
  return e;
};

const OPS = [['power_on', 'PowerController', 'on'], ['power_off', 'PowerController', 'off'], ['brightness', 'BrightnessController', 'brightness'], ['open', 'ModeController', 'open'], ['close', 'ModeController', 'close'], ['stop', 'ModeController', 'stop'], ['step', 'ModeController', 'step'], ['temperature', 'ThermostatController', 'temperature'], ['thermostat_mode', 'ThermostatController', 'thermostat mode'], ['volume', 'Speaker', 'volume'], ['mute', 'Speaker', 'mute']];

function operationsCell(d, locked) {
  const cell = document.createElement('div');
  if (locked) return cell;
  for (const [op, cap, label] of OPS) {
    if (!d.caps.some((c) => String(c).includes(cap))) continue;
    const s = document.createElement('select');
    const thermostat = op === 'temperature' || op === 'thermostat_mode' ||
      ((op === 'power_on' || op === 'power_off') && (['THERMOSTAT', 'AIR_CONDITIONER'].includes(d.kind) || d.caps.some((c) => String(c).includes('ThermostatController'))));
    s.title = thermostat ? 'Thermostat changes always require approval; deny blocks them.' : 'Override for ' + label + ': (default) follows the group';
    s.add(new Option(label + ': default', ''));
    for (const m of ['allow', 'approve', 'deny']) s.add(new Option(label + ': ' + m + (thermostat && m === 'allow' ? ' (approval required)' : ''), m));
    s.value = d.operations[op] || '';
    s.onchange = () => { if (s.value) d.operations[op] = s.value; else delete d.operations[op]; changed(d); };
    cell.append(s);
  }
  return cell;
}

const timers = new Map();
let speakerRows = [];
function renderSpeakers(list) {
  speakerRows = list;
  const body = $('speakers');
  body.textContent = '';
  for (const s of list) {
    const f = s.flags || {};
    let speakerChanged = false;
    let notificationChanged = false;
    const tr = body.insertRow();
    tr.insertCell().textContent = s.name + (s.online ? '' : ' (offline)');
    const save = () => {
      const speaker = {};
      for (const k of ['announce', 'urgent', 'volume', 'urgentBoost']) if (f[k]) speaker[k] = true;
      if (typeof f.volumeMax === 'number') speaker.volumeMax = f.volumeMax;
      if (typeof f.urgentVolume === 'number') speaker.urgentVolume = f.urgentVolume;
      if (f.features && f.features.length) speaker.features = f.features;
      const device = rows.find((d) => d.id === s.id && d.inCatalog);
      const entry = { ...(device ? entryOf(device) : s.catalog || {}), category: device ? device.category : s.catalog?.category || 'other' };
      if (s.catalog?.speaker || speakerChanged) entry.speaker = speaker;
      if (notificationChanged) {
        entry.personalNotifications = s.personalNotifications;
        if (device) device.extra.personalNotifications = s.personalNotifications;
      }
      clearTimeout(timers.get(s.id));
      setStatus('Saving...');
      timers.set(s.id, setTimeout(async () => {
        try {
          const result = await api('PATCH', '/admin/api/catalog', JSON.stringify({ set: { [s.id]: entry } }));
          if (result.ok) { s.catalog = entry; speakerChanged = false; notificationChanged = false; setStatus('Saved (backed up before the change).'); }
          else setStatus('Not saved: ' + (result.body.reason || result.body.error || result.status), true);
        } catch (error) { fail(error); }
      }, 400));
    };
    const notifications = document.createElement('input');
    notifications.type = 'checkbox';
    notifications.checked = !!s.personalNotifications;
    notifications.onchange = () => { s.personalNotifications = notifications.checked; notificationChanged = true; save(); };
    tr.insertCell().append(notifications);
    for (const k of ['announce', 'urgent', 'volume']) {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !!f[k];
      box.onchange = () => { f[k] = box.checked; speakerChanged = true; save(); };
      tr.insertCell().append(box);
    }
    const max = document.createElement('input');
    max.type = 'number';
    max.min = '0';
    max.max = '10';
    max.step = '0.1';
    max.placeholder = 'default';
    max.value = typeof f.volumeMax === 'number' ? String(f.volumeMax / 10) : '';
    max.onchange = () => {
      if (!max.reportValidity()) return;
      if (max.value === '') delete f.volumeMax;
      else f.volumeMax = Math.round(max.valueAsNumber * 10);
      speakerChanged = true;
      save();
    };
    tr.insertCell().append(max);
    const boost = document.createElement('input');
    boost.type = 'checkbox';
    boost.checked = !!f.urgentBoost;
    boost.onchange = () => { f.urgentBoost = boost.checked; speakerChanged = true; save(); };
    tr.insertCell().append(boost);
    const target = document.createElement('input');
    target.type = 'number';
    target.min = '0';
    target.max = '10';
    target.step = '1';
    target.placeholder = '7';
    target.value = typeof f.urgentVolume === 'number' ? String(f.urgentVolume / 10) : '';
    target.onchange = () => {
      if (!target.reportValidity()) return;
      if (target.value === '') delete f.urgentVolume;
      else f.urgentVolume = target.valueAsNumber * 10;
      speakerChanged = true;
      save();
    };
    tr.insertCell().append(target);
    tr.insertCell().textContent = s.recoveryRef;
  }
}

async function loadRecovery() {
  const result = await api('GET', '/admin/api/volume-recovery');
  if (!result.ok) throw new Error('volume recovery status unavailable');
  const body = $('recovery');
  body.textContent = '';
  for (const record of result.body.records || []) {
    const tr = body.insertRow();
    for (const value of [
      record.targetRef, record.boost, record.restore,
      record.original / 10 + ' / ' + record.target / 10,
      record.deadline || 'not scheduled',
      record.overdue ? 'overdue' : record.speechUnresolved ? 'speech unresolved' : '',
    ]) tr.insertCell().textContent = value;
    const action = tr.insertCell();
    if (record.canAcknowledge) {
      const button = document.createElement('button');
      button.textContent = 'Acknowledge';
      button.onclick = async () => {
        if (!confirm('For recovery ' + record.targetRef + ', confirm that the announcement has finished and you have checked the speaker volume yourself. This only closes the recovery record; it does not change the volume or prove restoration.')) return;
        button.disabled = true;
        try {
          const response = await api('POST', '/admin/api/volume-recovery/acknowledge', JSON.stringify({
            id: record.id, targetRef: record.targetRef, confirmed: true,
          }));
          if (!response.ok) throw new Error('Recovery is no longer eligible (' + response.status + ').');
          await loadRecovery();
          setStatus('Recovery acknowledged. No speaker command was sent.');
        } catch (error) {
          setStatus(error.message || 'Recovery acknowledgement failed.', true);
          button.disabled = false;
        }
      };
      action.append(button);
    }
  }
}
function changed(d) {
  clearTimeout(timers.get(d.id));
  setStatus('Saving...');
  timers.set(d.id, setTimeout(async () => {
    try {
      const result = await api('PATCH', '/admin/api/catalog', JSON.stringify({ set: { [d.id]: entryOf(d) } }));
      if (result.ok) { d.inCatalog = true; setStatus('Saved (backed up before the change).'); renderCount(); }
      else setStatus('Not saved: ' + (result.body.reason || result.body.error || result.status) + (result.body.detail ? ' - ' + result.body.detail : ''), true);
    } catch (error) { fail(error); }
  }, 400));
}

function fail(error) {
  if (error && error.signedOut) showSignIn(); else setStatus('Error: ' + (error && error.message), true);
}

function showSignIn() {
  $('app').hidden = true;
  $('login').hidden = false;
}

function select(values, current, onchange) {
  const s = document.createElement('select');
  for (const v of values) s.add(new Option(v, v));
  s.value = current;
  s.onchange = () => onchange(s.value);
  return s;
}

function renderCount() {
  $('count').textContent = rows.length + ' devices, ' + rows.filter((r) => r.inCatalog).length + ' in the catalog, ' + rows.filter((r) => r.disabled || r.flags.unsupported).length + ' disabled';
}

const rowClass = (d) => (d.disabled || d.flags.unsupported ? 'off' : d.inCatalog ? d.group : 'new');

function heads() {
  const head = $('head');
  head.textContent = '';
  for (const [key, label] of [['name', 'Name'], ['kind', 'Alexa type'], ['category', 'Category'], ['group', 'Group']]) {
    const th = document.createElement('th');
    th.className = 'sortable';
    th.textContent = label + (sortKey === key ? (sortDir > 0 ? ' \u25B2' : ' \u25BC') : '');
    th.onclick = () => { sortDir = sortKey === key ? -sortDir : 1; sortKey = key; heads(); render(); };
    head.append(th);
  }
  for (const label of ['Disabled (hidden from AI)', 'Per-operation override', 'Note for the agent', '']) head.append(Object.assign(document.createElement('th'), { textContent: label }));
}

function render() {
  const q = $('q').value.toLowerCase();
  const body = $('rows');
  body.textContent = '';
  const sorted = [...rows].sort((a, b) => sortDir * String(a[sortKey]).localeCompare(String(b[sortKey])) || a.name.localeCompare(b.name));
  for (const d of sorted) {
    if (q && !(d.name + ' ' + d.id + ' ' + d.kind + ' ' + d.description).toLowerCase().includes(q)) continue;
    if ($('fc').value && d.category !== $('fc').value) continue;
    if ($('fg').value && d.group !== $('fg').value) continue;
    if ($('fn').checked && d.inCatalog) continue;
    if ($('fd').checked && !(d.disabled || d.flags.unsupported)) continue;
    const locked = d.flags.unsupported || d.flags.readOnly;
    const tr = body.insertRow();
    tr.className = rowClass(d);
    const nameCell = tr.insertCell();
    nameCell.textContent = d.name;
    if (d.flags.unsupported) nameCell.append(Object.assign(document.createElement('b'), { textContent: ' NOT SUPPORTED YET', className: 'tag' }));
    else if (d.disabled) nameCell.append(Object.assign(document.createElement('b'), { textContent: ' DISABLED', className: 'tag' }));
    else if (d.flags.readOnly) nameCell.append(Object.assign(document.createElement('b'), { textContent: ' READ ONLY', className: 'tag2' }));
    tr.insertCell().textContent = d.kind;
    const category = select(CATEGORIES, d.category, (v) => { d.category = v; changed(d); });
    const group = select(GROUPS, locked ? 'read-only' : d.group, (v) => { d.group = v; tr.className = rowClass(d); changed(d); });
    category.disabled = locked;
    group.disabled = locked;
    tr.insertCell().append(category);
    tr.insertCell().append(group);
    const off = document.createElement('input');
    off.type = 'checkbox';
    off.checked = d.disabled || !!d.flags.unsupported;
    off.disabled = !!d.flags.unsupported;
    off.title = d.flags.unsupported ? 'No MCP tool supports this device type yet, so it is always hidden from agents.' : '';
    off.onchange = () => { d.disabled = off.checked; render(); changed(d); };
    tr.insertCell().append(off);
    tr.insertCell().append(operationsCell(d, locked || d.disabled));
    const note = document.createElement('input');
    note.type = 'text';
    note.maxLength = 300;
    note.value = d.description;
    note.onchange = () => { d.description = note.value; changed(d); };
    tr.insertCell().append(note);
    const remove = document.createElement('button');
    remove.textContent = 'Remove';
    remove.disabled = !d.inCatalog;
    remove.onclick = async () => {
      try {
        const result = await api('PATCH', '/admin/api/catalog', JSON.stringify({ remove: [d.id] }));
        if (result.ok) { Object.assign(d, fromEntry(d.id, d.name, d.kind, d.caps, undefined, d.flags)); setStatus('Removed.'); render(); }
        else setStatus('Not removed: ' + (result.body.reason || result.status), true);
      } catch (error) { fail(error); }
    };
    tr.insertCell().append(remove);
  }
  renderCount();
}

$('signin').onclick = () => signIn().catch((error) => setStatus('Sign-in failed: ' + error.message, true));
$('refresh-personal').onclick = () => loadPersonalReviews().catch(fail);
$('refresh-grants').onclick = () => loadGrants().catch(fail);
for (const id of ['q', 'fc', 'fg', 'fn', 'fd']) $(id).oninput = render;
for (const c of CATEGORIES) $('fc').add(new Option(c, c));
for (const g of GROUPS) $('fg').add(new Option(g, g));

$('download').onclick = () => {
  const devices = {};
  for (const d of rows) if (d.inCatalog) devices[d.id] = entryOf(d);
  for (const s of speakerRows) {
    if (s.catalog?.personalNotifications !== undefined || s.catalog?.speaker || Object.keys(s.flags || {}).length) {
      devices[s.id] = { ...(devices[s.id] || s.catalog || { category: 'other' }) };
      if (s.catalog?.speaker || Object.keys(s.flags || {}).length) devices[s.id].speaker = s.flags;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, devices }, null, 2)], { type: 'application/json' }));
  a.download = 'device-catalog.json';
  a.click();
};

$('import').onchange = async () => {
  const file = $('import').files[0];
  $('import').value = '';
  if (!file || !confirm('Replace the whole catalog with this file? The current catalog is backed up first.')) return;
  try {
    const result = await api('PUT', '/admin/api/catalog', await file.text());
    if (!result.ok) { setStatus('Import refused: ' + (result.body.detail || result.body.reason || result.status), true); return; }
    await load();
    setStatus('Imported ' + result.body.count + ' devices.');
  } catch (error) { fail(error); }
};

(async () => {
  heads();
  try {
    const params = new URLSearchParams(location.search);
    if (params.get('error')) { setStatus('Sign-in was not completed: ' + params.get('error'), true); history.replaceState(null, '', PAGE); showSignIn(); return; }
    if (params.get('code')) await finishSignIn(params.get('code'), params.get('state'));
    if (!token()) { showSignIn(); return; }
    $('login').hidden = true;
    $('app').hidden = false;
    await load();
  } catch (error) { fail(error); }
})();
`;

const PAGE_STYLE = `
body{font:14px system-ui,sans-serif;margin:16px;color:#222}
header{display:flex;gap:8px;flex-wrap:wrap;align-items:center;position:sticky;top:0;background:#fff;padding:8px 0;border-bottom:1px solid #ddd}
table{border-collapse:collapse;width:100%;margin-top:8px}
th,td{border-bottom:1px solid #eee;padding:3px 6px;text-align:left;vertical-align:middle}
th{background:#f6f6f6}th.sortable{cursor:pointer}
input[type=text]{width:100%;box-sizing:border-box}#q{max-width:260px}
.low-risk{background:#e6f6e6}.requires-approval{background:#fff3d6}.read-only{background:#f0f0f0}.new{background:#fff}
.muted{color:#777}.bad{color:#b00020}
.off{background:#d9d9d9;color:#666}.off td:first-child{text-decoration:line-through}.tag{color:#b00020;text-decoration:none;display:inline-block}.tag2{color:#555;display:inline-block}
`;

export function adminPage(nonce: string): string {
  return `<!doctype html>
<meta charset="utf-8">
<title>Device catalog</title>
<style nonce="${nonce}">${PAGE_STYLE}</style>
<h2>Device catalog <span class="muted" id="count"></span></h2>
<p id="status" class="muted"></p>
<div id="login" hidden><p>Sign in as the owner to manage the device catalog and review personal requests.</p><button id="signin">Sign in</button></div>
<div id="app" hidden>
<h2>Personal action approvals</h2>
<p>Review the exact request. A decision does not send anything to Alexa; the requesting client must retry.</p>
<button id="refresh-personal">Refresh approvals</button>
<div id="personal-reviews"></div>
<h2>Owner-approved standing grants</h2>
<p>Only reminder creation, timer creation and list-item addition can use these grants. New grants and missing task settings default to Ask every time; task Allow is effective only inside the general Echo grant. Master Disabled blocks notifications to that Echo across all connections, including speak/announce and any associated urgent volume boost. Editing, deleting, stopping and standalone volume control are not included.</p>
<button id="refresh-grants">Refresh grants</button>
<div id="personal-grants"></div>
<header>
  <input id="q" type="text" placeholder="Search name, id, type or note">
  <select id="fc"><option value="">All categories</option></select>
  <select id="fg"><option value="">All groups</option></select>
  <label><input type="checkbox" id="fn"> Only devices not in the catalog</label>
  <label><input type="checkbox" id="fd"> Only disabled</label>
  <button id="download">Download catalog</button>
  <label>Import <input type="file" id="import" accept="application/json"></label>
  <span class="muted">Every change saves immediately; the previous state is backed up first.</span>
</header>
<table><thead><tr id="head"></tr></thead><tbody id="rows"></tbody></table>
<h2>Echo speakers</h2>
<p class="muted">Timers and reminders continue to enforce the existing notification allowlist and device capabilities. General Echo grants, task overrides and master Disabled are managed above. Speech settings are independent. Once any speaker has speech settings, those settings replace SPEAK_TARGETS. Urgent: skips approval for the allowed urgent reasons. Volume ceiling and urgent target use the Alexa 0-10 scale; the default urgent target is 7. Automatic boost also requires announce, urgent bypass and volume permissions.</p>
<table><thead><tr><th>Echo</th><th>Timers / reminders</th><th>Announce / speak</th><th>Urgent bypass</th><th>Allow volume</th><th>Volume ceiling</th><th>Urgent boost</th><th>Urgent target</th><th>Recovery reference</th></tr></thead><tbody id="speakers"></tbody></table>
<h2>Urgent volume recovery</h2>
<p class="muted">Match the reference to a speaker above. Accepted is not observed; observed readback does not establish audible playback. Overdue, unknown, failed or unresolved entries require attention. Acknowledgement closes an eligible record without changing volume or asserting restoration. Refresh this page for current status.</p>
<table><thead><tr><th>Recovery reference</th><th>Boost</th><th>Restore</th><th>Original / boost (0-10)</th><th>Estimated deadline (UTC)</th><th>Attention</th><th>Owner action</th></tr></thead><tbody id="recovery"></tbody></table>
</div>
<script nonce="${nonce}">${PAGE_SCRIPT}</script>
`;
}

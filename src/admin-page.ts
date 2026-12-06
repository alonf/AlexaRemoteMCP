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
let catalogRevision;
let catalogWriteQueue = Promise.resolve();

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

async function api(method, path, body, extraHeaders = {}) {
  const bearer = token();
  if (!bearer) throw Object.assign(new Error('signed out'), { signedOut: true });
  const response = await fetch(path, { method, headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json', ...extraHeaders }, body });
  if (response.status === 401) { sessionStorage.removeItem('admin_token'); throw Object.assign(new Error('signed out'), { signedOut: true }); }
  return { ok: response.ok, status: response.status, body: await response.json().catch(() => ({})) };
}

function catalogWrite(method, body) {
  const operation = catalogWriteQueue.then(async () => {
    if (!catalogRevision) return { ok: false, status: 409, body: { reason: 'catalog_changed' } };
    const result = await api(method, '/admin/api/catalog', body, { 'if-match': catalogRevision });
    if (result.ok) catalogRevision = result.body.revision;
    else if (result.status === 409) catalogRevision = undefined;
    return result;
  });
  catalogWriteQueue = operation.catch(() => {});
  return operation;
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
    description.textContent = (review.clientName || 'Connected assistant') + ' requests: ' + review.summary
      + ' (expires ' + new Date(review.expiresAt).toLocaleString() + ')';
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

async function loadScheduledAnnouncements() {
  const result = await api('GET', '/admin/api/scheduled-announcements');
  const area = $('scheduled-announcements');
  area.textContent = '';
  if (!result.ok) { area.textContent = 'Scheduled announcement approvals are unavailable.'; return; }
  if (!result.body.requests.length) { area.textContent = 'No scheduled announcements are pending.'; return; }
  for (const request of result.body.requests) {
    const row = document.createElement('div');
    const detail = document.createElement('p');
    detail.textContent = (request.clientName || 'Connected assistant') + ' — ' + request.state + ': '
      + request.text + ' — ' + request.destination + ' — ' + new Date(request.dueAt).toLocaleString() + ' (' + request.dueAt + ')'
      + ' — speakers: ' + request.targets.join(', ');
    row.append(detail);
    for (const approved of request.state === 'pending' ? [true, false] : []) {
      const button = document.createElement('button');
      button.textContent = approved ? 'Approve scheduled announcement' : 'Decline';
      button.onclick = async () => {
        button.disabled = true;
        try {
          const decision = await api('POST', '/admin/api/scheduled-announcements/decision', JSON.stringify({ id: request.id, approved }));
          setStatus(decision.ok ? 'Decision recorded; nothing played now.' : 'Decision not recorded.', !decision.ok);
          await loadScheduledAnnouncements();
        } catch (error) { fail(error); }
      };
      row.append(button);
    }
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel scheduled announcement';
    cancel.onclick = async () => {
      cancel.disabled = true;
      try {
        const result = await api('POST', '/admin/api/scheduled-announcements/cancel', JSON.stringify({ id: request.id }));
        setStatus(result.ok ? 'Scheduled announcement cancelled.' : 'Cancellation refused.', !result.ok);
        await loadScheduledAnnouncements();
      } catch (error) { fail(error); }
    };
    row.append(cancel);
    area.append(row);
  }
}

async function loadAllEchoAnnouncements() {
  const result = await api('GET', '/admin/api/all-echo-announcements');
  const area = $('all-echo-announcements');
  area.textContent = '';
  if (!result.ok) { area.textContent = 'All-Echo approvals are unavailable.'; return; }
  if (!result.body.requests.length) { area.textContent = 'No all-Echo announcements are waiting.'; return; }
  for (const request of result.body.requests) {
    const row = document.createElement('div');
    const detail = document.createElement('p');
    detail.textContent = request.clientName + ' requests: ' + request.text + ' (expires ' + new Date(request.expiresAt).toLocaleString() + ')';
    row.append(detail, technicalId(request.clientId, 'Copy connection ID'));
    for (const [label, targets] of [['Included', request.included], ['Excluded', request.excluded]]) {
      const heading = document.createElement('h3');
      heading.textContent = label;
      const list = document.createElement('ul');
      for (const target of targets) {
        const item = document.createElement('li');
        const text = document.createElement('span');
        text.textContent = target.name + (target.reason ? ' — ' + target.reason.replaceAll('_', ' ') : '');
        item.append(text, technicalId(target.id));
        list.append(item);
      }
      if (!targets.length) { const item = document.createElement('li'); item.textContent = 'None'; list.append(item); }
      row.append(heading, list);
    }
    for (const approved of [true, false]) {
      const button = document.createElement('button');
      button.textContent = approved ? 'Approve this exact announcement' : 'Decline';
      button.onclick = async () => {
        button.disabled = true;
        try {
          const decision = await api('POST', '/admin/api/all-echo-announcements/decision', JSON.stringify({ id: request.id, approved }));
          setStatus(decision.ok ? 'Decision recorded; the requesting connection must retry. Nothing played now.' : 'Decision not recorded.', !decision.ok);
          await loadAllEchoAnnouncements();
        } catch (error) { fail(error); }
      };
      row.append(button);
    }
    area.append(row);
  }
}

async function loadManagementApprovals() {
  const result = await api('GET', '/admin/api/management-approvals');
  const area = $('management-approvals');
  area.textContent = '';
  if (!result.ok) { area.textContent = 'Settings approvals are unavailable.'; return; }
  if (!result.body.requests.length) { area.textContent = 'No settings changes are waiting.'; return; }
  const inventory = await api('GET', '/admin/api/devices');
  const data = inventory.ok ? inventory.body : {};
  const names = new Map([...(data.devices || []), ...(data.speakers || []), ...(data.catalogOnly || [])]
    .map((item) => [item.id, item.name || 'Unavailable device']));
  const label = (id) => names.get(id) || 'Unavailable device';
  const readable = (entry) => {
    if (!entry || !Array.isArray(entry.members)) return entry;
    return { ...entry, members: entry.members.map(label) };
  };
  for (const request of result.body.requests) {
    const row = document.createElement('div');
    const title = document.createElement('p');
    title.textContent = request.clientName + ' requests a settings change (expires ' + new Date(request.expiresAt).toLocaleString() + ').';
    row.append(title, technicalId(request.clientId, 'Copy connection ID'));
    for (const before of request.before) {
      const after = request.after.find((item) => item.id === before.id);
      const heading = document.createElement('h3');
      heading.textContent = names.get(before.id) || before.entry?.name || before.entry?.connection || 'Unavailable target';
      const details = document.createElement('pre');
      details.textContent = 'Current: ' + JSON.stringify(readable(before.entry), null, 2)
        + '\nRequested: ' + JSON.stringify(readable(after?.entry), null, 2);
      row.append(heading, details, technicalId(before.id));
      const members = new Set([...(before.entry?.members || []), ...(after?.entry?.members || [])]);
      for (const member of members) {
        const memberName = document.createElement('span');
        memberName.textContent = 'Group member: ' + label(member);
        row.append(memberName, technicalId(member));
      }
    }
    for (const approved of [true, false]) {
      const button = document.createElement('button');
      button.textContent = approved ? 'Approve this exact settings change' : 'Decline';
      button.onclick = async () => {
        button.disabled = true;
        try {
          const decision = await api('POST', '/admin/api/management-approvals/decision', JSON.stringify({ id: request.id, approved }));
          setStatus(decision.ok ? 'Decision recorded. The requesting connection must retry; nothing changed now.' : 'Decision not recorded.', !decision.ok);
          await loadManagementApprovals();
        } catch (error) { fail(error); }
      };
      row.append(button);
    }
    area.append(row);
  }
}

async function loadApprovalHistory() {
  const area = $('approval-history');
  area.textContent = '';
  const [settings, announcements, personal, scheduled, inventory] = await Promise.all([
    api('GET', '/admin/api/management-approvals/history'),
    api('GET', '/admin/api/all-echo-announcements/history'),
    api('GET', '/admin/api/personal-reviews/history'),
    api('GET', '/admin/api/scheduled-announcements/history'),
    api('GET', '/admin/api/devices'),
  ]);
  const data = inventory.ok ? inventory.body : {};
  const names = new Map([...(data.devices || []), ...(data.speakers || []), ...(data.catalogOnly || [])]
    .map((item) => [item.id, item.name || 'Unavailable device']));
  const name = (id) => names.get(id) || 'Unavailable device';
  if (!settings.ok) area.append('Settings history is unavailable.');
  else for (const request of settings.body.requests || []) {
    const row = document.createElement('div');
    const heading = document.createElement('h3');
    heading.textContent = 'Settings: ' + request.clientName + ' — ' + request.state + ' (' + new Date(request.at).toLocaleString() + ')';
    row.append(heading);
    for (const before of request.before) {
      const after = request.after.find((item) => item.id === before.id);
      const display = (entry) => entry && Array.isArray(entry.members)
        ? { ...entry, members: entry.members.map(name) } : entry;
      const detail = document.createElement('pre');
      detail.textContent = (names.get(before.id) || before.entry?.name || before.entry?.connection || 'Unavailable target')
        + '\nBefore: ' + JSON.stringify(display(before.entry), null, 2)
        + '\nRequested: ' + JSON.stringify(display(after?.entry), null, 2);
      row.append(detail, technicalId(before.id));
    }
    area.append(row);
  }
  if (!announcements.ok) area.append('All-Echo history is unavailable.');
  else for (const request of announcements.body.requests || []) {
    const row = document.createElement('div');
    const heading = document.createElement('h3');
    heading.textContent = 'All-Echo: ' + request.clientName + ' — ' + request.state;
    const detail = document.createElement('p');
    detail.textContent = 'Included: ' + request.included.map((item) => item.name).join(', ')
      + '. Excluded: ' + request.excluded.map((item) => item.name + ' (' + item.reason + ')').join(', ')
      + '. Batch: ' + (request.batchStatus || 'not sent') + '. Playback was not confirmed.';
    row.append(heading, detail);
    area.append(row);
  }
  if (!personal.ok && personal.status !== 404) area.append('Personal action history is unavailable.');
  else for (const review of personal.body.reviews || []) {
    const row = document.createElement('p');
    row.textContent = 'Personal action: ' + review.clientName + ' — ' + review.state + ' — ' + review.summary
      + ' (' + new Date(review.at).toLocaleString() + '). Approval does not confirm delivery.';
    area.append(row);
  }
  if (!scheduled.ok && scheduled.status !== 404) area.append('Scheduled announcement history is unavailable.');
  else for (const request of scheduled.body.requests || []) {
    const row = document.createElement('p');
    row.textContent = 'Scheduled announcement: ' + request.clientName + ' — ' + request.state + ' — ' + request.text
      + ' — ' + request.destination + ' — ' + new Date(request.dueAt).toLocaleString()
      + ' — speakers: ' + request.targets.join(', ') + ' — authorization: ' + request.authorization
      + '. Alexa acceptance does not confirm playback.';
    area.append(row);
  }
  if (settings.ok && announcements.ok && personal.ok && scheduled.ok && !(settings.body.requests || []).length
    && !(announcements.body.requests || []).length && !(personal.body.reviews || []).length && !(scheduled.body.requests || []).length) {
    area.textContent = 'No retained approval history.';
  }
}

async function loadDiagnostics() {
  const [health, audit] = await Promise.all([
    api('GET', '/admin/api/personal-grants/health'), api('GET', '/admin/api/personal-grants/audit'),
  ]);
  $('connection-health').textContent = health.ok ? 'Alexa connection: ' + health.body.health : 'Connection health unavailable.';
  const area = $('audit-history');
  area.textContent = '';
  if (!audit.ok) { area.textContent = 'Audit history unavailable.'; return; }
  for (const record of audit.body.records || []) {
    const row = document.createElement('p');
    row.textContent = new Date(record.at).toLocaleString() + ' — ' + record.policy + ': ' + record.outcome
      + (record.connection ? ' — ' + record.connection : '') + (record.target ? ' — ' + record.target : '');
    area.append(row);
  }
  if (!(audit.body.records || []).length) area.textContent = 'No recorded permission activity.';
}

let selectedGrantClient = '';
function technicalId(id, label = 'Copy ID') {
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Technical details';
  const copy = document.createElement('button');
  copy.textContent = label;
  copy.onclick = () => navigator.clipboard.writeText(id).catch(fail);
  details.append(summary, copy);
  return details;
}
function speechPermissionEditor(area, client, device, refreshed) {
  for (const [action, title] of [['announce', 'Announce / speak'], ['volume', 'Volume'], ['urgent', 'Urgent bypass']]) {
    const permission = device.permissions[action];
    const label = document.createElement('label');
    const text = document.createElement('span');
    text.textContent = title + ': ' + permission.status + ' — ' + permission.reason + ' ';
    const select = document.createElement('select');
    select.ariaLabel = title + ' for ' + device.name + ' and ' + client.name;
    for (const [value, name] of [['inherit', 'Use bridge default'], ['allow', 'Allow'], ['ask', 'Ask'], ['off', 'Off']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = name;
      select.append(option);
    }
    select.value = permission.mode;
    select.onchange = async () => {
      select.disabled = true;
      try {
        const result = await api('POST', '/admin/api/personal-grants/speech-permissions', JSON.stringify({
          client: client.id, target: device.id, action, mode: select.value, revision: permission.revision,
        }));
        setStatus(result.ok ? 'Permission updated for this connection and target.' : 'Permission was not changed; refresh and try again.', !result.ok);
        await refreshed();
      } catch (error) { fail(error); }
      finally { select.disabled = false; }
    };
    label.append(text, select);
    area.append(label);
  }
}
function notificationPermissionEditor(area, client, device, refreshed) {
  const notification = device.notification;
  for (const [task, title, field, editable] of [
    ['create-reminder', 'Reminders', 'reminder', 'canEditReminder'],
    ['create-timer', 'Timers', 'timer', 'canEditTimer'],
  ]) {
    const permission = notification[field];
    const label = document.createElement('label');
    const text = document.createElement('span');
    text.textContent = title + ': ' + permission.status + ' — ' + permission.reason + ' ';
    label.append(text);
    if (notification.target) {
      const select = document.createElement('select');
      select.ariaLabel = title + ' for ' + device.name + ' and ' + client.name;
      for (const [value, name] of [['inherit', 'Use general grant'], ['ask', 'Ask'], ['allow', 'Allow under general grant'], ['deny', 'Off']]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = name;
        select.append(option);
      }
      select.value = permission.override;
      select.disabled = !notification[editable];
      select.onchange = async () => {
        select.disabled = true;
        try {
          const result = await api('POST', '/admin/api/personal-grants/policy', JSON.stringify({
            client: client.id, target: notification.target, task, override: select.value, revision: permission.revision,
          }));
          setStatus(result.ok ? title + ' permission updated.' : title + ' permission was not changed.', !result.ok);
          await refreshed();
        } catch (error) { fail(error); }
      };
      label.append(select);
    }
    area.append(label);
  }
  if (notification.target) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = notification.generalGrant;
    box.disabled = !notification.generalGrant && !notification.canEditReminder;
    const text = document.createElement('span');
    text.textContent = ' Standing grant for reminders and timers on this Echo (separate task restrictions still apply).';
    box.onchange = async () => {
      box.disabled = true;
      try {
        const result = await api('POST', '/admin/api/personal-grants/target-grant', JSON.stringify({
          client: client.id, target: notification.target, policy: 'echo-notifications',
          allowed: box.checked, revision: notification.revision,
        }));
        setStatus(result.ok ? 'Reminder and timer grant updated.' : 'Grant was not changed; refresh and try again.', !result.ok);
        await refreshed();
      } catch (error) { fail(error); }
    };
    label.append(box, text);
    area.append(label);
  }
  const scheduled = device.scheduled;
  const label = document.createElement('label');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = scheduled.standing;
  box.disabled = !scheduled.target || (!scheduled.standing && scheduled.status === 'Off');
  const text = document.createElement('span');
  text.textContent = ' Scheduled announcements: ' + scheduled.status + ' — ' + scheduled.reason;
  box.onchange = async () => {
    box.disabled = true;
    try {
      const result = await api('POST', '/admin/api/personal-grants/target-grant', JSON.stringify({
        client: client.id, target: scheduled.target, policy: 'scheduled-announcements',
        allowed: box.checked, revision: scheduled.revision,
      }));
      setStatus(result.ok ? 'Scheduled-announcement grant updated.' : 'Grant was not changed; refresh and try again.', !result.ok);
      await refreshed();
    } catch (error) { fail(error); }
  };
  label.append(box, text);
  area.append(label);
}
async function refreshOpenSpeechDetails() {
  for (const details of document.querySelectorAll('details.speech-permissions')) {
    if (details.open && details.refreshSpeech) await details.refreshSpeech();
  }
}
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
    option.textContent = client.name;
    connection.append(option);
  }
  if (!scope.connections.some((client) => client.id === selectedGrantClient)) selectedGrantClient = scope.connections[0]?.id || '';
  connection.value = selectedGrantClient;
  connection.onchange = () => { selectedGrantClient = connection.value; return loadGrants().catch(fail); };
  area.append(connection);
  const selectedConnection = scope.connections.find((client) => client.id === selectedGrantClient);
  if (selectedConnection) {
    const speechSection = document.createElement('section');
    const speechTitle = document.createElement('h3');
    speechTitle.textContent = 'Speech permissions by Echo or group';
    speechSection.append(speechTitle);
    const [speechReply, matrixReply] = await Promise.all([
      api('GET', '/admin/api/personal-grants/speech-permissions?client=' + encodeURIComponent(selectedGrantClient)),
      api('GET', '/admin/api/personal-grants/permission-matrix?client=' + encodeURIComponent(selectedGrantClient)),
    ]);
    if (!speechReply.ok || !Array.isArray(speechReply.body.devices)) {
      speechSection.append('Speech permissions are unavailable.');
    } else {
      const note = document.createElement('p');
      note.textContent = 'These settings apply to the connection, subject to owner-wide restrictions. Speaker groups are separate targets. Alexa acceptance does not confirm playback.';
      speechSection.append(note);
      for (const device of speechReply.body.devices) {
        const details = document.createElement('details');
        const heading = document.createElement('summary');
        heading.textContent = device.name + (device.online ? '' : ' (offline)');
        details.append(heading);
        speechPermissionEditor(details, selectedConnection, device, async () => {
          await loadGrants();
          await refreshOpenSpeechDetails();
        });
        const matrixDevice = matrixReply.ok && Array.isArray(matrixReply.body.devices)
          ? matrixReply.body.devices.find((item) => item.id === device.id) : undefined;
        if (matrixDevice) notificationPermissionEditor(details, selectedConnection, matrixDevice, async () => {
          await loadGrants();
          await refreshOpenSpeechDetails();
        });
        speechSection.append(details);
      }
    }
    area.append(speechSection);
    const labels = document.createElement('textarea');
    labels.value = (selectedConnection.assistantLabels || []).join('\n');
    labels.ariaLabel = 'Assistant labels for ' + selectedConnection.name;
    const caption = document.createElement('p');
    caption.textContent = 'Assistant names sharing this connection (one per line). These labels do not identify or authorize callers; all share the same connection permissions.';
    const saveLabels = document.createElement('button');
    saveLabels.textContent = 'Save assistant names';
    saveLabels.onclick = async () => {
      saveLabels.disabled = true;
      try {
        const names = labels.value.split('\n').map((name) => name.trim()).filter(Boolean);
        const result = await api('POST', '/admin/api/personal-grants/assistants',
          JSON.stringify({ client: selectedConnection.id, labels: names, revision: selectedConnection.assistantLabelsRevision }));
        setStatus(result.ok ? 'Assistant names saved; permissions were not changed.' : 'Assistant names were not saved.', !result.ok);
        if (result.ok) await loadGrants();
      } catch (error) { fail(error); }
      finally { saveLabels.disabled = false; }
    };
    area.append(caption, labels, saveLabels, technicalId(selectedConnection.id));
    const viewSection = document.createElement('fieldset');
    const viewTitle = document.createElement('legend');
    viewTitle.textContent = 'View management settings';
    const viewLabel = document.createElement('label');
    const viewBox = document.createElement('input');
    viewBox.type = 'checkbox';
    viewBox.checked = selectedConnection.viewManagement === true;
    const viewText = document.createElement('span');
    viewText.textContent = ' Allow this connection to read devices, owner metadata, connections, and grants. Everyone sharing this connection has the same access. This does not allow changes.';
    viewLabel.append(viewBox, viewText);
    const saveView = document.createElement('button');
    saveView.textContent = 'Save view access';
    saveView.onclick = async () => {
      saveView.disabled = true;
      try {
        const result = await api('POST', '/admin/api/personal-grants/management-view',
          JSON.stringify({ client: selectedGrantClient, allowed: viewBox.checked, revision: selectedConnection.managementViewRevision }));
        setStatus(result.ok ? 'Management view access updated.' : 'Management view access was not changed.', !result.ok);
        if (result.ok) await loadGrants();
      } catch (error) { fail(error); }
      finally { saveView.disabled = false; }
    };
    viewSection.append(viewTitle, viewLabel, saveView);
    area.append(viewSection);
    const manageSection = document.createElement('fieldset');
    const manageTitle = document.createElement('legend');
    manageTitle.textContent = 'Manage settings: device metadata only';
    const manageInfo = document.createElement('p');
    manageInfo.textContent = 'Delegate room, floor and description edits only on selected cataloged devices. This does not allow changes to grants, restrictions, or other settings. Assistants sharing the connection share this scope.';
    const configure = document.createElement('button');
    configure.textContent = 'Review metadata scope';
    const manageReview = document.createElement('div');
    configure.onclick = async () => {
      manageReview.textContent = '';
      try {
        const inventory = await api('GET', '/admin/api/devices');
        if (!inventory.ok) { setStatus('Device inventory is unavailable; no scope changed.', true); return; }
        const data = inventory.body;
        const targets = new Map();
        for (const device of [...(data.devices || []), ...(data.speakers || []), ...(data.catalogOnly || [])]) {
          if (device.catalog && device.id) targets.set(device.id, device.name || 'Unavailable catalog device');
        }
        const boxes = [];
        for (const [id, name] of targets) {
          const label = document.createElement('label');
          const box = document.createElement('input');
          box.type = 'checkbox';
          box.value = id;
          box.checked = (selectedConnection.managementMetadataTargets || []).includes(id);
          const text = document.createElement('span');
          text.textContent = ' ' + name;
          label.append(box, text);
          manageReview.append(label, technicalId(id));
          boxes.push(box);
        }
        if (!boxes.length) { const none = document.createElement('p'); none.textContent = 'No cataloged devices are available.'; manageReview.append(none); }
        const save = document.createElement('button');
        save.textContent = 'Authorize selected metadata scope';
        save.onclick = async () => {
          save.disabled = true;
          try {
            const result = await api('POST', '/admin/api/personal-grants/management-metadata',
              JSON.stringify({ client: selectedGrantClient, targets: boxes.filter((box) => box.checked).map((box) => box.value),
                revision: selectedConnection.managementMetadataRevision }));
            setStatus(result.ok ? 'Metadata management scope updated.' : 'Metadata scope was not changed.', !result.ok);
            if (result.ok) await loadGrants();
          } catch (error) { fail(error); }
          finally { save.disabled = false; }
        };
        manageReview.append(save);
      } catch (error) { fail(error); }
    };
    manageSection.append(manageTitle, manageInfo, configure, manageReview);
    area.append(manageSection);
    const permissionSection = document.createElement('fieldset');
    const permissionTitle = document.createElement('legend');
    permissionTitle.textContent = 'Manage other assistants’ permissions';
    const permissionInfo = document.createElement('p');
    permissionInfo.textContent = 'Delegate only the selected kinds of permission on selected targets for selected other connections. Everyone sharing this connection shares the scope. Self-grants require owner approval; other settings and delegation of management rights are not covered.';
    permissionSection.append(permissionTitle, permissionInfo);
    const savedScope = selectedConnection.managementPermissionScope || { clients: [], targets: [], actions: [] };
    const selection = (heading, items, selected) => {
      const group = document.createElement('fieldset');
      const legend = document.createElement('legend');
      legend.textContent = heading;
      group.append(legend);
      const boxes = items.map(([id, name]) => {
        const label = document.createElement('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = id;
        box.checked = selected.includes(id);
        const text = document.createElement('span');
        text.textContent = ' ' + name;
        label.append(box, text);
        group.append(label);
        return box;
      });
      permissionSection.append(group);
      return boxes;
    };
    const subjectBoxes = selection('Other connections', scope.connections.filter((client) => client.id !== selectedConnection.id)
      .map((client) => [client.id, client.name]), savedScope.clients);
    const targetBoxes = selection('Speakers and groups', speechReply.ok && Array.isArray(speechReply.body.devices)
      ? speechReply.body.devices.map((device) => [device.id, device.name]) : [], savedScope.targets);
    const actionBoxes = selection('Permission types', [
      ['speech', 'Announcements, volume and urgent bypass'],
      ['notifications', 'Reminder and timer grants and overrides'],
      ['scheduled', 'Scheduled-announcement grants'],
    ], savedScope.actions);
    const saveScope = async (revoke) => {
      const checked = (boxes) => boxes.filter((box) => box.checked).map((box) => box.value);
      const selected = revoke ? { clients: [], targets: [], actions: [] }
        : { clients: checked(subjectBoxes), targets: checked(targetBoxes), actions: checked(actionBoxes) };
      if (!revoke && (!selected.clients.length || !selected.targets.length || !selected.actions.length)) {
        setStatus('Select at least one connection, target and permission type, or revoke the scope.', true);
        return;
      }
      try {
        const result = await api('POST', '/admin/api/personal-grants/management-permissions',
          JSON.stringify({ client: selectedConnection.id, ...selected, revision: selectedConnection.managementPermissionRevision }));
        setStatus(result.ok ? 'Permission management scope updated.' : 'Scope was not changed; refresh and try again.', !result.ok);
        if (result.ok) await loadGrants();
      } catch (error) { fail(error); }
    };
    const savePermissionScope = document.createElement('button');
    savePermissionScope.textContent = 'Authorize selected permission scope';
    savePermissionScope.onclick = () => saveScope(false);
    const revokePermissionScope = document.createElement('button');
    revokePermissionScope.textContent = 'Revoke permission management';
    revokePermissionScope.onclick = () => saveScope(true);
    permissionSection.append(savePermissionScope, revokePermissionScope);
    area.append(permissionSection);
  }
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
        : key === 'announcementSpeakers' ? !scope.complete.announcements : !scope.complete.lists);
      mode.append(option);
    }
    mode.value = current?.mode || 'ask';
    section.append(mode);
    const review = document.createElement('div');
    const boxes = (scope[key] || []).map((target, index) => {
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.id = 'grant-' + policy + '-target-' + index;
      box.value = target.id;
      box.checked = !!current?.targets.includes(target.id);
      box.disabled = mode.value !== 'selected';
      box.onchange = () => { review.textContent = ''; };
      const text = document.createElement('span');
      text.textContent = target.name + ' ';
      label.append(box, text);
      section.append(label, technicalId(target.id));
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
        details.textContent = 'Connection: ' + (selectedConnection?.name || 'Unknown') + '\n'
          + 'Permission: ' + formTitle + '\n'
          + 'Scope: ' + draft.mode + '\n'
          + 'Targets: ' + (draft.names || []).map((target) => target.name).join(', ') + '\n'
          + draft.notice;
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
  addGrantForm({
    policy: 'scheduled-announcements', title: 'Allow scheduled announcements without another prompt',
    key: 'announcementSpeakers',
    current: active.find((grant) => grant.client === selectedGrantClient && grant.policy === 'scheduled-announcements'),
    recurrence: false,
  });

  const policyTitle = document.createElement('h3');
  policyTitle.textContent = 'Per-Echo notification policy';
  area.append(policyTitle);
  const timerIds = new Set(scope.timers.map((target) => target.id));
  for (const [index, echo] of scope.notificationDevices.entries()) {
    const section = document.createElement('fieldset');
    const heading = document.createElement('legend');
    heading.textContent = echo.name;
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
            ...(state.body.taskRevisions ? { revision: state.body.taskRevisions[task] } : {}),
          }));
          setStatus(result.ok ? taskTitle + ' policy updated for this connection.' : 'Policy was not updated.', !result.ok);
          await loadGrants();
        } catch (error) { fail(error); }
      };
      const text = document.createElement('span');
      text.textContent = ' ' + taskTitle + ' (' + (selectedConnection?.name || 'Unknown') + ')';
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
    const label = grant.policy === 'echo-notifications' ? 'reminder/timer creation' : grant.policy === 'scheduled-announcements' ? 'scheduled announcements' : 'list-item addition';
    const connectionName = scope.connections.find((client) => client.id === grant.client)?.name || 'Unknown connection';
    const targets = [...scope.echoes, ...scope.lists, ...(scope.announcementSpeakers || [])];
    row.textContent = connectionName + ': ' + label + ' (' + grant.mode + ', revision ' + grant.revision
      + (grant.policy === 'echo-notifications' ? ', repeating reminders ' + (grant.recurring === true ? 'permitted' : 'not permitted') : '')
      + ') Targets: ' + grant.targets.map((id) => targets.find((target) => target.id === id)?.name || 'Unavailable target').join(', ');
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
  room: (entry && entry.room) || '',
  floor: (entry && entry.floor) || '',
  extra: entry ? { groupKind: entry.groupKind, members: entry.members, personalNotifications: entry.personalNotifications, speaker: entry.speaker } : {},
  operations: (entry && entry.operations) || {},
});

async function load() {
  setStatus('Loading devices...');
  await loadPersonalReviews();
  await loadScheduledAnnouncements();
  await loadAllEchoAnnouncements();
  await loadManagementApprovals();
  await loadApprovalHistory();
  await loadGrants();
  await loadDiagnostics();
  const result = await api('GET', '/admin/api/devices');
  const data = result.body;
  catalogRevision = data.catalogRevision;
  rows = (data.devices || []).map((d) => fromEntry(d.id, d.name, d.kind, d.capabilities || [], d.catalog, { unsupported: d.supported === false, readOnly: d.writable === false }));
  for (const c of data.catalogOnly || []) rows.push(fromEntry(c.id, 'Unavailable device', '', [], c.catalog));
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
  if (d.room.trim()) e.room = d.room.trim();
  if (d.floor.trim()) e.floor = d.floor.trim();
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
    s.onchange = () => { if (s.value) d.operations[op] = s.value; else delete d.operations[op]; changed(d, { operations: { ...d.operations } }); };
    cell.append(s);
  }
  return cell;
}

const timers = new Map();
const pendingCatalogPatches = new Map();
let speakerRows = [];
function queueCatalogPatch(id, patch) {
  const previous = pendingCatalogPatches.get(id) || {};
  const merged = { ...previous, ...patch };
  if (previous.speaker && patch.speaker) merged.speaker = { ...previous.speaker, ...patch.speaker };
  pendingCatalogPatches.set(id, merged);
  clearTimeout(timers.get(id));
  setStatus('Saving...');
  timers.set(id, setTimeout(async () => {
    const changes = pendingCatalogPatches.get(id);
    pendingCatalogPatches.delete(id);
    try {
      const result = await catalogWrite('PATCH', JSON.stringify({ patch: { [id]: changes } }));
      if (result.ok) {
        const speaker = speakerRows.find((item) => item.id === id);
        if (speaker) {
          const entry = { category: 'other', ...speaker.catalog };
          for (const [field, value] of Object.entries(changes)) {
            if (field === 'speaker') {
              entry.speaker = { ...entry.speaker };
              for (const [key, flag] of Object.entries(value)) {
                if (flag === null || flag === false) delete entry.speaker[key]; else entry.speaker[key] = flag;
              }
            } else if (value === null) delete entry[field]; else entry[field] = value;
          }
          speaker.catalog = entry;
        }
        const device = rows.find((item) => item.id === id);
        if (device) device.inCatalog = true;
        setStatus('Saved (backed up before the change).');
        renderCount();
      } else setStatus(result.status === 409 ? 'Not saved: catalog changed. Refresh before editing again.' : 'Not saved: ' + (result.body.reason || result.body.error || result.status), true);
    } catch (error) { fail(error); }
  }, 400));
}
function renderSpeakers(list) {
  speakerRows = list;
  $('speakers').textContent = '';
  $('speaker-groups').textContent = '';
  for (const s of list) {
    const body = $(s.isGroup ? 'speaker-groups' : 'speakers');
    const f = s.flags || {};
    const tr = body.insertRow();
    const nameCell = tr.insertCell();
    nameCell.textContent = s.name + (s.online ? '' : ' (offline)');
    nameCell.append(technicalId(s.id));
    const permissions = document.createElement('details');
    permissions.className = 'speech-permissions';
    const permissionsTitle = document.createElement('summary');
    permissionsTitle.textContent = 'Assistant permissions';
    const permissionsBody = document.createElement('div');
    permissions.append(permissionsTitle, permissionsBody);
    permissions.refreshSpeech = async () => {
      const result = await api('GET', '/admin/api/personal-grants/speech-permissions');
      permissionsBody.textContent = '';
      if (!result.ok || !result.body.connections) {
        permissionsBody.textContent = 'Speech permissions are unavailable.';
        return;
      }
      for (const client of result.body.connections) {
        const device = client.devices.find((item) => item.id === s.id);
        if (!device) continue;
        const heading = document.createElement('h4');
        heading.textContent = client.name;
        permissionsBody.append(heading);
        speechPermissionEditor(permissionsBody, { id: client.client, name: client.name }, device, async () => {
          await loadGrants();
          await refreshOpenSpeechDetails();
        });
        const matrix = await api('GET', '/admin/api/personal-grants/permission-matrix?client=' + encodeURIComponent(client.client));
        const matrixDevice = matrix.ok && Array.isArray(matrix.body.devices)
          ? matrix.body.devices.find((item) => item.id === s.id) : undefined;
        if (matrixDevice) notificationPermissionEditor(permissionsBody, { id: client.client, name: client.name }, matrixDevice, async () => {
          await loadGrants();
          await refreshOpenSpeechDetails();
        });
      }
    };
    permissions.ontoggle = () => { if (permissions.open) permissions.refreshSpeech().catch(fail); };
    nameCell.append(permissions);
    for (const field of ['room', 'floor']) {
      s[field] = s.catalog?.[field] || '';
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 100;
      input.value = s[field];
      input.ariaLabel = field + ' for ' + s.name;
      input.onchange = () => {
        s[field] = input.value;
        const device = rows.find((item) => item.id === s.id);
        if (device) device[field] = input.value;
        queueCatalogPatch(s.id, { [field]: input.value.trim() || null });
      };
      tr.insertCell().append(input);
    }
    const notifications = document.createElement('input');
    notifications.type = 'checkbox';
    notifications.checked = !!s.personalNotifications;
    notifications.onchange = () => {
      s.personalNotifications = notifications.checked;
      const device = rows.find((item) => item.id === s.id);
      if (device) device.extra.personalNotifications = notifications.checked;
      queueCatalogPatch(s.id, { personalNotifications: notifications.checked });
    };
    tr.insertCell().append(notifications);
    for (const k of ['announce', 'urgent', 'volume']) {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !!f[k];
      box.onchange = () => { f[k] = box.checked; queueCatalogPatch(s.id, { speaker: { [k]: box.checked } }); };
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
      queueCatalogPatch(s.id, { speaker: { volumeMax: f.volumeMax ?? null } });
    };
    tr.insertCell().append(max);
    const boost = document.createElement('input');
    boost.type = 'checkbox';
    boost.checked = !!f.urgentBoost;
    boost.onchange = () => { f.urgentBoost = boost.checked; queueCatalogPatch(s.id, { speaker: { urgentBoost: boost.checked } }); };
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
      queueCatalogPatch(s.id, { speaker: { urgentVolume: f.urgentVolume ?? null } });
    };
    tr.insertCell().append(target);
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
      (speakerRows.find((speaker) => speaker.recoveryRef === record.targetRef)?.name || 'Unknown speaker') + ' (' + record.targetRef + ')', record.boost, record.restore,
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
function changed(d, patch) {
  queueCatalogPatch(d.id, patch);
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
  for (const label of ['Disabled (hidden from AI)', 'Per-operation override', 'Room', 'Floor', 'Note for the agent', '']) head.append(Object.assign(document.createElement('th'), { textContent: label }));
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
    nameCell.append(technicalId(d.id));
    if (d.flags.unsupported) nameCell.append(Object.assign(document.createElement('b'), { textContent: ' NOT SUPPORTED YET', className: 'tag' }));
    else if (d.disabled) nameCell.append(Object.assign(document.createElement('b'), { textContent: ' DISABLED', className: 'tag' }));
    else if (d.flags.readOnly) nameCell.append(Object.assign(document.createElement('b'), { textContent: ' READ ONLY', className: 'tag2' }));
    tr.insertCell().textContent = d.kind;
    const category = select(CATEGORIES, d.category, (v) => { d.category = v; changed(d, { category: v }); });
    const group = select(GROUPS, locked ? 'read-only' : d.group, (v) => { d.group = v; tr.className = rowClass(d); changed(d, { group: v }); });
    category.disabled = locked;
    group.disabled = locked;
    tr.insertCell().append(category);
    tr.insertCell().append(group);
    const off = document.createElement('input');
    off.type = 'checkbox';
    off.checked = d.disabled || !!d.flags.unsupported;
    off.disabled = !!d.flags.unsupported;
    off.title = d.flags.unsupported ? 'No MCP tool supports this device type yet, so it is always hidden from agents.' : '';
    off.onchange = () => { d.disabled = off.checked; render(); changed(d, { disabled: off.checked }); };
    tr.insertCell().append(off);
    tr.insertCell().append(operationsCell(d, locked || d.disabled));
    for (const field of ['room', 'floor']) {
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 100;
      input.value = d[field];
      input.ariaLabel = field + ' for ' + d.name;
      input.onchange = () => {
        d[field] = input.value;
        const speaker = speakerRows.find((item) => item.id === d.id);
        if (speaker) speaker[field] = input.value;
        changed(d, { [field]: input.value.trim() || null });
      };
      tr.insertCell().append(input);
    }
    const note = document.createElement('input');
    note.type = 'text';
    note.className = 'note';
    note.dir = 'auto';
    note.maxLength = 300;
    note.ariaLabel = 'Note for the agent for ' + d.name;
    note.value = d.description;
    note.onchange = () => { d.description = note.value; changed(d, { description: note.value.trim() || null }); };
    tr.insertCell().append(note);
    const remove = document.createElement('button');
    remove.textContent = 'Remove';
    remove.disabled = !d.inCatalog;
    remove.onclick = async () => {
      try {
        clearTimeout(timers.get(d.id));
        pendingCatalogPatches.delete(d.id);
        const result = await catalogWrite('PATCH', JSON.stringify({ remove: [d.id] }));
        if (result.ok) { Object.assign(d, fromEntry(d.id, d.name, d.kind, d.caps, undefined, d.flags)); setStatus('Removed.'); render(); }
        else setStatus(result.status === 409 ? 'Not removed: catalog changed. Refresh before editing again.' : 'Not removed: ' + (result.body.reason || result.status), true);
      } catch (error) { fail(error); }
    };
    tr.insertCell().append(remove);
  }
  renderCount();
}

$('signin').onclick = () => signIn().catch((error) => setStatus('Sign-in failed: ' + error.message, true));
$('refresh-personal').onclick = () => loadPersonalReviews().catch(fail);
$('refresh-scheduled').onclick = () => loadScheduledAnnouncements().catch(fail);
$('refresh-all-echo').onclick = () => loadAllEchoAnnouncements().catch(fail);
$('refresh-management-approvals').onclick = () => loadManagementApprovals().catch(fail);
$('refresh-approval-history').onclick = () => loadApprovalHistory().catch(fail);
$('refresh-diagnostics').onclick = () => loadDiagnostics().catch(fail);
$('refresh-grants').onclick = () => loadGrants().catch(fail);
for (const c of CATEGORIES) $('fc').add(new Option(c, c));
for (const g of GROUPS) $('fg').add(new Option(g, g));
const filterIds = ['q', 'fc', 'fg', 'fn', 'fd'];
let savedFilters = {};
try { savedFilters = JSON.parse(localStorage.getItem('catalog_filters') || '{}'); } catch { /* use defaults */ }
if (!savedFilters || typeof savedFilters !== 'object' || Array.isArray(savedFilters)) savedFilters = {};
for (const id of filterIds) {
  const control = $(id);
  if (typeof savedFilters[id] === (control.type === 'checkbox' ? 'boolean' : 'string')) {
    if (control.type === 'checkbox') control.checked = savedFilters[id];
    else control.value = savedFilters[id];
  }
  control.oninput = () => {
    const values = Object.fromEntries(filterIds.map((key) => [key, $(key).type === 'checkbox' ? $(key).checked : $(key).value]));
    localStorage.setItem('catalog_filters', JSON.stringify(values));
    render();
  };
}
const tabIds = ['devices', 'assistants', 'approvals', 'diagnostics'];
function selectTab(name, focus = false) {
  if (!tabIds.includes(name)) name = 'devices';
  for (const id of tabIds) {
    const tab = $('tab-' + id);
    const selected = id === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $('panel-' + id).hidden = !selected;
    if (selected && focus) tab.focus();
  }
  localStorage.setItem('catalog_tab', name);
}
for (const [index, id] of tabIds.entries()) {
  const tab = $('tab-' + id);
  tab.onclick = () => selectTab(id);
  tab.onkeydown = (event) => {
    const next = event.key === 'ArrowRight' ? (index + 1) % tabIds.length
      : event.key === 'ArrowLeft' ? (index + tabIds.length - 1) % tabIds.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? tabIds.length - 1 : -1;
    if (next >= 0) { event.preventDefault(); selectTab(tabIds[next], true); }
  };
}
selectTab(localStorage.getItem('catalog_tab') || 'devices');

$('download').onclick = () => {
  const devices = {};
  for (const d of rows) if (d.inCatalog) devices[d.id] = entryOf(d);
  for (const s of speakerRows) {
    if (s.catalog || Object.keys(s.flags || {}).length) {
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
    const result = await catalogWrite('PUT', await file.text());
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
:root {
  color-scheme: light;
  --cp-bg: #f7f4ef;
  --cp-bg-elevated: #fcfbf8;
  --cp-surface: #ffffff;
  --cp-surface-soft: #f5f5f5;
  --cp-border: #dedede;
  --cp-border-strong: #919191;
  --cp-text: #242424;
  --cp-text-muted: #5c5c5c;
  --cp-text-soft: #6f6f6f;
  --cp-accent: #b11f4b;
  --cp-accent-hover: #9a1a41;
  --cp-accent-soft: rgba(177, 31, 75, 0.08);
  --cp-accent-fg: #ffffff;
  --cp-success: #16a34a;
  --cp-danger: #dc2626;
  --cp-warning: #f59e0b;
  --cp-link: #0078d4;
  --cp-shadow: 0 18px 48px rgba(0, 0, 0, 0.12);
  --cp-overlay: rgba(255, 255, 255, 0.8);
  --cp-panel: rgba(255, 255, 255, 0.86);
  --cp-panel-strong: rgba(255, 255, 255, 0.96);
  --cp-sheen: rgba(255, 255, 255, 0.55);
  --cp-highlight: rgba(177, 31, 75, 0.12);
}
html[data-theme="dark"] {
  color-scheme: dark;
  --cp-bg: #3d3b3a;
  --cp-bg-elevated: #343231;
  --cp-surface: #292929;
  --cp-surface-soft: #2e2e2e;
  --cp-border: #474747;
  --cp-border-strong: #5f5f5f;
  --cp-text: #dedede;
  --cp-text-muted: #919191;
  --cp-text-soft: #b0b0b0;
  --cp-accent: #fd8ea1;
  --cp-accent-hover: #fb7b91;
  --cp-accent-soft: rgba(253, 142, 161, 0.14);
  --cp-accent-fg: #1a1a1a;
  --cp-success: #4ade80;
  --cp-danger: #f87171;
  --cp-warning: #fbbf24;
  --cp-link: #4da6ff;
  --cp-shadow: 0 18px 48px rgba(0, 0, 0, 0.32);
  --cp-overlay: rgba(41, 41, 41, 0.88);
  --cp-panel: rgba(41, 41, 41, 0.72);
  --cp-panel-strong: rgba(41, 41, 41, 0.96);
  --cp-sheen: rgba(255, 255, 255, 0.04);
  --cp-highlight: rgba(253, 142, 161, 0.12);
}
body{font:14px "Segoe UI",Aptos,Calibri,-apple-system,BlinkMacSystemFont,sans-serif;margin:16px;background:var(--cp-bg);color:var(--cp-text)}
header,[role=tablist]{display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding:8px 0;border-bottom:1px solid var(--cp-border)}
button,input,select,textarea{font:inherit;color:var(--cp-text);background:var(--cp-surface);border:1px solid var(--cp-border-strong);border-radius:.625rem;padding:6px}
button{cursor:pointer}button:disabled{cursor:not-allowed;opacity:.6}
[role=tab][aria-selected=true]{background:var(--cp-accent);color:var(--cp-accent-fg)}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--cp-accent);outline-offset:2px}
fieldset{border:1px solid var(--cp-border);border-radius:1rem;margin:12px 0;padding:12px}
table{border-collapse:collapse;width:100%;margin-top:8px}
.table-wrap{overflow-x:auto}
th,td{border-bottom:1px solid var(--cp-border);padding:6px;text-align:left;vertical-align:middle}
th{background:var(--cp-surface-soft)}th.sortable{cursor:pointer}
input[type=text]{width:100%;box-sizing:border-box}input[type=text].note{min-width:280px}#q{max-width:260px}
.muted{color:var(--cp-text-muted)}.bad,.tag{color:var(--cp-danger)}
.off{color:var(--cp-text-muted)}.tag,.tag2{display:inline-block}.tag2{color:var(--cp-text-soft)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font-family:Consolas,"Courier New",Courier,monospace}
[hidden]{display:none!important}
`;

export function adminPage(nonce: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Alexa control panel</title>
<script nonce="${nonce}">
  (() => {
    const param = new URLSearchParams(window.location.search).get("scoutTheme");
    const theme =
      param || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    document.documentElement.setAttribute("data-theme", theme);
  })();
</script>
<style nonce="${nonce}">${PAGE_STYLE}</style>
</head><body>
<h1>Alexa control panel</h1>
<p id="status" class="muted"></p>
<div id="login" hidden><p>Sign in as the owner to manage the device catalog and review personal requests.</p><button id="signin">Sign in</button></div>
<div id="app" hidden>
<div role="tablist" aria-label="Control panel sections">
  <button role="tab" id="tab-devices" aria-controls="panel-devices" aria-selected="true">Devices</button>
  <button role="tab" id="tab-assistants" aria-controls="panel-assistants" aria-selected="false" tabindex="-1">Assistants</button>
  <button role="tab" id="tab-approvals" aria-controls="panel-approvals" aria-selected="false" tabindex="-1">Approvals</button>
  <button role="tab" id="tab-diagnostics" aria-controls="panel-diagnostics" aria-selected="false" tabindex="-1">Diagnostics</button>
</div>
<section role="tabpanel" id="panel-approvals" aria-labelledby="tab-approvals" hidden>
<h2>Personal action approvals</h2>
<p>Review the exact request. A decision does not send anything to Alexa; the requesting client must retry.</p>
<button id="refresh-personal">Refresh approvals</button>
<div id="personal-reviews"></div>
<h2>Scheduled announcement approvals</h2>
<p>Approve the exact message, destination and time. The bridge will not play it now. Missed announcements are not played late.</p>
<button id="refresh-scheduled">Refresh scheduled announcements</button>
<div id="scheduled-announcements"></div>
<h2>All-Echo announcement approvals</h2>
<p>One approval covers this exact message and included speakers, not a standing grant. Excluded speakers will not receive it. Assistants sharing the connection share its access. Alexa acceptance does not confirm playback.</p>
<button id="refresh-all-echo">Refresh all-Echo approvals</button>
<div id="all-echo-announcements"></div>
<h2>Settings change approvals</h2>
<p>Approve only the exact displayed settings change for the requesting connection. Other assistants sharing that connection share its access. If the catalog changes before execution, a new review is required.</p>
<button id="refresh-management-approvals">Refresh settings approvals</button>
<div id="management-approvals"></div>
<h2>Approval history</h2>
<p>Settings, personal and completed scheduled history is retained encrypted for 30 days. Records from before history was enabled may be unavailable. All-Echo message text is removed after the decision. Alexa acceptance never confirms playback.</p>
<button id="refresh-approval-history">Refresh history</button>
<div id="approval-history"></div>
</section>
<section role="tabpanel" id="panel-assistants" aria-labelledby="tab-assistants" hidden>
<h2>Owner-approved standing grants</h2>
<p>Scheduled announcements use a separate grant from reminders, timers and list items. Every assistant sharing a connection shares its grant. Everywhere is a named group and can differ from all individual speakers. New grants default to Ask. Master Disabled blocks notifications to that Echo across all connections. Editing, deleting, stopping and standalone volume control are not included.</p>
<button id="refresh-grants">Refresh grants</button>
<div id="personal-grants"></div>
</section>
<section role="tabpanel" id="panel-devices" aria-labelledby="tab-devices">
<h2>Devices <span class="muted" id="count"></span></h2>
<header>
  <input id="q" type="text" placeholder="Search name, id, type or note">
  <select id="fc"><option value="">All categories</option></select>
  <select id="fg"><option value="">All groups</option></select>
  <label><input type="checkbox" id="fn"> Only devices not in the catalog</label>
  <label><input type="checkbox" id="fd"> Only disabled</label>
  <span class="muted">Every change saves immediately; the previous state is backed up first.</span>
</header>
<div class="table-wrap"><table><thead><tr id="head"></tr></thead><tbody id="rows"></tbody></table></div>
<h2>Echo speakers</h2>
<p class="muted">Timers and reminders continue to enforce the existing notification allowlist and device capabilities. General Echo grants, task overrides and master Disabled are managed above. Speech settings are independent. Once any speaker has speech settings, those settings replace SPEAK_TARGETS. Urgent: skips approval for the allowed urgent reasons. Volume ceiling and urgent target use the Alexa 0-10 scale; the default urgent target is 7. Automatic boost also requires announce, urgent bypass and volume permissions.</p>
<div class="table-wrap"><table><thead><tr><th>Echo</th><th>Room</th><th>Floor</th><th>Timers / reminders</th><th>Announce / speak</th><th>Urgent bypass</th><th>Allow volume</th><th>Volume ceiling</th><th>Urgent boost</th><th>Urgent target</th></tr></thead><tbody id="speakers"></tbody></table></div>
<h2>Speaker groups</h2>
<div class="table-wrap"><table><thead><tr><th>Group</th><th>Room</th><th>Floor</th><th>Timers / reminders</th><th>Announce / speak</th><th>Urgent bypass</th><th>Allow volume</th><th>Volume ceiling</th><th>Urgent boost</th><th>Urgent target</th></tr></thead><tbody id="speaker-groups"></tbody></table></div>
</section>
<section role="tabpanel" id="panel-diagnostics" aria-labelledby="tab-diagnostics" hidden>
<h2>Connection health and audit</h2>
<p id="connection-health"></p>
<button id="refresh-diagnostics">Refresh diagnostics</button>
<div id="audit-history"></div>
<h2>Import and export</h2>
<button id="download">Download catalog</button>
<label>Import <input type="file" id="import" accept="application/json"></label>
<h2>Urgent volume recovery</h2>
<p class="muted">Match the reference to a speaker above. Accepted is not observed; observed readback does not establish audible playback. Overdue, unknown, failed or unresolved entries require attention. Acknowledgement closes an eligible record without changing volume or asserting restoration. Refresh this page for current status.</p>
<div class="table-wrap"><table><thead><tr><th>Recovery reference</th><th>Boost</th><th>Restore</th><th>Original / boost (0-10)</th><th>Estimated deadline (UTC)</th><th>Attention</th><th>Owner action</th></tr></thead><tbody id="recovery"></tbody></table></div>
</section>
</div>
<script nonce="${nonce}">${PAGE_SCRIPT}</script>
</body></html>
`;
}

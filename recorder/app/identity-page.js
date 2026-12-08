// The "Who was on this call?" window's page script, moved out of
// identity.html so the page's Content-Security-Policy allows scripts from the
// bundle's own files only (script-src 'self', SAA-243 window hardening). It
// runs with no Node: identity-preload.js is all it reaches of the main process.

// No Node here (SAA-243 window hardening): identity-preload.js's channels,
// and the rules as page scripts, people-name.js first.
const ipcRenderer = window.clipwise;
const ia = window.identityRules;
const params = new URLSearchParams(window.location.search);
const token = params.get('token');
const MODES = ['stop', 'later', 'correct', 'voices'];
const mode = MODES.includes(params.get('mode')) ? params.get('mode') : 'stop';
const $ = (id) => document.getElementById(id);
const input = $('people-input');

// The member's first key or click (SAA-260 step 5, decision 3): told to the
// main process once, so a newer prompt doesn't send this one to the tray.
let touchedSent = false;
function touched() {
  if (touchedSent) return;
  touchedSent = true;
  ipcRenderer.send('identity:touched', { token });
}
document.addEventListener('pointerdown', touched, true);
document.addEventListener('keydown', touched, true);

// --- the call line --------------------------------------------------------
function formatDurationCompact(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  const totalSeconds = Math.round(n / 1000);
  if (totalSeconds < 60) return `${totalSeconds} sec`;
  return `${Math.round(totalSeconds / 60)} min`;
}
function formatCaptureStem(stem, durationRaw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})Z$/.exec(stem || '');
  if (!m) return stem || '';
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  if (Number.isNaN(d.getTime())) return stem;
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const now = new Date();
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const daysAgo = Math.round((midnight(now) - midnight(d)) / 86400000);
  let dateForm;
  if (daysAgo <= 0) {
    dateForm = time;
  } else if (daysAgo === 1) {
    dateForm = `Yesterday ${time}`;
  } else if (daysAgo <= 6) {
    dateForm = `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
  } else {
    const sameYear = d.getFullYear() === now.getFullYear();
    const dateStr = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
    dateForm = `${dateStr}, ${time}`;
  }
  const duration = formatDurationCompact(durationRaw);
  return `Started ${duration ? `${dateForm} · ${duration}` : dateForm}`;
}
const stem = params.get('stem') || '';
const callLine = $('call-line');
callLine.textContent = formatCaptureStem(stem, params.get('duration'));
callLine.title = stem;

// --- state ----------------------------------------------------------------
let field = null;              // built once identity:init and identity:me answer
let pendingPrefill = null;     // a calendar preview that came before that
let calendarApplied = false;
let hostName = null;
let recentPeople = [];         // the Recent row's people, as the server sent them
let largeShown = false;
let addressBox = null;         // { chipId, text } while an address chip is being named
let voices = null;             // { namingData, diarize } once diarize has split the call
let voicesMessage = null;      // why there will be none
let voicesExpanded = false;
let addingFor = null;          // { voiceIndex, text } while "Add someone…" is open on a row
let savedVoiceNames = [];      // names a rename starts from (voice-names-<stem>.json)
let micVoices = [];            // the room's voices (SAA-405 P5 R3), from identity:voices
let roomExpanded = false;
let typingFor = null;          // { voiceIndex, text } while "Someone else…" is open on a room row
const roomTyped = new Set();   // names typed for room voices: names only, never chips
let meOffered = false;         // "This is me" on the room's rows (R4), from identity:voices
let meVoice = null;            // the room voice chosen as "This is me", one per call
let meConfirmed = false;       // its "Yes, that's me" clicked; cleared whenever meVoice changes
const choices = new Map();     // voiceIndex -> name | null
let saving = false;
let printsOff = false;         // voice prints are off (identity:init); unknown counts as on
const FINDING_VOICES = 'Finding voices… You can save now; Clipwise will ask you to name them from the menu bar.';

// --- search ---------------------------------------------------------------
// The last answered search, so Enter uses what the member just saw. A search
// that could not be answered comes back as { searched: false }.
let lastSearch = { q: null, result: null };
async function runSearch(text) {
  const q = String(text || '').trim();
  let result = null;
  try { result = await ipcRenderer.invoke('identity:search', { token, q }); } catch { result = null; }
  if (!result || !Array.isArray(result.results)) result = { searched: false, results: [] };
  lastSearch = { q, result };
  return result;
}
async function searchFor(text) {
  const q = String(text || '').trim();
  if (lastSearch.q === q && lastSearch.result) return lastSearch.result;
  return runSearch(q);
}
let searchTimer = null;
function searchSoon(text, show) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    const result = await runSearch(text);
    show(text, result);
  }, 150);
}

function hint(text, warn) {
  $('field-hint').textContent = text || '';
  $('field-hint').classList.toggle('warn', !!warn);
}
const REFUSED = {
  host: "That's you — you're already on this call.",
  duplicate: 'That name is already on this call.',
  at: "A name can't contain @: type the person's name, not their address.",
};

// --- adding people --------------------------------------------------------
function pick(person) {
  if (!field) return;
  const r = addressBox ? ia.nameAddress(field, addressBox.chipId, person) : ia.addPerson(field, person);
  hint(r.refused ? REFUSED[r.refused] : '', !!r.refused);
  if (!r.refused) {
    if (addressBox) addressBox = null;
    input.value = '';
  }
  render();
}
async function addTypedText(text) {
  if (!field || !String(text).trim()) return true;
  if (ia.saveBlocked([text])) { updateAtBlock(); return false; }
  const result = await searchFor(text);
  const r = ia.addTyped(field, text, result);
  hint(r.refused ? REFUSED[r.refused] : '', !!r.refused);
  if (!r.refused || r.refused === 'host') input.value = '';
  render();
  return !r.refused || r.refused === 'host';
}
async function nameAddressTyped() {
  if (!field || !addressBox) return true;
  const text = addressBox.text || '';
  if (!text.trim()) { addressBox = null; render(); return true; }
  if (ia.saveBlocked([text])) { updateAtBlock(); return false; }
  const result = await searchFor(text);
  const r = ia.nameAddress(field, addressBox.chipId, text, result);
  hint(r.refused ? REFUSED[r.refused] : '', !!r.refused);
  if (!r.refused) addressBox = null;
  render();
  return !r.refused;
}

input.addEventListener('input', () => {
  hint('');
  updateAtBlock();
  const text = input.value;
  if (!text.trim()) { clearTimeout(searchTimer); renderResults(null); renderRecent(); return; }
  searchSoon(text, (q, result) => { if (input.value === q) renderResults(result); });
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    // Clears the box and its results; never Skip.
    e.preventDefault();
    e.stopPropagation();
    clearTimeout(searchTimer);
    input.value = '';
    hint('');
    renderResults(null);
    renderRecent();
    updateAtBlock();
    resizeSoon();
    return;
  }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  e.stopPropagation();
  if (input.value.trim()) addTypedText(input.value);
  else save();
});

// --- rendering ------------------------------------------------------------
function el(tag, props = {}, kids = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'text') node.textContent = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node[k] = v;
  }
  for (const kid of kids) if (kid) node.appendChild(kid);
  return node;
}

function renderChips() {
  const box = $('chips');
  box.innerHTML = '';
  for (const chip of field.chips) {
    const node = el('span', { className: 'chip', dataset: { tag: chip.tag || '', personId: chip.personId || '' } });
    if (chip.email) node.dataset.email = chip.email;
    if (chip.name) node.dataset.named = '1';
    if (addressBox && addressBox.chipId === chip.id) {
      node.appendChild(el('span', { className: 'name', text: chip.email }));
      const box2 = el('input', { type: 'text', spellcheck: false, placeholder: 'Their name', value: addressBox.text || '' });
      box2.addEventListener('input', () => {
        addressBox.text = box2.value;
        hint('');
        updateAtBlock();
        if (!box2.value.trim()) { renderResults(null); return; }
        searchSoon(box2.value, (q, result) => { if (addressBox && addressBox.text === q) renderResults(result); });
      });
      box2.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); nameAddressTyped(); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); clearTimeout(searchTimer); addressBox = null; renderResults(null); render(); }
      });
      node.appendChild(box2);
      setTimeout(() => box2.focus(), 0);
    } else {
      node.appendChild(el('span', { className: 'name', text: chip.name || chip.email }));
      if (chip.tag) node.appendChild(el('span', { className: 'tag', text: chip.tag }));
      if (chip.email && !chip.name) {
        // Known only by address: say it can be named (SAA-260 11-07, item 5).
        node.appendChild(el('span', { className: 'add-name', text: '· add name' }));
        node.title = 'Click to name them';
        node.addEventListener('click', (e) => {
          if (e.target.closest('.remove')) return;
          addressBox = { chipId: chip.id, text: '' };
          render();
        });
      }
    }
    const remove = el('button', { type: 'button', className: 'remove', text: '×', title: 'Remove' });
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      ia.removeChip(field, chip.id);
      if (addressBox && addressBox.chipId === chip.id) addressBox = null;
      render();
    });
    node.appendChild(remove);
    box.appendChild(node);
  }
}

function renderLarge() {
  const row = $('large');
  const list = $('large-suggestions');
  row.innerHTML = '';
  list.innerHTML = '';
  const label = ia.largeCallLabel(field);
  if (!label) return;
  row.appendChild(el('span', { id: 'large-chip', className: 'large-chip', text: label }));
  const show = el('button', { type: 'button', id: 'show-large', className: 'link', text: largeShown ? 'Hide' : `Show the ${field.large.count}` });
  show.addEventListener('click', () => { largeShown = !largeShown; render(); });
  row.appendChild(show);
  if (!largeShown) return;
  for (const s of ia.largeCallSuggestions(field)) {
    const b = el('button', { type: 'button', text: `+ ${s.name || s.email}` });
    b.addEventListener('click', () => { ia.addSuggestion(field, s); render(); });
    list.appendChild(b);
  }
}

function personButton(p) {
  const b = el('button', { type: 'button', text: p.name, dataset: { personId: p.id } });
  b.addEventListener('click', () => pick(p));
  return b;
}
function renderResults(result) {
  const box = $('results');
  box.innerHTML = '';
  if (!field || !result || !result.searched) return;
  for (const p of ia.filterSuggestions(field, result.results, 4)) box.appendChild(personButton(p));
  resizeSoon();
}
// The calendar filled the field: its invitees are chips, or the large-call chip
// stands for them. Recent shows nothing then (SAA-260 11-07, item 1).
function calendarFilled() {
  return calendarApplied && (!!field.large || field.chips.some((c) => c.tag === 'invited'));
}
function renderRecent() {
  const box = $('recent');
  box.innerHTML = '';
  if (!field || input.value.trim() || addressBox || calendarFilled()) return;
  const people = ia.filterSuggestions(field, recentPeople, 4);
  if (people.length === 0) return;
  box.appendChild(el('span', { className: 'label', text: 'Recent:' }));
  for (const p of people) box.appendChild(personButton(p));
}

// The voices part shows on a group call (two or more people named, or a large
// call), and whenever diarize has found two or more voices.
function voicesReady() {
  return !!voices && ia.showVoicesPart(voices.namingData);
}
function groupCall() {
  return field.chips.filter((c) => c.name).length >= 2 || !!field.large;
}
// The room's voices to name (SAA-405 P5 R3): sent with the call's, and shown
// whether or not the call has voices to name.
function roomReady() {
  return !!voices && micVoices.length > 0;
}
function validVoiceNames() {
  return new Set([...field.chips.filter((c) => c.name).map((c) => c.name), ...savedVoiceNames, ...roomTyped]);
}
function renderVoices() {
  const part = $('voices-part');
  const finding = $('voices-finding');
  const rowsBox = $('voice-rows');
  const links = $('voices-links');
  const roomGroup = $('room-group');
  const roomBox = $('room-rows');
  const roomLinks = $('room-links');
  rowsBox.innerHTML = '';
  links.innerHTML = '';
  roomBox.innerHTML = '';
  roomLinks.innerHTML = '';
  const ready = voicesReady();
  const room = roomReady();
  part.hidden = !(ready || room || groupCall());
  $('prints-nudge').hidden = !printsOff;
  roomGroup.hidden = !room;
  // The section's label covers both groups: "Voices" with the room's beside
  // the call's, "Voices on the call" as before when there are none. "On the
  // call" is named only beside "In the room": a call with no room voices looks
  // as it did.
  $('voices-label').textContent = room ? 'Voices' : 'Voices on the call';
  $('call-group').hidden = !ready;
  $('call-head').hidden = !(ready && room);
  if (!ready && !room) {
    finding.hidden = false;
    finding.textContent = voicesMessage
      || (voices ? 'Only one other voice on this call — nothing to name.' : FINDING_VOICES);
    return;
  }
  finding.hidden = true;
  // A chosen name that is no longer on a chip (and was not saved before, or
  // typed for a room voice) is unnamed again.
  const valid = validVoiceNames();
  for (const [i, name] of choices) if (name && !valid.has(name)) choices.set(i, null);
  if (room) {
    const r = ia.roomRows(micVoices, roomExpanded ? Infinity : 2);
    for (const row of r.rows) roomBox.appendChild(roomRow(row));
    if (r.hidden > 0) {
      const more = el('button', { type: 'button', id: 'room-more', className: 'link', text: r.hidden === 1 ? '+1 more room voice — show' : `+${r.hidden} more room voices — show` });
      more.addEventListener('click', () => { roomExpanded = true; render(); });
      roomLinks.appendChild(more);
    }
  }
  if (ready) {
    const { rows, hidden } = ia.voiceRows(voices.namingData, voices.diarize, voicesExpanded ? Infinity : 2);
    for (const row of rows) rowsBox.appendChild(voiceRow(row));
    if (hidden > 0) {
      const more = el('button', { type: 'button', id: 'voices-more', className: 'link', text: hidden === 1 ? '+1 more voice — show' : `+${hidden} more voices — show` });
      more.addEventListener('click', () => { voicesExpanded = true; render(); });
      links.appendChild(more);
    }
  }
  // Both groups: every choice, the room's included.
  const leave = el('button', { type: 'button', id: 'leave-all', className: 'link', text: 'Leave all unnamed' });
  leave.addEventListener('click', () => { for (const k of choices.keys()) choices.set(k, null); addingFor = null; typingFor = null; meVoice = null; meConfirmed = false; render(); });
  links.appendChild(leave);
}

const LINE_WORDS = 20;
function shortLine(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  return words.length > LINE_WORDS ? words.slice(0, LINE_WORDS).join(' ') + '…' : words.join(' ');
}
const clipIndexByVoice = new Map();
let currentAudio = null;
function playClip(voiceIndex, clipPaths) {
  if (currentAudio) { try { currentAudio.pause(); } catch {} currentAudio = null; }
  const i = clipIndexByVoice.get(voiceIndex) || 0;
  currentAudio = new Audio('file://' + clipPaths[i % clipPaths.length]);
  currentAudio.play().catch((err) => console.error('identity: clip playback failed', err));
  clipIndexByVoice.set(voiceIndex, i + 1);
}

// --- suggestions (SAA-260 step 5) ----------------------------------------
// voiceIndex -> { personId, name }, from identity:suggestions. On the voice's
// row when the voices part shows; otherwise (one voice, or voices not ready)
// under the field, for a person not already on a chip.
const suggestions = new Map();
function suggestionChip(s, voicesShown) {
  const b = el('button', { type: 'button', className: 'suggestion', dataset: { voice: String(s.voiceIndex), personId: s.personId }, text: `Suggested: ${s.name}` });
  b.addEventListener('click', () => {
    const r = ia.applySuggestion(field, choices, s, { voicesShown });
    if (!r.chip) hint(r.refused === 'host' ? "That's you — you're added automatically." : '');
    render();
  });
  return b;
}
function renderSuggestedPeople() {
  const box = $('suggested');
  if (!box) return;
  box.innerHTML = '';
  if (!field || voicesReady()) return;
  const onChips = new Set(field.chips.map((c) => c.personId).filter(Boolean));
  for (const s of suggestions.values()) if (!onChips.has(s.personId)) box.appendChild(suggestionChip(s, false));
}

const ADD_VALUE = '__add__';
function voiceRow(row) {
  const idx = row.voiceIndex;
  const node = el('div', { className: 'voice-row', dataset: { voice: String(idx) } });
  const top = el('div', { className: 'top' });
  // A voice diarize found no clean stretch for has no clip: the row says so
  // under its name instead of a grey button (SAA-260 11-07, item 8).
  if (row.clipPaths.length > 0) {
    const play = el('button', { type: 'button', className: 'play', text: '▶', title: 'Play a clip' });
    play.addEventListener('click', () => playClip(idx, row.clipPaths));
    top.appendChild(play);
  }
  top.appendChild(el('span', { className: 'label', text: `Voice ${idx}` }));
  top.appendChild(el('span', { className: 'talk', text: row.talk }));

  const select = el('select');
  const current = choices.get(idx) || null;
  const names = ia.voiceOptions(field).filter((o) => o !== ia.LEAVE_UNNAMED && o !== ia.ADD_SOMEONE);
  if (current && !names.includes(current)) names.push(current);
  for (const name of names) select.appendChild(el('option', { value: name, text: name }));
  select.appendChild(el('option', { value: '', text: ia.LEAVE_UNNAMED }));
  select.appendChild(el('option', { value: ADD_VALUE, text: ia.ADD_SOMEONE }));
  select.value = addingFor && addingFor.voiceIndex === idx ? ADD_VALUE : (current || '');
  select.addEventListener('change', () => {
    if (select.value === ADD_VALUE) {
      addingFor = { voiceIndex: idx, text: '' };
    } else {
      if (addingFor && addingFor.voiceIndex === idx) addingFor = null;
      ia.chooseVoice(choices, idx, select.value || null);
    }
    render();
  });
  top.appendChild(select);
  node.appendChild(top);
  // Who the voice may be (SAA-260 step 5), while nothing is chosen for it: one
  // tap chooses them. Never chosen without the tap.
  const s = suggestions.get(idx);
  if (s && !current && !(addingFor && addingFor.voiceIndex === idx)) node.appendChild(suggestionChip(s, true));
  if (row.clipPaths.length === 0) node.appendChild(el('div', { className: 'no-clip', text: 'No clear clip for this voice' }));

  const line = (row.lines || [])[0];
  if (line && typeof line.text === 'string' && line.text.trim()) {
    node.appendChild(el('div', { className: 'quote', text: '“' + shortLine(line.text) + '”' }));
  }
  if (addingFor && addingFor.voiceIndex === idx) {
    const box = el('input', { type: 'text', spellcheck: false, placeholder: 'Their name', value: addingFor.text || '' });
    box.addEventListener('input', () => { addingFor.text = box.value; hint(''); updateAtBlock(); });
    box.addEventListener('keydown', async (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); addingFor = null; renderResults(null); render(); return; }
      if (e.key !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      await addSomeoneForVoice();
    });
    node.appendChild(el('div', { className: 'add' }, [box]));
    setTimeout(() => box.focus(), 0);
  }
  return node;
}
// A room voice's row (SAA-405 P5 R3): its clips, "Room voice k", its talk time,
// a name from the chips or typed under "Someone else…" (a name only: never a
// chip, a guest or a person, decided 12-08), and up to two of its lines.
const SOMEONE_VALUE = '__someone__';
const ME_VALUE = '__me__';
function roomRow(row) {
  const idx = row.voiceIndex;
  const node = el('div', { className: 'voice-row room-row', dataset: { roomVoice: String(idx) } });
  const top = el('div', { className: 'top' });
  if (row.clipPaths.length > 0) {
    const play = el('button', { type: 'button', className: 'play', text: '▶', title: 'Play a clip' });
    play.addEventListener('click', () => playClip(idx, row.clipPaths));
    top.appendChild(play);
  }
  top.appendChild(el('span', { className: 'label', text: row.label }));
  top.appendChild(el('span', { className: 'talk', text: row.talk }));
  const select = el('select');
  const current = choices.get(idx) || null;
  const names = ia.roomOptions(field).filter((o) => o !== ia.LEAVE_UNNAMED && o !== ia.ROOM_SOMEONE);
  if (current && !names.includes(current)) names.push(current);
  // "This is me" (R4) first, only when no member was picked.
  if (meOffered) select.appendChild(el('option', { value: ME_VALUE, text: ia.ROOM_ME }));
  for (const name of names) select.appendChild(el('option', { value: name, text: name }));
  select.appendChild(el('option', { value: '', text: ia.LEAVE_UNNAMED }));
  select.appendChild(el('option', { value: SOMEONE_VALUE, text: ia.ROOM_SOMEONE }));
  select.value = meOffered && meVoice === idx ? ME_VALUE
    : typingFor && typingFor.voiceIndex === idx ? SOMEONE_VALUE : (current || '');
  select.addEventListener('change', () => {
    if (select.value === ME_VALUE) {
      // One per call: chosen here, it leaves any other row, which goes back
      // to "Leave unnamed". The member's voice is held in meVoice only, never
      // as a name in choices: this row's name, if it had one, goes. It waits
      // for "Yes, that's me" again.
      meVoice = idx;
      meConfirmed = false;
      choices.set(idx, null);
      if (typingFor && typingFor.voiceIndex === idx) typingFor = null;
    } else {
      if (meVoice === idx) { meVoice = null; meConfirmed = false; }
      if (select.value === SOMEONE_VALUE) {
        typingFor = { voiceIndex: idx, text: '' };
      } else {
        if (typingFor && typingFor.voiceIndex === idx) typingFor = null;
        ia.chooseVoice(choices, idx, select.value || null);
      }
    }
    render();
  });
  top.appendChild(select);
  node.appendChild(top);
  if (row.clipPaths.length === 0) node.appendChild(el('div', { className: 'no-clip', text: 'No clear clip for this voice' }));
  for (const line of row.lines) node.appendChild(el('div', { className: 'quote', text: '“' + shortLine(line.text) + '”' }));
  if (meOffered && meVoice === idx) {
    // The line, then "Yes, that's me" until it is clicked (decided 12-08).
    const line = el('div', { className: 'me-confirm', dataset: { voice: String(idx) } });
    line.appendChild(el('span', { text: ia.ME_CONFIRM }));
    if (!meConfirmed) {
      const yes = el('button', { type: 'button', className: 'link me-yes', text: ia.ME_YES });
      yes.addEventListener('click', () => { meConfirmed = true; render(); });
      line.appendChild(yes);
    }
    node.appendChild(line);
  }
  if (typingFor && typingFor.voiceIndex === idx) {
    const box = el('input', { type: 'text', spellcheck: false, placeholder: 'Their name', value: typingFor.text || '' });
    box.addEventListener('input', () => { typingFor.text = box.value; hint(''); updateAtBlock(); });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); typingFor = null; render(); return; }
      if (e.key !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      nameRoomVoiceTyped();
    });
    node.appendChild(el('div', { className: 'add' }, [box]));
    setTimeout(() => box.focus(), 0);
  }
  return node;
}
// The name typed under "Someone else…", on its room voice only. -> false when
// it can't be kept (an @), and Save waits.
function nameRoomVoiceTyped() {
  if (!typingFor) return true;
  const text = typingFor.text || '';
  if (!text.trim()) { typingFor = null; render(); return true; }
  if (ia.saveBlocked([text])) { updateAtBlock(); return false; }
  const name = ia.roomTypedName(text);
  if (!name) { updateAtBlock(); return false; }
  const idx = typingFor.voiceIndex;
  typingFor = null;
  roomTyped.add(name);
  ia.chooseVoice(choices, idx, name);
  render();
  return true;
}
async function addSomeoneForVoice() {
  if (!addingFor) return true;
  const text = addingFor.text || '';
  if (!text.trim()) { addingFor = null; render(); return true; }
  if (ia.saveBlocked([text])) { updateAtBlock(); return false; }
  const idx = addingFor.voiceIndex;
  const result = await searchFor(text);
  const r = ia.addTyped(field, text, result);
  hint(r.refused ? REFUSED[r.refused] : '', !!r.refused);
  if (r.refused) { render(); return false; }
  addingFor = null;
  ia.chooseVoice(choices, idx, r.chip.name);
  render();
  return true;
}

// Any text that would carry an @ blocks Save (SAA-221).
function updateAtBlock() {
  const texts = [input.value, addressBox ? addressBox.text : '', addingFor ? addingFor.text : '', typingFor ? typingFor.text : ''];
  const blocked = ia.saveBlocked(texts);
  // "This is me" chosen and not yet confirmed (R4) blocks Save the same way.
  const meWaiting = meUnconfirmed();
  $('save').disabled = blocked || meWaiting || !field;
  $('at-hint').textContent = blocked ? REFUSED.at : meWaiting ? ia.ME_HINT : '';
}

function render() {
  if (!field) return;
  renderChips();
  renderLarge();
  if (!input.value.trim() && !(addressBox && addressBox.text)) renderResults(null);
  renderRecent();
  $('new-line').textContent = ia.newNameLine(field) || '';
  renderVoices();
  renderSuggestedPeople();
  $('recorded-by').textContent = ia.recordedByLine(hostName);
  updateAtBlock();
  resizeSoon();
}

// --- scope ----------------------------------------------------------------
const scopeEl = $('scope');
function setScope(value) {
  for (const b of scopeEl.querySelectorAll('button')) b.classList.toggle('active', b.dataset.value === value);
}
scopeEl.addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  setScope(button.dataset.value);
  $('scope-label').textContent = 'Personal or work?';
  loadRecent();
  resizeSoon();
});
// SAA-170: only a button actually active counts; nothing is assumed.
function selectedScope() {
  const active = scopeEl.querySelector('button.active');
  if (!active) return null;
  return active.dataset.value === 'personal' ? 'personal' : 'work';
}

// The Recent row (SAA-260 11-07, item 1): GET /captures/people with an empty q
// and the scope picked, none when none is (unfiltered, as before). Asked at
// open and again on each scope change; a reply to an older ask is dropped.
let recentAsk = 0;
async function loadRecent() {
  const ask = ++recentAsk;
  let result = null;
  try { result = await ipcRenderer.invoke('identity:search', { token, q: '', scope: selectedScope() }); } catch { result = null; }
  if (ask !== recentAsk) return;
  recentPeople = result && result.searched && Array.isArray(result.results) ? result.results : [];
  render();
}

// "Recognize voices…" in the voices part, while prints are off.
$('prints-nudge-open').addEventListener('click', () => ipcRenderer.send('identity:open-voice-prints', { token }));

// --- size -----------------------------------------------------------------
// The page's whole height as if nothing scrolled, sent to main.js, which sizes
// the window to it between IDENTITY_WINDOW's bounds and the screen's (SAA-283).
// The body is the window's height, so it is measured from where Save and Skip
// end, plus whatever #middle is hiding.
function measuredHeight() {
  const middle = document.getElementById('middle');
  const actions = document.getElementById('actions');
  const pad = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
  const hidden = middle ? middle.scrollHeight - middle.clientHeight : 0;
  return Math.ceil(actions.getBoundingClientRect().bottom + pad + hidden);
}
window.measuredHeight = measuredHeight;
let lastSent = null;
let resizeQueued = false;
function resizeSoon() {
  if (resizeQueued) return;
  resizeQueued = true;
  requestAnimationFrame(() => {
    resizeQueued = false;
    const h = measuredHeight();
    if (h === lastSent) return;
    lastSent = h;
    ipcRenderer.send('identity:resize', { token, height: h });
  });
}

// --- what main.js sends ---------------------------------------------------
// The calendar preview (stop only, at most once): the title onto the call
// line, the invitees as chips.
function applyCalendar(prefill) {
  if (!prefill) return;
  if (!field) { pendingPrefill = prefill; return; }
  if (calendarApplied) return;
  calendarApplied = true;
  if (prefill.title) callLine.textContent = `${callLine.textContent} · ${prefill.title}`;
  ia.applyInvitees(field, prefill);
  render();
}
ipcRenderer.on('identity:calendar', (_event, prefill) => applyCalendar(prefill));

ipcRenderer.on('identity:voices', (_event, payload) => {
  if (!payload || !payload.namingData) return;
  voices = { namingData: payload.namingData, diarize: payload.diarize || { voices: [] } };
  // The room's voices (SAA-405 P5 R3): only those marked heard on the mic.
  micVoices = (Array.isArray(payload.micVoices) ? payload.micVoices : []).filter((v) => v && Number.isInteger(v.voiceIndex) && v.heard === 'mic');
  meOffered = payload.meOffered === true && micVoices.length > 0;
  if (!meOffered || !micVoices.some((v) => v.voiceIndex === meVoice)) { meVoice = null; meConfirmed = false; }
  voicesMessage = null;
  for (const v of [...(voices.namingData.voices || []), ...micVoices]) {
    if (!choices.has(v.voiceIndex)) choices.set(v.voiceIndex, null);
  }
  applySavedVoiceNames();
  render();
});
// What the naming decision found (SAA-260 step 5; Jon, 12-01), sent once the
// page loads: the voices it named are chosen as if the member had chosen them
// (their person on a chip, removable), once the field exists; the ones it
// suggested wait for a tap.
let pendingVoicePrefill = [];
function applyPrefill() {
  if (!field || pendingVoicePrefill.length === 0) return;
  for (const s of pendingVoicePrefill) ia.applySuggestion(field, choices, s, { voicesShown: true });
  pendingVoicePrefill = [];
  render();
}
ipcRenderer.on('identity:suggestions', (_event, payload) => {
  for (const s of ia.suggestionsForPage(payload && payload.suggestions)) suggestions.set(s.voiceIndex, s);
  pendingVoicePrefill = pendingVoicePrefill.concat(ia.suggestionsForPage(payload && payload.prefilled));
  applyPrefill();
  render();
});
ipcRenderer.on('identity:voices-stopped', (_event, payload) => {
  voicesMessage = (payload && payload.message) || "Couldn't separate the voices on this call.";
  render();
});

// A rename starts from the names saved before (voice-names-<stem>.json).
let voiceNamesDoc = null;
function applySavedVoiceNames() {
  if (!voiceNamesDoc || !Array.isArray(voiceNamesDoc.voices)) return;
  for (const v of voiceNamesDoc.voices) {
    if (!v || !Number.isInteger(v.voiceIndex)) continue;
    const name = typeof v.name === 'string' && v.name.trim() ? v.name : null;
    if (name && !savedVoiceNames.includes(name)) savedVoiceNames.push(name);
    if (!choices.get(v.voiceIndex)) choices.set(v.voiceIndex, name);
  }
}

// --- Save, Skip -----------------------------------------------------------
// Every voice on screen, the call's and the room's, each with its name or null
// (left unnamed): a room voice saved null is answered, and leaves the tray's
// list (identity-answer.js roomSettled).
// The voice chosen as "This is me" (R4) is not among them: it is the member,
// sent as meVoice, never as a room name.
function voicesForSave() {
  const call = voicesReady() ? voices.namingData.voices.map((v) => v.voiceIndex) : [];
  const me = meOffered ? meVoice : null;
  const room = roomReady() ? micVoices.map((v) => v.voiceIndex).filter((i) => i !== me) : [];
  return [...call, ...room].sort((a, b) => a - b)
    .map((voiceIndex) => ({ voiceIndex, name: choices.get(voiceIndex) || null }));
}
// "This is me" is saved only once confirmed with "Yes, that's me" on the row's
// line saying it can't be changed later (decided 12-08); until then Save is
// blocked (updateAtBlock).
function meUnconfirmed() {
  return roomReady() && meOffered && meVoice !== null && !meConfirmed;
}
function meForSave() {
  if (!roomReady() || !meOffered || meVoice === null || !meConfirmed) return null;
  return meVoice;
}
async function save() {
  if (saving || !field || $('save').disabled) return;
  // Text typed but not yet added goes in first, as Enter would add it.
  if (input.value.trim() && !(await addTypedText(input.value))) return;
  if (addressBox && !(await nameAddressTyped())) return;
  if (addingFor && !(await addSomeoneForVoice())) return;
  if (typingFor && !nameRoomVoiceTyped()) return;
  saving = true;
  ipcRenderer.send('identity:submit', {
    token,
    guests: ia.answerGuests(field),
    inviteeNames: ia.inviteePairs(field),
    scope: selectedScope(),
    micShared: $('mic-shared').checked === true,
    voices: voicesForSave(),
    meVoice: meForSave(),
  });
}
function skip() {
  ipcRenderer.send('identity:skip', { token });
}
$('save').addEventListener('click', save);
$('skip').addEventListener('click', skip);
$('skip').textContent = mode === 'correct' ? 'Cancel' : mode === 'voices' ? 'Later' : 'Skip';
// Escape skips only with focus on nothing editable: a text box clears itself
// instead (its own handler), and a menu closes itself. The mic checkbox is not
// editable text: Escape there skips, as on a button.
function editableFocused() {
  const a = document.activeElement;
  if (a && a.tagName === 'INPUT' && a.type === 'checkbox') return false;
  return !!a && (['INPUT', 'SELECT', 'TEXTAREA'].includes(a.tagName) || a.isContentEditable);
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!editableFocused()) skip();
    return;
  }
  const tag = document.activeElement ? document.activeElement.tagName : '';
  if (e.key === 'Enter' && !['INPUT', 'SELECT', 'BUTTON', 'TEXTAREA'].includes(tag)) { e.preventDefault(); save(); }
});
updateAtBlock();

// --- start ----------------------------------------------------------------
(async () => {
  let init = null;
  let me = null;
  try {
    [init, me] = await Promise.all([
      ipcRenderer.invoke('identity:init', { token }),
      ipcRenderer.invoke('identity:me', { token }),
    ]);
  } catch {}
  hostName = (me && me.displayName) || null;
  printsOff = !!init && init.printsOn === false;
  const saved = init && init.saved;
  // Change attendees… with no saved answer to start from (it could not be
  // read, or init failed): nothing to correct. The field is replaced by the
  // reason, Save stays disabled (field is never built), and nothing is sent.
  // Name voices with no saved answer is a skipped call, and opens empty.
  if (mode === 'correct' && !saved) {
    $('field-box').replaceWith(el('p', { id: 'load-failed', className: 'note warn', text: "Couldn't load this call's attendees. Close and try again." }));
    for (const id of ['results', 'recent', 'new-line', 'field-hint']) $(id).remove();
    $('scope').closest('.section').remove();
    $('mic-section').remove();
    $('recorded-by').textContent = ia.recordedByLine(hostName);
    updateAtBlock();
    resizeSoon();
    return;
  }
  const hostNames = [hostName, init && init.cachedSelf, saved && saved.self && saved.self.name].filter((n) => typeof n === 'string' && n);
  field = (mode === 'correct' || mode === 'voices') && saved
    ? ia.peopleFieldFromAnswer(saved, { hostNames })
    : ia.peopleField({ hostNames });
  voiceNamesDoc = init && init.voiceNames;
  applySavedVoiceNames();
  applyPrefill();
  const savedScope = saved && (saved.scope === 'work' || saved.scope === 'personal') ? saved.scope : null;
  const inferred = params.get('inferredScope');
  if ((mode === 'correct' || mode === 'voices') && savedScope) {
    setScope(savedScope);
  } else if (inferred === 'work' || inferred === 'personal') {
    setScope(inferred);
    $('scope-label').textContent = 'Personal or work? (guessed from the app — change if wrong)';
  }
  // The mic box starts unticked, or from the saved answer when reopening one.
  $('mic-shared').checked = (mode === 'correct' || mode === 'voices') && !!saved && saved.mic_shared === true;
  if (pendingPrefill) applyCalendar(pendingPrefill);
  render();
  input.focus();
  await loadRecent();
})();

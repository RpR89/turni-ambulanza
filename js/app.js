/* Interfaccia del tabellone turni. Le regole stanno in rules.js (window.Rules). */
(function () {
  'use strict';

  var R = window.Rules;
  var STORAGE_KEY = 'turni-ambulanza:v1';
  var MONTHS = ['Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno', 'Luglio',
    'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre'];
  var WEEKDAYS = ['L', 'M', 'M', 'G', 'V', 'S', 'D'];
  var CODES = R.RESERVED_CODES; // F, M, P, R, C (i turni si scrivono con la loro sigla)

  // ---------- Stato ----------

  function emptyState() {
    return {
      version: 1,
      settings: Object.assign(JSON.parse(JSON.stringify(R.DEFAULT_SETTINGS)),
        { ambulances: R.defaultAmbulances() }),
      employees: [],
      assignments: {},
      locks: {},
      auto: {},
      reqTags: {},
      volunteers: {},
      unavail: {}       // indisponibilità: { dipendente: { giorno: 'G' | 'N' | 'T' } }
    };
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return normalize(JSON.parse(raw));
    } catch (e) { /* storage non disponibile o dati corrotti: si riparte vuoti */ }
    return emptyState();
  }

  function normalize(s) {
    var base = emptyState();
    if (!s || typeof s !== 'object' || !Array.isArray(s.employees)) throw new Error('Formato non valido');
    base.settings = Object.assign(base.settings, s.settings || {});
    // Fino alla 3.6 il limite predefinito delle richieste era il 25%: ora è il 33%.
    if (s.settings && !s.settings.requestRulesV && +s.settings.maxRequestPercent === 25) {
      base.settings.maxRequestPercent = R.DEFAULT_SETTINGS.maxRequestPercent;
    }
    // Versioni precedenti: persone per turno separate per G e N.
    if (s.settings && s.settings.crewSize == null && s.settings.staffPerShift) {
      base.settings.crewSize = +s.settings.staffPerShift.G || R.DEFAULT_SETTINGS.crewSize;
    }
    delete base.settings.staffPerShift;
    base.settings.ambulances = normalizeAmbulances(base.settings.ambulances);
    base.employees = s.employees.map(function (e) {
      return {
        id: String(e.id), name: String(e.name || ''), weeklyHours: +e.weeklyHours || 38,
        role: e.role === 'autista' ? 'autista' : 'soccorritore',
        shortName: e.shortName ? String(e.shortName) : '',
        has104: !!e.has104, active: e.active !== false
      };
    });
    base.assignments = s.assignments && typeof s.assignments === 'object' ? s.assignments : {};
    base.locks = s.locks && typeof s.locks === 'object' ? s.locks : {};
    base.auto = s.auto && typeof s.auto === 'object' ? s.auto : {};
    base.reqTags = s.reqTags && typeof s.reqTags === 'object' ? s.reqTags : {};
    base.volunteers = s.volunteers && typeof s.volunteers === 'object' ? s.volunteers : {};
    base.unavail = s.unavail && typeof s.unavail === 'object' ? s.unavail : {};
    return base;
  }

  function normalizeAmbulances(list) {
    if (!Array.isArray(list) || !list.length) return R.defaultAmbulances();
    return list.map(function (a, i) {
      return {
        id: String(a.id || 'A' + (i + 1)),
        code: /^\d{5}$/.test(String(a.code || '')) ? String(a.code) : '',
        shifts: (Array.isArray(a.shifts) ? a.shifts : []).map(function (sh) {
          return {
            id: String(sh.id), name: String(sh.name || sh.label || 'TURNO'), label: String(sh.label || sh.id),
            start: String(sh.start || '07:00'), end: String(sh.end || '19:00'),
            days: Array.isArray(sh.days) && sh.days.length === 7 ? sh.days.map(Boolean) : [true, true, true, true, true, true, true]
          };
        })
      };
    });
  }

  var state = emptyState();
  var saveFailed = false;
  // Con il back end attivo i dati vanno all'unità sul server invece che nel browser.
  var persistHook = null;

  function save() {
    if (touchedRequests.length) setTimeout(askRejectRequests, 0);
    if (persistHook) return persistHook(state);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      saveFailed = false;
    } catch (e) {
      if (!saveFailed) toast('Attenzione: il browser non permette di salvare. Scarica un backup!', true);
      saveFailed = true;
    }
  }

  var undoStack = [];
  // Prima di eliminare turni o ambulanze: si salva anche l'elenco delle ambulanze.
  function snapshotAll() {
    undoStack.push(JSON.stringify({ assignments: state.assignments, locks: state.locks, auto: state.auto,
      reqTags: state.reqTags, volunteers: state.volunteers, unavail: state.unavail, ambulances: state.settings.ambulances }));
    if (undoStack.length > 50) undoStack.shift();
  }

  function snapshot() {
    undoStack.push(JSON.stringify({ assignments: state.assignments, locks: state.locks, auto: state.auto,
      reqTags: state.reqTags, volunteers: state.volunteers, unavail: state.unavail }));
    if (undoStack.length > 50) undoStack.shift();
  }
  function undo() {
    if (!undoStack.length) return toast('Niente da annullare');
    var snap = JSON.parse(undoStack.pop());
    state.assignments = snap.assignments;
    state.locks = snap.locks || {};
    state.auto = snap.auto || {};
    state.reqTags = snap.reqTags || {};
    state.volunteers = snap.volunteers || {};
    state.unavail = snap.unavail || {};
    touchedRequests = [];
    if (snap.ambulances) { state.settings.ambulances = snap.ambulances; renderAll(); }
    save();
    renderMonth();
  }

  var now = new Date();
  var view = { y: now.getFullYear(), m: now.getMonth() + 1 };
  var tool = 'G';

  // ---------- Utilità ----------

  function $(sel) { return document.querySelector(sel); }
  function $all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmt(x) { return (Math.round(x * 10) / 10).toLocaleString('it-IT'); }
  function fmtSigned(x) { return (x > 0 ? '+' : '') + fmt(x); }

  function fmtDate(key) {
    var p = key.split('-');
    return p[2] + '/' + p[1];
  }

  // I messaggi delle regole usano date ISO: in interfaccia le mostriamo gg/mm.
  function prettyDates(msg) {
    return msg.replace(/(\d{4})-(\d{2})-(\d{2})/g, function (_, y, m, d) { return d + '/' + m; });
  }

  function activeEmployees() { return state.employees.filter(function (e) { return e.active; }); }

  function empById(id) {
    for (var i = 0; i < state.employees.length; i++) if (state.employees[i].id === id) return state.employees[i];
    return null;
  }

  function newId() { return 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  function contractLabel(h) {
    if (h === 38) return 'Tempo pieno';
    if (h === 24) return 'Part-time';
    return fmt(h) + ' h/sett.';
  }

  var toastTimer;
  function toast(msg, sticky) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, sticky ? 8000 : 3500);
  }

  function download(name, content, type) {
    var blob = new Blob([content], { type: type });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }

  function trainingHours() {
    var h = +$('#training-hours').value;
    return h > 0 ? h : 8;
  }

  function isShiftCode(code) { return !!(code && R.shiftInfo(state, code)); }

  // Valore da salvare per un codice: la formazione porta con sé le ore, un turno è il suo id.
  function makeEntry(code) {
    return code === 'C' ? { code: 'C', hours: trainingHours() } : code;
  }

  function sameEntry(a, b) { return JSON.stringify(a || '') === JSON.stringify(b || ''); }

  // Scrittura a mano: la casella non conta più come inserita dalla proposta automatica.
  function setCell(empId, key, entry) {
    var tag = online && O.tagOf(state, empId, key);
    if (tag && (tag.indexOf(':') < 0 ? R.codeOf(entry) !== tag : partHit(entry, tag.slice(2))) && !touchedRequests.some(function (t) { return t.empId === empId && t.key === key; })) {
      touchedRequests.push({ empId: empId, key: key });
    }
    if (!state.assignments[empId]) state.assignments[empId] = {};
    if (entry) state.assignments[empId][key] = entry;
    else delete state.assignments[empId][key];
    if (state.auto[empId]) delete state.auto[empId][key];
  }

  // La voce ha turni della parte G/N (quella in cui il dipendente ha chiesto di stare a casa)?
  function partHit(entry, part) {
    return R.shiftIdsOf(state, entry).some(function (id) { return R.shiftPart(R.shiftInfo(state, id)) === part; });
  }

  var PART_TEXT = { G: 'di giorno', N: 'la notte' };

  // Riposo chiesto per un solo turno: segno nella casella (la casella resta modificabile).
  function offMark(empId, key) {
    var part = online && R.offPartOn(state, empId, key);
    return part ? '<i class="off-mark" title="Ha chiesto di stare a casa ' + PART_TEXT[part] + '">⌂' + part + '</i>' : '';
  }

  // Indisponibilità (giorno, notte o tutto il giorno) segnata dal referente.
  function unavailMark(empId, key) {
    var u = R.unavailOn(state, empId, key);
    return u ? '<i class="unavail-mark" title="Non disponibile ' + R.UNAVAIL_TEXT[u] + '">' + (u === 'T' ? 'ND' : 'ND·' + u) + '</i>' : '';
  }

  function setUnavail(empId, key, part) {
    if (!state.unavail) state.unavail = {};
    if (part) {
      if (!state.unavail[empId]) state.unavail[empId] = {};
      state.unavail[empId][key] = part;
    } else if (state.unavail[empId]) {
      delete state.unavail[empId][key];
    }
  }

  // ---------- Righe dei volontari generici ----------
  // Due righe sotto i dipendenti (autista soccorritore, soccorritore): con un turno scelto si tocca il
  // giorno per mettere (o togliere) un volontario senza nome in quel turno; ✕ li toglie tutti.

  var VOL_KINDS = [{ kind: 'A', label: 'Volontario autista soccorritore' }, { kind: 'S', label: 'Volontario soccorritore' }];

  function volunteerRows(days, ambId) {
    return VOL_KINDS.map(function (v, i) {
      return '<tr class="volrow' + (i ? '' : ' first-vol') + '"><th class="name" title="Volontario generico, senza nome: scegli un turno e tocca il giorno">' +
        (v.kind === 'A' ? '<span class="drv" title="Autista soccorritore">A</span>' : '') +
        '<span class="nm-full">' + v.label + '</span><span class="nm-short">Vol. ' + (v.kind === 'A' ? 'autista' : 'socc.') +
        '</span><small>volontario generico, senza nome</small></th>' +
        days.map(function (key) {
          var wd = R.weekday(key), list = [];
          R.shiftCatalog(state).list.forEach(function (sh) {
            if (ambId && sh.ambId !== ambId) return;
            var vol = R.volunteersOn(state, key, sh.id);
            var n = v.kind === 'A' ? vol.drivers : vol.rescuers;
            if (n) list.push({ sh: sh, n: n });
          });
          var cls = list.length ? (list.some(function (x) { return x.sh.night; }) ? ' cell-N' : ' cell-G') : '';
          var text = list.map(function (x) { return esc(x.sh.label) + (x.n > 1 ? '<small>×' + x.n + '</small>' : ''); });
          return '<td class="vcell' + cls + (list.length > 1 ? ' cell-multi' : '') + (wd >= 5 ? ' weekend' : '') +
            (wd === 0 ? ' monday' : '') + '" data-vol-kind="' + v.kind + '" data-date="' + key + '"' +
            (list.length ? ' title="' + esc(list.map(function (x) { return x.n + ' in ' + R.shiftText(x.sh); }).join(', ')) + '"' : '') +
            '>' + (text.length > 1 ? '<span class="multi">' + text.join('<br>') + '</span>' : text.join('')) + '</td>';
        }).join('') + '<td class="sum" colspan="7"></td></tr>';
    }).join('');
  }

  function clickVolunteerCell(td) {
    var key = td.getAttribute('data-date'), kind = td.getAttribute('data-vol-kind');
    if (tool === '') {
      var day = state.volunteers[key] || {};
      var changed = false;
      snapshot();
      Object.keys(day).forEach(function (id) {
        if (!day[id][kind]) return;
        day[id][kind] = 0;
        changed = true;
        if (!day[id].A && !day[id].S) delete day[id];
      });
      if (!changed) { undoStack.pop(); return; }
      if (!Object.keys(day).length) delete state.volunteers[key];
      save();
      return renderMonth();
    }
    if (!isShiftCode(tool)) {
      return toast('Nelle righe dei volontari scegli un turno (G, N…) per metterli, oppure ✕ per toglierli.');
    }
    var sh = R.shiftInfo(state, tool);
    if (!sh.days[R.weekday(key)]) toast('Attenzione: il ' + fmtDate(key) + ' il turno ' + R.shiftText(sh) + ' non è previsto.');
    var vol = R.volunteersOn(state, key, tool);
    var n = kind === 'A' ? vol.drivers : vol.rescuers;
    // Tocco sul giorno: lo mette se non c'è, lo toglie se c'è (per averne più di uno: clic sul numero della copertura).
    setVolunteers(key, tool, kind, n ? -n : 1);
  }

  function getEntry(empId, key) {
    return (state.assignments[empId] || {})[key] || '';
  }

  // ---------- Vista per ambulanza ----------
  // Con più ambulanze si può lavorare su un tabellone alla volta: i turni delle altre
  // compaiono sbiaditi nelle stesse caselle, sotto. Ferie, malattia, ecc. valgono per tutti.

  function perAmbulance() {
    return state.settings.gridView === 'perAmbulance' && ambulances().length > 1;
  }

  // Id dell'ambulanza del tabellone che si sta modificando; null = tutte insieme.
  function viewAmb() {
    if (!perAmbulance()) return null;
    if (!ambulances().some(function (a) { return a.id === view.amb; })) view.amb = ambulances()[0].id;
    return view.amb;
  }

  function ambName(a) {
    return 'Ambulanza ' + (a.code || ambulances().indexOf(a) + 1);
  }

  // Turni di una voce, solo quelli dell'ambulanza indicata (tutti se ambId è null).
  function idsFor(entry, ambId) {
    var ids = R.shiftIdsOf(state, entry);
    return ambId ? ids.filter(function (id) { return R.shiftInfo(state, id).ambId === ambId; }) : ids;
  }

  function cellAuto(empId, key, ambId) {
    var ids = idsFor(getEntry(empId, key), ambId);
    var auto = R.autoIdsOn(state, empId, key);
    return ids.length > 0 && ids.every(function (id) { return auto.indexOf(id) >= 0; });
  }

  function cellHtml(entry, ambId) {
    var code = R.codeOf(entry);
    if (code === 'C') return 'C<small>' + fmt(entry.hours) + 'h</small>';
    if (code === 'P') return '104';
    if (code) return code;
    var ids = idsFor(entry, ambId);
    var label = function (id) { return esc(R.shiftInfo(state, id).label); };
    var labels = ids.map(label);
    var main = ids.length > 1 ? '<span class="multi">' + labels.join('<br>') + '</span>' : labels.join('');
    // Turni delle altre ambulanze, sbiaditi sotto quelli del tabellone scelto
    var others = otherIds(entry, ambId).map(label).join(' ');
    if (!others) return main;
    return main ? main + '<small class="ghost">' + others + '</small>' : '<span class="ghost">' + others + '</span>';
  }

  function otherIds(entry, ambId) {
    if (!ambId) return [];
    return R.shiftIdsOf(state, entry).filter(function (id) { return R.shiftInfo(state, id).ambId !== ambId; });
  }

  // Colore della casella: voce (F, M, …) oppure turno di giorno (G) / di notte (N).
  function cellClass(entry, ambId) {
    var code = R.codeOf(entry);
    if (code) return ' cell-' + code;
    var ids = idsFor(entry, ambId);
    if (!ids.length) {
      var others = otherIds(entry, ambId);
      if (!others.length) return '';
      return others.some(function (id) { return R.shiftInfo(state, id).night; }) ? ' cell-ghost ghost-N' : ' cell-ghost ghost-G';
    }
    var night = ids.some(function (id) { return R.shiftInfo(state, id).night; });
    return (night ? ' cell-N' : ' cell-G') + (ids.length > 1 ? ' cell-multi' : '');
  }

  function shiftTitle(sh) {
    return sh.name + (sh.ambCode ? ' · ambulanza ' + sh.ambCode : '') + ' · ' + sh.startText + '–' + sh.endText;
  }

  // Nome corto per il telefono: cognome e iniziale del nome (es. "Rossi M.").
  function shortName(name) {
    var parts = String(name).trim().split(/\s+/);
    return parts.length > 1 ? parts[0] + ' ' + parts[1].charAt(0) + '.' : parts[0];
  }

  function perm104Count(empId) {
    return R.monthDays(view.y, view.m).filter(function (k) { return R.codeOn(state, empId, k) === 'P'; }).length;
  }

  // ---------- Tabellone del mese ----------

  function renderMonth() {
    var title = MONTHS[view.m - 1] + ' ' + view.y;
    $('#month-title').textContent = title;
    var amb = viewAmb();
    var cur = amb && ambulances().filter(function (a) { return a.id === amb; })[0];
    $('#print-title').textContent = 'Turni ' + title + (cur ? ' · ' + ambName(cur) : '');
    $('#amb-view').hidden = !amb;
    if (amb) {
      $('#amb-view-sel').innerHTML = ambulances().map(function (a) {
        return '<option value="' + esc(a.id) + '"' + (a.id === amb ? ' selected' : '') + '>' + esc(ambName(a)) + '</option>';
      }).join('');
    }
    $all('.max-week').forEach(function (el) { el.textContent = state.settings.maxWeeklyHours; });

    var issues = R.validateMonth(state, view.y, view.m).concat(requestIssues());
    renderPublish();
    $('#btn-lock-month').textContent = monthLocked() ? '🔓 Sblocca mese' : '🔒 Blocca mese';
    renderGrid(issues);
    renderWeeks();
    renderIssues(issues);
  }

  // Tabellone del mese: con la vista per ambulanza mostra i turni di quella scelta
  // e, sbiaditi nelle stesse caselle, quelli delle altre.
  function renderGrid(issues) {
    var ambId = viewAmb();
    var days = R.monthDays(view.y, view.m);
    var emps = activeEmployees();
    var todayKey = R.toKey(now.getFullYear(), now.getMonth() + 1, now.getDate());

    // Celle con errori (rosso) o regole da evitare (arancione) → messaggi per il tooltip
    var cellErr = {}, cellSoft = {};
    issues.forEach(function (i) {
      if (i.level !== 'error' && i.level !== 'soft') return;
      var map = i.level === 'error' ? cellErr : cellSoft;
      (i.empIds || [i.empId]).forEach(function (id) {
        i.dates.forEach(function (d) {
          var k = id + '|' + d;
          (map[k] = map[k] || []).push(prettyDates(i.message) + (i.level === 'soft' ? ' — da evitare' : ''));
        });
      });
    });
    var avg = balanceAverages();

    var h = '<thead><tr><th class="name">Dipendente</th>';
    days.forEach(function (key) {
      var wd = R.weekday(key);
      var hol = R.isHoliday(key);
      var cls = (wd >= 5 ? 'weekend' : '') + (hol ? ' holiday' : '') + (key === todayKey ? ' today' : '') + (wd === 0 ? ' monday' : '');
      h += '<th class="day ' + cls + '"' + (hol ? ' title="Festivo: non conta nel monte ore"' : '') + '><span>' +
        WEEKDAYS[wd] + '</span>' + (+key.slice(8)) + '</th>';
    });
    h += '<th class="sum" title="Turni di notte nel mese">Notti</th>' +
      '<th class="sum" title="Weekend lavorati (basta il sabato o la domenica)">Week<br>end</th>' +
      '<th class="sum" title="Ore dei turni G e N">Turni<br>h</th>' +
      '<th class="sum" title="Ore di formazione">Form.<br>h</th>' +
      '<th class="sum" title="Ferie e malattia nei giorni lun–ven non festivi, permessi 104">Assenze<br>h</th>' +
      '<th class="sum" title="Giorni lun–ven non festivi × ore settimanali ÷ 5">Previste<br>h</th>' +
      '<th class="sum" title="Turni + formazione + assenze − previste">Saldo<br>h</th></tr></thead><tbody>';

    if (!emps.length) {
      h += '<tr><td class="empty" colspan="' + (days.length + 8) + '">Nessun dipendente: aggiungili nella scheda ' +
        '<a href="#" data-goto="dipendenti">Dipendenti</a>.</td></tr>';
    }

    emps.forEach(function (e, row) {
      var s = R.monthSummary(state, e, view.y, view.m);
      var tag = '';
      if (e.has104) {
        var used = perm104Count(e.id), max = +state.settings.perm104PerMonth;
        tag = ' <span class="tag104' + (used >= max ? ' full' : '') + '" title="Permessi 104 usati nel mese">104 · ' +
          used + '/' + max + '</span>';
      }
      var info = R.ROLES[e.role] + (e.weeklyHours !== 38 ? ' · ' + contractLabel(e.weeklyHours) : '');
      h += '<tr><th class="name' + (R.isDriver(e) ? ' driver' : '') + '" title="' + esc(info) + '">' +
        '<button type="button" class="row-lock' + (rowLocked(e.id) ? ' on' : '') + '" data-lock-emp="' + esc(e.id) +
        '" title="' + (rowLocked(e.id) ? 'Sblocca' : 'Blocca') + ' tutto il mese di questo dipendente">' +
        (rowLocked(e.id) ? '🔒' : '🔓') + '</button>' +
        (R.isDriver(e) ? '<span class="drv" title="Autista soccorritore">A</span>' : '') +
        '<span class="nm-full">' + esc(e.name) + '</span><span class="nm-short">' + esc(shortName(e.name)) + '</span>' + tag +
        '<small>' + esc(info) + '</small></th>';
      days.forEach(function (key, col) {
        var entry = getEntry(e.id, key);
        var errs = cellErr[e.id + '|' + key];
        var softs = cellSoft[e.id + '|' + key];
        var tips = (errs || []).concat(softs || []);
        var oth = otherIds(entry, ambId);
        if (oth.length) {
          tips.push('Altre ambulanze: ' + oth.map(function (id) { return R.shiftText(R.shiftInfo(state, id)); }).join(', '));
        }
        var wd = R.weekday(key);
        var fromReq = online && O.tagOf(state, e.id, key) && O.tagOf(state, e.id, key) === R.codeOf(entry);
        if (fromReq) tips.push('Richiesta del dipendente');
        var off = online && R.offPartOn(state, e.id, key);
        if (off) tips.push('Richiesta del dipendente: a casa ' + PART_TEXT[off]);
        var un = R.unavailOn(state, e.id, key);
        if (un) tips.push('Non disponibile ' + R.UNAVAIL_TEXT[un]);
        var cls = 'cell' + cellClass(entry, ambId) + (fromReq ? ' req' : '') + (off ? ' req-off' : '') + (un ? ' unavail' : '') +
          (wd >= 5 ? ' weekend' : '') +
          (wd === 0 ? ' monday' : '') + (errs ? ' error' : softs ? ' soft' : '') +
          (R.isLocked(state, e.id, key) ? ' locked' : '') + (cellAuto(e.id, key, ambId) ? ' auto' : '');
        h += '<td class="' + cls + '" tabindex="' + (row === 0 && col === 0 ? 0 : -1) + '" data-emp="' + esc(e.id) +
          '" data-date="' + key + '" data-row="' + row + '" data-col="' + col + '"' +
          (tips.length ? ' title="' + esc(tips.join('\n')) + '"' : '') + '>' + cellHtml(entry, ambId) + offMark(e.id, key) +
          unavailMark(e.id, key) + '</td>';
      });
      var bal = s.balance;
      var maxWe = +state.settings.maxWeekendsPerMonth;
      var w = e.weeklyHours / (+state.settings.fullTimeWeeklyHours || 38);
      var nCls = Math.abs(s.nights / w - avg.nights) > 1.5 ? 'over' : '';
      h += '<td class="sum ' + nCls + '" title="Media in proporzione al contratto: ' + fmt(avg.nights * w) + '">' +
        s.nights + '</td><td class="sum ' + (s.weekends > maxWe ? 'over' : '') + '" title="Massimo ' + maxWe +
        ' — media in proporzione al contratto: ' + fmt(avg.weekends * w) + '">' + s.weekends + '</td>';
      h += '<td class="sum">' + fmt(s.worked) + '</td><td class="sum">' + (s.training ? fmt(s.training) : '') +
        '</td><td class="sum">' + (s.absence ? fmt(s.absence) : '') +
        '</td><td class="sum">' + fmt(s.target) + '</td><td class="sum ' +
        (bal > 0 ? 'over' : bal < 0 ? 'under' : 'ok') + '">' + fmtSigned(bal) + '</td></tr>';
    });
    h += volunteerRows(days, ambId);
    h += '</tbody><tfoot>';

    // Copertura: una riga per ogni turno di ogni ambulanza (persone presenti; rosso se mancano
    // persone o l'autista, "–" nei giorni in cui il turno non è previsto).
    var crew = +state.settings.crewSize || 0, minDrivers = +state.settings.minDriversPerShift;
    R.shiftCatalog(state).list.filter(function (sh) { return !ambId || sh.ambId === ambId; }).forEach(function (sh, i) {
      h += '<tr class="' + (i === 0 ? 'first-cov' : '') + '"><th class="name" title="' + esc(shiftTitle(sh)) + '">Copertura ' +
        esc(sh.label) + ' <small>' + esc((sh.ambCode ? sh.ambCode + ' · ' : '') + sh.startText + '–' + sh.endText) +
        '</small></th>';
      days.forEach(function (key) {
        var active = sh.days[R.weekday(key)];
        var cov = R.coverageOf(state, key, sh.id);
        var have = cov.total, drv = cov.drivers, vol = cov.volunteers;
        var need = active ? crew : 0;
        var cls = have < need || (have && drv < minDrivers) ? 'under' : have > need ? 'over' : active ? 'ok' : 'off';
        var names = cov.staff.map(function (e) { return e.name + (R.isDriver(e) ? ' (autista)' : ''); });
        if (vol.drivers) names.push(vol.drivers + ' volontari' + (vol.drivers === 1 ? 'o' : '') + ' autista');
        if (vol.rescuers) names.push(vol.rescuers + ' volontari' + (vol.rescuers === 1 ? 'o' : '') + ' soccorritor' + (vol.rescuers === 1 ? 'e' : 'i'));
        var tip = names.join(', ') || 'Nessuno';
        if (have && drv < minDrivers) tip += ' — manca l\'autista';
        if (!active) tip = 'Turno non previsto questo giorno' + (have ? ': ' + tip : '');
        tip += '\nClic: aggiungi o togli un volontario';
        h += '<td class="cov ' + cls + (vol.total ? ' has-vol' : '') + (R.weekday(key) === 0 ? ' monday' : '') +
          '" data-cov-date="' + key + '" data-cov-shift="' + esc(sh.id) + '" title="' + esc(tip) + '">' +
          (active || have ? have + (have && drv < minDrivers ? '!' : '') : '–') +
          (vol.total ? '<small class="vol-mark">' + vol.total + 'V</small>' : '') + '</td>';
      });
      h += '<td colspan="7"></td></tr>';
    });
    $('#grid').innerHTML = h + '</tfoot>';
  }

  // Notti e weekend medi per un tempo pieno, per evidenziare chi si discosta troppo.
  function balanceAverages() {
    var emps = activeEmployees();
    var full = +state.settings.fullTimeWeeklyHours || 38;
    var totW = 0, n = 0, we = 0;
    emps.forEach(function (e) {
      var s = R.monthSummary(state, e, view.y, view.m);
      totW += e.weeklyHours / full;
      n += s.nights;
      we += s.weekends;
    });
    return { nights: totW ? n / totW : 0, weekends: totW ? we / totW : 0 };
  }

  function renderWeeks() {
    var weeks = R.monthWeeks(view.y, view.m);
    var days = R.monthDays(view.y, view.m);
    var max = state.settings.maxWeeklyHours;
    var full = weeks.filter(function (w) { return days.indexOf(w) >= 0 && days.indexOf(R.addDays(w, 6)) >= 0; });
    var h = '<thead><tr><th class="name">Dipendente</th>';
    weeks.forEach(function (w) {
      h += '<th>' + fmtDate(w) + '–' + fmtDate(R.addDays(w, 6)) + '</th>';
    });
    h += '</tr></thead><tbody>';
    activeEmployees().forEach(function (e) {
      // Settimane intere del mese: turni (notte della domenica esclusa) troppo diversi tra loro?
      var counts = full.map(function (w) { return R.weekShiftCount(state, e.id, w); });
      var lo = Math.min.apply(null, counts), hi = Math.max.apply(null, counts);
      var uneven = counts.length > 1 && hi - lo > 1;
      h += '<tr><th class="name">' + esc(e.name) + '</th>';
      weeks.forEach(function (w) {
        var hrs = R.weekHours(state, e.id, w);
        var n = R.weekShiftCount(state, e.id, w);
        var isFull = full.indexOf(w) >= 0;
        var cls = hrs > max ? 'under' : uneven && isFull && (n === lo || n === hi) ? 'over' : '';
        h += '<td class="' + cls + '"' + (uneven && isFull ? ' title="Settimane sbilanciate: da ' + lo + ' a ' + hi +
          ' turni"' : '') + '>' + (hrs ? fmt(hrs) + ' h · ' + n + (n === 1 ? ' turno' : ' turni') : '–') + '</td>';
      });
      h += '</tr>';
    });
    $('#weeks').innerHTML = h + '</tbody>';
  }


  function renderIssues(issues) {
    var errors = issues.filter(function (i) { return i.level === 'error'; });
    var softs = issues.filter(function (i) { return i.level === 'soft'; });
    var missing = issues.filter(function (i) { return i.type === 'coverage' && /scoperto/.test(i.message); });
    var extra = issues.filter(function (i) { return i.type === 'coverage' && /eccesso/.test(i.message); });

    var badge = $('#issue-count');
    badge.textContent = (errors.length ? errors.length + ' errori' : 'nessun errore') +
      (softs.length ? ' · ' + softs.length + ' da evitare' : '');
    badge.className = 'badge ' + (errors.length ? 'bad' : softs.length ? 'soft' : 'good');

    var h = '';
    errors.forEach(function (i) {
      var empId = i.empId || (i.empIds || [])[0] || '';
      var e = i.empId ? empById(i.empId) : null;
      h += '<li class="err" data-emp="' + esc(empId) + '" data-date="' + i.dates[i.dates.length - 1] + '">' +
        (e ? '<b>' + esc(e.name) + '</b>: ' : '') + esc(prettyDates(i.message)) + '</li>';
    });
    softs.forEach(function (i) {
      var e = empById(i.empId);
      h += '<li class="err soft" data-emp="' + esc(i.empId) + '" data-date="' + i.dates[0] + '">' +
        '<b>' + esc(e ? e.name : '?') + '</b>: ' + esc(prettyDates(i.message)) +
        (i.requestId ? ' <button type="button" class="link-btn" data-reject="' + esc(i.requestId) + '">Rifiuta la richiesta</button>' : '') +
        '</li>';
    });
    function group(list, label, cls) {
      if (!list.length) return '';
      return '<li class="' + cls + '"><details><summary>' + list.length + ' ' + label + '</summary><ul>' +
        list.map(function (i) { return '<li>' + esc(prettyDates(i.message)) + '</li>'; }).join('') +
        '</ul></details></li>';
    }
    h += group(missing, 'turni scoperti', 'warn');
    h += group(extra, 'turni con personale in eccesso', 'info');
    if (!h) h = '<li class="okmsg">Tutto a posto: vincoli e preferenze rispettati, turni coperti.</li>';
    $('#issues').innerHTML = h;
  }

  // ---------- Richieste dei dipendenti e pubblicazione (solo con l'accesso utenti) ----------

  var O = window.Online;
  var online = null;          // { requests, published, publish, unpublish, rejectRequests } da auth.js
  var reqConflicts = [];      // richieste che non entrano perché c'è già un turno scritto a mano
  var touchedRequests = [];   // caselle "da richiesta" cambiate a mano: si chiede se rifiutarle

  var KIND_TEXT = { R: 'riposo', P: 'permesso 104' };

  function requestText(r) {
    return r.part ? 'di stare a casa ' + PART_TEXT[r.part] : KIND_TEXT[r.kind];
  }

  function applyRequests(list, quiet) {
    var res = O.syncRequests(state, list || []);
    reqConflicts = res.conflicts;
    if (res.changed) save();
    if (!quiet && (res.added || res.removed)) {
      toast('Richieste dei dipendenti: ' + (res.added ? res.added + ' nuove' : '') +
        (res.added && res.removed ? ', ' : '') + (res.removed ? res.removed + ' tolte' : '') + '.');
    }
  }

  function requestIssues() {
    if (!online) return [];
    var days = R.monthDays(view.y, view.m);
    return reqConflicts.filter(function (c) { return days.indexOf(c.day) >= 0; }).map(function (c) {
      var labels = c.shifts.map(function (id) { return R.shiftText(R.shiftInfo(state, id)); }).join(' + ');
      return {
        level: 'soft', type: 'request', empId: c.empId, dates: [c.day], requestId: c.request.id,
        message: 'chiede ' + requestText(c.request) + ' il ' + c.day + (labels ? ' ma ha già il turno ' + labels : '') +
          (R.isLocked(state, c.empId, c.day) ? ' (casella bloccata)' : '') + ': togli il turno o rifiuta la richiesta'
      };
    });
  }

  // Rifiuta le richieste; con `mail` ({ reason }) avvisa ogni dipendente con un'unica mail per i suoi giorni.
  function rejectRequests(ids, mail) {
    var rejected = (online.requests || []).filter(function (r) { return ids.indexOf(r.id) >= 0; });
    online.rejectRequests(ids).then(function (list) {
      online.requests = list;
      applyRequests(list, true);
      renderMonth();
      var msg = ids.length === 1 ? 'Richiesta rifiutata' : ids.length + ' richieste rifiutate';
      if (!mail) return toast(msg + '.');
      var groups = {};
      rejected.forEach(function (r) {
        var k = r.employee_id + '|' + r.kind;
        var g = groups[k] = groups[k] || { employee_id: r.employee_id, kind: r.kind, days: [], parts: {} };
        g.days.push(r.day);
        if (r.part) g.parts[r.day] = r.part;
      });
      return Promise.all(Object.keys(groups).map(function (k) {
        return online.notify(Object.assign({ type: 'rejected', reason: mail.reason }, groups[k]));
      })).then(function (res) {
        var sent = res.reduce(function (t, r) { return t + (r.sent || 0); }, 0);
        toast(msg + (sent ? ': il dipendente è stato avvisato via mail.' : ': nessun account registrato da avvisare.'), !sent);
      }).catch(function (e) { toast(msg + ', ma la mail non è partita: ' + (e.message || e), true); });
    }).catch(function (e) { toast('Richiesta non rifiutata: ' + (e.message || e), true); });
  }

  // Finestra di rifiuto: conferma, "devo informare il dipendente?" e motivazione.
  // `fromEdit`: la casella è stata cambiata a mano (annullando la richiesta resta in sospeso).
  function askReject(ids, fromEdit) {
    var list = (online.requests || []).filter(function (r) { return ids.indexOf(r.id) >= 0; });
    if (!list.length) return;
    var dlg = $('#reject-dialog'), f = dlg.querySelector('form');
    var names = {};
    list.forEach(function (r) {
      var n = (empById(r.employee_id) || {}).name || '?';
      (names[n] = names[n] || []).push((r.part ? 'riposo ' + PART_TEXT[r.part] : KIND_TEXT[r.kind]) + ' del ' + fmtDate(r.day));
    });
    $('#rej-text').innerHTML = (fromEdit ? 'Hai cambiato a mano ' + (list.length === 1 ? 'una casella che era una richiesta' :
      'caselle che erano richieste') + ' di un dipendente. ' : '') + 'Stai rifiutando:<ul>' +
      Object.keys(names).map(function (n) { return '<li><b>' + esc(n) + '</b>: ' + esc(names[n].join(', ')) + '</li>'; }).join('') +
      '</ul>La richiesta viene cancellata e il dipendente non la vede più.';
    f.notify.checked = false;
    f.reason.value = '';
    $('#rej-reason-box').hidden = true;
    $('#rej-keep').textContent = fromEdit ? 'Lascia in sospeso' : 'Annulla';
    dlg.returnValue = '';
    dlg.onclose = function () {
      if (dlg.returnValue === 'ok') {
        rejectRequests(ids, f.notify.checked ? { reason: f.reason.value.trim() } : null);
      } else if (fromEdit) {
        applyRequests(online.requests, true);
        renderMonth();
      }
    };
    dlg.showModal();
  }

  function initRejectDialog() {
    var dlg = $('#reject-dialog'), f = dlg.querySelector('form');
    f.notify.addEventListener('change', function () {
      $('#rej-reason-box').hidden = !f.notify.checked;
      if (f.notify.checked) f.reason.focus();
    });
    $('#rej-ok').addEventListener('click', function (ev) {
      if (f.notify.checked && !f.reason.value.trim()) {
        ev.preventDefault();
        toast('Scrivi la motivazione da mandare al dipendente.');
        f.reason.focus();
      }
    });
  }

  // Il referente ha cambiato a mano caselle che venivano da una richiesta: le rifiuta?
  function askRejectRequests() {
    var touched = touchedRequests;
    touchedRequests = [];
    if (!online) return;
    var ids = [];
    touched.forEach(function (t) {
      var tag = O.tagOf(state, t.empId, t.key);
      if (tag.indexOf(':') < 0 ? R.codeOn(state, t.empId, t.key) === tag : !partHit(getEntry(t.empId, t.key), tag.slice(2))) {
        return; // rimessa com'era
      }
      (online.requests || []).forEach(function (r) {
        if (r.employee_id === t.empId && r.day === t.key) ids.push(r.id);
      });
    });
    if (ids.length) askReject(ids, true);
  }

  function fmtDateTime(iso) {
    var d = new Date(iso);
    return pad2(d.getDate()) + '/' + pad2(d.getMonth() + 1) + ' alle ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function renderPublish() {
    var box = $('#pub-status'), pub = $('#btn-publish'), unpub = $('#btn-unpublish');
    if (!online) { box.hidden = pub.hidden = unpub.hidden = true; return; }
    var row = online.published[O.monthKey(view.y, view.m)];
    box.hidden = pub.hidden = false;
    unpub.hidden = !row;
    if (!row) {
      box.textContent = 'Turni non pubblicati';
      box.className = 'pub-status off';
      box.title = 'I dipendenti vedono solo le richieste di riposo e 104 di questo mese';
      pub.textContent = '📢 Pubblica turni';
      return;
    }
    var same = O.sameSnapshot(row.data, O.buildSnapshot(state, view.y, view.m));
    box.textContent = 'Pubblicati il ' + fmtDateTime(row.published_at) + (same ? '' : ' · modifiche non pubblicate');
    box.className = 'pub-status ' + (same ? 'on' : 'stale');
    box.title = same ? 'I dipendenti vedono i turni di questo mese' :
      'I dipendenti vedono la versione pubblicata: usa "Aggiorna pubblicazione" per mostrare le ultime modifiche';
    pub.textContent = '📢 Aggiorna pubblicazione';
  }

  function publishMonth() {
    var key = O.monthKey(view.y, view.m), title = MONTHS[view.m - 1] + ' ' + view.y;
    var errors = R.validateMonth(state, view.y, view.m).filter(function (i) { return i.level === 'error'; }).length;
    if (!confirm((online.published[key] ? 'Aggiornare i turni pubblicati di ' : 'Pubblicare i turni di ') + title + '?\n' +
      'Tutti i dipendenti dell\'unità li vedranno così come sono adesso (malattia e 104 compaiono come "assente")' +
      (online.published[key] ? '.' : ' e riceveranno una mail di avviso; la ricevono anche il coordinatore e il vice ' +
        'coordinatore referenti, con il tabellone in Excel.') +
      (errors ? '\n\nATTENZIONE: nel mese ci sono ancora ' + errors + ' errori.' : '') +
      '\nDopo la pubblicazione i dipendenti non possono più cambiare le richieste di questo mese.')) return;
    var update = !!online.published[key];
    // Mese e tabellone di adesso: se nel frattempo si cambia mese o unità, l'Excel resta quello pubblicato.
    var y = view.y, m = view.m, pubState = state;
    online.publish(key, O.buildSnapshot(state, y, m)).then(function (row) {
      online.published[key] = row;
      renderPublish();
      // La mail di avviso parte solo alla prima pubblicazione del mese, non con "Aggiorna pubblicazione".
      if (update) return toast('Turni di ' + title + ' aggiornati.');
      toast('Turni di ' + title + ' pubblicati: invio le mail ai dipendenti e ai coordinatori…');
      // Al coordinatore e al vice coordinatore arriva anche il tabellone in Excel.
      return excelBase64(pubState, y, m).then(function (excel) {
        return online.notify({ type: 'published', month: key, excel: excel,
          excel_name: excel ? window.ExportXlsx.fileName(y, m) : undefined });
      }).then(function (r) {
        toast('Turni di ' + title + ' pubblicati. ' +
          (r.sent ? 'Mail di avviso mandate: ' + r.sent + (r.failed ? ' (' + r.failed + ' non riuscite)' : '') + '.'
            : 'Nessun dipendente o coordinatore registrato da avvisare.'), !!r.failed);
      }, function (e) {
        toast('Turni di ' + title + ' pubblicati, ma le mail non sono partite: ' + (e.message || e), true);
      });
    }).catch(function (e) { toast('Pubblicazione non riuscita: ' + (e.message || e), true); });
  }

  // Tabellone pubblicato in Excel, in base64 per la mail ai coordinatori: tutte le settimane del mese
  // (con vuoti i giorni degli altri mesi); null se non si riesce a crearlo.
  function excelBase64(st, y, m) {
    return tabelloneBuffer(st, y, m, { wholeMonth: true }).then(function (buf) {
      var bytes = new Uint8Array(buf), bin = '';
      for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    }).catch(function () { return null; });
  }

  function unpublishMonth() {
    var key = O.monthKey(view.y, view.m), title = MONTHS[view.m - 1] + ' ' + view.y;
    if (!confirm('Ritirare la pubblicazione di ' + title + '?\nI dipendenti non vedranno più i turni di questo mese.')) return;
    online.unpublish(key).then(function () {
      delete online.published[key];
      renderPublish();
      toast('Pubblicazione di ' + title + ' ritirata.');
    }).catch(function (e) { toast('Non riuscito: ' + (e.message || e), true); });
  }

  // ---------- Volontari generici nei turni ----------

  var volCell = null; // { key, shiftId } del turno aperto nel riquadro dei volontari

  function setVolunteers(key, shiftId, kind, delta) {
    var cur = R.volunteersOn(state, key, shiftId);
    var next = { A: cur.drivers, S: cur.rescuers };
    next[kind] = Math.max(0, Math.min(9, next[kind] + delta));
    if (next[kind] === (kind === 'A' ? cur.drivers : cur.rescuers)) return;
    snapshot();
    if (!state.volunteers[key]) state.volunteers[key] = {};
    if (next.A || next.S) state.volunteers[key][shiftId] = next;
    else delete state.volunteers[key][shiftId];
    if (!Object.keys(state.volunteers[key]).length) delete state.volunteers[key];
    save();
    renderMonth();
    renderVolPop();
  }

  function openVolPop(td) {
    volCell = { key: td.getAttribute('data-cov-date'), shiftId: td.getAttribute('data-cov-shift') };
    var pop = $('#vol-pop');
    renderVolPop();
    pop.hidden = false;
    var r = td.getBoundingClientRect(), w = pop.offsetWidth, hgt = pop.offsetHeight;
    var left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
    var top = r.top - hgt - 6 < 8 ? r.bottom + 6 : r.top - hgt - 6;
    pop.style.left = (left + window.scrollX) + 'px';
    pop.style.top = (top + window.scrollY) + 'px';
  }

  function closeVolPop() { volCell = null; $('#vol-pop').hidden = true; }

  function renderVolPop() {
    if (!volCell) return;
    var sh = R.shiftInfo(state, volCell.shiftId);
    if (!sh) return closeVolPop();
    var v = R.volunteersOn(state, volCell.key, volCell.shiftId);
    function row(kind, label, n) {
      return '<div class="vol-row"><span>' + label + '</span><button type="button" data-vol="' + kind + '" data-d="-1"' +
        (n ? '' : ' disabled') + ' aria-label="Togli">−</button><b>' + n + '</b>' +
        '<button type="button" data-vol="' + kind + '" data-d="1" aria-label="Aggiungi">+</button></div>';
    }
    $('#vol-pop').innerHTML = '<div class="vol-head"><b>Volontari</b> · ' + esc(R.shiftText(sh)) + ' del ' +
      fmtDate(volCell.key) + '<button type="button" class="ghost" data-vol-close aria-label="Chiudi">✕</button></div>' +
      row('A', 'Autista soccorritore', v.drivers) + row('S', 'Soccorritore', v.rescuers) +
      '<p class="note">Persone senza nome che coprono il turno: contano per la copertura (e per l\'autista), non per le ore dei dipendenti.</p>';
  }

  function initVolunteers() {
    $('#grid').addEventListener('click', function (ev) {
      var td = ev.target.closest('td[data-cov-date]');
      if (td) openVolPop(td);
    });
    $('#vol-pop').addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (ev.target.closest('[data-vol-close]')) return closeVolPop();
      var b = ev.target.closest('button[data-vol]');
      if (b && volCell) setVolunteers(volCell.key, volCell.shiftId, b.getAttribute('data-vol'), +b.getAttribute('data-d'));
    });
    document.addEventListener('click', function (ev) {
      if (volCell && !ev.target.closest('#vol-pop') && !ev.target.closest('td[data-cov-date]')) closeVolPop();
    });
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && volCell) closeVolPop(); });
  }

  // ---------- Inserimento nel tabellone ----------

  var painting = null; // valore che si sta "dipingendo" trascinando il mouse
  var addMode = false;  // pulsante "aggiungi turno": come Maiusc+clic (utile sul telefono)
  var paintMode = null; // 'add'/'remove' con Maiusc: aggiunge o toglie un turno nel giorno

  function setLock(empId, key, on) {
    if (!state.locks[empId]) state.locks[empId] = {};
    if (on) state.locks[empId][key] = true;
    else delete state.locks[empId][key];
  }

  var lockWarned = false;

  // Scrive il codice nella casella; false se non cambia nulla o non è ammesso.
  // Con lo strumento "blocca" (L) invece blocca o sblocca la casella.
  // `mode` 'add'/'remove' (Maiusc+clic): aggiunge o toglie un turno lasciando gli altri del giorno.
  function applyToCell(td, code, mode) {
    var emp = td.getAttribute('data-emp'), key = td.getAttribute('data-date');
    if (code === 'L+' || code === 'L-') {
      if (R.isLocked(state, emp, key) === (code === 'L+')) return false;
      setLock(emp, key, code === 'L+');
      return true;
    }
    if (R.isLocked(state, emp, key)) {
      if (!lockWarned) toast('Casella bloccata 🔒: sbloccala con lo strumento "blocca" prima di modificarla.', true);
      lockWarned = true;
      return false;
    }
    // Non disponibile ('XG' giorno, 'XN' notte, 'XT' tutto il giorno; 'X-' lo toglie): via i turni di quella parte.
    if (code && code.charAt(0) === 'X') {
      var part = code === 'X-' ? '' : code.charAt(1);
      if (R.unavailOn(state, emp, key) === part) return false;
      setUnavail(emp, key, part);
      if (part) {
        var keep = R.shiftIdsOn(state, emp, key).filter(function (id) { return !R.unavailFor(state, emp, key, R.shiftInfo(state, id)); });
        if (keep.length !== R.shiftIdsOn(state, emp, key).length) setCell(emp, key, R.shiftEntry(keep));
      }
      return true;
    }
    // ✕ cancella anche l'indisponibilità.
    var hadUnavail = code === '' && !!R.unavailOn(state, emp, key);
    if (hadUnavail) setUnavail(emp, key, '');
    if (mode && isShiftCode(code)) {
      var ids = R.shiftIdsOn(state, emp, key);
      var has = ids.indexOf(code) >= 0;
      if (mode === 'add' ? has : !has) return false;
      ids = mode === 'add' ? ids.concat([code]) : ids.filter(function (x) { return x !== code; });
      setCell(emp, key, R.shiftEntry(ids));
      return true;
    }
    var amb = viewAmb();
    var others = amb ? R.shiftIdsOn(state, emp, key).filter(function (id) { return R.shiftInfo(state, id).ambId !== amb; }) : [];
    if (others.length && (code === '' || isShiftCode(code))) {
      // Tabellone di un'ambulanza: si cambiano solo i suoi turni, quelli delle altre restano.
      var next = R.shiftEntry(others.concat(code ? [code] : []).sort(function (a, b) {
        return R.shiftInfo(state, a).order - R.shiftInfo(state, b).order;
      }));
      if (sameEntry(getEntry(emp, key), next)) return false;
      var keepAuto = R.autoIdsOn(state, emp, key).filter(function (id) { return others.indexOf(id) >= 0; });
      setCell(emp, key, next);
      if (keepAuto.length) state.auto[emp][key] = keepAuto;
      return true;
    }
    var entry = makeEntry(code);
    if (sameEntry(getEntry(emp, key), entry)) return hadUnavail;
    if (code === 'P' && !(empById(emp) || {}).has104) {
      toast((empById(emp) || {}).name + ' non ha diritto alla 104: attivala nella scheda Dipendenti.', true);
      return false;
    }
    // Il referente (o l'amministratore) può forzare: si avvisa soltanto.
    if (online && (code === 'R' || code === 'P') && R.codeOn(state, emp, key) !== code && O.dayFull(state, key, emp)) {
      toast('Limite di richieste per quel giorno già raggiunto: inserito comunque perché lo stai forzando tu.', true);
    }
    setCell(emp, key, entry);
    return true;
  }

  function paintCell(td) {
    var entry = getEntry(td.getAttribute('data-emp'), td.getAttribute('data-date'));
    var emp = td.getAttribute('data-emp'), key = td.getAttribute('data-date');
    var amb = viewAmb();
    var fromReq = online && O.tagOf(state, emp, key) && O.tagOf(state, emp, key) === R.codeOf(entry);
    var off = online && R.offPartOn(state, emp, key);
    var un = R.unavailOn(state, emp, key);
    td.className = td.className.replace(/ ?cell-[A-Z]\b| ?cell-multi| ?cell-ghost| ?ghost-[GN]| ?locked| ?auto| ?req(-off)?\b| ?unavail\b/g, '') +
      cellClass(entry, amb) + (fromReq ? ' req' : '') + (off ? ' req-off' : '') + (un ? ' unavail' : '') +
      (R.isLocked(state, emp, key) ? ' locked' : '') + (cellAuto(emp, key, amb) ? ' auto' : '');
    td.innerHTML = cellHtml(entry, amb) + offMark(emp, key) + unavailMark(emp, key);
  }

  function commit(focusEmp, focusDate) {
    save();
    renderMonth();
    if (focusEmp) focusCell(focusEmp, focusDate);
  }

  function focusCell(emp, key) {
    var td = $all('#grid td.cell').filter(function (c) {
      return c.getAttribute('data-emp') === emp && c.getAttribute('data-date') === key;
    })[0];
    if (td) { setRoving(td); td.focus(); }
  }

  function setRoving(td) {
    $all('#grid td.cell[tabindex="0"]').forEach(function (c) { c.setAttribute('tabindex', '-1'); });
    td.setAttribute('tabindex', '0');
  }

  function initGridEvents() {
    var grid = $('#grid');

    grid.addEventListener('mousedown', function (ev) {
      var vtd = ev.target.closest('td.vcell');
      if (vtd && ev.button === 0) { ev.preventDefault(); return clickVolunteerCell(vtd); }
      var td = ev.target.closest('td.cell');
      if (!td || ev.button !== 0) return;
      ev.preventDefault();
      setRoving(td);
      td.focus();
      snapshot();
      lockWarned = false;
      paintMode = null;
      if (tool === 'L') {
        // Il primo clic decide se il trascinamento blocca o sblocca.
        painting = R.isLocked(state, td.getAttribute('data-emp'), td.getAttribute('data-date')) ? 'L-' : 'L+';
      } else if (tool.charAt(0) === 'X') {
        // Non disponibile: toccando una casella già segnata così lo si toglie.
        painting = R.unavailOn(state, td.getAttribute('data-emp'), td.getAttribute('data-date')) === tool.charAt(1) ? 'X-' : tool;
      } else if ((ev.shiftKey || addMode) && isShiftCode(tool)) {
        // Maiusc+clic: aggiunge il turno a quelli del giorno (o lo toglie se c'è già).
        painting = tool;
        paintMode = R.shiftIdsOn(state, td.getAttribute('data-emp'), td.getAttribute('data-date')).indexOf(tool) >= 0
          ? 'remove' : 'add';
      } else {
        var cur = getEntry(td.getAttribute('data-emp'), td.getAttribute('data-date'));
        var mine = viewAmb() && isShiftCode(tool) ? idsFor(cur, viewAmb()) : null;
        // Cliccare una casella che contiene già il valore scelto la svuota.
        painting = (mine ? mine.length === 1 && mine[0] === tool : sameEntry(cur, makeEntry(tool))) ? '' : tool;
      }
      if (applyToCell(td, painting, paintMode)) paintCell(td);
    });

    grid.addEventListener('mouseover', function (ev) {
      if (painting === null) return;
      var td = ev.target.closest('td.cell');
      if (td && applyToCell(td, painting, paintMode)) paintCell(td);
    });

    document.addEventListener('mouseup', function () {
      if (painting === null) return;
      painting = null;
      var focused = document.activeElement;
      var emp = focused && focused.getAttribute && focused.getAttribute('data-emp');
      commit(emp, emp && focused.getAttribute('data-date'));
    });

    grid.addEventListener('keydown', function (ev) {
      var td = ev.target.closest('td.cell');
      if (!td) return;
      var row = +td.getAttribute('data-row'), col = +td.getAttribute('data-col');
      var moves = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };
      if (moves[ev.key]) {
        ev.preventDefault();
        var next = grid.querySelector('td.cell[data-row="' + (row + moves[ev.key][0]) + '"][data-col="' +
          (col + moves[ev.key][1]) + '"]');
        if (next) { setRoving(next); next.focus(); }
        return;
      }
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      var k = ev.key.toUpperCase();
      lockWarned = false;
      if (k === 'L') {
        ev.preventDefault();
        snapshot();
        applyToCell(td, R.isLocked(state, td.getAttribute('data-emp'), td.getAttribute('data-date')) ? 'L-' : 'L+');
        commit(td.getAttribute('data-emp'), td.getAttribute('data-date'));
        return;
      }
      var code = CODES.indexOf(k) >= 0 ? k : shiftByLetter(k) ||
        ((ev.key === 'Delete' || ev.key === 'Backspace' || ev.key === ' ') ? '' : null);
      if (code === null) return;
      ev.preventDefault();
      snapshot();
      if (applyToCell(td, code)) {
        // Dopo l'inserimento passa al giorno successivo, come in un foglio di calcolo.
        var nextKey = R.addDays(td.getAttribute('data-date'), 1);
        var inMonth = nextKey.slice(0, 7) === td.getAttribute('data-date').slice(0, 7);
        commit(td.getAttribute('data-emp'), inMonth ? nextKey : td.getAttribute('data-date'));
      } else {
        undoStack.pop();
      }
    });

    grid.addEventListener('click', function (ev) {
      var lockBtn = ev.target.closest('[data-lock-emp]');
      if (lockBtn) { toggleRowLock(lockBtn.getAttribute('data-lock-emp')); return; }
      var a = ev.target.closest('[data-goto]');
      if (a) { ev.preventDefault(); showTab(a.getAttribute('data-goto')); }
    });

    $('#issues').addEventListener('click', function (ev) {
      var rej = ev.target.closest('[data-reject]');
      if (rej) {
        var item = requestIssues().filter(function (i) { return String(i.requestId) === rej.getAttribute('data-reject'); })[0];
        if (item) askReject([item.requestId], false);
        return;
      }
      var li = ev.target.closest('li.err');
      if (li) focusCell(li.getAttribute('data-emp'), li.getAttribute('data-date'));
    });
  }

  // Tasto da tastiera → turno con quella sigla (es. G, N); null se nessuno.
  // Nel tabellone di un'ambulanza la lettera vale per i suoi turni (es. G → G2).
  function shiftByLetter(k) {
    var list = visibleShifts();
    var found = list.filter(function (sh) { return sh.label.toUpperCase() === k; });
    if (!found.length && viewAmb()) {
      found = list.filter(function (sh) { return sh.label.toUpperCase().charAt(0) === k; });
      if (found.length > 1) found = [];
    }
    return found.length ? found[0].id : null;
  }

  function visibleShifts() {
    var amb = viewAmb();
    return R.shiftCatalog(state).list.filter(function (sh) { return !amb || sh.ambId === amb; });
  }

  function selectTool(code) {
    tool = code;
    $all('.tool').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-tool') === code); });
  }

  // Pulsanti dei turni: uno per ogni turno di ogni ambulanza.
  function renderShiftTools() {
    var list = visibleShifts();
    // Cambiando ambulanza resta scelto il turno corrispondente (es. il secondo turno → il secondo turno).
    if (isShiftCode(tool) && !list.some(function (sh) { return sh.id === tool; })) {
      var old = R.shiftInfo(state, tool);
      var pos = R.shiftCatalog(state).list.filter(function (sh) { return sh.ambId === old.ambId; }).indexOf(old);
      tool = list[pos] ? list[pos].id : list.length ? list[0].id : 'F';
    }
    $('#shift-tools').innerHTML = list.map(function (sh) {
      return '<button class="tool ' + (sh.night ? 'cell-N' : 'cell-G') + '" data-tool="' + esc(sh.id) + '" title="' +
        esc(shiftTitle(sh) + ' — Maiusc+clic per aggiungerlo agli altri turni del giorno') + '">' + esc(sh.label) +
        ' <small>' + esc(sh.startText.replace(/:00$/, '') + '–' + sh.endText.replace(/:00$/, '')) +
        (sh.ambCode && list.some(function (o) { return o.ambId !== sh.ambId; }) ? ' · ' + esc(sh.ambCode) : '') +
        '</small></button>';
    }).join('');
    if (!(isShiftCode(tool) || CODES.indexOf(tool) >= 0 || tool === '' || tool === 'L' || /^X[GNT]$/.test(tool))) {
      tool = list.length ? list[0].id : 'F';
    }
    selectTool(tool);
  }

  // ---------- Azioni ----------

  // ---------- Blocchi ----------

  function rowLocked(empId) {
    return R.monthDays(view.y, view.m).every(function (k) { return R.isLocked(state, empId, k); });
  }

  function monthLocked() {
    var emps = activeEmployees();
    return emps.length > 0 && emps.every(function (e) { return rowLocked(e.id); });
  }

  function toggleRowLock(empId) {
    var on = !rowLocked(empId);
    snapshot();
    R.monthDays(view.y, view.m).forEach(function (k) { setLock(empId, k, on); });
    save();
    renderMonth();
    var e = empById(empId);
    toast((on ? 'Bloccato' : 'Sbloccato') + ' tutto ' + MONTHS[view.m - 1].toLowerCase() + ' di ' + (e ? e.name : '') + '.');
  }

  function toggleMonthLock() {
    var on = !monthLocked();
    snapshot();
    activeEmployees().forEach(function (e) {
      R.monthDays(view.y, view.m).forEach(function (k) { setLock(e.id, k, on); });
    });
    save();
    renderMonth();
    toast(on ? 'Mese bloccato: la proposta automatica non cambierà nulla.' : 'Mese sbloccato.');
  }

  function generate(regenerate) {
    if (!activeEmployees().length) return toast('Aggiungi prima i dipendenti');
    var msg = regenerate
      ? 'Rifare la proposta di ' + MONTHS[view.m - 1] + '?\nVengono ricalcolati SOLO i turni inseriti dalla proposta ' +
        'automatica (in corsivo). Restano i turni scritti a mano, quelli bloccati 🔒, ferie, malattia, permessi, ' +
        'richieste di riposo e formazione. Puoi sempre annullare.'
      : 'Riempire automaticamente i turni scoperti di ' + MONTHS[view.m - 1] + '?\n' +
        'I turni già inseriti non vengono toccati. Puoi sempre annullare.';
    if (!confirm(msg)) return;
    toast('Calcolo della proposta in corso…', true);
    // Lascia al browser il tempo di mostrare il messaggio prima del calcolo.
    setTimeout(function () { runGenerate(regenerate); }, 30);
  }

  function runGenerate(regenerate) {
    snapshot();
    var res = R.generateMonth(state, view.y, view.m, { regenerate: !!regenerate });
    state.assignments = res.assignments;
    state.auto = res.auto;
    save();
    renderMonth();
    var bypassNote = res.bypassed.length ? ' ' + res.bypassed.length +
      ' regole "da evitare" superate perché non c\'era alternativa (in arancione).' : '';
    if (res.uncovered.length) {
      var miss = res.uncovered.reduce(function (t, u) { return t + u.missing; }, 0);
      var noDriver = res.uncovered.filter(function (u) { return u.driver; }).length;
      var parts = [];
      if (miss) parts.push(miss + ' posti scoperti');
      if (noDriver) parts.push(noDriver + ' turni senza autista');
      toast('Fatto. Restano ' + parts.join(' e ') + ': non si possono sistemare senza violare i vincoli.' +
        bypassNote, true);
    } else {
      toast('Fatto: tutti i turni del mese sono coperti.' + bypassNote, !!bypassNote);
    }
  }

  // ---------- Inserimento di un periodo (richieste di riposo, ferie, malattia) ----------

  function renderPeriodForm() {
    var sel = $('#period-emp');
    var cur = sel.value;
    sel.innerHTML = activeEmployees().map(function (e) {
      return '<option value="' + esc(e.id) + '">' + esc(e.name) + '</option>';
    }).join('');
    if (cur && empById(cur)) sel.value = cur;
    // Proponi le date del mese visualizzato se il campo è vuoto o fuori mese.
    var first = R.toKey(view.y, view.m, 1);
    ['#period-from', '#period-to'].forEach(function (id) {
      var el = $(id);
      if (!el.value || el.value.slice(0, 7) !== first.slice(0, 7)) el.value = first;
    });
  }

  function insertPeriod(ev) {
    ev.preventDefault();
    var empId = $('#period-emp').value;
    var code = $('#period-code').value;
    var from = $('#period-from').value, to = $('#period-to').value;
    var e = empById(empId);
    if (!e || !from || !to) return toast('Scegli dipendente e date.');
    if (to < from) return toast('La data "Al" è prima di "Dal".');
    var days = [];
    for (var k = from; k <= to; k = R.addDays(k, 1)) days.push(k);
    if (days.length > 366) return toast('Periodo troppo lungo (massimo un anno).');
    var locked = days.filter(function (k) { return R.isLocked(state, empId, k); });
    days = days.filter(function (k) { return !R.isLocked(state, empId, k); });
    if (!days.length) return toast('Tutti i giorni del periodo sono bloccati 🔒.');
    var busy = days.filter(function (k) {
      var c = R.codeOn(state, empId, k);
      return c && c !== code || R.hasShiftOn(state, empId, k);
    });
    if (busy.length && !confirm('Nel periodo ' + e.name + ' ha già ' + busy.length +
      ' giorni con turni o altre voci (' + busy.map(fmtDate).slice(0, 6).join(', ') +
      (busy.length > 6 ? '…' : '') + ').\nSostituirli?')) return;
    snapshot();
    days.forEach(function (k) { setCell(empId, k, code); });
    save();
    renderMonth();
    var label = { R: 'Richiesta di riposo inserita', F: 'Ferie inserite', M: 'Malattia inserita' }[code];
    toast(label + ' per ' + e.name + ' dal ' + fmtDate(from) + ' al ' + fmtDate(to) + '.' +
      (locked.length ? ' ' + locked.length + ' giorni bloccati 🔒 lasciati com\'erano.' : ''));
  }

  // Reset completo: cancella tutto il mese, anche i turni scritti a mano. Restano solo le caselle bloccate.
  // Cancella solo i turni messi dalla proposta automatica (in corsivo) e non bloccati:
  // restano i turni scritti o modificati a mano, i bloccati 🔒 e tutte le altre voci.
  function clearAuto() {
    var days = R.monthDays(view.y, view.m);
    var found = 0;
    activeEmployees().forEach(function (e) {
      days.forEach(function (k) { if (!R.isLocked(state, e.id, k)) found += R.autoIdsOn(state, e.id, k).length; });
    });
    if (!found) return toast('In ' + MONTHS[view.m - 1].toLowerCase() + ' non ci sono turni automatici da cancellare.');
    if (!confirm('Cancellare i ' + found + ' turni inseriti dalla proposta automatica in ' + MONTHS[view.m - 1] + '?\n' +
      'Restano i turni scritti o modificati a mano, quelli bloccati 🔒, ferie, malattia, permessi, ' +
      'richieste di riposo e formazione. Puoi annullare con "Annulla".')) return;
    snapshot();
    activeEmployees().forEach(function (e) {
      days.forEach(function (k) {
        if (R.isLocked(state, e.id, k)) return;
        var autoIds = R.autoIdsOn(state, e.id, k);
        if (!autoIds.length) return;
        // restano gli eventuali turni scritti a mano nello stesso giorno
        setCell(e.id, k, R.shiftEntry(R.shiftIdsOn(state, e.id, k).filter(function (id) { return autoIds.indexOf(id) < 0; })));
      });
    });
    save();
    renderMonth();
    toast(found + ' turni automatici cancellati.');
  }

  function clearMonth() {
    if (!confirm('RESET COMPLETO di ' + MONTHS[view.m - 1] + ' ' + view.y + '?\n' +
      'Vengono cancellati TUTTI i turni, anche quelli inseriti a mano, i volontari, ferie, malattie, permessi, ' +
      'richieste di riposo e formazione.\nRestano solo le caselle bloccate 🔒. Puoi annullare con "Annulla".')) return;
    snapshot();
    var days = R.monthDays(view.y, view.m);
    Object.keys(state.assignments).forEach(function (id) {
      days.forEach(function (k) { if (!R.isLocked(state, id, k)) setCell(id, k, ''); });
    });
    days.forEach(function (k) { delete state.volunteers[k]; });
    save();
    renderMonth();
    toast('Reset completo fatto. Puoi annullare con "Annulla".');
  }

  // ---------- Calendario (.ics) dei turni di un dipendente ----------

  function openIcsDialog() {
    var emps = activeEmployees();
    if (!emps.length) return toast('Aggiungi prima i dipendenti');
    var dlg = $('#ics-dialog');
    $('#ics-title').textContent = 'Turni di ' + MONTHS[view.m - 1].toLowerCase() + ' ' + view.y + ' nel calendario';
    var sel = dlg.querySelector('[name=emp]');
    var prev = sel.value;
    sel.innerHTML = emps.map(function (e) {
      return '<option value="' + esc(e.id) + '"' + (e.id === prev ? ' selected' : '') + '>' + esc(e.name) + '</option>';
    }).join('');
    dlg.returnValue = '';
    dlg.showModal();
  }

  function downloadIcs(empId) {
    var e = empById(empId);
    if (!e) return;
    var shifts = {};
    R.shiftCatalog(state).list.forEach(function (s) {
      shifts[s.id] = { name: s.name, label: s.label, start: s.startText, end: s.endText, ambCode: s.ambCode };
    });
    var entries = {};
    R.monthDays(view.y, view.m).forEach(function (k) {
      var v = getEntry(e.id, k);
      if (v) entries[k] = v;
    });
    var events = window.Ics.shiftEvents(entries, shifts);
    if (!events.length) return toast(e.name + ' non ha turni in ' + MONTHS[view.m - 1].toLowerCase() + '.');
    var title = MONTHS[view.m - 1] + ' ' + view.y;
    download(window.Ics.fileName(title, e.name), window.Ics.buildCalendar(events, {
      name: 'Turni ' + title, uidKey: O.monthKey(view.y, view.m) + '-' + e.id
    }), 'text/calendar;charset=utf-8');
    toast(events.length + ' eventi nel file del calendario di ' + e.name + '.');
  }

  // ---------- Esporta Excel (tabellone turni) ----------

  var excelLoading = null;

  // ExcelJS è grande (~1 MB): si carica solo la prima volta che si esporta.
  function loadExcelJS() {
    if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
    if (!excelLoading) {
      excelLoading = new Promise(function (resolve, reject) {
        var sc = document.createElement('script');
        sc.src = 'js/vendor/exceljs.min.js';
        sc.onload = function () { resolve(window.ExcelJS); };
        sc.onerror = function () { excelLoading = null; reject(new Error('ExcelJS non caricato')); };
        document.head.appendChild(sc);
      });
    }
    return excelLoading;
  }

  // File Excel del tabellone di un mese (ArrayBuffer).
  function tabelloneBuffer(st, y, m, opts) {
    return loadExcelJS().then(function (ExcelJS) {
      return window.ExportXlsx.buildWorkbook(ExcelJS, R, st, y, m,
        Object.assign({ logoBase64: window.LOGO_PNG_BASE64 }, opts || {})).xlsx.writeBuffer();
    });
  }

  function exportExcel() {
    if (!activeEmployees().length) return toast('Aggiungi prima i dipendenti');
    toast('Preparazione del file Excel…', true);
    tabelloneBuffer(state, view.y, view.m).then(function (buf) {
      download(window.ExportXlsx.fileName(view.y, view.m), buf,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      var days = window.ExportXlsx.tabelloneDays(R, view.y, view.m);
      toast('Tabellone esportato: dal ' + fmtDate(days[0]) + ' al ' + fmtDate(days[days.length - 1]) + '.');
    }).catch(function () {
      toast('Non sono riuscito a creare il file Excel. Riprova.', true);
    });
  }

  function backup() {
    var d = new Date();
    var name = 'turni-backup-' + R.toKey(d.getFullYear(), d.getMonth() + 1, d.getDate()) + '.json';
    download(name, JSON.stringify(state, null, 2), 'application/json');
  }

  function restore(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var data;
      try { data = normalize(JSON.parse(reader.result)); } catch (e) {
        return toast('Il file non è un backup valido.', true);
      }
      if (!confirm('Sostituire tutti i dati attuali con il backup (' + data.employees.length + ' dipendenti)?')) return;
      state = data;
      undoStack = [];
      save();
      renderAll();
      toast('Backup caricato.');
    };
    reader.readAsText(file);
  }

  // ---------- Dipendenti ----------

  function renderEmployees() {
    var short = window.ExportXlsx.defaultShortNames(state.employees);
    var h = '<thead><tr><th></th><th>Nome</th><th title="Come compare nel tabellone esportato in Excel">Nome nel tabellone</th><th>Qualifica</th><th>Contratto</th><th>Monte ore ' + MONTHS[view.m - 1].toLowerCase() +
      '</th><th>Legge 104</th><th>Stato</th><th></th></tr></thead><tbody>';
    if (!state.employees.length) h += '<tr><td colspan="9" class="empty">Nessun dipendente inserito.</td></tr>';
    state.employees.forEach(function (e, i) {
      var std = e.weeklyHours === 38 || e.weeklyHours === 24;
      h += '<tr data-id="' + esc(e.id) + '"' + (e.active ? '' : ' class="suspended"') + '>' +
        '<td class="order"><button data-act="up" title="Sposta su"' + (i === 0 ? ' disabled' : '') + '>▲</button>' +
        '<button data-act="down" title="Sposta giù"' + (i === state.employees.length - 1 ? ' disabled' : '') + '>▼</button></td>' +
        '<td><input data-field="name" value="' + esc(e.name) + '"></td>' +
        '<td><input data-field="shortName" class="short" value="' + esc(e.shortName || '') + '" placeholder="' +
        esc(short[e.id] || '') + '" title="Vuoto = ' + esc(short[e.id] || '') + '"></td>' +
        '<td><select data-field="role">' +
        '<option value="autista"' + (R.isDriver(e) ? ' selected' : '') + '>Autista soccorritore</option>' +
        '<option value="soccorritore"' + (!R.isDriver(e) ? ' selected' : '') + '>Soccorritore</option></select></td>' +
        '<td><select data-field="contract">' +
        '<option value="38"' + (e.weeklyHours === 38 ? ' selected' : '') + '>Tempo pieno (38 h)</option>' +
        '<option value="24"' + (e.weeklyHours === 24 ? ' selected' : '') + '>Part-time (24 h)</option>' +
        '<option value="custom"' + (!std ? ' selected' : '') + '>Altro…</option></select> ' +
        '<input data-field="hours" type="number" min="1" max="48" step="0.5" value="' + e.weeklyHours + '"' +
        (std ? ' hidden' : '') + ' class="hours"></td>' +
        '<td>' + fmt(R.monthlyTarget(e, view.y, view.m)) + ' h</td>' +
        '<td><label class="check"><input type="checkbox" data-field="has104"' + (e.has104 ? ' checked' : '') +
        '> Sì</label></td>' +
        '<td>' + (e.active ? '<span class="badge good">attivo</span> <button data-act="suspend" title="Non compare più nel tabellone' +
          (online ? ' e non può accedere all\'app' : '') + ' finché non lo riattivi">Sospendi</button>'
          : '<span class="badge">sospeso</span> <button data-act="resume" class="primary">Riattiva</button>') + '</td>' +
        '<td><button data-act="delete" class="danger">Elimina</button></td></tr>';
    });
    $('#emp-table').innerHTML = h + '</tbody>';
  }

  function initEmployees() {
    $('#emp-contract').addEventListener('change', function () {
      $('#emp-hours-field').hidden = this.value !== 'custom';
    });

    $('#emp-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var name = $('#emp-name').value.trim();
      if (!name) return;
      var c = $('#emp-contract').value;
      var hours = c === 'custom' ? +$('#emp-hours').value : +c;
      if (!(hours > 0)) return toast('Indica le ore settimanali');
      state.employees.push({ id: newId(), name: name, weeklyHours: hours, role: $('input[name="emp-role"]:checked').value,
        has104: $('#emp-104').checked, active: true });
      $('#emp-104').checked = false;
      save();
      $('#emp-name').value = '';
      $('#emp-name').focus();
      renderAll();
    });

    var table = $('#emp-table');
    table.addEventListener('change', function (ev) {
      var tr = ev.target.closest('tr[data-id]');
      if (!tr) return;
      var e = empById(tr.getAttribute('data-id'));
      var f = ev.target.getAttribute('data-field');
      if (f === 'name') e.name = ev.target.value.trim() || e.name;
      if (f === 'shortName') e.shortName = ev.target.value.trim().toUpperCase();
      if (f === 'has104') e.has104 = ev.target.checked;
      if (f === 'role') e.role = ev.target.value;
      if (f === 'contract') {
        if (ev.target.value === 'custom') {
          tr.querySelector('.hours').hidden = false;
          tr.querySelector('.hours').focus();
          return;
        }
        e.weeklyHours = +ev.target.value;
      }
      if (f === 'hours' && +ev.target.value > 0) e.weeklyHours = +ev.target.value;
      save();
      renderAll();
    });

    table.addEventListener('click', function (ev) {
      var btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      var tr = btn.closest('tr[data-id]');
      var id = tr.getAttribute('data-id');
      var idx = state.employees.indexOf(empById(id));
      var act = btn.getAttribute('data-act');
      if (act === 'suspend' || act === 'resume') return suspendEmployee(empById(id), act === 'suspend');
      if (act === 'delete') {
        if (!confirm('Eliminare ' + state.employees[idx].name + ' e tutti i suoi turni?\n' +
          'Se ha solo smesso di lavorare (o è assente a lungo), usa "Sospendi": conservi lo storico.')) return;
        state.employees.splice(idx, 1);
        delete state.assignments[id];
      } else {
        var to = act === 'up' ? idx - 1 : idx + 1;
        var tmp = state.employees[to];
        state.employees[to] = state.employees[idx];
        state.employees[idx] = tmp;
      }
      save();
      renderAll();
    });
  }

  // Sospeso: non compare nel tabellone (né nella proposta, nei controlli, in Excel e nei turni pubblicati)
  // e, con l'accesso utenti, il suo account non può entrare finché non lo riattivi.
  function suspendEmployee(e, suspend) {
    if (suspend && !confirm('Sospendere ' + e.name + '?\nNon comparirà più nel tabellone' +
      (online ? ' e non potrà accedere all\'app' : '') + ' finché non lo riattivi. I suoi turni già inseriti restano salvati.')) return;
    e.active = !suspend;
    save();
    renderAll();
    if (online && online.setEmployeeAccess) {
      online.setEmployeeAccess(e.id, !suspend).then(function (n) {
        toast(e.name + (suspend ? ' sospeso' : ' riattivato') + (n ? (suspend ? ': non può più accedere.' : ': può di nuovo accedere.') : '.'));
      }).catch(function (err) {
        toast(e.name + (suspend ? ' sospeso nel tabellone, ma il suo account non è stato bloccato: ' : ' riattivato nel tabellone, ma il suo account non è stato riattivato: ') +
          (err.message || err) + '. Riprova o usa la scheda Account dei dipendenti.', true);
      });
    } else {
      toast(e.name + (suspend ? ' sospeso.' : ' riattivato.'));
    }
  }

  // ---------- Impostazioni ----------

  function renderSettings() {
    var f = $('#settings-form');
    f.maxWeeklyHours.value = state.settings.maxWeeklyHours;
    f.minRestHours.value = state.settings.minRestHours;
    f.crewSize.value = state.settings.crewSize;
    f.maxDailyHours.value = state.settings.maxDailyHours;
    f.perm104Hours.value = state.settings.perm104Hours;
    f.perm104PerMonth.value = state.settings.perm104PerMonth;
    f.tabelloneTitle.value = state.settings.tabelloneTitle || window.ExportXlsx.DEFAULT_TITLE;
    f.minDriversPerShift.value = state.settings.minDriversPerShift;
    f.maxSameInRow.value = state.settings.maxSameInRow;
    f.maxConsecutiveDays.value = state.settings.maxConsecutiveDays;
    f.maxRestRequests.value = state.settings.maxRestRequests;
    f.requestDeadlineDay.value = state.settings.requestDeadlineDay;
    f.maxRequestPercent.value = state.settings.maxRequestPercent;
    f.maxWeekendsPerMonth.value = state.settings.maxWeekendsPerMonth;
  }

  function initSettings() {
    $('#settings-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var f = ev.target;
      state.settings.maxWeeklyHours = +f.maxWeeklyHours.value || R.DEFAULT_SETTINGS.maxWeeklyHours;
      state.settings.minRestHours = +f.minRestHours.value >= 0 ? +f.minRestHours.value : R.DEFAULT_SETTINGS.minRestHours;
      state.settings.crewSize = f.crewSize.value !== '' && +f.crewSize.value >= 0 ? +f.crewSize.value : R.DEFAULT_SETTINGS.crewSize;
      state.settings.maxDailyHours = +f.maxDailyHours.value > 0 ? +f.maxDailyHours.value : R.DEFAULT_SETTINGS.maxDailyHours;
      state.settings.perm104Hours = +f.perm104Hours.value >= 0 && f.perm104Hours.value !== ''
        ? +f.perm104Hours.value : R.DEFAULT_SETTINGS.perm104Hours;
      state.settings.tabelloneTitle = f.tabelloneTitle.value.trim() || window.ExportXlsx.DEFAULT_TITLE;
      state.settings.perm104PerMonth = +f.perm104PerMonth.value >= 0 && f.perm104PerMonth.value !== ''
        ? +f.perm104PerMonth.value : R.DEFAULT_SETTINGS.perm104PerMonth;
      state.settings.minDriversPerShift = f.minDriversPerShift.value !== '' && +f.minDriversPerShift.value >= 0
        ? +f.minDriversPerShift.value : R.DEFAULT_SETTINGS.minDriversPerShift;
      state.settings.maxRestRequests = f.maxRestRequests.value !== '' && +f.maxRestRequests.value >= 0
        ? Math.round(+f.maxRestRequests.value) : R.DEFAULT_SETTINGS.maxRestRequests;
      state.settings.requestDeadlineDay = +f.requestDeadlineDay.value >= 1 && +f.requestDeadlineDay.value <= 31
        ? Math.round(+f.requestDeadlineDay.value) : R.DEFAULT_SETTINGS.requestDeadlineDay;
      state.settings.maxRequestPercent = f.maxRequestPercent.value !== '' && +f.maxRequestPercent.value >= 0 &&
        +f.maxRequestPercent.value <= 100 ? Math.round(+f.maxRequestPercent.value) : R.DEFAULT_SETTINGS.maxRequestPercent;
      state.settings.maxConsecutiveDays = +f.maxConsecutiveDays.value >= 1
        ? +f.maxConsecutiveDays.value : R.DEFAULT_SETTINGS.maxConsecutiveDays;
      state.settings.maxSameInRow = +f.maxSameInRow.value >= 1 ? +f.maxSameInRow.value : R.DEFAULT_SETTINGS.maxSameInRow;
      state.settings.maxWeekendsPerMonth = f.maxWeekendsPerMonth.value !== '' && +f.maxWeekendsPerMonth.value >= 0
        ? +f.maxWeekendsPerMonth.value : R.DEFAULT_SETTINGS.maxWeekendsPerMonth;
      save();
      renderAll();
      toast('Impostazioni salvate.');
    });
    $('#btn-backup').addEventListener('click', backup);
    $('#file-restore').addEventListener('change', function () {
      if (this.files[0]) restore(this.files[0]);
      this.value = '';
    });
  }

  // ---------- Ambulanze e turni ----------

  var DAY_LETTERS = ['L', 'M', 'M', 'G', 'V', 'S', 'D'];
  var DAY_NAMES = ['lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato', 'domenica'];

  function newId(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  function ambulances() { return state.settings.ambulances; }

  function allShiftIds() {
    var ids = [];
    ambulances().forEach(function (a) { a.shifts.forEach(function (sh) { ids.push(sh.id); }); });
    return ids;
  }

  // Turnazione 24 ore per l'ambulanza n (0 = prima): G/N, poi G2/N2, …
  function preset24For(index) {
    var used = allShiftIds();
    return R.preset24h().map(function (sh) {
      var copy = Object.assign({}, sh, { days: sh.days.slice() });
      if (index > 0) copy.label = sh.label + (index + 1);
      if (used.indexOf(copy.id) >= 0 || index > 0) copy.id = newId('s');
      return copy;
    });
  }

  function shiftDuration(sh) {
    var a = R.parseTime(sh.start), b = R.parseTime(sh.end);
    if (a == null || b == null) return '';
    var h = b > a ? b - a : b + 24 - a;
    return fmt(h) + ' h' + (a + h > 24 ? ' · notte' : '');
  }

  // Quante caselle usano i turni indicati (per avvisare prima di cancellarli).
  function shiftUsage(ids) {
    var n = 0;
    Object.keys(state.assignments).forEach(function (emp) {
      Object.keys(state.assignments[emp]).forEach(function (k) {
        if (R.shiftIdsOf(state, state.assignments[emp][k]).some(function (id) { return ids.indexOf(id) >= 0; })) n++;
      });
    });
    return n;
  }

  // Toglie i turni indicati da tutte le caselle (prima di eliminare turni o ambulanze).
  function removeShiftsEverywhere(ids) {
    Object.keys(state.assignments).forEach(function (emp) {
      var a = state.assignments[emp];
      Object.keys(a).forEach(function (k) {
        var cur = R.shiftIdsOf(state, a[k]);
        if (!cur.length || !cur.some(function (id) { return ids.indexOf(id) >= 0; })) return;
        var rest = R.shiftEntry(cur.filter(function (id) { return ids.indexOf(id) < 0; }));
        if (rest) a[k] = rest; else delete a[k];
        if (state.auto[emp]) delete state.auto[emp][k];
      });
    });
  }

  function ambulancesChanged(msg) {
    R.resetShiftCatalog();
    save();
    renderAll();
    if (msg) toast(msg);
  }

  function renderAmbulances() {
    var labels = {};
    var h = '';
    ambulances().forEach(function (a, ai) {
      h += '<div class="amb" data-amb="' + esc(a.id) + '">' +
        '<div class="amb-head"><label>Ambulanza <input class="amb-code" data-f="code" value="' + esc(a.code) +
        '" maxlength="5" inputmode="numeric" pattern="\\d{5}" placeholder="5 cifre"></label>' +
        (a.code ? '' : '<span class="amb-warn">inserisci il codice di 5 cifre</span>') +
        '<span class="amb-actions"><button type="button" data-act="preset24" title="Sostituisce i turni con G 07–19 e N 19–07 tutti i giorni">Turnazione 24 ore</button>' +
        '<button type="button" data-act="add-shift">+ Turno</button>' +
        (ambulances().length > 1 ? '<button type="button" data-act="del-amb" class="danger">Elimina ambulanza</button>' : '') +
        '</span></div>';
      h += '<table class="list shifts"><thead><tr><th>Nome turno</th><th>Sigla</th><th>Inizio</th><th>Fine</th>' +
        '<th>Durata</th><th>Giorni</th><th></th></tr></thead><tbody>';
      if (!a.shifts.length) h += '<tr><td colspan="7" class="empty">Nessun turno: aggiungine uno.</td></tr>';
      a.shifts.forEach(function (sh) {
        var key = sh.label.toUpperCase();
        labels[key] = (labels[key] || 0) + 1;
        h += '<tr data-shift="' + esc(sh.id) + '">' +
          '<td><input data-f="name" value="' + esc(sh.name) + '" placeholder="es. GIORNO"></td>' +
          '<td><input data-f="label" class="sigla" value="' + esc(sh.label) + '" maxlength="3"></td>' +
          '<td><input data-f="start" type="time" value="' + esc(sh.start) + '"></td>' +
          '<td><input data-f="end" type="time" value="' + esc(sh.end) + '"></td>' +
          '<td class="dur">' + esc(shiftDuration(sh)) + '</td><td class="days">' +
          DAY_LETTERS.map(function (l, i) {
            return '<label title="' + DAY_NAMES[i] + '"><input type="checkbox" data-f="day" data-day="' + i + '"' +
              (sh.days[i] ? ' checked' : '') + '>' + l + '</label>';
          }).join('') + '</td>' +
          '<td><button type="button" data-act="del-shift" class="danger" title="Elimina turno">✕</button></td></tr>';
      });
      h += '</tbody></table></div>';
    });
    var dup = Object.keys(labels).filter(function (k) { return labels[k] > 1; });
    if (dup.length) {
      h += '<p class="amb-warn">Sigle ripetute (' + esc(dup.join(', ')) + '): usa sigle diverse, per esempio G2 e N2 ' +
        'per la seconda ambulanza, così nel tabellone si capisce di quale turno si tratta.</p>';
    }
    $('#ambulances').innerHTML = h;
    $('#grid-view-field').hidden = ambulances().length < 2;
    $('#grid-view').value = state.settings.gridView === 'perAmbulance' ? 'perAmbulance' : 'single';
  }

  function initAmbulances() {
    var box = $('#ambulances');
    function find(el) {
      var ambEl = el.closest('[data-amb]');
      var amb = ambEl && ambulances().filter(function (a) { return a.id === ambEl.getAttribute('data-amb'); })[0];
      var shEl = el.closest('[data-shift]');
      var sh = amb && shEl && amb.shifts.filter(function (x) { return x.id === shEl.getAttribute('data-shift'); })[0];
      return { amb: amb, sh: sh };
    }

    box.addEventListener('change', function (ev) {
      var t = ev.target, f = t.getAttribute('data-f'), o = find(t);
      if (!o.amb) return;
      if (f === 'code') {
        var v = t.value.trim();
        if (v && !/^\d{5}$/.test(v)) { toast('Il codice dell\'ambulanza deve avere esattamente 5 cifre.', true); t.value = o.amb.code; return; }
        if (v && ambulances().some(function (a) { return a !== o.amb && a.code === v; })) {
          toast('C\'è già un\'ambulanza con il codice ' + v + '.', true); t.value = o.amb.code; return;
        }
        o.amb.code = v;
        return ambulancesChanged();
      }
      if (!o.sh) return;
      if (f === 'name') o.sh.name = t.value.trim().toUpperCase() || o.sh.name;
      if (f === 'label') {
        var lab = t.value.trim().toUpperCase();
        if (!lab || R.RESERVED_CODES.indexOf(lab) >= 0) {
          toast('Sigla non valida: F, M, P, R e C sono già usate per ferie, malattia, 104, riposo e formazione.', true);
          t.value = o.sh.label; return;
        }
        o.sh.label = lab;
      }
      if (f === 'start' || f === 'end') {
        if (R.parseTime(t.value) == null) { t.value = o.sh[f]; return; }
        o.sh[f] = t.value;
      }
      if (f === 'day') o.sh.days[+t.getAttribute('data-day')] = t.checked;
      ambulancesChanged();
    });

    box.addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-act]');
      if (!b) return;
      var o = find(b), act = b.getAttribute('data-act');
      if (!o.amb) return;
      var name = o.amb.code ? 'l\'ambulanza ' + o.amb.code : 'questa ambulanza';
      if (act === 'add-shift') {
        o.amb.shifts.push({ id: newId('s'), name: 'TURNO', label: 'T' + (allShiftIds().length + 1),
          start: '08:00', end: '14:00', days: [true, true, true, true, true, true, true] });
        return ambulancesChanged('Turno aggiunto: imposta nome, sigla, orari e giorni.');
      }
      var ids = (act === 'del-shift' ? [o.sh] : o.amb.shifts).filter(Boolean).map(function (x) { return x.id; });
      var used = shiftUsage(ids);
      var warn = used ? '\nATTENZIONE: ' + used + ' caselle del tabellone usano ' +
        (ids.length > 1 ? 'questi turni' : 'questo turno') + ' e verranno svuotate.' : '';
      if (act === 'del-shift') {
        if (!confirm('Eliminare il turno ' + o.sh.label + ' di ' + name + '?' + warn)) return;
        snapshotAll();
        removeShiftsEverywhere(ids);
        o.amb.shifts = o.amb.shifts.filter(function (x) { return x !== o.sh; });
        return ambulancesChanged('Turno eliminato.');
      }
      if (act === 'del-amb') {
        if (!confirm('Eliminare ' + name + ' e tutti i suoi turni?' + warn)) return;
        snapshotAll();
        removeShiftsEverywhere(ids);
        state.settings.ambulances = ambulances().filter(function (a) { return a !== o.amb; });
        return ambulancesChanged('Ambulanza eliminata.');
      }
      if (act === 'preset24') {
        if (!confirm('Impostare per ' + name + ' la turnazione 24 ore (G 07–19 e N 19–07 tutti i giorni)?' +
          (o.amb.shifts.length ? ' I turni attuali dell\'ambulanza vengono sostituiti.' : '') + warn)) return;
        snapshotAll();
        removeShiftsEverywhere(ids);
        o.amb.shifts = [];
        o.amb.shifts = preset24For(ambulances().indexOf(o.amb));
        return ambulancesChanged('Turnazione 24 ore impostata.');
      }
    });

    $('#grid-view').addEventListener('change', function (ev) {
      state.settings.gridView = ev.target.value;
      save();
      renderShiftTools();
      renderMonth();
      toast(ev.target.value === 'perAmbulance'
        ? 'Nella scheda Turni scegli l\'ambulanza da modificare: i turni delle altre compaiono sbiaditi nelle caselle.'
        : 'Un solo tabellone con i turni di tutte le ambulanze.');
    });

    $('#add-amb').addEventListener('click', function () {
      var amb = { id: newId('A'), code: '', shifts: [] };
      ambulances().push(amb);
      amb.shifts = preset24For(ambulances().length - 1);
      ambulancesChanged('Ambulanza aggiunta con turnazione 24 ore: inserisci il codice e modifica i turni se serve.');
    });
  }

  // ---------- Schede e avvio ----------

  // Menu a tendina del telefono: schede e utente (☰ in alto), azioni secondarie ("Altro").
  function initMenus() {
    var bar = $('.topbar'), btn = $('#menu-btn');
    var more = $('#more-actions'), moreBtn = $('#actions-more');
    function setMenu(open) { bar.classList.toggle('open', open); btn.setAttribute('aria-expanded', String(open)); }
    function setMore(open) { more.classList.toggle('open', open); moreBtn.setAttribute('aria-expanded', String(open)); }
    btn.addEventListener('click', function (ev) { ev.stopPropagation(); setMenu(!bar.classList.contains('open')); });
    moreBtn.addEventListener('click', function (ev) { ev.stopPropagation(); setMore(!more.classList.contains('open')); });
    bar.addEventListener('click', function (ev) { if (ev.target.closest('.tab')) setMenu(false); });
    more.addEventListener('click', function (ev) { if (ev.target.closest('button')) setMore(false); });
    document.addEventListener('click', function (ev) {
      if (!ev.target.closest('.topbar')) setMenu(false);
      if (!ev.target.closest('#more-actions')) setMore(false);
    });
  }

  function showTab(name) {
    $all('.tab').forEach(function (t) { t.classList.toggle('active', t.getAttribute('data-tab') === name); });
    $all('.panel').forEach(function (p) { p.classList.toggle('active', p.id === 'tab-' + name); });
    if (name === 'dipendenti' && !state.employees.length) $('#emp-name').focus();
  }

  function renderAll() {
    R.resetShiftCatalog();
    renderShiftTools();
    renderMonth();
    renderPeriodForm();
    renderEmployees();
    renderSettings();
    renderAmbulances();
  }

  function changeMonth(delta) {
    var m = view.m + delta;
    view.y += Math.floor((m - 1) / 12);
    view.m = ((m - 1) % 12 + 12) % 12 + 1;
    renderMonth();
    renderEmployees();
    renderPeriodForm();
  }

  function init() {
    $all('.tab').forEach(function (t) {
      t.addEventListener('click', function () { showTab(t.getAttribute('data-tab')); });
    });
    $('.tools').addEventListener('click', function (ev) {
      var b = ev.target.closest('.tool');
      if (b) selectTool(b.getAttribute('data-tool'));
    });
    $('#training-hours').addEventListener('focus', function () { selectTool('C'); });
    $('#add-mode').addEventListener('click', function () {
      addMode = !addMode;
      this.setAttribute('aria-pressed', String(addMode));
      toast(addMode ? 'Aggiungi turno attivo: il turno scelto si aggiunge a quelli già presenti nel giorno (o si toglie).'
        : 'Aggiungi turno disattivato: il turno scelto sostituisce quello della casella.');
    });
    initMenus();
    $('#prev-month').addEventListener('click', function () { changeMonth(-1); });
    $('#next-month').addEventListener('click', function () { changeMonth(1); });
    $('#today').addEventListener('click', function () {
      view = { y: now.getFullYear(), m: now.getMonth() + 1, amb: view.amb };
      renderMonth();
      renderEmployees();
      renderPeriodForm();
    });
    $('#amb-view-sel').addEventListener('change', function (ev) {
      view.amb = ev.target.value;
      renderShiftTools();
      renderMonth();
    });
    $('#btn-generate').addEventListener('click', function () { generate(false); });
    $('#btn-regenerate').addEventListener('click', function () { generate(true); });
    $('#btn-lock-month').addEventListener('click', toggleMonthLock);
    $('#btn-undo').addEventListener('click', undo);
    $('#btn-undo-m').addEventListener('click', undo);
    $('#btn-clear-month').addEventListener('click', clearMonth);
    $('#btn-clear-auto').addEventListener('click', clearAuto);
    $('#period-form').addEventListener('submit', insertPeriod);
    $('#btn-print').addEventListener('click', function () { window.print(); });
    $('#btn-excel').addEventListener('click', exportExcel);
    $('#btn-publish').addEventListener('click', publishMonth);
    $('#btn-unpublish').addEventListener('click', unpublishMonth);
    $('#btn-ics').addEventListener('click', openIcsDialog);
    $('#ics-dialog').addEventListener('close', function () {
      var dlg = $('#ics-dialog');
      if (dlg.returnValue === 'ok') downloadIcs(dlg.querySelector('[name=emp]').value);
    });
    document.addEventListener('keydown', function (ev) {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z' &&
        !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) {
        ev.preventDefault();
        undo();
      }
    });

    initGridEvents();
    initVolunteers();
    initRejectDialog();
    initEmployees();
    initSettings();
    initAmbulances();
    renderAll();
    if (!state.employees.length) showTab('dipendenti');
  }

  var started = false;

  window.TurniApp = {
    /*
     * Avvia (o riavvia con altri dati) il tabellone.
     * opts.state: dati iniziali (senza = quelli salvati nel browser);
     * opts.persist: function(state) chiamata a ogni salvataggio (senza = salvataggio nel browser).
     */
    start: function (opts) {
      opts = opts || {};
      state = opts.state ? normalize(opts.state) : loadState();
      persistHook = opts.persist || null;
      online = opts.online || null;
      undoStack = [];
      touchedRequests = [];
      reqConflicts = [];
      if (online) applyRequests(online.requests, true);
      if (!started) { started = true; init(); } else { renderAll(); }
    },
    // Dati salvati nel browser di questo computer (per importarli in un'unità).
    localState: function () {
      try {
        var raw = localStorage.getItem(STORAGE_KEY);
        return raw ? normalize(JSON.parse(raw)) : null;
      } catch (e) { return null; }
    },
    getState: function () { return state; },
    // Richieste aggiornate dal server (al ritorno sulla pagina).
    setRequests: function (list) {
      if (!online) return;
      online.requests = list;
      applyRequests(list, false);
      renderMonth();
    },
    toast: toast
  };

  // Senza back end configurato l'app parte subito con i dati del browser, come prima.
  if (!window.TurniAuthRequired) window.TurniApp.start();
})();

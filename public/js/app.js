/* Care Thread — single-page app.
   Hash routing, no build step, no framework. Views are plain functions that
   return a DOM node; the router awaits them so each view owns its own fetches. */
(function () {
  'use strict';

  const { el, clear, toast, fmtDateTime, fmtTime, fmtDate, relative,
    localDateString, addDays, urgencyClass, field, loading, empty,
    confirmAction, setTimezone, WEEK } = window.ui;

  const main = document.getElementById('main');
  const state = { user: null, clinic: null, integrations: null, hold: null };

  /* ------------------------------ hold timer ------------------------------ */

  const holdbar = document.getElementById('holdbar');
  const holdClock = document.getElementById('holdClock');
  const holdMeta = document.getElementById('holdMeta');
  let holdTimer = null;

  function saveHold(hold) {
    state.hold = hold;
    try {
      if (hold) sessionStorage.setItem('ct_hold', JSON.stringify(hold));
      else sessionStorage.removeItem('ct_hold');
    } catch (_) { /* private mode */ }
    renderHold();
  }

  function loadHold() {
    try {
      const raw = sessionStorage.getItem('ct_hold');
      if (!raw) return;
      const hold = JSON.parse(raw);
      if (new Date(hold.expiresAt).getTime() > Date.now()) state.hold = hold;
      else sessionStorage.removeItem('ct_hold');
    } catch (_) { /* ignore */ }
  }

  function renderHold() {
    if (holdTimer) { clearInterval(holdTimer); holdTimer = null; }
    if (!state.hold) { holdbar.hidden = true; return; }
    holdbar.hidden = false;
    holdMeta.textContent = `${state.hold.doctorName} · ${fmtDateTime(state.hold.startsAt)}`;

    const tick = () => {
      const left = Math.max(0, Math.round((new Date(state.hold.expiresAt).getTime() - Date.now()) / 1000));
      const mm = String(Math.floor(left / 60)).padStart(2, '0');
      const ss = String(left % 60).padStart(2, '0');
      holdClock.textContent = `${mm}:${ss}`;
      holdbar.classList.toggle('warn', left <= 60);
      if (left <= 0) {
        saveHold(null);
        toast('Your slot hold expired. The time is open to others again.', 'error');
        if (location.hash.startsWith('#/intake')) location.hash = '#/book';
      }
    };
    tick();
    holdTimer = setInterval(tick, 1000);
  }

  document.getElementById('holdRelease').addEventListener('click', async () => {
    if (!state.hold) return;
    const ref = state.hold.publicId;
    saveHold(null);
    try { await api.del(`/api/holds/${encodeURIComponent(ref)}`); } catch (_) { /* already gone */ }
    toast('Hold released.');
    if (location.hash.startsWith('#/intake')) location.hash = '#/book';
    else router();
  });

  /* -------------------------------- chrome -------------------------------- */

  const NAV = {
    patient: [['#/thread', 'My thread'], ['#/book', 'Book'], ['#/medicines', 'Medicines'], ['#/settings', 'Settings']],
    doctor: [['#/today', 'Today'], ['#/settings', 'Settings']],
    admin: [['#/admin', 'Doctors'], ['#/reliability', 'Delivery'], ['#/settings', 'Settings']],
  };

  function renderChrome() {
    const bar = document.getElementById('topbar');
    const nav = clear(document.getElementById('nav'));
    const who = clear(document.getElementById('who'));
    if (!state.user) { bar.hidden = true; return; }
    bar.hidden = false;

    const current = location.hash.split('?')[0];
    (NAV[state.user.role] || []).forEach(([href, label]) => {
      const a = el('a', { href, text: label });
      if (current === href || (href !== '#/' && current.startsWith(href))) a.setAttribute('aria-current', 'page');
      nav.appendChild(a);
    });

    who.appendChild(el('span', {}, [el('strong', { text: state.user.name }), ` · ${state.user.role}`]));
    who.appendChild(el('button', {
      class: 'btn btn-quiet btn-sm', type: 'button', text: 'Sign out',
      onclick: async () => {
        await api.logout().catch(() => {});
        saveHold(null);
        state.user = null;
        location.hash = '#/';
        renderChrome();
        router();
      },
    }));
  }

  /* ------------------------------- landing -------------------------------- */

  function viewLanding() {
    const wrap = el('div');

    const demo = (email, password, label) => el('button', {
      class: 'role', type: 'button', text: label,
      onclick: () => {
        const form = document.getElementById('loginForm');
        form.querySelector('[name=email]').value = email;
        form.querySelector('[name=password]').value = password;
        form.querySelector('[name=email]').focus();
      },
    });

    const stations = [
      ['Book', 'Pick a doctor and a time. The slot is held for you while you fill in the rest — nobody can take it out from under you.'],
      ['Describe', 'Tell us what is wrong in your own words. Tap the parts of the body involved and rate how bad it feels.'],
      ['Prepare', 'Your doctor reads a one-page brief before you walk in, sorted by how urgent it looks.'],
      ['Follow through', 'After the visit you get the notes in plain language, plus a reminder for every dose.'],
    ].map(([title, body], i) => el('div', { class: `station${i === 0 ? ' station-done' : ''}` }, [
      el('div', { class: 'station-when mono', text: `Step ${i + 1}` }),
      el('div', { class: 'station-title', text: title }),
      el('div', { class: 'station-body', text: body }),
    ]));

    wrap.appendChild(el('section', { class: 'hero' }, [
      el('div', {}, [
        el('div', { class: 'eyebrow', text: 'Meridian Family Clinic' }),
        el('h1', { text: 'One thread, from the first symptom to the last dose.' }),
        el('p', { class: 'lede', text: 'Most clinic software gives you a booking form and then goes quiet. This keeps a single running thread for every patient — what you booked, what you said, what the doctor found, and what you have to do next.' }),
        el('div', { class: 'roles' }, [
          demo('priya@example.com', 'patient-demo-2026', 'Patient demo'),
          demo('anita.rao@meridian.example', 'doctor-demo-2026', 'Doctor demo'),
          demo('admin@meridian.example', 'admin-demo-2026', 'Admin demo'),
        ]),
        el('div', { class: 'hint', text: 'Demo buttons fill the sign-in form below. Seeded accounts only.' }),
      ]),
      el('div', { class: 'hero-thread' }, [el('div', { class: 'thread' }, stations)]),
    ]));

    /* ---- auth card ---- */
    const tabs = el('div', { class: 'tabs' });
    const body = el('div');
    const card = el('div', { class: 'card', id: 'authCard' }, [tabs, body]);

    function loginForm() {
      const form = el('form', { id: 'loginForm' });
      const email = el('input', { type: 'email', name: 'email', autocomplete: 'email', required: true });
      const pass = el('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
      form.appendChild(field('Email', email));
      form.appendChild(field('Password', pass));
      const btn = el('button', { class: 'btn', type: 'submit', text: 'Sign in' });
      form.appendChild(el('div', { class: 'btn-row' }, [btn]));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        btn.disabled = true;
        btn.textContent = 'Signing in…';
        try {
          const res = await api.login(email.value, pass.value);
          state.user = res.user;
          await refreshSession();
          location.hash = defaultRoute();
          renderChrome();
          router();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = 'Sign in';
        }
      });
      return form;
    }

    function registerForm() {
      const form = el('form');
      const name = el('input', { type: 'text', name: 'name', autocomplete: 'name', required: true });
      const email = el('input', { type: 'email', name: 'email', autocomplete: 'email', required: true });
      const pass = el('input', { type: 'password', name: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
      const phone = el('input', { type: 'text', name: 'phone', autocomplete: 'tel' });
      const dob = el('input', { type: 'date', name: 'dob' });
      form.appendChild(field('Full name', name));
      form.appendChild(field('Email', email));
      form.appendChild(field('Password', pass, 'At least 10 characters. Length matters more than symbols.'));
      form.appendChild(el('div', { class: 'grid-2' }, [field('Phone (optional)', phone), field('Date of birth (optional)', dob)]));
      const btn = el('button', { class: 'btn', type: 'submit', text: 'Create account' });
      form.appendChild(el('div', { class: 'btn-row' }, [btn]));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        btn.disabled = true;
        try {
          const res = await api.register({
            name: name.value, email: email.value, password: pass.value,
            phone: phone.value || undefined, dateOfBirth: dob.value || undefined,
          });
          state.user = res.user;
          await refreshSession();
          location.hash = '#/book';
          renderChrome();
          router();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
        }
      });
      return form;
    }

    const tabDefs = [['Sign in', loginForm], ['Create an account', registerForm]];
    tabDefs.forEach(([label, build], i) => {
      const btn = el('button', { type: 'button', text: label, role: 'tab', 'aria-selected': i === 0 ? 'true' : 'false' });
      btn.addEventListener('click', () => {
        tabs.querySelectorAll('button').forEach((b) => b.setAttribute('aria-selected', 'false'));
        btn.setAttribute('aria-selected', 'true');
        clear(body).appendChild(build());
      });
      tabs.appendChild(btn);
    });
    body.appendChild(loginForm());

    wrap.appendChild(el('div', { class: 'split' }, [
      card,
      el('div', { class: 'card' }, [
        el('div', { class: 'eyebrow', text: 'What is different here' }),
        el('h3', { text: 'Slots are held, not raced' }),
        el('p', { text: 'The moment you tap a time it is yours for five minutes, with the countdown visible at the bottom of the screen. No losing a slot because you took too long describing your symptoms.' }),
        el('h3', { text: 'The doctor gets triage, not a queue' }),
        el('p', { text: 'Every booking is read and sorted into urgency lanes before the day starts, with any emergency wording flagged by a rule the model cannot talk down.' }),
        el('h3', { text: 'Delivery is auditable' }),
        el('p', { text: 'Every email and calendar event is a queued job with retries. Staff can see exactly what was sent, what failed, and retry it.' }),
      ]),
    ]));

    return wrap;
  }

  /* --------------------------------- book --------------------------------- */

  async function viewBook() {
    const wrap = el('div', { class: 'stack' });
    wrap.appendChild(el('div', {}, [
      el('div', { class: 'eyebrow', text: 'Step 1 of 2' }),
      el('h1', { text: 'Find a time' }),
    ]));

    const [specs, doctorsRes] = await Promise.all([
      api.get('/api/specialisations'),
      api.get('/api/doctors'),
    ]);

    let doctors = doctorsRes.doctors;
    let activeSpec = null;
    let selected = null;
    let day = localDateString(new Date());

    const chips = el('div', { class: 'bodymap' });
    const list = el('div', { class: 'stack' });
    const panel = el('div', { class: 'card' }, [ui.empty('Pick a doctor', 'Choose someone from the list to see their open times.')]);

    function renderChips() {
      clear(chips);
      const all = el('button', { class: 'bodybtn', type: 'button', text: 'All', 'aria-pressed': activeSpec === null ? 'true' : 'false' });
      all.addEventListener('click', () => { activeSpec = null; refreshDoctors(); });
      chips.appendChild(all);
      specs.specialisations.forEach((s) => {
        const b = el('button', {
          class: 'bodybtn', type: 'button', 'aria-pressed': activeSpec === s.name ? 'true' : 'false',
          text: `${s.name} (${s.doctors})`,
        });
        b.addEventListener('click', () => { activeSpec = s.name; refreshDoctors(); });
        chips.appendChild(b);
      });
    }

    async function refreshDoctors() {
      renderChips();
      const q = activeSpec ? `?specialisation=${encodeURIComponent(activeSpec)}` : '';
      doctors = (await api.get(`/api/doctors${q}`)).doctors;
      renderDoctors();
    }

    function renderDoctors() {
      clear(list);
      if (!doctors.length) {
        list.appendChild(ui.empty('No doctors here yet', 'Try another specialisation.'));
        return;
      }
      doctors.forEach((d) => {
        const btn = el('button', { class: 'patcard', type: 'button' }, [
          el('div', { class: 'patcard-top' }, [
            el('span', { class: 'patcard-name', text: d.full_name }),
            el('span', { class: 'patcard-time', text: `${d.slot_minutes} min` }),
          ]),
          el('div', { class: 'patcard-why', text: `${d.specialisation}${d.qualification ? ` · ${d.qualification}` : ''}` }),
          d.accepting ? null : el('div', { class: 'patcard-flags' }, [el('span', { class: 'tag tag-med', text: 'Not accepting' })]),
        ]);
        btn.addEventListener('click', () => { selected = d; day = localDateString(new Date()); loadDay(); });
        list.appendChild(btn);
      });
    }

    async function loadDay() {
      clear(panel).appendChild(loading('Checking the calendar'));
      let outlook;
      let avail;
      try {
        [outlook, avail] = await Promise.all([
          api.get(`/api/doctors/${selected.id}/outlook?from=${localDateString(new Date())}&days=14`),
          api.get(`/api/doctors/${selected.id}/availability?date=${day}`),
        ]);
      } catch (err) {
        clear(panel).appendChild(el('div', { class: 'notice notice-alert', text: err.message }));
        return;
      }
      clear(panel);

      panel.appendChild(el('div', { class: 'card-head' }, [
        el('div', {}, [
          el('div', { class: 'eyebrow', text: selected.specialisation }),
          el('h2', { text: selected.full_name }),
        ]),
        el('span', { class: 'tag tag-accent', text: `${avail.slotMinutes} min slots` }),
      ]));

      const strip = el('div', { class: 'datestrip' });
      outlook.days.forEach((d) => {
        const chip = el('button', {
          class: 'datechip', type: 'button', 'aria-pressed': d.date === day ? 'true' : 'false',
          dataset: { open: String(d.open) },
        }, [
          el('span', { class: 'dc-day', text: WEEK[d.weekday] }),
          el('span', { class: 'dc-num', text: d.date.slice(8) }),
          el('span', { class: 'dc-open', text: d.open ? `${d.open} open` : 'closed' }),
        ]);
        chip.addEventListener('click', () => { day = d.date; loadDay(); });
        strip.appendChild(chip);
      });
      panel.appendChild(strip);

      const grid = el('div', { class: 'slots' });
      avail.slots.forEach((s) => {
        const btn = el('button', {
          class: 'slot', type: 'button', dataset: { state: s.state },
          text: s.label,
          title: s.note || '',
          disabled: s.state !== 'open',
        });
        if (s.state === 'open') btn.addEventListener('click', () => takeHold(s));
        grid.appendChild(btn);
      });
      panel.appendChild(avail.slots.length ? grid : ui.empty('Nothing on this day', 'The doctor does not hold clinic hours on this date.'));

      panel.appendChild(el('div', { class: 'legend' }, [
        el('span', {}, [el('i', { class: 'swatch', style: 'background:var(--card)' }), 'Open']),
        el('span', {}, [el('i', { class: 'swatch', style: 'background:var(--med-w);border-style:dashed' }), 'Held by someone']),
        el('span', {}, [el('i', { class: 'swatch', style: 'background:var(--paper)' }), 'Taken or too soon']),
        el('span', {}, [el('i', { class: 'swatch', style: 'background:var(--rule-2)' }), 'Doctor on leave']),
      ]));
    }

    async function takeHold(slot) {
      try {
        const res = await api.post('/api/holds', {
          doctorId: selected.id,
          startsAt: slot.startsAt,
        }, { idempotencyKey: api.idempotencyKey() });
        saveHold(res.hold);
        location.hash = `#/intake/${res.hold.publicId}`;
      } catch (err) {
        toast(err.message, 'error');
        loadDay(); // the grid is stale — someone else moved first
      }
    }

    await refreshDoctors();
    wrap.appendChild(el('div', { class: 'split' }, [
      panel,
      el('div', { class: 'card' }, [
        el('div', { class: 'eyebrow', text: 'Specialisation' }),
        chips,
        el('div', { style: 'height:14px' }),
        list,
      ]),
    ]));
    return wrap;
  }

  /* -------------------------------- intake -------------------------------- */

  const BODY_AREAS = ['Head', 'Eyes', 'Ears', 'Nose / sinuses', 'Throat', 'Chest', 'Heart', 'Lungs',
    'Stomach', 'Back', 'Arms', 'Hands', 'Hips', 'Legs', 'Feet', 'Skin', 'Sleep', 'Mood', 'Whole body'];
  const SEV_WORDS = ['No pain', 'Barely there', 'Mild', 'Noticeable', 'Nagging', 'Uncomfortable',
    'Distracting', 'Hard to ignore', 'Bad', 'Severe', 'Worst imaginable'];

  async function viewIntake(ref) {
    if (!state.hold || state.hold.publicId !== ref) {
      return ui.empty('That hold is no longer active',
        'Holds last five minutes. Pick a time again and the slot is yours while you fill this in.',
        el('a', { class: 'btn', href: '#/book', text: 'Back to booking' }));
    }

    const wrap = el('div', { class: 'stack' });
    wrap.appendChild(el('div', {}, [
      el('div', { class: 'eyebrow', text: 'Step 2 of 2' }),
      el('h1', { text: 'What brings you in?' }),
      el('p', { class: 'hint', text: `${state.hold.doctorName} · ${fmtDateTime(state.hold.startsAt)}. Your slot is held while you write.` }),
    ]));

    const complaint = el('textarea', { required: true, maxlength: 1000, placeholder: 'In your own words. For example: sharp pain on the right side of my lower back since Tuesday, worse when I stand up.' });
    const areas = new Set();
    const areaBox = el('div', { class: 'bodymap' });
    BODY_AREAS.forEach((area) => {
      const b = el('button', { class: 'bodybtn', type: 'button', text: area, 'aria-pressed': 'false' });
      b.addEventListener('click', () => {
        if (areas.has(area)) areas.delete(area); else areas.add(area);
        b.setAttribute('aria-pressed', areas.has(area) ? 'true' : 'false');
      });
      areaBox.appendChild(b);
    });

    const sev = el('input', { type: 'range', min: '0', max: '10', value: '4', step: '1' });
    const sevOut = el('output', { class: 'mono', text: '4' });
    const sevWord = el('span', { class: 'sev-word', text: SEV_WORDS[4] });
    sev.addEventListener('input', () => {
      sevOut.textContent = sev.value;
      sevWord.textContent = SEV_WORDS[Number(sev.value)];
    });

    const duration = el('input', { type: 'text', maxlength: 120, placeholder: 'Three days / since last month / on and off for a year' });
    const temp = el('input', { type: 'number', step: '0.1', min: '30', max: '45', placeholder: '37.0' });
    const meds = el('textarea', { maxlength: 800, placeholder: 'Anything you take regularly, including over the counter.' });
    const allergies = el('input', { type: 'text', maxlength: 500, placeholder: 'Penicillin, sulfa, none…' });
    const notes = el('textarea', { maxlength: 2000, placeholder: 'Anything else the doctor should know.' });

    const form = el('form', { class: 'card' }, [
      field('What is wrong?', complaint, 'This is the only required field. Everything else helps but can be left blank.'),
      el('div', { class: 'field' }, [
        el('label', { text: 'Where is it? Tap all that apply.' }),
        areaBox,
      ]),
      el('div', { class: 'field' }, [
        el('label', { text: 'How bad is it right now?' }),
        el('div', { class: 'sev' }, [sevOut, sev, sevWord]),
      ]),
      el('div', { class: 'grid-2' }, [
        field('How long has this been going on?', duration),
        field('Temperature, if you took it (°C)', temp),
      ]),
      el('div', { class: 'grid-2' }, [
        field('Allergies', allergies),
        field('Medicines you already take', meds),
      ]),
      field('Anything else', notes),
    ]);

    const submit = el('button', { class: 'btn', type: 'submit', text: 'Confirm appointment' });
    form.appendChild(el('div', { class: 'btn-row' }, [
      submit,
      el('button', {
        class: 'btn btn-quiet', type: 'button', text: 'Release this slot',
        onclick: () => document.getElementById('holdRelease').click(),
      }),
    ]));

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (complaint.value.trim().length < 4) { toast('Tell us a little about what is wrong.', 'error'); return; }
      submit.disabled = true;
      submit.textContent = 'Confirming…';
      try {
        const res = await api.post(`/api/holds/${encodeURIComponent(ref)}/confirm`, {
          complaint: complaint.value.trim(),
          bodyAreas: Array.from(areas),
          severity: Number(sev.value),
          durationText: duration.value.trim() || undefined,
          temperatureC: temp.value ? Number(temp.value) : undefined,
          allergies: allergies.value.trim() || undefined,
          currentMeds: meds.value.trim() || undefined,
          notes: notes.value.trim() || undefined,
        }, { idempotencyKey: api.idempotencyKey() });
        saveHold(null);
        toast('Booked. Confirmation is on its way to your email.', 'ok');
        location.hash = `#/appointment/${res.appointment.publicId}`;
      } catch (err) {
        toast(err.message, 'error');
        submit.disabled = false;
        submit.textContent = 'Confirm appointment';
        if (err.status === 410 || err.status === 409) { saveHold(null); location.hash = '#/book'; }
      }
    });

    wrap.appendChild(form);
    return wrap;
  }

  /* -------------------------------- thread -------------------------------- */

  async function viewThread() {
    const data = await api.get('/api/me/thread');
    const wrap = el('div', { class: 'stack' });

    wrap.appendChild(el('div', { class: 'card-head' }, [
      el('div', {}, [
        el('div', { class: 'eyebrow', text: 'Your care thread' }),
        el('h1', { text: `Hello, ${state.user.name.split(' ')[0]}` }),
      ]),
      el('a', { class: 'btn', href: '#/book', text: 'Book an appointment' }),
    ]));

    if (data.next) {
      wrap.appendChild(el('div', { class: 'card' }, [
        el('div', { class: 'eyebrow', text: `Next up · ${relative(data.next.startsAt)}` }),
        el('h2', { text: `${data.next.doctorName}, ${fmtDateTime(data.next.startsAt)}` }),
        el('p', { class: 'hint', text: `${data.next.specialisation}${data.next.room ? ` · Room ${data.next.room}` : ''} · Reference ${data.next.publicId}` }),
        el('div', { class: 'btn-row' }, [
          el('a', { class: 'btn btn-ghost', href: `#/appointment/${data.next.publicId}`, text: 'Open' }),
        ]),
      ]));
    }

    if (data.doses.length) {
      const pending = data.doses.filter((d) => d.status === 'pending' || d.status === 'notified');
      if (pending.length) {
        wrap.appendChild(el('div', { class: 'card' }, [
          el('div', { class: 'card-head' }, [
            el('h3', { text: 'Doses coming up' }),
            el('a', { class: 'btn btn-quiet btn-sm', href: '#/medicines', text: 'All medicines' }),
          ]),
          el('div', { class: 'doses' }, pending.slice(0, 4).map((d) => doseRow(d, () => router()))),
        ]));
      }
    }

    if (!data.appointments.length) {
      wrap.appendChild(ui.empty('Nothing on your thread yet',
        'Once you book, everything about that visit lives here — what you told us, what the doctor found, and what to do next.',
        el('a', { class: 'btn', href: '#/book', text: 'Book your first appointment' })));
      return wrap;
    }

    const thread = el('div', { class: 'thread' });
    data.appointments.forEach((a) => {
      const done = a.status === 'completed';
      const cls = a.status === 'cancelled' ? 'station station-idle'
        : done ? 'station station-done'
          : a.urgency === 'High' ? 'station station-high' : 'station';
      const node = el('div', { class: cls }, [
        el('div', { class: 'station-when mono', text: `${fmtDateTime(a.startsAt)} · ${a.publicId}` }),
        el('div', { class: 'station-title', text: `${a.doctorName} · ${a.specialisation}` }),
        el('div', { class: 'station-body', text: a.reason || 'No summary recorded.' }),
      ]);
      const tags = el('div', { class: 'patcard-flags' });
      tags.appendChild(el('span', { class: `tag${a.status === 'cancelled' ? '' : ' tag-accent'}`, text: a.status }));
      if (a.urgency) tags.appendChild(el('span', { class: `tag ${urgencyClass(a.urgency)}`, text: `${a.urgency} urgency` }));
      if (a.prescriptions.length) tags.appendChild(el('span', { class: 'tag', text: `${a.prescriptions.length} medicine(s)` }));
      node.appendChild(tags);
      if (a.postSummary && a.postSummary.summary) {
        node.appendChild(el('div', { class: 'notice', style: 'margin-top:10px', text: a.postSummary.summary }));
      }
      node.appendChild(el('div', { class: 'btn-row', style: 'margin-top:10px' }, [
        el('a', { class: 'btn btn-quiet btn-sm', href: `#/appointment/${a.publicId}`, text: 'Open' }),
      ]));
      thread.appendChild(node);
    });
    wrap.appendChild(el('div', { class: 'card' }, [thread]));
    return wrap;
  }

  /* ----------------------------- appointment ------------------------------ */

  async function viewAppointment(ref) {
    const data = await api.get(`/api/appointments/${encodeURIComponent(ref)}`);
    const a = data.appointment;
    const wrap = el('div', { class: 'stack' });

    wrap.appendChild(el('div', { class: 'card-head' }, [
      el('div', {}, [
        el('div', { class: 'eyebrow', text: `${a.publicId} · ${a.status}` }),
        el('h1', { text: fmtDateTime(a.startsAt) }),
        el('p', { class: 'hint', text: `${a.doctorName} · ${a.specialisation}${a.room ? ` · Room ${a.room}` : ''}` }),
      ]),
    ]));

    const left = el('div', { class: 'stack' });
    const right = el('div', { class: 'stack' });

    if (data.preVisit && data.preVisit.urgency) {
      const p = data.preVisit;
      left.appendChild(el('div', { class: `notice ${p.urgency === 'High' ? 'notice-alert' : p.urgency === 'Medium' ? 'notice-warn' : ''}` }, [
        el('strong', { text: `Triaged ${p.urgency.toLowerCase()} urgency. ` }),
        p.chiefComplaint || '',
        p.urgency === 'High' ? el('div', { style: 'margin-top:6px' }, 'If this is an emergency right now, do not wait for the appointment — call emergency services or go to the nearest emergency department.') : null,
      ]));
    }

    if (data.symptomForm) {
      const f = data.symptomForm;
      left.appendChild(el('div', { class: 'card' }, [
        el('h3', { text: 'What you told us' }),
        el('p', { text: f.complaint }),
        el('table', { class: 'data' }, [
          el('tbody', {}, [
            f.bodyAreas.length ? el('tr', {}, [el('th', { text: 'Areas' }), el('td', { text: f.bodyAreas.join(', ') })]) : null,
            f.severity !== null ? el('tr', {}, [el('th', { text: 'Severity' }), el('td', { class: 'mono', text: `${f.severity} / 10` })]) : null,
            f.durationText ? el('tr', {}, [el('th', { text: 'Duration' }), el('td', { text: f.durationText })]) : null,
            f.temperatureC ? el('tr', {}, [el('th', { text: 'Temperature' }), el('td', { class: 'mono', text: `${f.temperatureC} °C` })]) : null,
            f.allergies ? el('tr', {}, [el('th', { text: 'Allergies' }), el('td', { text: f.allergies })]) : null,
            f.currentMeds ? el('tr', {}, [el('th', { text: 'Current medicines' }), el('td', { text: f.currentMeds })]) : null,
            f.notes ? el('tr', {}, [el('th', { text: 'Other notes' }), el('td', { text: f.notes })]) : null,
          ].filter(Boolean)),
        ]),
      ]));
    }

    if (data.postVisit) {
      const p = data.postVisit;
      const card = el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('h3', { text: 'After your visit' }),
          el('span', { class: `tag ${p.status === 'ok' ? 'tag-accent' : 'tag-med'}`, text: p.status === 'ok' ? 'Plain language' : 'Doctor’s notes as written' }),
        ]),
        el('p', { text: p.summary || '' }),
      ]);
      if (p.schedule.length) {
        card.appendChild(el('h3', { text: 'Your medicines' }));
        card.appendChild(el('ul', {}, p.schedule.map((s) => el('li', { text: s }))));
      }
      if (p.followup.length) {
        card.appendChild(el('h3', { text: 'Next steps' }));
        card.appendChild(el('ul', {}, p.followup.map((s) => el('li', { text: s }))));
      }
      if (p.redFlags.length) {
        card.appendChild(el('div', { class: 'notice notice-warn', style: 'margin-top:10px' }, [
          el('strong', { text: 'Call the clinic if: ' }),
          p.redFlags.join('; '),
        ]));
      }
      card.appendChild(el('p', { class: 'hint', text: 'This is a rewrite of your doctor’s notes, not new medical advice.' }));
      left.appendChild(card);
    } else if (a.status === 'completed') {
      left.appendChild(el('div', { class: 'card' }, [loading('Writing your summary')]));
    }

    if (data.prescriptions.length) {
      right.appendChild(el('div', { class: 'card' }, [
        el('h3', { text: 'Prescription' }),
        el('div', { class: 'doses' }, data.prescriptions.map((p) => el('div', { class: 'dose' }, [
          el('div', {}, [
            el('div', { class: 'dose-name', text: `${p.drug}${p.strength ? ` ${p.strength}` : ''}` }),
            el('div', { class: 'dose-sub', text: `${p.times.join(', ')} · ${p.durationDays} day(s)${p.withFood ? ` · ${p.withFood}` : ''}` }),
          ]),
        ]))),
      ]));
    }

    const actions = el('div', { class: 'card' }, [el('h3', { text: 'Manage' })]);
    const row = el('div', { class: 'btn-row' });
    row.appendChild(el('a', { class: 'btn btn-quiet btn-sm', href: `/api/calendar/${a.publicId}.ics`, text: 'Add to calendar (.ics)' }));
    if (data.calendar.googleConnected) {
      row.appendChild(el('span', { class: 'tag tag-accent', text: 'Synced to Google' }));
    } else {
      row.appendChild(el('a', { class: 'btn btn-quiet btn-sm', href: '#/settings', text: 'Connect Google Calendar' }));
    }
    if (data.canReschedule) {
      row.appendChild(el('a', { class: 'btn btn-quiet btn-sm', href: `#/reschedule/${a.publicId}`, text: 'Reschedule' }));
    }
    if (data.canCancel) {
      row.appendChild(el('button', {
        class: 'btn btn-danger btn-sm', type: 'button', text: 'Cancel appointment',
        onclick: async () => {
          if (!confirmAction('Cancel this appointment? The doctor and your calendar will be updated.')) return;
          try {
            await api.post(`/api/appointments/${a.publicId}/cancel`, { reason: 'Cancelled by patient' });
            toast('Cancelled. A confirmation email is on its way.', 'ok');
            router();
          } catch (err) { toast(err.message, 'error'); }
        },
      }));
    }
    actions.appendChild(row);
    right.appendChild(actions);

    wrap.appendChild(el('div', { class: 'split' }, [left, right]));
    return wrap;
  }

  /* ------------------------------ reschedule ------------------------------ */

  async function viewReschedule(ref) {
    const data = await api.get(`/api/appointments/${encodeURIComponent(ref)}`);
    const a = data.appointment;
    let day = localDateString(new Date(a.startsAt));

    const wrap = el('div', { class: 'stack' });
    wrap.appendChild(el('div', {}, [
      el('div', { class: 'eyebrow', text: `Moving ${a.publicId}` }),
      el('h1', { text: 'Pick a new time' }),
      el('p', { class: 'hint', text: `Currently ${fmtDateTime(a.startsAt)} with ${a.doctorName}. Your existing slot stays booked until the new one is confirmed.` }),
    ]));

    const panel = el('div', { class: 'card' });
    wrap.appendChild(panel);

    async function load() {
      clear(panel).appendChild(loading('Checking the calendar'));
      const [outlook, avail] = await Promise.all([
        api.get(`/api/doctors/${a.doctorId}/outlook?from=${localDateString(new Date())}&days=14`),
        api.get(`/api/doctors/${a.doctorId}/availability?date=${day}`),
      ]);
      clear(panel);
      const strip = el('div', { class: 'datestrip' });
      outlook.days.forEach((d) => {
        const chip = el('button', {
          class: 'datechip', type: 'button', 'aria-pressed': d.date === day ? 'true' : 'false',
          dataset: { open: String(d.open) },
        }, [
          el('span', { class: 'dc-day', text: WEEK[d.weekday] }),
          el('span', { class: 'dc-num', text: d.date.slice(8) }),
          el('span', { class: 'dc-open', text: d.open ? `${d.open} open` : 'closed' }),
        ]);
        chip.addEventListener('click', () => { day = d.date; load(); });
        strip.appendChild(chip);
      });
      panel.appendChild(strip);

      const grid = el('div', { class: 'slots' });
      avail.slots.forEach((s) => {
        const btn = el('button', {
          class: 'slot', type: 'button', dataset: { state: s.state }, text: s.label,
          title: s.note || '', disabled: s.state !== 'open',
        });
        if (s.state === 'open') {
          btn.addEventListener('click', async () => {
            try {
              const res = await api.post(`/api/appointments/${a.publicId}/reschedule`,
                { startsAt: s.startsAt }, { idempotencyKey: api.idempotencyKey() });
              toast('Moved. Both calendars have been updated.', 'ok');
              location.hash = `#/appointment/${res.appointment.publicId}`;
            } catch (err) { toast(err.message, 'error'); load(); }
          });
        }
        grid.appendChild(btn);
      });
      panel.appendChild(grid);
    }
    await load();
    return wrap;
  }

  /* ------------------------------- medicines ------------------------------ */

  function doseRow(d, onChange) {
    const done = d.status === 'taken' || d.status === 'skipped';
    const node = el('div', { class: `dose${done ? ' dose-taken' : ''}` }, [
      el('span', { class: 'dose-when mono', text: d.local_label }),
      el('div', {}, [
        el('div', { class: 'dose-name', text: `${d.drug}${d.strength ? ` ${d.strength}` : ''}` }),
        el('div', { class: 'dose-sub', text: [d.with_food, d.instructions].filter(Boolean).join(' · ') || relative(d.due_at) }),
      ]),
    ]);
    const actions = el('div', { class: 'dose-actions' });
    if (done) {
      actions.appendChild(el('span', { class: `tag ${d.status === 'taken' ? 'tag-low' : ''}`, text: d.status }));
    } else {
      ['taken', 'skipped'].forEach((action) => {
        actions.appendChild(el('button', {
          class: `btn btn-sm ${action === 'taken' ? 'btn-ghost' : 'btn-quiet'}`, type: 'button',
          text: action === 'taken' ? 'Took it' : 'Skipped',
          onclick: async () => {
            try {
              await api.post(`/api/medicines/${d.id}/${action}`);
              onChange();
            } catch (err) { toast(err.message, 'error'); }
          },
        }));
      });
    }
    node.appendChild(actions);
    return node;
  }

  async function viewMedicines() {
    const data = await api.get('/api/medicines?days=7');
    const wrap = el('div', { class: 'stack' });
    wrap.appendChild(el('div', {}, [
      el('div', { class: 'eyebrow', text: 'Follow-through' }),
      el('h1', { text: 'Your medicines' }),
    ]));

    if (data.adherence.rate !== null) {
      wrap.appendChild(el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('h3', { text: 'Doses so far' }),
          el('span', { class: 'mono', text: `${data.adherence.rate}%` }),
        ]),
        el('div', { class: 'meter' }, [el('i', { style: `width:${data.adherence.rate}%` })]),
        el('p', { class: 'hint', text: `${data.adherence.taken} taken · ${data.adherence.skipped} skipped · ${data.adherence.missed} missed. Your doctor sees this at your next visit.` }),
      ]));
    }

    if (!data.doses.length) {
      wrap.appendChild(ui.empty('No doses scheduled', 'When a doctor prescribes something, every dose shows up here with a reminder.'));
      return wrap;
    }

    const byDay = new Map();
    data.doses.forEach((d) => {
      const key = fmtDate(d.due_at);
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(d);
    });
    byDay.forEach((doses, dayLabel) => {
      wrap.appendChild(el('div', { class: 'card' }, [
        el('div', { class: 'eyebrow', text: dayLabel }),
        el('div', { class: 'doses', style: 'margin-top:10px' }, doses.map((d) => doseRow(d, () => router()))),
      ]));
    });
    return wrap;
  }

  /* -------------------------------- doctor -------------------------------- */

  async function viewToday() {
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    const day = params.get('date') || localDateString(new Date());
    // Admins have no board of their own — they always look at a named doctor's.
    const forDoctor = params.get('doctorId');
    if (state.user.role === 'admin' && !forDoctor) {
      return ui.empty('Pick a doctor first',
        'Admin accounts open a specific doctor’s board from the Doctors page.',
        el('a', { class: 'btn', href: '#/admin', text: 'Go to Doctors' }));
    }
    const suffix = forDoctor ? `&doctorId=${encodeURIComponent(forDoctor)}` : '';
    const board = await api.get(`/api/doctor/board?date=${day}${suffix}`);
    const keep = forDoctor ? `&doctorId=${encodeURIComponent(forDoctor)}` : '';

    const wrap = el('div', { class: 'stack' });
    const nav = el('div', { class: 'btn-row' }, [
      el('button', { class: 'btn btn-quiet btn-sm', type: 'button', text: '← Previous day', onclick: () => { location.hash = `#/today?date=${addDays(day, -1)}${keep}`; } }),
      el('button', { class: 'btn btn-quiet btn-sm', type: 'button', text: 'Today', onclick: () => { location.hash = `#/today?date=${localDateString(new Date())}${keep}`; } }),
      el('button', { class: 'btn btn-quiet btn-sm', type: 'button', text: 'Next day →', onclick: () => { location.hash = `#/today?date=${addDays(day, 1)}${keep}`; } }),
    ]);

    wrap.appendChild(el('div', { class: 'card-head' }, [
      el('div', {}, [
        el('div', { class: 'eyebrow', text: 'Triage board' }),
        el('h1', { text: fmtDate(`${day}T06:00:00.000Z`) }),
        el('p', { class: 'hint', text: `${board.total} patient(s) on the list. Sorted by how urgent the intake looks, not by clock time.` }),
      ]),
      nav,
    ]));

    if (board.nextUp) {
      wrap.appendChild(el('div', { class: 'notice' }, [
        el('strong', { text: `Next: ${board.nextUp.patientName} at ${fmtTime(board.nextUp.startsAt)}. ` }),
        board.nextUp.chiefComplaint || '',
      ]));
    }

    const lanes = el('div', { class: 'lanes' });
    [['High', 'lane-high', 'See first'], ['Medium', 'lane-med', 'Within the day'],
      ['Low', 'lane-low', 'Routine'], ['Unrated', 'lane-none', 'No intake summary']]
      .forEach(([key, cls, label]) => {
        const items = board.lanes[key] || [];
        const body = el('div', { class: 'lane-body' });
        if (!items.length) body.appendChild(el('div', { class: 'hint', style: 'padding:8px', text: 'Empty' }));
        items.forEach((a) => {
          const card = el('button', { class: 'patcard', type: 'button' }, [
            el('div', { class: 'patcard-top' }, [
              el('span', { class: 'patcard-time mono', text: fmtTime(a.startsAt) }),
              el('span', { class: 'patcard-name', text: a.patientName }),
            ]),
            el('div', { class: 'patcard-why', text: a.chiefComplaint || 'No intake recorded.' }),
          ]);
          const flags = el('div', { class: 'patcard-flags' });
          if (a.status !== 'booked') flags.appendChild(el('span', { class: 'tag', text: a.status }));
          if (a.urgencySource === 'red_flag_override') flags.appendChild(el('span', { class: 'tag tag-high', text: 'Rule override' }));
          if (a.summaryStatus === 'fallback') flags.appendChild(el('span', { class: 'tag tag-med', text: 'Raw intake' }));
          (a.redFlags || []).slice(0, 3).forEach((f) => flags.appendChild(el('span', { class: 'tag tag-high', text: f })));
          if (flags.childNodes.length) card.appendChild(flags);
          card.addEventListener('click', () => { location.hash = `#/visit/${a.publicId}`; });
          body.appendChild(card);
        });
        lanes.appendChild(el('div', { class: `lane ${cls}` }, [
          el('div', { class: 'lane-head' }, [
            el('span', { text: label }),
            el('span', { class: 'lane-count mono', text: String(items.length) }),
          ]),
          body,
        ]));
      });
    wrap.appendChild(lanes);
    return wrap;
  }

  async function viewVisit(ref) {
    const data = await api.get(`/api/doctor/brief/${encodeURIComponent(ref)}`);
    const a = data.appointment;
    const wrap = el('div', { class: 'stack' });

    wrap.appendChild(el('div', { class: 'card-head' }, [
      el('div', {}, [
        el('div', { class: 'eyebrow', text: `${a.publicId} · ${fmtDateTime(a.startsAt)}` }),
        el('h1', { text: a.patientName }),
      ]),
      el('a', { class: 'btn btn-quiet btn-sm', href: '#/today', text: '← Board' }),
    ]));

    const left = el('div', { class: 'stack' });
    const right = el('div', { class: 'stack' });

    /* --- pre-visit brief --- */
    const pre = data.preVisit;
    const brief = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h3', { text: 'Pre-visit brief' }),
        pre ? el('span', { class: `tag ${urgencyClass(pre.urgency)}`, text: pre.urgency || 'unrated' }) : null,
        pre ? el('span', { class: 'tag', text: pre.status === 'ok' ? `${pre.source} · ${pre.latencyMs || 0} ms` : pre.status }) : null,
      ]),
    ]);
    if (!pre) {
      brief.appendChild(el('p', { class: 'hint', text: 'No intake summary yet.' }));
    } else {
      if (pre.urgencySource === 'red_flag_override') {
        brief.appendChild(el('div', { class: 'notice notice-alert', text: 'Urgency was raised to High by the local red-flag rule, regardless of what the model returned.' }));
      }
      if (pre.status === 'fallback') {
        brief.appendChild(el('div', { class: 'notice notice-warn', text: `Summary unavailable (${pre.error || 'model error'}). Showing the intake form as written.` }));
      }
      brief.appendChild(el('p', { text: pre.chiefComplaint || '' }));
      brief.appendChild(el('p', { text: pre.summary || '' }));
      if (pre.redFlags && pre.redFlags.length) {
        brief.appendChild(el('div', { class: 'notice notice-alert' }, [
          el('strong', { text: 'Flagged: ' }), pre.redFlags.join('; '),
        ]));
      }
      if (pre.questions && pre.questions.length) {
        brief.appendChild(el('h3', { text: 'Suggested questions' }));
        brief.appendChild(el('ul', {}, pre.questions.map((q) => el('li', { text: q }))));
      }
      brief.appendChild(el('div', { class: 'btn-row' }, [
        el('button', {
          class: 'btn btn-quiet btn-sm', type: 'button', text: 'Regenerate',
          onclick: async (e) => {
            e.target.disabled = true;
            try { await api.post(`/api/appointments/${a.publicId}/summary/pre_visit/retry`); router(); }
            catch (err) { toast(err.message, 'error'); e.target.disabled = false; }
          },
        }),
      ]));
    }
    left.appendChild(brief);

    /* --- notes composer --- */
    const diagnosis = el('input', { type: 'text', maxlength: 300, value: data.visitNote ? (data.visitNote.diagnosis || '') : '' });
    const notes = el('textarea', { maxlength: 6000, required: true, placeholder: 'Findings, examination, plan. This is the clinical record — the patient sees a plain-language rewrite, not this text.' });
    if (data.visitNote) notes.value = data.visitNote.clinicalNotes;
    const followup = el('input', { type: 'number', min: '0', max: '365', value: data.visitNote && data.visitNote.followupDays ? String(data.visitNote.followupDays) : '' });

    const rxList = el('div');
    function addRx(existing) {
      const drug = el('input', { type: 'text', maxlength: 120, value: existing ? existing.drug : '' });
      const strength = el('input', { type: 'text', maxlength: 60, value: existing ? (existing.strength || '') : '' });
      const perDay = el('select', {}, [1, 2, 3, 4, 5, 6].map((n) => el('option', { value: String(n), text: `${n}× a day`, selected: existing && existing.perDay === n })));
      const days = el('input', { type: 'number', min: '1', max: '180', value: existing ? String(existing.durationDays) : '5' });
      const food = el('select', {}, [['', 'No food note'], ['before food', 'Before food'], ['with food', 'With food'], ['after food', 'After food'], ['empty stomach', 'Empty stomach']]
        .map(([v, label]) => el('option', { value: v, text: label, selected: existing && existing.withFood === v })));
      const instructions = el('input', { type: 'text', maxlength: 400, value: existing ? (existing.instructions || '') : '' });
      const times = el('input', { type: 'text', maxlength: 40, value: existing ? existing.times.join(', ') : '', placeholder: 'leave blank for default times' });

      const card = el('div', { class: 'rx' }, [
        el('div', { class: 'rx-head' }, [
          el('strong', { text: 'Medicine' }),
          el('button', { class: 'btn btn-quiet btn-sm', type: 'button', text: 'Remove', onclick: () => card.remove() }),
        ]),
        el('div', { class: 'grid-2' }, [field('Name', drug), field('Strength', strength)]),
        el('div', { class: 'grid-2' }, [field('How often', perDay), field('For how many days', days)]),
        el('div', { class: 'grid-2' }, [field('Dose times', times, 'Comma separated, 24h, e.g. 08:00, 20:00'), field('Food', food)]),
        field('Instructions', instructions),
      ]);
      card._read = () => ({
        drug: drug.value.trim(),
        strength: strength.value.trim() || undefined,
        perDay: Number(perDay.value),
        times: times.value.split(',').map((s) => s.trim()).filter(Boolean),
        durationDays: Number(days.value),
        withFood: food.value || undefined,
        instructions: instructions.value.trim() || undefined,
      });
      rxList.appendChild(card);
    }
    (data.prescriptions || []).forEach(addRx);

    const composer = el('form', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: data.visitNote ? 'Update visit notes' : 'File visit notes' })]),
      field('Diagnosis', diagnosis),
      field('Clinical notes', notes, 'At least a couple of sentences.'),
      field('Review in (days)', followup),
      el('div', { class: 'card-head' }, [
        el('h3', { text: 'Prescription' }),
        el('button', { class: 'btn btn-quiet btn-sm', type: 'button', text: 'Add medicine', onclick: () => addRx(null) }),
      ]),
      rxList,
    ]);
    const save = el('button', { class: 'btn', type: 'submit', text: 'Save and send summary' });
    composer.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [
      save,
      el('span', { class: 'hint', text: 'The patient gets a plain-language summary by email and a reminder for every dose.' }),
    ]));

    composer.addEventListener('submit', async (e) => {
      e.preventDefault();
      const prescriptions = Array.from(rxList.children).map((c) => c._read()).filter((p) => p.drug);
      save.disabled = true;
      save.textContent = 'Saving…';
      try {
        const res = await api.post(`/api/doctor/visits/${a.publicId}`, {
          diagnosis: diagnosis.value.trim() || undefined,
          clinicalNotes: notes.value.trim(),
          followupDays: followup.value ? Number(followup.value) : undefined,
          prescriptions,
        }, { idempotencyKey: api.idempotencyKey() });
        toast(`Visit closed. ${res.scheduledDoses} dose reminder(s) scheduled.`, 'ok');
        location.hash = '#/today';
      } catch (err) {
        toast(err.message, 'error');
        save.disabled = false;
        save.textContent = 'Save and send summary';
      }
    });
    left.appendChild(composer);

    /* --- side rail --- */
    if (data.symptomForm) {
      const f = data.symptomForm;
      right.appendChild(el('div', { class: 'card' }, [
        el('h3', { text: 'Intake, as written' }),
        el('p', { text: f.complaint }),
        el('table', { class: 'data' }, [el('tbody', {}, [
          f.bodyAreas.length ? el('tr', {}, [el('th', { text: 'Areas' }), el('td', { text: f.bodyAreas.join(', ') })]) : null,
          f.severity !== null ? el('tr', {}, [el('th', { text: 'Severity' }), el('td', { class: 'mono', text: `${f.severity}/10` })]) : null,
          f.durationText ? el('tr', {}, [el('th', { text: 'Duration' }), el('td', { text: f.durationText })]) : null,
          f.temperatureC ? el('tr', {}, [el('th', { text: 'Temp' }), el('td', { class: 'mono', text: `${f.temperatureC} °C` })]) : null,
          f.allergies ? el('tr', {}, [el('th', { text: 'Allergies' }), el('td', { text: f.allergies })]) : null,
          f.currentMeds ? el('tr', {}, [el('th', { text: 'On' }), el('td', { text: f.currentMeds })]) : null,
          f.notes ? el('tr', {}, [el('th', { text: 'Notes' }), el('td', { text: f.notes })]) : null,
        ].filter(Boolean))]),
      ]));
    }

    if (data.adherence && data.adherence.rate !== null) {
      right.appendChild(el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [el('h3', { text: 'Adherence' }), el('span', { class: 'mono', text: `${data.adherence.rate}%` })]),
        el('div', { class: 'meter' }, [el('i', { style: `width:${data.adherence.rate}%` })]),
        el('p', { class: 'hint', text: `${data.adherence.taken} taken · ${data.adherence.skipped} skipped · ${data.adherence.missed} missed on previous prescriptions.` }),
      ]));
    }

    if (data.history.length) {
      right.appendChild(el('div', { class: 'card' }, [
        el('h3', { text: 'Earlier visits' }),
        el('table', { class: 'data' }, [el('tbody', {}, data.history.map((h) => el('tr', {}, [
          el('td', { class: 'mono', text: fmtDate(h.starts_at) }),
          el('td', { text: h.diagnosis || h.status }),
        ])))]),
      ]));
    }

    wrap.appendChild(el('div', { class: 'split' }, [left, right]));
    return wrap;
  }

  /* --------------------------------- admin -------------------------------- */

  async function viewAdmin() {
    const [stats, data] = await Promise.all([api.get('/api/admin/stats'), api.get('/api/admin/doctors')]);
    const wrap = el('div', { class: 'stack' });

    wrap.appendChild(el('div', {}, [
      el('div', { class: 'eyebrow', text: 'Clinic' }),
      el('h1', { text: 'Doctors and schedules' }),
    ]));

    wrap.appendChild(el('div', { class: 'stats' }, [
      ['Doctors', stats.doctors], ['Patients', stats.patients],
      ['Booked today', stats.todayBooked], ['High urgency today', stats.urgentToday],
      ['Slots on hold', stats.activeHolds], ['Upcoming', stats.upcoming],
    ].map(([label, value]) => el('div', { class: 'stat' }, [
      el('b', { text: String(value) }), el('span', { text: label }),
    ]))));

    /* --- create doctor --- */
    const cName = el('input', { type: 'text', required: true });
    const cEmail = el('input', { type: 'email', required: true });
    const cPass = el('input', { type: 'password', required: true, minlength: 10 });
    const cSpec = el('input', { type: 'text', required: true });
    const cQual = el('input', { type: 'text' });
    const cRoom = el('input', { type: 'text' });
    const cSlot = el('input', { type: 'number', min: '5', max: '240', value: '20', required: true });
    const cBuffer = el('input', { type: 'number', min: '0', max: '60', value: '0' });
    const cFee = el('input', { type: 'number', min: '0', value: '500' });

    const hourRows = el('div');
    function addHourRow(weekday, start, end) {
      const wd = el('select', {}, WEEK.map((d, i) => el('option', { value: String(i), text: d, selected: i === weekday })));
      const s = el('input', { type: 'time', value: start || '09:00' });
      const e2 = el('input', { type: 'time', value: end || '13:00' });
      const row = el('div', { class: 'rx' }, [
        el('div', { class: 'grid-2' }, [field('Day', wd), field('From', s)]),
        el('div', { class: 'grid-2' }, [field('To', e2),
          el('div', { class: 'field' }, [el('label', { text: ' ' }), el('button', { class: 'btn btn-quiet', type: 'button', text: 'Remove block', onclick: () => row.remove() })])]),
      ]);
      row._read = () => ({ weekday: Number(wd.value), start: s.value, end: e2.value });
      hourRows.appendChild(row);
    }
    [1, 2, 3, 4, 5].forEach((d) => addHourRow(d, '09:00', '13:00'));

    const createForm = el('form', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', { text: 'Add a doctor' })]),
      el('div', { class: 'grid-2' }, [field('Full name', cName), field('Email', cEmail)]),
      el('div', { class: 'grid-2' }, [field('Temporary password', cPass, 'At least 10 characters.'), field('Specialisation', cSpec)]),
      el('div', { class: 'grid-2' }, [field('Qualification', cQual), field('Room', cRoom)]),
      el('div', { class: 'grid-2' }, [field('Slot length (min)', cSlot), field('Buffer between slots (min)', cBuffer)]),
      field('Consultation fee', cFee),
      el('div', { class: 'card-head' }, [
        el('h3', { text: 'Working hours' }),
        el('button', { class: 'btn btn-quiet btn-sm', type: 'button', text: 'Add block', onclick: () => addHourRow(1) }),
      ]),
      hourRows,
    ]);
    const createBtn = el('button', { class: 'btn', type: 'submit', text: 'Create doctor' });
    createForm.appendChild(el('div', { class: 'btn-row', style: 'margin-top:14px' }, [createBtn]));
    createForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      createBtn.disabled = true;
      try {
        await api.post('/api/admin/doctors', {
          name: cName.value, email: cEmail.value, password: cPass.value,
          specialisation: cSpec.value, qualification: cQual.value || undefined,
          room: cRoom.value || undefined, slotMinutes: Number(cSlot.value),
          bufferMinutes: Number(cBuffer.value || 0), consultFee: Number(cFee.value || 0),
          hours: Array.from(hourRows.children).map((r) => r._read()),
        });
        toast('Doctor added.', 'ok');
        router();
      } catch (err) { toast(err.message, 'error'); createBtn.disabled = false; }
    });

    /* --- doctor list with leave --- */
    const list = el('div', { class: 'stack' });
    data.doctors.forEach((d) => {
      const leaveDate = el('input', { type: 'date', value: localDateString(new Date()) });
      const leaveReason = el('input', { type: 'text', maxlength: 200, placeholder: 'Conference, personal, sick…' });
      const preview = el('div');

      const card = el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [
          el('div', {}, [
            el('div', { class: 'eyebrow', text: d.specialisation }),
            el('h3', { text: d.full_name }),
          ]),
          el('span', { class: `tag ${d.accepting && d.is_active ? 'tag-low' : 'tag-med'}`, text: d.accepting && d.is_active ? 'accepting' : 'closed' }),
          el('span', { class: 'tag', text: `${d.slot_minutes} min` }),
        ]),
        el('p', { class: 'hint', text: d.hours.length ? d.hours.map((h) => `${WEEK[h.weekday]} ${h.start}–${h.end}`).join(' · ') : 'No working hours set — this doctor shows no slots.' }),
        d.upcomingLeave.length
          ? el('p', { class: 'hint', text: `Leave: ${d.upcomingLeave.map((l) => `${l.date} (${l.label})`).join(', ')}` })
          : null,
        el('div', { class: 'grid-2' }, [field('Leave date', leaveDate), field('Reason', leaveReason)]),
        preview,
      ]);

      const previewBtn = el('button', {
        class: 'btn btn-quiet btn-sm', type: 'button', text: 'Check impact',
        onclick: async () => {
          clear(preview).appendChild(loading('Checking bookings'));
          try {
            const res = await api.post(`/api/admin/doctors/${d.id}/leave/preview`, { date: leaveDate.value });
            clear(preview);
            if (!res.affectedCount) {
              preview.appendChild(el('div', { class: 'notice', text: 'No bookings on that date. Marking leave affects nobody.' }));
            } else {
              preview.appendChild(el('div', { class: 'notice notice-warn' }, [
                el('strong', { text: `${res.affectedCount} patient(s) will be cancelled and emailed. ` }),
                res.affected.map((x) => `${x.patientName} (${x.label})`).join('; '),
              ]));
              if (res.alternatives.length) {
                preview.appendChild(el('p', { class: 'hint', text: `They will be offered: ${res.alternatives.map(fmtDateTime).join(', ')}` }));
              }
            }
          } catch (err) { clear(preview).appendChild(el('div', { class: 'notice notice-alert', text: err.message })); }
        },
      });

      const applyBtn = el('button', {
        class: 'btn btn-sm', type: 'button', text: 'Mark on leave',
        onclick: async () => {
          try {
            const send = (confirmAffected) => api.post(`/api/admin/doctors/${d.id}/leave`, {
              date: leaveDate.value, reason: leaveReason.value || undefined, confirmAffected,
            });
            let res;
            try {
              res = await send(false);
            } catch (err) {
              if (err.status === 409 && err.details && err.details.affectedCount) {
                if (!confirmAction(`${err.details.affectedCount} booked appointment(s) will be cancelled and those patients emailed. Continue?`)) return;
                res = await send(true);
              } else { throw err; }
            }
            toast(res.cancelled ? `Leave saved. ${res.cancelled} appointment(s) cancelled and patients notified.` : 'Leave saved.', 'ok');
            router();
          } catch (err) { toast(err.message, 'error'); }
        },
      });

      card.appendChild(el('div', { class: 'btn-row' }, [previewBtn, applyBtn,
        el('button', {
          class: 'btn btn-quiet btn-sm', type: 'button', text: d.accepting ? 'Stop new bookings' : 'Resume bookings',
          onclick: async () => {
            try {
              await api.patch(`/api/admin/doctors/${d.id}`, { accepting: !d.accepting });
              toast('Updated.', 'ok');
              router();
            } catch (err) { toast(err.message, 'error'); }
          },
        }),
        el('a', { class: 'btn btn-quiet btn-sm', href: `#/today?date=${localDateString(new Date())}&doctorId=${d.id}`, text: 'View board' }),
      ]));

      list.appendChild(card);
    });

    wrap.appendChild(el('div', { class: 'split' }, [list, createForm]));
    return wrap;
  }

  async function viewReliability() {
    const data = await api.get('/api/admin/reliability');
    const wrap = el('div', { class: 'stack' });
    wrap.appendChild(el('div', {}, [
      el('div', { class: 'eyebrow', text: 'Operations' }),
      el('h1', { text: 'Delivery ledger' }),
      el('p', { class: 'hint', text: 'Every email and calendar event is a queued job. Nothing is sent inside a database transaction, so a provider outage delays delivery but never loses a booking.' }),
    ]));

    wrap.appendChild(el('div', { class: 'card' }, [
      el('h3', { text: 'Integrations' }),
      el('table', { class: 'data' }, [el('tbody', {}, [
        el('tr', {}, [el('th', { text: 'Email' }), el('td', { class: 'mono', text: data.integrations.email })]),
        el('tr', {}, [el('th', { text: 'Calendar' }), el('td', { class: 'mono', text: data.integrations.googleCalendar })]),
        el('tr', {}, [el('th', { text: 'Model' }), el('td', { class: 'mono', text: data.integrations.llm })]),
      ])]),
    ]));

    const counts = [];
    ['email', 'calendar'].forEach((ch) => {
      Object.keys(data.outbox[ch] || {}).forEach((status) => {
        counts.push([`${ch} ${status}`, data.outbox[ch][status]]);
      });
    });
    if (counts.length) {
      wrap.appendChild(el('div', { class: 'stats' }, counts.map(([label, n]) => el('div', { class: 'stat' }, [
        el('b', { text: String(n) }), el('span', { text: label }),
      ]))));
    }

    const rows = data.recent.map((j) => el('tr', {}, [
      el('td', { class: 'mono', text: String(j.id) }),
      el('td', { text: j.event_type }),
      el('td', {}, [el('span', { class: `tag ${j.status === 'sent' ? 'tag-low' : j.status === 'dead' ? 'tag-high' : j.status === 'pending' ? 'tag-med' : ''}`, text: j.status })]),
      el('td', { class: 'mono', text: String(j.attempts) }),
      el('td', { class: 'mono', text: j.last_error || '' }),
      el('td', {}, j.status === 'dead' ? [el('button', {
        class: 'btn btn-quiet btn-sm', type: 'button', text: 'Retry',
        onclick: async () => {
          try { await api.post(`/api/admin/outbox/${j.id}/retry`); toast('Requeued.', 'ok'); router(); }
          catch (err) { toast(err.message, 'error'); }
        },
      })] : []),
    ]));

    wrap.appendChild(el('div', { class: 'card' }, [
      el('h3', { text: 'Recent jobs' }),
      el('div', { class: 'scroller' }, [
        el('table', { class: 'data' }, [
          el('thead', {}, [el('tr', {}, ['Id', 'Event', 'Status', 'Tries', 'Last error', ''].map((h) => el('th', { text: h })))]),
          el('tbody', {}, rows.length ? rows : [el('tr', {}, [el('td', { colspan: '6', text: 'Nothing queued yet.' })])]),
        ]),
      ]),
    ]));

    wrap.appendChild(el('div', { class: 'card' }, [
      el('h3', { text: 'AI summaries' }),
      el('div', { class: 'scroller' }, [
        el('table', { class: 'data' }, [
          el('thead', {}, [el('tr', {}, ['Kind', 'Status', 'Count'].map((h) => el('th', { text: h })))]),
          el('tbody', {}, data.summaries.length
            ? data.summaries.map((s) => el('tr', {}, [
              el('td', { text: s.kind }),
              el('td', {}, [el('span', { class: `tag ${s.status === 'ok' ? 'tag-low' : s.status === 'failed' ? 'tag-high' : 'tag-med'}`, text: s.status })]),
              el('td', { class: 'mono', text: String(s.n) }),
            ]))
            : [el('tr', {}, [el('td', { colspan: '3', text: 'None generated yet.' })])]),
        ]),
      ]),
      el('p', { class: 'hint', text: 'A "fallback" row means the model failed or returned an unexpected shape and the deterministic summary was used instead. The booking itself was never at risk.' }),
    ]));

    return wrap;
  }

  /* ------------------------------- settings ------------------------------- */

  async function viewSettings() {
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    const cal = await api.get('/api/calendar/status');
    const wrap = el('div', { class: 'stack' });

    wrap.appendChild(el('div', {}, [
      el('div', { class: 'eyebrow', text: 'Account' }),
      el('h1', { text: 'Settings' }),
    ]));

    if (params.get('calendar') === 'connected') toast('Google Calendar connected. Your upcoming appointments are syncing now.', 'ok');
    if (params.get('calendar') === 'expired') toast('That calendar link expired. Try connecting again.', 'error');
    if (params.get('calendar') === 'denied') toast('Google Calendar access was declined.', 'error');

    const calCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('h3', { text: 'Google Calendar' }),
        el('span', { class: `tag ${cal.connected ? 'tag-low' : ''}`, text: cal.connected ? 'connected' : 'not connected' }),
      ]),
    ]);
    if (!cal.configured) {
      calCard.appendChild(el('p', { class: 'hint', text: 'Google Calendar is not configured on this server. Appointments still come with a downloadable .ics file that works in any calendar app.' }));
    } else if (cal.connected) {
      calCard.appendChild(el('p', { text: `Linked to ${cal.accountEmail || 'your Google account'}. Appointments are created, moved and removed automatically.` }));
      calCard.appendChild(el('div', { class: 'btn-row' }, [el('button', {
        class: 'btn btn-danger btn-sm', type: 'button', text: 'Disconnect',
        onclick: async () => {
          await api.post('/api/calendar/google/disconnect');
          toast('Disconnected. Existing events stay in your calendar.', 'ok');
          router();
        },
      })]));
    } else {
      calCard.appendChild(el('p', { text: 'Link your calendar and every appointment appears there automatically, and disappears if you cancel.' }));
      calCard.appendChild(el('div', { class: 'btn-row' }, [el('button', {
        class: 'btn', type: 'button', text: 'Connect Google Calendar',
        onclick: async () => {
          try {
            const res = await api.get('/api/calendar/google/connect');
            location.href = res.url;
          } catch (err) { toast(err.message, 'error'); }
        },
      })]));
    }
    wrap.appendChild(calCard);

    const cur = el('input', { type: 'password', autocomplete: 'current-password', required: true });
    const nxt = el('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
    const pwForm = el('form', { class: 'card' }, [
      el('h3', { text: 'Change password' }),
      field('Current password', cur),
      field('New password', nxt, 'At least 10 characters. Changing it signs you out everywhere.'),
    ]);
    const pwBtn = el('button', { class: 'btn', type: 'submit', text: 'Change password' });
    pwForm.appendChild(el('div', { class: 'btn-row' }, [pwBtn]));
    pwForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      pwBtn.disabled = true;
      try {
        await api.post('/api/auth/password', { currentPassword: cur.value, newPassword: nxt.value });
        toast('Password changed. Sign in again.', 'ok');
        state.user = null;
        location.hash = '#/';
        renderChrome();
        router();
      } catch (err) { toast(err.message, 'error'); pwBtn.disabled = false; }
    });
    wrap.appendChild(pwForm);

    if (state.clinic) {
      wrap.appendChild(el('div', { class: 'card' }, [
        el('h3', { text: 'Clinic' }),
        el('table', { class: 'data' }, [el('tbody', {}, [
          el('tr', {}, [el('th', { text: 'Name' }), el('td', { text: state.clinic.name })]),
          el('tr', {}, [el('th', { text: 'Times shown in' }), el('td', { class: 'mono', text: state.clinic.timezone })]),
          el('tr', {}, [el('th', { text: 'Slot hold' }), el('td', { class: 'mono', text: `${state.clinic.holdSeconds}s` })]),
          el('tr', {}, [el('th', { text: 'Minimum notice' }), el('td', { class: 'mono', text: `${state.clinic.minLeadMinutes} min` })]),
          el('tr', {}, [el('th', { text: 'Booking horizon' }), el('td', { class: 'mono', text: `${state.clinic.maxAdvanceDays} days` })]),
        ])]),
      ]));
    }

    return wrap;
  }

  /* -------------------------------- router -------------------------------- */

  function defaultRoute() {
    if (!state.user) return '#/';
    if (state.user.role === 'doctor') return '#/today';
    if (state.user.role === 'admin') return '#/admin';
    return '#/thread';
  }

  const ROUTES = [
    [/^#?\/?$/, () => (state.user ? { redirect: defaultRoute() } : viewLanding())],
    [/^#\/book/, viewBook, ['patient']],
    [/^#\/intake\/([\w-]+)/, viewIntake, ['patient']],
    [/^#\/thread/, viewThread, ['patient']],
    [/^#\/medicines/, viewMedicines, ['patient']],
    [/^#\/appointment\/([\w-]+)/, viewAppointment],
    [/^#\/reschedule\/([\w-]+)/, viewReschedule],
    [/^#\/today/, viewToday, ['doctor', 'admin']],
    [/^#\/visit\/([\w-]+)/, viewVisit, ['doctor', 'admin']],
    [/^#\/admin/, viewAdmin, ['admin']],
    [/^#\/reliability/, viewReliability, ['admin']],
    [/^#\/settings/, viewSettings],
  ];

  let renderToken = 0;

  async function router() {
    const token = ++renderToken;
    const hash = location.hash.split('?')[0] || '#/';
    renderChrome();

    const match = ROUTES.find(([re]) => re.test(hash));
    if (!match) {
      clear(main).appendChild(ui.empty('Nothing here',
        'That address does not match a page.',
        el('a', { class: 'btn', href: defaultRoute(), text: 'Go back' })));
      return;
    }

    const [re, view, roles] = match;
    if (roles && (!state.user || !roles.includes(state.user.role))) {
      if (!state.user) { clear(main).appendChild(viewLanding()); return; }
      clear(main).appendChild(ui.empty('Not your area',
        `This page is for ${roles.join(' and ')} accounts.`,
        el('a', { class: 'btn', href: defaultRoute(), text: 'Back to your pages' })));
      return;
    }

    clear(main).appendChild(loading('Loading'));
    try {
      const params = (re.exec(hash) || []).slice(1).map(decodeURIComponent);
      const node = await view.apply(null, params);
      if (token !== renderToken) return; // a newer navigation won
      if (node && node.redirect) { location.hash = node.redirect; return; }
      clear(main).appendChild(node);
      main.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    } catch (err) {
      if (token !== renderToken) return;
      if (err.status === 401) {
        state.user = null;
        renderChrome();
        clear(main).appendChild(viewLanding());
        toast('Your session ended. Sign in again.', 'error');
        return;
      }
      clear(main).appendChild(ui.empty('That did not load',
        err.message,
        el('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => router() })));
    }
  }

  async function refreshSession() {
    try {
      const s = await api.session();
      state.user = s.user;
      state.clinic = s.clinic || null;
      state.integrations = s.integrations || null;
      if (s.clinic) setTimezone(s.clinic.timezone);
    } catch (_) {
      state.user = null;
    }
  }

  window.addEventListener('hashchange', router);

  (async function boot() {
    await refreshSession();
    loadHold();
    renderHold();
    if (state.user && (!location.hash || location.hash === '#/' || location.hash === '#')) {
      location.hash = defaultRoute();
    }
    renderChrome();
    router();
  })();
})();

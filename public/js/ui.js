/* DOM helpers.
   Everything user-supplied goes in through textContent. There is no innerHTML
   path in this app at all, so a patient who types <img onerror=...> into their
   symptom notes gets an inert string on the doctor's screen. */
(function (global) {
  'use strict';

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach((key) => {
        const value = props[key];
        if (value === null || value === undefined || value === false) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'html') throw new Error('innerHTML is not allowed');
        else if (key.startsWith('on') && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (key === 'dataset') {
          Object.keys(value).forEach((d) => { node.dataset[d] = value[d]; });
        } else if (value === true) node.setAttribute(key, '');
        else node.setAttribute(key, value);
      });
    }
    (Array.isArray(children) ? children : children ? [children] : [])
      .filter((c) => c !== null && c !== undefined && c !== false)
      .forEach((c) => node.appendChild(typeof c === 'string' || typeof c === 'number'
        ? document.createTextNode(String(c)) : c));
    return node;
  }

  const clear = (node) => { while (node.firstChild) node.removeChild(node.firstChild); return node; };

  function toast(message, kind) {
    const box = document.getElementById('toasts');
    const node = el('div', { class: `toast${kind ? ` toast-${kind}` : ''}`, text: message });
    box.appendChild(node);
    setTimeout(() => { node.style.opacity = '0'; node.style.transition = 'opacity .3s'; }, kind === 'error' ? 6000 : 3600);
    setTimeout(() => node.remove(), kind === 'error' ? 6400 : 4000);
  }

  const WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  /* All display formatting uses the clinic timezone reported by the server, so
     a patient travelling abroad still sees clinic-local appointment times. */
  let TZ = 'Asia/Kolkata';
  const setTimezone = (tz) => { if (tz) TZ = tz; };

  function fmt(iso, options) {
    if (!iso) return '';
    return new Intl.DateTimeFormat('en-GB', Object.assign({ timeZone: TZ }, options)).format(new Date(iso));
  }
  const fmtDateTime = (iso) => fmt(iso, { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  const fmtTime = (iso) => fmt(iso, { hour: '2-digit', minute: '2-digit', hour12: false });
  const fmtDate = (iso) => fmt(iso, { weekday: 'short', day: '2-digit', month: 'short' });

  function relative(iso) {
    const diff = new Date(iso).getTime() - Date.now();
    const mins = Math.round(diff / 60000);
    const abs = Math.abs(mins);
    if (abs < 1) return 'now';
    if (abs < 60) return mins > 0 ? `in ${abs} min` : `${abs} min ago`;
    if (abs < 1440) return mins > 0 ? `in ${Math.round(abs / 60)} h` : `${Math.round(abs / 60)} h ago`;
    const days = Math.round(abs / 1440);
    return mins > 0 ? `in ${days} day${days > 1 ? 's' : ''}` : `${days} day${days > 1 ? 's' : ''} ago`;
  }

  function localDateString(date) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(date);
    const get = (t) => parts.find((p) => p.type === t).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  }

  function addDays(dateStr, n) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    const pad = (x) => String(x).padStart(2, '0');
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }

  const urgencyClass = (u) => (u === 'High' ? 'tag-high' : u === 'Medium' ? 'tag-med' : u === 'Low' ? 'tag-low' : '');

  function field(labelText, control, hint) {
    const id = control.id || `f${Math.random().toString(36).slice(2, 8)}`;
    control.id = id;
    return el('div', { class: 'field' }, [
      el('label', { for: id, text: labelText }),
      control,
      hint ? el('div', { class: 'hint', text: hint }) : null,
    ]);
  }

  const loading = (what) => el('div', { class: 'loading', text: what || 'Loading' });

  function empty(title, body, action) {
    return el('div', { class: 'empty' }, [
      el('h3', { text: title }),
      body ? el('p', { text: body }) : null,
      action || null,
    ]);
  }

  function confirmAction(message) {
    return global.confirm(message);
  }

  global.ui = {
    el, clear, toast, fmtDateTime, fmtTime, fmtDate, relative, localDateString,
    addDays, urgencyClass, field, loading, empty, confirmAction, setTimezone,
    WEEK, MONTH,
  };
})(window);

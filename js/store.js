/* =====================================================================
   store.js — অ্যাপের ডেটা লেয়ার
   ---------------------------------------------------------------------
   এখন সব ডেটা ব্রাউজারের localStorage-এ থাকে।
   ডাটাবেস (Supabase / Firebase / নিজের API) কানেক্ট করতে চাইলে
   শুধু এই ফাইলের ফাংশনগুলোর ভেতরটা বদলালেই হবে। app.js শুধু
   window.Store-এর এই ফাংশনগুলো ব্যবহার করে:

     Store.init()                 -> Promise<state>
     Store.get()                  -> state (সিঙ্ক)
     Store.subscribe(fn)          -> unsubscribe()
     Store.addEntry(data)         -> Promise<entry>
     Store.updateEntry(id, data)  -> Promise<entry>
     Store.deleteEntry(id)        -> Promise<void>
     Store.addService(data)       -> Promise<service>
     Store.updateService(id, d)   -> Promise<service>
     Store.addClient(data)        -> Promise<client>
     Store.setProfile(data)       -> Promise<void>
     Store.clearDemo()            -> Promise<void>
     Store.resetAll()             -> Promise<void>
     Store.exportJSON()           -> string

   ডেটার গঠন (টেবিল বানানোর সময় এটাই ফলো করবেন):

   entries  { id, type: 'income'|'expense', amount (USD, number),
              date 'YYYY-MM-DD',
              svc       (income: কোন সার্ভিসের পেমেন্ট — services.id),
              client    (income: clients.id, ঐচ্ছিক),
              cat       (expense: expenseCats.id),
              forSvc    (expense: কোন সার্ভিসের জন্য খরচ — services.id, ঐচ্ছিক),
              note, createdAt (ms), demo (bool) }
   services { id, name, color, active }
   clients  { id, name, color, demo }
   expenseCats { id, name, color, isAd }
   profile  { name }
   ===================================================================== */
(function () {
  'use strict';

  var KEY = 'hisab.v1';
  var CLOUD_KEY = 'hisab.gsheet.v1';
  var DEFAULT_CLOUD_URL = 'https://script.google.com/macros/s/AKfycbzHVl3Tdh-zFlqmvyQZ6ClX4t74yaitv39MjF11ieU-LNSiewAq6BwOvWxhI8neV_uMmQ/exec';
  var DEFAULT_CLOUD_SECRET = 'hisab123';
  var listeners = new Set();
  var syncListeners = new Set();
  var state = null;
  var cloud = loadCloud();
  var syncStatus = {
    state: cloud.url ? (cloud.pendingPush ? 'offline' : 'idle') : 'disconnected',
    message: '',
    lastSync: cloud.lastSync || 0
  };
  var pushTimer = null;
  var isPushing = false;
  var needAnotherPush = false;

  var uid = function () {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  };
  var pad = function (n) { return String(n).padStart(2, '0'); };
  var iso = function (d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };

  var EXPENSE_CATS = [
    { id: 'fb', name: 'Facebook Ads', color: '#4C8DFF', isAd: true },
    { id: 'google', name: 'Google Ads', color: '#FFC83D', isAd: true },
    { id: 'tiktok', name: 'TikTok Ads', color: '#FF5FA2', isAd: true },
    { id: 'tools', name: 'টুলস / সফটওয়্যার', color: '#9B8CFF', isAd: false },
    { id: 'other', name: 'অন্যান্য খরচ', color: '#5B6262', isAd: false }
  ];

  var SERVICE_COLORS = ['#FFE14A', '#2BE8B5', '#2AA8FF', '#FF8A4C', '#FF7EB6', '#9B8CFF'];
  var CLIENT_COLORS = ['#FFB86B', '#7FD4FF', '#B6A6FF', '#7CF0C0', '#FF9DB5', '#FFE07A', '#9EE37D'];

  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* private mode etc. */ }
    return null;
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
  }
  function loadCloud() {
    var def = {
      url: DEFAULT_CLOUD_URL,
      secret: DEFAULT_CLOUD_SECRET,
      lastSync: 0,
      pendingPush: false,
      hasSyncedOnce: false,
      deletedIds: []
    };
    try {
      var raw = localStorage.getItem(CLOUD_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed.disconnected) return Object.assign({}, def, { url: '', disconnected: true });
        var merged = Object.assign({}, def, parsed);
        // Auto-migrate empty or legacy broken Apps Script URL to the verified default
        if (!merged.url || merged.url.indexOf('AKfycbysRtOYS') >= 0) {
          merged.url = DEFAULT_CLOUD_URL;
          merged.secret = DEFAULT_CLOUD_SECRET;
        }
        if (!Array.isArray(merged.deletedIds)) merged.deletedIds = [];
        return merged;
      }
    } catch (e) { /* ignore */ }
    return def;
  }
  function saveCloud() {
    try { localStorage.setItem(CLOUD_KEY, JSON.stringify(cloud)); } catch (e) { /* ignore */ }
  }
  function emitSync(st, msg) {
    syncStatus = { state: st, message: msg || '', lastSync: cloud.lastSync || 0 };
    syncListeners.forEach(function (fn) { try { fn(syncStatus); } catch (e) { console.error(e); } });
  }
  function emit() { listeners.forEach(function (fn) { try { fn(state); } catch (e) { console.error(e); } }); }

  function mergeById(remoteArr, localArr, deletedSet) {
    var map = Object.create(null);
    var order = [];
    (remoteArr || []).forEach(function (item) {
      if (!item || !item.id) return;
      if (deletedSet && deletedSet.has(item.id)) return;
      map[item.id] = item;
      order.push(item.id);
    });
    (localArr || []).forEach(function (item) {
      if (!item || !item.id) return;
      if (deletedSet && deletedSet.has(item.id)) return;
      if (!map[item.id]) {
        map[item.id] = item;
        order.push(item.id);
      } else if (cloud.pendingPush) {
        // Local has unsynced edits: keep local version
        map[item.id] = Object.assign({}, map[item.id], item);
      }
    });
    return order.map(function (id) { return map[id]; });
  }

  function pushToCloud() {
    if (!cloud.url) return Promise.resolve({ skipped: true });
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      cloud.pendingPush = true; saveCloud();
      emitSync('offline', 'অফলাইন — ইন্টারনেট এলে অটো সিঙ্ক হবে');
      return Promise.resolve({ offline: true });
    }
    // Safety guard: never overwrite Google Sheet before completing at least one pull/merge
    if (!cloud.hasSyncedOnce) {
      cloud.pendingPush = true; saveCloud();
      return pullFromCloud();
    }
    if (isPushing) {
      needAnotherPush = true;
      return Promise.resolve({ queued: true });
    }
    isPushing = true;
    emitSync('syncing', 'গুগল শিটে সেভ হচ্ছে…');
    return fetch(cloud.url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'sync_all', secret: cloud.secret || '', state: state })
    })
      .then(function (res) { return res.json(); })
      .then(function (json) {
        isPushing = false;
        if (!json || !json.ok) {
          var errMsg = (json && json.error) || 'গুগল শিট সিঙ্ক ব্যর্থ হয়েছে';
          cloud.pendingPush = true; saveCloud();
          emitSync('error', errMsg);
          return Promise.reject(new Error(errMsg));
        }
        cloud.pendingPush = false;
        cloud.deletedIds = [];
        cloud.lastSync = Date.now();
        saveCloud();
        emitSync('synced', 'গুগল শিটে সেভড');
        if (needAnotherPush) {
          needAnotherPush = false;
          return pushToCloud();
        }
        return json;
      })
      .catch(function (err) {
        isPushing = false;
        cloud.pendingPush = true; saveCloud();
        emitSync('error', err && err.message ? err.message : 'নেটওয়ার্ক সমস্যা');
        return Promise.reject(err);
      });
  }

  function schedulePush() {
    if (!cloud.url) return;
    cloud.pendingPush = true;
    saveCloud();
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () { pushToCloud().catch(function () { /* handled via emitSync */ }); }, 600);
  }

  function pullFromCloud(opts) {
    var forceRemote = opts && opts.forceRemote;
    if (!cloud.url) return Promise.resolve({ skipped: true });
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      emitSync('offline', 'অফলাইন মোডে চলছে');
      return Promise.resolve({ offline: true });
    }
    emitSync('syncing', 'গুগল শিট থেকে লোড হচ্ছে…');
    var sep = cloud.url.indexOf('?') >= 0 ? '&' : '?';
    var url = cloud.url + sep + 'secret=' + encodeURIComponent(cloud.secret || '') + '&t=' + Date.now();
    return fetch(url, { method: 'GET', redirect: 'follow' })
      .then(function (res) { return res.json(); })
      .then(function (json) {
        if (!json || !json.ok) {
          var errMsg = (json && json.error) || 'গুগল শিট থেকে ডেটা আনা যায়নি';
          emitSync('error', errMsg);
          return Promise.reject(new Error(errMsg));
        }
        var remote = json.data;
        cloud.hasSyncedOnce = true;

        if (remote && remote.empty) {
          saveCloud();
          if (state && state.entries && state.entries.length > 0) {
            return pushToCloud();
          }
          cloud.lastSync = Date.now();
          saveCloud();
          emitSync('synced', 'গুগল শিটের সাথে সিঙ্কড');
          return state;
        }

        if (remote && Array.isArray(remote.entries)) {
          var delSet = forceRemote ? new Set() : new Set(cloud.deletedIds || []);
          var mergedEntries = forceRemote
            ? remote.entries
            : mergeById(remote.entries, state.entries, delSet);
          var mergedServices = (Array.isArray(remote.services) && remote.services.length)
            ? (forceRemote ? remote.services : mergeById(remote.services, state.services, null))
            : state.services;
          var mergedClients = forceRemote
            ? (remote.clients || [])
            : mergeById(remote.clients || [], state.clients || [], null);

          var remoteCount = remote.entries.length;
          var hadLocalAdditions = !forceRemote && (mergedEntries.length !== remoteCount || cloud.pendingPush || (cloud.deletedIds && cloud.deletedIds.length > 0));

          state = {
            version: remote.version || 1,
            demo: false,
            profile: Object.assign({}, state.profile || {}, remote.profile || {}),
            settings: Object.assign({ currency: 'BDT', lang: 'bn' }, state.settings || {}, remote.settings || {}),
            services: mergedServices,
            clients: mergedClients,
            expenseCats: (state.expenseCats && state.expenseCats.length >= EXPENSE_CATS.length) ? state.expenseCats : EXPENSE_CATS,
            recurring: state.recurring || [],
            entries: mergedEntries
          };
          var cleaned = stripDemo(state);
          save();
          emit();

          if (hadLocalAdditions || cleaned) {
            saveCloud();
            return pushToCloud().then(function () { return state; });
          }
        }
        cloud.pendingPush = false;
        cloud.deletedIds = [];
        cloud.lastSync = Date.now();
        saveCloud();
        emitSync('synced', 'গুগল শিটের সাথে সিঙ্কড');
        return state;
      })
      .catch(function (err) {
        emitSync('error', err && err.message ? err.message : 'কানেকশন ব্যর্থ');
        return Promise.reject(err);
      });
  }

  function commit() {
    save();
    emit();
    schedulePush();
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('online', function () {
      if (cloud.url) {
        pullFromCloud().catch(function () { /* handled */ });
      }
    });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && cloud.url) {
        if (Date.now() - (cloud.lastSync || 0) > 30000) {
          pullFromCloud().catch(function () { /* handled */ });
        }
      }
    });
  }

  /* ---------- নতুন শুরু করার জন্য পরিষ্কার ডিফল্ট স্টেট (কোনো ডেমো ডেটা নেই) ---------- */
  function seed() {
    return {
      version: 1,
      demo: false,
      profile: { name: '' },
      settings: { currency: 'BDT', lang: 'bn' },
      services: [
        { id: 's_video', name: 'ভিডিও এডিটিং', color: SERVICE_COLORS[0], active: true },
        { id: 's_web', name: 'ওয়েবসাইট তৈরি', color: SERVICE_COLORS[1], active: true },
        { id: 's_design', name: 'গ্রাফিক ডিজাইন', color: SERVICE_COLORS[2], active: true }
      ],
      clients: [],
      expenseCats: EXPENSE_CATS,
      entries: []
    };
  }

  function stripDemo(st) {
    if (!st) return false;
    var hadDemo = !!st.demo ||
      (Array.isArray(st.entries) && st.entries.some(function (e) { return e.demo; })) ||
      (Array.isArray(st.clients) && st.clients.some(function (c) { return c.demo; }));
    if (!hadDemo) return false;
    st.entries = (st.entries || []).filter(function (e) { return !e.demo; });
    var used = new Set(st.entries.map(function (e) { return e.client; }));
    st.clients = (st.clients || []).filter(function (c) { return !c.demo || used.has(c.id); });
    st.demo = false;
    return true;
  }

  function pickEntryFields(d) {
    var income = d.type === 'income';
    return {
      type: income ? 'income' : 'expense',
      amount: Math.round(Number(d.amount) * 100) / 100,
      date: String(d.date || iso(new Date())),
      svc: income ? (d.svc || null) : null,
      client: income ? (d.client || null) : null,
      cat: income ? null : (d.cat || 'other'),
      forSvc: income ? null : (d.forSvc || null),
      status: (income && d.status === 'due') ? 'due' : 'paid',
      note: String(d.note || '')
    };
  }

  window.Store = {
    SERVICE_COLORS: SERVICE_COLORS,
    CLIENT_COLORS: CLIENT_COLORS,

    init: function () {
      state = load();
      if (!state || !state.entries) { state = seed(); save(); }
      if (stripDemo(state)) { save(); }
      if (!state.expenseCats) state.expenseCats = EXPENSE_CATS;
      if (!state.recurring) state.recurring = [];
      if (!state.profile) state.profile = { name: '' };
      if (!state.settings) state.settings = { currency: 'BDT', lang: 'bn' };
      if (!state.settings.lang) state.settings.lang = 'bn';
      if (cloud.url) {
        setTimeout(function () { pullFromCloud().catch(function () { /* handled via syncStatus */ }); }, 150);
      }
      return Promise.resolve(state);
    },

    getCloudConfig: function () {
      return Object.assign({}, cloud);
    },

    setCloudConfig: function (cfg) {
      cloud.url = String((cfg && cfg.url) || '').trim();
      cloud.secret = String((cfg && cfg.secret) != null ? cfg.secret : '').trim();
      cloud.pendingPush = false;
      cloud.disconnected = !cloud.url;
      saveCloud();
      if (!cloud.url) {
        emitSync('disconnected', '');
        return Promise.resolve({ disconnected: true });
      }
      return pullFromCloud();
    },

    disconnectCloud: function () {
      clearTimeout(pushTimer);
      cloud = { url: '', secret: DEFAULT_CLOUD_SECRET, lastSync: 0, pendingPush: false, disconnected: true };
      saveCloud();
      emitSync('disconnected', '');
      return Promise.resolve();
    },

    syncNow: function (opts) {
      if (!cloud.url) return Promise.reject(new Error('গুগল শিট কানেক্ট করা নেই'));
      return pullFromCloud(opts);
    },

    getSyncStatus: function () { return syncStatus; },

    onSyncStatus: function (fn) {
      syncListeners.add(fn);
      return function () { syncListeners.delete(fn); };
    },

    get: function () { return state; },

    subscribe: function (fn) { listeners.add(fn); return function () { listeners.delete(fn); }; },

    addEntry: function (data) {
      var e = pickEntryFields(data);
      e.id = uid(); e.createdAt = Date.now(); e.demo = false;
      state.entries.push(e);
      commit();
      return Promise.resolve(e);
    },

    updateEntry: function (id, data) {
      var e = state.entries.find(function (x) { return x.id === id; });
      if (!e) return Promise.reject(new Error('not found'));
      Object.assign(e, pickEntryFields(data));
      commit();
      return Promise.resolve(e);
    },

    deleteEntry: function (id) {
      state.entries = state.entries.filter(function (x) { return x.id !== id; });
      if (!Array.isArray(cloud.deletedIds)) cloud.deletedIds = [];
      if (cloud.deletedIds.indexOf(id) < 0) cloud.deletedIds.push(id);
      saveCloud();
      commit();
      return Promise.resolve();
    },

    addService: function (data) {
      var s = { id: 's_' + uid(), name: String(data.name).trim(), color: data.color || SERVICE_COLORS[state.services.length % SERVICE_COLORS.length], active: true };
      state.services.push(s);
      commit();
      return Promise.resolve(s);
    },

    updateService: function (id, patch) {
      var s = state.services.find(function (x) { return x.id === id; });
      if (!s) return Promise.reject(new Error('not found'));
      Object.assign(s, patch);
      commit();
      return Promise.resolve(s);
    },

    addClient: function (data) {
      var c = {
        id: 'c_' + uid(),
        name: String(data.name).trim(),
        color: data.color || CLIENT_COLORS[state.clients.length % CLIENT_COLORS.length],
        phone: String(data.phone || '').trim(),
        demo: false
      };
      state.clients.push(c);
      commit();
      return Promise.resolve(c);
    },

    updateClient: function (id, patch) {
      var c = state.clients.find(function (x) { return x.id === id; });
      if (!c) return Promise.reject(new Error('not found'));
      Object.assign(c, patch);
      commit();
      return Promise.resolve(c);
    },

    addExpenseCat: function (data) {
      var k = {
        id: 'cat_' + uid(),
        name: String(data.name || '').trim(),
        color: data.color || SERVICE_COLORS[state.expenseCats.length % SERVICE_COLORS.length],
        isAd: !!data.isAd
      };
      state.expenseCats.push(k);
      commit();
      return Promise.resolve(k);
    },

    addRecurring: function (data) {
      if (!state.recurring) state.recurring = [];
      var item = {
        id: 'rec_' + uid(),
        title: String(data.title || '').trim(),
        type: data.type === 'income' ? 'income' : 'expense',
        amount: Math.round(Number(data.amount) * 100) / 100,
        svc: data.svc || null,
        cat: data.cat || 'tools',
        lastPostedMonth: ''
      };
      state.recurring.push(item);
      commit();
      return Promise.resolve(item);
    },

    deleteRecurring: function (id) {
      state.recurring = (state.recurring || []).filter(function (x) { return x.id !== id; });
      commit();
      return Promise.resolve();
    },

    postRecurringForMonth: function (ymKey, dateStr) {
      var due = (state.recurring || []).filter(function (r) { return r.lastPostedMonth !== ymKey; });
      if (!due.length) return Promise.resolve(0);
      due.forEach(function (r) {
        var e = pickEntryFields({
          type: r.type,
          amount: r.amount,
          date: dateStr || iso(new Date()),
          svc: r.type === 'income' ? r.svc : null,
          cat: r.type === 'expense' ? (r.cat || 'tools') : null,
          note: r.title + ' (Auto)'
        });
        e.id = uid(); e.createdAt = Date.now(); e.demo = false;
        state.entries.push(e);
        r.lastPostedMonth = ymKey;
      });
      commit();
      return Promise.resolve(due.length);
    },

    setProfile: function (patch) {
      Object.assign(state.profile, patch);
      commit();
      return Promise.resolve();
    },

    setSettings: function (patch) {
      if (!state.settings) state.settings = { currency: 'BDT' };
      Object.assign(state.settings, patch);
      commit();
      return Promise.resolve(state.settings);
    },

    clearDemo: function () {
      state.entries = state.entries.filter(function (e) { return !e.demo; });
      var used = new Set(state.entries.map(function (e) { return e.client; }));
      state.clients = state.clients.filter(function (c) { return !c.demo || used.has(c.id); });
      state.demo = false;
      commit();
      return Promise.resolve();
    },

    resetAll: function () {
      state = {
        version: 1, demo: false, profile: { name: state.profile.name || '' },
        settings: { currency: (state.settings && state.settings.currency) || 'BDT' },
        services: state.services.map(function (s) { return Object.assign({}, s); }),
        clients: [], expenseCats: EXPENSE_CATS, entries: []
      };
      commit();
      return Promise.resolve();
    },

    exportJSON: function () { return JSON.stringify(state, null, 2); },

    importJSON: function (jsonStr) {
      try {
        var parsed = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
        if (!parsed || !Array.isArray(parsed.entries) || !Array.isArray(parsed.services)) {
          return Promise.reject(new Error('ভুল ফরম্যাট! সঠিক হিসাব খাতার ব্যাকআপ ফাইল দিন।'));
        }
        state = {
          version: parsed.version || 1,
          demo: !!parsed.demo,
          profile: parsed.profile || { name: '' },
          settings: parsed.settings || { currency: 'BDT' },
          services: parsed.services || [],
          clients: parsed.clients || [],
          expenseCats: parsed.expenseCats || EXPENSE_CATS,
          entries: parsed.entries || []
        };
        commit();
        return Promise.resolve(state);
      } catch (err) {
        return Promise.reject(err);
      }
    },

    exportCSV: function () {
      var header = ['তারিখ', 'ধরন', 'পরিমাণ', 'সার্ভিস/ক্যাটাগরি', 'ক্লায়েন্ট', 'নোট'];
      var rows = state.entries.slice().sort(function (a, b) { return b.date.localeCompare(a.date); }).map(function (e) {
        var typeStr = e.type === 'income' ? 'আয়' : 'খরচ';
        var catStr = '';
        if (e.type === 'income') {
          var s = state.services.find(function (x) { return x.id === e.svc; });
          catStr = s ? s.name : '—';
        } else {
          var k = state.expenseCats.find(function (x) { return x.id === e.cat; });
          catStr = k ? k.name : 'অন্যান্য';
        }
        var cli = e.client ? (state.clients.find(function (x) { return x.id === e.client; }) || {}).name || '' : '';
        var clean = function (str) { return '"' + String(str || '').replace(/"/g, '""') + '"'; };
        return [e.date, typeStr, e.amount, clean(catStr), clean(cli), clean(e.note)].join(',');
      });
      return '\uFEFF' + [header.join(',')].concat(rows).join('\r\n');
    }
  };
})();

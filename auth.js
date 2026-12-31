/* =====================================================================
   Serafine Social · inicio de sesión (Google o teléfono) y conexión con Supabase
   Expone window.SERAFINE_RT.use('db' | 'user' | 'assets') con la misma interfaz
   que usa la app, así el resto del código no cambia.
   ===================================================================== */
(() => {
  const CFG = window.SERAFINE_CONFIG || {};
  const configured = CFG.supabaseUrl && CFG.supabaseAnonKey && !/TU-PROYECTO|TU_ANON_KEY/.test(CFG.supabaseUrl + CFG.supabaseAnonKey);
  if (!configured || !window.supabase || !window.supabase.createClient) {
    console.warn('Serafine: falta configurar Supabase en config.js; se abre la demostración.');
    return; // sin configuración, la app funciona en modo demostración
  }
  const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, {auth:{flowType:'pkce', persistSession:true, autoRefreshToken:true, detectSessionInUrl:true}});
  const BUCKET = 'media', TABLE = 'docs';
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let session = null, isAdmin = false, ready, resolveReady;
  const NATIVE = window.SERAFINE_NATIVE || null;               // definido por native.js dentro de la app de iPhone/Android
  const NATIVE_REDIRECT = (CFG.nativeScheme || 'com.serafine.social') + '://login-callback';
  const SHOW_APPLE = CFG.enableApple !== false;
  ready = new Promise(r => resolveReady = r);

  /* ---------- URLs de archivos y textos de cuenta ---------- */
  window.SERAFINE_BLOB = id => {
    const owner = String(id).split('_')[0];
    return sb.storage.from(BUCKET).getPublicUrl(owner + '/' + id).data.publicUrl;
  };
  /* al cerrar sesión, este dispositivo deja de recibir los avisos de esa cuenta */
  const dropPush = async () => { try { const tk = localStorage.getItem('serafine-push-token'); if (tk) await sb.from('push_tokens').delete().eq('token', tk); localStorage.removeItem('serafine-push'); localStorage.removeItem('serafine-push-token'); } catch (e) {} };
  let selfOut = false;   // salida pedida aquí: no es «se cerró en otra pestaña»
  window.SERAFINE_SIGNOUT = async () => { selfOut = true; await dropPush(); try { await sb.auth.signOut({scope:'local'}); } catch (e) {} location.replace(location.pathname); };
  /* eliminar la cuenta: lo exigen la App Store y Google Play */
  window.SERAFINE_DELETE = async () => {
    const id = uid(); if (!id) return;
    for (let i = 0; i < 50; i++) {
      const {data} = await sb.storage.from(BUCKET).list(id, {limit:100});
      if (!data || !data.length) break;
      await sb.storage.from(BUCKET).remove(data.map(f => id + '/' + f.name));
      if (data.length < 100) break;
    }
    const {error} = await sb.rpc('delete_my_account');
    if (error) throw error;
    selfOut = true; try { await sb.auth.signOut({scope:'local'}); } catch (e) {}
    location.replace(location.pathname);
  };

  /* ---------- base de datos: documentos JSON por ruta, en tiempo real ---------- */
  const parentOf = p => p.split('/').slice(0, -1).join('/');
  const meta = {fromCache:false, hasPendingWrites:false};
  const docSnap = (path, data) => ({id:path.split('/').pop(), exists:data !== undefined && data !== null, data:() => data ?? undefined, metadata:meta});
  const err = (e, fallback) => { const m = (e && (e.message || e.code)) || ''; const code = /usuario (reservado|ocupado|no válido)|docs_profile_h_uq|duplicate key/i.test(m) ? 'handle' : /demasiado grande/i.test(m) ? 'quota_exceeded' : /vas muy rápido/i.test(m) ? 'rate' : /priv no válido|campo reservado|cambiar la ruta/i.test(m) ? 'bad_data' : /row-level security|permission|42501/i.test(m) ? 'invalid_argument' : /quota|too large|payload|docs_data_check|check constraint|23514/i.test(m) ? 'quota_exceeded' : fallback || 'unavailable'; return {code, message:m}; };
  /* lectura por páginas: sin límite de 1.000 filas */
  async function fetchAll(build){
    const out = [], PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const {data, error} = await build().order('path').range(from, from + PAGE - 1);
      if (error) throw err(error);
      out.push(...(data || [])); if (!data || data.length < PAGE) break;
    }
    return out;
  }
  const maxTs = (rows, cur) => rows.reduce((m, r) => r.updated_at && r.updated_at > m ? r.updated_at : m, cur || '');
  let chanN = 0; const fulls = new Set();
  /* la app lo llama cuando cambia lo que puedes ver: vuelve a pedir todo a esas colecciones */
  window.SERAFINE_REFRESH = cols => { fulls.forEach(f => { if (!cols || cols.includes(f.cpath)) f.run(); }); };
  function docRef(path){
    return {id:path.split('/').pop(), path,
      async get(){ const {data, error} = await sb.from(TABLE).select('data').eq('path', path).maybeSingle(); if (error) throw err(error); return docSnap(path, data ? data.data : undefined); },
      async set(body){ const {error} = await sb.from(TABLE).upsert({path, parent:parentOf(path), data:body, updated_at:new Date().toISOString()}); if (error) throw err(error, 'invalid_argument'); },
      async update(body){ const cur = await this.get(); if (!cur.exists) throw {code:'invalid_argument', message:'no existe'}; await this.set({...cur.data(), ...body}); },
      async delete(){ const {error} = await sb.from(TABLE).delete().eq('path', path); if (error) throw err(error, 'invalid_argument'); },
      async acquire(){ return {acquired:true}; },
      onSnapshot(next, onErr){
        let alive = true;
        const load = () => this.get().then(s => alive && next(s), e => alive && onErr && onErr(e));
        load();
        const ch = sb.channel('d' + (++chanN)).on('postgres_changes', {event:'*', schema:'public', table:TABLE, filter:'path=eq.' + path}, load).subscribe();
        return () => { alive = false; sb.removeChannel(ch); };
      },
      collection: c => colRef(path + '/' + c)};
  }
  function colRef(cpath){
    const q = {path:cpath,
      doc: id => docRef(cpath + '/' + (id || (Date.now().toString(36) + Math.random().toString(36).slice(2, 10)))),
      async add(body){ const r = q.doc(); await r.set(body); return r; },
      async get(){ const data = await fetchAll(() => sb.from(TABLE).select('path,data').eq('parent', cpath));
        const docs = data.map(r => docSnap(r.path, r.data)); return {docs, size:docs.length, empty:!docs.length, docChanges:() => [], metadata:meta}; },
      where(){ return q; }, orderBy(){ return q; }, limit(){ return q; },
      onSnapshot(next, onErr){
        let alive = true, since = '', lastFull = Date.now(); const rows = new Map();
        const emit = () => { if (!alive) return; const docs = [...rows.entries()].sort().map(([p, d]) => docSnap(p, d)); next({docs, size:docs.length, empty:!docs.length, docChanges:() => [], metadata:meta}); };
        const full = () => fetchAll(() => sb.from(TABLE).select('path,data,updated_at').eq('parent', cpath)).then(data => { rows.clear(); data.forEach(r => rows.set(r.path, r.data)); since = maxTs(data, since); lastFull = Date.now(); emit(); });
        // solo lo que cambió desde la última vez (la hora la pone el servidor)
        const delta = () => !since ? full() : fetchAll(() => sb.from(TABLE).select('path,data,updated_at').eq('parent', cpath).gt('updated_at', since))
          .then(data => { if (!data.length) return; data.forEach(r => rows.set(r.path, r.data)); since = maxTs(data, since); emit(); });
        const reg = {cpath, run:() => full().catch(() => {})}; fulls.add(reg);
        full().catch(e => alive && onErr && onErr(e));
        const ch = sb.channel('c' + (++chanN))
          .on('postgres_changes', {event:'INSERT', schema:'public', table:TABLE, filter:'parent=eq.' + cpath}, pl => { rows.set(pl.new.path, pl.new.data); since = maxTs([pl.new], since); emit(); })
          .on('postgres_changes', {event:'UPDATE', schema:'public', table:TABLE, filter:'parent=eq.' + cpath}, pl => { rows.set(pl.new.path, pl.new.data); since = maxTs([pl.new], since); emit(); })
          .on('postgres_changes', {event:'DELETE', schema:'public', table:TABLE}, pl => { const p = pl.old && pl.old.path; if (p && rows.delete(p)) emit(); })
          .subscribe();
        // respaldo por si el tiempo real se corta: cada 30 s pide solo los cambios; cada 10 min, todo (para notar borrados).
        // Con la pestaña oculta no se pide nada; al volver se actualiza al momento.
        const tick = () => { if (document.visibilityState !== 'visible') return; (Date.now() - lastFull > 600000 ? full() : delta()).catch(() => {}); };
        const iv = setInterval(tick, 30000);
        const onVis = () => { if (document.visibilityState === 'visible') tick(); };
        document.addEventListener('visibilitychange', onVis);
        return () => { alive = false; fulls.delete(reg); clearInterval(iv); document.removeEventListener('visibilitychange', onVis); sb.removeChannel(ch); };
      }};
    return q;
  }
  const db = {doc:docRef, collection:colRef};

  /* ---------- usuario ---------- */
  const uid = () => session && session.user ? session.user.id : null;
  const user = {
    id: async () => uid(),
    me: async () => { const u = session && session.user, md = (u && u.user_metadata) || {};
      return {id:uid(), name:md.full_name || md.name || '', avatarUrl:'', color:'#e0487a', email:null, isOwner:isAdmin, canEdit:isAdmin}; },
    isOwner: async () => isAdmin, canEdit: async () => isAdmin, can: async n => n === 'data.write' ? true : isAdmin,
    profiles: async ids => Object.fromEntries([].concat(ids).map(i => [i, {id:i, name:'', avatarUrl:'', color:'#e0487a', email:null, isMe:i === uid(), guest:false}])),
    search: async () => [], name: async () => '', avatarUrl: async () => null, email: async () => null
  };

  /* ---------- archivos ---------- */
  const assets = {
    async upload(blob){
      if (blob.size > 20 * 1048576) throw {code:'too_large', message:'max 20 MB'};
      const type = blob.type || 'application/octet-stream';
      if (!/^(image\/(jpeg|png|webp|gif)|video\/(mp4|webm)|audio\/(mpeg|mp4|x-m4a|aac|ogg|wav|webm))$/.test(type)) throw {code:'unsupported_type', message:type};
      const id = uid() + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      const {error} = await sb.storage.from(BUCKET).upload(uid() + '/' + id, blob, {contentType:type, cacheControl:'31536000', upsert:false});
      if (error) throw {code:/quota|exceeded/i.test(error.message || '') ? 'quota_or_state' : 'upstream_error', message:error.message};
      return {id, url:window.SERAFINE_BLOB(id), sizeBytes:blob.size, contentType:type};
    },
    async list(){ return {assets:[], usage:{files:0, bytes:0, maxFiles:0, maxBytes:0}}; },
    async delete(id){ const {error} = await sb.storage.from(BUCKET).remove([String(id).split('_')[0] + '/' + id]); return {deleted:!error}; }
  };

  window.SERAFINE_RT = {use: async name => { await ready; return ({db, user, assets})[name] || null; }};

  /* ---------- directos: avisos en tiempo real (la imagen va directa entre navegadores) ---------- */
  const ROOM_CLOSING = {};
  async function closeRoomCh(c){ let st; try { st = await sb.removeChannel(c); } catch (e) {} if (st !== 'ok') { try { c.teardown(); } catch (e) {} }
    try { sb.realtime.channels = sb.realtime.channels.filter(x => x !== c); } catch (e) {} }
  /* mejores amigos: claves secretas de mi lista (las calcula el servidor) */
  window.SERAFINE_STAFF = {async banLive(host){ const {error} = await sb.rpc('ban_live', {host}); return !error; }};
  window.SERAFINE_CF = {async keys(uids){ if (!uids.length) return []; const {data, error} = await sb.rpc('cf_keys', {viewers:uids}); if (error) throw error; return data || []; }};
  window.SERAFINE_LIVEAPI = {
    me: () => uid(),
    /* sala común: quién está en directo ahora */
    lobby(onList){
      const ch = sb.channel('serafine-directos', {config:{presence:{key: uid() || 'anon-' + Math.random().toString(36).slice(2)}}});
      const sync = () => { const list = []; Object.values(ch.presenceState()).forEach(arr => arr.forEach(p => { if (p && p.live && p.uid) list.push(p); })); onList(list); };
      ch.on('presence', {event:'sync'}, sync).subscribe();
      return {announce: info => ch.track(info || {live:false}), close: () => sb.removeChannel(ch)};
    },
    /* sala de un directo: señales para conectar la imagen, chat y corazones */
    /* La librería reutiliza un canal con el mismo nombre: si alguien sale y vuelve a entrar al mismo directo,
       primero se cierra del todo el canal anterior y luego se abre uno nuevo (si no, se quedaba «conectando» para siempre). */
    /* Sala de un directo.
       Modo seguro (si la base de datos tiene las reglas de directos): dos canales privados,
         dirh:<host> → solo quien emite puede escribir (nadie puede hacerse pasar por ella)
         dirv:<host> → quienes miran le escriben a quien emite
       Si esas reglas aún no existen, se usa el canal público de siempre (modo «pub»).
       onMsg(payload, src) → src = 'h' (seguro, de quien emite), 'v' (de alguien que mira) o 'pub' */
    room(hostId, onMsg, opt){
      const amHost = !!(opt && opt.host), r = {mode:null};
      const open = (topic, priv, src) => {
        let ch = null, dead = false, okf, st0 = null; const joined = new Promise(res => okf = res);
        const ready = (async () => {
          await ROOM_CLOSING[topic];
          const old = sb.getChannels().find(c => c.topic === 'realtime:' + topic); if (old) await closeRoomCh(old);
          if (dead) return;
          ch = sb.channel(topic, {config:{private:priv, broadcast:{self:false}}});
          ch.on('broadcast', {event:'m'}, ({payload}) => { if (payload && payload.from !== uid() && !dead) onMsg(payload, src); })
            .subscribe(st => { if (st === 'SUBSCRIBED') { st0 = 'ok'; okf('ok'); } else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') { if (!st0) okf('err'); } });
        })();
        return {joined, send: async m => { await ready; if (!ch) return; if (await joined !== 'ok') return; return ch.send({type:'broadcast', event:'m', payload:{...m, from:uid()}}); },
          close: () => { dead = true; const p = ROOM_CLOSING[topic] = ready.then(() => ch && closeRoomCh(ch)).catch(() => {}).then(() => { if (ROOM_CLOSING[topic] === p) delete ROOM_CLOSING[topic]; }); return p; }};
      };
      const settle = (async () => {
        const h = open('dirh:' + hostId, true, 'h'), v = open('dirv:' + hostId, true, 'v');
        const res = await Promise.race([Promise.all([h.joined, v.joined]), new Promise(res => setTimeout(() => res(['err']), 7000))]);
        if (res.every(x => x === 'ok')) { r.mode = 'priv'; r.out = amHost ? h : v; r.parts = [h, v]; return; }
        h.close(); v.close();
        const p = open('serafine-directo-' + hostId, false, 'pub'); r.mode = 'pub'; r.out = p; r.parts = [p];
      })();
      return {
        get mode(){ return r.mode; },
        ready: settle,
        send: async m => { await settle; return r.out && r.out.send(m); },
        close: async () => { await settle; return Promise.all((r.parts || []).map(x => x.close())); }
      };
    },
    /* chat del directo guardado en la base de datos (lchat/<host>/<autor>): la identidad de quien escribe la garantiza el servidor */
    chat(hostId, onMsgs){
      const parent = 'lchat/' + hostId, seen = {};
      const emit = rows => { const out = []; rows.forEach(r => { const author = r.path.split('/')[2]; Object.entries((r.data && r.data.items) || {}).forEach(([k, x]) => {
        const key = author + ':' + k; if (seen[key] || !x || Date.now() - (+x.ts || 0) > 4 * 3600 * 1000) return; seen[key] = 1; out.push({from:author, k, text:String(x.t || '').slice(0, 200), ts:+x.ts || 0}); }); });
        out.sort((a, b) => a.ts - b.ts); if (out.length) onMsgs(out); };
      sb.from(TABLE).select('path,data').eq('parent', parent).then(({data}) => emit(data || []), () => {});
      const ch = sb.channel('lc' + (++chanN)).on('postgres_changes', {event:'*', schema:'public', table:TABLE, filter:'parent=eq.' + parent}, pl => { if (pl.new && pl.new.path) emit([pl.new]); }).subscribe();
      let mine = null;
      return {
        async send(text){
          const me = uid(); if (!me) return false; const path = parent + '/' + me;
          if (!mine) { const {data} = await sb.from(TABLE).select('data').eq('path', path).maybeSingle(); mine = (data && data.data) || {items:{}}; }
          const items = Object.entries(mine.items || {}).filter(([, x]) => x && Date.now() - x.ts < 4 * 3600 * 1000).sort((a, b) => a[1].ts - b[1].ts).slice(-19);
          const k = Date.now().toString(36) + Math.random().toString(36).slice(2, 5); items.push([k, {t:String(text).slice(0, 200), ts:Date.now()}]);
          mine = {items:Object.fromEntries(items)}; seen[me + ':' + k] = 1;
          const {error} = await sb.from(TABLE).upsert({path, parent, data:mine, updated_at:new Date().toISOString()}); return !error;
        },
        close(){ try { sb.removeChannel(ch); } catch (e) {} }
      };
    }
  };

  /* ---------- mensajes privados: dms/<idA>_<idB>/m/<autor>, solo los leen esas dos personas ---------- */
  window.SERAFINE_DM = {
    rows: {},
    listen(cb){
      const rows = this.rows, emit = () => cb({...rows});
      let since = '';
      const load = () => fetchAll(() => { let q = sb.from(TABLE).select('path,data,updated_at').like('path', 'dms/%'); return since ? q.gt('updated_at', since) : q; })
        .then(data => { if (!data.length && since) return; data.forEach(r => rows[r.path] = r.data); since = maxTs(data, since); emit(); }, () => {});
      load();
      sb.channel('dms-' + (++chanN)).on('postgres_changes', {event:'*', schema:'public', table:TABLE}, pl => {
        const row = pl.new && pl.new.path ? pl.new : null, old = pl.old && pl.old.path;
        if (row && row.path.startsWith('dms/')) { rows[row.path] = row.data; emit(); }
        else if (!row && old && old.startsWith('dms/') && rows[old]) { delete rows[old]; emit(); }
      }).subscribe();
      setInterval(() => { if (document.visibilityState === 'visible') load(); }, 30000);
    },
    /* cambia solo MI documento de la conversación: dms/<conv>/m/<yo> */
    /* cambia solo MI documento; si aún no se había cargado, primero se lee del servidor (así no se pierden mensajes anteriores)
       y los envíos a una misma conversación van en fila */
    async mut(other, fn){
      const me = uid(); if (!me || !other || other === me) throw new Error('destino no válido');
      const conv = [me, other].sort().join('_'), path = 'dms/' + conv + '/m/' + me;
      this._q = this._q || {};
      const job = (this._q[path] || Promise.resolve()).catch(() => {}).then(async () => {
        const {data:fresh, error:e0} = await sb.from(TABLE).select('data').eq('path', path).maybeSingle(); if (e0) throw e0;
        const cur = (fresh && fresh.data) || {items:{}};
        const data = fn({items:{...(cur.items || {})}, rx:{...(cur.rx || {})}, seen:+cur.seen || 0});
        const keep = Object.entries(data.items).sort((x, y) => x[1].ts - y[1].ts).slice(-300);
        data.items = Object.fromEntries(keep);
        const rxk = Object.keys(data.rx); if (rxk.length > 400) rxk.slice(0, rxk.length - 400).forEach(k => delete data.rx[k]);
        this.rows[path] = data;
        const {error} = await sb.from(TABLE).upsert({path, parent:'dms/' + conv + '/m', data, updated_at:new Date().toISOString()});
        if (error) throw error;
      });
      this._q[path] = job; return job;
    },
    send(other, msg, key){
      const m = typeof msg === 'string' ? {t:msg} : (msg || {}), x = {ts:Date.now()};
      if (m.t) x.t = String(m.t).slice(0, 1000);
      if (m.a) x.a = String(m.a).slice(0, 80);
      if (m.v) { x.v = String(m.v).slice(0, 80); x.d = Math.min(600, Math.max(0, +m.d || 0)); }
      if (m.r && m.r.k) x.r = {w:String(m.r.w || '').slice(0, 40), k:String(m.r.k).slice(0, 40), t:String(m.r.t || '').slice(0, 80)};
      if (!x.t && !x.a && !x.v) return Promise.reject(new Error('vacío'));
      const k = /^[0-9a-z]{4,20}$/.test(key || '') ? key : Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      return this.mut(other, d => { d.items[k] = x; return d; });
    },
    del(other, k){ return this.mut(other, d => { delete d.items[k]; return d; }); },
    react(other, key, emoji){ return this.mut(other, d => { if (emoji) d.rx[key] = String(emoji).slice(0, 8); else delete d.rx[key]; return d; }); },
    seen(other, ts){ return this.mut(other, d => { d.seen = Math.max(+d.seen || 0, +ts || Date.now()); return d; }); },
    /* «escribiendo…»: aviso efímero por Realtime, no se guarda nada */
    onTyping(cb){ const me = uid(); if (!me || this._tch) return; this._tch = sb.channel('typ-' + me).on('broadcast', {event:'t'}, pl => cb(pl && pl.payload && pl.payload.f)).subscribe(); },
    typing(other){ const me = uid(), now = Date.now(); if (!me || !other || (this._tt && now - this._tt < 2500)) return; this._tt = now;
      const oc = this._oc || (this._oc = {}); let ch = oc[other];
      if (!ch) { ch = oc[other] = sb.channel('typ-' + other); ch.subscribe(); }
      try { ch.send({type:'broadcast', event:'t', payload:{f:me}}); } catch (e) {} }
  };


  /* ---------- notificaciones push ----------
     App de iPhone/Android: plugin @capacitor/push-notifications (FCM en Android, APNs en iPhone).
     Navegador: Web Push con la clave pública VAPID de config.js.
     El envío lo hace la función de Supabase «notificar»; aquí solo se registra el dispositivo
     y se avisa de cada evento (tipo + destinatario), nunca con texto libre. */
  const CAP = window.Capacitor, IS_NATIVE = !!(CAP && CAP.isNativePlatform && CAP.isNativePlatform());
  const PN = IS_NATIVE && CAP.registerPlugin ? CAP.registerPlugin('PushNotifications') : null;
  const NATIVE_PUSH = !!PN;
  const VAPID = CFG.vapidPublicKey || '';
  const WEB_PUSH = !NATIVE_PUSH && !!VAPID && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && location.protocol === 'https:';
  let pushState = (NATIVE_PUSH || WEB_PUSH) ? 'off' : 'unsupported';
  try { if (WEB_PUSH && Notification.permission === 'denied') pushState = 'denied'; } catch (e) {}
  const b64u = s => { const p = '='.repeat((4 - s.length % 4) % 4), b = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, c => c.charCodeAt(0)); };
  async function saveToken(token, platform){
    if (!uid() || !token) return false;
    let {error} = await sb.rpc('claim_push_token', {p_token:token, p_platform:platform});
    if (error) ({error} = await sb.from('push_tokens').upsert({token, user_id:uid(), platform, updated_at:new Date().toISOString()}));
    if (error) { console.warn('push token', error); return false; }
    try { localStorage.setItem('serafine-push', '1'); localStorage.setItem('serafine-push-token', token); } catch (e) {}
    return true;
  }
  let pnWait = null, pnReady = false;
  async function enableNative(){
    let perm = await PN.checkPermissions();
    if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') perm = await PN.requestPermissions();
    if (perm.receive !== 'granted') return (pushState = 'denied');
    const plat = CAP.getPlatform() === 'ios' ? 'ios' : 'android';
    if (plat === 'android' && PN.createChannel) { try { await PN.createChannel({id:'default', name:'Serafine', description:'Avisos de Serafine', importance:4, visibility:1}); } catch (e) {} }
    if (!pnReady) { pnReady = true;
      await PN.addListener('registration', t => saveToken(t.value, plat).then(ok => pnWait && pnWait(ok ? 'on' : 'off')));
      await PN.addListener('registrationError', () => pnWait && pnWait('off'));
      await PN.addListener('pushNotificationActionPerformed', a => { const d = (a && a.notification && a.notification.data) || {}; if (d.hash) location.hash = d.hash; }); }
    const got = new Promise(res => { pnWait = res; setTimeout(() => res('off'), 15000); });
    await PN.register();
    return (pushState = await got);
  }
  async function enableWeb(){
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return (pushState = perm === 'denied' ? 'denied' : 'off');
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({userVisibleOnly:true, applicationServerKey:b64u(VAPID)});
    return (pushState = (await saveToken(JSON.stringify(sub), 'web')) ? 'on' : 'off');
  }
  window.SERAFINE_PUSH = {
    state: () => pushState,
    async enable(){ try { return NATIVE_PUSH ? await enableNative() : WEB_PUSH ? await enableWeb() : 'unsupported'; } catch (e) { console.warn('push', e); return (pushState = 'off'); } },
    send(to, kind, ref){
      if (!uid() || !to || to === uid()) return;
      sb.functions.invoke('notificar', {body:{to, kind, ref:ref || null}}).catch(() => {});
    }
  };
  // si ya se activaron antes en este dispositivo, se renueva el registro en silencio
  async function resumePush(){
    try {
      if (localStorage.getItem('serafine-push') !== '1') return;
      if (NATIVE_PUSH) { const perm = await PN.checkPermissions(); if (perm.receive === 'granted') await enableNative(); }
      else if (WEB_PUSH && Notification.permission === 'granted') await enableWeb();
    } catch (e) {}
  }

  /* ---------- pantalla de inicio de sesión ---------- */
  const COUNTRIES = CFG.phoneCountries || [['México','+52'],['Estados Unidos','+1'],['España','+34'],['Argentina','+54'],['Colombia','+57'],['Chile','+56'],['Perú','+51'],['Venezuela','+58'],['Ecuador','+593'],['Guatemala','+502'],['República Dominicana','+1'],['Uruguay','+598']];
  let phone = '';
  const box = document.createElement('div');
  box.id = 'login'; box.className = 'gate'; box.style.zIndex = 90; box.hidden = true;
  document.body.appendChild(box);
  const brand = `<div class="brand"><svg><use href="#logo"/></svg><span><b>Serafine</b><small>social</small></span></div>`;
  // Solo se muestran los métodos de acceso que están activados en Supabase → Authentication → Sign In / Providers
  let PROV = null;
  const provReady = fetch(CFG.supabaseUrl + '/auth/v1/settings', {headers:{apikey:CFG.supabaseAnonKey}})
    .then(r => r.ok ? r.json() : null).then(j => { const x = (j && j.external) || {}; PROV = {apple:!!x.apple && SHOW_APPLE, google:!!x.google, phone:!!x.phone, email:x.email !== false, auto:!!(j && j.mailer_autoconfirm)}; })
    .catch(() => { PROV = {apple:SHOW_APPLE, google:true, phone:true, email:true, auto:false}; });
  let email = '';
  const HOME = location.origin + location.pathname;
  let recovering = /[?&]reset=1/.test(location.search), lastMail = '';
  const linkErr = (() => { const q = new URLSearchParams(location.search + '&' + location.hash.replace(/^#/, '')); const c = q.get('error_code') || q.get('error'); if (!c) return '';
    recovering = false; try { history.replaceState(null, '', location.pathname); } catch (e) {}
    return /expired/i.test(c + (q.get('error_description') || '')) ? 'Ese enlace ya venció. Pide uno nuevo y ábrelo en este mismo navegador.' : 'Ese enlace no es válido. Pide uno nuevo y ábrelo en este mismo navegador.'; })();
  let cur = '';
  function view(step, msg){
    box.hidden = false; cur = step;
    if (step === 'start' && !PROV) { cur = 'prov'; box.innerHTML = `<div class="card">${brand}<p class="lead">Un momento…</p></div>`; provReady.then(() => { if (!box.hidden && cur === 'prov') view('start', msg); }); return; }
    const other = (PROV.apple ? '<button class="btn block" data-l="apple" style="margin-bottom:10px;background:#000;color:#fff">Continuar con Apple</button>' : '')
      + (PROV.google ? '<button class="btn block line" data-l="google" style="margin-bottom:10px">Continuar con Google</button>' : '')
      + (PROV.phone ? '<button class="btn block line" data-l="phone">Continuar con tu teléfono</button>' : '');
    const legal = `<p class="note" style="text-align:center;margin:16px 0 0">Al continuar aceptas los términos de uso y la política de privacidad de Serafine.</p><div class="credit"><div class="maker" aria-label="Creado por OPALO. INC"><small>Creado por</small><span class="opal">OPALO<b>.</b> INC</span></div></div>`;
    const err = msg ? `<p class="err">${esc(msg)}</p>` : '';
    const mail = `<label class="field"><span>Correo electrónico</span><input name="email" type="email" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" required value="${esc(email)}" placeholder="tu@correo.com"></label>`;
    if (step === 'start' && PROV.email) step = 'login';
    if (step === 'login') box.innerHTML = `<div class="card">${brand}<p class="lead">Comparte tu mundo con estilo. Entra con tu correo.</p>
      <form data-l="emailin">${mail}<label class="field"><span>Contraseña</span><input name="pw" type="password" autocomplete="current-password" required minlength="6"></label>${err}
        <button class="btn block">Entrar</button></form>
      <button class="link" data-l="forgot" style="width:100%;margin-top:8px">¿Olvidaste tu contraseña?</button>
      <div class="or"><span>¿Aún no tienes cuenta?</span></div>
      <button class="btn block line" data-l="signup" style="margin-bottom:10px">Crear cuenta con tu correo</button>${other}${legal}</div>`;
    if (step === 'signup') box.innerHTML = `<div class="card">${brand}<p class="lead">Crea tu cuenta de Serafine. Solo necesitas tu correo.</p>
      <form data-l="emailup">${mail}<label class="field"><span>Contraseña</span><input name="pw" type="password" autocomplete="new-password" required minlength="8" placeholder="Mínimo 8 caracteres"></label>
        <label class="field"><span>Repite la contraseña</span><input name="pw2" type="password" autocomplete="new-password" required minlength="8"></label>${err}
        <button class="btn block">Crear cuenta</button></form>
      <button class="link" data-l="back" style="width:100%;margin-top:8px">Ya tengo cuenta: entrar</button>${legal}</div>`;
    if (step === 'forgot') box.innerHTML = `<div class="card">${brand}<p class="lead">Escribe tu correo y te enviaremos un enlace para crear una contraseña nueva.</p>
      <form data-l="sendreset">${mail}${err}<button class="btn block">Enviar enlace</button></form>
      <button class="link" data-l="back" style="width:100%;margin-top:8px">Volver</button></div>`;
    if (step === 'sent') box.innerHTML = `<div class="card">${brand}<p class="lead">${esc(msg || 'Revisa tu correo.')}</p>
      <p class="note" style="text-align:center">Si no lo ves en unos minutos, mira en la carpeta de spam o promociones.</p>
      <button class="btn block line" data-l="resend-mail" style="margin-top:10px">Reenviar el correo</button>
      <button class="link" data-l="back" style="width:100%;margin-top:8px">Volver a entrar</button></div>`;
    if (step === 'newpass') box.innerHTML = `<div class="card">${brand}<p class="lead">Escribe tu contraseña nueva.</p>
      <form data-l="setpass"><label class="field"><span>Contraseña nueva</span><input name="pw" type="password" autocomplete="new-password" required minlength="8" placeholder="Mínimo 8 caracteres"></label>
        <label class="field"><span>Repítela</span><input name="pw2" type="password" autocomplete="new-password" required minlength="8"></label>${err}
        <button class="btn block">Guardar y entrar</button></form></div>`;
    if (step === 'start') box.innerHTML = `<div class="card">${brand}<p class="lead">Comparte tu mundo con estilo. Entra o crea tu cuenta.</p>
      ${other}
      ${!PROV.apple && !PROV.google && !PROV.phone ? '<p class="note" style="text-align:center">Muy pronto podrás crear tu cuenta. Estamos terminando de abrir Serafine.</p>' : ''}
      ${msg ? `<p class="err" style="margin:14px 0 0">${esc(msg)}</p>` : ''}
      ${legal}</div>`;
    if (step === 'phone') box.innerHTML = `<div class="card">${brand}<p class="lead">Te enviaremos un código por SMS.</p>
      <form data-l="sendcode"><div class="row2" style="grid-template-columns:minmax(0,.9fr) minmax(0,1.4fr)">
        <label class="field"><span>País</span><select name="cc">${COUNTRIES.map(([n, c]) => `<option value="${c}">${esc(n)} (${c})</option>`).join('')}</select></label>
        <label class="field"><span>Número</span><input name="num" type="tel" inputmode="tel" autocomplete="tel-national" required placeholder="55 1234 5678"></label></div>
        ${msg ? `<p class="err">${esc(msg)}</p>` : ''}
        <button class="btn block">Enviar código</button></form>
      <button class="link" data-l="back" style="width:100%;margin-top:8px">Volver</button></div>`;
    if (step === 'code') box.innerHTML = `<div class="card">${brand}<p class="lead">Escribe el código de 6 dígitos que enviamos a ${esc(phone)}.</p>
      <form data-l="verify"><label class="field"><span>Código</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required style="letter-spacing:.4em;font-size:22px;text-align:center"></label>
        ${msg ? `<p class="err">${esc(msg)}</p>` : ''}
        <button class="btn block">Verificar y entrar</button></form>
      <button class="link" data-l="resend" style="width:100%;margin-top:8px">Reenviar código</button>
      <button class="link" data-l="phone" style="width:100%">Cambiar número</button></div>`;
    if (step === 'wait') box.innerHTML = `<div class="card">${brand}<p class="lead">${esc(msg || 'Un momento…')}</p></div>`;
    // Portada con lo que es Serafine junto a la tarjeta de acceso
    if (typeof window.SERAFINE_HERO === 'function' && !box.querySelector('.gwrap')) { const card = box.innerHTML; box.innerHTML = `<div class="gwrap">${window.SERAFINE_HERO()}${card}</div>`; }
    // Mostrar u ocultar la contraseña
    box.querySelectorAll('input[type=password]').forEach(inp => { const w = document.createElement('span'); w.className = 'pwwrap'; inp.parentNode.insertBefore(w, inp); w.appendChild(inp);
      const eye = document.createElement('button'); eye.type = 'button'; eye.className = 'pweye'; eye.setAttribute('aria-label', 'Mostrar contraseña'); eye.setAttribute('aria-pressed', 'false');
      eye.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
      eye.onclick = () => { const show = inp.type === 'password'; inp.type = show ? 'text' : 'password'; eye.setAttribute('aria-pressed', String(show)); eye.setAttribute('aria-label', show ? 'Ocultar contraseña' : 'Mostrar contraseña'); inp.focus(); };
      w.appendChild(eye); });
    const first = box.querySelector('input'); if (first && matchMedia('(hover:hover)').matches) setTimeout(() => first.focus(), 50);
  }
  const friendly = e => { const m = (e && e.message) || '';
    if (/invalid login credentials/i.test(m)) return 'Correo o contraseña incorrectos.';
    if (/not authorized|address not authorized/i.test(m)) return 'Todavía no podemos enviar correos a esa dirección. Estamos activando el envío de correos de Serafine: inténtalo de nuevo más tarde.';
    if (/email not confirmed/i.test(m)) return 'Primero confirma tu correo: abre el enlace que te enviamos.';
    if (/already registered|already been registered|user already exists/i.test(m)) return 'Ese correo ya tiene una cuenta. Entra con tu contraseña.';
    if (/password/i.test(m) && /(at least|short|weak|characters)/i.test(m)) return 'La contraseña es muy corta o fácil de adivinar. Usa al menos 8 caracteres.';
    if (/(invalid|valid).*email|email.*(invalid|format)/i.test(m)) return 'Revisa el correo: no parece válido.';
    if (/signups? not allowed|signup is disabled/i.test(m)) return 'El registro con correo no está abierto todavía.';
    if (/email.*(rate|limit)|rate limit/i.test(m)) return 'Hemos enviado demasiados correos. Espera unos minutos y vuelve a probar.';
    if (/rate|too many|seconds/i.test(m)) return 'Demasiados intentos. Espera un minuto y vuelve a probar.';
    if (/different from the old/i.test(m)) return 'La contraseña nueva tiene que ser distinta de la anterior.';
    if (/reauth/i.test(m)) return 'Por seguridad, vuelve a entrar con tu contraseña y repite el cambio.';
    if (/sending .*email|error sending/i.test(m)) return 'No pudimos enviar el correo ahora mismo. Inténtalo de nuevo en unos minutos.';
    if (/link.*(invalid|expired)|(invalid|expired).*link/i.test(m)) return 'Ese enlace ya venció o no es válido. Pide uno nuevo.';
    if (/invalid|expired|token/i.test(m)) return 'El código no es válido o ya venció.';
    if (/phone/i.test(m) && /provider|disabled|not enabled/i.test(m)) return 'El acceso por teléfono no está activado todavía.';
    if (/provider|not enabled/i.test(m)) return 'Este método de acceso no está activado todavía.';
    return 'No se pudo completar. Revisa tu conexión e inténtalo de nuevo.'; };
  /* Google y Apple: en la web redirige; en la app abre el navegador del sistema y vuelve por enlace profundo */
  async function oauth(provider){
    view('wait', provider === 'apple' ? 'Abriendo Apple…' : 'Abriendo Google…');
    if (NATIVE) {
      const {data, error} = await sb.auth.signInWithOAuth({provider, options:{redirectTo:NATIVE_REDIRECT, skipBrowserRedirect:true}});
      if (error || !data || !data.url) return view('start', friendly(error));
      try { await NATIVE.Browser.open({url:data.url, presentationStyle:'popover'}); } catch (e) { view('start', 'No se pudo abrir el inicio de sesión.'); }
      return;
    }
    const {error} = await sb.auth.signInWithOAuth({provider, options:{redirectTo:location.origin + location.pathname}});
    if (error) view('start', friendly(error));
  }
  if (NATIVE) NATIVE.App.addListener('appUrlOpen', async ev => {
    const url = (ev && ev.url) || ''; if (!url.startsWith(NATIVE_REDIRECT)) return;
    try { await NATIVE.Browser.close(); } catch (e) {}
    const q = new URL(url.replace('#', '?')), code = q.searchParams.get('code'), bad = q.searchParams.get('error_description');
    if (code) { view('wait', 'Entrando…'); const {error} = await sb.auth.exchangeCodeForSession(code); if (error) view('start', friendly(error)); }
    else if (bad) view('start', 'No se completó el inicio de sesión.');
  });
  async function sendCode(){
    view('wait', 'Enviando código…');
    const {error} = await sb.auth.signInWithOtp({phone});
    if (error) view('phone', friendly(error)); else view('code');
  }
  box.addEventListener('click', async e => {
    const b = e.target.closest('[data-l]'); if (!b || b.tagName === 'FORM') return;
    const a = b.dataset.l;
    if (a === 'google' || a === 'apple') oauth(a);
    if (a === 'phone') view('phone');
    if (a === 'back') view(PROV && PROV.email ? 'login' : 'start');
    if (a === 'signup') view('signup');
    if (a === 'forgot') view('forgot');
    if (a === 'resend-mail' && email) { const {error} = lastMail === 'reset' ? await sb.auth.resetPasswordForEmail(email, {redirectTo:HOME + '?reset=1'}) : await sb.auth.resend({type:'signup', email, options:{emailRedirectTo:HOME}}); view('sent', error ? friendly(error) : 'Te enviamos otro correo a ' + email + '.'); }
    if (a === 'resend') sendCode();
  });
  box.addEventListener('submit', async e => {
    e.preventDefault(); const f = e.target;
    if (f.dataset.l === 'sendcode') {
      const digits = f.num.value.replace(/[^0-9]/g, '');
      if (digits.length < 6 || digits.length > 14) return view('phone', 'Revisa el número: parece incompleto.');
      phone = f.cc.value + digits; sendCode();
    }
    const pwOk = () => { if (f.pw.value.length < 8) return 'La contraseña necesita al menos 8 caracteres.'; if (f.pw2 && f.pw.value !== f.pw2.value) return 'Las contraseñas no coinciden.'; return ''; };
    if (f.dataset.l === 'emailin') { email = f.email.value.trim().toLowerCase(); view('wait', 'Entrando…');
      const {error} = await sb.auth.signInWithPassword({email, password:f.pw.value});
      if (error) view('login', friendly(error)); }
    if (f.dataset.l === 'emailup') { email = f.email.value.trim().toLowerCase(); const bad = pwOk(); if (bad) return view('signup', bad);
      const pw = f.pw.value; view('wait', 'Creando tu cuenta…');
      const {data, error} = await sb.auth.signUp({email, password:pw, options:{emailRedirectTo:HOME}});
      if (error) return view('signup', friendly(error));
      if (data && data.user && Array.isArray(data.user.identities) && !data.user.identities.length) return view('login', 'Ese correo ya tiene una cuenta. Entra con tu contraseña.');
      if (!data || !data.session) { lastMail = 'signup'; } if (!data || !data.session) view('sent', 'Te enviamos un correo a ' + email + '. Abre el enlace para activar tu cuenta y vuelve a entrar.'); }
    if (f.dataset.l === 'sendreset') { email = f.email.value.trim().toLowerCase(); view('wait', 'Enviando enlace…');
      const {error} = await sb.auth.resetPasswordForEmail(email, {redirectTo:HOME + '?reset=1'});
      if (error) view('forgot', friendly(error)); else { lastMail = 'reset'; view('sent', 'Si ' + email + ' tiene una cuenta, te llegará un enlace para crear una contraseña nueva.'); } }
    if (f.dataset.l === 'setpass') { const bad = pwOk(); if (bad) return view('newpass', bad); view('wait', 'Guardando…');
      const {error} = await sb.auth.updateUser({password:f.pw.value});
      if (error) return view('newpass', friendly(error));
      recovering = false; history.replaceState(null, '', HOME + location.hash); const {data} = await sb.auth.getSession(); if (data && data.session) onSession(data.session); }
    if (f.dataset.l === 'verify') { view('wait', 'Verificando…');
      const {error} = await sb.auth.verifyOtp({phone, token:f.code.value.trim(), type:'sms'});
      if (error) view('code', friendly(error)); }
  });

  /* ---------- sesión ---------- */
  async function onSession(s){
    if (!s || !s.user || session) return;
    if (recovering) return view('newpass');
    session = s;
    try { const {data} = await sb.rpc('is_admin'); isAdmin = !!data; } catch (e) { isAdmin = false; }
    const ident = (s.user.app_metadata && s.user.app_metadata.provider) || '';
    window.SERAFINE_ACCOUNT = ident === 'google' ? 'tu cuenta de Google' : ident === 'phone' ? 'tu número de teléfono' : s.user.email ? s.user.email : 'tu cuenta';
    window.SERAFINE_PASSWORD = ident === 'email' ? async pw => { const {error} = await sb.auth.updateUser({password:pw}); return error ? friendly(error) : ''; } : null;
    window.SERAFINE_SIGNOUT_ALL = async () => { selfOut = true; await dropPush(); try { await sb.from('push_tokens').delete().eq('user_id', uid()); } catch (e) {} try { await sb.auth.signOut({scope:'global'}); } catch (e) {} location.replace(location.pathname); };
    box.hidden = true; box.innerHTML = '';
    resolveReady();
    resumePush();
  }
  /* Si en otra pestaña se cierra sesión o se entra con otra cuenta, esta pestaña se recarga
     para no seguir mostrando un perfil mientras usa la sesión de otra persona. */
  const switched = (ev, s) => session && (ev === 'SIGNED_OUT' || !s || !s.user || s.user.id !== session.user.id);
  sb.auth.onAuthStateChange((ev, s) => {
    if (ev === 'PASSWORD_RECOVERY') recovering = true;
    if (switched(ev, s)) { session = null; if (!selfOut) { try { sessionStorage.setItem('serafine-switched', '1'); } catch (e) {} } location.replace(location.pathname); return; }
    if (s) onSession(s);
  });
  sb.auth.getSession().then(({data}) => { let sw = ''; try { if (sessionStorage.getItem('serafine-switched')) { sessionStorage.removeItem('serafine-switched'); sw = 'Se cerró la sesión o se entró con otra cuenta en otra pestaña. Entra de nuevo con tu cuenta.'; } } catch (e) {}
    if (data && data.session) onSession(data.session); else if (!cur || cur === 'prov') view('start', sw || linkErr || undefined); });
})();

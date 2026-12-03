// ───────────────────────── Moteur du client ─────────────────────────────

class FFBBError extends Error {
  constructor(message, { status, body, url } = {}) {
    super(message);
    this.name = 'FFBBError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

const pad = (n) => String(n).padStart(2, '0');
const toDateString = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function serialize(value, format) {
  if (value instanceof Date) return format === 'date' ? toDateString(value) : value.toISOString();
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

function appendParam(params, name, value, format) {
  if (value === undefined || value === null || value === '') return;
  if (Array.isArray(value)) value.forEach((v) => appendParam(params, name, v, format));
  else params.append(name, serialize(value, format));
}

class FFBBClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.baseUrl]   URL de base de l'API
   * @param {string} [opts.userName]  identifiant (POST /authentication.ws)
   * @param {string} [opts.password]  mot de passe
   * @param {string} [opts.token]     jeton JWT existant
   * @param {number} [opts.timeoutMs] timeout par requête (défaut 30000)
   * @param {typeof fetch} [opts.fetch] implémentation fetch personnalisée
   */
  constructor(opts = {}) {
    const env = process.env;
    this.baseUrl = (opts.baseUrl || env.FFBB_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.userName = opts.userName || env.FFBB_USER;
    this.password = opts.password || env.FFBB_PASSWORD;
    this.token = opts.token || env.FFBB_TOKEN || null;
    this.timeoutMs = opts.timeoutMs || 30000;
    this._fetch = opts.fetch || globalThis.fetch;
    if (!this._fetch) throw new Error('fetch indisponible : Node.js >= 18 requis.');

    // Namespaces par tag : api.competition.getLive(), api.licence.getSimple(...)
    for (const op of OPERATIONS) {
      const ns = op.tag.charAt(0).toLowerCase() + op.tag.slice(1);
      this[ns] = this[ns] || {};
      const name = op.id.replace(/_\d+$/, '');
      this[ns][name] = (args, options) => this.call(op, args, options);
    }
  }

  /** Authentifie l'utilisateur et mémorise le jeton. */
  async authenticate() {
    if (!this.userName || !this.password) {
      throw new FFBBError('Identifiants manquants : fournir userName/password (ou FFBB_USER/FFBB_PASSWORD) ou un token (FFBB_TOKEN).');
    }
    const url = this.baseUrl + '/authentication.ws';
    const res = await this._send(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ userName: this.userName, password: this.password }),
    });
    const raw = await res.text();
    if (!res.ok) throw new FFBBError(`Authentification refusée (HTTP ${res.status})`, { status: res.status, body: raw, url });

    // Le swagger ne décrit pas la réponse : on accepte plusieurs formes courantes.
    let token = null;
    const fromHeader = res.headers.get('authorization');
    if (fromHeader) token = fromHeader.replace(/^Bearer\s+/i, '');
    if (!token) {
      try {
        const json = JSON.parse(raw);
        if (typeof json === 'string') token = json;
        else token = json.token || json.accessToken || json.access_token || json.jwt || json.id_token || null;
      } catch {
        if (raw && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(raw.trim())) token = raw.trim();
      }
    }
    if (!token) throw new FFBBError('Jeton introuvable dans la réponse d\'authentification.', { body: raw, url });
    this.token = token;
    return token;
  }

  /** Appel d'une opération (objet de OPERATIONS ou operationId). */
  async call(op, args = {}, { signal } = {}) {
    if (typeof op === "string") {
      const wanted = op;
      op = OPERATIONS.find((o) => o.id === op);
      if (!op) throw new Error(`Opération inconnue : ${wanted}`);
    }
    const url = new URL(this.baseUrl + op.path);
    const headers = { Accept: 'application/json' };
    let body;

    const query = new URLSearchParams();
    let payload = args;

    if (op.body) {
      const missing = op.body.contentType === 'application/json' ? [] : op.body.requiredFields.filter((f) => payload?.[f] == null);
      if (missing.length) throw new Error(`${op.id} : paramètre(s) obligatoire(s) manquant(s) : ${missing.join(', ')}`);
      if (op.body.contentType === 'application/json') {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(payload ?? {});
      } else {
        const form = new URLSearchParams();
        const fmt = Object.fromEntries(op.body.fields.map((f) => [f.name, f.format]));
        for (const [k, v] of Object.entries(payload || {})) appendParam(form, k, v, fmt[k]);
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = form.toString();
      }
    } else {
      const missing = op.query.filter((q) => q.required && payload?.[q.name] == null).map((q) => q.name);
      if (missing.length) throw new Error(`${op.id} : paramètre(s) obligatoire(s) manquant(s) : ${missing.join(', ')}`);
      const fmt = Object.fromEntries(op.query.map((q) => [q.name, q.format]));
      for (const [k, v] of Object.entries(payload || {})) appendParam(query, k, v, fmt[k]);
      url.search = query.toString();
    }

    const doFetch = async () => {
      if (op.auth && !this.token) await this.authenticate();
      const h = { ...headers };
      if (op.auth && this.token) h.Authorization = `Bearer ${this.token}`;
      return this._send(url.toString(), { method: op.method, headers: h, body, signal });
    };

    let res = await doFetch();
    // Jeton expiré : on se ré-authentifie une fois (si on a des identifiants).
    if (res.status === 401 && op.auth && this.userName && this.password) {
      this.token = null;
      res = await doFetch();
    }

    const text = await res.text();
    let data = text;
    const ct = res.headers.get('content-type') || '';
    if (text && (ct.includes('json') || /^[\[{]/.test(text.trim()))) {
      try { data = JSON.parse(text); } catch { /* texte brut */ }
    }
    if (!res.ok) {
      const msg = (data && (data.message || data.error || data.libelle)) || res.statusText;
      throw new FFBBError(`${op.method} ${op.path} → HTTP ${res.status} ${msg}`, { status: res.status, body: data, url: url.toString() });
    }
    return text === '' ? null : data;
  }

  async _send(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const external = init.signal;
    if (external) external.addEventListener('abort', () => controller.abort(), { once: true });
    try {
      return await this._fetch(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (err.name === 'AbortError') throw new FFBBError(`Timeout après ${this.timeoutMs} ms : ${url}`, { url });
      throw new FFBBError(`Erreur réseau : ${err.message}`, { url });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Liste des opérations disponibles (tag, nom, méthode, chemin, résumé). */
  static operations() {
    return OPERATIONS.map(({ tag, id, method, path, summary }) => ({ tag, id: id.replace(/_\d+$/, ''), method, path, summary }));
  }
}

// ───────────────────────────── CLI ──────────────────────────────────────

const cliName = (op) => `${op.tag.charAt(0).toLowerCase() + op.tag.slice(1)}.${op.id.replace(/_\d+$/, '')}`;

function describeOp(op) {
  const lines = [`${cliName(op)}  —  ${op.method} ${op.path}`, `  ${op.summary}`];
  if (op.description) lines.push(`  ${op.description}`);
  const params = op.body ? op.body.fields.map((f) => ({ ...f, required: op.body.requiredFields.includes(f.name) })) : op.query;
  if (op.body && op.body.contentType === 'application/json') {
    lines.push(`  Corps JSON (${op.body.schemaName || 'objet'}) : --json '<json>' ou --file fichier.json`);
  }
  for (const p of params) {
    lines.push(`  ${p.required ? '*' : ' '} ${p.name} (${p.format || p.type})${p.description ? ' — ' + p.description : ''}`);
  }
  if (!params.length && !(op.body && op.body.contentType === 'application/json')) lines.push('  (aucun paramètre)');
  return lines.join('\n');
}

async function cli(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log('Usage : ffbb-client.js list | help <op> | <tag.operation> [cle=valeur ...] [--json <json>] [--file <fichier>]');
    console.log('Env   : FFBB_USER, FFBB_PASSWORD (ou FFBB_TOKEN), FFBB_BASE_URL');
    return;
  }
  if (cmd === 'list') {
    let last = '';
    for (const op of OPERATIONS) {
      if (op.tag !== last) { console.log(`\n[${op.tag}]`); last = op.tag; }
      console.log(`  ${cliName(op).padEnd(45)} ${op.method.padEnd(5)} ${op.summary}`);
    }
    return;
  }
  const find = (n) => OPERATIONS.find((o) => cliName(o) === n || o.id === n);
  if (cmd === 'help') {
    const op = find(rest[0]);
    if (!op) throw new Error(`Opération inconnue : ${rest[0]} (voir "list")`);
    console.log(describeOp(op));
    return;
  }
  const op = find(cmd);
  if (!op) throw new Error(`Opération inconnue : ${cmd} (voir "list")`);

  let args = {};
  let jsonBody;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') jsonBody = JSON.parse(rest[++i]);
    else if (a === '--file') jsonBody = JSON.parse(require('fs').readFileSync(rest[++i], 'utf8'));
    else if (a.includes('=')) {
      const k = a.slice(0, a.indexOf('='));
      args[k] = a.slice(a.indexOf('=') + 1);
    } else throw new Error(`Argument invalide : ${a} (attendu cle=valeur)`);
  }
  if (jsonBody !== undefined) args = jsonBody;

  const client = new FFBBClient();
  const result = await client.call(op, args);
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
}

module.exports = { FFBBClient, FFBBError, OPERATIONS };

if (require.main === module) {
  cli(process.argv.slice(2)).catch((err) => {
    console.error(`Erreur : ${err.message}`);
    if (err.body && typeof err.body === 'object') console.error(JSON.stringify(err.body, null, 2));
    process.exit(1);
  });
}
/*! LensKube — the kubectl + shell engine behind Vision's terminal.
 *  The console invokes it directly with a browser-native host object; the
 *  same source can also run as a plain JS module. It never touches the DOM or
 *  Node APIs directly: everything it needs comes from the host object passed
 *  to `new Shell(host, io, opts)`:
 *    host.state()               -> Promise<snapshot>       (cluster view)
 *    host.call(op, payload)     -> Promise<{ ok, ... }>    (mutations + logs)
 *    host.fs.{read,write,list,isDir}                        (shell filesystem)
 *    host.node(args, cwd, io)   -> Promise<exit code>|code (Node.js runner)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LensKube = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ============================================================
     Protocol + ANSI helpers
     ============================================================ */
  var RS = '\x1e', US = '\x1f';
  var C = {
    reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
    red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', blue: '\x1b[34m',
    magenta: '\x1b[35m', cyan: '\x1b[36m', gray: '\x1b[90m',
  };
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function KErr(message) { this.name = 'KErr'; this.message = message; }
  KErr.prototype = Object.create(Error.prototype);
  KErr.prototype.constructor = KErr;

  /* ============================================================
     Table + formatting helpers
     ============================================================ */
  function pad(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }
  function cellText(c) { return c && typeof c === 'object' ? String(c.t == null ? '' : c.t) : String(c == null ? '' : c); }
  function cellColor(c) { return c && typeof c === 'object' && c.c ? c.c : ''; }
  /* headers === null renders rows only (--no-headers). Cells are strings or
     { t: text, c: ansiColor }. Columns are separated by three spaces. */
  function table(headers, rows) {
    var n = (headers || (rows[0] || [])).length;
    var widths = [];
    var i;
    for (i = 0; i < n; i++) widths.push(0);
    if (headers) for (i = 0; i < n; i++) widths[i] = Math.max(widths[i], cellText(headers[i]).length);
    rows.forEach(function (r) { for (var k = 0; k < n; k++) widths[k] = Math.max(widths[k], cellText(r[k]).length); });
    function render(cells, isHead) {
      var out = '';
      for (var k = 0; k < n; k++) {
        var txt = cellText(cells[k]);
        var last = k === n - 1;
        if (!last) txt = pad(txt, widths[k]);
        if (isHead) out += C.bold + C.gray + txt + C.reset;
        else if (cellColor(cells[k])) out += cellColor(cells[k]) + txt + C.reset;
        else out += txt;
        if (!last) out += '   ';
      }
      return out.replace(/[ \t]+$/, '');
    }
    var lines = [];
    if (headers) lines.push(render(headers, true));
    rows.forEach(function (r) { lines.push(render(r, false)); });
    return lines.join('\n') + (lines.length ? '\n' : '');
  }
  function age(ts, nowMs) {
    if (!ts) return '<unknown>';
    var s = Math.max(0, Math.floor(((nowMs || Date.now()) - ts) / 1000));
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60); if (m < 60) return m + 'm';
    var h = Math.floor(m / 60); if (h < 24) return h + 'h';
    var d = Math.floor(h / 24); if (d < 365) return d + 'd';
    return Math.floor(d / 365) + 'y';
  }
  function fullTime(ts) {
    var d = new Date(ts || Date.now());
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + 'Z';
  }
  function statusColor(status) {
    if (status === 'Running' || status === 'Succeeded' || status === 'Ready' || status === 'Active') return C.green;
    if (status === 'Pending' || status === 'Terminating') return C.yellow;
    if (status === 'CrashLoopBackOff' || status === 'Error' || status === 'Failed') return C.red;
    return '';
  }
  function stripAnsi(s) { return String(s).replace(/\x1b\[[0-9;]*m/g, ''); }

  /* ============================================================
     Argument parsing (kubectl-flavoured)
     ============================================================ */
  var FLAG_ALIASES = {
    n: 'namespace', namespace: 'namespace',
    A: 'all-namespaces', 'all-namespaces': 'all-namespaces',
    o: 'output', output: 'output',
    w: 'watch', watch: 'watch',
    follow: 'follow', f: 'file', filename: 'file', file: 'file',
    tail: 'tail', replicas: 'replicas',
    image: 'image', name: 'name', port: 'port', 'target-port': 'target-port',
    type: 'type', selector: 'selector', l: 'selector',
    'no-headers': 'no-headers', 'ignore-not-found': 'ignore-not-found',
    current: 'current', help: 'help', h: 'help', short: 'short', client: 'client',
  };
  var VALUE_FLAGS = { namespace: 1, output: 1, tail: 1, replicas: 1, file: 1, image: 1, name: 1, port: 1, 'target-port': 1, type: 1, selector: 1, verb: 1, resource: 1, 'api-group': 1, clusterrole: 1, role: 1, 'from-literal': 1, 'from-file': 1, user: 1, group: 1, serviceaccount: 1 };

  /* shortMap overrides a short flag's meaning per command, e.g. logs uses
     { f: 'follow' } while apply uses { f: 'file' }. */
  function parseArgs(args, shortMap) {
    var out = { _: [], flags: {} };
    var sm = shortMap || {};
    args = args || [];
    for (var i = 0; i < args.length; i++) {
      var a = String(args[i]);
      if (a === '--') { for (var j = i + 1; j < args.length; j++) out._.push(String(args[j])); break; }
      if (a.length > 2 && a.slice(0, 2) === '--') {
        var body = a.slice(2), val = null;
        var eq = body.indexOf('=');
        if (eq >= 0) { val = body.slice(eq + 1); body = body.slice(0, eq); }
        var key = FLAG_ALIASES[body] || body;
        if (VALUE_FLAGS[key]) {
          if (val == null) { val = i + 1 < args.length ? String(args[++i]) : ''; }
          out.flags[key] = val;
        } else out.flags[key] = val == null ? true : val;
        continue;
      }
      if (a.length > 1 && a[0] === '-' && !/^-\d/.test(a)) {
        var ch = a[1];
        var k2 = sm[ch] || FLAG_ALIASES[ch] || ch;
        var rest = a.slice(2);
        if (VALUE_FLAGS[k2]) {
          var v2;
          if (rest) v2 = rest[0] === '=' ? rest.slice(1) : rest;
          else v2 = i + 1 < args.length ? String(args[++i]) : '';
          out.flags[k2] = v2;
        } else if (k2 === 'help') out.flags.help = true;
        else if (k2 === 'all-namespaces') out.flags['all-namespaces'] = true;
        else if (k2 === 'watch') out.flags.watch = true;
        else if (k2 === 'follow') out.flags.follow = true;
        else if (k2 === 'current') out.flags.current = true;
        else if (k2 === 'selector') out.flags.selector = rest || 'true';
        else out.flags['-' + ch] = true;
        continue;
      }
      out._.push(a);
    }
    return out;
  }

  /* Find the subcommand ("get", "logs", …) while keeping global flags in rest. */
  function splitSubcommand(args) {
    for (var i = 0; i < args.length; i++) {
      var a = String(args[i]);
      if (a === '--') return { sub: String(args[i + 1] || '').toLowerCase(), rest: args.slice(0, i).concat(args.slice(i + 2)) };
      if (a.length > 2 && a.slice(0, 2) === '--') {
        var body = a.slice(2);
        var eq = body.indexOf('=');
        var hasEq = eq >= 0;
        if (hasEq) body = body.slice(0, eq);
        var key = FLAG_ALIASES[body] || body;
        if (VALUE_FLAGS[key] && !hasEq) i++;
        continue;
      }
      if (a.length > 1 && a[0] === '-' && !/^-\d/.test(a)) continue;
      return { sub: a.toLowerCase(), rest: args.slice(0, i).concat(args.slice(i + 1)) };
    }
    return { sub: '', rest: args.slice() };
  }

  /* Split a command line on ; && || outside quotes. */
  function splitChain(line) {
    var segs = [], cur = '', q = null, esc = false, op = ';';
    function push() { var t = cur.trim(); if (t) segs.push({ op: op, text: t }); cur = ''; }
    for (var i = 0; i < line.length; i++) {
      var ch = line[i];
      if (esc) { cur += ch; esc = false; continue; }
      if (q) { cur += ch; if (ch === q) q = null; continue; }
      if (ch === '\\') { cur += ch; esc = true; continue; }
      if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
      if (ch === ';') { push(); op = ';'; continue; }
      if (ch === '&' && line[i + 1] === '&') { push(); op = '&&'; i++; continue; }
      if (ch === '|' && line[i + 1] === '|') { push(); op = '||'; i++; continue; }
      cur += ch;
    }
    var tail = cur.trim();
    if (tail) segs.push({ op: op, text: tail });
    return segs;
  }

  /* Shell-like word splitting: quotes are removed, backslash escapes the next char. */
  function tokenize(line) {
    var out = [], cur = '', q = null, esc = false, has = false;
    for (var i = 0; i < line.length; i++) {
      var ch = line[i];
      if (esc) { cur += ch; esc = false; has = true; continue; }
      if (q) {
        if (ch === q) { q = null; continue; }
        if (ch === '\\' && q === '"') { esc = true; continue; }
        cur += ch; has = true; continue;
      }
      if (ch === '\\') { esc = true; has = true; continue; }
      if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
      if (/\s/.test(ch)) { if (has) { out.push(cur); cur = ''; has = false; } continue; }
      cur += ch; has = true;
    }
    if (q) throw new Error('unexpected EOF while looking for matching ' + q);
    if (esc) cur += '\\';
    if (has) out.push(cur);
    return out;
  }

  /* Resolve a shell path against a base directory (no fs access). */
  function resolvePath(p, base) {
    var raw = p == null ? '' : String(p);
    if (raw === '~') raw = '/work';
    else if (raw.slice(0, 2) === '~/') raw = '/work/' + raw.slice(2);
    var start = raw.charAt(0) === '/' ? raw : ((base || '/work').replace(/\/+$/, '') + '/' + raw);
    var parts = [];
    start.split('/').forEach(function (seg) {
      if (!seg || seg === '.') return;
      if (seg === '..') parts.pop(); else parts.push(seg);
    });
    return '/' + parts.join('/');
  }
  function parentPath(p) { var i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); }
  function baseName(p) { return p.slice(p.lastIndexOf('/') + 1); }

  /* ============================================================
     Minimal YAML dumper (used for -o yaml and "config view")
     ============================================================ */
  function yamlScalar(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'boolean' || typeof v === 'number') return String(v);
    var s = String(v);
    if (s === '') return "''";
    if (/^(true|false|null|yes|no|on|off|~)$/i.test(s)) return JSON.stringify(s);
    if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return JSON.stringify(s);
    if (/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(s)) return s;
    return JSON.stringify(s);
  }
  function yamlKey(k) { return /^[A-Za-z0-9_.\/-]+$/.test(k) ? k : JSON.stringify(k); }
  function yamlDump(value, indent) {
    var ind = indent || '';
    var out = '';
    if (Array.isArray(value)) {
      if (!value.length) return ind + '[]\n';
      value.forEach(function (item) {
        if (item !== null && typeof item === 'object') {
          var body = yamlDump(item, ind + '  ');
          out += ind + '- ' + body.slice((ind + '  ').length);
        } else out += ind + '- ' + yamlScalar(item) + '\n';
      });
      return out;
    }
    if (value !== null && typeof value === 'object') {
      var keys = Object.keys(value).filter(function (k) { return value[k] !== undefined; });
      if (!keys.length) return ind + '{}\n';
      keys.forEach(function (k) {
        var v = value[k];
        if (v !== null && typeof v === 'object') {
          var empty = Array.isArray(v) ? !v.length : !Object.keys(v).length;
          if (empty) out += ind + yamlKey(k) + ': ' + (Array.isArray(v) ? '[]' : '{}') + '\n';
          else out += ind + yamlKey(k) + ':\n' + yamlDump(v, ind + '  ');
        } else out += ind + yamlKey(k) + ': ' + yamlScalar(v) + '\n';
      });
      return out;
    }
    return ind + yamlScalar(value) + '\n';
  }

  /* ============================================================
     Resource kinds + Kubernetes-shaped object builders
     ============================================================ */
  var SHORT_KINDS = {
    pod: 'pods', pods: 'pods', po: 'pods',
    deployment: 'deployments', deployments: 'deployments', deploy: 'deployments', 'deployments.apps': 'deployments',
    service: 'services', services: 'services', svc: 'services',
    namespace: 'namespaces', namespaces: 'namespaces', ns: 'namespaces',
    event: 'events', events: 'events', ev: 'events',
    node: 'nodes', nodes: 'nodes', no: 'nodes',
    pvc: 'pvcs', pvcs: 'pvcs', persistentvolumeclaim: 'pvcs', persistentvolumeclaims: 'pvcs',
    pv: 'pvs', pvs: 'pvs', persistentvolume: 'pvs', persistentvolumes: 'pvs',
    sc: 'storageclasses', storageclass: 'storageclasses', storageclasses: 'storageclasses',
    sa: 'serviceaccounts', serviceaccount: 'serviceaccounts', serviceaccounts: 'serviceaccounts',
    secret: 'secrets', secrets: 'secrets',
    cm: 'configmaps', configmap: 'configmaps', configmaps: 'configmaps',
    clusterrole: 'clusterroles', clusterroles: 'clusterroles',
    role: 'roles', roles: 'roles',
    clusterrolebinding: 'clusterrolebindings', clusterrolebindings: 'clusterrolebindings',
    rolebinding: 'rolebindings', rolebindings: 'rolebindings',
    vwc: 'validatingwebhookconfigurations', validatingwebhookconfiguration: 'validatingwebhookconfigurations', validatingwebhookconfigurations: 'validatingwebhookconfigurations',
    mwc: 'mutatingwebhookconfigurations', mutatingwebhookconfiguration: 'mutatingwebhookconfigurations', mutatingwebhookconfigurations: 'mutatingwebhookconfigurations',
    certificate: 'certificates', certificates: 'certificates', cert: 'certificates', certs: 'certificates',
    certificaterequest: 'certificaterequests', certificaterequests: 'certificaterequests', cr: 'certificaterequests', crs: 'certificaterequests',
    issuer: 'issuers', issuers: 'issuers', iss: 'issuers',
    clusterissuer: 'clusterissuers', clusterissuers: 'clusterissuers', ciss: 'clusterissuers',
    gatewayclass: 'gatewayclasses', gatewayclasses: 'gatewayclasses', gc: 'gatewayclasses', gwc: 'gatewayclasses',
    gateway: 'gateways', gateways: 'gateways', gtw: 'gateways', gw: 'gateways',
    httproute: 'httproutes', httproutes: 'httproutes', hr: 'httproutes',
    grpcroute: 'grpcroutes', grpcroutes: 'grpcroutes', gr: 'grpcroutes',
    ciliumnetworkpolicy: 'ciliumnetworkpolicies', ciliumnetworkpolicies: 'ciliumnetworkpolicies', cnp: 'ciliumnetworkpolicies',
    ciliumegressgatewaypolicy: 'ciliumegressgatewaypolicies', ciliumegressgatewaypolicies: 'ciliumegressgatewaypolicies', cegp: 'ciliumegressgatewaypolicies',
    cephcluster: 'cephclusters', cephclusters: 'cephclusters', cc: 'cephclusters',
    cephblockpool: 'cephblockpools', cephblockpools: 'cephblockpools', cbp: 'cephblockpools',
    cephfilesystem: 'cephfilesystems', cephfilesystems: 'cephfilesystems', cfs: 'cephfilesystems',
    fcmingress: 'fcmingresses', fcmingresses: 'fcmingresses', fcmi: 'fcmingresses',
    gitrepository: 'gitrepositories', gitrepositories: 'gitrepositories', gitrepo: 'gitrepositories', gitrepos: 'gitrepositories',
    ocirepository: 'ocirepositories', ocirepositories: 'ocirepositories', ocirepo: 'ocirepositories', ocirepos: 'ocirepositories',
    helmrepository: 'helmrepositories', helmrepositories: 'helmrepositories', helmrepo: 'helmrepositories', helmrepos: 'helmrepositories',
    helmchart: 'helmcharts', helmcharts: 'helmcharts', hc: 'helmcharts',
    kustomization: 'kustomizations', kustomizations: 'kustomizations', ks: 'kustomizations',
    helmrelease: 'helmreleases', helmreleases: 'helmreleases', hr: 'helmreleases',
  };
  function kindOf(token) { return SHORT_KINDS[String(token || '').toLowerCase()] || null; }
  function multiFlags(args, name) {
    var out = [];
    args = args || [];
    for (var i = 0; i < args.length; i++) {
      var a = String(args[i]);
      if (a === '--' + name) { if (i + 1 < args.length) out.push(String(args[++i])); }
      else if (a.indexOf('--' + name + '=') === 0) out.push(a.slice(name.length + 3));
    }
    return out;
  }
  function splitCommaList(v) {
    if (v == null) return [];
    return String(v).split(',').map(function (x) { return x.trim(); }).filter(function (x) { return x.length; });
  }
  function splitType(target) {
    var i = String(target).indexOf('/');
    if (i < 0) return { type: target, name: '' };
    return { type: String(target).slice(0, i), name: String(target).slice(i + 1) };
  }
  function pluralName(kind) {
    return ({
      pods: 'pods', deployments: 'deployments.apps', services: 'services', namespaces: 'namespaces',
      events: 'events', nodes: 'nodes', pvcs: 'persistentvolumeclaims', pvs: 'persistentvolumes',
      storageclasses: 'storageclasses.storage.k8s.io',
      serviceaccounts: 'serviceaccounts', secrets: 'secrets', configmaps: 'configmaps',
      clusterroles: 'clusterroles.rbac.authorization.k8s.io', roles: 'roles.rbac.authorization.k8s.io',
      clusterrolebindings: 'clusterrolebindings.rbac.authorization.k8s.io', rolebindings: 'rolebindings.rbac.authorization.k8s.io',
      validatingwebhookconfigurations: 'validatingwebhookconfigurations.admissionregistration.k8s.io',
      mutatingwebhookconfigurations: 'mutatingwebhookconfigurations.admissionregistration.k8s.io',
      certificates: 'certificates.cert-manager.io',
      certificaterequests: 'certificaterequests.cert-manager.io',
      issuers: 'issuers.cert-manager.io',
      clusterissuers: 'clusterissuers.cert-manager.io',
      gatewayclasses: 'gatewayclass.gateway.networking.k8s.io',
      gateways: 'gateway.gateway.networking.k8s.io',
      httproutes: 'httproute.gateway.networking.k8s.io',
      grpcroutes: 'grpcroute.gateway.networking.k8s.io',
      ciliumnetworkpolicies: 'ciliumnetworkpolicy.cilium.io',
      ciliumegressgatewaypolicies: 'ciliumegressgatewaypolicy.cilium.io',
      cephclusters: 'cephcluster.ceph.rook.io',
      cephblockpools: 'cephblockpool.ceph.rook.io',
      cephfilesystems: 'cephfilesystem.ceph.rook.io',
      fcmingresses: 'fcmingress.fcm.lenslite.io',
      gitrepositories: 'gitrepository.source.toolkit.fluxcd.io',
      ocirepositories: 'ocirepository.source.toolkit.fluxcd.io',
      helmrepositories: 'helmrepository.source.toolkit.fluxcd.io',
      helmcharts: 'helmchart.source.toolkit.fluxcd.io',
      kustomizations: 'kustomization.kustomize.toolkit.fluxcd.io',
      helmreleases: 'helmrelease.helm.toolkit.fluxcd.io',
    })[kind] || kind;
  }
  function resourceTitle(kind) {
    return ({
      pods: 'pod', deployments: 'deployment.apps', services: 'service', namespaces: 'namespace',
      events: 'event', nodes: 'node', pvcs: 'persistentvolumeclaim', pvs: 'persistentvolume',
      storageclasses: 'storageclass.storage.k8s.io',
      serviceaccounts: 'serviceaccount', secrets: 'secret', configmaps: 'configmap',
      clusterroles: 'clusterrole.rbac.authorization.k8s.io', roles: 'role.rbac.authorization.k8s.io',
      clusterrolebindings: 'clusterrolebinding.rbac.authorization.k8s.io', rolebindings: 'rolebinding.rbac.authorization.k8s.io',
      validatingwebhookconfigurations: 'validatingwebhookconfiguration.admissionregistration.k8s.io',
      mutatingwebhookconfigurations: 'mutatingwebhookconfiguration.admissionregistration.k8s.io',
      certificates: 'certificate.cert-manager.io',
      certificaterequests: 'certificaterequest.cert-manager.io',
      issuers: 'issuer.cert-manager.io',
      clusterissuers: 'clusterissuer.cert-manager.io',
      gatewayclasses: 'gatewayclass.gateway.networking.k8s.io',
      gateways: 'gateway.gateway.networking.k8s.io',
      httproutes: 'httproute.gateway.networking.k8s.io',
      grpcroutes: 'grpcroute.gateway.networking.k8s.io',
      ciliumnetworkpolicies: 'ciliumnetworkpolicy.cilium.io',
      ciliumegressgatewaypolicies: 'ciliumegressgatewaypolicy.cilium.io',
      cephclusters: 'cephcluster.ceph.rook.io',
      cephblockpools: 'cephblockpool.ceph.rook.io',
      cephfilesystems: 'cephfilesystem.ceph.rook.io',
      fcmingresses: 'fcmingress.fcm.lenslite.io',
      gitrepositories: 'gitrepository.source.toolkit.fluxcd.io',
      ocirepositories: 'ocirepository.source.toolkit.fluxcd.io',
      helmrepositories: 'helmrepository.source.toolkit.fluxcd.io',
      helmcharts: 'helmchart.source.toolkit.fluxcd.io',
      kustomizations: 'kustomization.kustomize.toolkit.fluxcd.io',
      helmreleases: 'helmrelease.helm.toolkit.fluxcd.io',
    })[kind] || kind;
  }
  function resourceName(kind, item) {
    return resourceTitle(kind) + '/' + item.name;
  }
  function imageKey(raw) {
    return String(raw || '').split('/').pop().split(':')[0].split('@')[0];
  }
  function toIso(ts) { return new Date(ts || Date.now()).toISOString(); }
  function envArray(env) {
    return Object.keys(env || {}).map(function (k) { return { name: k, value: String(env[k]) }; });
  }
  function mountsArray(mounts) {
    return (mounts || []).map(function (m) {
      var out = { name: m.name || m.claim, mountPath: m.mountPath || ('/' + (m.name || m.claim)) };
      if (m.subPath) out.subPath = m.subPath;
      if (m.readOnly) out.readOnly = true;
      return out;
    });
  }
  function volumesArray(mounts) {
    return (mounts || []).map(function (m) {
      return { name: m.name || m.claim, persistentVolumeClaim: { claimName: m.claim || m.name } };
    });
  }
  function deploymentManifest(d) {
    var env = envArray(d.env);
    var mounts = mountsArray(d.mounts);
    var container = {
      name: d.name,
      image: d.imageRef || ('lens/' + d.image + ':latest'),
      ports: [{ containerPort: d.port, protocol: 'TCP' }],
      env: env,
    };
    var podSpec = { containers: [container] };
    if (mounts.length) {
      container.volumeMounts = mounts;
      podSpec.volumes = volumesArray(d.mounts);
    }
    return {
      apiVersion: 'apps/v1', kind: 'Deployment',
      metadata: { name: d.name, namespace: d.ns, labels: { app: d.name }, creationTimestamp: toIso(d.createdAt) },
      spec: {
        replicas: d.replicas,
        revisionHistoryLimit: 10,
        progressDeadlineSeconds: 600,
        selector: { matchLabels: { app: d.name } },
        strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: '25%', maxSurge: '25%' } },
        template: {
          metadata: { labels: { app: d.name } },
          spec: podSpec,
        },
      },
      status: {
        replicas: d.ready || 0, readyReplicas: d.ready || 0, availableReplicas: d.ready || 0,
        updatedReplicas: d.replicas, observedGeneration: 1,
        conditions: [
          { type: 'Available', status: (d.ready || 0) > 0 || d.replicas === 0 ? 'True' : 'False', reason: (d.ready || 0) > 0 || d.replicas === 0 ? 'MinimumReplicasAvailable' : 'MinimumReplicasUnavailable' },
          { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' },
        ],
      },
    };
  }
  function serviceManifest(s) {
    return {
      apiVersion: 'v1', kind: 'Service',
      metadata: { name: s.name, namespace: s.ns, creationTimestamp: toIso(s.createdAt), labels: { app: s.depName || s.name } },
      spec: {
        type: s.type || 'ClusterIP',
        clusterIP: s.clusterIP,
        clusterIPs: [s.clusterIP],
        ipFamilies: ['IPv4'],
        ipFamilyPolicy: 'SingleStack',
        internalTrafficPolicy: 'Cluster',
        sessionAffinity: 'None',
        selector: { app: s.depName },
        ports: [{ port: s.port, targetPort: s.targetPort, protocol: 'TCP' }],
      },
      status: { loadBalancer: {} },
    };
  }
  function podManifest(p, dep) {
    var env = envArray(dep && dep.env);
    var restarts = p.restarts || 0;
    var mounts = mountsArray(p.mounts || (dep && dep.mounts));
    var container = {
      name: p.depName || p.name,
      image: p.imageRef || ('lens/' + p.image + ':latest'),
      ports: p.port ? [{ containerPort: p.port, protocol: 'TCP' }] : [],
      env: env,
    };
    var podSpec = { nodeName: p.nodeName || undefined, restartPolicy: 'Always', containers: [container] };
    if (mounts.length) {
      container.volumeMounts = mounts;
      podSpec.volumes = volumesArray(p.mounts || (dep && dep.mounts));
    }
    if (p.serviceAccount || p.depName) {
      podSpec.serviceAccount = 'default';
      podSpec.serviceAccountName = 'default';
    }
    var reason = p.status === 'CrashLoopBackOff' ? 'CrashLoopBackOff' : p.status;
    return {
      apiVersion: 'v1', kind: 'Pod',
      metadata: {
        name: p.name, namespace: p.ns, labels: { app: p.depName || p.name, 'pod-template-hash': String(p.id || '').slice(-8) },
        creationTimestamp: toIso(p.createdAt),
        ownerReferences: p.depName ? [{ apiVersion: 'apps/v1', kind: 'ReplicaSet', name: p.depName + '-' + String(p.id || '').slice(-6), controller: true }] : undefined,
      },
      spec: podSpec,
      status: {
        phase: p.status === 'Pending' ? 'Pending' : p.status === 'Succeeded' ? 'Succeeded' : (p.status === 'Terminating' ? 'Running' : 'Running'),
        podIP: p.ip || '10.42.0.1',
        podIPs: [{ ip: p.ip || '10.42.0.1' }],
        hostIP: p.hostIP || '10.42.0.1',
        startTime: toIso(p.startedAt || p.createdAt),
        qosClass: 'BestEffort',
        conditions: [
          { type: 'Initialized', status: 'True' },
          { type: 'Ready', status: p.ready ? 'True' : 'False' },
          { type: 'ContainersReady', status: p.ready ? 'True' : 'False' },
          { type: 'PodScheduled', status: 'True' },
        ],
        containerStatuses: [{
          name: p.depName || p.name, image: p.imageRef || ('lens/' + p.image + ':latest'), ready: !!p.ready, restartCount: restarts,
          started: !!p.ready,
          state: p.status === 'CrashLoopBackOff' ? { waiting: { reason: 'CrashLoopBackOff', message: 'back-off restarting failed container' } }
            : (p.ready ? { running: { startedAt: toIso(p.startedAt || p.createdAt) } } : { waiting: { reason: reason || 'ContainerCreating' } }),
        }],
      },
    };
  }
  function serviceAccountManifest(sa) {
    return {
      apiVersion: 'v1', kind: 'ServiceAccount',
      metadata: { name: sa.name, namespace: sa.ns, uid: sa.id, creationTimestamp: toIso(sa.createdAt), labels: sa.labels || {}, annotations: sa.annotations || {} },
      secrets: (sa.secrets || []).map(function (n) { return { name: n }; }),
    };
  }
  function secretManifest(sec) {
    return {
      apiVersion: 'v1', kind: 'Secret',
      metadata: { name: sec.name, namespace: sec.ns, uid: sec.id, creationTimestamp: toIso(sec.createdAt), labels: sec.labels || {}, annotations: sec.annotations || {} },
      type: sec.type || 'Opaque',
      data: sec.data || {},
    };
  }
  function configMapManifest(cm) {
    return {
      apiVersion: 'v1', kind: 'ConfigMap',
      metadata: { name: cm.name, namespace: cm.ns, uid: cm.id, creationTimestamp: toIso(cm.createdAt), labels: cm.labels || {}, annotations: cm.annotations || {} },
      data: cm.data || {},
    };
  }
  function clusterRoleManifest(cr) {
    return {
      apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole',
      metadata: { name: cr.name, uid: cr.id, creationTimestamp: toIso(cr.createdAt), labels: cr.labels || {} },
      rules: cr.rules || [],
    };
  }
  function roleManifest(role) {
    return {
      apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role',
      metadata: { name: role.name, namespace: role.ns, uid: role.id, creationTimestamp: toIso(role.createdAt), labels: role.labels || {} },
      rules: role.rules || [],
    };
  }
  function bindingManifest(b, cluster) {
    return {
      apiVersion: 'rbac.authorization.k8s.io/v1', kind: cluster ? 'ClusterRoleBinding' : 'RoleBinding',
      metadata: cluster ? { name: b.name, uid: b.id, creationTimestamp: toIso(b.createdAt) } : { name: b.name, namespace: b.ns, uid: b.id, creationTimestamp: toIso(b.createdAt) },
      roleRef: b.roleRef || {},
      subjects: b.subjects || [],
    };
  }
  function webhookManifest(w) {
    return {
      apiVersion: 'admissionregistration.k8s.io/v1',
      kind: w.kind === 'mutating' ? 'MutatingWebhookConfiguration' : 'ValidatingWebhookConfiguration',
      metadata: { name: w.name, uid: w.id, creationTimestamp: toIso(w.createdAt) },
      webhooks: w.webhooks || [],
    };
  }
  function pvcManifest(v) {
    return {
      apiVersion: 'v1', kind: 'PersistentVolumeClaim',
      metadata: {
        name: v.name, namespace: v.ns, uid: v.uid || v.id,
        creationTimestamp: toIso(v.createdAt),
        labels: { app: v.depName || v.name },
        annotations: { 'volume.beta.kubernetes.io/storage-provisioner': (v.provisioner || 'rancher.io/local-path'), 'volume.kubernetes.io/storage-provisioner': (v.provisioner || 'rancher.io/local-path') },
        finalizers: ['kubernetes.io/pvc-protection'],
      },
      spec: {
        accessModes: v.accessModes || ['ReadWriteOnce'],
        resources: { requests: { storage: v.capacity || '1Gi' } },
        storageClassName: v.storageClass || 'standard',
        volumeMode: v.volumeMode || 'Filesystem',
        volumeName: v.volumeName || '',
      },
      status: { phase: v.status || 'Bound', accessModes: v.accessModes || ['ReadWriteOnce'], capacity: { storage: v.capacity || '1Gi' } },
    };
  }
  function pvManifest(v) {
    return {
      apiVersion: 'v1', kind: 'PersistentVolume',
      metadata: {
        name: v.name, uid: v.uid || v.name, creationTimestamp: toIso(v.createdAt),
        labels: { app: v.claimName || v.name },
        annotations: { 'pv.kubernetes.io/provisioned-by': v.provisioner || 'rancher.io/local-path' },
        finalizers: ['kubernetes.io/pv-protection'],
      },
      spec: {
        capacity: { storage: v.capacity || '1Gi' },
        accessModes: v.accessModes || ['ReadWriteOnce'],
        persistentVolumeReclaimPolicy: v.reclaimPolicy || 'Delete',
        storageClassName: v.storageClass || 'standard',
        volumeMode: v.volumeMode || 'Filesystem',
        claimRef: v.claimName ? { apiVersion: 'v1', kind: 'PersistentVolumeClaim', name: v.claimName, namespace: v.claimNs || 'default' } : undefined,
      },
      status: { phase: v.status || 'Bound' },
    };
  }
  function storageClassManifest(sc) {
    var meta = { name: sc.name, creationTimestamp: toIso(sc.createdAt) };
    var ann = {};
    if (sc.isDefault) ann['storageclass.kubernetes.io/is-default-class'] = 'true';
    if (Object.keys(ann).length) meta.annotations = ann;
    return {
      apiVersion: 'storage.k8s.io/v1', kind: 'StorageClass',
      metadata: meta,
      provisioner: sc.provisioner || 'rancher.io/local-path',
      reclaimPolicy: sc.reclaimPolicy || 'Delete',
      volumeBindingMode: sc.volumeBindingMode || 'WaitForFirstConsumer',
      allowVolumeExpansion: !!sc.allowVolumeExpansion,
    };
  }
  function nodeManifest(n) {
    n = n || {};
    var name = n.name || 'lens-node-1';
    var capacity = n.capacity || { cpu: '1', memory: '2147483648Ki', pods: '110' };
    var allocatable = n.allocatable || capacity;
    return {
      apiVersion: 'v1', kind: 'Node',
      metadata: {
        name: name, uid: n.uid || name, resourceVersion: '1', creationTimestamp: toIso(n.createdAt),
        labels: n.labels || { 'kubernetes.io/hostname': name, 'kubernetes.io/arch': 'amd64', 'kubernetes.io/os': 'linux', 'node-role.kubernetes.io/control-plane': '' },
        annotations: n.annotations || { 'node.alpha.kubernetes.io/ttl': '0', 'volumes.kubernetes.io/controller-managed-attach-detach': 'true' },
      },
      spec: { podCIDR: n.podCIDR || '10.42.0.0/24', podCIDRs: [n.podCIDR || '10.42.0.0/24'], taints: n.taints || [], unschedulable: !!n.unschedulable },
      status: {
        capacity: capacity,
        allocatable: allocatable,
        conditions: n.conditions || [{ type: 'Ready', status: 'True', reason: 'KubeletReady', message: 'kubelet is posting ready status', lastHeartbeatTime: toIso(Date.now()), lastTransitionTime: toIso(n.createdAt || Date.now()) }],
        addresses: n.addresses || [{ type: 'InternalIP', address: '10.42.0.1' }, { type: 'Hostname', address: name }],
        nodeInfo: n.nodeInfo || { machineID: 'lenslite', systemUUID: 'lenslite', bootID: 'lenslite', kernelVersion: '6.8.0-lenslite', osImage: 'Ubuntu 24.04.2 LTS', containerRuntimeVersion: 'containerd://1.7.13', kubeletVersion: 'v1.31.0-lenslite', kubeProxyVersion: 'v1.31.0-lenslite', operatingSystem: 'linux', architecture: 'amd64' },
        images: n.images || [],
        daemonEndpoints: { kubeletEndpoint: { Port: 10250 } },
      },
    };
  }
  function eventManifest(e, ns) {
    return {
      apiVersion: 'v1', kind: 'Event',
      metadata: { name: e.id, namespace: ns || 'default', creationTimestamp: toIso(e.ts) },
      involvedObject: { kind: 'Pod', name: String(e.obj || '').split('/').pop() },
      reason: e.reason, message: e.msg, type: e.kind || 'Normal', count: 1, lastTimestamp: toIso(e.ts),
    };
  }

  /* ============================================================
     Shell: line execution, builtins, kubectl
     ============================================================ */
  function Shell(host, io, opts) {
    opts = opts || {};
    this.host = host;
    this.io = io;
    this.cwd = opts.cwd || '/work';
    this.mode = opts.mode || 'browser';
    this.heredoc = null;
    this.cancelRequested = false;
    this.history = [];
    this.env = { TERM: 'xterm-256color', LENS_TERMINAL: 'browser', LENS_CLUSTER: 'lenslite-local' };
  }
  var P = Shell.prototype;

  P.raw = function (t) { this.io.write(t == null ? '' : String(t)); };
  P.frame = function (o) { this.io.write(RS + JSON.stringify(o) + US); };
  P.line = function (t) { this.raw((t == null ? '' : t) + '\n'); };
  P.error = function (msg) { this.line(C.red + msg + C.reset); };
  P.promptText = function () {
    var dir = this.cwd === '/work' ? '~' : (this.cwd.indexOf('/work/') === 0 ? '~' + this.cwd.slice(5) : this.cwd);
    return C.green + 'lens@lenslite' + C.reset + C.gray + ':' + C.reset + C.cyan + dir + C.reset + C.gray + '$' + C.reset + ' ';
  };
  P.promptObj = function () {
    return { t: 'prompt', cwd: this.cwd, mode: this.mode, cont: !!this.heredoc, text: this.heredoc ? C.gray + '>' + C.reset + ' ' : this.promptText() };
  };
  P.showPrompt = function () { this.frame(this.promptObj()); };
  P.start = function () { this.showPrompt(); };
  P.cancel = function () {
    this.cancelRequested = true;
    if (this.heredoc) { this.heredoc = null; this.showPrompt(); }
  };
  P.resolve = function (p) { return resolvePath(p, this.cwd); };

  /* Run one submitted line. Heredoc body lines are routed to heredocLine(). */
  P.runLine = async function (rawLine) {
    var line = String(rawLine == null ? '' : rawLine);
    if (this.heredoc) return this.heredocLine(line);
    this.cancelRequested = false;
    if (!line.trim()) { this.showPrompt(); return 0; }
    this.history.push(line);
    /* history is unbounded */
    this.frame({ t: 'busy', cmd: line });
    var code = 0;
    try {
      var segs = splitChain(line);
      var prev = 0;
      for (var i = 0; i < segs.length; i++) {
        var seg = segs[i];
        if (i > 0) {
          if (seg.op === '&&' && prev !== 0) continue;
          if (seg.op === '||' && prev === 0) continue;
        }
        if (this.cancelRequested) { prev = 130; break; }
        prev = await this.runSegment(seg.text);
        if (this.heredoc) break;
      }
      code = prev;
    } catch (e) {
      if (e instanceof KErr) { this.error(e.message); code = 1; }
      else { this.error('error: ' + (e && e.message ? e.message : String(e))); code = 1; }
    }
    this.showPrompt();
    return code;
  };

  P.heredocLine = function (line) {
    var h = this.heredoc;
    if (line.trim() === h.delim) {
      this.heredoc = null;
      var data = h.lines.join('\n') + (h.lines.length ? '\n' : '');
      if (!this.host.fs.write(h.path, data)) this.error('cat: ' + h.path + ': cannot write file');
      this.showPrompt();
      return 0;
    }
    h.lines.push(line);
    this.showPrompt();
    return 0;
  };

  P.runSegment = async function (text) {
    var tokens;
    try { tokens = tokenize(text); } catch (e) { this.error('lenssh: ' + e.message); return 2; }
    if (!tokens.length) return 0;
    var cmd = tokens[0], args = tokens.slice(1);
    switch (cmd) {
      case 'kubectl': case 'k': return await this.kubectl(args);
      case 'help': case '?': return this.printHelp(args[0]);
      case 'clear': case 'cls': this.frame({ t: 'clear' }); return 0;
      case 'pwd': this.line(this.cwd); return 0;
      case 'cd': return this.cmdCd(args);
      case 'ls': case 'll': return this.cmdLs(cmd === 'll' ? ['-l'].concat(args) : args);
      case 'cat': return this.cmdCat(args);
      case 'echo': return this.cmdEcho(args);
      case 'export': return this.cmdExport(args);
      case 'env': return this.cmdEnv();
      case 'unset': args.forEach(function (k) { delete this.env[k]; }, this); return 0;
      case 'history': this.history.forEach(function (h, i) { this.line(pad(String(i + 1), 4) + h); }, this); return 0;
      case 'whoami': this.line('lens'); return 0;
      case 'hostname': this.line('lenslite'); return 0;
      case 'uname': this.line(args.indexOf('-a') >= 0 || !args.length ? 'Linux lenslite 6.8.0-lenslite #1 SMP PREEMPT_DYNAMIC x86_64 GNU/Linux' : 'Linux'); return 0;
      case 'date': this.line(new Date().toString()); return 0;
      case 'which': return this.cmdWhich(args);
      case 'node': return await this.cmdNode(args);
      case 'npm': case 'npx': case 'yarn': case 'pnpm':
        this.error(cmd + ': this terminal ships Node.js + kubectl only — no package manager. Try "node -e" or "node file.js".');
        return 127;
      case 'exit': case 'logout':
        this.line(C.dim + 'This shell belongs to the terminal tab. Use "Restart shell" in the header for a fresh session.' + C.reset);
        return 0;
      case 'manuals': this.line('manifests/'); return 0;
      default:
        this.error('lenssh: command not found: ' + cmd);
        this.line(C.dim + 'Type "help" to see what this shell understands.' + C.reset);
        return 127;
    }
  };

  P.printHelp = function (topic) {
    if (topic === 'kubectl' || topic === 'k') { this.kubeHelp(); return 0; }
    var L = [
      C.bold + C.cyan + 'Vision terminal' + C.reset + ' — a kubectl + Node.js shell bound to this cluster',
      '',
      C.bold + 'Cluster' + C.reset,
      '  kubectl get pods|deployments|services|namespaces|events|nodes|sa|secret|cm|roles|rolebindings|webhooks|all   [-n NS] [-A] [-o wide|json|yaml|name]',
      '  kubectl describe pod|deployment|service|node|pvc|storageclass <name>',
      '  kubectl logs <pod|deployment/NAME> [-f] [--tail=N]',
      '  kubectl scale deployment/<name> --replicas=N',
      '  kubectl create serviceaccount <name>  ·  kubectl create secret generic <name> --from-literal=k=v  ·  kubectl create configmap <name> --from-literal=k=v',
      '  kubectl create role|clusterrole <name> --verb=get,list --resource=pods  ·  kubectl create rolebinding <name> --clusterrole=view --serviceaccount=<ns>:<sa>',
      '  kubectl apply -f manifests/greeter.yaml',
      '  kubectl create deployment <name> --image=lens/hello-node:latest [--replicas=N] [--port=N]',
      '  kubectl expose deployment <name> [--name=svc] [--port=80] [--target-port=3000]',
      '  kubectl rollout restart deployment/<name>   ·   kubectl delete pod|deployment|service|pvc|node <name>',
      '  kubectl get pvc|pv|sc|nodes [-o wide|yaml|json]   ·   kubectl top nodes|pods',
      '  kubectl config set-context --current --namespace=<ns>   ·   kubectl cluster-info   ·   kubectl version',
      '',
      C.bold + 'Shell + Node.js' + C.reset,
      '  node -e "console.log(process.version)"      evaluate JavaScript with Node.js',
      '  node hello.js                               run a file in the container',
      '  cat > notes.txt <<EOF                       write a file (finish with a line containing EOF)',
      '  ls · cd · pwd · cat · echo · export · env · history · clear · which',
      '',
      C.dim + 'Tab completes commands, flags and resource names · ↑/↓ history · Ctrl+C cancels · Ctrl+L clears' + C.reset,
    ];
    L.forEach(function (l) { this.line(l); }, this);
    return 0;
  };

  P.cmdCd = function (args) {
    var target = args[0] ? this.resolve(args[0]) : '/work';
    if (!this.host.fs.isDir(target)) { this.error('cd: ' + (args[0] || target) + ': No such directory'); return 1; }
    this.cwd = target;
    return 0;
  };

  P.cmdLs = function (args) {
    var flags = args.filter(function (a) { return a.charAt(0) === '-'; });
    var rest = args.filter(function (a) { return a.charAt(0) !== '-'; });
    var target = this.resolve(rest[0] || '.');
    if (!this.host.fs.isDir(target)) {
      if (this.host.fs.read(target) != null) { this.line(baseName(target)); return 0; }
      this.error("ls: cannot access '" + (rest[0] || target) + "': No such file or directory");
      return 2;
    }
    var entries = this.host.fs.list(target);
    if (entries == null) { this.error("ls: cannot access '" + (rest[0] || target) + "': No such file or directory"); return 2; }
    entries.sort(function (a, b) { return (Number(b.dir) - Number(a.dir)) || a.name.localeCompare(b.name); });
    if (!entries.length) return 0;
    if (flags.indexOf('-l') >= 0 || flags.indexOf('-la') >= 0) {
      entries.forEach(function (e) {
        this.line((e.dir ? 'd' : '-') + 'rw-r--r--  lens  ' + pad(e.dir ? e.name + '/' : e.name, 26) + (e.dir ? 'dir' : (e.size != null ? e.size + ' B' : 'file')));
      }, this);
    } else {
      this.line(entries.map(function (e) { return e.dir ? C.cyan + C.bold + e.name + '/' + C.reset : e.name; }).join('   '));
    }
    return 0;
  };

  /* Echo and friends understand one output redirect:  > file  or  >> file */
  function extractRedirect(args) {
    var rest = [], out = null, append = false;
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '>' || a === '>>' || a === '1>') { out = args[++i] || ''; append = a === '>>'; }
      else if (a.length > 1 && a.charAt(0) === '>' && a !== '>=') { append = a.slice(0, 2) === '>>'; out = a.replace(/^>>?/, ''); }
      else rest.push(a);
    }
    return { args: rest, out: out, append: append };
  }
  P.writeOut = function (path, text, append) {
    var abs = this.resolve(path);
    var data = String(text);
    if (append) { var prev = this.host.fs.read(abs); data = (prev == null ? '' : prev) + data; }
    if (!this.host.fs.write(abs, data)) { this.error('cannot write ' + path); return false; }
    return true;
  };

  P.cmdEcho = function (args) {
    var r = extractRedirect(args);
    var noNl = r.args[0] === '-n';
    var words = noNl ? r.args.slice(1) : r.args;
    var text = words.join(' ').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    if (r.out) return this.writeOut(r.out, text + (noNl ? '' : '\n'), r.append) ? 0 : 1;
    this.raw(text + (noNl ? '' : '\n'));
    return 0;
  };

  P.cmdCat = function (args) {
    var delimiter = null, redirect = null, append = false, files = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (a === '<<' || a === '<<-') delimiter = args[++i] || '';
      else if (a.slice(0, 2) === '<<') delimiter = a.slice(2).replace(/^-/, '');
      else if (a === '>' || a === '>>') { redirect = args[++i] || ''; append = a === '>>'; }
      else if (a.charAt(0) === '>' && a.length > 1) { append = a.slice(0, 2) === '>>'; redirect = a.replace(/^>>?/, ''); }
      else files.push(a);
    }
    if (delimiter != null) {
      if (!redirect) { this.error('cat: a heredoc needs a target, e.g. cat > notes.txt <<EOF'); return 1; }
      if (!delimiter) delimiter = 'EOF';
      var abs = this.resolve(redirect);
      if (append) { var prev = this.host.fs.read(abs); this.heredoc = { delim: delimiter, path: abs, lines: prev == null ? [] : prev.replace(/\n$/, '').split('\n') }; }
      else this.heredoc = { delim: delimiter, path: abs, lines: [] };
      return 0;
    }
    if (!files.length) { this.error('cat: missing file operand'); return 1; }
    var outText = '', code = 0;
    for (var k = 0; k < files.length; k++) {
      var data = this.host.fs.read(this.resolve(files[k]));
      if (data == null) { this.error('cat: ' + files[k] + ': No such file or directory'); code = 1; continue; }
      outText += data;
    }
    if (redirect) return this.writeOut(redirect, outText, append) ? code : 1;
    if (outText) { this.raw(outText); if (outText.slice(-1) !== '\n') this.raw('\n'); }
    return code;
  };

  P.cmdExport = function (args) {
    if (!args.length) return this.cmdEnv();
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      var eq = a.indexOf('=');
      if (eq > 0) this.env[a.slice(0, eq)] = a.slice(eq + 1);
      else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(a)) { this.error('export: `' + a + '`: not a valid identifier'); return 1; }
    }
    return 0;
  };
  P.cmdEnv = function () {
    var keys = Object.keys(this.env).sort();
    keys.forEach(function (k) { this.line(k + '=' + this.env[k]); }, this);
    return 0;
  };

  P.cmdWhich = function (args) {
    if (!args.length) { this.error('which: missing command'); return 1; }
    var map = { kubectl: '/usr/local/bin/kubectl (Vision built-in)', k: 'alias for kubectl', node: '/usr/local/bin/node (browser JS runtime)', ls: '/bin/ls (lenssh built-in)', cat: '/bin/cat (lenssh built-in)', help: 'lenssh built-in', npm: '/usr/local/bin/npm (not installed)', clear: 'lenssh built-in' };
    var code = 0;
    for (var i = 0; i < args.length; i++) {
      if (map[args[i]]) this.line(map[args[i]]);
      else { this.line(args[i] + ' not found'); code = 1; }
    }
    return code;
  };

  P.cmdNode = async function (args) {
    var io = { write: (s) => this.raw(s) };
    try {
      var code = await this.host.node(args, this.cwd, io);
      return typeof code === 'number' ? code : 0;
    } catch (e) {
      this.error('node: ' + (e && e.message ? e.message : String(e)));
      return 1;
    }
  };

  /* ============================================================
     kubectl
     ============================================================ */
  P.kubectl = async function (args) {
    args = (args || []).map(String);
    if (!args.length) { this.kubeHelp(); return 0; }
    var split = splitSubcommand(args);
    var sub = split.sub, rest = split.rest;
    try {
      switch (sub) {
        case 'get': return await this.kubeGet(rest);
        case 'describe': return await this.kubeDescribe(rest);
        case 'logs': case 'log': return await this.kubeLogs(rest);
        case 'scale': return await this.kubeScale(rest);
        case 'apply': return await this.kubeApply(rest);
        case 'delete': return await this.kubeDelete(rest);
        case 'create': return await this.kubeCreate(rest);
        case 'expose': return await this.kubeExpose(rest);
        case 'rollout': return await this.kubeRollout(rest);
        case 'config': return await this.kubeConfig(rest);
        case 'top': return await this.kubeTop(rest);
        case 'cluster-info': return await this.kubeClusterInfo(rest);
        case 'version': return await this.kubeVersion(rest);
        case 'api-resources': return await this.kubeApiResources(rest);
        case 'api-versions': this.line('admissionregistration.k8s.io/v1\napps/v1\ncert-manager.io/v1\nceph.rook.io/v1\ncilium.io/v2\nfcm.lenslite.io/v1\ngateway.networking.k8s.io/v1\nhelm.toolkit.fluxcd.io/v2\nkustomize.toolkit.fluxcd.io/v1\nrbac.authorization.k8s.io/v1\nsource.toolkit.fluxcd.io/v1\nstorage.k8s.io/v1\nv1'); return 0;
        case 'help': {
          var what = (rest.filter(function (a) { return a.charAt(0) !== '-'; })[0] || '').toLowerCase();
          if (what) this.kubeCmdHelp(what); else this.kubeHelp();
          return 0;
        }
        case '': if (rest.join('').indexOf('help') >= 0 || rest.join('').indexOf('h') >= 0) this.kubeHelp(); else this.kubeHelp(); return 0;
        default:
          if (sub.charAt(0) === '-') { this.kubeHelp(); return 0; }
          this.error('error: unknown command "' + sub + '" for "kubectl"');
          this.line(C.dim + "Run 'kubectl --help' for usage." + C.reset);
          return 1;
      }
    } catch (e) {
      if (e instanceof KErr) { this.error(e.message); return 1; }
      throw e;
    }
  };

  P.getState = async function () {
    var st = (await this.host.state()) || {};
    st.deployments = st.deployments || []; st.pods = st.pods || []; st.services = st.services || [];
    st.events = st.events || []; st.namespaces = st.namespaces || ['default'];
    st.images = st.images || []; st.files = st.files || [];
    st.nodes = st.nodes || [];
    st.pvcs = st.pvcs || []; st.pvs = st.pvs || []; st.storageClasses = st.storageClasses || [];
    st.certificates = st.certificates || []; st.certificateRequests = st.certificateRequests || [];
    st.issuers = st.issuers || []; st.clusterIssuers = st.clusterIssuers || [];
    st.gatewayClasses = st.gatewayClasses || []; st.gateways = st.gateways || [];
    st.httpRoutes = st.httpRoutes || []; st.grpcRoutes = st.grpcRoutes || [];
    st.ciliumNetworkPolicies = st.ciliumNetworkPolicies || []; st.ciliumEgressGatewayPolicies = st.ciliumEgressGatewayPolicies || [];
    st.cephClusters = st.cephClusters || []; st.cephBlockPools = st.cephBlockPools || []; st.cephFilesystems = st.cephFilesystems || [];
    st.fcmIngresses = st.fcmIngresses || [];
    st.gitRepositories = st.gitRepositories || []; st.ociRepositories = st.ociRepositories || [];
    st.helmRepositories = st.helmRepositories || []; st.helmCharts = st.helmCharts || [];
    st.kustomizations = st.kustomizations || []; st.helmReleases = st.helmReleases || [];
    return st;
  };
  P.nodeList = function (st) {
    if (st.nodes && st.nodes.length) return st.nodes;
    return [{ name: 'lens-node-1', roles: ['control-plane'], createdAt: Date.now() - 86400000, status: 'Ready', capacity: { cpu: '1', memory: '2Gi', pods: '110' }, labels: { 'kubernetes.io/hostname': 'lens-node-1', 'kubernetes.io/os': 'linux', 'kubernetes.io/arch': 'amd64' }, addresses: [{ type: 'InternalIP', address: '10.42.0.1' }, { type: 'Hostname', address: 'lens-node-1' }], nodeInfo: {} }];
  };
  P.nodeByName = function (st, name) {
    var list = this.nodeList(st);
    for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
    return null;
  };

  P.nsInfo = async function (flags) {
    flags = flags || {};
    var st = await this.getState();
    var all = !!flags['all-namespaces'];
    var ns = flags.namespace ? String(flags.namespace) : (st.ns || 'default');
    if (!all && st.namespaces.indexOf(ns) < 0) throw new KErr('Error from server (NotFound): namespaces "' + ns + '" not found');
    return { st: st, ns: ns, all: all };
  };

  P.collect = function (kind, ctx, nameFilter) {
    var st = ctx.st, ns = ctx.ns, all = ctx.all;
    var inNs = function (x) { return all || !x.ns || x.ns === ns; };
    var items = [];
    if (kind === 'pods') items = st.pods.filter(inNs).slice();
    else if (kind === 'deployments') items = st.deployments.filter(inNs).slice();
    else if (kind === 'services') items = st.services.filter(inNs).slice();
    else if (kind === 'namespaces') items = st.namespaces.map(function (n, i) { return { name: n, createdAt: (st.namespaceMeta && st.namespaceMeta[n] && st.namespaceMeta[n].createdAt) || null }; });
    else if (kind === 'nodes') items = this.nodeList(st).slice();
    else if (kind === 'events') items = st.events.slice();
    else if (kind === 'pvcs') items = st.pvcs.filter(inNs).slice();
    else if (kind === 'pvs') items = st.pvs.slice();
    else if (kind === 'storageclasses') items = st.storageClasses.slice();
    else if (kind === 'serviceaccounts') items = (st.serviceAccounts || []).filter(inNs).slice();
    else if (kind === 'secrets') items = (st.secrets || []).filter(inNs).slice();
    else if (kind === 'configmaps') items = (st.configMaps || []).filter(inNs).slice();
    else if (kind === 'clusterroles') items = (st.clusterRoles || []).slice();
    else if (kind === 'roles') items = (st.roles || []).filter(inNs).slice();
    else if (kind === 'clusterrolebindings') items = (st.clusterRoleBindings || []).slice();
    else if (kind === 'rolebindings') items = (st.roleBindings || []).filter(inNs).slice();
    else if (kind === 'validatingwebhookconfigurations') items = (st.validatingWebhooks || []).slice();
    else if (kind === 'mutatingwebhookconfigurations') items = (st.mutatingWebhooks || []).slice();
    else if (kind === 'certificates') items = (st.certificates || []).filter(inNs).slice();
    else if (kind === 'certificaterequests') items = (st.certificateRequests || []).filter(inNs).slice();
    else if (kind === 'issuers') items = (st.issuers || []).filter(inNs).slice();
    else if (kind === 'clusterissuers') items = (st.clusterIssuers || []).slice();
    else if (kind === 'gatewayclasses') items = (st.gatewayClasses || []).slice();
    else if (kind === 'gateways') items = (st.gateways || []).filter(inNs).slice();
    else if (kind === 'httproutes') items = (st.httpRoutes || []).filter(inNs).slice();
    else if (kind === 'grpcroutes') items = (st.grpcRoutes || []).filter(inNs).slice();
    else if (kind === 'ciliumnetworkpolicies') items = (st.ciliumNetworkPolicies || []).filter(inNs).slice();
    else if (kind === 'ciliumegressgatewaypolicies') items = (st.ciliumEgressGatewayPolicies || []).slice();
    else if (kind === 'cephclusters') items = (st.cephClusters || []).filter(inNs).slice();
    else if (kind === 'cephblockpools') items = (st.cephBlockPools || []).filter(inNs).slice();
    else if (kind === 'cephfilesystems') items = (st.cephFilesystems || []).filter(inNs).slice();
    else if (kind === 'fcmingresses') items = (st.fcmIngresses || []).filter(inNs).slice();
    else if (kind === 'gitrepositories') items = (st.gitRepositories || []).filter(inNs).slice();
    else if (kind === 'ocirepositories') items = (st.ociRepositories || []).filter(inNs).slice();
    else if (kind === 'helmrepositories') items = (st.helmRepositories || []).filter(inNs).slice();
    else if (kind === 'helmcharts') items = (st.helmCharts || []).filter(inNs).slice();
    else if (kind === 'kustomizations') items = (st.kustomizations || []).filter(inNs).slice();
    else if (kind === 'helmreleases') items = (st.helmReleases || []).filter(inNs).slice();
    if (kind === 'events') items.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
    else if (kind === 'namespaces') { var order = st.namespaces; items.sort(function (a, b) { return order.indexOf(a.name) - order.indexOf(b.name); }); }
    else if (kind === 'pvs' || kind === 'storageclasses' || kind === 'clusterroles' || kind === 'clusterrolebindings' || kind === 'validatingwebhookconfigurations' || kind === 'mutatingwebhookconfigurations' || kind === 'clusterissuers') items.sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || '')); });
    else items.sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || '')); });
    if (nameFilter) items = items.filter(function (x) { return x.name === nameFilter; });
    return items;
  };

  P.objectFor = function (kind, item, ctx) {
    if (kind === 'pods') {
      var dep = ctx.st.deployments.filter(function (d) { return d.id === item.depId; })[0];
      return podManifest(item, dep);
    }
    if (kind === 'deployments') return deploymentManifest(item);
    if (kind === 'services') return serviceManifest(item);
    if (kind === 'events') return eventManifest(item, ctx.st.ns);
    if (kind === 'namespaces') return {
      apiVersion: 'v1', kind: 'Namespace',
      metadata: { name: item.name, creationTimestamp: item.createdAt ? toIso(item.createdAt) : undefined, labels: { 'kubernetes.io/metadata.name': item.name } },
      spec: { finalizers: ['kubernetes'] },
      status: { phase: 'Active' },
    };
    if (kind === 'nodes') return nodeManifest(item);
    if (kind === 'pvcs') return pvcManifest(item);
    if (kind === 'pvs') return pvManifest(item);
    if (kind === 'storageclasses') return storageClassManifest(item);
    if (kind === 'serviceaccounts') return serviceAccountManifest(item);
    if (kind === 'secrets') return secretManifest(item);
    if (kind === 'configmaps') return configMapManifest(item);
    if (kind === 'clusterroles') return clusterRoleManifest(item);
    if (kind === 'roles') return roleManifest(item);
    if (kind === 'clusterrolebindings') return bindingManifest(item, true);
    if (kind === 'rolebindings') return bindingManifest(item, false);
    if (kind === 'validatingwebhookconfigurations' || kind === 'mutatingwebhookconfigurations') return webhookManifest(item);
    if (kind === 'certificates') return { apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: { name: item.name, namespace: item.ns, uid: item.id, creationTimestamp: item.createdAt ? toIso(item.createdAt) : undefined, generation: item.generation || 1 }, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'certificaterequests') return { apiVersion: 'cert-manager.io/v1', kind: 'CertificateRequest', metadata: { name: item.name, namespace: item.ns, uid: item.id, creationTimestamp: item.createdAt ? toIso(item.createdAt) : undefined, generation: item.generation || 1 }, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'issuers') return { apiVersion: 'cert-manager.io/v1', kind: 'Issuer', metadata: { name: item.name, namespace: item.ns, uid: item.id, creationTimestamp: item.createdAt ? toIso(item.createdAt) : undefined }, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'clusterissuers') return { apiVersion: 'cert-manager.io/v1', kind: 'ClusterIssuer', metadata: { name: item.name, uid: item.id, creationTimestamp: item.createdAt ? toIso(item.createdAt) : undefined }, spec: item.spec || {}, status: item.status || {} };
    var gm = { name: item.name, uid: item.id, creationTimestamp: item.createdAt ? toIso(item.createdAt) : undefined };
    if (kind !== 'gatewayclasses' && kind !== 'ciliumegressgatewaypolicies') gm.namespace = item.ns || 'default';
    if (kind === 'gatewayclasses') return { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'GatewayClass', metadata: gm, spec: { controllerName: item.controllerName || 'io.cilium/gateway-controller' }, status: item.status || {} };
    if (kind === 'gateways') return { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'Gateway', metadata: gm, spec: { gatewayClassName: item.gatewayClassName || 'cilium', listeners: item.listeners || [] }, status: item.status || {} };
    if (kind === 'httproutes') return { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'HTTPRoute', metadata: gm, spec: { parentRefs: item.parentRefs || [], hostnames: item.hostnames || [], rules: item.rules || [] }, status: item.status || {} };
    if (kind === 'grpcroutes') return { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'GRPCRoute', metadata: gm, spec: { parentRefs: item.parentRefs || [], hostnames: item.hostnames || [], rules: item.rules || [] }, status: item.status || {} };
    if (kind === 'ciliumnetworkpolicies') return { apiVersion: 'cilium.io/v2', kind: 'CiliumNetworkPolicy', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'ciliumegressgatewaypolicies') return { apiVersion: 'cilium.io/v2', kind: 'CiliumEgressGatewayPolicy', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'cephclusters') return { apiVersion: 'ceph.rook.io/v1', kind: 'CephCluster', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'cephblockpools') return { apiVersion: 'ceph.rook.io/v1', kind: 'CephBlockPool', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'cephfilesystems') return { apiVersion: 'ceph.rook.io/v1', kind: 'CephFilesystem', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'fcmingresses') return { apiVersion: 'fcm.lenslite.io/v1', kind: 'FcmIngress', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'gitrepositories') return { apiVersion: 'source.toolkit.fluxcd.io/v1', kind: 'GitRepository', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'ocirepositories') return { apiVersion: 'source.toolkit.fluxcd.io/v1', kind: 'OCIRepository', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'helmrepositories') return { apiVersion: 'source.toolkit.fluxcd.io/v1', kind: 'HelmRepository', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'helmcharts') return { apiVersion: 'source.toolkit.fluxcd.io/v1', kind: 'HelmChart', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'kustomizations') return { apiVersion: 'kustomize.toolkit.fluxcd.io/v1', kind: 'Kustomization', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    if (kind === 'helmreleases') return { apiVersion: 'helm.toolkit.fluxcd.io/v2', kind: 'HelmRelease', metadata: gm, spec: item.spec || {}, status: item.status || {} };
    return item;
  };

  P.formatGet = function (kind, items, ctx) {
    var nowMs = ctx.nowMs, all = ctx.all, ns = ctx.ns, fmt = ctx.fmt;
    if (fmt === 'json' || fmt === 'yaml') {
      var objects = items.map(function (it) { return this.objectFor(kind, it, ctx); }, this);
      var payload;
      if (ctx.single) payload = objects[0] || null;
      else if (kind === 'nodes') payload = { apiVersion: 'v1', kind: 'List', items: objects, metadata: { resourceVersion: '' } };
      else if (kind === 'pvcs') payload = { apiVersion: 'v1', kind: 'List', items: objects, metadata: { resourceVersion: '' } };
      else if (kind === 'pvs') payload = { apiVersion: 'v1', kind: 'List', items: objects, metadata: { resourceVersion: '' } };
      else if (kind === 'storageclasses') payload = { apiVersion: 'storage.k8s.io/v1', kind: 'StorageClassList', items: objects, metadata: { resourceVersion: '' } };
      else if (kind === 'deployments') payload = { apiVersion: 'apps/v1', kind: 'DeploymentList', items: objects, metadata: { resourceVersion: '' } };
      else if (kind === 'clusterroles' || kind === 'roles' || kind === 'clusterrolebindings' || kind === 'rolebindings') payload = { apiVersion: 'rbac.authorization.k8s.io/v1', kind: ({ clusterroles: 'ClusterRoleList', roles: 'RoleList', clusterrolebindings: 'ClusterRoleBindingList', rolebindings: 'RoleBindingList' })[kind], items: objects, metadata: { resourceVersion: '' } };
      else if (kind === 'validatingwebhookconfigurations' || kind === 'mutatingwebhookconfigurations') payload = { apiVersion: 'admissionregistration.k8s.io/v1', kind: kind === 'validatingwebhookconfigurations' ? 'ValidatingWebhookConfigurationList' : 'MutatingWebhookConfigurationList', items: objects, metadata: { resourceVersion: '' } };
      else if (kind === 'certificates' || kind === 'certificaterequests' || kind === 'issuers' || kind === 'clusterissuers') payload = { apiVersion: 'cert-manager.io/v1', kind: ({ certificates: 'CertificateList', certificaterequests: 'CertificateRequestList', issuers: 'IssuerList', clusterissuers: 'ClusterIssuerList' })[kind], items: objects, metadata: { resourceVersion: '' } };
      else if (kind === 'serviceaccounts' || kind === 'secrets' || kind === 'configmaps' || kind === 'namespaces') payload = { apiVersion: 'v1', kind: ({ serviceaccounts: 'ServiceAccountList', secrets: 'SecretList', configmaps: 'ConfigMapList', namespaces: 'NamespaceList' })[kind], items: objects, metadata: { resourceVersion: '' } };
      else payload = { apiVersion: 'v1', kind: 'List', items: objects, metadata: { resourceVersion: '' } };
      return fmt === 'json' ? JSON.stringify(payload, null, 4) + '\n' : yamlDump(payload);
    }
    if (fmt === 'name') return items.map(function (it) { return resourceName(kind, it); }).join('\n') + (items.length ? '\n' : '');
    if (!items.length) return all ? 'No resources found\n' : 'No resources found in ' + ns + ' namespace.\n';
    var tbl = function (h, rows) { return table(ctx.noHeaders ? null : h, rows); };
    var showLabels = !!ctx.showLabels;
    if (kind === 'pods') {
      var wide = fmt === 'wide';
      var hp = (all ? ['NAMESPACE'] : []).concat(['NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE'], wide ? ['IP', 'NODE', 'NOMINATED NODE', 'READINESS GATES'] : [], showLabels ? ['LABELS'] : []);
      return tbl(hp, items.map(function (p) {
        var base = [p.name, (p.ready ? '1' : '0') + '/1', { t: p.status, c: statusColor(p.status) }, String(p.restarts || 0), age(p.createdAt, nowMs)];
        if (wide) base.push(p.ip || '<none>', p.nodeName || '<none>', '<none>', '<none>');
        if (showLabels) base.push('app=' + (p.depName || p.name));
        return all ? [p.ns].concat(base) : base;
      }));
    }
    if (kind === 'deployments') {
      var wided = fmt === 'wide';
      var hd = (all ? ['NAMESPACE'] : []).concat(['NAME', 'READY', 'UP-TO-DATE', 'AVAILABLE', 'AGE'], wided ? ['CONTAINERS', 'IMAGES'] : [], showLabels ? ['LABELS'] : []);
      return tbl(hd, items.map(function (d) {
        var ready = d.ready || 0;
        var rc = ready === d.replicas ? (d.replicas > 0 ? C.green : C.gray) : (ready > 0 ? C.yellow : C.red);
        var base = [d.name, { t: ready + '/' + d.replicas, c: rc }, String(d.replicas), String(ready), age(d.createdAt, nowMs)];
        if (wided) base.push(d.name, d.imageRef || ('lens/' + d.image + ':latest'));
        if (showLabels) base.push('app=' + d.name);
        return all ? [d.ns].concat(base) : base;
      }));
    }
    if (kind === 'services') {
      var wides = fmt === 'wide';
      var hs = (all ? ['NAMESPACE'] : []).concat(['NAME', 'TYPE', 'CLUSTER-IP', 'EXTERNAL-IP', 'PORT(S)', 'AGE'], wides ? ['SELECTORS'] : [], showLabels ? ['LABELS'] : []);
      return tbl(hs, items.map(function (s) {
        var base = [s.name, s.type || 'ClusterIP', s.clusterIP || '<none>', s.type === 'LoadBalancer' ? '<pending>' : '<none>', String(s.port) + '/TCP', age(s.createdAt, nowMs)];
        if (wides) base.push('app=' + (s.depName || s.name));
        if (showLabels) base.push('app=' + (s.depName || s.name));
        return all ? [s.ns].concat(base) : base;
      }));
    }
    if (kind === 'namespaces') return tbl(['NAME', 'STATUS', 'AGE'], items.map(function (n) { return [n.name, { t: 'Active', c: C.green }, n.createdAt ? age(n.createdAt, nowMs) : '-']; }));
    if (kind === 'nodes') {
      var wnode = fmt === 'wide';
      var hn = ['NAME', 'STATUS', 'ROLES', 'AGE', 'VERSION'].concat(wnode ? ['INTERNAL-IP', 'EXTERNAL-IP', 'OS-IMAGE', 'KERNEL-VERSION', 'CONTAINER-RUNTIME'] : [], showLabels ? ['LABELS'] : []);
      return tbl(hn, items.map(function (n) {
        var ready = (n.status || 'Ready') === 'Ready';
        var addr = function (type) { var a = (n.addresses || []).filter(function (x) { return x.type === type; })[0]; return a ? a.address : '<none>'; };
        var info = n.nodeInfo || {};
        var base = [n.name, { t: n.status || 'Ready', c: ready ? C.green : C.yellow }, (n.roles || ['control-plane']).join(','), age(n.createdAt, nowMs), info.kubeletVersion || 'v1.31.0-lenslite'];
        if (wnode) base.push(addr('InternalIP'), addr('ExternalIP'), info.osImage || 'Ubuntu 24.04.2 LTS', info.kernelVersion || '6.8.0-lenslite', info.containerRuntimeVersion || 'containerd://1.7.13');
        if (showLabels) base.push(Object.keys(n.labels || {}).map(function (k) { return k + '=' + n.labels[k]; }).join(','));
        return base;
      }));
    }
    if (kind === 'events') {
      var he = (all ? ['NAMESPACE'] : []).concat(['LAST SEEN', 'TYPE', 'REASON', 'OBJECT', 'MESSAGE']);
      return tbl(he, items.map(function (e) {
        var base = [age(e.ts, nowMs), { t: e.kind || 'Normal', c: e.kind === 'Warning' ? C.yellow : C.green }, e.reason || '-', e.obj || '-', e.msg || ''];
        return all ? [e.ns || ctx.st.ns || 'default'].concat(base) : base;
      }));
    }
    if (kind === 'pvcs') {
      var wpvc = fmt === 'wide';
      var hpvc = (all ? ['NAMESPACE'] : []).concat(['NAME', 'STATUS', 'VOLUME', 'CAPACITY', 'ACCESS MODES', 'STORAGECLASS', 'AGE'], wpvc ? ['VOLUMEATTRIBUTESCLASS', 'MOUNTPOINTS'] : [], showLabels ? ['LABELS'] : []);
      return tbl(hpvc, items.map(function (v) {
        var base = [
          v.name, { t: v.status || 'Bound', c: (v.status || 'Bound') === 'Bound' ? C.green : C.yellow },
          v.volumeName || '-', v.capacity || '1Gi', (v.accessModes || ['ReadWriteOnce']).map(function (a) { return a === 'ReadWriteOnce' ? 'RWO' : a === 'ReadOnlyMany' ? 'ROX' : a === 'ReadWriteMany' ? 'RWX' : a; }).join(','),
          v.storageClass || 'standard', age(v.createdAt, nowMs),
        ];
        if (wpvc) base.push('<unset>', (v.mounts || []).map(function (m) { return m.mountPath; }).join(',') || '<none>');
        if (showLabels) base.push('app=' + (v.depName || v.name));
        return all ? [v.ns].concat(base) : base;
      }));
    }
    if (kind === 'pvs') {
      var hpv = ['NAME', 'CAPACITY', 'ACCESS MODES', 'RECLAIM POLICY', 'STATUS', 'CLAIM', 'STORAGECLASS', 'REASON', 'AGE'].concat(showLabels ? ['LABELS'] : []);
      return tbl(hpv, items.map(function (v) {
        var claim = v.claimName ? (v.claimNs || 'default') + '/' + v.claimName : '';
        var base = [v.name, v.capacity || '1Gi', (v.accessModes || ['ReadWriteOnce']).map(function (a) { return a === 'ReadWriteOnce' ? 'RWO' : a === 'ReadOnlyMany' ? 'ROX' : a === 'ReadWriteMany' ? 'RWX' : a; }).join(','),
          v.reclaimPolicy || 'Delete', { t: v.status || 'Bound', c: (v.status || 'Bound') === 'Bound' ? C.green : C.yellow }, claim, v.storageClass || 'standard', '', age(v.createdAt, nowMs)];
        if (showLabels) base.push('app=' + (v.claimName || v.name));
        return base;
      }));
    }
    if (kind === 'storageclasses') {
      var hsc = ['NAME', 'PROVISIONER', 'RECLAIMPOLICY', 'VOLUMEBINDINGMODE', 'ALLOWVOLUMEEXPANSION', 'AGE'].concat(showLabels ? ['LABELS'] : []);
      return tbl(hsc, items.map(function (s) {
        var base = [s.name + (s.isDefault ? ' (default)' : ''), s.provisioner || 'rancher.io/local-path', s.reclaimPolicy || 'Delete', s.volumeBindingMode || 'WaitForFirstConsumer', String(!!s.allowVolumeExpansion), age(s.createdAt, nowMs)];
        if (showLabels) base.push('');
        return base;
      }));
    }
    if (kind === 'serviceaccounts') {
      var hsa = (all ? ['NAMESPACE'] : []).concat(['NAME', 'SECRETS', 'AGE']);
      return tbl(hsa, items.map(function (sa) {
        var base = [sa.name, String((sa.secrets || []).length), age(sa.createdAt, nowMs)];
        return all ? [sa.ns].concat(base) : base;
      }));
    }
    if (kind === 'secrets') {
      var hsec = (all ? ['NAMESPACE'] : []).concat(['NAME', 'TYPE', 'DATA', 'AGE']);
      return tbl(hsec, items.map(function (sec) {
        var base = [sec.name, sec.type || 'Opaque', String(Object.keys(sec.data || {}).length), age(sec.createdAt, nowMs)];
        return all ? [sec.ns].concat(base) : base;
      }));
    }
    if (kind === 'configmaps') {
      var hcm = (all ? ['NAMESPACE'] : []).concat(['NAME', 'DATA', 'AGE']);
      return tbl(hcm, items.map(function (cm) {
        var base = [cm.name, String(Object.keys(cm.data || {}).length), age(cm.createdAt, nowMs)];
        return all ? [cm.ns].concat(base) : base;
      }));
    }
    if (kind === 'clusterroles' || kind === 'roles') {
      var hcr = (kind === 'roles' && all ? ['NAMESPACE'] : []).concat(['NAME', 'CREATED AT'], showLabels ? ['LABELS'] : []);
      return tbl(hcr, items.map(function (cr) {
        var base = [cr.name, cr.createdAt ? fullTime(cr.createdAt) : '<unknown>'];
        if (showLabels) base.push(Object.keys(cr.labels || {}).map(function (k) { return k + '=' + cr.labels[k]; }).join(','));
        return kind === 'roles' && all ? [cr.ns].concat(base) : base;
      }));
    }
    if (kind === 'clusterrolebindings' || kind === 'rolebindings') {
      var isRole = kind === 'rolebindings';
      var hb = (isRole && all ? ['NAMESPACE'] : []).concat(['NAME', 'ROLE', 'AGE', 'USERS', 'GROUPS', 'SERVICEACCOUNTS'], showLabels ? ['LABELS'] : []);
      return tbl(hb, items.map(function (b) {
        var ref = b.roleRef || {};
        var roleStr = (ref.kind || 'ClusterRole') + '/' + (ref.name || '');
        var subs = b.subjects || [];
        var users = subs.filter(function (x) { return x.kind === 'User'; }).map(function (x) { return x.name; });
        var groups = subs.filter(function (x) { return x.kind === 'Group'; }).map(function (x) { return x.name; });
        var sas = subs.filter(function (x) { return x.kind === 'ServiceAccount'; }).map(function (x) { return (x.namespace || 'default') + '/' + x.name; });
        var base = [b.name, roleStr, age(b.createdAt, nowMs), users.join(',') || '<none>', groups.join(',') || '<none>', sas.join(',') || '<none>'];
        if (showLabels) base.push('');
        return isRole && all ? [b.ns].concat(base) : base;
      }));
    }
    if (kind === 'validatingwebhookconfigurations' || kind === 'mutatingwebhookconfigurations') {
      var hw = ['NAME', 'WEBHOOKS', 'AGE'];
      return tbl(hw, items.map(function (w) {
        return [w.name, String((w.webhooks || []).length), age(w.createdAt, nowMs)];
      }));
    }
    if (kind === 'certificates') {
      var hcert = (all ? ['NAMESPACE'] : []).concat(['NAME', 'READY', 'SECRET', 'ISSUER', 'KIND', 'AGE']);
      return tbl(hcert, items.map(function (cert) {
        var conds = (cert.status && cert.status.conditions) || [];
        var ready = conds.filter(function (c) { return c.type === 'Ready'; })[0];
        var ref = (cert.spec && cert.spec.issuerRef) || {};
        var base = [cert.name, { t: ready ? ready.status : 'Unknown', c: ready && ready.status === 'True' ? C.green : C.red }, (cert.spec && cert.spec.secretName) || '', ref.name || '', ref.kind || 'Issuer', age(cert.createdAt, nowMs)];
        return all ? [cert.ns || 'default'].concat(base) : base;
      }));
    }
    if (kind === 'certificaterequests') {
      var hcr2 = (all ? ['NAMESPACE'] : []).concat(['NAME', 'APPROVED', 'DENIED', 'READY', 'AGE']);
      var condStatus = function (req, type) {
        var conds = (req.status && req.status.conditions) || [];
        var c = conds.filter(function (x) { return x.type === type; })[0];
        return c ? c.status : 'False';
      };
      return tbl(hcr2, items.map(function (req) {
        var base = [req.name, condStatus(req, 'Approved'), condStatus(req, 'Denied'), condStatus(req, 'Ready'), age(req.createdAt, nowMs)];
        return all ? [req.ns || 'default'].concat(base) : base;
      }));
    }
    if (kind === 'issuers' || kind === 'clusterissuers') {
      var hiss = (kind === 'issuers' && all ? ['NAMESPACE'] : []).concat(['NAME', 'READY', 'AGE']);
      return tbl(hiss, items.map(function (iss) {
        var conds = (iss.status && iss.status.conditions) || [];
        var ready = conds.filter(function (c) { return c.type === 'Ready'; })[0];
        var base = [iss.name, { t: ready ? ready.status : 'Unknown', c: ready && ready.status === 'True' ? C.green : C.red }, age(iss.createdAt, nowMs)];
        return kind === 'issuers' && all ? [iss.ns || 'default'].concat(base) : base;
      }));
    }
    if (kind === 'gatewayclasses') return tbl(['NAME', 'CONTROLLER', 'ACCEPTED', 'AGE'], items.map(function (c) {
      var a = ((c.status && c.status.conditions) || []).filter(function (x) { return x.type === 'Accepted'; })[0];
      return [c.name, c.controllerName || 'io.cilium/gateway-controller', a ? a.status : 'Unknown', age(c.createdAt, nowMs)];
    }));
    if (kind === 'gateways') {
      var hgw = (all ? ['NAMESPACE'] : []).concat(['NAME', 'CLASS', 'ADDRESS', 'PROGRAMMED', 'AGE']);
      return tbl(hgw, items.map(function (g) {
        var pr = ((g.status && g.status.conditions) || []).filter(function (x) { return x.type === 'Programmed'; })[0];
        var base = [g.name, g.gatewayClassName || 'cilium', ((g.addresses || []).map(function (a) { return a.value; })[0]) || '<pending>', pr ? pr.status : 'Unknown', age(g.createdAt, nowMs)];
        return all ? [g.ns || 'default'].concat(base) : base;
      }));
    }
    if (kind === 'httproutes' || kind === 'grpcroutes') {
      var hr = (all ? ['NAMESPACE'] : []).concat(['NAME', 'HOSTNAMES', 'GATEWAYS', 'AGE']);
      return tbl(hr, items.map(function (r) {
        var base = [r.name, (r.hostnames || []).join(',') || '*', (r.parentRefs || []).map(function (p) { return p.name; }).join(','), age(r.createdAt, nowMs)];
        return all ? [r.ns || 'default'].concat(base) : base;
      }));
    }
    if (kind === 'ciliumnetworkpolicies') {
      var hcnp = (all ? ['NAMESPACE'] : []).concat(['NAME', 'INGRESS', 'EGRESS', 'AGE']);
      return tbl(hcnp, items.map(function (p) { var base = [p.name, String(((p.spec && p.spec.ingress) || []).length), String(((p.spec && p.spec.egress) || []).length), age(p.createdAt, nowMs)]; return all ? [p.ns || 'default'].concat(base) : base; }));
    }
    if (kind === 'ciliumegressgatewaypolicies') return tbl(['NAME', 'EGRESS IP', 'DESTINATION CIDRS', 'AGE'], items.map(function (p) { return [p.name, (p.spec && p.spec.egressGateway && p.spec.egressGateway.egressIP) || '', ((p.spec && p.spec.destinationCIDRs) || []).join(','), age(p.createdAt, nowMs)]; }));
    if (kind === 'cephclusters') {
      var hcc = (all ? ['NAMESPACE'] : []).concat(['NAME', 'PHASE', 'HEALTH', 'AGE']);
      return tbl(hcc, items.map(function (c) { var base = [c.name, (c.status && c.status.phase) || 'Unknown', (c.status && c.status.ceph && c.status.ceph.health) || 'UNKNOWN', age(c.createdAt, nowMs)]; return all ? [c.ns || 'default'].concat(base) : base; }));
    }
    if (kind === 'cephblockpools' || kind === 'cephfilesystems') {
      var hcp = (all ? ['NAMESPACE'] : []).concat(['NAME', 'PHASE', 'AGE']);
      return tbl(hcp, items.map(function (c) { var base = [c.name, (c.status && c.status.phase) || 'Unknown', age(c.createdAt, nowMs)]; return all ? [c.ns || 'default'].concat(base) : base; }));
    }
    if (kind === 'fcmingresses') {
      var hfi = (all ? ['NAMESPACE'] : []).concat(['NAME', 'PROJECT', 'GATEWAY', 'READY', 'INGESTED', 'AGE']);
      return tbl(hfi, items.map(function (i) {
        var pr = ((i.status && i.status.conditions) || []).filter(function (c) { return c.type === 'Programmed'; })[0];
        var base = [i.name, (i.spec && i.spec.projectId) || '', (((i.spec && i.spec.gatewayRef) || {}).namespace || i.ns || 'default') + '/' + (((i.spec && i.spec.gatewayRef) || {}).name || ''), pr ? pr.status : 'Unknown', String((i.status && i.status.ingested) || 0), age(i.createdAt, nowMs)];
        return all ? [i.ns || 'default'].concat(base) : base;
      }));
    }
    if (kind === 'gitrepositories' || kind === 'ocirepositories' || kind === 'helmrepositories' || kind === 'helmcharts') {
      var hfl = (all ? ['NAMESPACE'] : []).concat(['NAME', 'REVISION', 'READY', 'AGE']);
      return tbl(hfl, items.map(function (i) {
        var rc = ((i.status && i.status.conditions) || []).filter(function (c) { return c.type === 'Ready'; })[0];
        var base = [i.name, (i.status && i.status.artifact && i.status.artifact.revision) || 'Unknown', rc ? rc.status : 'Unknown', age(i.createdAt, nowMs)];
        return all ? [i.ns || 'default'].concat(base) : base;
      }));
    }
    if (kind === 'kustomizations') {
      var hks = (all ? ['NAMESPACE'] : []).concat(['NAME', 'PATH', 'REVISION', 'READY', 'AGE']);
      return tbl(hks, items.map(function (i) {
        var rc = ((i.status && i.status.conditions) || []).filter(function (c) { return c.type === 'Ready'; })[0];
        var base = [i.name, (i.spec && i.spec.path) || './', (i.status && i.status.lastAppliedRevision) || '', rc ? rc.status : 'Unknown', age(i.createdAt, nowMs)];
        return all ? [i.ns || 'default'].concat(base) : base;
      }));
    }
    if (kind === 'helmreleases') {
      var hhr = (all ? ['NAMESPACE'] : []).concat(['NAME', 'RELEASE', 'CHART', 'READY', 'AGE']);
      return tbl(hhr, items.map(function (i) {
        var rc = ((i.status && i.status.conditions) || []).filter(function (c) { return c.type === 'Ready'; })[0];
        var chart = (i.status && i.status.lastRelease && i.status.lastRelease.chart) || (i.spec && i.spec.chart && i.spec.chart.spec && i.spec.chart.spec.chart) || (i.spec && i.spec.chartRef && i.spec.chartRef.name) || '';
        var base = [i.name, (i.status && i.status.releaseName) || (i.spec && i.spec.releaseName) || i.name, chart, rc ? rc.status : 'Unknown', age(i.createdAt, nowMs)];
        return all ? [i.ns || 'default'].concat(base) : base;
      }));
    }
    return '';
  };

  P.kubeGet = async function (args) {
    var p = parseArgs(args, {});
    var f = p.flags;
    if (f.help) { this.line(cmdHelp('get')); return 0; }
    var pos = p._.slice();
    var typeTok = pos.shift() || '';
    if (!typeTok) throw new KErr("error: You must specify the type of resource to get. See 'kubectl get --help'.");
    var nameFilter = null;
    if (typeTok.indexOf('/') >= 0) { var sp = splitType(typeTok); typeTok = sp.type; nameFilter = sp.name; }
    if (!nameFilter && pos.length) nameFilter = pos.shift();
    var out = f.output ? String(f.output) : '';
    var fmt = out === 'wide' ? 'wide' : (out === 'json' || out === 'yaml' || out === 'name' ? out : '');
    if (out && !fmt) throw new KErr('error: unable to match a printer suitable for the output format "' + out + '", allowed formats are: json,name,wide,yaml');
    var kindTokens = String(typeTok).split(',').filter(function (x) { return x.length; });
    var kinds = kindTokens.map(function (tok) {
      var lower = tok.toLowerCase();
      var k = lower === 'all' ? 'all' : kindOf(tok);
      if (!k) throw new KErr('error: the server doesn\'t have a resource type "' + tok + '"');
      return k;
    });
    if (!kinds.length) throw new KErr('error: You must specify the type of resource to get. See \'kubectl get --help\'.');
    var kind = kinds[0];
    var render = async function () {
      var info = await this.nsInfo(f);
      var ctx = { st: info.st, ns: info.ns, all: info.all, fmt: fmt, nowMs: Date.now(), noHeaders: !!f['no-headers'], single: !!nameFilter, showLabels: !!f['show-labels'] };
      var renderOne = function (k) {
        if (k === 'all') {
          var chunks = [];
          ['pods', 'services', 'deployments'].forEach(function (kk) {
            var its = this.collect(kk, ctx, null);
            if (its.length) chunks.push(this.formatGet(kk, its, ctx).replace(/\n+$/, ''));
          }, this);
          return chunks.length ? chunks.join('\n\n') + '\n' : '';
        }
        var items = this.collect(k, ctx, nameFilter);
        if (nameFilter && !items.length) {
          if (kinds.length > 1) return '';
          throw new KErr('Error from server (NotFound): ' + pluralName(k) + ' "' + nameFilter + '" not found');
        }
        return this.formatGet(k, items, ctx);
      }.bind(this);
      if (kinds.length === 1) {
        var one = renderOne(kind);
        if (one) return one;
        if (kind === 'all') return info.all ? 'No resources found\n' : 'No resources found in ' + info.ns + ' namespace.\n';
        return one;
      }
      var parts = [];
      kinds.forEach(function (k) {
        var text = renderOne(k);
        if (text && !/^No resources found/.test(text)) parts.push(text.replace(/\n+$/, ''));
      });
      if (!parts.length) return info.all ? 'No resources found\n' : 'No resources found in ' + info.ns + ' namespace.\n';
      if (fmt === 'json' || fmt === 'yaml' || fmt === 'name') return parts.join('\n') + '\n';
      return parts.join('\n\n') + '\n';
    }.bind(this);
    if (f.watch && fmt !== 'json' && fmt !== 'yaml' && fmt !== 'name') {
      var first = true;
      while (true) {
        var text;
        try { text = await render(); }
        catch (e) {
          if (first) throw e;
          this.error(e && e.message ? e.message : String(e));
          return 1;
        }
        first = false;
        this.raw('\x1b[2J\x1b[3J\x1b[H');
        this.line(C.dim + 'Every 1.0s: kubectl get ' + typeTok + (nameFilter ? ' ' + nameFilter : '') + '    (Ctrl+C to stop)' + C.reset + '\n');
        this.raw(text);
        if (this.cancelRequested) break;
        await sleep(1000);
      }
      return 0;
    }
    this.raw(await render());
    return 0;
  };

  /* ---------- describe ---------- */
  function indentLines(text, pre) {
    return String(text).replace(/\n$/, '').split('\n').map(function (l) { return l ? pre + l : l; }).join('\n');
  }
  function eventsBlock(events, nowMs) {
    if (!events.length) return 'Events:            <none>';
    var rows = events.slice(0, 10).map(function (e) {
      return [{ t: e.kind || 'Normal', c: e.kind === 'Warning' ? C.yellow : C.green }, e.reason || '-', age(e.ts, nowMs), e.msg || ''];
    });
    return 'Events:\n' + indentLines(table(['Type', 'Reason', 'Age', 'Message'], rows), '  ');
  }
  function eventsFor(st, matchers) {
    return (st.events || []).filter(function (e) { return matchers.indexOf(e.obj) >= 0; });
  }
  P.describeOne = function (kind, it, ctx) {
    var st = ctx.st, nowMs = ctx.nowMs, L = [];
    var kv = function (k, v) { var lab = k + ':'; L.push(lab + ' '.repeat(Math.max(1, 18 - lab.length)) + v); };
    if (kind === 'pods') {
      var dep = st.deployments.filter(function (d) { return d.id === it.depId; })[0] || { name: it.depName || it.name, env: {}, image: it.image };
      var pod = podManifest(it, dep);
      var cs = pod.status.containerStatuses[0];
      kv('Name', it.name);
      kv('Namespace', it.ns);
      kv('Node', it.nodeName || '<none>');
      kv('Start Time', fullTime(it.startedAt || it.createdAt));
      kv('Labels', 'app=' + dep.name);
      kv('Status', (statusColor(it.status) || '') + it.status + C.reset);
      kv('IP', it.ip || '<none>');
      kv('Host IP', it.hostIP || '<none>');
      kv('Controlled By', 'Deployment/' + dep.name);
      L.push('Containers:');
      L.push('  ' + dep.name + ':');
      var env = envArray(dep.env);
      L.push('    Container ID:   containerd://' + String(it.id || it.name).replace(/[^a-z0-9]/g, '').padEnd(12, '0').slice(0, 12));
      L.push('    Image:          ' + cs.image);
      L.push('    Port:           ' + (it.port ? it.port + '/TCP' : '<none>'));
      if (it.status === 'CrashLoopBackOff') { L.push('    State:          Waiting'); L.push('      Reason:       CrashLoopBackOff'); }
      else if (it.ready) { L.push('    State:          Running'); L.push('      Started:      ' + fullTime(it.startedAt || it.createdAt)); }
      else { L.push('    State:          Waiting'); L.push('      Reason:       ' + it.status); }
      L.push('    Ready:          ' + (it.ready ? 'True' : 'False'));
      L.push('    Restart Count:  ' + (it.restarts || 0));
      if (env.length) { L.push('    Environment:    ' + env.map(function (e) { return e.name + ': ' + e.value; }).join('\n                    ')); }
      else L.push('    Environment:    <none>');
      L.push('Conditions:');
      L.push('  Type              Status');
      L.push('  Initialized       True');
      L.push('  Ready             ' + (it.ready ? 'True' : 'False'));
      L.push('  ContainersReady   ' + (it.ready ? 'True' : 'False'));
      L.push('  PodScheduled      True');
      L.push(eventsBlock(eventsFor(st, [it.name, 'deployment/' + dep.name]), nowMs));
      return L.join('\n');
    }
    if (kind === 'deployments') {
      var pods = st.pods.filter(function (p) { return p.depId === it.id && p.status !== 'Terminating'; });
      var ready = it.ready || 0;
      var replicaset = pods.length ? pods[0].name.replace(/^.*-([a-z0-9]+)$/, it.name + '-$1') : '<none>';
      kv('Name', it.name);
      kv('Namespace', it.ns);
      kv('CreationTimestamp', fullTime(it.createdAt));
      kv('Labels', 'app=' + it.name);
      kv('Selector', 'app=' + it.name);
      kv('Replicas', it.replicas + ' desired | ' + it.replicas + ' updated | ' + pods.length + ' total | ' + ready + ' available | ' + Math.max(0, it.replicas - ready) + ' unavailable');
      kv('StrategyType', 'RollingUpdate');
      kv('MinReadySeconds', '0');
      L.push('Pod Template:');
      L.push('  Labels:  app=' + it.name);
      L.push('  Containers:');
      L.push('   ' + it.name + ':');
      L.push('    Image:      ' + (it.imageRef || ('lens/' + it.image + ':latest')));
      L.push('    Port:       ' + (it.port ? it.port + '/TCP' : '<none>'));
      var env2 = envArray(it.env);
      if (env2.length) { L.push('    Environment:'); env2.forEach(function (e) { L.push('      ' + e.name + ':  ' + e.value); }); }
      else L.push('    Environment:  <none>');
      L.push('Conditions:');
      L.push('  Type           Status  Reason');
      L.push('  Available      ' + (ready >= Math.min(1, it.replicas) && (it.replicas === 0 || ready > 0) ? 'True ' : 'False') + '   ' + (ready > 0 || it.replicas === 0 ? 'MinimumReplicasAvailable' : 'MinimumReplicasUnavailable'));
      L.push('  Progressing    True    NewReplicaSetAvailable');
      L.push('OldReplicaSets:  <none>');
      L.push('NewReplicaSet:   ' + (replicaset === '<none>' ? '<none>' : replicaset + ' (' + ready + '/' + it.replicas + ' replicas created)'));
      L.push('Pods Statuses:   ' + ready + ' Running / ' + Math.max(0, pods.length - ready) + ' Waiting / 0 Succeeded / 0 Failed');
      L.push(eventsBlock(eventsFor(st, ['deployment/' + it.name]), nowMs));
      return L.join('\n');
    }
    if (kind === 'services') {
      var eps = (it.endpoints || []).map(function (e) { return e.pod + ':' + e.port; }).join(',');
      kv('Name', it.name);
      kv('Namespace', it.ns);
      kv('Labels', '<none>');
      kv('Annotations', '<none>');
      kv('Selector', 'app=' + (it.depName || it.name));
      kv('Type', it.type || 'ClusterIP');
      kv('IP', it.clusterIP || '<none>');
      kv('Port', '<unset>  ' + it.port + '/TCP');
      kv('TargetPort', it.targetPort + '/TCP');
      kv('Endpoints', eps || '<none>');
      kv('Session Affinity', 'None');
      L.push(eventsBlock(eventsFor(st, ['service/' + it.name]), nowMs));
      return L.join('\n');
    }
    if (kind === 'namespaces') {
      kv('Name', it.name);
      kv('Labels', 'kubernetes.io/metadata.name=' + it.name);
      kv('Status', C.green + 'Active' + C.reset);
      return L.join('\n');
    }
    if (kind === 'nodes') {
      kv('Name', it.name);
      kv('Roles', (it.roles || ['worker']).join(', '));
      var labels = it.labels || {};
      L.push('Labels:           ' + Object.keys(labels).map(function (k) { return k + '=' + labels[k]; }).join('\n                  '));
      var taints = it.taints || [];
      if (taints.length) L.push('Taints:           ' + taints.map(function (t) { return t.key + (t.value ? '=' + t.value : '') + ':' + t.effect; }).join('\n                  '));
      else L.push('Taints:           <none>');
      if (it.unschedulable) L.push('Unschedulable:    true');
      L.push('Node Info:');
      var ni = it.nodeInfo || {};
      L.push('  Operating System:   ' + (ni.operatingSystem || 'linux'));
      L.push('  Architecture:       ' + (ni.architecture || 'amd64'));
      L.push('  Container Runtime:  ' + (ni.containerRuntimeVersion || 'containerd://1.7.13'));
      L.push('  Kubelet Version:    ' + (ni.kubeletVersion || 'v1.31.0-lenslite'));
      L.push('  OS Image:           ' + (ni.osImage || 'Ubuntu 24.04.2 LTS'));
      L.push('  Kernel Version:     ' + (ni.kernelVersion || '6.8.0-lenslite'));
      L.push('Addresses:');
      (it.addresses || []).forEach(function (a) { L.push('  ' + a.type + ':  ' + a.address); });
      var cap = it.capacity || {}, alloc = it.allocatable || cap;
      L.push('Capacity:');
      Object.keys(cap).forEach(function (k) { L.push('  ' + k + ':  ' + cap[k]); });
      L.push('Allocatable:');
      Object.keys(alloc).forEach(function (k) { L.push('  ' + k + ':  ' + alloc[k]); });
      var u = it.usage || null;
      if (u) {
        L.push('Non-terminated Pods:          (' + (u.pods || 0) + ' in total)');
        L.push('  Namespace   Name   CPU Requests   CPU Limits   Memory Requests   Memory Limits');
        (st.pods || []).filter(function (pp) { return pp.nodeName === it.name; }).forEach(function (pp) {
          var r = pp.resources || {};
          L.push('  ' + pad(pp.ns || 'default', 12) + pad(pp.name, 34) + pad((r.cpu || '100m') + ' (' + (r.cpuPct || 0) + '%)', 15) + pad((r.cpu || '100m') + ' (' + (r.cpuPct || 0) + '%)', 13) + pad((r.memory || '128Mi') + ' (' + (r.memPct || 0) + '%)', 18) + ((r.memory || '128Mi') + ' (' + (r.memPct || 0) + '%)'));
        });
      }
      L.push('Conditions:');
      L.push('  Type                 Status  Reason');
      (it.conditions || []).forEach(function (c) {
        L.push('  ' + pad(c.type, 21) + pad(c.status, 8) + (c.reason || ''));
      });
      return L.join('\n');
    }
    if (kind === 'pvcs') {
      kv('Name', it.name);
      kv('Namespace', it.ns);
      kv('StorageClass', it.storageClass || 'standard');
      kv('Status', it.status || 'Bound');
      kv('Volume', it.volumeName || '-');
      kv('Labels', 'app=' + (it.depName || it.name));
      kv('Annotations', 'volume.kubernetes.io/storage-provisioner: ' + (it.provisioner || 'rancher.io/local-path'));
      kv('Finalizers', 'kubernetes.io/pvc-protection');
      kv('Capacity', it.capacity || '1Gi');
      kv('Access Modes', (it.accessModes || ['ReadWriteOnce']).join(', '));
      kv('VolumeMode', 'Filesystem');
      kv('Used By', (it.usedBy || []).length ? (it.usedBy || []).join(', ') : '<none>');
      kv('Events', '<none>');
      return L.join('\n');
    }
    if (kind === 'pvs') {
      kv('Name', it.name);
      kv('Labels', 'app=' + (it.claimName || it.name));
      kv('Annotations', 'pv.kubernetes.io/provisioned-by: ' + (it.provisioner || 'rancher.io/local-path'));
      kv('Finalizers', 'kubernetes.io/pv-protection');
      kv('StorageClass', it.storageClass || 'standard');
      kv('Status', it.status || 'Bound');
      kv('Claim', it.claimName ? (it.claimNs || 'default') + '/' + it.claimName : '<none>');
      kv('Reclaim Policy', it.reclaimPolicy || 'Delete');
      kv('Access Modes', (it.accessModes || ['ReadWriteOnce']).join(', '));
      kv('VolumeMode', 'Filesystem');
      kv('Capacity', it.capacity || '1Gi');
      return L.join('\n');
    }
    if (kind === 'storageclasses') {
      kv('Name', it.name + (it.isDefault ? ' (default)' : ''));
      kv('IsDefaultClass', it.isDefault ? 'Yes' : 'No');
      kv('Annotations', 'storageclass.kubernetes.io/is-default-class: ' + (it.isDefault ? 'true' : 'false'));
      kv('Provisioner', it.provisioner || 'rancher.io/local-path');
      kv('ReclaimPolicy', it.reclaimPolicy || 'Delete');
      kv('VolumeBindingMode', it.volumeBindingMode || 'WaitForFirstConsumer');
      kv('AllowVolumeExpansion', it.allowVolumeExpansion ? 'True' : 'False');
      kv('Events', '<none>');
      return L.join('\n');
    }
    if (kind === 'events') {
      var ev = eventManifest(it, st.ns);
      kv('Name', it.id);
      kv('Namespace', st.ns);
      kv('Type', it.kind || 'Normal');
      kv('Reason', it.reason || '-');
      kv('Object', it.obj || '-');
      kv('First Seen', fullTime(it.ts));
      kv('Last Seen', fullTime(it.ts));
      kv('Message', it.msg || '');
      return L.join('\n');
    }
    if (kind === 'serviceaccounts') {
      kv('Name', it.name);
      kv('Namespace', it.ns);
      kv('Labels', '<none>');
      kv('Annotations', '<none>');
      L.push('Image pull secrets:  <none>');
      L.push('Mountable secrets:   ' + ((it.secrets || []).join(', ') || '<none>'));
      L.push('Tokens:              ' + ((it.secrets || []).join(', ') || '<none>'));
      return L.join('\n');
    }
    if (kind === 'secrets') {
      kv('Name', it.name);
      kv('Namespace', it.ns);
      kv('Labels', '<none>');
      kv('Annotations', Object.keys(it.annotations || {}).map(function (k) { return k + '=' + it.annotations[k]; }).join(',') || '<none>');
      kv('Type', it.type || 'Opaque');
      var dataKeys = Object.keys(it.data || {});
      L.push('Data');
      L.push('====');
      if (!dataKeys.length) L.push('<none>');
      dataKeys.forEach(function (k) { L.push(k + ':  ' + String(it.data[k] || '').length + ' bytes'); });
      return L.join('\n');
    }
    if (kind === 'configmaps') {
      kv('Name', it.name);
      kv('Namespace', it.ns);
      kv('Labels', '<none>');
      kv('Annotations', '<none>');
      var cmKeys = Object.keys(it.data || {});
      L.push('Data');
      L.push('====');
      if (!cmKeys.length) L.push('<none>');
      cmKeys.forEach(function (k) { L.push(k + ':  ' + String(it.data[k]).slice(0, 200)); });
      return L.join('\n');
    }
    if (kind === 'clusterroles' || kind === 'roles') {
      kv('Name', it.name);
      if (kind === 'roles') kv('Namespace', it.ns);
      kv('Labels', Object.keys(it.labels || {}).map(function (k) { return k + '=' + it.labels[k]; }).join(',') || '<none>');
      kv('Annotations', '<none>');
      L.push('PolicyRule:');
      (it.rules || []).forEach(function (r) {
        L.push('  Resources  Non-Resource URLs  Resource Names  Verbs');
        L.push('  ' + ((r.resources || ['*']).join(',')) + '  ' + ((r.nonResourceURLs || []).join(',')) + '  ' + ((r.resourceNames || []).join(',')) + '  [' + ((r.verbs || []).join(' ')) + ']');
      });
      if (!(it.rules || []).length) L.push('  <none>');
      return L.join('\n');
    }
    if (kind === 'clusterrolebindings' || kind === 'rolebindings') {
      kv('Name', it.name);
      if (kind === 'rolebindings') kv('Namespace', it.ns);
      kv('Labels', '<none>');
      kv('Annotations', '<none>');
      var rr = it.roleRef || {};
      kv('Role', (rr.kind || 'ClusterRole') + '/' + (rr.name || ''));
      L.push('Subjects:');
      (it.subjects || []).forEach(function (su) {
        L.push('  ' + (su.kind || 'ServiceAccount'));
        L.push('    Name:       ' + (su.name || ''));
        if (su.namespace) L.push('    Namespace:  ' + su.namespace);
      });
      if (!(it.subjects || []).length) L.push('  <none>');
      return L.join('\n');
    }
    if (kind === 'validatingwebhookconfigurations' || kind === 'mutatingwebhookconfigurations') {
      kv('Name', it.name);
      kv('Labels', '<none>');
      kv('Annotations', '<none>');
      L.push('Webhooks:');
      (it.webhooks || []).forEach(function (w, i) {
        var cc = w.clientConfig || {};
        L.push('  ' + (i + 1) + '.');
        L.push('    Name:                    ' + (w.name || ''));
        L.push('    Client Config:           ' + (cc.url || (cc.service ? 'service/' + cc.service.namespace + '/' + cc.service.name : '<none>')));
        L.push('    Failure Policy:          ' + (w.failurePolicy || 'Fail'));
        L.push('    Side Effects:            ' + (w.sideEffects || 'None'));
        L.push('    Admission Review Versions: ' + JSON.stringify(w.admissionReviewVersions || ['v1']));
        L.push('    Rules:');
        (w.rules || []).forEach(function (r) {
          L.push('      Resources:  ' + ((r.resources || ['*']).join(',')));
          L.push('      Operations: ' + ((r.operations || ['*']).join(',')));
        });
      });
      if (!(it.webhooks || []).length) L.push('  <none>');
      return L.join('\n');
    }
    if (kind === 'certificates' || kind === 'certificaterequests' || kind === 'issuers' || kind === 'clusterissuers') {
      kv('Name', it.name);
      if (it.ns) kv('Namespace', it.ns);
      var cmConds = (it.status && it.status.conditions) || [];
      cmConds.forEach(function (c) {
        L.push('Condition ' + (c.type || '') + ' ' + (c.status || '') + ' ' + (c.reason || '') + ' ' + (c.message || ''));
      });
      if (kind === 'certificates') {
        var cref = (it.spec && it.spec.issuerRef) || {};
        kv('Secret Name', (it.spec && it.spec.secretName) || '<none>');
        kv('Issuer', (cref.kind || 'Issuer') + '/' + (cref.name || ''));
        kv('DNS Names', ((it.spec && it.spec.dnsNames) || []).join(', ') || '<none>');
        kv('Not After', (it.status && it.status.notAfter) || '<none>');
        kv('Renewal Time', (it.status && it.status.renewalTime) || '<none>');
        kv('Revision', String((it.status && it.status.revision) || 0));
      }
      else if (kind === 'issuers' || kind === 'clusterissuers') {
        kv('Type', (it.spec && it.spec.ca) ? 'ca' : (it.spec && it.spec.acme) ? 'acme' : (it.spec && it.spec.selfSigned != null) ? 'selfSigned' : 'unknown');
      }
      else if (kind === 'certificaterequests') {
        var rref = (it.spec && it.spec.issuerRef) || {};
        kv('Issuer', (rref.kind || 'Issuer') + '/' + (rref.name || ''));
        kv('DNS Names', ((it.spec && it.spec.dnsNames) || []).join(', ') || '<none>');
      }
      return L.join('\n');
    }
    return JSON.stringify(it);
  };

  P.kubeDescribe = async function (args) {
    var p = parseArgs(args, {});
    if (p.flags.help) { this.line(cmdHelp('describe')); return 0; }
    var pos = p._.slice();
    var typeTok = pos.shift() || '';
    if (!typeTok) throw new KErr("error: You must specify the type of resource to describe. See 'kubectl describe --help'.");
    var name = null;
    if (typeTok.indexOf('/') >= 0) { var sp = splitType(typeTok); typeTok = sp.type; name = sp.name; }
    if (!name && pos.length) name = pos.shift();
    var kind = kindOf(typeTok);
    if (!kind) throw new KErr('error: the server doesn\'t have a resource type "' + typeTok + '"');
    var info = await this.nsInfo(p.flags);
    var ctx = { st: info.st, ns: info.ns, all: info.all, nowMs: Date.now(), single: !!name };
    var items = this.collect(kind, ctx, name);
    if (name && !items.length) throw new KErr('Error from server (NotFound): ' + pluralName(kind) + ' "' + name + '" not found');
    if (!items.length) { this.line(info.all ? 'No resources found' : 'No resources found in ' + info.ns + ' namespace.'); return 0; }
    var blocks = items.map(function (it) { return this.describeOne(kind, it, ctx); }, this);
    this.raw(blocks.join('\n\n').replace(/\n+$/, '') + '\n');
    return 0;
  };

  /* ---------- logs ---------- */
  P.kubeLogs = async function (args) {
    var p = parseArgs(args, { f: 'follow' });
    var f = p.flags;
    if (f.help) { this.line(cmdHelp('logs')); return 0; }
    if (f.selector) throw new KErr('error: -l/--selector is not supported by the Vision kubectl shim');
    var target = p._[0] || '';
    if (!target) throw new KErr("error: expected 'logs [-f] [-n NAMESPACE] (POD | TYPE/NAME)'. Required resource not specified.");
    var info = await this.nsInfo(f);
    var st = info.st, ns = info.ns;
    var pod = null;
    if (target.indexOf('/') >= 0) {
      var sp = splitType(target);
      var k = kindOf(sp.type);
      if (k === 'deployments') {
        var dep = st.deployments.filter(function (d) { return d.ns === ns && d.name === sp.name; })[0];
        if (!dep) throw new KErr('Error from server (NotFound): deployments.apps "' + sp.name + '" not found');
        var pods = st.pods.filter(function (x) { return x.ns === ns && x.depId === dep.id && x.status !== 'Terminating'; })
          .sort(function (a, b) { return (b.ready ? 1 : 0) - (a.ready ? 1 : 0) || (b.createdAt || 0) - (a.createdAt || 0); });
        if (!pods.length) throw new KErr('error: deployment "' + sp.name + '" has no pods in namespace "' + ns + '"');
        pod = pods[0];
      } else if (k === 'pods') {
        pod = st.pods.filter(function (x) { return x.ns === ns && x.name === sp.name; })[0];
        if (!pod) throw new KErr('Error from server (NotFound): pods "' + sp.name + '" not found');
      } else throw new KErr('error: kubectl logs supports pods and deployments in Vision — try "kubectl logs ' + target + '" with a pod name');
    } else {
      pod = st.pods.filter(function (x) { return x.ns === ns && x.name === target; })[0];
      if (!pod) throw new KErr('Error from server (NotFound): pods "' + target + '" not found');
    }
    var tail = null;
    if (f.tail != null) {
      if (!/^\d+$/.test(String(f.tail))) throw new KErr('error: invalid value for --tail: "' + f.tail + '"');
      tail = parseInt(f.tail, 10);
    }
    var follow = !!f.follow || !!f.watch;
    await this.streamPodLogs(ns, pod.name, follow, tail);
    return 0;
  };

  P.streamPodLogs = async function (ns, podName, follow, tail) {
    var seen = null, lastLine = null;
    var startedAt = Date.now();
    while (true) {
      var res = await this.host.call('logs', { ns: ns, name: podName });
      if (!res || !res.ok) {
        if (seen === null) throw new KErr((res && res.message) || ('Error from server (NotFound): pods "' + podName + '" not found'));
        this.line(C.yellow + 'pod "' + podName + '" was deleted — log stream ended' + C.reset);
        return;
      }
      var lines = res.lines || [];
      if (seen === null) {
        var initial = tail == null ? lines.slice() : (tail === 0 ? [] : lines.slice(-tail));
        initial.forEach(function (l) { this.line(l); }, this);
        seen = lines.length;
        lastLine = lines.length ? lines[lines.length - 1] : null;
        if (!follow) return;
      } else if (lines.length > seen) {
        lines.slice(seen).forEach(function (l) { this.line(l); }, this);
        seen = lines.length;
        lastLine = lines[lines.length - 1];
      } else if (lines.length === seen && lines.length && lastLine !== null && lines[lines.length - 1] !== lastLine) {
        /* The pod log ring buffer is full (600 lines) and wrapped: find the
           last line we printed and replay what follows it. */
        var idx = -1;
        for (var i = lines.length - 2; i >= 0; i--) { if (lines[i] === lastLine) { idx = i; break; } }
        var fresh = idx >= 0 ? lines.slice(idx + 1) : lines.slice(-1);
        fresh.forEach(function (l) { this.line(l); }, this);
        lastLine = lines[lines.length - 1];
      } else if (lines.length < seen) {
        seen = lines.length;
        lastLine = lines.length ? lines[lines.length - 1] : null;
      }
      if (this.cancelRequested) return;
      if (Date.now() - startedAt > 30 * 60 * 1000) return;
      await sleep(650);
    }
  };

  /* ---------- scale ---------- */
  P.kubeScale = async function (args) {
    var p = parseArgs(args, {});
    var f = p.flags, pos = p._.slice();
    if (f.help) { this.line(cmdHelp('scale')); return 0; }
    if (!pos.length) throw new KErr("error: expected 'scale deployment/NAME --replicas=N'");
    var targets = [], first = pos.shift();
    if (first.indexOf('/') >= 0) {
      pos.unshift(first);
      pos.forEach(function (t) { var sp = splitType(t); targets.push({ type: sp.type, name: sp.name }); });
    } else {
      pos.forEach(function (n) { targets.push({ type: first, name: n }); });
    }
    if (!targets.length || !targets[0].name) throw new KErr('error: resource name is required, e.g. kubectl scale deployment/web --replicas=3');
    if (f.replicas == null) throw new KErr('error: required flag(s) "replicas" not set');
    var rawRep = String(f.replicas);
    if (!/^\d+$/.test(rawRep)) throw new KErr('error: invalid replicas "' + rawRep + '": must be a non-negative integer');
    var replicas = parseInt(rawRep, 10);
    var info = await this.nsInfo(f);
    var code = 0;
    for (var i = 0; i < targets.length; i++) {
      var tg = targets[i];
      var kind = kindOf(tg.type);
      if (!kind) throw new KErr('error: the server doesn\'t have a resource type "' + tg.type + '"');
      if (kind !== 'deployments') throw new KErr('error: Vision can only scale deployments (' + pluralName(kind) + ' are managed by the console)');
      if (!tg.name) { this.error('error: resource name is required'); code = 1; continue; }
      var dep = info.st.deployments.filter(function (d) { return d.ns === info.ns && d.name === tg.name; })[0];
      if (!dep) { this.error('Error from server (NotFound): deployments.apps "' + tg.name + '" not found'); code = 1; continue; }
      if (dep.replicas !== replicas) {
        var res = await this.host.call('scale', { ns: info.ns, name: tg.name, replicas: replicas });
        if (!res || !res.ok) { this.error((res && res.message) || 'error: scale failed'); code = 1; continue; }
      }
      this.line('deployment.apps/' + tg.name + ' scaled');
    }
    return code;
  };

  /* ---------- apply ---------- */
  P.kubeApply = async function (args) {
    var p = parseArgs(args, { f: 'file' });
    var f = p.flags, pos = p._;
    if (f.help) { this.line(cmdHelp('apply')); return 0; }
    if (f['dry-run']) throw new KErr('error: --dry-run is not supported by the Vision kubectl shim');
    var file = f.file || pos[0];
    if (!file || file === true) throw new KErr('error: must specify one of -f and -k');
    await this.nsInfo(f);
    var abs = this.resolve(String(file));
    var text = this.host.fs.read(abs);
    if (text == null) throw new KErr('error: the path "' + file + '" does not exist');
    var res = await this.host.call('apply', { yaml: text, ns: f.namespace ? String(f.namespace) : null });
    var messages = (res && res.messages) || [], results = (res && res.results) || [];
    messages.forEach(function (m) {
      if (m.kind === 'err') this.line(C.red + 'Error: ' + m.msg + C.reset);
      else if (m.kind === 'warn') this.line(C.yellow + 'Warning: ' + m.msg + C.reset);
      else this.line(m.msg);
    }, this);
    results.forEach(function (r) {
      var suffix = r.action === 'created' ? C.green + 'created' + C.reset : r.action === 'configured' ? C.yellow + 'configured' + C.reset : C.dim + 'unchanged' + C.reset;
      this.line((r.kind === 'deployment' ? 'deployment.apps' : r.kind) + '/' + r.name + ' ' + suffix);
    }, this);
    return results.length ? 0 : 1;
  };

  /* ---------- delete ---------- */
  P.kubeDelete = async function (args) {
    var p = parseArgs(args, {});
    var f = p.flags, pos = p._.slice();
    if (f.help) { this.line(cmdHelp('delete')); return 0; }
    if (f.file || f.f) throw new KErr('error: kubectl delete -f is not supported in Vision — name the resource, e.g. kubectl delete deployment/web');
    if (!pos.length) throw new KErr('error: resource(s) were provided, but no name was specified.');
    var targets = [], first = pos.shift();
    if (first.indexOf('/') >= 0) {
      pos.unshift(first);
      pos.forEach(function (t) { var sp = splitType(t); targets.push({ type: sp.type, name: sp.name }); });
    } else {
      if (!pos.length) throw new KErr('error: resource name is required, e.g. kubectl delete pod <name> or kubectl delete pod/<name>');
      pos.forEach(function (n) { targets.push({ type: first, name: n }); });
    }
    var info = await this.nsInfo(f);
    var ignore = !!f['ignore-not-found'];
    var code = 0;
    for (var i = 0; i < targets.length; i++) {
      var tg = targets[i];
      var kind = kindOf(tg.type);
      if (!kind) { this.error('error: the server doesn\'t have a resource type "' + tg.type + '"'); code = 1; continue; }
      if (kind === 'events' || kind === 'namespaces' || kind === 'pvs') { this.error('error: ' + pluralName(kind) + ' cannot be deleted directly — delete the PersistentVolumeClaim instead'); code = 1; continue; }
      if (!tg.name) { this.error('error: resource name is required'); code = 1; continue; }
      var singleMap = { pods: 'pod', deployments: 'deployment', services: 'service', pvcs: 'pvc', nodes: 'node', storageclasses: 'storageclass', serviceaccounts: 'serviceaccount', secrets: 'secret', configmaps: 'configmap', clusterroles: 'clusterrole', roles: 'role', clusterrolebindings: 'clusterrolebinding', rolebindings: 'rolebinding', validatingwebhookconfigurations: 'validatingwebhookconfiguration', mutatingwebhookconfigurations: 'mutatingwebhookconfiguration', certificates: 'certificate', certificaterequests: 'certificaterequest', issuers: 'issuer', clusterissuers: 'clusterissuer' };
      var single = singleMap[kind] || null;
      var res = await this.host.call('delete', { ns: info.ns, kind: single, name: tg.name });
      if (res && res.ok) this.line(resourceTitle(kind) + ' "' + tg.name + '" deleted');
      else if (ignore) { /* --ignore-not-found */ }
      else { this.error((res && res.message) || ('Error from server (NotFound): ' + pluralName(kind) + ' "' + tg.name + '" not found')); code = 1; }
    }
    return code;
  };

  /* ---------- create / expose ---------- */
  P.kubeCreate = async function (args) {
    var p = parseArgs(args, {});
    var f = p.flags, pos = p._.slice();
    if (f.help) { this.line(cmdHelp('create')); return 0; }
    var what = (pos.shift() || '').toLowerCase();
    var requireName = function (name, kind) {
      if (!name) throw new KErr('error: NAME is required for create ' + kind);
      if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(name)) throw new KErr('error: invalid ' + kind + ' name "' + name + '": use lowercase letters, digits and dashes');
    };
    if (what === 'deployment' || what === 'deploy') {
      var name = pos.shift() || '';
      if (!name) throw new KErr('error: NAME is required for create deployment');
      if (!/^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$/.test(name)) throw new KErr('error: invalid deployment name "' + name + '": use lowercase letters, digits and dashes (max 40)');
      var info = await this.nsInfo(f);
      if (info.st.deployments.some(function (d) { return d.ns === info.ns && d.name === name; })) throw new KErr('Error from server (AlreadyExists): deployments.apps "' + name + '" already exists');
      var rawImage = f.image != null ? String(f.image) : '';
      if (!rawImage) throw new KErr('error: required flag(s) "image" not set');
      var imageId = imageKey(rawImage);
      var img = info.st.images.filter(function (i) { return i.id === imageId; })[0];
      if (!img) throw new KErr('error: image "' + rawImage + '" is not available in Vision (supported: ' + info.st.images.map(function (i) { return i.id; }).join(', ') + ')');
      var repRaw = f.replicas != null ? String(f.replicas) : '1';
      if (!/^\d+$/.test(repRaw)) throw new KErr('error: --replicas must be a non-negative integer');
      var portRaw = f.port != null ? String(f.port) : String(img.port || 3000);
      if (!/^\d+$/.test(portRaw) || parseInt(portRaw, 10) < 1 || parseInt(portRaw, 10) > 65535) throw new KErr('error: --port must be between 1 and 65535');
      var res = await this.host.call('create-deployment', { ns: info.ns, name: name, image: imageId, replicas: parseInt(repRaw, 10), port: parseInt(portRaw, 10) });
      if (!res || !res.ok) throw new KErr((res && res.message) || 'error: the deployment could not be created');
      this.line('deployment.apps/' + name + ' created');
      return 0;
    }
    if (what === 'namespace' || what === 'ns') {
      var nsName = pos.shift() || '';
      requireName(nsName, 'namespace');
      var rns = await this.host.call('create-namespace', { name: nsName });
      if (!rns || !rns.ok) throw new KErr((rns && rns.message) || 'error: namespace could not be created');
      this.line('namespace/' + nsName + ' created');
      return 0;
    }
    if (what === 'serviceaccount' || what === 'sa') {
      var saName = pos.shift() || '';
      requireName(saName, 'serviceaccount');
      var infoSa = await this.nsInfo(f);
      var rsa = await this.host.call('create-sa', { ns: infoSa.ns, name: saName });
      if (!rsa || !rsa.ok) throw new KErr((rsa && rsa.message) || 'error: serviceaccount could not be created');
      this.line('serviceaccount/' + saName + ' created');
      return 0;
    }
    if (what === 'secret') {
      var sub = (pos.shift() || 'generic').toLowerCase();
      if (['generic', 'docker-registry', 'tls'].indexOf(sub) < 0) throw new KErr('error: unsupported secret subtype "' + sub + '" (supported: generic, docker-registry, tls)');
      var secName = pos.shift() || '';
      requireName(secName, 'secret');
      var infoSec = await this.nsInfo(f);
      var data = {};
      multiFlags(args, 'from-literal').forEach(function (kv) {
        var i = kv.indexOf('=');
        if (i < 1) throw new KErr('error: invalid --from-literal "' + kv + '" (expected key=value)');
        data[kv.slice(0, i)] = kv.slice(i + 1);
      });
      multiFlags(args, 'from-file').forEach(function (spec) {
        var i = spec.indexOf('=');
        var key = i > 0 ? spec.slice(0, i) : spec.split('/').pop();
        var file = i > 0 ? spec.slice(i + 1) : spec;
        var abs = this.resolve(file);
        var text = this.host.fs.read(abs);
        if (text == null) throw new KErr('error: the path "' + file + '" does not exist');
        data[key] = text;
      }.bind(this));
      if (!Object.keys(data).length) throw new KErr('error: at least one of --from-literal or --from-file is required');
      var secType = f.type != null ? String(f.type) : (sub === 'tls' ? 'kubernetes.io/tls' : sub === 'docker-registry' ? 'kubernetes.io/dockerconfigjson' : 'Opaque');
      var rsec = await this.host.call('create-secret', { ns: infoSec.ns, name: secName, type: secType, stringData: data });
      if (!rsec || !rsec.ok) throw new KErr((rsec && rsec.message) || 'error: secret could not be created');
      this.line('secret/' + secName + ' created');
      return 0;
    }
    if (what === 'configmap' || what === 'cm') {
      var cmName = pos.shift() || '';
      requireName(cmName, 'configmap');
      var infoCm = await this.nsInfo(f);
      var cmData = {};
      multiFlags(args, 'from-literal').forEach(function (kv) {
        var i = kv.indexOf('=');
        if (i < 1) throw new KErr('error: invalid --from-literal "' + kv + '" (expected key=value)');
        cmData[kv.slice(0, i)] = kv.slice(i + 1);
      });
      multiFlags(args, 'from-file').forEach(function (spec) {
        var i = spec.indexOf('=');
        var key = i > 0 ? spec.slice(0, i) : spec.split('/').pop();
        var file = i > 0 ? spec.slice(i + 1) : spec;
        var abs = this.resolve(file);
        var text = this.host.fs.read(abs);
        if (text == null) throw new KErr('error: the path "' + file + '" does not exist');
        cmData[key] = text;
      }.bind(this));
      var rcm = await this.host.call('create-configmap', { ns: infoCm.ns, name: cmName, data: cmData });
      if (!rcm || !rcm.ok) throw new KErr((rcm && rcm.message) || 'error: configmap could not be created');
      this.line('configmap/' + cmName + ' created');
      return 0;
    }
    if (what === 'role' || what === 'clusterrole') {
      var roleName = pos.shift() || '';
      requireName(roleName, what);
      var infoRole = await this.nsInfo(f);
      var verbs = splitCommaList(f.verb);
      var resources = splitCommaList(f.resource);
      if (!verbs.length || !resources.length) throw new KErr('error: --verb and --resource are required');
      var apiGroups = f['api-group'] != null ? splitCommaList(String(f['api-group'])) : [''];
      var roleRules = [{ apiGroups: apiGroups, resources: resources, verbs: verbs }];
      var rrole = what === 'role'
        ? await this.host.call('create-role', { ns: infoRole.ns, name: roleName, rules: roleRules })
        : await this.host.call('create-clusterrole', { ns: infoRole.ns, name: roleName, rules: roleRules });
      if (!rrole || !rrole.ok) throw new KErr((rrole && rrole.message) || 'error: ' + what + ' could not be created');
      this.line((what === 'role' ? 'role.rbac.authorization.k8s.io/' : 'clusterrole.rbac.authorization.k8s.io/') + roleName + ' created');
      return 0;
    }
    if (what === 'rolebinding' || what === 'clusterrolebinding') {
      var rbName = pos.shift() || '';
      requireName(rbName, what);
      var infoRb = await this.nsInfo(f);
      var isCluster = what === 'clusterrolebinding';
      var refName = f.clusterrole != null ? String(f.clusterrole) : (f.role != null ? String(f.role) : '');
      if (!refName) throw new KErr('error: --clusterrole or --role is required');
      var refKind = f.clusterrole != null ? 'ClusterRole' : 'Role';
      if (isCluster && refKind !== 'ClusterRole') throw new KErr('error: ClusterRoleBinding requires --clusterrole');
      var subjects = [];
      multiFlags(args, 'serviceaccount').forEach(function (v) {
        var parts = String(v).split(':');
        var sname = parts.length > 1 ? parts[1] : parts[0];
        var sns = parts.length > 1 ? parts[0] : infoRb.ns;
        subjects.push({ kind: 'ServiceAccount', name: sname, namespace: sns });
      });
      multiFlags(args, 'user').forEach(function (v) { subjects.push({ kind: 'User', name: String(v), apiGroup: 'rbac.authorization.k8s.io' }); });
      multiFlags(args, 'group').forEach(function (v) { subjects.push({ kind: 'Group', name: String(v), apiGroup: 'rbac.authorization.k8s.io' }); });
      if (!subjects.length) throw new KErr('error: at least one of --serviceaccount, --user or --group is required');
      var roleRef = { apiGroup: 'rbac.authorization.k8s.io', kind: refKind, name: refName };
      var rrb = isCluster
        ? await this.host.call('create-clusterrolebinding', { ns: infoRb.ns, name: rbName, roleRef: roleRef, subjects: subjects })
        : await this.host.call('create-rolebinding', { ns: infoRb.ns, name: rbName, roleRef: roleRef, subjects: subjects });
      if (!rrb || !rrb.ok) throw new KErr((rrb && rrb.message) || 'error: binding could not be created');
      this.line((isCluster ? 'clusterrolebinding.rbac.authorization.k8s.io/' : 'rolebinding.rbac.authorization.k8s.io/') + rbName + ' created');
      return 0;
    }
    throw new KErr('error: Vision kubectl supports create deployment|namespace|serviceaccount|secret generic|configmap|role|clusterrole|rolebinding|clusterrolebinding (use "kubectl apply -f file" for other kinds)');
  };

  P.kubeExpose = async function (args) {
    var p = parseArgs(args, {});
    var f = p.flags, pos = p._.slice();
    if (f.help) { this.line(cmdHelp('expose')); return 0; }
    var typeTok = pos.shift() || '', depName = null;
    if (typeTok.indexOf('/') >= 0) { var sp = splitType(typeTok); typeTok = sp.type; depName = sp.name; }
    var kind = kindOf(typeTok);
    if (kind !== 'deployments') throw new KErr('error: Vision kubectl supports "kubectl expose deployment <name> --port=80" only');
    if (!depName) depName = pos.shift() || '';
    if (!depName) throw new KErr('error: deployment name is required');
    var info = await this.nsInfo(f);
    var dep = info.st.deployments.filter(function (d) { return d.ns === info.ns && d.name === depName; })[0];
    if (!dep) throw new KErr('Error from server (NotFound): deployments.apps "' + depName + '" not found');
    var name = f.name != null ? String(f.name) : dep.name;
    if (!/^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$/.test(name)) throw new KErr('error: invalid service name "' + name + '": use lowercase letters, digits and dashes (max 40)');
    if (info.st.services.some(function (s) { return s.ns === info.ns && s.name === name; })) throw new KErr('Error from server (AlreadyExists): services "' + name + '" already exists');
    var portRaw = f.port != null ? String(f.port) : '80';
    var targetRaw = f['target-port'] != null ? String(f['target-port']) : String(dep.port || 3000);
    if (!/^\d+$/.test(portRaw) || parseInt(portRaw, 10) < 1 || parseInt(portRaw, 10) > 65535) throw new KErr('error: --port must be between 1 and 65535');
    if (!/^\d+$/.test(targetRaw) || parseInt(targetRaw, 10) < 1 || parseInt(targetRaw, 10) > 65535) throw new KErr('error: --target-port must be between 1 and 65535');
    var type = f.type != null ? String(f.type) : 'ClusterIP';
    if (['ClusterIP', 'NodePort', 'LoadBalancer'].indexOf(type) < 0) throw new KErr('error: --type must be ClusterIP, NodePort or LoadBalancer');
    var res = await this.host.call('create-service', { ns: info.ns, name: name, depName: depName, port: parseInt(portRaw, 10), targetPort: parseInt(targetRaw, 10), type: type });
    if (!res || !res.ok) throw new KErr((res && res.message) || 'error: expose failed');
    this.line('service/' + name + ' exposed');
    return 0;
  };

  /* ---------- rollout ---------- */
  P.kubeRollout = async function (args) {
    var p = parseArgs(args, {});
    var f = p.flags, pos = p._.slice();
    if (f.help) { this.line(cmdHelp('rollout')); return 0; }
    var sub = (pos.shift() || '').toLowerCase();
    if (['restart', 'status', 'history'].indexOf(sub) < 0) throw new KErr('error: Vision kubectl supports "rollout restart|status|history deployment/<name>"');
    var typeTok = pos.shift() || '', name = null;
    if (typeTok.indexOf('/') >= 0) { var sp = splitType(typeTok); typeTok = sp.type; name = sp.name; }
    if (!name) name = pos.shift() || '';
    var kind = kindOf(typeTok);
    if (kind !== 'deployments') throw new KErr('error: rollout works on deployments, e.g. kubectl rollout restart deployment/web');
    if (!name) throw new KErr('error: deployment name is required');
    var info = await this.nsInfo(f);
    var dep = info.st.deployments.filter(function (d) { return d.ns === info.ns && d.name === name; })[0];
    if (!dep) throw new KErr('Error from server (NotFound): deployments.apps "' + name + '" not found');
    if (sub === 'restart') {
      var res = await this.host.call('restart', { ns: info.ns, name: name });
      if (!res || !res.ok) throw new KErr((res && res.message) || 'error: restart failed');
      this.line('deployment.apps/' + name + ' restarted');
    } else if (sub === 'status') {
      this.line('deployment "' + name + '" successfully rolled out');
    } else {
      this.line('deployment.apps/' + name);
      this.line('REVISION  CHANGE-CAUSE');
      this.line('1         <none>');
    }
    return 0;
  };

  /* ---------- config / cluster-info / version / api-resources ---------- */
  P.kubeConfig = async function (args) {
    var p = parseArgs(args, {});
    var f = p.flags, pos = p._.slice();
    var sub = (pos.shift() || '').toLowerCase();
    if (f.help || sub === '--help') { this.line(cmdHelp('config')); return 0; }
    var info = await this.nsInfo({});
    var asJson = String(f.output || '') === 'json';
    if (!sub || sub === 'view') {
      var obj = {
        apiVersion: 'v1', kind: 'Config', 'current-context': 'lenslite-local',
        clusters: [{ name: 'lenslite-local', cluster: { server: 'https://lenslite-local:6443' } }],
        contexts: [{ name: 'lenslite-local', context: { cluster: 'lenslite-local', namespace: info.ns, user: 'lens-developer' } }],
        users: [{ name: 'lens-developer', user: { token: '<redacted>' } }],
      };
      this.raw(asJson ? JSON.stringify(obj, null, 4) + '\n' : yamlDump(obj));
      return 0;
    }
    if (sub === 'current-context') { this.line('lenslite-local'); return 0; }
    if (sub === 'get-contexts') {
      this.printTable(['CURRENT', 'NAME', 'CLUSTER', 'AUTHINFO', 'NAMESPACE'], [['*', 'lenslite-local', 'lenslite-local', 'lens-developer', info.ns]]);
      return 0;
    }
    if (sub === 'use-context') {
      var ctxName = pos[0] || '';
      if (ctxName !== 'lenslite-local') throw new KErr('error: no context exists with the name: "' + ctxName + '"');
      this.line('Switched to context "lenslite-local".');
      return 0;
    }
    if (sub === 'set-context') {
      var target = pos[0] || 'lenslite-local';
      if (target !== 'lenslite-local') throw new KErr('error: cannot modify context "' + target + '": only "lenslite-local" exists in Vision');
      if (f.namespace == null) { this.line('Context "' + target + '" modified.'); return 0; }
      var ns = String(f.namespace);
      if (info.st.namespaces.indexOf(ns) < 0) throw new KErr('error: no namespace "' + ns + '" exists (available: ' + info.st.namespaces.join(', ') + ')');
      var res = await this.host.call('set-namespace', { ns: ns });
      if (!res || !res.ok) throw new KErr((res && res.message) || ('error: no namespace "' + ns + '"'));
      this.line('Context "' + target + '" modified.');
      return 0;
    }
    throw new KErr('error: unknown config subcommand "' + sub + '". Try: current-context, get-contexts, view, set-context, use-context');
  };

  P.printTable = function (headers, rows) { this.raw(table(headers, rows)); };

  /* ---------- top ---------- */
  P.kubeTop = async function (args) {
    var p = parseArgs(args, {});
    if (p.flags.help) { this.line('Display resource (CPU/memory) usage.\n\nExamples:\n  kubectl top nodes\n  kubectl top pods\n  kubectl top pod web-abcde'); return 0; }
    var pos = p._.slice();
    var what = (pos.shift() || '').toLowerCase();
    if (!what) throw new KErr("error: You must specify the type of resource to top. See 'kubectl top --help'.");
    var kind = kindOf(what);
    if (kind !== 'nodes' && kind !== 'pods') throw new KErr('error: Vision kubectl top supports nodes and pods');
    var info = await this.nsInfo(p.flags);
    var ctx = { st: info.st, ns: info.ns, all: info.all, nowMs: Date.now() };
    var name = pos[0] || null;
    if (kind === 'nodes') {
      var nodes = this.collect('nodes', ctx, name);
      if (name && !nodes.length) throw new KErr('Error from server (NotFound): nodes "' + name + '" not found');
      this.raw(table(['NAME', 'CPU(cores)', 'CPU%', 'MEMORY(bytes)', 'MEMORY%'], nodes.map(function (n) {
        var u = n.usage || {};
        return [n.name, (u.cpuMilli || 0) + 'm', Math.round(u.cpuPct || 0) + '%', fmtMemKube(u.memBytes || 0), Math.round(u.memPct || 0) + '%'];
      })));
      return 0;
    }
    var pods = this.collect('pods', ctx, name).filter(function (x) { return x.status !== 'Terminating'; });
    if (name && !pods.length) throw new KErr('Error from server (NotFound): pods "' + name + '" not found');
    this.raw(table((info.all ? ['NAMESPACE'] : []).concat(['NAME', 'CPU(cores)', 'MEMORY(bytes)']), pods.map(function (pp) {
      var base = [pp.name, (pp.cpuMilli != null ? pp.cpuMilli : 0) + 'm', fmtMemKube(pp.memBytes || 0)];
      return info.all ? [pp.ns].concat(base) : base;
    })));
    return 0;
  };
  function fmtMemKube(b) {
    if (b >= 1048576) return Math.round(b / 1048576) + 'Mi';
    if (b >= 1024) return Math.round(b / 1024) + 'Ki';
    return b + 'B';
  }

  P.kubeClusterInfo = async function (args) {
    var p = parseArgs(args, {});
    if (p.flags.help) { this.line(cmdHelp('cluster-info')); return 0; }
    var info = await this.nsInfo({});
    this.line('Kubernetes control plane is running at ' + C.cyan + 'https://lenslite-local:6443' + C.reset);
    this.line('CoreDNS is running at ' + C.cyan + 'https://lenslite-local:6443/api/v1/namespaces/kube-system/services/kube-dns:dns/proxy' + C.reset);
    if (info.st.meshUrl) this.line('Vision service mesh is serving at ' + C.cyan + info.st.meshUrl + C.reset);
    else this.line('Vision service mesh is starting…');
    var nodes = this.nodeList(info.st);
    var readyNodes = nodes.filter(function (n) { return (n.status || 'Ready') === 'Ready'; }).length;
    this.line('Cluster is running in the browser · ' + readyNodes + '/' + nodes.length + ' nodes ' + C.green + 'Ready' + C.reset + ' · ' + this.mode + ' runtime');
    return 0;
  };

  P.kubeVersion = async function (args) {
    var p = parseArgs(args, {});
    if (p.flags.help) { this.line(cmdHelp('version')); return 0; }
    var info = await this.nsInfo({});
    var obj = {
      clientVersion: { major: '1', minor: '31', gitVersion: 'v1.31.0-lenslite', platform: 'lenssh/' + this.mode },
      serverVersion: { major: '1', minor: '31', gitVersion: 'v1.31.0-lenslite', platform: 'browser/' + (info.st.mode || this.mode) },
    };
    if (p.flags.output === 'json') { this.raw(JSON.stringify(obj, null, 4) + '\n'); return 0; }
    if (p.flags.output === 'yaml') { this.raw(yamlDump(obj)); return 0; }
    if (p.flags.short || p.flags.client) { this.line('Client Version: v1.31.0-lenslite'); return 0; }
    this.line('Client Version: v1.31.0-lenslite');
    this.line('Kustomize Version: v5.4.2-lenslite');
    this.line('Server Version: v1.31.0-lenslite');
    this.line('Runtime: Vision browser runtime (in-page JavaScript engine + container runtime)');
    return 0;
  };

  P.kubeApiResources = async function (args) {
    var p = parseArgs(args, {});
    if (p.flags.help) { this.line(cmdHelp('api-resources')); return 0; }
    this.printTable(['NAME', 'SHORTNAMES', 'APIVERSION', 'NAMESPACED', 'KIND'], [
      ['pods', 'po', 'v1', 'true', 'Pod'],
      ['deployments', 'deploy', 'apps/v1', 'true', 'Deployment'],
      ['services', 'svc', 'v1', 'true', 'Service'],
      ['namespaces', 'ns', 'v1', 'false', 'Namespace'],
      ['events', 'ev', 'v1', 'true', 'Event'],
      ['nodes', 'no', 'v1', 'false', 'Node'],
      ['persistentvolumeclaims', 'pvc', 'v1', 'true', 'PersistentVolumeClaim'],
      ['persistentvolumes', 'pv', 'v1', 'false', 'PersistentVolume'],
      ['storageclasses', 'sc', 'storage.k8s.io/v1', 'false', 'StorageClass'],
      ['serviceaccounts', 'sa', 'v1', 'true', 'ServiceAccount'],
      ['secrets', '', 'v1', 'true', 'Secret'],
      ['configmaps', 'cm', 'v1', 'true', 'ConfigMap'],
      ['roles', '', 'rbac.authorization.k8s.io/v1', 'true', 'Role'],
      ['clusterroles', '', 'rbac.authorization.k8s.io/v1', 'false', 'ClusterRole'],
      ['rolebindings', '', 'rbac.authorization.k8s.io/v1', 'true', 'RoleBinding'],
      ['clusterrolebindings', '', 'rbac.authorization.k8s.io/v1', 'false', 'ClusterRoleBinding'],
      ['validatingwebhookconfigurations', 'vwc', 'admissionregistration.k8s.io/v1', 'false', 'ValidatingWebhookConfiguration'],
      ['mutatingwebhookconfigurations', 'mwc', 'admissionregistration.k8s.io/v1', 'false', 'MutatingWebhookConfiguration'],
      ['certificates', 'cert,certs', 'cert-manager.io/v1', 'true', 'Certificate'],
      ['certificaterequests', 'cr,crs', 'cert-manager.io/v1', 'true', 'CertificateRequest'],
      ['issuers', 'iss', 'cert-manager.io/v1', 'true', 'Issuer'],
      ['clusterissuers', 'ciss', 'cert-manager.io/v1', 'false', 'ClusterIssuer'],
      ['gatewayclasses', 'gc,gwc', 'gateway.networking.k8s.io/v1', 'false', 'GatewayClass'],
      ['gateways', 'gtw,gw', 'gateway.networking.k8s.io/v1', 'true', 'Gateway'],
      ['httproutes', 'hr', 'gateway.networking.k8s.io/v1', 'true', 'HTTPRoute'],
      ['grpcroutes', 'gr', 'gateway.networking.k8s.io/v1', 'true', 'GRPCRoute'],
      ['ciliumnetworkpolicies', 'cnp', 'cilium.io/v2', 'true', 'CiliumNetworkPolicy'],
      ['ciliumegressgatewaypolicies', 'cegp', 'cilium.io/v2', 'false', 'CiliumEgressGatewayPolicy'],
      ['cephclusters', 'cc', 'ceph.rook.io/v1', 'true', 'CephCluster'],
      ['cephblockpools', 'cbp', 'ceph.rook.io/v1', 'true', 'CephBlockPool'],
      ['cephfilesystems', 'cfs', 'ceph.rook.io/v1', 'true', 'CephFilesystem'],
      ['fcmingresses', 'fcmi', 'fcm.lenslite.io/v1', 'true', 'FcmIngress'],
      ['gitrepositories', 'gitrepo', 'source.toolkit.fluxcd.io/v1', 'true', 'GitRepository'],
      ['ocirepositories', 'ocirepo', 'source.toolkit.fluxcd.io/v1', 'true', 'OCIRepository'],
      ['helmrepositories', 'helmrepo', 'source.toolkit.fluxcd.io/v1', 'true', 'HelmRepository'],
      ['helmcharts', 'hc', 'source.toolkit.fluxcd.io/v1', 'true', 'HelmChart'],
      ['kustomizations', 'ks', 'kustomize.toolkit.fluxcd.io/v1', 'true', 'Kustomization'],
      ['helmreleases', 'hr', 'helm.toolkit.fluxcd.io/v2', 'true', 'HelmRelease'],
    ]);
    return 0;
  };

  /* ---------- help text ---------- */
  P.kubeHelp = function () {
    [
      C.bold + 'kubectl' + C.reset + ' controls the Vision cluster (a kubectl-compatible shim over the console state).',
      '',
      C.bold + C.cyan + 'Basic Commands' + C.reset,
      '  get          Display pods, deployments, services, pvc, pv, sc, namespaces, events, nodes or all',
      '  describe     Show detailed state of a pod, deployment, service, node, pvc, storageclass or namespace',
      '  create       Create a deployment from an image   (kubectl create deployment web --image=lens/hello-node:latest)',
      '  expose       Expose a deployment as a service     (kubectl expose deployment web --port=80)',
      '  delete       Delete a pod, deployment, service, pvc, node or storageclass',
      '',
      C.bold + C.cyan + 'Intermediate Commands' + C.reset,
      '  apply        Apply a manifest file                (kubectl apply -f manifests/greeter.yaml)',
      '  scale        Scale a deployment                   (kubectl scale deployment/web --replicas=3)',
      '  rollout      Restart a deployment                 (kubectl rollout restart deployment/web)',
      '  logs         Print (or follow with -f) pod logs   (kubectl logs deploy/web -f)',
      '',
      C.bold + C.cyan + 'Advanced Commands' + C.reset,
      '  config       View or switch the context namespace (kubectl config set-context --current --namespace=dev)',
      '  top          Show node or pod resource usage      (kubectl top nodes · kubectl top pods)',
      '  cluster-info Show the control plane and mesh URLs',
      '  version      Client and server versions',
      '  api-resources / api-versions',
      '',
      C.dim + 'Flags: -n/--namespace NS · -A/--all-namespaces · -o wide|json|yaml|name · --no-headers · -w/--watch · -f/--follow · --help' + C.reset,
      C.dim + 'Use "kubectl <command> --help" for details. "k" is an alias for "kubectl".' + C.reset,
    ].forEach(function (l) { this.line(l); }, this);
  };
  var CMD_HELP = {
    get: 'Display one or many resources.\n\nPrints a table of the most important information about the specified resources.\n\nExamples:\n  kubectl get pods\n  kubectl get deployments -n dev -o wide\n  kubectl get services --all-namespaces\n  kubectl get pod web-abcde -o yaml\n  kubectl get all\n\nOptions:\n  -n, --namespace string     Namespace to query\n  -A, --all-namespaces       Query all namespaces\n  -o, --output string        Output format: wide, json, yaml or name\n  -w, --watch                Re-render the table every second\n      --no-headers           Omit table headers',
    describe: 'Show details of a specific resource or group of resources.\n\nExamples:\n  kubectl describe pod web-abcde\n  kubectl describe deployment web\n  kubectl describe service web\n  kubectl describe nodes',
    logs: 'Print the logs for a container in a pod or a deployment.\n\nExamples:\n  kubectl logs web-abcde\n  kubectl logs deploy/web --tail=20\n  kubectl logs web-abcde -f\n\nOptions:\n  -f, --follow           Stream new log lines as they appear (Ctrl+C to stop)\n      --tail int         Lines of recent log to show\n  -n, --namespace string Namespace of the pod',
    scale: 'Set a new size for a deployment.\n\nExamples:\n  kubectl scale deployment/web --replicas=3\n  kubectl scale deploy/web --replicas=0 -n dev\n\nOptions:\n      --replicas int     Desired number of replicas\n  -n, --namespace string Namespace of the deployment',
    apply: 'Apply a configuration (Deployment and/or Service documents) from a YAML file.\n\nExamples:\n  kubectl apply -f manifests/greeter.yaml\n  kubectl apply -f manifests/worker.yaml -n dev\n\nOptions:\n  -f, --file string      File containing the manifest (YAML or JSON)\n  -n, --namespace string Namespace for documents without metadata.namespace',
    delete: 'Delete resources by type and name or type/name.\n\nExamples:\n  kubectl delete pod web-abcde\n  kubectl delete deployment/web\n  kubectl delete service web -n dev\n  kubectl delete pod web-abcde --ignore-not-found\n\nOptions:\n      --ignore-not-found Treat "not found" as success\n  -n, --namespace string Namespace of the resource',
    create: 'Create a deployment from a container image.\n\nExamples:\n  kubectl create deployment hello --image=lens/hello-node:latest\n  kubectl create deployment api --image=lens/api-node:latest --replicas=2 --port=3000\n\nOptions:\n      --image string     Image to run (hello-node, api-node, static-site, echo-server, worker, crashloop-demo, custom)\n      --replicas int     Replicas (default 1)\n      --port int         Container port\n  -n, --namespace string Namespace for the deployment',
    expose: 'Expose a deployment as a service on the mesh.\n\nExamples:\n  kubectl expose deployment web --port=80\n  kubectl expose deployment web --name=web-public --port=8080 --target-port=3000 --type=NodePort\n\nOptions:\n      --name string          Service name (defaults to the deployment name)\n      --port int             Service port (default 80)\n      --target-port int      Pod port (defaults to the container port)\n      --type string          ClusterIP, NodePort or LoadBalancer\n  -n, --namespace string     Namespace of the deployment',
    rollout: 'Manage a deployment rollout.\n\nExamples:\n  kubectl rollout restart deployment/web\n  kubectl rollout status deployment/web\n  kubectl rollout history deployment/web',
    config: 'Inspect or switch the kubectl context namespace.\n\nExamples:\n  kubectl config current-context\n  kubectl config view\n  kubectl config set-context --current --namespace=dev\n  kubectl config use-context lenslite-local',
    'cluster-info': 'Display the control plane, mesh URL and node health.',
    version: 'Print the client and server versions.\n\nOptions:\n  -o, --output string   json or yaml\n      --short           Client version only\n      --client          Client version only',
    'api-resources': 'Print the resource types this kubectl shim supports.',
  };
  function cmdHelp(name) {
    var key = String(name || '').toLowerCase();
    if (key === 'log') key = 'logs';
    if (key === 'deploy' || key === 'deployment') key = 'create';
    return CMD_HELP[key] || ('No help for "' + name + '" — run "kubectl --help" to see every command.');
  }
  P.kubeCmdHelp = function (name) { String(cmdHelp(name)).split('\n').forEach(function (l) { this.line(l); }, this); };

  /* ============================================================
     Completion (pure function: line + cursor + snapshot -> candidates)
     ============================================================ */
  var SHELL_COMMANDS = ['kubectl', 'k', 'help', 'node', 'ls', 'cat', 'echo', 'pwd', 'cd', 'export', 'env', 'history', 'clear', 'whoami', 'uname', 'which', 'date', 'exit'];
  var KUBECTL_COMMANDS = ['get', 'describe', 'logs', 'scale', 'apply', 'delete', 'create', 'expose', 'rollout', 'config', 'top', 'cluster-info', 'version', 'api-resources', 'api-versions', 'help'];
  var RESOURCE_TOKENS = ['pods', 'deployments', 'services', 'namespaces', 'events', 'nodes', 'pvc', 'pv', 'sc', 'storageclasses', 'all'];
  var KIND_TOKENS = ['pod', 'deployment', 'service', 'namespace', 'event', 'node', 'pvc', 'storageclass'];
  var OUTPUTS = ['wide', 'json', 'yaml', 'name'];
  var SVC_TYPES = ['ClusterIP', 'NodePort', 'LoadBalancer'];

  function startsWith(tok) { return function (c) { return String(c).indexOf(tok) === 0; }; }

  function complete(line, cursor, state) {
    var text = String(line || '');
    var pos = cursor == null ? text.length : cursor;
    var before = text.slice(0, pos);
    var m = before.match(/(\S*)$/) || [''];
    var tok = m[1];
    var start = pos - tok.length;
    var prefix = before.slice(0, start);
    var toks = [];
    try { toks = tokenize(prefix.trim()); } catch (e) { toks = prefix.trim().split(/\s+/).filter(Boolean); }
    var st = state || {};
    var names = {
      pods: (st.pods || []).map(function (p) { return p.name; }).sort(),
      deployments: (st.deployments || []).map(function (d) { return d.name; }).sort(),
      services: (st.services || []).map(function (s) { return s.name; }).sort(),
      namespaces: (st.namespaces || []).slice(),
      nodes: (st.nodes || []).map(function (n) { return n.name; }).sort(),
      pvcs: (st.pvcs || []).map(function (v) { return v.name; }).sort(),
      storageclasses: (st.storageClasses || []).map(function (v) { return v.name; }).sort(),
      images: (st.images || []).map(function (i) { return i.id; }),
      files: (st.files || []).slice(),
    };
    var namesFor = function (kindTok) {
      var k = kindOf(kindTok);
      if (k === 'pods') return names.pods;
      if (k === 'deployments') return names.deployments;
      if (k === 'services') return names.services;
      if (k === 'namespaces') return names.namespaces;
      if (k === 'nodes') return names.nodes;
      if (k === 'pvcs') return names.pvcs;
      if (k === 'storageclasses') return names.storageclasses;
      if (k === 'pvs') return (st.pvs || []).map(function (v) { return v.name; }).sort();
      return [];
    };
    var flagsFor = function (verb) {
      var base = ['--namespace', '--all-namespaces', '--output', '--help'];
      if (verb === 'get') return base.concat(['--watch', '--no-headers']);
      if (verb === 'logs') return ['--follow', '--tail', '--namespace', '--help'];
      if (verb === 'scale') return ['--replicas', '--namespace', '--help'];
      if (verb === 'apply') return ['--file', '--namespace', '--help'];
      if (verb === 'delete') return ['--namespace', '--ignore-not-found', '--help'];
      if (verb === 'create') return ['--image', '--replicas', '--port', '--namespace', '--help'];
      if (verb === 'expose') return ['--name', '--port', '--target-port', '--type', '--namespace', '--help'];
      if (verb === 'rollout') return ['--namespace', '--help'];
      if (verb === 'config') return ['--current', '--namespace', '--output', '--help'];
      return base;
    };
    var cands = [];
    var cmd0 = toks[0] || '';
    var isKube = cmd0 === 'kubectl' || cmd0 === 'k';
    var idx = toks.length;

    if (!isKube) {
      if (idx === 0) {
        cands = SHELL_COMMANDS.filter(startsWith(tok));
      } else if (cmd0 === 'node') {
        if (tok.charAt(0) === '-') cands = ['-e', '-v', '--version', '-p'].filter(startsWith(tok));
        else cands = names.files.concat(['manifests/']).filter(startsWith(tok));
      } else if (cmd0 === 'cat' || cmd0 === 'ls' || cmd0 === 'cd') {
        cands = names.files.concat(['manifests/']).filter(startsWith(tok));
      }
      return { from: start, to: pos, candidates: cands };
    }

    var verb = (toks[1] || '').toLowerCase();
    var prev = idx >= 2 ? toks[idx - 1] : '';
    var firstArg = idx >= 2 ? toks[2] : '';

    if (idx === 1) {
      cands = (tok.charAt(0) === '-' ? flagsFor('') : KUBECTL_COMMANDS).filter(startsWith(tok));
    } else if (prev === '-n' || prev === '--namespace' || prev === '--namespace=') {
      cands = names.namespaces.map(function (n) { return prev === '--namespace=' ? '--namespace=' + n : n; }).filter(startsWith(tok));
    } else if (prev === '-o' || prev === '--output') {
      cands = OUTPUTS.filter(startsWith(tok));
    } else if (prev === '--type') {
      cands = SVC_TYPES.filter(startsWith(tok));
    } else if (prev === '-f' || prev === '--file') {
      cands = verb === 'apply' ? names.files.filter(startsWith(tok)) : [];
    } else if (prev === '--image') {
      cands = names.images.filter(startsWith(tok));
    } else if (tok.indexOf('--namespace=') === 0) {
      cands = names.namespaces.map(function (n) { return '--namespace=' + n; }).filter(startsWith(tok));
    } else if (tok.indexOf('--output=') === 0) {
      cands = OUTPUTS.map(function (o) { return '--output=' + o; }).filter(startsWith(tok));
    } else if (tok.indexOf('--image=') === 0) {
      cands = names.images.map(function (i) { return '--image=' + i; }).filter(startsWith(tok));
    } else if (tok.indexOf('--type=') === 0) {
      cands = SVC_TYPES.map(function (t) { return '--type=' + t; }).filter(startsWith(tok));
    } else if (tok.indexOf('--replicas=') === 0) {
      cands = ['0', '1', '2', '3'].map(function (n) { return '--replicas=' + n; }).filter(startsWith(tok));
    } else if (tok.charAt(0) === '-') {
      cands = flagsFor(verb).filter(startsWith(tok));
    } else if (verb === 'get') {
      if (idx === 2) cands = RESOURCE_TOKENS.filter(startsWith(tok));
      else if (idx === 3) cands = namesFor(firstArg).filter(startsWith(tok));
    } else if (verb === 'describe') {
      if (idx === 2) cands = KIND_TOKENS.concat(RESOURCE_TOKENS).filter(startsWith(tok));
      else if (idx === 3) cands = namesFor(firstArg).filter(startsWith(tok));
    } else if (verb === 'logs') {
      if (idx === 2) {
        cands = names.pods.concat(names.deployments.map(function (d) { return 'deployment/' + d; })).filter(startsWith(tok));
      }
    } else if (verb === 'scale') {
      if (idx === 2) {
        cands = names.deployments.map(function (d) { return 'deployment/' + d; }).concat(['deployment']).filter(startsWith(tok));
      } else if (idx === 3) {
        if (firstArg === 'deployment' || firstArg === 'deploy') cands = names.deployments.filter(startsWith(tok));
        else cands = ['--replicas=0', '--replicas=1', '--replicas=2', '--replicas=3'].filter(startsWith(tok));
      } else if (idx === 4 && (firstArg === 'deployment' || firstArg === 'deploy')) {
        cands = ['--replicas=0', '--replicas=1', '--replicas=2', '--replicas=3'].filter(startsWith(tok));
      }
    } else if (verb === 'apply') {
      if (idx === 2) cands = ['-f', '--file'].filter(startsWith(tok));
      else if (idx === 3 && (firstArg === '-f' || firstArg === '--file')) cands = names.files.filter(startsWith(tok));
    } else if (verb === 'delete') {
      if (idx === 2) cands = ['pod', 'pods', 'deployment', 'deployments', 'deploy', 'service', 'services', 'svc', 'pvc', 'node', 'nodes', 'storageclass', 'sc'].filter(startsWith(tok));
      else if (idx >= 3) cands = namesFor(toks[2]).filter(startsWith(tok));
    } else if (verb === 'rollout') {
      if (idx === 2) cands = ['restart', 'status', 'history'].filter(startsWith(tok));
      else if (idx === 3) cands = ['restart', 'status', 'history'].indexOf(toks[2]) >= 0 ? names.deployments.map(function (d) { return 'deployment/' + d; }).concat(['deployment']).filter(startsWith(tok)) : [];
      else if (idx === 4 && (toks[3] === 'deployment' || toks[3] === 'deploy')) cands = names.deployments.filter(startsWith(tok));
    } else if (verb === 'create') {
      if (idx === 2) cands = ['deployment'].filter(startsWith(tok));
    } else if (verb === 'top') {
      if (idx === 2) cands = ['nodes', 'node', 'pods', 'pod'].filter(startsWith(tok));
      else if (idx === 3 && (toks[2] === 'nodes' || toks[2] === 'node')) cands = names.nodes.filter(startsWith(tok));
      else if (idx === 3) cands = names.pods.filter(startsWith(tok));
    } else if (verb === 'expose') {
      if (idx === 2) cands = ['deployment'].filter(startsWith(tok));
      else if (idx === 3) cands = names.deployments.map(function (d) { return 'deployment/' + d; }).filter(startsWith(tok));
    } else if (verb === 'config') {
      if (idx === 2) cands = ['current-context', 'get-contexts', 'view', 'set-context', 'use-context'].filter(startsWith(tok));
      else if (idx === 3 && (firstArg === 'set-context' || firstArg === 'use-context')) cands = names.namespaces.filter(startsWith(tok));
    }
    /* stable, unique */
    cands = cands.filter(function (c, i, a) { return a.indexOf(c) === i; });
    return { from: start, to: pos, candidates: cands };
  }

  return { Shell: Shell, complete: complete, tokenize: tokenize, table: table, version: '1.0.0' };
});
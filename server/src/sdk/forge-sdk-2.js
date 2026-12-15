/* La Forge : SDK des capacités, version 2. Embarqué par la plateforme, vérifié par empreinte : ne pas modifier.
 * L'outil n'accède à rien lui-même : chaque demande est transmise à l'hôte (l'interface de la Forge), qui la
 * vérifie contre la déclaration de l'outil lue côté serveur. Sans hôte, repli sur le choix de fichiers et le
 * téléchargement : l'outil fonctionne partout, sans aucun accès supplémentaire. */
(function () {
  'use strict';
  var caps = { slots: [], settings: false, connectors: [] };
  try {
    var el = document.querySelector('script[data-forge-capabilities]');
    if (el) caps = JSON.parse(el.textContent || '{}');
  } catch (e) {
    caps = { slots: [], settings: false, connectors: [] };
  }
  var slots = Array.isArray(caps.slots) ? caps.slots : [];
  var operations = Array.isArray(caps.connectors) ? caps.connectors : [];
  var MAX_INPUT = 16 * 1024;
  var MAX_SETTINGS = 64 * 1024;
  var hosted = window.parent !== window;
  var pending = new Map();
  var seq = 0;
  var readyPromise = null;
  var memory = null;

  function fail(message) {
    return Promise.reject(new Error(message));
  }

  function findSlot(id, access) {
    for (var i = 0; i < slots.length; i++) {
      if (slots[i].id === id) {
        if (access && slots[i].access !== access) return null;
        return slots[i];
      }
    }
    return null;
  }

  window.addEventListener('message', function (e) {
    if (!hosted || e.source !== window.parent) return;
    var m = e.data;
    if (!m || m.forge !== 1 || typeof m.re !== 'number' || !pending.has(m.re)) return;
    var p = pending.get(m.re);
    pending.delete(m.re);
    clearTimeout(p.timer);
    if (m.ok) p.resolve(m.value);
    else p.reject(new Error(typeof m.error === 'string' ? m.error : 'Opération refusée par la Forge.'));
  });

  function send(type, payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      var timer = setTimeout(function () {
        pending.delete(id);
        reject(new Error('La Forge ne répond pas.'));
      }, timeoutMs);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      // L'outil est servi depuis une origine opaque : l'adresse de l'hôte n'est pas connue ici. Seule la Forge peut
      // afficher l'outil (frame-ancestors), et l'hôte vérifie la provenance de chaque message.
      window.parent.postMessage({ forge: 1, id: id, type: type, payload: payload }, '*');
    });
  }

  /** Mode de fonctionnement : dossiers « native » (via l'hôte) ou « browser » (choix de fichiers), réglages « server » ou « memory ». */
  function ready() {
    if (!readyPromise) {
      var standalone = { hosted: false, folders: 'browser', settings: 'memory' };
      readyPromise = hosted
        ? send('hello', { sdk: 2 }, 4000).then(
            function (v) {
              return {
                hosted: true,
                folders: v && v.folders === 'native' ? 'native' : 'browser',
                settings: v && v.settings === 'server' ? 'server' : 'memory'
              };
            },
            function () {
              return standalone;
            }
          )
        : Promise.resolve(standalone);
    }
    return readyPromise;
  }

  function acceptOf(slot) {
    return Array.isArray(slot.accept) ? slot.accept : [];
  }

  function matches(name, accept) {
    if (!accept.length) return true;
    var lower = name.toLowerCase();
    for (var i = 0; i < accept.length; i++) if (lower.slice(-accept[i].length) === accept[i]) return true;
    return false;
  }

  /** Repli : l'utilisateur choisit un dossier dans la fenêtre du navigateur ; seuls les fichiers du premier niveau sont gardés. */
  function pickFolder(slot) {
    return new Promise(function (resolve, reject) {
      var input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.webkitdirectory = true;
      input.style.display = 'none';
      input.addEventListener('change', function () {
        var accept = acceptOf(slot);
        var out = [];
        var list = input.files || [];
        for (var i = 0; i < list.length; i++) {
          var f = list[i];
          var parts = (f.webkitRelativePath || f.name).split('/');
          if (parts.length > 2) continue;
          if (f.name.charAt(0) === '.' || f.name.slice(0, 2) === '~$') continue;
          if (matches(f.name, accept)) out.push(f);
        }
        input.remove();
        out.sort(function (a, b) {
          return a.name.localeCompare(b.name, 'fr');
        });
        resolve(out);
      });
      input.addEventListener('cancel', function () {
        input.remove();
        reject(new Error('Aucun dossier choisi.'));
      });
      document.body.appendChild(input);
      input.click();
    });
  }

  function toBlob(data) {
    if (data instanceof Blob) return data;
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return new Blob([data]);
    if (typeof data === 'string') return new Blob([data], { type: 'text/plain;charset=utf-8' });
    throw new Error('Contenu à enregistrer invalide : Blob, ArrayBuffer, Uint8Array ou texte attendu.');
  }

  function download(name, blob) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 60000);
  }

  function copy(value) {
    return value === null || value === undefined ? null : JSON.parse(JSON.stringify(value));
  }

  var settings = Object.freeze({
    get: function () {
      if (!caps.settings) return fail('Cet outil n\'a pas déclaré de réglages.');
      return ready().then(function (mode) {
        return mode.settings === 'server' ? send('settings.get', null, 15000) : copy(memory);
      });
    },
    set: function (value) {
      if (!caps.settings) return fail('Cet outil n\'a pas déclaré de réglages.');
      var text;
      try {
        text = JSON.stringify(value === undefined ? null : value);
      } catch (e) {
        return fail('Réglages invalides : un objet simple (texte, nombres, listes) est attendu.');
      }
      if (text.length > MAX_SETTINGS) return fail('Réglages trop volumineux (64 Ko au maximum).');
      return ready().then(function (mode) {
        if (mode.settings === 'server') return send('settings.set', JSON.parse(text), 15000).then(function () {});
        memory = JSON.parse(text);
      });
    }
  });

  /** Interroge une opération du catalogue des connecteurs : c'est la Forge qui appelle l'API, jamais l'outil. */
  function call(operation, input) {
    if (operations.indexOf(operation) < 0) return fail('Opération « ' + operation + ' » non déclarée.');
    var text;
    try {
      text = JSON.stringify(input === undefined ? {} : input);
    } catch (e) {
      return fail('Paramètres invalides : un objet simple (texte, nombres) est attendu.');
    }
    if (text.length > MAX_INPUT) return fail('Paramètres trop volumineux.');
    return ready().then(function (mode) {
      if (!mode.hosted) return fail('Cette fonction interroge un service par la Forge : ouvrez l\'outil dans la Forge pour l\'utiliser.');
      return send('call', { operation: operation, input: JSON.parse(text) }, 60000);
    });
  }

  var forge = Object.freeze({
    version: 2,
    ready: ready,
    slot: function (id) {
      var s = findSlot(id);
      return s ? Object.freeze({ id: s.id, label: s.label, access: s.access, accept: acceptOf(s).slice() }) : null;
    },
    /** Fichiers du dossier relié à l'emplacement (premier niveau, filtrés par extension). */
    files: function (id) {
      var slot = findSlot(id, 'read');
      if (!slot) return fail('Emplacement de lecture « ' + id + ' » non déclaré.');
      return ready().then(function (mode) {
        return mode.folders === 'native' ? send('files', { slot: id }, 600000) : pickFolder(slot);
      });
    },
    /** Enregistre un fichier dans le dossier relié (jamais d'écrasement), ou le télécharge sans hôte. */
    save: function (id, fileName, data) {
      var slot = findSlot(id, 'write');
      if (!slot) return fail('Emplacement d\'enregistrement « ' + id + ' » non déclaré.');
      if (typeof fileName !== 'string' || !fileName.trim()) return fail('Nom de fichier manquant.');
      var blob;
      try {
        blob = toBlob(data);
      } catch (e) {
        return fail(e.message);
      }
      return ready().then(function (mode) {
        if (mode.folders === 'native') return send('save', { slot: id, name: fileName, data: blob }, 600000);
        download(fileName, blob);
        return { name: fileName, where: 'download' };
      });
    },
    settings: settings,
    call: call
  });

  Object.defineProperty(window, 'forge', { value: forge, writable: false, configurable: false, enumerable: false });
})();

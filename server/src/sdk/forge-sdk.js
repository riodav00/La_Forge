/* La Forge : SDK des capacités, version 9. Embarqué par la plateforme, vérifié par empreinte : ne pas modifier.
 * L'outil n'accède à rien lui-même : chaque demande est transmise à l'hôte (l'interface de la Forge), qui la
 * vérifie contre la déclaration de l'outil lue côté serveur. Sans hôte, repli sur le choix de fichiers et le
 * téléchargement : l'outil fonctionne partout, sans aucun accès supplémentaire.
 * Version 3 : messages et questions (forge.notify, forge.confirm), affichés par la Forge au nom de l'outil.
 * Version 4 : espaces de stockage conservés par la Forge (forge.data : enregistrements JSON ; forge.store : fichiers),
 * propres à chaque utilisateur ou communs à tous ceux qui utilisent l'outil. Hors de la Forge : indisponibles.
 * Version 5 : enregistrement groupé (putMany) et remplacement de tout le contenu (replaceAll) d'un espace de données,
 * en une seule demande et d'un seul bloc : si un élément est refusé, rien n'est modifié.
 * Version 6 : agents du Studio (forge.agent) : tâche (run) et conversation (chat) DESSINÉE PAR LA FORGE au-dessus de
 * l'emplacement que l'outil réserve : l'outil ne voit ni ne reçoit la conversation, seulement les résultats que
 * l'utilisateur choisit de lui envoyer.
 * Version 7 : documents confiés à un agent (forge.agent(id).run(paramètres, { files })) : PDF, images, Office, texte,
 * transmis tels quels par la Forge au modèle (5 fichiers, 10 Mo chacun au plus).
 * Version 8 : fichiers produits par un agent (interpréteur de code), contrôlés par la Forge et remis à l'outil en File :
 * run() rend { text, data, files, notices } (notices : avis de la Forge, données masquées avant l'agent) ; « Envoyer à l'application » d'une conversation transmet aussi ses fichiers.
 * Version 9 : workflows lancés par l'application (forge.workflow(id).run(valeurs)), avec les droits de l'utilisateur
 * (ses dossiers, ses connexions). La Forge affiche le suivi ; un traitement long continue sans l'application, qui
 * reçoit alors { status: 'running', runId } et peut relire l'exécution (status(runId)).
 * forge.solution.settings() : paramètres de la solution dont l'application fait partie (objet, ou null hors solution). */
(function () {
  'use strict';
  var caps = { slots: [], settings: false, connectors: [], dialogs: false };
  try {
    var el = document.querySelector('script[data-forge-capabilities]');
    if (el) caps = JSON.parse(el.textContent || '{}');
  } catch (e) {
    caps = { slots: [], settings: false, connectors: [], dialogs: false };
  }
  var slots = Array.isArray(caps.slots) ? caps.slots : [];
  var operations = Array.isArray(caps.connectors) ? caps.connectors : [];
  var stores = Array.isArray(caps.stores) ? caps.stores : [];
  var agents = Array.isArray(caps.agents) ? caps.agents : [];
  var workflows = Array.isArray(caps.workflows) ? caps.workflows : [];
  var chats = new Map();
  var chatSeq = 0;
  var MAX_RECORD = 4 * 1024 * 1024;
  var MAX_INPUT = 16 * 1024;
  var MAX_AGENT_FILES = 5;
  var MAX_AGENT_FILE = 10 * 1024 * 1024;
  var MAX_SETTINGS = 64 * 1024;
  var MAX_MESSAGE = 2000;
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
    if (m && m.forge === 1 && m.event === 'agent.result' && chats.has(m.handle)) {
      var c = chats.get(m.handle);
      if (typeof c.onResult === 'function') {
        try {
          c.onResult(result(m.value));
        } catch (err) {
          setTimeout(function () {
            throw err;
          });
        }
      }
      return;
    }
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
      var standalone = { hosted: false, folders: 'browser', settings: 'memory', dialogs: 'browser' };
      readyPromise = hosted
        ? send('hello', { sdk: 9 }, 4000).then(
            function (v) {
              return {
                hosted: true,
                folders: v && v.folders === 'native' ? 'native' : 'browser',
                settings: v && v.settings === 'server' ? 'server' : 'memory',
                dialogs: v && v.dialogs === 'host' ? 'host' : 'browser'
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

  /** Résultat envoyé par l'utilisateur depuis une conversation : texte, données copiées, fichiers (File) tels quels. */
  function result(value) {
    var v = value || {};
    var out = { text: typeof v.text === 'string' ? v.text : '', data: copy(v.data) };
    if (Array.isArray(v.files)) out.files = v.files.filter(function (f) { return f instanceof Blob; });
    return out;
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

  /** Texte d'un message : chaîne simple, longueur bornée (jamais de HTML : la Forge l'affiche comme du texte). */
  function messageText(message) {
    var text = message === undefined || message === null ? '' : String(message);
    if (!text.trim()) return null;
    return text.length > MAX_MESSAGE ? text.slice(0, MAX_MESSAGE - 1) + '…' : text;
  }

  function label(value, fallback) {
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 40) : fallback;
  }

  /**
   * Message à l'utilisateur, affiché par la Forge au nom de l'outil. Hors de la Forge : fenêtre du navigateur.
   * Asynchrone : la promesse est résolue quand l'utilisateur a fermé le message.
   */
  function notify(message) {
    if (!caps.dialogs) return fail('Cet outil n\'a pas déclaré de messages ("dialogs": true).');
    var text = messageText(message);
    if (text === null) return fail('Message vide.');
    return ready().then(function (mode) {
      if (mode.dialogs === 'host') return send('notify', { message: text }, 3600000).then(function () {});
      window.alert(text);
    });
  }

  /**
   * Question à l'utilisateur (OK / Annuler), affichée par la Forge au nom de l'outil. Résolue par true ou false.
   * options : { ok: 'Remplacer', cancel: 'Garder' } (libellés des boutons, facultatifs).
   */
  function confirm(message, options) {
    if (!caps.dialogs) return fail('Cet outil n\'a pas déclaré de messages ("dialogs": true).');
    var text = messageText(message);
    if (text === null) return fail('Question vide.');
    var o = options && typeof options === 'object' ? options : {};
    return ready().then(function (mode) {
      if (mode.dialogs === 'host') {
        return send('confirm', { message: text, ok: label(o.ok, 'OK'), cancel: label(o.cancel, 'Annuler') }, 3600000).then(function (v) {
          return v === true;
        });
      }
      return window.confirm(text) === true;
    });
  }

  function findStore(id, type) {
    for (var i = 0; i < stores.length; i++) if (stores[i].id === id && stores[i].type === type) return stores[i];
    return null;
  }

  function hostedOnly(run) {
    return ready().then(function (mode) {
      if (!mode.hosted) throw new Error('Ces données sont conservées par la Forge : ouvrez l\'outil dans la Forge pour les utiliser.');
      return run();
    });
  }

  /** Copie JSON d'un enregistrement (objet simple) ; les champs « _version », « _updatedAt », « _updatedBy » sont ceux de la Forge. */
  var MAX_BATCH = 1000;

  /** Liste d'enregistrements pour putMany / replaceAll : tableau d'objets, MAX_BATCH au plus. */
  function plainRecords(records) {
    if (!Array.isArray(records)) throw new Error('Liste d\'enregistrements invalide : un tableau d\'objets est attendu.');
    if (records.length > MAX_BATCH) throw new Error('Trop d\'enregistrements en une fois (' + MAX_BATCH + ' au maximum) : découpez la liste.');
    var out = [];
    for (var i = 0; i < records.length; i++) out.push(plainRecord(records[i]));
    return out;
  }

  function plainRecord(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('Enregistrement invalide : un objet est attendu (ex. { id: "c1", nom: "…" }).');
    var text = JSON.stringify(record);
    if (text.length > MAX_RECORD) throw new Error('Enregistrement trop volumineux.');
    return JSON.parse(text);
  }

  /**
   * Espace de données : enregistrements JSON conservés par la Forge. Chaque enregistrement est un objet ; « id »
   * (texte) l'identifie, sinon la Forge en attribue un. La lecture renvoie aussi « _version » : la renvoyer telle quelle
   * dans put() fait refuser l'enregistrement si quelqu'un l'a modifié entre-temps (au lieu d'écraser sa modification).
   */
  function data(id) {
    var store = findStore(id, 'data');
    if (!store) throw new Error('Espace de données « ' + id + ' » non déclaré.');
    return Object.freeze({
      id: store.id,
      label: store.label,
      scope: store.scope,
      list: function (options) {
        var o = options && typeof options === 'object' ? options : {};
        return hostedOnly(function () {
          return send('data.list', { store: id, where: o.where || null, limit: o.limit, offset: o.offset }, 60000).then(function (v) {
            return v.items;
          });
        });
      },
      page: function (options) {
        var o = options && typeof options === 'object' ? options : {};
        return hostedOnly(function () {
          return send('data.list', { store: id, where: o.where || null, limit: o.limit, offset: o.offset }, 60000);
        });
      },
      get: function (recordId) {
        if (typeof recordId !== 'string' || !recordId) return fail('Identifiant d\'enregistrement manquant.');
        return hostedOnly(function () {
          return send('data.get', { store: id, id: recordId }, 60000);
        });
      },
      put: function (record) {
        var plain;
        try {
          plain = plainRecord(record);
        } catch (e) {
          return fail(e.message);
        }
        return hostedOnly(function () {
          return send('data.put', { store: id, record: plain }, 60000);
        });
      },
      remove: function (recordId) {
        if (typeof recordId !== 'string' || !recordId) return fail('Identifiant d\'enregistrement manquant.');
        return hostedOnly(function () {
          return send('data.remove', { store: id, id: recordId }, 60000).then(function () {});
        });
      },
      /** Enregistre une liste (crée ou remplace chaque élément) en une seule demande ; tout ou rien. */
      putMany: function (records) {
        var plain;
        try {
          plain = plainRecords(records);
        } catch (e) {
          return fail(e.message);
        }
        return hostedOnly(function () {
          return send('data.putMany', { store: id, records: plain }, 600000);
        });
      },
      /** Remplace tout le contenu de l'espace par cette liste, en une seule demande ; tout ou rien. */
      replaceAll: function (records) {
        var plain;
        try {
          plain = plainRecords(records);
        } catch (e) {
          return fail(e.message);
        }
        return hostedOnly(function () {
          return send('data.replaceAll', { store: id, records: plain }, 600000);
        });
      }
    });
  }

  /** Espace de fichiers conservé par la Forge : liste, lecture (File), dépôt (un fichier de même nom est remplacé), suppression. */
  function store(id) {
    var s = findStore(id, 'files');
    if (!s) throw new Error('Espace de fichiers « ' + id + ' » non déclaré.');
    return Object.freeze({
      id: s.id,
      label: s.label,
      scope: s.scope,
      accept: Array.isArray(s.accept) ? s.accept.slice() : [],
      list: function () {
        return hostedOnly(function () {
          return send('store.list', { store: id }, 60000);
        });
      },
      read: function (name) {
        if (typeof name !== 'string' || !name) return fail('Nom de fichier manquant.');
        return hostedOnly(function () {
          return send('store.read', { store: id, name: name }, 600000);
        });
      },
      write: function (name, content) {
        if (typeof name !== 'string' || !name.trim()) return fail('Nom de fichier manquant.');
        var blob;
        try {
          blob = toBlob(content);
        } catch (e) {
          return fail(e.message);
        }
        return hostedOnly(function () {
          return send('store.write', { store: id, name: name, data: blob }, 600000);
        });
      },
      remove: function (name) {
        if (typeof name !== 'string' || !name) return fail('Nom de fichier manquant.');
        return hostedOnly(function () {
          return send('store.remove', { store: id, name: name }, 60000).then(function () {});
        });
      }
    });
  }

  function extractFiles(v, out, depth) {
    if (v instanceof Blob) {
      out.push(v);
      return { document: v.name || 'document' };
    }
    if (depth > 4 || v === null || typeof v !== 'object') return v;
    if (typeof FileList !== 'undefined' && v instanceof FileList) v = Array.prototype.slice.call(v);
    if (Array.isArray(v)) return v.map(function (x) { return extractFiles(x, out, depth + 1); });
    var copy = {};
    for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k)) copy[k] = extractFiles(v[k], out, depth + 1);
    return copy;
  }

  /** Position de l'emplacement réservé, dans la fenêtre de l'outil (la Forge y dessine la conversation). */
  function rectOf(el) {
    var r = el.getBoundingClientRect();
    var visible = el.isConnected && r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), visible: visible };
  }

  function placeholder(el, text) {
    el.textContent = '';
    var p = document.createElement('div');
    p.textContent = text;
    p.style.cssText = 'padding:16px;color:#555;font:14px system-ui,sans-serif;border:1px dashed #bbb;border-radius:8px;height:100%;box-sizing:border-box';
    el.appendChild(p);
  }

  /**
   * Agent du Studio déclaré par l'outil ("agents": ["id"]).
   * run(paramètres) : tâche ; l'agent rend un résultat JSON (forme fixée par sa fiche).
   * chat(élément, { context, onResult }) : conversation affichée PAR LA FORGE à l'emplacement de l'élément. L'outil ne
   * la voit pas ; onResult reçoit ce que l'utilisateur choisit d'envoyer à l'outil ({ text, data }).
   */
  function agent(id) {
    if (agents.indexOf(id) < 0) throw new Error('Agent « ' + id + ' » non déclaré.');
    return Object.freeze({
      id: id,
      run: function (input, options) {
        var text;
        var files = options && options.files ? Array.prototype.slice.call(options.files) : [];
        // Fichiers glissés dans les paramètres (ex. { documents: [fichier] }) : JSON les viderait ; ils sont confiés à
        // l'agent comme documents et remplacés, dans les paramètres, par leur nom.
        input = extractFiles(input, files, 0);
        if (files.length > MAX_AGENT_FILES) return fail('Trop de documents : ' + MAX_AGENT_FILES + ' au plus par demande.');
        for (var i = 0; i < files.length; i++) {
          if (!(files[i] instanceof Blob)) return fail('Documents invalides : des fichiers (File) sont attendus dans files.');
          if (files[i].size > MAX_AGENT_FILE) return fail('Document « ' + (files[i].name || 'sans nom') + ' » trop volumineux (10 Mo au plus).');
        }
        try {
          text = JSON.stringify(input === undefined ? {} : input);
        } catch (e) {
          return fail('Paramètres invalides : un objet simple est attendu.');
        }
        if (text.length > MAX_INPUT) return fail('Paramètres trop volumineux.');
        return ready().then(function (mode) {
          if (!mode.hosted) return fail('Cet agent répond dans la Forge : ouvrez l\'outil dans la Forge pour l\'utiliser.');
          var payload = { agent: id, input: JSON.parse(text) };
          // Les fichiers passent tels quels (clonage structuré) : jamais dans les paramètres, où ils deviendraient vides.
          if (files.length) payload.files = files.map(function (f) { return { name: f.name || 'document', type: f.type || '', blob: f }; });
          return send('agent.run', payload, 600000);
        });
      },
      chat: function (element, options) {
        if (!element || typeof element.getBoundingClientRect !== 'function') throw new Error('chat() attend un élément de la page (l\'emplacement de la conversation).');
        var o = options && typeof options === 'object' ? options : {};
        var context = null;
        try {
          context = o.context === undefined ? null : JSON.parse(JSON.stringify(o.context));
        } catch (e) {
          throw new Error('Contexte invalide : un objet simple est attendu.');
        }
        var handle = ++chatSeq;
        var state = { onResult: o.onResult, last: '', closed: false, frame: 0 };
        chats.set(handle, state);
        var report = function () {
          state.frame = 0;
          if (state.closed) return;
          var r = rectOf(element);
          var key = JSON.stringify(r);
          if (key === state.last) return;
          state.last = key;
          send('agent.chat.rect', { handle: handle, rect: r }, 4000).catch(function () {});
        };
        var schedule = function () {
          if (!state.frame) state.frame = requestAnimationFrame(report);
        };
        var observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
        ready().then(function (mode) {
          if (state.closed) return;
          if (!mode.hosted) {
            placeholder(element, 'La conversation avec l\'agent s\'affiche quand l\'outil est ouvert dans la Forge.');
            return;
          }
          send('agent.chat.open', { handle: handle, agent: id, context: context, rect: rectOf(element), title: typeof o.title === 'string' ? o.title.slice(0, 80) : null }, 60000).then(
            function () {
              state.last = JSON.stringify(rectOf(element));
              if (observer) observer.observe(element);
              window.addEventListener('scroll', schedule, true);
              window.addEventListener('resize', schedule);
              state.timer = setInterval(schedule, 500);
            },
            function (e) {
              placeholder(element, e.message);
            }
          );
        });
        return Object.freeze({
          close: function () {
            if (state.closed) return;
            state.closed = true;
            chats.delete(handle);
            if (observer) observer.disconnect();
            window.removeEventListener('scroll', schedule, true);
            window.removeEventListener('resize', schedule);
            clearInterval(state.timer);
            send('agent.chat.close', { handle: handle }, 4000).catch(function () {});
          }
        });
      }
    });
  }

  /**
   * Workflow déclaré par l'outil ("workflows": ["id"]), exécuté par la Forge avec les droits de l'utilisateur.
   * run(valeurs) : lance l'exécution ; rend { status, outputs, message, runId } à la fin, ou { status: 'running', runId }
   * si le traitement est long (la Forge prévient l'utilisateur à la fin). status(runId) : relit une exécution.
   */
  function workflow(id) {
    if (workflows.indexOf(id) < 0) throw new Error('Workflow « ' + id + ' » non déclaré.');
    var hostedOnly = function () {
      return fail('Ce workflow est exécuté par la Forge : ouvrez l\'outil dans la Forge pour le lancer.');
    };
    return Object.freeze({
      id: id,
      run: function (values) {
        var text;
        try {
          text = JSON.stringify(values === undefined ? {} : values);
        } catch (e) {
          return fail('Valeurs invalides : un objet simple est attendu.');
        }
        if (text.length > MAX_INPUT) return fail('Valeurs trop volumineuses.');
        return ready().then(function (mode) {
          if (!mode.hosted) return hostedOnly();
          return send('workflow.run', { workflow: id, inputs: JSON.parse(text) }, 3600000);
        });
      },
      status: function (runId) {
        if (typeof runId !== 'number') return fail('Numéro d\'exécution attendu.');
        return ready().then(function (mode) {
          if (!mode.hosted) return hostedOnly();
          return send('workflow.status', { workflow: id, runId: runId }, 30000);
        });
      }
    });
  }

  /** Paramètres de la solution (lecture seule) : réglés par son concepteur, communs à tous ses composants. */
  var solution = Object.freeze({
    settings: function () {
      return ready().then(function (mode) {
        return mode.hosted ? send('solution.settings', {}, 30000) : null;
      });
    }
  });

  var forge = Object.freeze({
    version: 9,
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
    call: call,
    notify: notify,
    confirm: confirm,
    data: data,
    store: store,
    agent: agent,
    workflow: workflow,
    solution: solution
  });

  Object.defineProperty(window, 'forge', { value: forge, writable: false, configurable: false, enumerable: false });
})();

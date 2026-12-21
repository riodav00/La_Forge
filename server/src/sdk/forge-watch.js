/* La Forge : surveillance des erreurs, version 3 (ajoute les formulaires). Embarquée par la plateforme dans chaque outil,
 * avant tout autre script, vérifiée par empreinte : ne pas modifier.
 * Elle observe les exceptions, promesses rejetées sans traitement et messages console.error, avec la dernière action
 * de l'utilisateur (« Clic sur « Rechercher » »), jamais les valeurs saisies ni les données traitées. Dans la Forge,
 * chaque erreur est transmise à l'interface (qui la signale), ainsi que les actions (journal de la séance, affiché en
 * mode avancé et jamais conservé) ; hors de la Forge (outil téléchargé), un bandeau discret propose de copier le
 * détail des erreurs pour le concepteur.
 * Formulaires (version 3) : le bac à sable des outils (sans allow-forms) bloque l'envoi d'un formulaire AVANT
 * l'évènement « submit », que le code de l'outil n'aurait donc jamais reçu. La surveillance le lui rejoue : bouton
 * d'envoi, touche Entrée, requestSubmit(). Rien n'est jamais envoyé (form-action 'none'). */
(function () {
  'use strict';
  var hosted = window.parent !== window;
  var MAX = 20;
  var MAX_ACTIONS = 500;
  var actions = 0;
  var sent = 0;
  var seen = {};
  var lastAction = '';
  var lastActionAt = 0;
  var bannerItems = [];
  var banner = null;
  var original = console.error;

  function clip(s, n) {
    s = String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  /** Nom visible d'un bouton, d'un lien ou d'un champ (jamais sa valeur saisie). */
  function nameOf(el) {
    try {
      var n = el.getAttribute('aria-label') || el.getAttribute('title') || '';
      if (!n && (el.tagName === 'BUTTON' || el.tagName === 'A' || el.tagName === 'SUMMARY' || el.getAttribute('role') === 'button')) n = el.textContent || '';
      if (!n && el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit')) n = el.value || '';
      if (!n && el.labels && el.labels.length) n = el.labels[0].textContent || '';
      if (!n) n = el.getAttribute('placeholder') || el.getAttribute('name') || el.id || el.tagName.toLowerCase();
      return clip(n, 40);
    } catch (e) {
      return '';
    }
  }

  function remember(text) {
    // Un clic sur une étiquette est répercuté par le navigateur sur son champ : une seule action.
    if (text === lastAction && Date.now() - lastActionAt < 300) return;
    lastAction = text;
    lastActionAt = Date.now();
    try {
      if (hosted && actions < MAX_ACTIONS) {
        actions++;
        window.parent.postMessage({ forgeWatch: 1, action: text }, '*');
      }
    } catch (e) {
      /* la surveillance ne doit jamais gêner l'outil */
    }
  }

  document.addEventListener(
    'click',
    function (e) {
      var t = e.target && e.target.closest ? e.target.closest('button, a, summary, label, [role="button"], input[type="button"], input[type="submit"], input[type="checkbox"], input[type="radio"]') : null;
      if (t) remember('Clic sur « ' + nameOf(t) + ' »');
    },
    true
  );
  document.addEventListener(
    'change',
    function (e) {
      var t = e.target;
      if (!t || !t.tagName) return;
      if (t.tagName === 'INPUT' && t.type === 'file') remember('Choix d’un fichier (« ' + nameOf(t) + ' »)');
      else remember('Modification du champ « ' + nameOf(t) + ' »');
    },
    true
  );
  document.addEventListener(
    'submit',
    function () {
      remember('Validation du formulaire');
    },
    true
  );
  document.addEventListener(
    'keydown',
    function (e) {
      if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT') remember('Touche Entrée dans le champ « ' + nameOf(e.target) + ' »');
    },
    true
  );

  /**
   * Formulaires : rejoue « submit » sur le formulaire, après les gestionnaires de clic de l'outil (un clic dont l'outil a
   * empêché l'action par défaut n'envoie rien). La validation des champs est faite comme le navigateur l'aurait faite.
   */
  function replaySubmit(form, submitter) {
    try {
      if (!form || !form.isConnected) return;
      if (!form.noValidate && !(submitter && submitter.formNoValidate) && form.reportValidity && !form.reportValidity()) return;
      var ev;
      try {
        ev = new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: submitter || null });
      } catch (e) {
        ev = new Event('submit', { bubbles: true, cancelable: true });
      }
      form.dispatchEvent(ev);
    } catch (e) {
      /* la surveillance ne doit jamais gêner l'outil */
    }
  }
  function isSubmitter(el) {
    if (!el || !el.form || el.disabled) return false;
    if (el.tagName === 'BUTTON') return (el.getAttribute('type') || 'submit').toLowerCase() === 'submit';
    return el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'image');
  }
  document.addEventListener(
    'click',
    function (e) {
      var t = e.target && e.target.closest ? e.target.closest('button, input') : null;
      if (!isSubmitter(t)) return;
      setTimeout(function () {
        if (!e.defaultPrevented) replaySubmit(t.form, t);
      }, 0);
    },
    true
  );
  // Entrée dans un champ d'un formulaire sans bouton d'envoi (avec un bouton, le navigateur simule un clic dessus).
  document.addEventListener(
    'keydown',
    function (e) {
      var t = e.target;
      if (e.key !== 'Enter' || e.isComposing || !t || t.tagName !== 'INPUT' || !t.form) return;
      if (/^(button|submit|reset|image|checkbox|radio|file|color|range|hidden)$/.test(t.type)) return;
      var form = t.form;
      for (var i = 0; i < form.elements.length; i++) if (isSubmitter(form.elements[i])) return;
      setTimeout(function () {
        if (!e.defaultPrevented) replaySubmit(form, null);
      }, 0);
    },
    true
  );
  try {
    if (window.HTMLFormElement && HTMLFormElement.prototype.requestSubmit) {
      HTMLFormElement.prototype.requestSubmit = function (submitter) {
        replaySubmit(this, submitter || null);
      };
    }
  } catch (e) {
    /* rien */
  }

  /** Ligne et colonne dans le document de l'outil, d'après l'évènement ou une pile d'appels (skip : cadres à ignorer). */
  function whereOf(line, col, stack, skip) {
    if (!line && stack) {
      var re = /:(\d+):(\d+)\)?\s*$/gm;
      var m;
      var n = 0;
      while ((m = re.exec(String(stack)))) {
        if (n++ < (skip || 0)) continue;
        line = Number(m[1]);
        col = Number(m[2]);
        break;
      }
    }
    return line ? { line: line, column: col || 0 } : {};
  }

  function showBanner(item) {
    bannerItems.push(item);
    try {
      if (!document.body) return;
      if (!banner) {
        banner = document.createElement('div');
        banner.setAttribute('role', 'alert');
        var s = banner.style;
        s.position = 'fixed';
        s.left = '12px';
        s.right = '12px';
        s.bottom = '12px';
        s.zIndex = '2147483647';
        s.background = '#fff7ed';
        s.color = '#7c2d12';
        s.border = '1px solid #fdba74';
        s.borderRadius = '8px';
        s.padding = '10px 12px';
        s.font = '14px system-ui, sans-serif';
        s.boxShadow = '0 4px 16px rgba(0,0,0,.15)';
        var text = document.createElement('span');
        text.textContent = 'Cet outil a rencontré un problème. Copiez le détail et transmettez-le à son concepteur (ou collez-le dans la Forge pour demander une correction). ';
        var copy = document.createElement('button');
        copy.type = 'button';
        copy.textContent = 'Copier le détail';
        copy.addEventListener('click', function () {
          var detail = bannerItems
            .map(function (i) {
              return (i.action ? i.action + ' → ' : '') + i.message + (i.line ? ' (ligne ' + i.line + ')' : '');
            })
            .join('\n');
          var done = function () {
            copy.textContent = 'Détail copié';
          };
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(detail).then(done, function () {});
        });
        var close = document.createElement('button');
        close.type = 'button';
        close.textContent = 'Fermer';
        close.style.marginLeft = '6px';
        close.addEventListener('click', function () {
          if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
        });
        banner.appendChild(text);
        banner.appendChild(copy);
        banner.appendChild(close);
      }
      if (!banner.parentNode) document.body.appendChild(banner);
    } catch (e) {
      /* le bandeau est facultatif */
    }
  }

  function report(kind, message, where) {
    try {
      var msg = clip(message, 500) || 'Erreur sans message';
      var key = kind + '|' + msg + '|' + (where.line || '');
      if (seen[key]) return;
      seen[key] = 1;
      if (sent >= MAX) return;
      sent++;
      var item = {
        kind: kind,
        message: msg,
        line: where.line || 0,
        column: where.column || 0,
        action: Date.now() - lastActionAt < 15000 ? lastAction : lastActionAt ? '' : 'Ouverture de l’outil'
      };
      if (hosted) window.parent.postMessage({ forgeWatch: 1, error: item }, '*');
      else showBanner(item);
    } catch (e) {
      /* la surveillance ne doit jamais gêner l'outil */
    }
  }

  window.addEventListener('error', function (e) {
    // Les erreurs de chargement d'une image ou d'un média (sans message) ne sont pas des erreurs de l'outil.
    if (!e || (!e.message && !e.error)) return;
    report('error', e.message || (e.error && e.error.message), whereOf(e.lineno, e.colno, e.error && e.error.stack));
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    report('rejection', r && r.message ? r.message : r, whereOf(0, 0, r && r.stack));
  });
  console.error = function () {
    try {
      var parts = [];
      for (var i = 0; i < arguments.length; i++) {
        var a = arguments[i];
        parts.push(a && a.message ? a.message : typeof a === 'string' ? a : '');
      }
      var stack = null;
      for (var j = 0; j < arguments.length; j++) if (arguments[j] && arguments[j].stack) stack = arguments[j].stack;
      // Sans erreur jointe : la pile d'ici, dont le premier cadre est cette fonction (on prend l'appelant).
      report('console', parts.join(' '), stack ? whereOf(0, 0, stack, 0) : whereOf(0, 0, new Error().stack, 1));
    } catch (e) {
      /* rien */
    }
    return original.apply(console, arguments);
  };
})();

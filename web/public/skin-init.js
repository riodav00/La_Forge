// Applique le skin mémorisé sur ce poste avant le premier affichage (voir src/skin.ts).
try {
  var s = localStorage.getItem('forge.skin');
  if (s === 'dark' || s === 'terminal' || s === 'forge98') document.documentElement.setAttribute('data-skin', s);
} catch (e) {}

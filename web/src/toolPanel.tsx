/**
 * Panneau « Accès et données » d'un outil, à droite de l'outil : tout ce que l'outil utilise hors de son cadre
 * (dossiers, services, connexions, réglages, espaces de stockage), et ce qui reste à régler.
 *
 * Repliable pour laisser la place à l'outil : replié, il ne garde qu'une fine barre avec le nombre de réglages en
 * attente. Il s'ouvre de lui-même quand un réglage attend l'utilisateur (dossier à choisir, connexion, espace commun
 * à remplir…) ; une fois replié par l'utilisateur, il le reste jusqu'au prochain réglage nouveau. La préférence est
 * mémorisée par outil sur ce poste.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { formatDate } from './components.tsx';
import { foldersSupported, type ForgeHost, type HostConfig, type SlotState } from './forgeHost.ts';
import { IconAlert, IconChevronRight, IconDatabase, IconDownload, IconPanelRight, IconPencil, IconTrash, IconUpload, IconX } from './icons.tsx';
import { formatBytes, type StoredFile, type StoredRecord, type StoreInfo } from './storeClient.ts';

const STATUS_TEXT: Record<SlotState['status'], string> = {
  unsupported: 'Choix des fichiers à chaque utilisation',
  none: 'Aucun dossier choisi',
  prompt: 'accès à confirmer',
  granted: 'prêt',
};

function readPref(key: string): boolean | null {
  try {
    const v = localStorage.getItem(key);
    return v === null ? null : v === '1';
  } catch {
    return null;
  }
}

export function ToolSidePanel({ host, config, onReloadTool }: { host: ForgeHost; config: HostConfig; onReloadTool: () => void }) {
  const key = `forge.volet.${config.userId}.${config.scope}`;
  const pending = host.pendingCount;
  const [open, setOpen] = useState<boolean>(() => readPref(key) ?? false);
  // Nouveau réglage en attente : le panneau s'ouvre, même si l'utilisateur l'avait replié.
  const seen = useRef(0);
  useEffect(() => {
    if (pending > seen.current) setOpen(true);
    seen.current = pending;
  }, [pending]);
  const toggle = (value: boolean) => {
    setOpen(value);
    try {
      localStorage.setItem(key, value ? '1' : '0');
    } catch {
      /* stockage indisponible : préférence non conservée */
    }
  };

  if (!open)
    return (
      <aside className={`volet-acces replie${pending ? ' en-attente' : ''}`} aria-label="Accès et données de l'outil">
        <button className="volet-acces-rail" onClick={() => toggle(true)} title={pending ? `${pending} réglage(s) à faire : ouvrir le panneau` : 'Accès et données de l’outil'}>
          <IconPanelRight size={18} />
          {pending > 0 && <span className="pastille-attente">{pending}</span>}
          <span className="volet-acces-vertical">{pending ? `${pending} à régler` : 'Accès et données'}</span>
        </button>
      </aside>
    );

  return (
    <aside className="volet-acces" aria-label="Accès et données de l'outil">
      <div className="volet-acces-entete">
        <strong>Accès et données</strong>
        {pending > 0 && (
          <span className="badge warning">
            <IconAlert size={12} /> {pending} à régler
          </span>
        )}
        <span className="espace" />
        <button className="btn icone" onClick={() => toggle(false)} title="Replier le panneau (laisser la place à l'outil)" aria-label="Replier le panneau">
          <IconChevronRight />
        </button>
      </div>
      <p className="aide volet-acces-intro">L'outil n'accède qu'à ce qui est listé ici.</p>
      {host.stores && <StoresSection host={host} onReloadTool={onReloadTool} />}
      <AccessSection host={host} config={config} />
      {host.workflowInfos.length > 0 && <WorkflowsSection host={host} />}
    </aside>
  );
}

// ------------------------------------------------------------------ Workflows lancés par l'outil (ADR-004, lot 2)

/**
 * Workflows que l'outil lance, avec les droits de l'utilisateur : dossiers utilisés (les siens s'il en choisit, sinon
 * ceux de l'auteur quand ils lui sont ouverts) et ce que le workflow modifie.
 */
function WorkflowsSection({ host }: { host: ForgeHost }) {
  const [error, setError] = useState<string | null>(null);
  const bind = async (wf: string, loc: string, rootId: string | null) => {
    setError(null);
    try {
      await host.bindWorkflowLocation(wf, loc, rootId);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <section className="volet-section">
      <h4>Workflows</h4>
      {host.workflowInfos.map((w) => (
        <div key={w.id} className="acces-ligne acces-workflow">
          <span className="badge info">Workflow</span>
          <span className="acces-libelle">
            {w.name}
            <span className="aide">
              {' '}
              · {w.mode === 'simulation' ? 'essai : simulation, rien n’est écrit' : 'exécuté par la Forge avec vos droits'}
              {w.writes.length > 0 && w.mode === 'real' ? ` · ${w.writes.join(' ; ')} (avec votre accord)` : ''}
            </span>
          </span>
          {w.locations.length > 0 && (
            <ul className="acces-herites">
              {w.locations.map((l) => (
                <li key={l.id} className={l.problem ? 'a-faire' : ''}>
                  {l.label} :{' '}
                  {l.problem ? <strong>{l.problem}</strong> : <>{l.root?.label}{l.folder ? ` / ${l.folder}` : ''}{l.personal ? ' (votre dossier)' : w.owner ? '' : " (dossier de l'auteur)"}</>}
                  <select
                    className="petit"
                    aria-label={`Dossier pour « ${l.label} »`}
                    value={l.personal || w.owner ? (l.root?.id ?? '') : ''}
                    onChange={(e) => void bind(w.id, l.id, e.target.value || null)}
                  >
                    <option value="">{w.owner ? 'Choisir un dossier…' : "Dossier de l'auteur"}</option>
                    {w.roots
                      .filter((r) => (l.access === 'read' ? r.access !== 'write' : l.access === 'write' ? r.access !== 'read' : r.access === 'read_write'))
                      .map((r) => (
                        <option key={r.id} value={r.id}>{r.label}</option>
                      ))}
                  </select>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
      {error && <div className="message erreur">{error}</div>}
    </section>
  );
}

// ------------------------------------------------------------------ Espaces de stockage

function scopeText(s: StoreInfo): string {
  if (s.scope === 'user') return 'Personnel : vos données, visibles de vous seul';
  return s.edit === 'users' ? 'Commun à tous les utilisateurs, modifiable par tous' : 'Commun à tous les utilisateurs, géré par le concepteur';
}

function usageText(s: StoreInfo): string {
  const n = s.type === 'data' ? s.usage.records : s.usage.files;
  const what = s.type === 'data' ? (n > 1 ? 'éléments' : 'élément') : n > 1 ? 'fichiers' : 'fichier';
  return n ? `${n} ${what} · ${formatBytes(s.usage.bytes)}${s.quotaBytes ? ` sur ${formatBytes(s.quotaBytes)}` : ''}` : 'vide';
}

function StoresSection({ host, onReloadTool }: { host: ForgeHost; onReloadTool: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<StoreInfo | null>(null);
  if (!host.storesEnabled)
    return (
      <section className="volet-section">
        <h4>Données et fichiers</h4>
        <div className="aide">Les espaces de stockage des outils sont désactivés par l'administration.</div>
      </section>
    );
  return (
    <section className="volet-section">
      <h4>
        <IconDatabase /> Données et fichiers
      </h4>
      {!host.stores?.persistent && <div className="aide">Essai : ces espaces fonctionnent, mais rien n'est conservé.</div>}
      {host.storeInfos.map((s) => (
        <StoreCard key={s.id} store={s} host={host} onError={setError} onEdit={() => setEditing(s)} onReloadTool={onReloadTool} />
      ))}
      {error && <div className="message erreur">{error}</div>}
      {editing && (
        <DataEditor
          host={host}
          store={host.storeInfos.find((s) => s.id === editing.id) ?? editing}
          onClose={(changed) => {
            setEditing(null);
            if (changed) onReloadTool();
          }}
        />
      )}
    </section>
  );
}

function download(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function StoreCard({ store: s, host, onError, onEdit, onReloadTool }: { store: StoreInfo; host: ForgeHost; onError: (e: string | null) => void; onEdit: () => void; onReloadTool: () => void }) {
  const backend = host.stores!;
  const [files, setFiles] = useState<StoredFile[] | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const loadFiles = () => {
    if (s.type === 'files') backend.files(s.id).then(setFiles, (e) => onError((e as Error).message));
  };
  useEffect(loadFiles, [s.id, s.usage.files, s.usage.bytes]);

  const act = async (fn: () => Promise<unknown>, reloadTool = false) => {
    onError(null);
    setBusy(true);
    try {
      await fn();
      await host.refreshStores();
      loadFiles();
      if (reloadTool) onReloadTool();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const upload = (list: FileList | null) => {
    const chosen = [...(list ?? [])];
    if (input.current) input.current.value = '';
    if (chosen.length) void act(async () => {
      for (const f of chosen) await backend.write(s.id, f.name, f);
    }, true);
  };

  const clear = () => {
    const what = s.scope === 'user' ? `toutes vos données de l'espace « ${s.label} »` : `tout le contenu de l'espace commun « ${s.label} », pour tous les utilisateurs`;
    if (window.confirm(`Effacer ${what} ? C'est définitif.`)) void act(() => backend.clear(s.id), true);
  };

  const exportUrl = backend.exportUrl(s.id);
  return (
    <div className={`espace-stockage${s.pending && s.canWrite ? ' a-faire' : ''}`}>
      <div className="espace-stockage-titre">
        <span className={`badge${s.type === 'data' ? ' info' : ''}`}>{s.type === 'data' ? 'Données' : 'Fichiers'}</span>
        <strong>{s.label}</strong>
        {s.personal && <span className="badge warning" title="Données personnelles : traitez-les avec soin (RGPD)">Données personnelles</span>}
      </div>
      <div className="aide">{scopeText(s)}</div>
      {s.description && <div className="aide">{s.description}</div>}
      <div className={`espace-stockage-etat${s.pending && s.canWrite ? ' attente' : ''}`}>
        {s.pending ? (s.canWrite ? 'À remplir avant d’utiliser l’outil' : 'Pas encore rempli par le concepteur de l’outil') : usageText(s)}
      </div>

      {s.type === 'files' && files && files.length > 0 && (
        <ul className="espace-fichiers">
          {files.map((f) => (
            <li key={f.id}>
              <span className="nom" title={`${f.name} — ${formatBytes(f.size)}, ${formatDate(f.updatedAt)}${f.createdBy ? ` par ${f.createdBy}` : ''}`}>
                {f.name}
              </span>
              <span className="aide">{formatBytes(f.size)}</span>
              <button className="btn icone petit" title="Télécharger" disabled={busy} onClick={() => void act(async () => download(f.name, await backend.read(s.id, f.id)))}>
                <IconDownload />
              </button>
              {s.canWrite && (
                <button
                  className="btn icone petit"
                  title="Supprimer"
                  disabled={busy}
                  onClick={() => window.confirm(`Supprimer « ${f.name} » ?`) && void act(() => backend.removeFile(s.id, f.id), true)}
                >
                  <IconTrash />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="espace-stockage-actions">
        {s.type === 'files' && s.canWrite && (
          <>
            <input ref={input} type="file" multiple hidden accept={(s.accept ?? []).join(',')} onChange={(e) => upload(e.target.files)} />
            <button className={`btn petit${s.pending ? '' : ' secondaire'}`} disabled={busy} onClick={() => input.current?.click()}>
              <IconUpload /> Déposer un fichier
            </button>
          </>
        )}
        {s.type === 'data' && (
          <button className={`btn petit${s.pending && s.canWrite ? '' : ' secondaire'}`} disabled={busy} onClick={onEdit}>
            <IconPencil /> {s.canWrite ? (s.usage.records ? 'Consulter, modifier' : 'Saisir') : 'Consulter'}
          </button>
        )}
        {exportUrl && (s.usage.records > 0 || s.usage.files > 0) && (
          <a className="btn petit lien" href={exportUrl} download title="Export JSON du contenu de l'espace">
            Exporter
          </a>
        )}
        {s.canWrite && (s.usage.records > 0 || s.usage.files > 0) && (
          <button className="btn petit lien" disabled={busy} onClick={clear}>
            {s.scope === 'user' ? 'Effacer mes données' : 'Vider'}
          </button>
        )}
      </div>
    </div>
  );
}

/** Aperçu d'un enregistrement : ses premiers champs, en texte. */
function preview(data: unknown): string {
  if (!data || typeof data !== 'object') return JSON.stringify(data);
  return Object.entries(data as Record<string, unknown>)
    .filter(([k]) => k !== 'id')
    .slice(0, 4)
    .map(([k, v]) => `${k} : ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ')
    .slice(0, 160);
}

/**
 * Consultation et saisie des données d'un espace, hors de l'outil : le concepteur remplit un espace commun
 * (ex. paramétrage) sans écran dédié dans l'outil ; l'utilisateur consulte ou corrige ses propres données.
 */
function DataEditor({ host, store, onClose }: { host: ForgeHost; store: StoreInfo; onClose: (changed: boolean) => void }) {
  const backend = host.stores!;
  const [items, setItems] = useState<StoredRecord[] | null>(null);
  const [selected, setSelected] = useState<StoredRecord | 'new' | null>(null);
  const [text, setText] = useState('');
  const [newId, setNewId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const changed = useRef(false);

  const load = () => backend.list(store.id, { limit: 1000 }).then((r) => setItems(r.items), (e) => setError((e as Error).message));
  useEffect(() => {
    void load();
  }, [store.id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose(changed.current);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const pick = (r: StoredRecord | 'new') => {
    setError(null);
    setSelected(r);
    setNewId('');
    setText(r === 'new' ? '{\n  \n}' : JSON.stringify(r.data, null, 2));
  };

  const save = async () => {
    setError(null);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return setError(`Contenu invalide (JSON) : ${(e as Error).message}`);
    }
    try {
      if (selected === 'new') await backend.put(store.id, newId.trim() || undefined, data);
      else if (selected) await backend.put(store.id, selected.id, data, selected.version);
      changed.current = true;
      setSelected(null);
      await load();
      await host.refreshStores();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async (r: StoredRecord) => {
    if (!window.confirm(`Supprimer l'élément « ${r.id} » ?`)) return;
    try {
      await backend.remove(store.id, r.id);
      changed.current = true;
      setSelected(null);
      await load();
      await host.refreshStores();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  let body: ReactNode;
  if (!items) body = <p className="aide">Chargement…</p>;
  else if (selected)
    body = (
      <div className="editeur-donnees">
        {selected === 'new' ? (
          <label className="champ">
            <span>Identifiant (facultatif : attribué par la Forge sinon)</span>
            <input value={newId} onChange={(e) => setNewId(e.target.value)} placeholder="ex. config" />
          </label>
        ) : (
          <p className="aide">
            Élément « {selected.id} » — version {selected.version}, modifié le {formatDate(selected.updatedAt)}
            {selected.updatedBy ? ` par ${selected.updatedBy}` : ''}
          </p>
        )}
        <textarea className="code" rows={16} value={text} onChange={(e) => setText(e.target.value)} readOnly={!store.canWrite} spellCheck={false} />
        <div className="actions">
          {store.canWrite && <button className="btn" onClick={() => void save()}>Enregistrer</button>}
          <button className="btn secondaire" onClick={() => setSelected(null)}>Retour à la liste</button>
          {store.canWrite && selected !== 'new' && (
            <button className="btn lien danger" onClick={() => void remove(selected)}>
              Supprimer
            </button>
          )}
        </div>
      </div>
    );
  else
    body = (
      <>
        {items.length ? (
          <ul className="liste-donnees">
            {items.map((r) => (
              <li key={r.id}>
                <button className="btn lien" onClick={() => pick(r)}>
                  {r.id}
                </button>
                <span className="aide">{preview(r.data)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="aide">Aucun élément pour l'instant.</p>
        )}
        {store.canWrite && (
          <div className="actions">
            <button className="btn petit" onClick={() => pick('new')}>
              Ajouter un élément
            </button>
          </div>
        )}
      </>
    );

  return (
    <div className="dialogue-outil-fond fixe" onClick={(e) => e.target === e.currentTarget && onClose(changed.current)}>
      <div className="dialogue-outil large" role="dialog" aria-modal="true" aria-label={`Espace « ${store.label} »`}>
        <div className="volet-acces-entete">
          <strong>{store.label}</strong>
          <span className="aide">{scopeText(store)}</span>
          <span className="espace" />
          <button className="btn icone" onClick={() => onClose(changed.current)} aria-label="Fermer">
            <IconX />
          </button>
        </div>
        {store.description && <p className="aide">{store.description}</p>}
        {error && <div className="message erreur">{error}</div>}
        {body}
        <p className="aide" style={{ marginBottom: 0 }}>
          Format JSON. L'outil relit ses données à l'ouverture : il est rechargé quand vous fermez cette fenêtre après une modification.
        </p>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Accès (dossiers, services, connexions, réglages)

function AccessSection({ host, config }: { host: ForgeHost; config: HostConfig }) {
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const act = (fn: () => Promise<unknown>, done?: string) => async () => {
    setError(null);
    setInfo(null);
    try {
      await fn();
      if (done) setInfo(done);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const supported = foldersSupported();
  const caps = config.capabilities;
  const any = caps.slots.length || caps.connectors?.length || host.userConnectors.length || caps.print || caps.dialogs || caps.settings;
  if (!any) return null;
  return (
    <section className="volet-section">
      <h4>Accès</h4>
      {config.capabilitiesChanged && <div className="message attention">Cette version de l'outil demande des accès différents : choisissez à nouveau les dossiers.</div>}
      {!supported && caps.slots.length > 0 && (
        <div className="aide">Ce navigateur ne donne pas accès aux dossiers : l'outil vous demandera les fichiers à chaque fois. Chrome ou Edge permettent de mémoriser les dossiers.</div>
      )}
      {caps.slots.map((s) => {
        const st = host.states.get(s.id) ?? { status: 'none' };
        const remote = config.meta?.[s.id]?.folderName;
        const todo = st.status === 'none' || st.status === 'prompt';
        return (
          <div className={`acces-ligne${todo ? ' a-faire' : ''}`} key={s.id}>
            <span className={`badge ${s.access === 'read' ? 'info' : 'warning'}`}>{s.access === 'read' ? 'Lecture' : 'Enregistrement'}</span>
            <span className="acces-libelle">{s.label}</span>
            <span className={`acces-etat ${st.status}`}>
              {st.folderName ? `« ${st.folderName} » — ${STATUS_TEXT[st.status]}` : STATUS_TEXT[st.status]}
              {st.status === 'none' && remote && <span className="aide"> (sur un autre poste : « {remote} »)</span>}
            </span>
            {supported && (
              <span className="acces-actions">
                {st.status === 'prompt' && <button className="btn petit" onClick={act(() => host.authorize(s.id))}>Autoriser</button>}
                <button className={`btn petit${st.status === 'none' ? '' : ' secondaire'}`} onClick={act(() => host.choose(s.id))}>
                  {st.status === 'none' ? 'Choisir le dossier' : 'Changer'}
                </button>
                {st.status !== 'none' && <button className="btn petit lien" onClick={act(() => host.forget(s.id))}>Oublier</button>}
              </span>
            )}
          </div>
        );
      })}
      {(caps.connectors ?? []).map((ref) => {
        const op = host.operations.find((o) => o.ref === ref);
        return (
          <div className="acces-ligne" key={ref}>
            <span className="badge info">Service</span>
            <span className="acces-libelle">{op ? `${op.label} — ${op.connector}` : ref}</span>
            <span className={`acces-etat ${op && !op.available ? 'prompt' : 'granted'}`}>
              {op && !op.available ? `indisponible : ${op.reason}` : 'interrogé par la Forge, en lecture'}
              {op?.provider && <span className="aide"> · source : {op.provider}</span>}
            </span>
          </div>
        );
      })}
      {host.userConnectors.map((id) => {
        const c = host.connections.find((x) => x.connector === id);
        const name = c?.name ?? host.operations.find((o) => o.connectorId === id)?.connector ?? id;
        const needed = Boolean(c && !c.connected && c.available);
        const viaAgents = host.agentsUsing(id);
        const own = host.operations.some((o) => o.connectorId === id && o.userAuthorization);
        return (
          <div className={`acces-ligne${needed ? ' a-faire' : ''}`} key={`connexion-${id}`}>
            <span className={`badge ${c?.connected ? 'info' : 'warning'}`}>Connexion</span>
            <span className="acces-libelle">Votre compte « {name} »</span>
            <span className={`acces-etat ${c?.connected ? 'granted' : 'prompt'}`}>
              {!c
                ? 'vérification…'
                : c.connected
                  ? `connecté${c.since ? ` depuis le ${formatDate(c.since)}` : ''} · utilisé par tous vos outils`
                  : host.connectionNeeded.has(id)
                    ? "connexion nécessaire pour que l'outil interroge ce service"
                    : viaAgents.length && !own
                      ? `connexion nécessaire pour l'agent ${viaAgents.map((n) => `« ${n} »`).join(', ')}`
                      : 'non connecté'}
              {c && !c.available && <span className="aide"> · indisponible : {c.reason}</span>}
              {viaAgents.length > 0 && (own || c?.connected) && <span className="aide"> · utilisé aussi par l’agent {viaAgents.map((n) => `« ${n} »`).join(', ')}</span>}
            </span>
            {c && (
              <span className="acces-actions">
                {c.connected ? (
                  <button className="btn petit lien" onClick={act(() => host.disconnect(id), `Déconnecté de « ${name} » : vos outils ne peuvent plus l'interroger avec votre compte.`)}>
                    Se déconnecter
                  </button>
                ) : (
                  <button
                    className="btn petit"
                    disabled={!c.available}
                    onClick={act(async () => {
                      const problem = await host.connect(id);
                      if (problem) throw new Error(problem);
                    }, `Connecté à « ${name} ». Relancez l'action dans l'outil.`)}
                  >
                    Se connecter
                  </button>
                )}
              </span>
            )}
          </div>
        );
      })}
      {(caps.agents ?? []).map((id) => {
        const ag = host.agentInfos.find((x) => x.id === id);
        return (
          <div className="acces-ligne" key={'agent:' + id}>
            <span className="badge info">Agent</span>
            <span className="acces-libelle">{ag ? ag.name : id}</span>
            <span className={`acces-etat ${ag && !ag.available ? 'prompt' : 'granted'}`}>
              {ag && !ag.available ? 'indisponible (archivé ou supprimé)' : [ag?.usages.structured ? 'traitements confiés par l’outil (résultat structuré)' : '', ag?.usages.conversation ?? true ? 'conversation affichée par la Forge ; l’outil ne la voit pas' : ''].filter(Boolean).join(' ; ')}
            </span>
            {ag?.needs && (ag.needs.operations.length > 0 || ag.needs.stores.length > 0) && (
              <ul className="acces-herites">
                {ag.needs.operations.map((o) => (
                  <li key={o.ref}>
                    {o.effect === 'read' ? 'Lit' : 'Modifie (avec votre accord)'} : {o.label} — {o.connector}
                    <span className="aide"> · {o.userAuthorization ? 'avec votre compte' : 'avec le compte de la Forge'}{!o.available ? ` · indisponible : ${o.reason}` : ''}</span>
                  </li>
                ))}
                {ag.needs.stores.map((st) => (
                  <li key={`${st.tool}/${st.store}`}>
                    {st.access === 'read' ? 'Lit' : 'Lit et modifie (avec votre accord)'} : {st.label} — application « {st.toolName} »
                    <span className="aide"> · {st.scope === 'shared' ? 'espace commun' : 'vos données'}{st.personal ? ' · données personnelles' : ''}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
      {caps.print && (
        <div className="acces-ligne">
          <span className="badge info">Impression</span>
          <span className="acces-libelle">Papier ou PDF, par votre navigateur.</span>
        </div>
      )}
      {caps.dialogs && (
        <div className="acces-ligne">
          <span className="badge info">Messages</span>
          <span className="acces-libelle">Affichés par la Forge, au nom de l'outil.</span>
        </div>
      )}
      {caps.settings && (
        <div className="acces-ligne">
          <span className="badge info">Réglages</span>
          <span className="acces-libelle">{host.persistentSettings ? 'Conservés par la Forge, sur tous vos postes.' : 'Essai : non conservés.'}</span>
          {host.persistentSettings && (
            <span className="acces-actions">
              <button className="btn petit lien" onClick={act(() => host.resetSettings(), "Réglages effacés. Rouvrez l'outil pour repartir de zéro.")}>
                Effacer
              </button>
            </span>
          )}
        </div>
      )}
      {error && <div className="message erreur">{error}</div>}
      {info && <div className="message ok">{info}</div>}
    </section>
  );
}

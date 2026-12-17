import { useState, type DragEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api.ts';
import { ErrorMsg } from '../components.tsx';
import { Composer } from '../chat.tsx';
import { CardIcon, IconLock, IconShieldCheck, Logo } from '../icons.tsx';

const ACCEPT = ['.html', '.htm'];
const MAX_MB = 2;

/** Import d'un outil HTML existant : un fichier, une précision facultative, puis la conversation habituelle. */
export function ImportToolPage() {
  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState('');
  const [hover, setHover] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const navigate = useNavigate();

  const pick = (list: FileList | null) => {
    const f = list?.[0];
    if (!f) return;
    if (!ACCEPT.some((ext) => f.name.toLowerCase().endsWith(ext))) {
      setError('Choisissez une page HTML (fichier .html ou .htm).');
      return;
    }
    if (f.size > MAX_MB * 1024 * 1024) {
      setError(`Le fichier dépasse ${MAX_MB} Mo.`);
      return;
    }
    setError(list!.length > 1 ? 'Un seul outil à la fois : seul le premier fichier est retenu.' : null);
    setFile(f);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setHover(false);
    pick(e.dataTransfer.files);
  };

  const submit = async () => {
    if (!file) {
      setError("Joignez d'abord le fichier HTML de votre outil.");
      return;
    }
    setSending(true);
    setError(null);
    const form = new FormData();
    form.append('note', note);
    form.append('file', file, file.name);
    try {
      const r = await api<{ id: string }>('/api/sessions/import', { form });
      navigate(`/demande/${r.id}`);
    } catch (e) {
      setError((e as Error).message);
      setSending(false);
    }
  };

  return (
    <div
      className={`chat${hover ? ' survol-depot' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setHover(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setHover(false); }}
      onDrop={onDrop}
    >
      <div className="chat-entete">
        <CardIcon id="import" />
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1>Importer une application</h1>
          <div className="aide">Une application HTML existante, contrôlée avant son entrée au catalogue</div>
        </div>
      </div>

      <div className="fil">
        <div className="msg assistant">
          <span className="avatar"><Logo /></span>
          <div className="contenu">
            <div className="bulle">
              Vous avez déjà un outil sous forme de page HTML ? Déposez son fichier ici. Je l'analyse et je le soumets aux mêmes contrôles de
              sécurité que les outils fabriqués par la Forge : analyse du code, puis essai dans un navigateur isolé, sans réseau.
              <ul className="etapes-plan">
                <li>S'il est conforme, vous l'essayez puis vous le publiez dans le catalogue, sans aucune modification.</li>
                <li>Sinon, je vous explique ce qui bloque et je vous propose de le corriger automatiquement, en ne modifiant que le nécessaire.</li>
              </ul>
            </div>
            <p className="aide note-bulle">
              <IconShieldCheck /> L'outil doit tenir dans un seul fichier, fonctionner sans connexion, et ne contenir aucune donnée réelle.
            </p>
            <p className="aide note-bulle">
              <IconLock /> Pour décrire l'outil et le corriger, son code est transmis au modèle d'IA choisi dans vos préférences.
            </p>
          </div>
        </div>
      </div>

      {hover && <div className="voile-depot">Déposez le fichier HTML de votre outil</div>}
      <ErrorMsg error={error} />
      <Composer
        value={note}
        onChange={setNote}
        onSend={submit}
        sending={sending}
        ready={!!file}
        placeholder={file ? 'Facultatif : dites en une phrase à quoi sert cet outil…' : "Joignez d'abord le fichier HTML (trombone ou glisser-déposer)…"}
        files={file ? [file] : []}
        onFiles={pick}
        onRemoveFile={() => setFile(null)}
        accept={ACCEPT.join(',')}
        multiple={false}
        attachLabel="Joindre le fichier HTML de l'outil"
        hint={file ? 'Entrée pour lancer l\'analyse' : `Un fichier .html de ${MAX_MB} Mo maximum · glissez-le ici ou cliquez sur le trombone`}
      />
    </div>
  );
}
